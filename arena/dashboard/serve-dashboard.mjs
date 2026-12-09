#!/usr/bin/env node
/*
 * ReKart Arena — Local Training Control Panel Server (`rekart-arena dashboard`)
 *
 * Intuitive browser UI + JSON API for beginners and AI coding assistants to:
 *   1. Launch starter RL training directly on local `rekart_phys.wasm`
 *   2. Monitor real-time progress bar, steps/s throughput, reward & speed curves
 *   3. Visualize custom Python/PyTorch training runs writing `metrics.jsonl`
 *   4. Stop running jobs and trigger one-click `rekart-arena verify` pre-flight checks
 *
 * Zero external npm dependencies; Node.js built-ins only.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { verifySubmission } from "../cli/rekart-arena-verify.mjs";
import { TRAINING_STATUS_SCHEMA, createDefaultRunId } from "./train-starter.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TRAIN_SCRIPT_PATH = path.resolve(__dirname, "train-starter.mjs");
const BANNED_KARTS_PATH = path.resolve(__dirname, "..", "byoa", "banned-karts.json");

const VALID_RUN_ID_RX = /^[a-zA-Z0-9_-]{1,80}$/;

function isValidRunId(runId) {
  return typeof runId === "string" && VALID_RUN_ID_RX.test(runId);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readMetricsJsonl(filePath, limit = 400) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    const rows = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") rows.push(parsed);
      } catch {
        // Ignore partial trailing line while writer flushes
      }
    }
    if (rows.length > limit) {
      return rows.slice(rows.length - limit);
    }
    return rows;
  } catch {
    return [];
  }
}

function computeStatusFromMetrics(runId, runDir, metrics) {
  const first = metrics[0] || {};
  const last = metrics[metrics.length - 1] || {};
  const currentStep = Number(last.step) || 0;
  const targetSteps = Number(last.targetSteps) || Number(first.targetSteps) || Math.max(currentStep, 1);
  const progressPct = Number.isFinite(Number(last.progressPct))
    ? Number(last.progressPct)
    : Number(Math.min(100, (currentStep / Math.max(1, targetSteps)) * 100).toFixed(1));
  let bestReward = null;
  let maxSpeedKmh = 0;
  for (const m of metrics) {
    const r = Number(m.bestReward ?? m.reward);
    if (Number.isFinite(r) && (bestReward === null || r > bestReward)) bestReward = r;
    const s = Number(m.maxSpeedKmh ?? m.avgSpeedKmh);
    if (Number.isFinite(s) && s > maxSpeedKmh) maxSpeedKmh = s;
  }
  const submissionDir = path.join(runDir, "submission");
  const hasSubmission = fs.existsSync(path.join(submissionDir, "manifest.json"));
  return {
    schema: TRAINING_STATUS_SCHEMA,
    runId,
    team: String(last.team || "external-trainer"),
    engineId: String(last.engineId || "rekart_phys"),
    trackId: String(last.trackId || "custom"),
    kartId: String(last.kartId || "demo_kart"),
    status: progressPct >= 100 ? "completed" : "running",
    startedAt: first.ts || null,
    updatedAt: last.ts || null,
    finishedAt: progressPct >= 100 ? last.ts || null : null,
    elapsedMs: 0,
    currentStep,
    targetSteps,
    progressPct,
    iteration: Number(last.iteration) || metrics.length,
    totalIterations: Number(last.totalIterations) || metrics.length,
    numEnvs: Number(last.numEnvs) || 1,
    stepsPerSec: Number(last.stepsPerSec) || 0,
    latestReward: Number(last.reward) || 0,
    bestReward: bestReward !== null ? Number(bestReward.toFixed(3)) : null,
    avgSpeedKmh: Number(last.avgSpeedKmh) || 0,
    maxSpeedKmh: Number(maxSpeedKmh.toFixed(2)),
    submissionDir: hasSubmission ? submissionDir : null,
    external: true,
    error: null,
  };
}

function readRunDetail(runsDir, runId, activeRuns) {
  const runDir = path.join(runsDir, runId);
  if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) return null;

  const statusPath = path.join(runDir, "status.json");
  const metricsPath = path.join(runDir, "metrics.jsonl");
  const verifyPath = path.join(runDir, "verify.json");

  const metrics = readMetricsJsonl(metricsPath, 500);
  let status = readJsonSafe(statusPath);
  if (!status) {
    if (metrics.length === 0) return null;
    status = computeStatusFromMetrics(runId, runDir, metrics);
  }

  // Merge latest metric row if metrics.jsonl is slightly ahead of status.json
  const latestMetric = metrics.length > 0 ? metrics[metrics.length - 1] : null;
  if (latestMetric && Number(latestMetric.step) > Number(status.currentStep || 0)) {
    status.currentStep = Number(latestMetric.step);
    if (Number.isFinite(Number(latestMetric.progressPct))) {
      status.progressPct = Number(latestMetric.progressPct);
    }
    if (Number.isFinite(Number(latestMetric.reward))) {
      status.latestReward = Number(latestMetric.reward);
    }
    if (Number.isFinite(Number(latestMetric.bestReward))) {
      status.bestReward = Number(latestMetric.bestReward);
    }
    if (Number.isFinite(Number(latestMetric.avgSpeedKmh))) {
      status.avgSpeedKmh = Number(latestMetric.avgSpeedKmh);
    }
    if (Number.isFinite(Number(latestMetric.maxSpeedKmh))) {
      status.maxSpeedKmh = Number(latestMetric.maxSpeedKmh);
    }
    if (Number.isFinite(Number(latestMetric.stepsPerSec))) {
      status.stepsPerSec = Number(latestMetric.stepsPerSec);
    }
  }

  const managed = activeRuns.has(runId);
  status.managedActive = managed;
  const subDir = status.submissionDir || path.join(runDir, "submission");
  status.submissionReady = fs.existsSync(path.join(subDir, "manifest.json"));
  if (status.submissionReady) {
    status.submissionDir = subDir;
  }

  const verifyResult = readJsonSafe(verifyPath);
  return {
    run: status,
    metrics,
    verifyResult,
  };
}

function listAllRuns(runsDir, activeRuns) {
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  const runs = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !isValidRunId(ent.name)) continue;
    const detail = readRunDetail(runsDir, ent.name, activeRuns);
    if (detail) {
      runs.push({
        ...detail.run,
        metricsCount: detail.metrics.length,
        verifyOk: detail.verifyResult ? Boolean(detail.verifyResult.ok) : null,
      });
    }
  }
  runs.sort((a, b) => {
    const ta = Date.parse(a.startedAt || a.updatedAt || "") || 0;
    const tb = Date.parse(b.startedAt || b.updatedAt || "") || 0;
    if (tb !== ta) return tb - ta;
    return String(b.runId).localeCompare(String(a.runId));
  });
  return runs;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds 64 KB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function renderDashboardHtml(runsDir) {
  const safeRunsDir = String(runsDir).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ReKart Arena · Local Training Control Panel</title>
  <style>
    :root {
      --bg: #f6f8fb;
      --card: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --blue: #2563eb;
      --blue-soft: #eff6ff;
      --emerald: #059669;
      --emerald-soft: #ecfdf5;
      --orange: #ea580c;
      --orange-soft: #fff7ed;
      --red: #dc2626;
      --red-soft: #fef2f2;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", "Apple SD Gothic Neo", "Noto Sans CJK KR", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header {
      background: var(--card);
      border-bottom: 1px solid var(--border);
      padding: 14px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 18px; }
    .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--blue); display: inline-block; }
    .header-right { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    .header-meta { font-size: 13px; color: var(--muted); font-family: var(--mono); }
    .lang-switch { display: inline-flex; gap: 4px; background: #f1f5f9; padding: 3px; border-radius: 8px; }
    .lang-btn {
      border: 0; background: transparent; color: var(--muted); font-size: 12px; font-weight: 600;
      padding: 4px 8px; border-radius: 6px; cursor: pointer; font-family: inherit;
    }
    .lang-btn.active { background: #fff; color: var(--text); box-shadow: 0 1px 2px rgba(15,23,42,0.08); }
    main {
      max-width: 1200px;
      margin: 20px auto 40px;
      padding: 0 20px;
      display: grid;
      grid-template-columns: 320px 1fr;
      gap: 20px;
      align-items: start;
    }
    @media (max-width: 900px) {
      main { grid-template-columns: 1fr; }
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
      margin-bottom: 16px;
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 15px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .field { margin-bottom: 10px; }
    .field label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; font-weight: 600; }
    .field input {
      width: 100%;
      padding: 8px 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 13px;
      font-family: inherit;
    }
    .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--text);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-primary { background: var(--blue); border-color: var(--blue); color: #fff; width: 100%; }
    .btn-danger { background: var(--red-soft); border-color: #fecaca; color: var(--red); }
    .btn-success { background: var(--emerald); border-color: var(--emerald); color: #fff; }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .run-list { display: flex; flex-direction: column; gap: 8px; max-height: 360px; overflow-y: auto; }
    .run-item {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
      background: #fff;
      text-align: left;
      width: 100%;
    }
    .run-item.active { border-color: var(--blue); background: var(--blue-soft); }
    .run-item-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; }
    .run-item-sub { font-size: 12px; color: var(--muted); margin-top: 4px; display: flex; justify-content: space-between; }
    .pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
    }
    .pill-running { background: var(--orange-soft); color: var(--orange); }
    .pill-completed { background: var(--emerald-soft); color: var(--emerald); }
    .pill-stopped { background: #f1f5f9; color: var(--muted); }
    .pill-failed { background: var(--red-soft); color: var(--red); }
    .progress-wrap { margin: 12px 0 16px; }
    .progress-header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px; gap: 10px; flex-wrap: wrap; }
    .progress-pct { font-size: 24px; font-weight: 800; color: var(--blue); font-family: var(--mono); }
    .progress-meta { font-size: 13px; color: var(--muted); font-family: var(--mono); }
    .progress-track {
      width: 100%;
      height: 14px;
      background: #e2e8f0;
      border-radius: 999px;
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #2563eb, #059669);
      border-radius: 999px;
      transition: width 0.25s ease;
    }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 12px;
      margin-bottom: 16px;
    }
    @media (max-width: 720px) { .stats-grid { grid-template-columns: repeat(2, 1fr); } }
    .stat {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      background: #fafcff;
    }
    .stat-label { font-size: 12px; color: var(--muted); }
    .stat-val { font-size: 18px; font-weight: 800; margin-top: 4px; font-family: var(--mono); }
    .stat-sub { font-size: 11px; color: var(--muted); margin-top: 2px; font-family: var(--mono); }
    .charts-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 16px; }
    @media (max-width: 760px) { .charts-grid { grid-template-columns: 1fr; } }
    .chart-box {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      background: #fff;
    }
    .chart-title { font-size: 12px; font-weight: 700; color: var(--muted); margin-bottom: 6px; display: flex; justify-content: space-between; }
    .chart-svg { width: 100%; height: 150px; display: block; }
    .actions-bar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
    .verify-box {
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 13px;
      margin-top: 10px;
      border: 1px solid var(--border);
      background: #f8fafc;
    }
    .verify-box.ok { border-color: #a7f3d0; background: var(--emerald-soft); color: #065f46; }
    .verify-box.fail { border-color: #fecaca; background: var(--red-soft); color: #991b1b; }
    pre.code {
      margin: 8px 0 0;
      padding: 10px 12px;
      background: #0f172a;
      color: #e2e8f0;
      border-radius: 8px;
      font-size: 12px;
      font-family: var(--mono);
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; font-size: 12px; font-family: var(--mono); }
    th, td { padding: 6px 8px; border-bottom: 1px solid var(--border); text-align: right; }
    th:first-child, td:first-child { text-align: left; }
    th { color: var(--muted); font-weight: 600; }
    .empty { color: var(--muted); font-size: 13px; padding: 14px 0; }
  </style>
</head>
<body>
  <header>
    <div class="brand"><span class="brand-dot"></span><span id="brandTitle">ReKart Arena · Local Training Control Panel</span></div>
    <div class="header-right">
      <div class="header-meta">Runs Dir: ${safeRunsDir}</div>
      <div class="lang-switch" id="dashboardLangSwitch" role="group" aria-label="Language">
        <button type="button" class="lang-btn" data-lang="zh">中文</button>
        <button type="button" class="lang-btn" data-lang="en">EN</button>
        <button type="button" class="lang-btn" data-lang="ko">한국어</button>
      </div>
    </div>
  </header>

  <main>
    <aside>
      <section class="card">
        <h2 data-i18n="newRunTitle">Start Local Training</h2>
        <form id="startForm">
          <div class="field">
            <label for="teamInput" data-i18n="labelTeam">Team ID (team)</label>
            <input id="teamInput" name="team" value="starter-team" required />
          </div>
          <div class="row-2">
            <div class="field">
              <label for="stepsInput" data-i18n="labelSteps">Target Steps</label>
              <input id="stepsInput" name="steps" type="number" min="128" max="2000000" step="256" value="4096" />
            </div>
            <div class="field">
              <label for="envsInput" data-i18n="labelEnvs">Parallel Envs</label>
              <input id="envsInput" name="envs" type="number" min="2" max="32" value="4" />
            </div>
          </div>
          <div class="row-2">
            <div class="field">
              <label for="evalStepsInput" data-i18n="labelEvalSteps">Eval Steps</label>
              <input id="evalStepsInput" name="evalSteps" type="number" min="16" max="512" value="64" />
            </div>
            <div class="field">
              <label for="kartInput" data-i18n="labelKart">Kart ID</label>
              <input id="kartInput" name="kartId" value="demo_kart" />
            </div>
          </div>
          <div class="field">
            <label for="packInput" data-i18n="labelPack">BYOA Pack Dir (leave blank for built-in demo)</label>
            <input id="packInput" name="packDir" placeholder="./.rekart-arena-cache" />
          </div>
          <div class="field">
            <label for="trackInput" data-i18n="labelTrack">Track ID (optional)</label>
            <input id="trackInput" name="trackId" placeholder="village_R01" />
          </div>
          <button id="startBtn" type="submit" class="btn btn-primary" data-i18n="startBtn">Start Training</button>
        </form>
      </section>

      <section class="card">
        <h2><span data-i18n="runsTitle">Training Runs</span> <span id="runsCount" class="header-meta">0</span></h2>
        <div id="runsList" class="run-list"><div class="empty" data-i18n="noRuns">No training runs yet. Click above to start your first run.</div></div>
      </section>
    </aside>

    <section>
      <div class="card" id="activeRunCard">
        <h2>
          <span id="activeRunTitle">No run selected</span>
          <span id="activeRunPill" class="pill pill-stopped">Idle</span>
        </h2>

        <div class="progress-wrap" id="progress-bar">
          <div class="progress-header">
            <div class="progress-pct" id="progressPctText">0.0%</div>
            <div class="progress-meta" id="stepCountText">0 / 0 steps · Iter 0 / 0</div>
          </div>
          <div class="progress-track">
            <div class="progress-fill" id="progressBarFill"></div>
          </div>
        </div>

        <div class="stats-grid">
          <div class="stat">
            <div class="stat-label" data-i18n="statRewardLabel">Reward / Best</div>
            <div class="stat-val" id="statReward">—</div>
            <div class="stat-sub" id="statBestReward">Best: —</div>
          </div>
          <div class="stat">
            <div class="stat-label" data-i18n="statSpeedLabel">Speed (Avg / Max km/h)</div>
            <div class="stat-val" id="statSpeed">—</div>
            <div class="stat-sub" id="statMaxSpeed">Max: —</div>
          </div>
          <div class="stat">
            <div class="stat-label" data-i18n="statThroughputLabel">Throughput</div>
            <div class="stat-val" id="statSps">—</div>
            <div class="stat-sub" id="statElapsed">Elapsed: —</div>
          </div>
          <div class="stat">
            <div class="stat-label" data-i18n="statSubmissionLabel">Submission &amp; Verify</div>
            <div class="stat-val" id="statVerify">—</div>
            <div class="stat-sub" id="statTrack">Track: —</div>
          </div>
        </div>

        <div class="actions-bar">
          <button id="stopBtn" class="btn btn-danger" disabled data-i18n="stopBtn">Stop</button>
          <button id="verifyBtn" class="btn btn-success" disabled data-i18n="verifyBtn">Run Local Verify</button>
        </div>

        <div id="runErrorBox" class="verify-box fail" style="display:none;"></div>
        <div id="verifyResultBox" class="verify-box" style="display:none;"></div>

        <div class="charts-grid" style="margin-top:14px;">
          <div class="chart-box">
            <div class="chart-title"><span data-i18n="rewardChartTitle">Reward &amp; Best</span><span id="rewardRange"></span></div>
            <svg id="reward-chart" class="chart-svg" viewBox="0 0 420 150" preserveAspectRatio="none"></svg>
          </div>
          <div class="chart-box">
            <div class="chart-title"><span data-i18n="speedChartTitle">Speed (Avg &amp; Max km/h)</span><span id="speedRange"></span></div>
            <svg id="speed-chart" class="chart-svg" viewBox="0 0 420 150" preserveAspectRatio="none"></svg>
          </div>
        </div>

        <div id="cliNextSteps" style="display:none;margin-bottom:14px;">
          <div class="stat-label" data-i18n="cliCommandsLabel">Verify &amp; pack commands:</div>
          <pre class="code" id="cliCommandsText"></pre>
        </div>

        <h2 style="margin-top:6px;" data-i18n="telemetryTitle">Recent Iterations (Telemetry)</h2>
        <div style="overflow-x:auto;">
          <table>
            <thead>
              <tr>
                <th>Iter</th>
                <th>Steps</th>
                <th data-i18n="colProgress">Progress</th>
                <th>Reward</th>
                <th>Best</th>
                <th>Avg km/h</th>
                <th>Max km/h</th>
                <th>Steps/s</th>
              </tr>
            </thead>
            <tbody id="metricsBody">
              <tr><td colspan="8" style="text-align:center;color:var(--muted);" data-i18n="waitingData">Waiting for telemetry…</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <details class="card">
        <summary style="cursor:pointer;font-weight:700;font-size:14px;" data-i18n="externalTitle">Connect Custom Python / PyTorch Training (metrics.jsonl)</summary>
        <p style="font-size:13px;color:var(--muted);margin:10px 0 6px;" id="externalDesc">
          Any external training script (PyTorch PPO / BC, etc.) only needs to append JSON lines to <code>.rekart-arena-runs/&lt;run_id&gt;/metrics.jsonl</code> for automatic discovery and live charts:
        </p>
        <pre class="code">import json, pathlib, time
run_dir = pathlib.Path(".rekart-arena-runs/my-ppo-run")
run_dir.mkdir(parents=True, exist_ok=True)
with (run_dir / "metrics.jsonl").open("a", encoding="utf-8") as f:
    f.write(json.dumps({
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "iteration": step // 256, "step": step, "targetSteps": total_steps,
        "progressPct": round(step / total_steps * 100, 1),
        "reward": float(mean_rew), "bestReward": float(best_rew),
        "avgSpeedKmh": float(avg_spd), "maxSpeedKmh": float(max_spd),
        "stepsPerSec": int(sps)
    }) + "\\n")</pre>
      </details>
    </section>
  </main>

  <script>
    const I18N = {
      zh: {
        htmlLang: "zh-CN",
        docTitle: "ReKart Arena · 本地训练控制面板",
        brandTitle: "ReKart Arena · 本地训练控制面板",
        newRunTitle: "启动本地训练",
        labelTeam: "队伍标识 (team)",
        labelSteps: "目标步数",
        labelEnvs: "并行环境数",
        labelEvalSteps: "单轮步数",
        labelKart: "车型 ID",
        labelPack: "BYOA 赛道包目录（留空使用内置演示赛道）",
        labelTrack: "赛道 ID（可选）",
        startBtn: "开始训练",
        runsTitle: "训练记录",
        noRuns: "暂无训练记录，点击上方按钮开始第一次训练。",
        noSelected: "未选择训练任务",
        statRewardLabel: "奖励 (Reward / Best)",
        statSpeedLabel: "速度 (Avg / Max km/h)",
        statThroughputLabel: "模拟吞吐",
        statSubmissionLabel: "产物与预检",
        stopBtn: "停止训练",
        verifyBtn: "一键本地校验",
        verifyingBtn: "正在校验…",
        rewardChartTitle: "奖励曲线 (Reward & Best)",
        speedChartTitle: "速度曲线 (Avg & Max km/h)",
        cliCommandsLabel: "本地校验与打包命令：",
        telemetryTitle: "最近迭代明细",
        colProgress: "进度",
        waitingData: "等待训练数据…",
        waitingIter: "等待首轮迭代完成…",
        noChartData: "暂无曲线数据",
        externalTitle: "接入自定义 Python / PyTorch 训练脚本 (metrics.jsonl)",
        externalDesc: "任意外部训练脚本（如 PyTorch PPO / BC）只需向 <code>.rekart-arena-runs/&lt;run_id&gt;/metrics.jsonl</code> 追加一行 JSON，控制面板即可自动发现并实时绘制进度条与曲线：",
        status: { running: "运行中", completed: "已完成", stopped: "已停止", failed: "失败", idle: "空闲" },
        verifyState: { failed: "失败", ready: "已导出", stopped: "已停止", training: "训练中" },
        errPrefix: "训练失败: ",
        startFailPrefix: "启动失败: ",
        verifyPassPrefix: "本地预检 PASS",
        verifyFailPrefix: "本地预检 FAIL",
      },
      en: {
        htmlLang: "en",
        docTitle: "ReKart Arena · Local Training Control Panel",
        brandTitle: "ReKart Arena · Local Training Control Panel",
        newRunTitle: "Start Local Training",
        labelTeam: "Team ID (team)",
        labelSteps: "Target Steps",
        labelEnvs: "Parallel Envs",
        labelEvalSteps: "Eval Steps",
        labelKart: "Kart ID",
        labelPack: "BYOA Pack Dir (blank for built-in demo)",
        labelTrack: "Track ID (optional)",
        startBtn: "Start Training",
        runsTitle: "Training Runs",
        noRuns: "No training runs yet. Click above to start your first run.",
        noSelected: "No run selected",
        statRewardLabel: "Reward / Best",
        statSpeedLabel: "Speed (Avg / Max km/h)",
        statThroughputLabel: "Throughput",
        statSubmissionLabel: "Submission & Verify",
        stopBtn: "Stop",
        verifyBtn: "Run Local Verify",
        verifyingBtn: "Verifying…",
        rewardChartTitle: "Reward & Best",
        speedChartTitle: "Speed (Avg & Max km/h)",
        cliCommandsLabel: "Verify & pack commands:",
        telemetryTitle: "Recent Iterations (Telemetry)",
        colProgress: "Progress",
        waitingData: "Waiting for telemetry…",
        waitingIter: "Waiting for first iteration…",
        noChartData: "No chart data yet",
        externalTitle: "Connect Custom Python / PyTorch Training (metrics.jsonl)",
        externalDesc: "Any external training script (PyTorch PPO / BC, etc.) only needs to append JSON lines to <code>.rekart-arena-runs/&lt;run_id&gt;/metrics.jsonl</code> for automatic discovery and live charts:",
        status: { running: "Running", completed: "Completed", stopped: "Stopped", failed: "Failed", idle: "Idle" },
        verifyState: { failed: "Failed", ready: "Exported", stopped: "Stopped", training: "Training" },
        errPrefix: "Training failed: ",
        startFailPrefix: "Failed to start: ",
        verifyPassPrefix: "Pre-flight verify PASS",
        verifyFailPrefix: "Pre-flight verify FAIL",
      },
      ko: {
        htmlLang: "ko",
        docTitle: "ReKart Arena · 로컬 학습 제어판",
        brandTitle: "ReKart Arena · 로컬 학습 제어판",
        newRunTitle: "로컬 학습 시작",
        labelTeam: "팀 식별자 (team)",
        labelSteps: "목표 스텝",
        labelEnvs: "병렬 환경 수",
        labelEvalSteps: "평가 스텝",
        labelKart: "카트 ID",
        labelPack: "BYOA 트랙 팩 경로 (비워두면 데모 트랙)",
        labelTrack: "트랙 ID (선택)",
        startBtn: "학습 시작",
        runsTitle: "학습 기록",
        noRuns: "학습 기록이 없습니다. 위 버튼을 눌러 첫 학습을 시작하세요.",
        noSelected: "선택된 학습 없음",
        statRewardLabel: "보상 (Reward / Best)",
        statSpeedLabel: "속도 (Avg / Max km/h)",
        statThroughputLabel: "시뮬레이션 처리량",
        statSubmissionLabel: "제출물 및 검증",
        stopBtn: "학습 중지",
        verifyBtn: "로컬 검증 실행",
        verifyingBtn: "검증 중…",
        rewardChartTitle: "보상 추이 (Reward & Best)",
        speedChartTitle: "속도 추이 (Avg & Max km/h)",
        cliCommandsLabel: "검증 및 패키징 명령:",
        telemetryTitle: "최근 반복 로그",
        colProgress: "진행률",
        waitingData: "학습 데이터 대기 중…",
        waitingIter: "첫 번째 반복 완료 대기 중…",
        noChartData: "차트 데이터 없음",
        externalTitle: "커스텀 Python / PyTorch 학습 연동 (metrics.jsonl)",
        externalDesc: "외부 학습 스크립트(PyTorch PPO / BC 등)가 <code>.rekart-arena-runs/&lt;run_id&gt;/metrics.jsonl</code>에 JSON 줄을 추가하면 자동으로 인식하여 실시간 그래프를 표시합니다:",
        status: { running: "실행 중", completed: "완료", stopped: "중지됨", failed: "실패", idle: "대기" },
        verifyState: { failed: "실패", ready: "내보내기 완료", stopped: "중지됨", training: "학습 중" },
        errPrefix: "학습 실패: ",
        startFailPrefix: "시작 실패: ",
        verifyPassPrefix: "로컬 검증 PASS",
        verifyFailPrefix: "로컬 검증 FAIL",
      },
    };

    function detectLocale() {
      try {
        const saved = localStorage.getItem("rekart_dashboard_lang");
        if (saved && I18N[saved]) return saved;
      } catch {}
      const nav = (navigator.language || "en").toLowerCase();
      if (nav.startsWith("zh")) return "zh";
      if (nav.startsWith("ko")) return "ko";
      return "en";
    }

    const state = { locale: detectLocale(), runs: [], selectedRunId: null, detail: null, verifying: false };
    function t() { return I18N[state.locale] || I18N.en; }

    function applyStaticLocale() {
      const d = t();
      document.documentElement.lang = d.htmlLang;
      document.title = d.docTitle;
      document.getElementById("brandTitle").textContent = d.brandTitle;
      document.getElementById("externalDesc").innerHTML = d.externalDesc;
      document.querySelectorAll("[data-i18n]").forEach((el) => {
        const key = el.getAttribute("data-i18n");
        if (key && typeof d[key] === "string") el.textContent = d[key];
      });
      if (state.verifying) document.getElementById("verifyBtn").textContent = d.verifyingBtn;
      if (!state.detail) {
        document.getElementById("activeRunTitle").textContent = d.noSelected;
        const pill = document.getElementById("activeRunPill");
        pill.textContent = d.status.idle;
      }
      document.querySelectorAll("#dashboardLangSwitch .lang-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-lang") === state.locale);
      });
    }

    document.querySelectorAll("#dashboardLangSwitch .lang-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lang = btn.getAttribute("data-lang");
        if (!I18N[lang]) return;
        state.locale = lang;
        try { localStorage.setItem("rekart_dashboard_lang", lang); } catch {}
        applyStaticLocale();
        renderRunsList();
        renderDetail();
      });
    });

    function statusLabel(s) {
      const st = t().status;
      if (s === "running" || s === "starting") return [st.running, "pill-running"];
      if (s === "completed") return [st.completed, "pill-completed"];
      if (s === "stopped") return [st.stopped, "pill-stopped"];
      if (s === "failed") return [st.failed, "pill-failed"];
      return [s || st.idle, "pill-stopped"];
    }

    function fmtNum(v, d = 1) {
      return typeof v === "number" && Number.isFinite(v) ? v.toFixed(d) : "—";
    }

    function renderLineChart(svgEl, rangeEl, seriesList, unit = "") {
      const W = 420, H = 150, pad = 12;
      const allVals = [];
      for (const s of seriesList) {
        for (const v of s.values) {
          if (typeof v === "number" && Number.isFinite(v)) allVals.push(v);
        }
      }
      if (allVals.length === 0) {
        svgEl.innerHTML = '<text x="210" y="78" text-anchor="middle" fill="#94a3b8" font-size="12">' + t().noChartData + '</text>';
        rangeEl.textContent = "";
        return;
      }
      let lo = Math.min(...allVals);
      let hi = Math.max(...allVals);
      if (Math.abs(hi - lo) < 1e-6) { lo -= 1; hi += 1; }
      rangeEl.textContent = lo.toFixed(1) + " ~ " + hi.toFixed(1) + unit;

      const gridLines = [0, 0.5, 1].map((tVal) => {
        const y = pad + (H - 2 * pad) * tVal;
        return '<line x1="' + pad + '" y1="' + y.toFixed(1) + '" x2="' + (W - pad) + '" y2="' + y.toFixed(1) + '" stroke="#e2e8f0" stroke-width="1" />';
      }).join("");

      const paths = seriesList.map((s) => {
        const vals = s.values;
        if (vals.length === 0) return "";
        const pts = vals.map((v, idx) => {
          const x = vals.length === 1 ? W / 2 : pad + ((W - 2 * pad) * idx) / (vals.length - 1);
          const y = H - pad - ((v - lo) / (hi - lo)) * (H - 2 * pad);
          return x.toFixed(1) + "," + y.toFixed(1);
        });
        if (pts.length === 1) {
          const [cx, cy] = pts[0].split(",");
          return '<circle cx="' + cx + '" cy="' + cy + '" r="4" fill="' + s.color + '" />';
        }
        return '<polyline fill="none" stroke="' + s.color + '" stroke-width="' + (s.width || 2) + '" points="' + pts.join(" ") + '" />';
      }).join("");

      svgEl.innerHTML = gridLines + paths;
    }

    function renderRunsList() {
      const el = document.getElementById("runsList");
      document.getElementById("runsCount").textContent = String(state.runs.length);
      if (state.runs.length === 0) {
        el.innerHTML = '<div class="empty">' + t().noRuns + '</div>';
        return;
      }
      el.innerHTML = "";
      for (const r of state.runs) {
        const [label, cls] = statusLabel(r.status);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "run-item" + (r.runId === state.selectedRunId ? " active" : "");
        btn.innerHTML =
          '<div class="run-item-top"><span>' + r.runId + '</span><span class="pill ' + cls + '">' + label + '</span></div>' +
          '<div class="run-item-sub"><span>' + fmtNum(r.progressPct, 1) + '% (' + (r.currentStep || 0) + '/' + (r.targetSteps || 0) + ')</span><span>Best ' + fmtNum(r.bestReward, 2) + '</span></div>';
        btn.addEventListener("click", () => {
          state.selectedRunId = r.runId;
          renderRunsList();
          refreshDetail();
        });
        el.appendChild(btn);
      }
    }

    function renderDetail() {
      const d = state.detail;
      if (!d || !d.run) return;
      const loc = t();
      const r = d.run;
      const metrics = d.metrics || [];
      const [label, cls] = statusLabel(r.status);

      document.getElementById("activeRunTitle").textContent = r.runId + " · " + (r.team || "");
      const pill = document.getElementById("activeRunPill");
      pill.textContent = label;
      pill.className = "pill " + cls;

      const pct = Math.max(0, Math.min(100, Number(r.progressPct) || 0));
      document.getElementById("progressPctText").textContent = pct.toFixed(1) + "%";
      document.getElementById("progressBarFill").style.width = pct.toFixed(1) + "%";
      document.getElementById("stepCountText").textContent =
        (r.currentStep || 0) + " / " + (r.targetSteps || 0) + " steps · Iter " + (r.iteration || 0) + " / " + (r.totalIterations || 0);

      document.getElementById("statReward").textContent = fmtNum(r.latestReward, 2);
      document.getElementById("statBestReward").textContent = "Best: " + fmtNum(r.bestReward, 2);
      document.getElementById("statSpeed").textContent = fmtNum(r.avgSpeedKmh, 1);
      document.getElementById("statMaxSpeed").textContent = "Max: " + fmtNum(r.maxSpeedKmh, 1) + " km/h";
      document.getElementById("statSps").textContent = (r.stepsPerSec || 0) + " /s";
      document.getElementById("statElapsed").textContent = "Elapsed: " + fmtNum((r.elapsedMs || 0) / 1000, 1) + " s";
      document.getElementById("statTrack").textContent = "Track: " + (r.trackId || "—");

      const runErrorBox = document.getElementById("runErrorBox");
      if (r.error) {
        runErrorBox.style.display = "block";
        runErrorBox.textContent = loc.errPrefix + r.error;
      } else {
        runErrorBox.style.display = "none";
        runErrorBox.textContent = "";
      }

      const verifyEl = document.getElementById("statVerify");
      const verifyBox = document.getElementById("verifyResultBox");
      if (d.verifyResult) {
        const ok = Boolean(d.verifyResult.ok);
        verifyEl.textContent = ok ? "PASS" : "FAIL";
        verifyBox.style.display = "block";
        verifyBox.className = "verify-box " + (ok ? "ok" : "fail");
        const m = d.verifyResult.metrics || {};
        const onnx = d.verifyResult.onnx || {};
        verifyBox.textContent = ok
          ? loc.verifyPassPrefix + " · MACs=" + (onnx.macs || 0) + " · Sampler P99=" + fmtNum(m.samplerP99Ms, 3) + "ms · Model P99=" + fmtNum(m.modelP99Ms, 3) + "ms · Determinism=OK"
          : loc.verifyFailPrefix + " · " + JSON.stringify(d.verifyResult.errors || []);
      } else {
        verifyEl.textContent = r.status === "failed" ? loc.verifyState.failed : r.submissionReady ? loc.verifyState.ready : r.status === "stopped" ? loc.verifyState.stopped : loc.verifyState.training;
        verifyBox.style.display = "none";
      }

      document.getElementById("stopBtn").disabled = !(r.managedActive && (r.status === "running" || r.status === "starting"));
      document.getElementById("verifyBtn").disabled = !r.submissionReady || state.verifying;

      const cliBox = document.getElementById("cliNextSteps");
      if (r.submissionReady && r.submissionDir) {
        cliBox.style.display = "block";
        document.getElementById("cliCommandsText").textContent =
          "node arena/cli/rekart-arena.mjs verify " + r.submissionDir + "\\n" +
          "node arena/cli/rekart-arena.mjs pack " + r.submissionDir + " --out ./" + r.runId + ".zip";
      } else {
        cliBox.style.display = "none";
      }

      renderLineChart(
        document.getElementById("reward-chart"),
        document.getElementById("rewardRange"),
        [
          { color: "#93c5fd", width: 1.5, values: metrics.map((x) => Number(x.reward)) },
          { color: "#2563eb", width: 2.5, values: metrics.map((x) => Number(x.bestReward)) },
        ]
      );
      renderLineChart(
        document.getElementById("speed-chart"),
        document.getElementById("speedRange"),
        [
          { color: "#6ee7b7", width: 1.5, values: metrics.map((x) => Number(x.avgSpeedKmh)) },
          { color: "#059669", width: 2.5, values: metrics.map((x) => Number(x.maxSpeedKmh)) },
        ],
        " km/h"
      );

      const tbody = document.getElementById("metricsBody");
      const recent = metrics.slice(-12).reverse();
      if (recent.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--muted);">' + loc.waitingIter + '</td></tr>';
      } else {
        tbody.innerHTML = recent.map((m) =>
          "<tr>" +
          "<td>#" + (m.iteration ?? "—") + "</td>" +
          "<td>" + (m.step ?? 0) + "</td>" +
          "<td>" + fmtNum(m.progressPct, 1) + "%</td>" +
          "<td>" + fmtNum(m.reward, 2) + "</td>" +
          "<td>" + fmtNum(m.bestReward, 2) + "</td>" +
          "<td>" + fmtNum(m.avgSpeedKmh, 1) + "</td>" +
          "<td>" + fmtNum(m.maxSpeedKmh, 1) + "</td>" +
          "<td>" + (m.stepsPerSec ?? 0) + "</td>" +
          "</tr>"
        ).join("");
      }
    }

    async function refreshRuns() {
      const res = await fetch("/api/runs");
      const data = await res.json();
      state.runs = data.runs || [];
      if (!state.selectedRunId && state.runs.length > 0) {
        state.selectedRunId = state.runs[0].runId;
      }
      renderRunsList();
    }

    async function refreshDetail() {
      if (!state.selectedRunId) return;
      const res = await fetch("/api/runs/" + encodeURIComponent(state.selectedRunId));
      if (!res.ok) return;
      state.detail = await res.json();
      renderDetail();
    }

    document.getElementById("startForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("startBtn");
      btn.disabled = true;
      try {
        const fd = new FormData(e.target);
        const payload = {
          team: fd.get("team"),
          steps: Number(fd.get("steps")),
          envs: Number(fd.get("envs")),
          evalSteps: Number(fd.get("evalSteps")),
          kartId: fd.get("kartId"),
          packDir: String(fd.get("packDir") || "").trim() || null,
          trackId: String(fd.get("trackId") || "").trim() || null,
        };
        const res = await fetch("/api/runs/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to start");
        state.selectedRunId = data.runId;
        await refreshRuns();
        await refreshDetail();
      } catch (err) {
        alert(t().startFailPrefix + err.message);
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("stopBtn").addEventListener("click", async () => {
      if (!state.selectedRunId) return;
      await fetch("/api/runs/" + encodeURIComponent(state.selectedRunId) + "/stop", { method: "POST" });
      await refreshRuns();
      await refreshDetail();
    });

    document.getElementById("verifyBtn").addEventListener("click", async () => {
      if (!state.selectedRunId) return;
      const btn = document.getElementById("verifyBtn");
      state.verifying = true;
      btn.disabled = true;
      btn.textContent = t().verifyingBtn;
      try {
        await fetch("/api/runs/" + encodeURIComponent(state.selectedRunId) + "/verify", { method: "POST" });
        await refreshDetail();
        await refreshRuns();
      } finally {
        state.verifying = false;
        btn.textContent = t().verifyBtn;
        btn.disabled = false;
      }
    });

    applyStaticLocale();
    async function pollLoop() {
      try {
        await refreshRuns();
        await refreshDetail();
      } catch {}
      const activeRunning = state.runs.some((r) => r.status === "running" || r.status === "starting");
      setTimeout(pollLoop, activeRunning ? 500 : 2000);
    }
    pollLoop();
  </script>
</body>
</html>`;
}

export function createDashboardServer({
  runsDir = path.join(process.cwd(), ".rekart-arena-runs"),
} = {}) {
  const resolvedRunsDir = path.resolve(runsDir);
  fs.mkdirSync(resolvedRunsDir, { recursive: true });

  const activeRuns = new Map();
  let bannedKartsCache = null;

  function loadBannedKarts() {
    if (!bannedKartsCache && fs.existsSync(BANNED_KARTS_PATH)) {
      bannedKartsCache = JSON.parse(fs.readFileSync(BANNED_KARTS_PATH, "utf8"));
    }
    return bannedKartsCache;
  }

  function spawnTrainingRun(body) {
    const team = String(body.team || "starter-team").trim() || "starter-team";
    const steps = Math.max(64, Math.min(2_000_000, Math.trunc(Number(body.steps) || 4096)));
    const envs = Math.max(2, Math.min(32, Math.trunc(Number(body.envs) || 4)));
    const evalSteps = Math.max(16, Math.min(512, Math.trunc(Number(body.evalSteps) || 64)));
    const seed = Number.isFinite(Number(body.seed)) ? Math.trunc(Number(body.seed)) : 42;
    const stepDelayMs = Math.max(0, Math.min(5000, Math.trunc(Number(body.stepDelayMs) || 0)));
    const kartId = String(body.kartId || "demo_kart").trim() || "demo_kart";
    const packDir = body.packDir ? path.resolve(String(body.packDir)) : null;
    const trackId = body.trackId ? String(body.trackId).trim() : null;
    const runId = body.runId && isValidRunId(String(body.runId))
      ? String(body.runId)
      : createDefaultRunId(team);

    const runDir = path.join(resolvedRunsDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const initialStatus = {
      schema: TRAINING_STATUS_SCHEMA,
      runId,
      team,
      engineId: "rekart_phys",
      trackId: trackId || "arena_verify_track",
      kartId,
      packDir,
      status: "starting",
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      elapsedMs: 0,
      currentStep: 0,
      targetSteps: steps,
      progressPct: 0,
      iteration: 0,
      totalIterations: Math.max(1, Math.ceil(steps / (envs * evalSteps))),
      numEnvs: envs,
      evalSteps,
      stepsPerSec: 0,
      latestReward: 0,
      bestReward: null,
      avgSpeedKmh: 0,
      maxSpeedKmh: 0,
      submissionDir: null,
      error: null,
    };
    fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify(initialStatus, null, 2) + "\n", "utf8");

    const cliArgs = [
      TRAIN_SCRIPT_PATH,
      "--team", team,
      "--steps", String(steps),
      "--envs", String(envs),
      "--eval-steps", String(evalSteps),
      "--seed", String(seed),
      "--kart-id", kartId,
      "--runs-dir", resolvedRunsDir,
      "--run-id", runId,
    ];
    if (packDir) cliArgs.push("--pack", packDir);
    if (trackId) cliArgs.push("--track", trackId);
    if (stepDelayMs > 0) cliArgs.push("--step-delay-ms", String(stepDelayMs));

    const child = spawn(process.execPath, cliArgs, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrChunks = [];
    child.stderr.on("data", (chunk) => {
      if (stderrChunks.length < 20) stderrChunks.push(chunk.toString("utf8"));
    });

    const entry = { child, startedAt: nowIso, stopRequested: false };
    activeRuns.set(runId, entry);

    child.once("close", (code, signal) => {
      activeRuns.delete(runId);
      const stPath = path.join(runDir, "status.json");
      const current = readJsonSafe(stPath);
      if (current && (current.status === "starting" || current.status === "running")) {
        const endIso = new Date().toISOString();
        current.status = entry.stopRequested || signal ? "stopped" : code === 0 ? "completed" : "failed";
        current.updatedAt = endIso;
        current.finishedAt = endIso;
        if (current.status === "failed") {
          current.error = stderrChunks.join("").trim() || `Trainer exited with code ${code}`;
        }
        fs.writeFileSync(stPath, JSON.stringify(current, null, 2) + "\n", "utf8");
      }
    });

    return { runId, run: initialStatus };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = urlObj.pathname;

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = renderDashboardHtml(resolvedRunsDir);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          runsDir: resolvedRunsDir,
          activeProcesses: activeRuns.size,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/runs") {
        sendJson(res, 200, {
          ok: true,
          runsDir: resolvedRunsDir,
          runs: listAllRuns(resolvedRunsDir, activeRuns),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/runs/start") {
        const body = await readJsonBody(req);
        const started = spawnTrainingRun(body);
        sendJson(res, 201, { ok: true, ...started });
        return;
      }

      const runMatch = pathname.match(/^\/api\/runs\/([^/]+?)(?:\/(stop|verify))?$/);
      if (runMatch) {
        let runId;
        try {
          runId = decodeURIComponent(runMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid runId encoding" });
          return;
        }
        if (!isValidRunId(runId)) {
          sendJson(res, 400, { ok: false, error: "Invalid runId format" });
          return;
        }
        const action = runMatch[2] || "";

        if (req.method === "GET" && !action) {
          const detail = readRunDetail(resolvedRunsDir, runId, activeRuns);
          if (!detail) {
            sendJson(res, 404, { ok: false, error: `Run not found: ${runId}` });
            return;
          }
          sendJson(res, 200, { ok: true, ...detail });
          return;
        }

        if (req.method === "POST" && action === "stop") {
          const active = activeRuns.get(runId);
          if (!active) {
            sendJson(res, 404, { ok: false, error: `Run is not actively running: ${runId}` });
            return;
          }
          active.stopRequested = true;
          active.child.kill("SIGTERM");
          sendJson(res, 200, { ok: true, runId, stopping: true });
          return;
        }

        if (req.method === "POST" && action === "verify") {
          const detail = readRunDetail(resolvedRunsDir, runId, activeRuns);
          if (!detail || !detail.run.submissionReady || !detail.run.submissionDir) {
            sendJson(res, 400, { ok: false, error: "Submission not yet exported for this run" });
            return;
          }
          const verifyRes = await verifySubmission(detail.run.submissionDir, {
            steps: 64,
            blacklist: loadBannedKarts(),
            packDir: detail.run.packDir || null,
            trackId: detail.run.trackId && detail.run.packDir ? detail.run.trackId : null,
          });
          const onnxSum = verifyRes.phases?.onnxAudit?.summary || null;
          const summary = {
            ok: Boolean(verifyRes.ok),
            verifiedAt: new Date().toISOString(),
            errors: verifyRes.errors || [],
            warnings: verifyRes.warnings || [],
            metrics: verifyRes.metrics || null,
            onnx: onnxSum
              ? {
                  macs: Number(onnxSum.totalMacs) || 0,
                  hiddenStateBytes: Number(onnxSum.hiddenStateBytes) || 0,
                  opTypes: Array.isArray(onnxSum.opTypes) ? onnxSum.opTypes : [],
                }
              : null,
            determinism: verifyRes.phases?.determinism || null,
          };
          fs.writeFileSync(
            path.join(resolvedRunsDir, runId, "verify.json"),
            JSON.stringify(summary, null, 2) + "\n",
            "utf8"
          );
          sendJson(res, 200, { ok: true, runId, verifyResult: summary });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
    }
  });

  async function closeAll() {
    const waitExits = [];
    for (const [, entry] of activeRuns) {
      waitExits.push(
        new Promise((resolve) => {
          entry.child.once("close", resolve);
          try {
            entry.child.kill("SIGTERM");
          } catch {
            resolve();
          }
        })
      );
    }
    await Promise.all(waitExits);
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  }

  return {
    server,
    runsDir: resolvedRunsDir,
    activeRuns,
    closeAll,
  };
}

function parseCliArgs(argv) {
  const opts = {
    host: "127.0.0.1",
    port: 4180,
    runsDir: path.join(process.cwd(), ".rekart-arena-runs"),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--host" && argv[i + 1]) opts.host = argv[++i];
    else if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === "--runs-dir" && argv[i + 1]) opts.runsDir = argv[++i];
    else throw new Error(`Unknown argument for dashboard: ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`ReKart Arena — Local Training Control Panel

Usage:
  node arena/cli/rekart-arena.mjs dashboard [options]

Options:
  --host <addr>      Bind host (default: 127.0.0.1)
  --port <port>      Bind port (default: 4180)
  --runs-dir <dir>   Runs telemetry folder (default: ./.rekart-arena-runs)`);
    return;
  }

  const handle = createDashboardServer({ runsDir: opts.runsDir });
  await new Promise((resolve, reject) => {
    handle.server.once("error", reject);
    handle.server.listen(opts.port, opts.host, resolve);
  });
  const addr = handle.server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : opts.port;
  console.log(
    `ReKart Arena Training Control Panel listening at http://${opts.host}:${actualPort}/ (runsDir=${handle.runsDir})`
  );

  const shutdown = () => {
    handle.closeAll().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error(`FAIL dashboard: ${err.message || err}`);
    process.exit(1);
  });
}
