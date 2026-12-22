#!/usr/bin/env node
/*
 * ReKart Arena — Local Training Control Panel & 3D Replay Studio Server (`rekart-arena dashboard`)
 *
 * Zero-dependency browser UI + JSON/Binary API for competitors and AI coding assistants:
 *   1. Launch & monitor starter RL training directly on local `rekart_phys.wasm`
 *      (with pluggable samplers: minimal_state, lidar_1d, waypoints_ego, grid_2d)
 *   2. Visualize external Python/PyTorch training runs writing `metrics.jsonl`
 *   3. Trigger one-click `rekart-arena verify` pre-flight checks
 *   4. Watch 3D single-car TT, 2–8 AI battle, ghost comparisons, and imported `.ksv` replays
 *      using the competitor's own local unpacked official art on demand (zero keys or commercial
 *      assets shipped in this repository)
 *
 * Zero external npm dependencies; Node.js built-ins + local ESM modules only.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ARENA_PHYSICS_STEP_DT_MS,
  ARENA_STEP_DT_MS,
  arenaDurationMsToSteps,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  DEFAULT_TRAINING_DEFAULTS,
  formatResolvedPathsLog,
  getLocalConfigPath,
  inspectLocalPathWarnings,
  normalizeTrainingDefaults,
  readLocalConfig,
  resolveLocalEnvironment,
  writeLocalConfig,
} from "../cli/local-config.mjs";
import { DEFAULT_VERIFY_STEPS, verifySubmission } from "../cli/rekart-arena-verify.mjs";
import {
  clearArtBridgeCaches,
  getTrackArtBundle,
  listAvailablePackAssets,
  readKartArtModel,
  readKartTextureAsset,
  readTrackKtrkBytes,
  readTrackSidecarsForReplay,
  readTrackSkydomeKtrk,
  readTrackTextureAsset,
  resolveArtSource,
} from "./art-bridge.mjs";
import {
  importKsvToReplay,
  importKsvxToReplay,
  isValidReplayId,
  listReplays,
  loadReplayById,
  loadReplayKsvById,
  loadReplayKsvxById,
  recordReplay,
} from "./replay-runner.mjs";
import { isKsvxBinary } from "../verify-physics/ksvx-codec.mjs";
import { TRAINING_STATUS_SCHEMA, createDefaultRunId } from "./train-starter.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const TRAIN_SCRIPT_PATH = path.resolve(__dirname, "train-starter.mjs");
const BANNED_KARTS_PATH = path.resolve(__dirname, "..", "byoa", "banned-karts.json");
const STARTER_RULE_BOT_DIR = path.resolve(__dirname, "..", "starter-kit", "01_rule_bot");

const STATIC_ESM_WHITELIST = Object.freeze({
  "/vendor/three.module.js": path.resolve(REPO_ROOT, "WebClient", "public", "vendor", "three.module.js"),
  "/vendor/three.core.js": path.resolve(REPO_ROOT, "WebClient", "public", "vendor", "three.core.js"),
  "/vendor/fflate.js": path.resolve(REPO_ROOT, "WebClient", "public", "vendor", "fflate.js"),
  "/play/ksvx-codec.js": path.resolve(REPO_ROOT, "WebClient", "public", "play", "ksvx-codec.js"),
  "/play/ksvx-bin.js": path.resolve(REPO_ROOT, "WebClient", "public", "play", "ksvx-bin.js"),
  "/engine/coord-frame.js": path.resolve(
    REPO_ROOT,
    "WebClient",
    "public",
    "engine",
    "coord-frame.js"
  ),
  "/engine/rekart-phys-obstacles.js": path.resolve(
    REPO_ROOT,
    "WebClient",
    "public",
    "engine",
    "rekart-phys-obstacles.js"
  ),
  "/dashboard/dds-decoder.js": path.resolve(__dirname, "dds-decoder.js"),
  "/dashboard/geometry-normals.js": path.resolve(__dirname, "geometry-normals.js"),
  "/dashboard/replay-viewer.js": path.resolve(__dirname, "replay-viewer.js"),
  "/dashboard/replay-panel.js": path.resolve(__dirname, "replay-panel.js"),
});

const VALID_RUN_ID_RX = /^[a-zA-Z0-9_-]{1,80}$/;
const VALID_ASSET_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const VALID_KART_SLOTS = new Set(["0", "1", "2", "shadow"]);

function isValidRunId(runId) {
  return typeof runId === "string" && VALID_RUN_ID_RX.test(runId);
}

function isSafeAssetId(id) {
  if (typeof id !== "string" || !id) return false;
  if (id === "." || id === ".." || id.includes("..") || id.includes("/") || id.includes("\\") || id.includes("\0")) {
    return false;
  }
  return VALID_ASSET_ID_RX.test(id);
}

function isSafeTexNameParam(name) {
  if (typeof name !== "string" || !name.trim() || name.length > 256) return false;
  if (name.includes("..") || name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return true;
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

  // Surface auto-saved run replays using unambiguous `<runId>--<stem>` public IDs
  const runReplaysDir = path.join(runDir, "replays");
  const bestStem = status.bestReplayId || "best";
  const latestStem = status.latestReplayId || "latest";
  const hasBestReplay =
    fs.existsSync(path.join(runReplaysDir, `${bestStem}.ksvx`)) ||
    fs.existsSync(path.join(runReplaysDir, `${bestStem}.replay.json`));
  const hasLatestReplay =
    fs.existsSync(path.join(runReplaysDir, `${latestStem}.ksvx`)) ||
    fs.existsSync(path.join(runReplaysDir, `${latestStem}.replay.json`));
  status.bestReplayPublicId = hasBestReplay ? `${runId}--${bestStem}` : null;
  status.latestReplayPublicId = hasLatestReplay ? `${runId}--${latestStem}` : null;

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

function listDiscoverableSubmissions(runsDir, activeRuns) {
  const out = [];
  if (fs.existsSync(path.join(STARTER_RULE_BOT_DIR, "manifest.json"))) {
    const manifest = readJsonSafe(path.join(STARTER_RULE_BOT_DIR, "manifest.json"));
    out.push({
      kind: "starter",
      label: "Starter · 01_rule_bot",
      path: STARTER_RULE_BOT_DIR,
      kartId: (manifest && manifest.kartId) || "demo_kart",
      team: (manifest && manifest.team) || "starter-rule-bot",
    });
  }
  const runs = listAllRuns(runsDir, activeRuns);
  for (const r of runs) {
    if (!r.submissionReady || !r.submissionDir) continue;
    out.push({
      kind: "run",
      runId: r.runId,
      label: `Run · ${r.team || r.runId} (${r.runId})`,
      path: r.submissionDir,
      kartId: r.kartId || "demo_kart",
      team: r.team || r.runId,
    });
  }
  return out;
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

function sendBytes(res, statusCode, data, contentType, extraHeaders = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "Content-Length": buf.byteLength,
    ...extraHeaders,
  });
  res.end(buf);
}

function readRawBody(req, maxBytes = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeds ${Math.round(maxBytes / 1024)} KB limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const buf = await readRawBody(req, maxBytes);
  const raw = buf.toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON body: ${err.message}`);
  }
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
      padding: 12px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .header-left { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; }
    .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--blue); display: inline-block; }
    .tab-switch { display: inline-flex; gap: 4px; background: #f1f5f9; padding: 3px; border-radius: 9px; }
    .tab-btn {
      border: 0; background: transparent; color: var(--muted); font-size: 13px; font-weight: 700;
      padding: 6px 14px; border-radius: 7px; cursor: pointer; font-family: inherit;
    }
    .tab-btn.active { background: #fff; color: var(--blue); box-shadow: 0 1px 3px rgba(15,23,42,0.1); }
    .header-right { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    .header-meta { font-size: 12px; color: var(--muted); font-family: var(--mono); max-width: 100%; overflow-wrap: anywhere; }
    .lang-switch { display: inline-flex; gap: 4px; background: #f1f5f9; padding: 3px; border-radius: 8px; }
    .lang-btn {
      border: 0; background: transparent; color: var(--muted); font-size: 12px; font-weight: 600;
      padding: 4px 8px; border-radius: 6px; cursor: pointer; font-family: inherit;
    }
    .lang-btn.active { background: #fff; color: var(--text); box-shadow: 0 1px 2px rgba(15,23,42,0.08); }
    main {
      max-width: 1380px;
      margin: 18px auto 40px;
      padding: 0 20px;
    }
    .tab-pane { display: none; }
    .tab-pane.active {
      display: grid;
      grid-template-columns: 330px minmax(0, 1fr);
      gap: 20px;
      align-items: start;
    }
    .tab-pane > aside,
    .tab-pane > section {
      min-width: 0;
    }
    @media (max-width: 1100px) {
      .tab-pane.active { grid-template-columns: minmax(0, 1fr); }
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
      margin-bottom: 16px;
      min-width: 0;
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 15px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .field { margin-bottom: 10px; }
    .field label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; font-weight: 600; }
    .field input, .field select {
      width: 100%;
      padding: 8px 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 13px;
      font-family: inherit;
      background: #fff;
      color: var(--text);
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
      text-decoration: none;
      font-family: inherit;
    }
    .btn-sm { padding: 4px 10px; font-size: 12px; }
    .btn-primary { background: var(--blue); border-color: var(--blue); color: #fff; width: 100%; }
    .btn-accent { background: var(--blue-soft); border-color: #bfdbfe; color: var(--blue); }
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
    .run-item-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; min-width: 0; }
    .run-item-top > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .replay-id-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 210px; }
    .run-item-sub { font-size: 12px; color: var(--muted); margin-top: 4px; display: flex; justify-content: space-between; gap: 8px; align-items: center; }
    .ksv-link { color: var(--blue); font-weight: 700; text-decoration: none; font-family: var(--mono); }
    .ksv-link:hover { text-decoration: underline; }
    .pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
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
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .stat {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      background: #fafcff;
      min-width: 0;
    }
    .stat-label { font-size: 12px; color: var(--muted); }
    .stat-val { font-size: 18px; font-weight: 800; margin-top: 4px; font-family: var(--mono); }
    .stat-sub { font-size: 11px; color: var(--muted); margin-top: 2px; font-family: var(--mono); overflow-wrap: anywhere; }
    .charts-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin-bottom: 16px; }
    @media (max-width: 760px) { .charts-grid { grid-template-columns: minmax(0, 1fr); } }
    .chart-box {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      background: #fff;
      min-width: 0;
    }
    .chart-title { font-size: 12px; font-weight: 700; color: var(--muted); margin-bottom: 6px; display: flex; justify-content: space-between; gap: 8px; }
    .chart-svg { width: 100%; height: 150px; display: block; }
    .actions-bar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
    .verify-box {
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 12px;
      margin-top: 8px;
      border: 1px solid var(--border);
      background: #f8fafc;
      word-break: break-word;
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
      max-width: 100%;
      overflow-x: auto;
      white-space: pre;
    }
    #cliCommandsText {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .table-scroll {
      width: 100%;
      max-width: 100%;
      overflow-x: auto;
    }
    .config-btn-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .config-btn-row .btn { width: 100%; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; font-family: var(--mono); }
    th, td { padding: 6px 8px; border-bottom: 1px solid var(--border); text-align: right; }
    th:first-child, td:first-child { text-align: left; }
    th { color: var(--muted); font-weight: 600; }
    .empty { color: var(--muted); font-size: 13px; padding: 12px 0; }

    /* Replay Studio Specific Layout */
    .racer-row { margin-bottom: 8px; }
    .racer-row-top { display: flex; gap: 6px; align-items: center; }
    .racer-slot { font-size: 11px; font-weight: 700; font-family: var(--mono); color: var(--muted); min-width: 24px; }
    .racer-select { flex: 1; padding: 6px 8px; border: 1px solid var(--border); border-radius: 7px; font-size: 12px; background: #fff; }
    .racer-custom-input { width: 100%; margin-top: 5px; padding: 6px 8px; border: 1px solid var(--border); border-radius: 7px; font-size: 12px; font-family: var(--mono); }
    .dropzone {
      border: 1.5px dashed #94a3b8;
      border-radius: 10px;
      padding: 14px 12px;
      text-align: center;
      font-size: 12px;
      color: var(--muted);
      cursor: pointer;
      background: #f8fafc;
      transition: border-color 0.15s, background 0.15s;
    }
    .dropzone:hover, .dropzone.drag-over { border-color: var(--blue); background: var(--blue-soft); color: var(--blue); }
    .art-path-detail { font-size: 11px; color: var(--muted); font-family: var(--mono); margin-bottom: 10px; word-break: break-all; }

    .stage-card { padding: 14px 16px; }
    .stage-header { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
    .stage-title-group { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .stage-title { font-size: 15px; font-weight: 700; }

    .viewport-shell {
      position: relative;
      width: 100%;
      height: 540px;
      background: #0f172a;
      border-radius: 10px;
      overflow: hidden;
      border: 1px solid #1e293b;
    }
    @media (max-width: 960px) { .viewport-shell { height: 420px; } }
    #replayViewportCanvas { width: 100%; height: 100%; }
    .viewport-empty {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #cbd5e1;
      font-size: 14px;
      background: rgba(15, 23, 42, 0.75);
      padding: 24px;
      text-align: center;
      z-index: 6;
    }

    /* Live 3D HUD Overlays */
    .hud-standings {
      position: absolute;
      top: 12px;
      left: 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      z-index: 4;
      max-width: 240px;
    }
    .hud-split {
      background: rgba(15, 23, 42, 0.82);
      color: #f8fafc;
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 700;
      padding: 4px 9px;
      border-radius: 7px;
      border: 1px solid rgba(148, 163, 184, 0.3);
      align-self: flex-start;
    }
    .hud-split.ahead { color: #34d399; border-color: rgba(52, 211, 153, 0.5); }
    .hud-split.behind { color: #f87171; border-color: rgba(248, 113, 113, 0.5); }
    .hud-car-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 9px;
      border-radius: 7px;
      border: 1px solid rgba(148, 163, 184, 0.22);
      background: rgba(15, 23, 42, 0.72);
      color: #e2e8f0;
      font-size: 12px;
      cursor: pointer;
      font-family: inherit;
      text-align: left;
    }
    .hud-car-row.focused { border-color: #60a5fa; background: rgba(37, 99, 235, 0.65); color: #fff; }
    .hud-rank { font-family: var(--mono); font-weight: 800; color: #93c5fd; min-width: 22px; }
    .hud-car-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hud-car-spd { font-family: var(--mono); font-size: 11px; color: #cbd5e1; }

    .hud-telemetry {
      position: absolute;
      bottom: 12px;
      left: 12px;
      background: rgba(15, 23, 42, 0.78);
      backdrop-filter: blur(4px);
      border: 1px solid rgba(148, 163, 184, 0.24);
      border-radius: 10px;
      padding: 10px 12px;
      color: #f8fafc;
      z-index: 4;
      min-width: 220px;
    }
    .hud-speed-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
    .hud-speed-num { font-size: 32px; font-weight: 800; font-family: var(--mono); line-height: 1; }
    .hud-speed-unit { font-size: 11px; color: #94a3b8; font-weight: 700; margin-left: 4px; }
    .hud-lap { font-size: 12px; font-family: var(--mono); color: #93c5fd; font-weight: 700; }
    .hud-gauge-row { display: flex; align-items: center; gap: 8px; margin-top: 6px; font-size: 10px; font-family: var(--mono); color: #cbd5e1; }
    .hud-gauge-label { min-width: 44px; }
    .hud-gauge-track { flex: 1; height: 6px; background: rgba(148, 163, 184, 0.25); border-radius: 999px; overflow: hidden; }
    .hud-gauge-fill { height: 100%; width: 0%; border-radius: 999px; transition: width 0.05s linear; }
    .hud-gauge-fill.drift { background: #ef4444; }
    .hud-gauge-fill.exceed { background: #f59e0b; }
    .hud-lamps { display: flex; align-items: center; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
    .nitro-pip {
      display: inline-flex; align-items: center; justify-content: center;
      width: 20px; height: 20px; border-radius: 5px;
      font-size: 11px; font-weight: 800; font-family: var(--mono);
      background: rgba(148, 163, 184, 0.2); color: #64748b; border: 1px solid rgba(148, 163, 184, 0.25);
    }
    .nitro-pip.filled { background: #0284c7; color: #fff; border-color: #38bdf8; }
    .hud-lamp {
      font-size: 10px; font-weight: 800; font-family: var(--mono);
      padding: 2px 6px; border-radius: 5px;
      background: rgba(148, 163, 184, 0.16); color: #64748b;
    }
    .hud-lamp.on { background: #facc15; color: #0f172a; }
    .hud-lamp.boost.on { background: #06b6d4; color: #0f172a; }
    .hud-lamp.air.on { background: #a855f7; color: #fff; }

    .hud-keys {
      position: absolute;
      bottom: 12px;
      right: 12px;
      background: rgba(15, 23, 42, 0.78);
      backdrop-filter: blur(4px);
      border: 1px solid rgba(148, 163, 184, 0.24);
      border-radius: 10px;
      padding: 8px 10px;
      z-index: 4;
      display: flex;
      align-items: flex-end;
      gap: 10px;
    }
    .keys-mod { display: flex; flex-direction: column; gap: 4px; }
    .keys-dpad { display: grid; grid-template-columns: repeat(3, 28px); gap: 4px; }
    .key-cap {
      height: 26px; min-width: 28px; padding: 0 6px;
      display: inline-flex; align-items: center; justify-content: center;
      border-radius: 5px; font-size: 11px; font-weight: 800; font-family: var(--mono);
      background: rgba(30, 41, 59, 0.9); color: #94a3b8;
      border: 1px solid rgba(148, 163, 184, 0.28);
    }
    .key-cap.pressed { background: #3b82f6; color: #fff; border-color: #93c5fd; box-shadow: 0 0 8px rgba(59, 130, 246, 0.7); }

    /* Playback Controls & Layer Bar */
    .transport-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 12px;
    }
    .scrubber-wrap { flex: 1; min-width: 180px; display: flex; align-items: center; gap: 10px; }
    .scrubber-wrap input[type="range"] { flex: 1; accent-color: var(--blue); }
    .clock-text { font-family: var(--mono); font-size: 12px; color: var(--muted); white-space: nowrap; }
    .seg-group { display: inline-flex; background: #f1f5f9; padding: 2px; border-radius: 7px; gap: 2px; }
    .seg-btn {
      border: 0; background: transparent; color: var(--muted); font-size: 12px; font-weight: 700;
      padding: 4px 8px; border-radius: 5px; cursor: pointer; font-family: inherit;
    }
    .seg-btn.active { background: #fff; color: var(--blue); box-shadow: 0 1px 2px rgba(15,23,42,0.08); }
    .inspect-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
    }
    .toggles-wrap { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    .toggle-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      font-weight: 600;
      color: var(--text);
      cursor: pointer;
      user-select: none;
    }
    .toggle-chip input { accent-color: var(--blue); margin: 0; }
    .diag-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px dashed var(--border);
    }
    .diag-controls {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .diag-slider-group {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
    }
    .diag-slider-group input[type="range"] {
      width: 92px;
      accent-color: var(--blue);
    }
    .diag-slider-val {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text);
      min-width: 30px;
      text-align: right;
    }
  </style>
</head>
<body>
  <header>
    <div class="header-left">
      <div class="brand"><span class="brand-dot"></span><span id="brandTitle">ReKart Arena · Local Training Control Panel</span></div>
      <div class="tab-switch" id="dashboardTabSwitch" role="tablist">
        <button type="button" class="tab-btn active" data-tab="train" role="tab" aria-selected="true" data-i18n="tabTrain">Training</button>
        <button type="button" class="tab-btn" data-tab="replay" role="tab" aria-selected="false" data-i18n="tabReplay">3D Replay</button>
      </div>
    </div>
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
    <!-- TAB 1: TRAINING CONTROL PANEL -->
    <div id="trainTabView" class="tab-pane active">
      <aside>
        <section class="card">
          <h2 data-i18n="newRunTitle">Start Local Training</h2>
          <form id="startForm">
            <div class="field">
              <label for="teamInput" data-i18n="labelTeam">Team ID (team)</label>
              <input id="teamInput" name="team" value="starter-team" required />
            </div>
            <div class="field">
              <label for="samplerSelect" data-i18n="labelSampler">Sampler Preset</label>
              <select id="samplerSelect" name="sampler">
                <option value="minimal_state">minimal_state (16D · Kinematics)</option>
                <option value="lidar_1d">lidar_1d (36D · 15-Ray Lidar)</option>
                <option value="waypoints_ego">waypoints_ego (32D · Ego Waypoints)</option>
                <option value="grid_2d">grid_2d (242D · 2D Occupancy Grid)</option>
              </select>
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
                <input id="evalStepsInput" name="evalSteps" type="number" min="16" max="1024" value="128" />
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
            <button id="watchReplayBtn" class="btn btn-accent" disabled data-i18n="watchReplayBtn">Watch 3D Replay</button>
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
          <div class="table-scroll">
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
    </div>

    <!-- TAB 2: LOCAL 3D REPLAY WORKBENCH -->
    <div id="replayTabView" class="tab-pane">
      <aside>
        <section class="card">
          <h2>
            <span data-ri18n="artTitle">Local Official Art &amp; Pack</span>
            <span id="artStatusPill" class="pill pill-stopped">Procedural White-Box</span>
          </h2>
          <div id="artStatusDetail" class="art-path-detail"></div>
          <form id="artConfigForm">
            <div class="field">
              <label for="replayPackInput" data-ri18n="packLabel">BYOA Pack Directory</label>
              <input id="replayPackInput" placeholder="./.rekart-arena-cache" />
            </div>
            <div class="field">
              <label for="replayArtInput" data-ri18n="artDirLabel">Local Unpacked Art Dir</label>
              <input id="replayArtInput" placeholder="./my-unpacked-dir" />
            </div>
            <div class="config-btn-row">
              <button id="applyConfigBtn" type="submit" class="btn btn-primary" data-ri18n="applyConfigBtn">Apply Paths</button>
              <button id="saveDefaultConfigBtn" type="button" class="btn btn-accent" data-ri18n="saveDefaultConfigBtn">Save as Default</button>
            </div>
            <div id="artConfigMessage" class="verify-box" style="display:none;"></div>
          </form>
        </section>

        <section class="card">
          <h2 data-ri18n="launcherTitle">Record AI Replay / Battle</h2>
          <form id="recordReplayForm">
            <div class="field">
              <label for="replayModeSelect" data-ri18n="modeLabel">Mode</label>
              <select id="replayModeSelect">
                <option value="tt" data-ri18n="modeTt">Time Trial (1 AI)</option>
                <option value="battle" data-ri18n="modeBattle">Multi-Car Battle (2–8 AI)</option>
                <option value="ghost" data-ri18n="modeGhost">Ghost Compare (2–8 AI)</option>
              </select>
            </div>
            <div class="row-2">
              <div class="field">
                <label for="replayTrackSelect" data-ri18n="trackLabel">Track</label>
                <select id="replayTrackSelect"></select>
              </div>
              <div class="field">
                <label for="replayKartSelect" data-ri18n="kartLabel">Default Kart</label>
                <select id="replayKartSelect"></select>
              </div>
            </div>
            <div class="field">
              <label for="replayStepsInput" data-ri18n="stepsLabel">Max Steps (8ms/step)</label>
              <input id="replayStepsInput" type="number" min="64" max="37500" step="64" value="1600" />
            </div>
            <div class="field">
              <label data-ri18n="racersLabel">AI Submissions (dir or .zip)</label>
              <div id="replayEntriesList"></div>
              <button id="addRacerBtn" type="button" class="btn btn-sm" style="display:none;margin-top:4px;" data-ri18n="addRacerBtn">+ Add AI Racer</button>
            </div>
            <button id="recordReplayBtn" type="submit" class="btn btn-primary" data-ri18n="recordBtn">Record &amp; Watch</button>
            <div id="recordReplayMessage" class="verify-box" style="display:none;"></div>
          </form>
        </section>

        <section class="card">
          <h2 data-ri18n="importTitle">Import .ksvx / .ksv Replay</h2>
          <div id="ksvDropZone" class="dropzone" data-ri18n="importDropText">Drop a .ksvx (or .ksv) file here or click to browse</div>
          <input id="ksvFileInput" type="file" accept=".ksvx,.ksv,.json" style="display:none;" />
          <div id="ksvImportMessage" class="verify-box" style="display:none;"></div>
        </section>

        <section class="card">
          <h2><span data-ri18n="libraryTitle">Replay Library</span> <span id="replaysCount" class="header-meta">0</span></h2>
          <div id="replaysList" class="run-list"><div class="empty" data-ri18n="noReplays">No replays yet.</div></div>
        </section>
      </aside>

      <section>
        <div class="card stage-card">
          <div class="stage-header">
            <div class="stage-title-group">
              <span id="replayStageTitle" class="stage-title">3D Replay</span>
              <span id="replayArtStageBadge" class="pill pill-stopped">Idle</span>
            </div>
            <div class="stage-header-actions" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <a id="replayDownloadKsvxBtn" class="btn btn-sm btn-accent" style="display:none;" href="#" data-ri18n="downloadKsvx">Export .ksvx</a>
              <a id="replayDownloadKsvBtn" class="btn btn-sm" style="display:none;" href="#" data-ri18n="downloadKsv">.ksv (Viewer)</a>
            </div>
          </div>

          <div id="replayStageError" class="verify-box fail" style="display:none;margin-bottom:10px;"></div>
          <div id="replayFallbackNotice" class="verify-box" style="display:none;margin-bottom:10px;border-color:rgba(245,158,11,0.45);background:rgba(245,158,11,0.1);color:#fde68a;"></div>

          <div class="viewport-shell" id="replayViewport">
            <div id="replayViewportCanvas"></div>
            <div id="replayEmptyOverlay" class="viewport-empty" data-ri18n="stageEmpty">Select a replay from the library or record a new one to launch the 3D viewer.</div>

            <div id="hudStandings" class="hud-standings"></div>

            <div class="hud-telemetry">
              <div class="hud-speed-row">
                <div><span id="hudSpeedVal" class="hud-speed-num">0</span><span class="hud-speed-unit" data-ri18n="hudSpeed">km/h</span></div>
                <div id="hudLapVal" class="hud-lap">LAP 1 · 0%</div>
              </div>
              <div class="hud-gauge-row">
                <span class="hud-gauge-label" data-ri18n="hudDrift">DRIFT</span>
                <div class="hud-gauge-track"><div id="hudDriftFill" class="hud-gauge-fill drift"></div></div>
              </div>
              <div class="hud-gauge-row">
                <span class="hud-gauge-label" data-ri18n="hudExceed">EXCEED</span>
                <div class="hud-gauge-track"><div id="hudExceedFill" class="hud-gauge-fill exceed"></div></div>
              </div>
              <div class="hud-lamps">
                <span id="hudNitroSlots" style="display:inline-flex;gap:4px;"><span class="nitro-pip">N</span><span class="nitro-pip">N</span></span>
                <span id="hudMiniLamp" class="hud-lamp" data-ri18n="hudMini">MINI</span>
                <span id="hudDualLamp" class="hud-lamp" data-ri18n="hudDual">DUAL</span>
                <span id="hudBoostLamp" class="hud-lamp boost" data-ri18n="hudBoost">NITRO</span>
                <span id="hudAirLamp" class="hud-lamp air" data-ri18n="hudAir">AIR</span>
              </div>
            </div>

            <div class="hud-keys" aria-label="7-Key Inputs">
              <div class="keys-mod">
                <span id="keyShift" class="key-cap">SHIFT</span>
                <div style="display:flex;gap:4px;">
                  <span id="keyCtrl" class="key-cap">CTRL</span>
                  <span id="keyExceed" class="key-cap">X</span>
                </div>
              </div>
              <div class="keys-dpad">
                <span></span><span id="keyUp" class="key-cap">↑</span><span></span>
                <span id="keyLeft" class="key-cap">←</span><span id="keyDown" class="key-cap">↓</span><span id="keyRight" class="key-cap">→</span>
              </div>
            </div>
          </div>

          <div class="transport-bar">
            <button id="replayPlayBtn" type="button" class="btn btn-sm btn-accent" data-ri18n="play">Play</button>
            <button id="replayStepBackBtn" type="button" class="btn btn-sm" title="-1 frame">-1f</button>
            <button id="replayStepFwdBtn" type="button" class="btn btn-sm" title="+1 frame">+1f</button>
            <button id="replayRestartBtn" type="button" class="btn btn-sm" data-ri18n="restart">Restart</button>
            <div class="scrubber-wrap">
              <input id="replayScrubber" type="range" min="0" max="1000" value="0" step="1" />
              <span id="replayClockText" class="clock-text">00:00.000 / 00:00.000</span>
            </div>
            <div id="replaySpeedGroup" class="seg-group">
              <button type="button" class="seg-btn" data-speed="0.25">0.25×</button>
              <button type="button" class="seg-btn" data-speed="0.5">0.5×</button>
              <button type="button" class="seg-btn active" data-speed="1">1×</button>
              <button type="button" class="seg-btn" data-speed="2">2×</button>
              <button type="button" class="seg-btn" data-speed="4">4×</button>
            </div>
          </div>

          <div class="inspect-bar">
            <div id="replayCamGroup" class="seg-group">
              <button type="button" class="seg-btn active" data-cam="chase" data-ri18n="camChase">Chase</button>
              <button type="button" class="seg-btn" data-cam="topdown" data-ri18n="camTopdown">Top-Down</button>
              <button type="button" class="seg-btn" data-cam="orbit" data-ri18n="camOrbit">Free Orbit</button>
              <button type="button" class="seg-btn" data-cam="reset" data-ri18n="camReset">Reset</button>
            </div>
            <div class="toggles-wrap">
              <label class="toggle-chip"><input id="togOfficialArt" type="checkbox" checked /><span data-ri18n="togArt">Official Art</span></label>
              <label class="toggle-chip"><input id="togSkydome" type="checkbox" checked /><span data-ri18n="togSky">Skydome</span></label>
              <label class="toggle-chip"><input id="togObstacles" type="checkbox" checked /><span data-ri18n="togObs">Obstacles</span></label>
              <label class="toggle-chip"><input id="togTrajectory" type="checkbox" checked /><span data-ri18n="togTraj">Trajectory</span></label>
              <label class="toggle-chip"><input id="togCenterline" type="checkbox" /><span data-ri18n="togCenter">Centerline</span></label>
              <label class="toggle-chip"><input id="togWireframe" type="checkbox" /><span data-ri18n="togWire">Wireframe</span></label>
              <label class="toggle-chip"><input id="togDebugPrimitives" type="checkbox" checked /><span data-ri18n="togDebug">Sampler Debug</span></label>
            </div>
          </div>

          <div class="diag-bar" id="replayDiagBar">
            <div class="diag-controls">
              <div id="replayDebugModeGroup" class="seg-group">
                <button type="button" class="seg-btn active" data-debug-mode="standard" data-ri18n="diagStandard">Standard</button>
                <button type="button" class="seg-btn" data-debug-mode="normals" data-ri18n="diagNormals">Normals</button>
                <button type="button" class="seg-btn" data-debug-mode="litwhite" data-ri18n="diagLitWhite">Brightness Diag</button>
              </div>
              <label class="toggle-chip"><input id="togFrontSide" type="checkbox" /><span data-ri18n="togFrontSide">FrontSide</span></label>
            </div>
            <div class="diag-controls">
              <label class="diag-slider-group">
                <span data-ri18n="labelExposure">Exposure</span>
                <input id="sliderExposure" type="range" min="0.4" max="2.2" step="0.05" value="1.00" />
                <span id="exposureValText" class="diag-slider-val">1.00</span>
              </label>
              <label class="diag-slider-group">
                <span data-ri18n="labelHemi">Hemi</span>
                <input id="sliderHemi" type="range" min="0" max="3" step="0.05" value="1.60" />
                <span id="hemiValText" class="diag-slider-val">1.60</span>
              </label>
            </div>
          </div>
        </div>
      </section>
    </div>
  </main>

  <script type="module">
    import { createReplayWorkbench } from "/dashboard/replay-panel.js";

    const I18N = {
      zh: {
        htmlLang: "zh-CN",
        docTitle: "ReKart Arena · 本地训练控制面板",
        brandTitle: "ReKart Arena · 本地训练控制面板",
        tabTrain: "训练监控",
        tabReplay: "3D 回放",
        newRunTitle: "启动本地训练",
        labelTeam: "队伍标识 (team)",
        labelSampler: "采样策略预设",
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
        watchReplayBtn: "观看 3D 回放",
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
        tabTrain: "Training",
        tabReplay: "3D Replay",
        newRunTitle: "Start Local Training",
        labelTeam: "Team ID (team)",
        labelSampler: "Sampler Preset",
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
        watchReplayBtn: "Watch 3D Replay",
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
        tabTrain: "학습 모니터",
        tabReplay: "3D 리플레이",
        newRunTitle: "로컬 학습 시작",
        labelTeam: "팀 식별자 (team)",
        labelSampler: "샘플러 프리셋",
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
        watchReplayBtn: "3D 리플레이 보기",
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

    const state = {
      locale: detectLocale(),
      activeTab: "train",
      runs: [],
      selectedRunId: null,
      detail: null,
      verifying: false,
    };
    function t() { return I18N[state.locale] || I18N.en; }

    const replayWorkbench = createReplayWorkbench({ getLocale: () => state.locale });
    window.__rekartReplayWorkbench = replayWorkbench;

    function switchTab(tab, opts = {}) {
      const next = tab === "replay" ? "replay" : "train";
      state.activeTab = next;
      document.getElementById("trainTabView").classList.toggle("active", next === "train");
      document.getElementById("replayTabView").classList.toggle("active", next === "replay");
      document.querySelectorAll("#dashboardTabSwitch .tab-btn").forEach((btn) => {
        const active = btn.getAttribute("data-tab") === next;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
      });
      if (next === "replay") {
        replayWorkbench.activate({ replayId: opts.replayId || null });
      } else {
        replayWorkbench.deactivate();
      }
      try {
        const url = new URL(window.location.href);
        if (next === "replay") {
          url.searchParams.set("tab", "replay");
          if (opts.replayId) url.searchParams.set("replay", opts.replayId);
        } else {
          url.searchParams.delete("tab");
          url.searchParams.delete("replay");
        }
        window.history.replaceState(null, "", url.pathname + url.search);
      } catch {}
    }

    document.querySelectorAll("#dashboardTabSwitch .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.getAttribute("data-tab")));
    });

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
      replayWorkbench.applyLocale();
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
      const samplerTag = r.samplerPreset ? " · " + r.samplerPreset + (r.obsDim ? " (" + r.obsDim + "D)" : "") : "";
      document.getElementById("statTrack").textContent = "Track: " + (r.trackId || "—") + samplerTag;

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

      const replayTargetId = r.bestReplayPublicId || r.latestReplayPublicId || null;
      const watchBtn = document.getElementById("watchReplayBtn");
      watchBtn.disabled = !replayTargetId;
      watchBtn.dataset.replayId = replayTargetId || "";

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
          sampler: String(fd.get("sampler") || "minimal_state").trim() || "minimal_state",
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

    document.getElementById("watchReplayBtn").addEventListener("click", () => {
      const replayId = document.getElementById("watchReplayBtn").dataset.replayId;
      if (replayId) switchTab("replay", { replayId });
    });

    const touchedStartFields = new Set();
    for (const fid of ["teamInput", "samplerSelect", "stepsInput", "envsInput", "kartInput", "packInput", "trackInput"]) {
      const el = document.getElementById(fid);
      if (el) {
        el.addEventListener("input", () => touchedStartFields.add(fid));
        el.addEventListener("change", () => touchedStartFields.add(fid));
      }
    }

    function applyConfigToTrainForm(cfg) {
      if (!cfg) return;
      const d = cfg.defaults || {};
      const setIfUntouched = (id, val) => {
        if (touchedStartFields.has(id)) return;
        const el = document.getElementById(id);
        if (!el || document.activeElement === el) return;
        if (val !== undefined && val !== null && String(val) !== "") {
          el.value = String(val);
        }
      };
      setIfUntouched("teamInput", d.team);
      setIfUntouched("samplerSelect", d.sampler);
      setIfUntouched("stepsInput", d.steps);
      setIfUntouched("envsInput", d.envs);
      setIfUntouched("kartInput", d.kartId);
      setIfUntouched("trackInput", d.trackId);
      setIfUntouched("packInput", cfg.packDir);
    }

    window.__rekartApplyTrainDefaults = applyConfigToTrainForm;

    async function loadInitialConfig() {
      try {
        const res = await fetch("/api/config");
        if (!res.ok) return;
        const cfg = await res.json();
        applyConfigToTrainForm(cfg);
      } catch {}
    }

    applyStaticLocale();
    loadInitialConfig();

    // Honor initial ?tab=replay&replay=<id> or ?debug=... deep-link
    const initQs = new URLSearchParams(window.location.search);
    const initTab = initQs.get("tab");
    const initReplay = initQs.get("replay");
    const initDebug = initQs.get("debug");
    if (initTab === "replay" || initReplay || initDebug) {
      switchTab("replay", { replayId: initReplay || null });
    }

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
  replaysDir = path.join(process.cwd(), ".rekart-arena-replays"),
  packDir = null,
  artDir = null,
  configArtDir = null,
  configPath = null,
  cwd = process.cwd(),
  defaults = null,
  sources = null,
  warnings = null,
} = {}) {
  const resolvedRunsDir = path.resolve(runsDir);
  const resolvedReplaysDir = path.resolve(replaysDir);
  const resolvedConfigPath = configPath ? path.resolve(configPath) : getLocalConfigPath(cwd);
  fs.mkdirSync(resolvedRunsDir, { recursive: true });
  fs.mkdirSync(resolvedReplaysDir, { recursive: true });

  const diskCfg = readLocalConfig({ cwd, configPath: resolvedConfigPath });
  const initialDefaults = normalizeTrainingDefaults(
    defaults || (diskCfg.config && diskCfg.config.defaults) || DEFAULT_TRAINING_DEFAULTS
  );

  const config = {
    packDir: packDir ? path.resolve(packDir) : null,
    artDir: artDir ? path.resolve(artDir) : null,
    configArtDir: configArtDir
      ? path.resolve(configArtDir)
      : (diskCfg.config && diskCfg.config.artDir ? diskCfg.config.artDir : null),
    defaults: initialDefaults,
    configPath: resolvedConfigPath,
    sources: {
      packDir: (sources && sources.packDir) || (packDir ? "cli" : "none"),
      artDir: (sources && sources.artDir) || (artDir ? "cli" : "none"),
      runsDir: (sources && sources.runsDir) || "auto",
      replaysDir: (sources && sources.replaysDir) || "auto",
      defaults: (sources && sources.defaults) || (diskCfg.config && diskCfg.config.defaults ? "config" : "auto"),
    },
    startupWarnings: Array.isArray(warnings) ? [...warnings] : (diskCfg.error ? [diskCfg.error] : []),
  };

  const activeRuns = new Map();
  let bannedKartsCache = null;

  function loadBannedKarts() {
    if (!bannedKartsCache && fs.existsSync(BANNED_KARTS_PATH)) {
      bannedKartsCache = JSON.parse(fs.readFileSync(BANNED_KARTS_PATH, "utf8"));
    }
    return bannedKartsCache;
  }

  function resolveEffectiveArt(packOverride = config.packDir) {
    return resolveArtSource({
      explicitArtDir: config.artDir,
      configArtDir: config.configArtDir,
      packDir: packOverride,
    });
  }

  function buildConfigResponse() {
    const artInfo = resolveEffectiveArt(config.packDir);
    const effectiveArtSource =
      config.artDir
        ? config.sources.artDir
        : artInfo.source === "pack-hint"
          ? "auto"
          : artInfo.source;
    const liveWarnings = inspectLocalPathWarnings({
      packDir: config.packDir,
      packSource: config.sources.packDir,
      artDir: config.artDir || artInfo.artDir || config.configArtDir,
      artSource: effectiveArtSource,
    });
    const combinedWarnings = [...new Set([...config.startupWarnings, ...liveWarnings])];
    return {
      ok: true,
      runsDir: resolvedRunsDir,
      replaysDir: resolvedReplaysDir,
      packDir: config.packDir,
      artDir: artInfo.available ? artInfo.artDir : null,
      configuredArtDir: config.artDir || config.configArtDir || null,
      artAvailable: artInfo.available,
      artSource: artInfo.source,
      artReason: artInfo.reason || null,
      defaults: { ...config.defaults },
      sources: {
        ...config.sources,
        artDir: effectiveArtSource,
      },
      configPath: config.configPath,
      warnings: combinedWarnings,
      assets: listAvailablePackAssets({
        packDir: config.packDir,
        artDir: artInfo.available ? artInfo.artDir : null,
      }),
      submissions: listDiscoverableSubmissions(resolvedRunsDir, activeRuns),
    };
  }

  function resolveRequestPackAndArt(urlObj) {
    const reqPack = urlObj.searchParams.get("pack");
    const reqArt = urlObj.searchParams.get("artDir");
    const effectivePackDir = reqPack && reqPack.trim() ? path.resolve(reqPack.trim()) : config.packDir;
    const artInfo = resolveArtSource({
      explicitArtDir: reqArt && reqArt.trim() ? reqArt.trim() : config.artDir,
      configArtDir: config.configArtDir,
      packDir: effectivePackDir,
    });
    return {
      packDir: effectivePackDir,
      artDir: artInfo.available ? artInfo.artDir : null,
      artInfo,
    };
  }

  function spawnTrainingRun(body) {
    const team = String(body.team || "starter-team").trim() || "starter-team";
    const sampler = String(body.sampler || "minimal_state").trim() || "minimal_state";
    const steps = Math.max(64, Math.min(2_000_000, Math.trunc(Number(body.steps) || 4096)));
    const envs = Math.max(2, Math.min(32, Math.trunc(Number(body.envs) || 4)));
    const defaultEvalSteps = arenaDurationMsToSteps(2048, ARENA_STEP_DT_MS);
    const evalSteps = Math.max(16, Math.min(1024, Math.trunc(Number(body.evalSteps) || defaultEvalSteps)));
    const seed = Number.isFinite(Number(body.seed)) ? Math.trunc(Number(body.seed)) : 42;
    const stepDelayMs = Math.max(0, Math.min(5000, Math.trunc(Number(body.stepDelayMs) || 0)));
    const kartId = String(body.kartId || "demo_kart").trim() || "demo_kart";
    const reqPackDir = body.packDir ? path.resolve(String(body.packDir)) : null;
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
      packDir: reqPackDir,
      samplerPreset: sampler,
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
      "--sampler", sampler,
      "--steps", String(steps),
      "--envs", String(envs),
      "--eval-steps", String(evalSteps),
      "--seed", String(seed),
      "--kart-id", kartId,
      "--runs-dir", resolvedRunsDir,
      "--run-id", runId,
    ];
    if (reqPackDir) cliArgs.push("--pack", reqPackDir);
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

      // 1. HTML Control Panel & Whitelisted Browser ESM Modules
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

      if (req.method === "GET" && Object.prototype.hasOwnProperty.call(STATIC_ESM_WHITELIST, pathname)) {
        const filePath = STATIC_ESM_WHITELIST[pathname];
        if (!fs.existsSync(filePath)) {
          sendJson(res, 404, { ok: false, error: `Asset unavailable: ${pathname}` });
          return;
        }
        const bytes = fs.readFileSync(filePath);
        sendBytes(res, 200, bytes, "text/javascript; charset=utf-8");
        return;
      }

      // 2. Health & Runtime Config
      if (req.method === "GET" && pathname === "/api/health") {
        const artInfo = resolveEffectiveArt(config.packDir);
        sendJson(res, 200, {
          ok: true,
          runsDir: resolvedRunsDir,
          replaysDir: resolvedReplaysDir,
          packDir: config.packDir,
          artAvailable: artInfo.available,
          activeProcesses: activeRuns.size,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/config") {
        sendJson(res, 200, buildConfigResponse());
        return;
      }

      if (req.method === "POST" && pathname === "/api/config") {
        const body = await readJsonBody(req);
        let nextPackDir = config.packDir;
        let nextArtDir = config.artDir;
        let nextConfigArtDir = config.configArtDir;
        let nextDefaults = config.defaults;
        let packUpdated = false;
        let artUpdated = false;
        let defaultsUpdated = false;

        if (body.packDir !== undefined) {
          packUpdated = true;
          const rawPack = String(body.packDir || "").trim();
          if (!rawPack) {
            nextPackDir = null;
          } else {
            const resolved = path.resolve(rawPack);
            if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
              sendJson(res, 400, { ok: false, error: `BYOA pack directory does not exist: ${resolved}` });
              return;
            }
            nextPackDir = resolved;
          }
        }

        if (body.artDir !== undefined) {
          artUpdated = true;
          const rawArt = String(body.artDir || "").trim();
          if (!rawArt) {
            nextArtDir = null;
            nextConfigArtDir = null;
          } else {
            const check = resolveArtSource({ explicitArtDir: rawArt, packDir: nextPackDir });
            if (!check.available) {
              sendJson(res, 400, { ok: false, error: check.reason || `Invalid unpacked art directory: ${rawArt}` });
              return;
            }
            nextArtDir = check.artDir;
          }
        }

        if (body.defaults && typeof body.defaults === "object" && !Array.isArray(body.defaults)) {
          defaultsUpdated = true;
          nextDefaults = normalizeTrainingDefaults({
            ...config.defaults,
            ...body.defaults,
          });
        }

        config.packDir = nextPackDir;
        config.artDir = nextArtDir;
        config.configArtDir = nextConfigArtDir;
        config.defaults = nextDefaults;
        if (packUpdated) config.sources.packDir = nextPackDir ? (body.persist ? "config" : "cli") : "none";
        if (artUpdated) config.sources.artDir = nextArtDir ? (body.persist ? "config" : "cli") : "none";
        if (defaultsUpdated) config.sources.defaults = body.persist ? "config" : config.sources.defaults;
        config.startupWarnings = [];
        clearArtBridgeCaches();

        let persisted = false;
        let savedPath = config.configPath;
        if (body.persist === true) {
          const effArt = resolveEffectiveArt(config.packDir);
          const saved = writeLocalConfig(
            {
              packDir: config.packDir,
              artDir: config.artDir || (effArt.available ? effArt.artDir : null),
              runsDir: resolvedRunsDir,
              replaysDir: resolvedReplaysDir,
              defaults: config.defaults,
            },
            { configPath: config.configPath }
          );
          config.configArtDir = saved.config.artDir;
          if (config.packDir) config.sources.packDir = "config";
          if (saved.config.artDir) config.sources.artDir = "config";
          config.sources.defaults = "config";
          persisted = true;
          savedPath = saved.path;
        }

        sendJson(res, 200, {
          ...buildConfigResponse(),
          persisted,
          configPath: savedPath,
        });
        return;
      }

      // 3. Local Official Art Bridge Endpoints (zero keys, zero commercial assets in repo)
      if (req.method === "GET" && pathname.startsWith("/api/art/")) {
        const { packDir: effPack, artDir: effArt } = resolveRequestPackAndArt(urlObj);

        if (pathname === "/api/art/track-bundle") {
          const trackId = String(urlObj.searchParams.get("track") || "").trim();
          if (!isSafeAssetId(trackId)) {
            sendJson(res, 400, { ok: false, error: "Invalid track parameter" });
            return;
          }
          const bundle = getTrackArtBundle({ trackId, packDir: effPack, artDir: effArt });
          sendJson(res, 200, bundle);
          return;
        }

        if (pathname === "/api/art/track-ktrk") {
          const trackId = String(urlObj.searchParams.get("track") || "").trim();
          if (!isSafeAssetId(trackId)) {
            sendJson(res, 400, { ok: false, error: "Invalid track parameter" });
            return;
          }
          const rawKtrk = readTrackKtrkBytes({ trackId, packDir: effPack, artDir: effArt });
          if (!rawKtrk) {
            sendJson(res, 404, { ok: false, error: `Track KTRK geometry not found: ${trackId}` });
            return;
          }
          sendBytes(res, 200, rawKtrk, "application/octet-stream");
          return;
        }

        if (pathname === "/api/art/skydome") {
          const trackId = String(urlObj.searchParams.get("track") || "").trim();
          if (!isSafeAssetId(trackId)) {
            sendJson(res, 400, { ok: false, error: "Invalid track parameter" });
            return;
          }
          const skyBytes = readTrackSkydomeKtrk({ trackId, artDir: effArt });
          if (!skyBytes) {
            sendJson(res, 404, { ok: false, error: `Track skydome not available: ${trackId}` });
            return;
          }
          sendBytes(res, 200, skyBytes, "application/octet-stream");
          return;
        }

        if (pathname === "/api/art/texture") {
          const trackId = String(urlObj.searchParams.get("track") || "").trim();
          const texName = String(urlObj.searchParams.get("name") || "");
          if (!isSafeAssetId(trackId) || !isSafeTexNameParam(texName)) {
            sendJson(res, 400, { ok: false, error: "Invalid track or texture name parameter" });
            return;
          }
          const asset = readTrackTextureAsset({ trackId, texName, artDir: effArt });
          if (!asset) {
            sendJson(res, 404, { ok: false, error: `Track texture not found: ${texName}` });
            return;
          }
          sendBytes(res, 200, asset.bytes, asset.contentType, {
            "X-ReKart-Texture-Format": asset.format,
          });
          return;
        }

        if (pathname === "/api/art/track-sidecars") {
          const trackId = String(urlObj.searchParams.get("track") || "").trim();
          if (!isSafeAssetId(trackId)) {
            sendJson(res, 400, { ok: false, error: "Invalid track parameter" });
            return;
          }
          const sidecars = readTrackSidecarsForReplay({ trackId, packDir: effPack, artDir: effArt });
          sendJson(res, 200, sidecars);
          return;
        }

        if (pathname === "/api/art/kart-model") {
          const kartId = String(urlObj.searchParams.get("kart") || "").trim();
          if (!isSafeAssetId(kartId)) {
            sendJson(res, 400, { ok: false, error: "Invalid kart parameter" });
            return;
          }
          const model = readKartArtModel({ kartId, artDir: effArt });
          if (!model) {
            sendJson(res, 404, { ok: false, error: `Kart model not available: ${kartId}` });
            return;
          }
          sendJson(res, 200, model);
          return;
        }

        if (pathname === "/api/art/kart-texture") {
          const kartId = String(urlObj.searchParams.get("kart") || "").trim();
          const slot = String(urlObj.searchParams.get("slot") || "").trim().toLowerCase();
          if (!isSafeAssetId(kartId) || !VALID_KART_SLOTS.has(slot)) {
            sendJson(res, 400, { ok: false, error: "Invalid kart or texture slot parameter" });
            return;
          }
          const tex = readKartTextureAsset({ kartId, slot, artDir: effArt });
          if (!tex) {
            sendJson(res, 404, { ok: false, error: `Kart texture not available: ${kartId}/${slot}` });
            return;
          }
          sendBytes(res, 200, tex.bytes, tex.contentType);
          return;
        }
      }

      // 4. Replay Catalog, Recording & `.ksv` Import/Export API
      if (req.method === "GET" && pathname === "/api/replays") {
        sendJson(res, 200, {
          ok: true,
          replaysDir: resolvedReplaysDir,
          replays: listReplays({ replaysDir: resolvedReplaysDir, runsDir: resolvedRunsDir }),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/replays/record") {
        const body = await readJsonBody(req, 256 * 1024);
        const rawEntries = Array.isArray(body.entries)
          ? body.entries
          : Array.isArray(body.submissions)
            ? body.submissions
            : [];
        if (rawEntries.length === 0) {
          sendJson(res, 400, { ok: false, error: "entries[] must contain at least 1 submission" });
          return;
        }
        const mode = String(body.mode || (rawEntries.length >= 2 ? "battle" : "tt")).trim().toLowerCase();
        const effPack = body.packDir ? path.resolve(String(body.packDir)) : config.packDir;
        const defaultDashboardSteps = arenaDurationMsToSteps(12_800, ARENA_PHYSICS_STEP_DT_MS);
        const maxDashboardSteps = arenaDurationMsToSteps(300_000, ARENA_PHYSICS_STEP_DT_MS); // 5 min (37500 physics steps @ 8 ms)
        const rawStepsInput =
          body.maxSteps !== undefined && body.maxSteps !== null && body.maxSteps !== ""
            ? body.maxSteps
            : body.steps;
        const parsedSteps =
          rawStepsInput !== undefined && rawStepsInput !== null && rawStepsInput !== ""
            ? Number(rawStepsInput)
            : NaN;
        const rawDurInput =
          body.maxDurationMs !== undefined && body.maxDurationMs !== null && body.maxDurationMs !== ""
            ? Number(body.maxDurationMs)
            : NaN;
        const requestedSteps =
          Number.isFinite(parsedSteps) && parsedSteps > 0
            ? Math.trunc(parsedSteps)
            : Number.isFinite(rawDurInput) && rawDurInput > 0
              ? arenaDurationMsToSteps(rawDurInput, ARENA_PHYSICS_STEP_DT_MS)
              : defaultDashboardSteps;
        const maxSteps = Math.max(16, Math.min(maxDashboardSteps, requestedSteps));
        const recorded = await recordReplay({
          mode,
          entries: rawEntries,
          trackId: body.trackId ? String(body.trackId).trim() : null,
          kartId: body.kartId ? String(body.kartId).trim() : null,
          packDir: effPack,
          maxSteps,
          outDir: resolvedReplaysDir,
          replayId: body.replayId ? String(body.replayId).trim() : null,
        });
        sendJson(res, 201, {
          ok: true,
          replayId: recorded.replayId,
          mode: recorded.replay.mode,
          trackId: recorded.replay.trackId,
          durationMs: recorded.replay.durationMs,
          carCount: recorded.replay.cars.length,
          ksvBytes: recorded.ksvBytes ? recorded.ksvBytes.byteLength : 0,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/replays/import-ksvx") {
        let fileName = String(urlObj.searchParams.get("fileName") || "imported.ksvx").trim() || "imported.ksvx";
        let replayId = urlObj.searchParams.get("replayId")
          ? String(urlObj.searchParams.get("replayId")).trim()
          : null;
        const rawBuf = await readRawBody(req, 32 * 1024 * 1024);
        if (!rawBuf || rawBuf.byteLength === 0) {
          sendJson(res, 400, { ok: false, error: "Empty .ksvx payload" });
          return;
        }
        let importInput = rawBuf;
        if (!isKsvxBinary(rawBuf)) {
          let ksvxText = rawBuf.toString("utf8");
          try {
            const maybeWrapper = JSON.parse(ksvxText);
            if (maybeWrapper && typeof maybeWrapper === "object" && !Array.isArray(maybeWrapper) && maybeWrapper.ksvx !== undefined && !maybeWrapper.cars) {
              ksvxText = typeof maybeWrapper.ksvx === "string" ? maybeWrapper.ksvx : JSON.stringify(maybeWrapper.ksvx);
              if (maybeWrapper.fileName) fileName = String(maybeWrapper.fileName);
              if (maybeWrapper.replayId) replayId = String(maybeWrapper.replayId).trim();
            }
          } catch {
            // let importKsvxToReplay report exact JSON error
          }
          importInput = ksvxText;
        }
        try {
          const imported = importKsvxToReplay({
            ...(typeof importInput === "string" ? { ksvxText: importInput } : { ksvxBytes: importInput }),
            fileName: path.basename(fileName),
            packDir: config.packDir || null,
            outDir: resolvedReplaysDir,
            replayId,
          });
          sendJson(res, 201, {
            ok: true,
            replayId: imported.replayId,
            schema: imported.replay.schema,
            mode: imported.replay.mode,
            trackId: imported.replay.trackId,
            engineId: imported.replay.engineId,
            durationMs: imported.replay.durationMs,
            carCount: imported.replay.cars.length,
            warnings: imported.warnings || [],
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message || "Invalid .ksvx file" });
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/replays/import-ksv") {
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        let ksvBytes;
        let fileName = String(urlObj.searchParams.get("fileName") || "imported.ksv").trim() || "imported.ksv";
        let effPack = urlObj.searchParams.get("pack")
          ? path.resolve(String(urlObj.searchParams.get("pack")))
          : config.packDir;
        let replayId = urlObj.searchParams.get("replayId")
          ? String(urlObj.searchParams.get("replayId")).trim()
          : null;

        if (ct.includes("application/json")) {
          const body = await readJsonBody(req, 8 * 1024 * 1024);
          if (typeof body.ksvBase64 !== "string" || !body.ksvBase64.trim()) {
            sendJson(res, 400, { ok: false, error: "Expected ksvBase64 in JSON payload" });
            return;
          }
          ksvBytes = Buffer.from(body.ksvBase64, "base64");
          if (body.fileName) fileName = String(body.fileName);
          if (body.packDir) effPack = path.resolve(String(body.packDir));
          if (body.replayId) replayId = String(body.replayId).trim();
        } else {
          ksvBytes = await readRawBody(req, 6 * 1024 * 1024);
        }

        if (!ksvBytes || ksvBytes.byteLength < 16) {
          sendJson(res, 400, { ok: false, error: "Empty or truncated .ksv payload" });
          return;
        }
        const imported = importKsvToReplay({
          ksvBytes,
          fileName: path.basename(fileName),
          packDir: effPack,
          outDir: resolvedReplaysDir,
          replayId,
        });
        sendJson(res, 201, {
          ok: true,
          replayId: imported.replayId,
          mode: imported.replay.mode,
          trackId: imported.replay.trackId,
          durationMs: imported.replay.durationMs,
          carCount: imported.replay.cars.length,
        });
        return;
      }

      const replayMatch = pathname.match(/^\/api\/replays\/([^/]+?)(?:\/(ksv|ksvx))?$/);
      if (req.method === "GET" && replayMatch) {
        let replayId;
        try {
          replayId = decodeURIComponent(replayMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid replayId encoding" });
          return;
        }
        if (!isValidReplayId(replayId)) {
          sendJson(res, 400, { ok: false, error: "Invalid replayId format" });
          return;
        }
        const subAction = replayMatch[2] || "";
        if (subAction === "ksvx") {
          const encParam = String(urlObj.searchParams.get("encoding") || urlObj.searchParams.get("format") || "kxb1")
            .trim()
            .toLowerCase();
          const ksvx = loadReplayKsvxById({
            replayId,
            replaysDir: resolvedReplaysDir,
            runsDir: resolvedRunsDir,
            packDir: config.packDir,
            encoding: encParam === "json" ? "json" : "kxb1",
          });
          if (!ksvx) {
            sendJson(res, 404, { ok: false, error: `KSVX replay not found: ${replayId}` });
            return;
          }
          sendBytes(res, 200, ksvx.bytes, ksvx.mimeType, {
            "Content-Disposition": `attachment; filename="${ksvx.fileName}"`,
          });
          return;
        }
        if (subAction === "ksv") {
          const ksv = loadReplayKsvById({
            replayId,
            replaysDir: resolvedReplaysDir,
            runsDir: resolvedRunsDir,
          });
          if (!ksv) {
            sendJson(res, 404, { ok: false, error: `KSV file not found for replay: ${replayId}` });
            return;
          }
          const safeName = `${replayId.replace(/[^A-Za-z0-9._-]/g, "_")}.ksv`;
          sendBytes(res, 200, ksv.bytes, "application/octet-stream", {
            "Content-Disposition": `attachment; filename="${safeName}"`,
          });
          return;
        }

        const doc = loadReplayById({
          replayId,
          replaysDir: resolvedReplaysDir,
          runsDir: resolvedRunsDir,
          packDir: config.packDir,
        });
        if (!doc) {
          sendJson(res, 404, { ok: false, error: `Replay not found: ${replayId}` });
          return;
        }
        sendJson(res, 200, doc);
        return;
      }

      // 5. Training Runs API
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
            steps: DEFAULT_VERIFY_STEPS,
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
    replaysDir: resolvedReplaysDir,
    config,
    activeRuns,
    closeAll,
  };
}

function parseCliArgs(argv) {
  const opts = {
    host: "127.0.0.1",
    port: 4180,
    runsDir: null,
    replaysDir: null,
    packDir: null,
    artDir: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--host" && argv[i + 1]) opts.host = argv[++i];
    else if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === "--runs-dir" && argv[i + 1]) opts.runsDir = argv[++i];
    else if (a === "--replays-dir" && argv[i + 1]) opts.replaysDir = argv[++i];
    else if (a === "--pack" && argv[i + 1]) opts.packDir = argv[++i];
    else if (a === "--art-dir" && argv[i + 1]) opts.artDir = argv[++i];
    else throw new Error(`Unknown argument for dashboard: ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`ReKart Arena — Local Training Control Panel & 3D Replay Studio

Usage:
  node arena/cli/rekart-arena.mjs dashboard [options]

Options:
  --host <addr>        Bind host (default: 127.0.0.1)
  --port <port>        Bind port (default: 4180)
  --runs-dir <dir>     Runs telemetry folder (default: config or ./.rekart-arena-runs)
  --replays-dir <dir>  Replays storage folder (default: config or ./.rekart-arena-replays)
  --pack <dir>         Local BYOA physics pack dir (overrides env / config / auto-detect)
  --art-dir <dir>      Local already-unpacked official art directory (overrides env / config / pack hint)

Environment & Local Config (CLI > Env > .rekart-arena.local.json > Auto):
  REKART_ARENA_PACK_DIR   Default BYOA physics pack directory
  REKART_ARENA_ART_DIR    Default locally unpacked official art directory
  .rekart-arena.local.json Persisted packDir, artDir, runsDir, replaysDir & defaults`);
    return;
  }

  const resolvedEnv = resolveLocalEnvironment({
    cli: {
      packDir: opts.packDir,
      artDir: opts.artDir,
      runsDir: opts.runsDir,
      replaysDir: opts.replaysDir,
    },
  });

  const handle = createDashboardServer({
    runsDir: resolvedEnv.runsDir,
    replaysDir: resolvedEnv.replaysDir,
    packDir: resolvedEnv.packDir,
    artDir: opts.artDir ? resolvedEnv.artDir : null,
    configArtDir: resolvedEnv.sources.artDir === "config" ? resolvedEnv.artDir : null,
    configPath: resolvedEnv.configPath,
    defaults: resolvedEnv.defaults,
    sources: resolvedEnv.sources,
    warnings: resolvedEnv.warnings,
  });
  await new Promise((resolve, reject) => {
    handle.server.once("error", reject);
    handle.server.listen(opts.port, opts.host, resolve);
  });
  const addr = handle.server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : opts.port;
  const artInfo = resolveArtSource({
    explicitArtDir: handle.config.artDir,
    configArtDir: handle.config.configArtDir,
    packDir: handle.config.packDir,
  });
  console.log(
    `ReKart Arena Control Panel & 3D Replay Studio listening at http://${opts.host}:${actualPort}/`
  );
  console.log(`  ${formatResolvedPathsLog(resolvedEnv)}  art=${artInfo.available ? artInfo.source : "procedural"}`);
  for (const w of resolvedEnv.warnings) {
    console.warn(`  WARN: ${w}`);
  }
  if (!artInfo.available && resolvedEnv.artDir && artInfo.reason) {
    console.warn(`  WARN: artDir unavailable — ${artInfo.reason}`);
  }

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
