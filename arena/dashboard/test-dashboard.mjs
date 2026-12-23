#!/usr/bin/env node
/*
 * ReKart Arena — Local Training Control Panel & 3D Replay Studio Test Suite
 *
 * Verifies:
 *   1. Dashboard HTTP server, trilingual UI (zh/en/ko), tab switcher, zero Malgun Gothic,
 *      and whitelisted browser ESM serving (/vendor/three*, /engine/rekart-phys-obstacles.js,
 *      /dashboard/{dds-decoder,replay-viewer,replay-panel}.js)
 *   2. Real starter training via POST /api/runs/start across sampler presets (minimal_state & lidar_1d),
 *      live intermediate progress reporting, auto-saved best/latest replays, and POST /api/runs/:id/verify
 *   3. Replay API: POST /api/replays/record (tt, battle 2-car, ghost 2-car), GET /api/replays,
 *      GET /api/replays/:id, GET /api/replays/:id/ksv, and POST /api/replays/import-ksv (binary & JSON)
 *   4. Local Art Bridge config & security: GET/POST /api/config, refusal of encrypted archive dirs,
 *      path-traversal rejection on /api/runs/*, /api/replays/*, and /api/art/*, and synthetic local PNG serving
 *   5. External Python/PyTorch metrics.jsonl auto-discovery & clean stop control
 *   6. `rekart-arena replay --no-serve --json` CLI verification
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { summarizeStaticUvSlots } from "../byoa/convert-unpacked.mjs";
import { initFromExtractedPack } from "../byoa/rekart-arena-init.mjs";
import {
  ENV_ART_DIR,
  ENV_PACK_DIR,
  LOCAL_CONFIG_FILENAME,
  formatResolvedPathsLog,
  readLocalConfig,
  resolveLocalEnvironment,
  writeLocalConfig,
  writePackArtSourceHint,
} from "../cli/local-config.mjs";
import { clearArtBridgeCaches, readKartArtModel } from "./art-bridge.mjs";
import {
  KART_NORMALS_FRAME_ZUP_CCW,
  alignLightPositionForMirrorX,
  computeSignedVolume,
  normalizeMeshGeometryCcw,
  parseDebugQueryParams,
  transformNormalInverseTranspose,
} from "./geometry-normals.js";
import { DEFAULT_MAX_STEPS, runReplayCli } from "./replay-cli.mjs";
import { isKsvxBinary, parseKsvxBytes } from "../verify-physics/ksvx-codec.mjs";
import {
  DEFAULT_REPLAY_MAX_STEPS,
  HARD_REPLAY_MAX_STEPS,
  importKsvToReplay,
} from "./replay-runner.mjs";
import { createDashboardServer } from "./serve-dashboard.mjs";
import {
  computeKsvDataHash,
  computeKsvHeaderHash,
  decryptKsvEnvelope,
  parseKsvFile,
} from "../../WebClient/public/play/ksv-codec.js";
import { buildGhostRecordFromFrames, exportRaceToKsv } from "../judge/race-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RULE_BOT_DIR = path.resolve(__dirname, "..", "starter-kit", "01_rule_bot");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(baseUrl, reqPath, init = {}) {
  const res = await fetch(`${baseUrl}${reqPath}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function fetchBytes(baseUrl, reqPath, init = {}) {
  const res = await fetch(`${baseUrl}${reqPath}`, init);
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-dashboard-"));
  const runsDir = path.join(tmpDir, "runs");
  const replaysDir = path.join(tmpDir, "replays");
  const handle = createDashboardServer({ runsDir, replaysDir });

  try {
    await new Promise((resolve, reject) => {
      handle.server.once("error", reject);
      handle.server.listen(0, "127.0.0.1", resolve);
    });
    const addr = handle.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Health + HTML Training Monitor & Replay Workbench UI
    const health = await fetchJson(baseUrl, "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.monitorOnly, true);
    assert.equal(health.json.replaysDir, replaysDir);

    const htmlRes = await fetchJson(baseUrl, "/");
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes("progress-bar"), "HTML must contain progress-bar");
    assert.ok(htmlRes.text.includes("runErrorBox"), "HTML must contain runErrorBox");
    assert.ok(htmlRes.text.includes("reward-chart"), "HTML must contain reward-chart");
    assert.ok(htmlRes.text.includes("speed-chart"), "HTML must contain speed-chart");
    assert.ok(htmlRes.text.includes("monitorOnlyNotice"), "HTML must display prominent monitor-only AI notice");
    assert.equal(htmlRes.text.includes('id="startForm"'), false, "Monitor UI must not expose manual training start form");
    assert.equal(htmlRes.text.includes('id="startBtn"'), false, "Monitor UI must not expose manual start training button");
    assert.equal(htmlRes.text.includes('id="samplerSelect"'), false, "Monitor UI must not expose manual parameter controls");
    assert.equal(htmlRes.text.includes('id="stopBtn"'), false, "Monitor UI must not expose manual stop training button");
    assert.equal(htmlRes.text.includes("/api/runs/start"), false, "Monitor UI must not wire /api/runs/start");
    assert.ok(htmlRes.text.includes("metrics.jsonl"), "HTML must document external metrics.jsonl");
    assert.ok(htmlRes.text.includes("dashboardLangSwitch"), "HTML must include trilingual locale switcher");
    assert.ok(htmlRes.text.includes("dashboardTabSwitch"), "HTML must include Training Monitor / 3D Replay tab switcher");
    assert.ok(htmlRes.text.includes("replayViewport"), "HTML must include 3D replay viewport");
    assert.ok(htmlRes.text.includes("replayFallbackNotice"), "HTML must include per-layer fallback notice");
    assert.ok(htmlRes.text.includes("/dashboard/replay-panel.js"), "HTML must import replay-panel.js");
    assert.ok(
      htmlRes.text.includes("로컬 학습 모니터") &&
        htmlRes.text.includes("本地训练监测面板") &&
        htmlRes.text.includes("Local Training Monitor"),
      "HTML must include zh/en/ko Training Monitor translations"
    );
    assert.ok(
      htmlRes.text.includes("当前页面只能用于监测训练，请通过 AI 助手来操作训练") &&
        htmlRes.text.includes("This page only monitors training — operate training via your AI assistant") &&
        htmlRes.text.includes("이 페이지는 학습 모니터링 전용입니다"),
      "HTML must include trilingual AI-operated monitor notice"
    );
    assert.equal(htmlRes.text.includes("Malgun Gothic"), false, "Dashboard CSS must not include Malgun Gothic");

    // 1a. Task 2 CSS layout overflow guards & Task 1/3 UI controls contract
    assert.ok(
      htmlRes.text.includes("grid-template-columns: 330px minmax(0, 1fr)"),
      "Dashboard CSS must use minmax(0, 1fr) on two-column tab grid"
    );
    assert.ok(
      htmlRes.text.includes(".tab-pane > section") && htmlRes.text.includes("min-width: 0"),
      "Dashboard CSS must enforce min-width: 0 on grid section column"
    );
    assert.ok(
      htmlRes.text.includes("repeat(auto-fit, minmax(220px, 1fr))"),
      "Dashboard .stats-grid must use responsive auto-fit minmax(220px, 1fr)"
    );
    assert.ok(
      htmlRes.text.includes("@media (max-width: 1100px)"),
      "Dashboard CSS must collapse to single column below 1100px"
    );
    assert.ok(htmlRes.text.includes("table-scroll"), "Dashboard iterations table must have scroll container");
    assert.ok(htmlRes.text.includes("saveDefaultConfigBtn"), "Dashboard UI must include Save as Default button");
    assert.ok(htmlRes.text.includes("replayDebugModeGroup"), "Replay UI must include normal/brightness debug controls");
    assert.ok(htmlRes.text.includes("togFrontSide"), "Replay UI must include FrontSide culling toggle");
    assert.ok(
      htmlRes.text.includes('id="sliderExposure"') && htmlRes.text.includes('value="1.00"'),
      "Replay UI exposure slider must default to 1.00"
    );
    assert.ok(
      htmlRes.text.includes('id="sliderHemi"') && htmlRes.text.includes('value="1.60"'),
      "Replay UI hemisphere slider must default to 1.60"
    );

    // 1b. Whitelisted static browser ESM modules
    for (const modPath of [
      "/vendor/three.module.js",
      "/vendor/three.core.js",
      "/vendor/fflate.js",
      "/engine/coord-frame.js",
      "/engine/rekart-phys-obstacles.js",
      "/dashboard/dds-decoder.js",
      "/dashboard/geometry-normals.js",
      "/dashboard/replay-viewer.js",
      "/dashboard/replay-panel.js",
    ]) {
      const modRes = await fetchBytes(baseUrl, modPath);
      assert.equal(modRes.status, 200, `Expected 200 for ${modPath}, got ${modRes.status}`);
      assert.ok(
        (modRes.headers.get("content-type") || "").includes("javascript"),
        `Expected javascript content-type for ${modPath}`
      );
      assert.ok(modRes.buf.byteLength > 100, `Expected non-empty ESM module at ${modPath}`);
    }

    // 2. Path traversal guards across runs, replays, and art endpoints
    assert.equal((await fetchJson(baseUrl, "/api/runs/..%2Fetc")).status, 400);
    assert.equal((await fetchJson(baseUrl, "/api/replays/..%2Fetc")).status, 400);
    assert.equal((await fetchJson(baseUrl, "/api/art/track-bundle?track=..%2Fetc")).status, 400);
    assert.equal((await fetchJson(baseUrl, "/api/art/texture?track=village_R01&name=..%2Fsecret.png")).status, 400);
    assert.equal((await fetchJson(baseUrl, "/api/art/kart-model?kart=..%2Fetc")).status, 400);
    assert.equal((await fetchJson(baseUrl, "/api/art/kart-texture?kart=demo_kart&slot=bad")).status, 400);

    // 3. Enforce monitor-only API guards (POST /api/runs/start, /stop, and training defaults edits must 403),
    // then launch real CLI training externally (as an AI assistant would) and monitor live progress.
    const blockedStart = await fetchJson(baseUrl, "/api/runs/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ team: "blocked-ui-start", steps: 256 }),
    });
    assert.equal(blockedStart.status, 403, `POST /api/runs/start must be blocked (403), got ${blockedStart.status}`);
    assert.equal(blockedStart.json.code, "MONITOR_ONLY");

    const blockedDefaults = await fetchJson(baseUrl, "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaults: { steps: 9999, envs: 8 } }),
    });
    assert.equal(blockedDefaults.status, 403, "POST /api/config with training defaults must be blocked (403)");
    assert.equal(blockedDefaults.json.code, "MONITOR_ONLY");

    const runId = "dash-sim-bot-cli-monitor";
    const trainChild = spawn(
      process.execPath,
      [
        path.join(__dirname, "train-starter.mjs"),
        "--team", "dash-sim-bot",
        "--sampler", "lidar_1d",
        "--steps", "640", // 4 envs * 32 evalSteps * 5 iters = 640 steps
        "--envs", "4",
        "--eval-steps", "32",
        "--step-delay-ms", "90",
        "--seed", "7",
        "--runs-dir", runsDir,
        "--run-id", runId,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    const trainExitPromise = new Promise((resolve) => {
      trainChild.once("close", (code) => resolve(code));
    });

    let sawIntermediate = false;
    let finalDetail = null;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const detailRes = await fetchJson(baseUrl, `/api/runs/${encodeURIComponent(runId)}`);
      if (detailRes.status === 200 && detailRes.json && detailRes.json.run) {
        const r = detailRes.json.run;
        if (r.progressPct > 0 && r.progressPct < 100) {
          sawIntermediate = true;
        }
        if (r.status === "completed" || r.status === "failed") {
          finalDetail = detailRes.json;
          break;
        }
      }
      await sleep(45);
    }
    const trainExitCode = await trainExitPromise;
    assert.equal(trainExitCode, 0, `External CLI training exited with code ${trainExitCode}`);

    assert.ok(finalDetail, "Training run did not finish within timeout");
    assert.equal(finalDetail.run.status, "completed", `Run failed: ${finalDetail.run.error}`);
    assert.equal(finalDetail.run.progressPct, 100);
    assert.equal(finalDetail.run.currentStep, 640);
    assert.equal(finalDetail.run.targetSteps, 640);
    assert.equal(finalDetail.run.samplerPreset, "lidar_1d");
    assert.equal(finalDetail.run.obsDim, 36);
    assert.ok(finalDetail.metrics.length === 5, `Expected 5 metric rows, got ${finalDetail.metrics.length}`);
    assert.ok(
      sawIntermediate || finalDetail.metrics.some((m) => m.progressPct > 0 && m.progressPct < 100),
      "Control panel must observe strictly intermediate progress (0 < pct < 100) before completion"
    );
    for (let i = 1; i < finalDetail.metrics.length; i += 1) {
      assert.ok(finalDetail.metrics[i].step > finalDetail.metrics[i - 1].step);
      assert.ok(finalDetail.metrics[i].progressPct > finalDetail.metrics[i - 1].progressPct);
    }
    assert.ok(finalDetail.run.stepsPerSec > 0, "Expected positive steps/s throughput");
    assert.ok(finalDetail.run.maxSpeedKmh > 25, `Expected kart acceleration >25 km/h, got ${finalDetail.run.maxSpeedKmh}`);
    assert.equal(finalDetail.run.submissionReady, true);
    assert.ok(finalDetail.run.bestReplayPublicId, "Training run must expose auto-saved bestReplayPublicId");

    // Verify auto-saved training replay loads cleanly via /api/replays/:id & /ksv
    const autoReplayRes = await fetchJson(
      baseUrl,
      `/api/replays/${encodeURIComponent(finalDetail.run.bestReplayPublicId)}`
    );
    assert.equal(autoReplayRes.status, 200);
    assert.equal(autoReplayRes.json.schema, "ksvx/v1.0");
    assert.equal("format" in autoReplayRes.json, false);
    assert.equal("version" in autoReplayRes.json, false);
    assert.ok(Array.isArray(autoReplayRes.json.cars) && autoReplayRes.json.cars.length === 1);
    assert.ok(autoReplayRes.json.cars[0].frames.length > 10);

    const autoKsvxRes = await fetchBytes(
      baseUrl,
      `/api/replays/${encodeURIComponent(finalDetail.run.bestReplayPublicId)}/ksvx`
    );
    assert.equal(autoKsvxRes.status, 200);
    assert.equal(isKsvxBinary(autoKsvxRes.buf), true, "Default /api/replays/:id/ksvx must emit KXB1 binary");
    const autoKsvxParsed = parseKsvxBytes(autoKsvxRes.buf);
    assert.equal(autoKsvxParsed.ok, true, `Auto-saved KXB1 parse failed: ${(autoKsvxParsed.errors || []).join("; ")}`);
    const autoKsvxDoc = autoKsvxParsed.doc;
    assert.equal(autoKsvxDoc.schema, "ksvx/v1.0");
    assert.equal(autoKsvxDoc.cars[0].frames.length, autoReplayRes.json.cars[0].frames.length);

    // Explicit ?encoding=json must still emit valid UTF-8 JSON
    const autoKsvxJsonRes = await fetchBytes(
      baseUrl,
      `/api/replays/${encodeURIComponent(finalDetail.run.bestReplayPublicId)}/ksvx?encoding=json`
    );
    assert.equal(autoKsvxJsonRes.status, 200);
    assert.equal(isKsvxBinary(autoKsvxJsonRes.buf), false);
    const autoKsvxJsonDoc = JSON.parse(autoKsvxJsonRes.buf.toString("utf8"));
    assert.equal(autoKsvxJsonDoc.schema, "ksvx/v1.0");
    assert.equal(autoKsvxJsonDoc.cars[0].frames.length, autoKsvxDoc.cars[0].frames.length);

    // Whitelisted browser ESM for replay-viewer.js KXB1 URL decoding must be served
    const ksvxBinJsRes = await fetchBytes(baseUrl, "/play/ksvx-bin.js");
    assert.equal(ksvxBinJsRes.status, 200);
    const ksvxCodecJsRes = await fetchBytes(baseUrl, "/play/ksvx-codec.js");
    assert.equal(ksvxCodecJsRes.status, 200);

    const autoKsvRes = await fetchBytes(
      baseUrl,
      `/api/replays/${encodeURIComponent(finalDetail.run.bestReplayPublicId)}/ksv`
    );
    assert.equal(autoKsvRes.status, 200);
    assert.ok(autoKsvRes.buf.byteLength > 64, "Auto-saved KSV must be non-empty");
    const parsedAutoKsv = parseKsvFile(autoKsvRes.buf);
    assert.equal(parsedAutoKsv.version, 12);
    assert.equal(parsedAutoKsv.regionCode, 0x002f);
    assert.equal(parsedAutoKsv.headerPlayerHash, computeKsvHeaderHash(parsedAutoKsv.players));
    assert.equal(parsedAutoKsv.dataIntegrityHash, computeKsvDataHash(parsedAutoKsv.racers));
    assert.ok(parsedAutoKsv.players[0].characterItemId >= 1);
    assert.ok(parsedAutoKsv.players[0].paintItemId >= 1);
    assert.ok(parsedAutoKsv.players[0].kartItemId >= 1);
    assert.ok(parsedAutoKsv.racers[0].stamps.length >= 72, "Auto-saved training KSV must include 7000ms pre-GO countdown");
    assert.equal(parsedAutoKsv.racers[0].stamps[69].tick, 69);
    assert.equal(parsedAutoKsv.racers[0].stamps[69].status, 0);
    assert.equal(parsedAutoKsv.racers[0].stamps[69].xRaw, parsedAutoKsv.racers[0].stamps[0].xRaw);
    assert.equal(parsedAutoKsv.racers[0].stamps[70].tick, 70);
    assert.ok(parsedAutoKsv.description.includes("sampler=lidar_1d"), "Auto-saved KSV must preserve non-empty description");
    // Independent raw-byte check: description precedes trackId and contestImg follows bestTimeMs
    // (guards against the swapped-header bug that triggers out-of-bounds reads in external loaders)
    {
      const raw = decryptKsvEnvelope(autoKsvRes.buf).raw;
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      let off = 0;
      const u8 = () => raw[off++];
      const u16 = () => { const v = dv.getUint16(off, true); off += 2; return v; };
      const u32 = () => { const v = dv.getUint32(off, true); off += 4; return v; };
      const wstr = () => {
        const len = u32();
        let s = "";
        for (let k = 0; k < len; k += 1) s += String.fromCharCode(u16());
        return s;
      };
      assert.equal(u32(), 0x3f1c069d); // headerHash
      wstr(); u16(); u8(); u8(); u32(); u32(); // title..recordId
      wstr(); wstr(); u32(); u32(); // accountId..dataIntegrityHash
      assert.equal(u8(), 0); // isOfficial
      assert.equal(wstr(), parsedAutoKsv.description);
      assert.equal(wstr(), parsedAutoKsv.trackId);
      assert.equal(u32(), 0); // headerFlags
      assert.equal(u32(), parsedAutoKsv.bestTimeMs);
      assert.equal(wstr(), ""); // contestImg
      assert.equal(u32(), 4); // blobLen
    }

    // Verify GET /api/runs lists the completed run accurately
    const listRes = await fetchJson(baseUrl, "/api/runs");
    assert.equal(listRes.status, 200);
    const listed = listRes.json.runs.find((r) => r.runId === runId);
    assert.ok(listed, "Run missing from GET /api/runs");
    assert.equal(listed.progressPct, 100);
    assert.equal(listed.status, "completed");

    // 4. One-click Pre-Flight Verify via POST /api/runs/:id/verify
    const verifyRes = await fetchJson(baseUrl, `/api/runs/${encodeURIComponent(runId)}/verify`, {
      method: "POST",
    });
    assert.equal(verifyRes.status, 200, `Verify API error: ${verifyRes.text}`);
    assert.equal(
      verifyRes.json.verifyResult.ok,
      true,
      `Submission failed verify: ${JSON.stringify(verifyRes.json.verifyResult.errors)}`
    );
    assert.equal(verifyRes.json.verifyResult.determinism.ok, true);
    // lidar_1d = 36D -> 16 -> 7 => 36*16 + 16*7 = 688 MACs
    assert.equal(verifyRes.json.verifyResult.onnx.macs, 688);

    // 5. Replay API: record TT, 2-car Battle, 2-car Ghost, and KSV import round-trip
    const recBattle = await fetchJson(baseUrl, "/api/replays/record", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "battle",
        maxSteps: 80,
        entries: [
          { submissionDir: RULE_BOT_DIR, label: "RuleBot A" },
          { submissionDir: finalDetail.run.submissionDir, label: "Trained LidarBot" },
        ],
      }),
    });
    assert.equal(recBattle.status, 201, `Battle record failed: ${recBattle.text}`);
    assert.equal(recBattle.json.mode, "battle");
    assert.equal(recBattle.json.carCount, 2);
    assert.ok(recBattle.json.ksvBytes > 64);

    const battleDocRes = await fetchJson(
      baseUrl,
      `/api/replays/${encodeURIComponent(recBattle.json.replayId)}`
    );
    assert.equal(battleDocRes.status, 200);
    assert.ok(
      battleDocRes.json.coordinateFrame === "native" ||
        battleDocRes.json.coordinateFrame === "web-mirrored",
      `Expected coordinateFrame on recorded replay, got ${battleDocRes.json.coordinateFrame}`
    );

    // Duration-derived step caps must stay scaled for unified 8 ms physics (19.2 s default / 16 min hard cap)
    assert.equal(DEFAULT_REPLAY_MAX_STEPS, 2400);
    assert.equal(DEFAULT_MAX_STEPS, 2400);
    assert.equal(HARD_REPLAY_MAX_STEPS, 120000);

    const recGhost = await fetchJson(baseUrl, "/api/replays/record", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "ghost",
        maxSteps: null,
        maxDurationMs: 1024,
        entries: [
          { submissionDir: RULE_BOT_DIR, label: "Ghost A" },
          { botSpec: { kind: "builtin", policy: "straight" }, label: "Ghost B" },
        ],
      }),
    });
    assert.equal(recGhost.status, 201, `Ghost record failed: ${recGhost.text}`);
    assert.equal(recGhost.json.mode, "ghost");
    assert.equal(recGhost.json.carCount, 2);
    assert.equal(recGhost.json.durationMs, 1024);

    // Invalid / non-finite step/duration payloads must fall back to default (1600 physics steps @ 8ms = 12800ms), never collapse to 16 steps
    const recFallback = await fetchJson(baseUrl, "/api/replays/record", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "tt",
        maxSteps: -5,
        maxDurationMs: "Infinity",
        entries: [{ botSpec: { kind: "builtin", policy: "straight" }, label: "Fallback Car" }],
      }),
    });
    assert.equal(recFallback.status, 201, `Fallback record failed: ${recFallback.text}`);
    assert.ok(recFallback.json.durationMs > 1000, `Expected default fallback duration, got ${recFallback.json.durationMs}`);

    // Confirm replay-panel.js browser script matches 37500-step (5-min @ 8ms) server cap (no stale 18750 / 4000 truncation)
    const panelSrc = fs.readFileSync(path.join(__dirname, "replay-panel.js"), "utf8");
    assert.equal(panelSrc.includes("Math.min(37500"), true, "replay-panel.js must allow up to 37500 physics steps (5 min @ 8ms)");
    assert.equal(panelSrc.includes("Math.min(18750"), false, "replay-panel.js must not retain stale 18750-step (16ms) cap");
    assert.equal(panelSrc.includes("Math.min(4000"), false, "replay-panel.js must not retain stale 4000-step cap");

    const battleKsvx = await fetchBytes(
      baseUrl,
      `/api/replays/${encodeURIComponent(recBattle.json.replayId)}/ksvx`
    );
    assert.equal(battleKsvx.status, 200);
    assert.equal(isKsvxBinary(battleKsvx.buf), true, "Battle /ksvx export must default to KXB1 binary");
    const parsedBattleRes = parseKsvxBytes(battleKsvx.buf);
    assert.equal(parsedBattleRes.ok, true, `Battle KXB1 parse failed: ${(parsedBattleRes.errors || []).join("; ")}`);
    const parsedBattleKsvx = parsedBattleRes.doc;
    assert.equal(parsedBattleKsvx.schema, "ksvx/v1.0");
    assert.equal("format" in parsedBattleKsvx, false);
    assert.equal("version" in parsedBattleKsvx, false);
    assert.equal(parsedBattleKsvx.timingMode, "fixed");
    assert.equal(parsedBattleKsvx.stepDtMs, 8);
    assert.equal(parsedBattleKsvx.sampleRateHz, 125);
    assert.equal(parsedBattleKsvx.cars.length, 2);

    // Import exported KXB1 binary .ksvx back via POST /api/replays/import-ksvx
    const importedKsvx = await fetchJson(baseUrl, "/api/replays/import-ksvx?fileName=roundtrip_battle.ksvx", {
      method: "POST",
      headers: { "Content-Type": "application/vnd.rekart.ksvx" },
      body: battleKsvx.buf,
    });
    assert.equal(importedKsvx.status, 201, `KSVX binary import failed: ${importedKsvx.text}`);
    assert.equal(importedKsvx.json.schema, "ksvx/v1.0");
    assert.equal(importedKsvx.json.carCount, 2);

    // Arbitrary-frequency (60 Hz) & variable-dt .ksvx files import cleanly without being locked to 16 ms
    const ksvx60 = structuredClone(parsedBattleKsvx);
    ksvx60.timingMode = "fixed";
    ksvx60.stepDtMs = 16.6667;
    ksvx60.sampleRateHz = 60;
    const imported60 = await fetchJson(baseUrl, "/api/replays/import-ksvx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "capture_60hz.ksvx", ksvx: ksvx60 }),
    });
    assert.equal(imported60.status, 201, `60 Hz KSVX import failed: ${imported60.text}`);
    const loaded60 = await fetchJson(baseUrl, `/api/replays/${encodeURIComponent(imported60.json.replayId)}`);
    assert.equal(loaded60.status, 200);
    assert.equal(loaded60.json.schema, "ksvx/v1.0");
    assert.equal(loaded60.json.sampleRateHz, 60);

    const ksvxVar = structuredClone(parsedBattleKsvx);
    ksvxVar.timingMode = "variable";
    ksvxVar.stepDtMs = null;
    ksvxVar.sampleRateHz = null;
    const importedVar = await fetchJson(baseUrl, "/api/replays/import-ksvx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "capture_var.ksvx", ksvx: ksvxVar }),
    });
    assert.equal(importedVar.status, 201, `Variable-dt KSVX import failed: ${importedVar.text}`);
    const loadedVar = await fetchJson(baseUrl, `/api/replays/${encodeURIComponent(importedVar.json.replayId)}`);
    assert.equal(loadedVar.status, 200);
    assert.equal(loadedVar.json.timingMode, "variable");
    assert.equal(loadedVar.json.stepDtMs, null);

    // Legacy rekart-arena-replay/v1 JSON imports cleanly and upgrades to ksvx/v1.0
    const legacyPayload = { ...parsedBattleKsvx, schema: "rekart-arena-replay/v1" };
    const importedLegacy = await fetchJson(baseUrl, "/api/replays/import-ksvx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "legacy_demo.replay.json", ksvx: legacyPayload }),
    });
    assert.equal(importedLegacy.status, 201, `Legacy replay import failed: ${importedLegacy.text}`);
    assert.equal(importedLegacy.json.schema, "ksvx/v1.0");

    // Malformed .ksvx must be rejected with 400
    const badKsvx = await fetchJson(baseUrl, "/api/replays/import-ksvx?fileName=bad.ksvx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ schema: "ksvx/v1.0", trackId: "demo", cars: [] }),
    });
    assert.equal(badKsvx.status, 400, "Malformed .ksvx with empty cars[] must return 400");

    const battleKsv = await fetchBytes(
      baseUrl,
      `/api/replays/${encodeURIComponent(recBattle.json.replayId)}/ksv`
    );
    assert.equal(battleKsv.status, 200);
    const parsedBattleKsv = parseKsvFile(battleKsv.buf);
    assert.equal(parsedBattleKsv.racers.length, 2);
    assert.equal(parsedBattleKsv.regionCode, 0x002f);
    assert.equal(parsedBattleKsv.racers[0].stamps[69].tick, 69);
    assert.equal(parsedBattleKsv.racers[0].stamps[69].status, 0);
    assert.equal(parsedBattleKsv.racers[0].stamps[70].tick, 70);

    // Export Web-mirrored BYOA frames -> native KTRK .ksv -> importKsvToReplay round-trip
    // verifies both official-client native world coordinates AND countdown trim restoration.
    const synthPackDir = path.join(tmpDir, "ksv-transform-pack");
    fs.mkdirSync(synthPackDir, { recursive: true });
    fs.writeFileSync(
      path.join(synthPackDir, "tracks.json"),
      JSON.stringify({
        tracks: {
          forest_R02: {
            ktkz: "tracks/forest_R02.ktkz",
            cMin: [-7.913147, -134.8193, -0.718708],
            cMax: [1084.896, 1392.051, 172.8659],
            cGroundZ: 60.39529,
            mirrorX: true,
          },
        },
      }),
      "utf8"
    );
    const forestTransform = {
      centerX: (-7.913147 + 1084.896) * 0.5,
      centerY: (-134.8193 + 1392.051) * 0.5,
      groundZ: 60.39529,
      mirrorX: true,
    };
    const webGhost = buildGhostRecordFromFrames({
      trackId: "forest_R02",
      kartId: "demo_kart",
      frames: [
        { timeMs: 0, position: [-200.36, -289.93, 0], orientation: [0.0166, 0, 0, 0.9999], velocity: [0, 0, 0], speedKmh: 0, grounded: true },
        { timeMs: 200, position: [-199.5, -285.0, 0.2], orientation: [0.04, 0, 0, 0.9992], velocity: [4, 24, 1], speedKmh: 87, grounded: true },
        { timeMs: 500, position: [-197.0, -275.0, 0.6], orientation: [0.06, 0, 0, 0.9982], velocity: [8, 33, 1.3], speedKmh: 122, grounded: true },
      ],
      masks: [0, 1, 1],
      trackTransform: forestTransform,
      riderName: "roundtrip-team",
    });
    const nativeForestKsv = exportRaceToKsv([webGhost], {
      trackId: "forest_R02",
      trackTransform: forestTransform,
      playerNames: ["roundtrip-team"],
    });
    const nativeForestParsed = parseKsvFile(nativeForestKsv.bytes);
    assert.ok(Math.abs(nativeForestParsed.racers[0].stamps[0].position[0] - 738.85) < 0.2);
    assert.ok(Math.abs(nativeForestParsed.racers[0].stamps[0].position[1] - 338.69) < 0.2);
    assert.ok(Math.abs(nativeForestParsed.racers[0].stamps[0].position[2] - 60.40) < 0.2);
    const reimportedForest = importKsvToReplay({
      ksvBytes: nativeForestKsv.bytes,
      fileName: "forest_R02_compat.ksv",
      packDir: synthPackDir,
      nativeCoordinates: false,
    });
    const reimportedF0 = reimportedForest.replay.cars[0].frames[0];
    assert.equal(reimportedF0[0], 0, "importKsvToReplay must trim 7000ms countdown back to tMs=0");
    assert.ok(Math.abs(reimportedF0[1] - (-200.36)) < 0.2, `reimported web X=${reimportedF0[1]}`);
    assert.ok(Math.abs(reimportedF0[2] - (-289.93)) < 0.2, `reimported web Y=${reimportedF0[2]}`);
    assert.ok(Math.abs(reimportedF0[3] - 0) < 0.2, `reimported web Z=${reimportedF0[3]}`);
    // Quaternion double-cover parity (q or -q matches input [0.0166, 0, 0, 0.9999])
    const qDot = Math.abs(
      reimportedF0[4] * 0.0166 +
      reimportedF0[5] * 0 +
      reimportedF0[6] * 0 +
      reimportedF0[7] * 0.9999
    );
    assert.ok(qDot > 0.999, `reimported orientation must match original web quat (|dot|=${qDot})`);

    const reimportedNative = importKsvToReplay({
      ksvBytes: nativeForestKsv.bytes,
      fileName: "forest_R02_native.ksv",
      packDir: synthPackDir,
    });
    assert.equal(reimportedNative.replay.coordinateFrame, "native");
    const nativeF0 = reimportedNative.replay.cars[0].frames[0];
    assert.equal(nativeF0[0], 0);
    assert.ok(Math.abs(nativeF0[1] - 738.85) < 0.2, `reimported native X=${nativeF0[1]}`);
    assert.ok(Math.abs(nativeF0[2] - 338.69) < 0.2, `reimported native Y=${nativeF0[2]}`);
    assert.ok(Math.abs(nativeF0[3] - 60.40) < 0.2, `reimported native Z=${nativeF0[3]}`);

    // Import raw binary .ksv back via POST /api/replays/import-ksv
    const importedBin = await fetchJson(baseUrl, "/api/replays/import-ksv?fileName=roundtrip_battle.ksv", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: battleKsv.buf,
    });
    assert.equal(importedBin.status, 201, `Binary KSV import failed: ${importedBin.text}`);
    assert.equal(importedBin.json.carCount, 2);

    // Import base64 JSON .ksv
    const importedJson = await fetchJson(baseUrl, "/api/replays/import-ksv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: "roundtrip_json.ksv",
        ksvBase64: battleKsv.buf.toString("base64"),
      }),
    });
    assert.equal(importedJson.status, 201, `JSON KSV import failed: ${importedJson.text}`);
    assert.equal(importedJson.json.carCount, 2);

    const listReplaysRes = await fetchJson(baseUrl, "/api/replays");
    assert.equal(listReplaysRes.status, 200);
    assert.ok(listReplaysRes.json.replays.length >= 5, "Expected auto-saved + recorded + imported replays");

    // 6. Local Art Bridge config & security (encrypted archive refusal + synthetic PNG serving)
    const cfg0 = await fetchJson(baseUrl, "/api/config");
    assert.equal(cfg0.status, 200);
    assert.equal(cfg0.json.ok, true);
    assert.ok(Array.isArray(cfg0.json.submissions) && cfg0.json.submissions.length >= 2);

    const badEncryptedDir = path.join(tmpDir, "encrypted-fake");
    fs.mkdirSync(badEncryptedDir, { recursive: true });
    fs.writeFileSync(path.join(badEncryptedDir, "dummy.rho"), Buffer.from("FAKE_ARCHIVE"));
    const cfgReject = await fetchJson(baseUrl, "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artDir: badEncryptedDir }),
    });
    assert.equal(cfgReject.status, 400, "Server must refuse directory containing encrypted archive files");

    const badLpkDir = path.join(tmpDir, "encrypted-lpk-fake");
    fs.mkdirSync(path.join(badLpkDir, "Data"), { recursive: true });
    fs.writeFileSync(path.join(badLpkDir, "Data", "pack0.lpk"), Buffer.from("FAKE_LPK_ARCHIVE"));
    const cfgRejectLpk = await fetchJson(baseUrl, "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artDir: badLpkDir }),
    });
    assert.equal(cfgRejectLpk.status, 400, "Server must refuse directory containing .lpk encrypted archives");
    assert.match(cfgRejectLpk.text, /\.lpk/i);

    const synthArtDir = path.join(tmpDir, "unpacked-art");
    const trackTexDir = path.join(synthArtDir, "track", "demo_track");
    const kartModelDir = path.join(synthArtDir, "kart_", "demo_kart");
    fs.mkdirSync(trackTexDir, { recursive: true });
    fs.mkdirSync(kartModelDir, { recursive: true });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(trackTexDir, "road_test.png"), fakePng);
    fs.writeFileSync(path.join(kartModelDir, "model.1s"), Buffer.from([0xaa, 0x47, 0x49, 0x02]));

    const cfgAccept = await fetchJson(baseUrl, "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artDir: synthArtDir }),
    });
    assert.equal(cfgAccept.status, 200, `Expected valid artDir acceptance: ${cfgAccept.text}`);
    assert.equal(cfgAccept.json.artAvailable, true);
    assert.equal(cfgAccept.json.artSource, "explicit");
    assert.ok(Array.isArray(cfgAccept.json.assets.kartsWithModel));
    assert.ok(cfgAccept.json.assets.kartsWithModel.includes("demo_kart"));
    assert.equal(typeof cfgAccept.json.assets.kartsMissingModelCount, "number");

    const texRes = await fetchBytes(baseUrl, "/api/art/texture?track=demo_track&name=road_test");
    assert.equal(texRes.status, 200);
    assert.equal(texRes.headers.get("content-type"), "image/png");
    assert.deepEqual(texRes.buf, fakePng);

    const bundleRes = await fetchJson(baseUrl, "/api/art/track-bundle?track=demo_track");
    assert.equal(bundleRes.status, 200);
    assert.equal(typeof bundleRes.json.hasTrack1s, "boolean");
    assert.equal(typeof bundleRes.json.meshUvTransforms, "object");
    assert.equal(typeof bundleRes.json.skydomeUvTransforms, "object");
    assert.ok(Array.isArray(bundleRes.json.missingTextures));
    assert.equal(typeof bundleRes.json.textureStats.missing, "number");

    // 6b. Static .1s 5-slot UV transform summarization invariants
    assert.equal(summarizeStaticUvSlots([0, 0, 1, 1, 0]), true);
    assert.equal(summarizeStaticUvSlots([0, 0, null, 1, 0]), null);
    const scaledAffine = summarizeStaticUvSlots([0, 0, 2, 1, 0]);
    assert.ok(Array.isArray(scaledAffine) && scaledAffine.length === 6);
    assert.equal(scaledAffine[0], 2);
    assert.equal(scaledAffine[3], -1);

    const missingTex = await fetchJson(baseUrl, "/api/art/texture?track=demo_track&name=does_not_exist");
    assert.equal(missingTex.status, 404);

    // 6c. Cross-theme texture fallback (shared ad_board_* / locale @zh / theme alias) +
    // on-demand `track.1s` geometry fallback when `packDir` does not mount the track.
    const buildSyntheticOneS = ({ meshName = "road_main", texName = "ad_board_a" } = {}) => {
      const parts = [];
      const u8 = (v) => Buffer.from([v & 0xff]);
      const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v, 0); return b; };
      const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
      const f32b = (arr) => {
        const b = Buffer.alloc(arr.length * 4);
        arr.forEach((v, i) => b.writeFloatLE(v, i * 4));
        return b;
      };
      const wstr = (s) => Buffer.concat([u32(s.length), Buffer.from(s, "utf16le")]);
      // REC_TRILIST header
      parts.push(u16(0x47aa), u16(0x0382), u32(1));
      parts.push(wstr(meshName));
      parts.push(u32(0)); // childCnt = 0
      // Identity RTS (9 rot + 3 trans + 3 scale)
      parts.push(f32b([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1]));
      parts.push(Buffer.alloc(61)); // fixed mesh node tail
      // Element props: alpha=0, cull=0, matA=0, matB=0, tex=1
      parts.push(u8(0), u8(0), u8(0), u8(0), u8(1));
      // REC_MAT_TEX (0x0496)
      parts.push(u16(0x47aa), u16(0x0496), u32(1));
      parts.push(u32(0)); // header field
      parts.push(u8(1), u16(0x27aa), u16(1), wstr(texName)); // hasTexName + SHARED_DEF
      parts.push(Buffer.alloc(24)); // texture stage flags/fields
      parts.push(u8(0), u8(0), u8(0), u8(0), u8(0)); // 5 uv anim slots = none
      parts.push(f32b([1])); // baseAlpha
      parts.push(u8(0), u8(0)); // alphaAnim=0, prop=0
      // Remaining element props: attrB=0, attrA=0, depth=0, extraProp=0
      parts.push(u8(0), u8(0), u8(0), u8(0));
      parts.push(u32(0)); // alphaBias
      // Shared inline geometry (1 triangle)
      parts.push(u16(0x27aa), u16(1)); // SHARED_DEF + sid
      parts.push(u16(3), u8(1)); // vc=3, hasPos=1
      parts.push(f32b([10, 20, 5, 30, 20, 5, 10, 40, 5]));
      parts.push(u8(0), u8(0), u8(1), u8(0)); // nrm=0, col=0, uv=1, uv2=0
      parts.push(f32b([0, 0, 1, 0, 0, 1]));
      parts.push(u8(0), u16(3), u16(0), u16(1), u16(2)); // gmode=0, ic=3, indices
      return Buffer.concat(parts);
    };

    const crossOwnPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11]);
    const crossOtherPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x22]);
    const crossAdPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x33]);
    const crossMechPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x44]);
    const crossLocalePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x55]);

    fs.mkdirSync(path.join(synthArtDir, "track", "fairy_R01"), { recursive: true });
    fs.mkdirSync(path.join(synthArtDir, "theme", "fairy", "texture"), { recursive: true });
    fs.mkdirSync(path.join(synthArtDir, "theme", "xyy", "texture"), { recursive: true });
    fs.mkdirSync(path.join(synthArtDir, "theme", "mechanic", "texture"), { recursive: true });
    fs.writeFileSync(
      path.join(synthArtDir, "track", "fairy_R01", "track.1s"),
      buildSyntheticOneS({ meshName: "fairy_road", texName: "ad_board_a" })
    );
    fs.writeFileSync(path.join(synthArtDir, "theme", "fairy", "texture", "shared_clash.png"), crossOwnPng);
    fs.writeFileSync(path.join(synthArtDir, "theme", "xyy", "texture", "shared_clash.png"), crossOtherPng);
    fs.writeFileSync(path.join(synthArtDir, "theme", "xyy", "texture", "ad_board_a.png"), crossAdPng);
    fs.writeFileSync(path.join(synthArtDir, "theme", "xyy", "texture", "ad_fence_b@zh.png"), crossLocalePng);
    fs.writeFileSync(path.join(synthArtDir, "theme", "mechanic", "texture", "mech_plate.png"), crossMechPng);
    clearArtBridgeCaches();

    // Own theme wins on stem collision; missing own/common resolves from cross-theme + locale strip
    const ownHit = await fetchBytes(baseUrl, "/api/art/texture?track=fairy_R01&name=shared_clash");
    assert.equal(ownHit.status, 200);
    assert.deepEqual(ownHit.buf, crossOwnPng, "Own theme texture must take precedence over cross-theme fallback");

    const crossAdHit = await fetchBytes(baseUrl, "/api/art/texture?track=fairy_R01&name=ad_board_a");
    assert.equal(crossAdHit.status, 200);
    assert.deepEqual(crossAdHit.buf, crossAdPng, "Missing track texture must resolve via cross-theme fallback");

    const crossLocaleHit = await fetchBytes(baseUrl, "/api/art/texture?track=fairy_R01&name=ad_fence_b");
    assert.equal(crossLocaleHit.status, 200);
    assert.deepEqual(crossLocaleHit.buf, crossLocalePng, "Cross-theme fallback must support @xx locale suffix stripping");

    const aliasHit = await fetchBytes(baseUrl, "/api/art/texture?track=transformer_R01&name=mech_plate");
    assert.equal(aliasHit.status, 200);
    assert.deepEqual(aliasHit.buf, crossMechPng, "Theme alias transformer -> mechanic must resolve");

    // On-demand `track.1s` geometry + sidecar fallback when `packDir` does not mount `fairy_R01`
    const fairyBundle = await fetchJson(baseUrl, "/api/art/track-bundle?track=fairy_R01");
    assert.equal(fairyBundle.status, 200);
    assert.equal(fairyBundle.json.procedural, false, "Unmounted track present in artDir/track/<id>/track.1s must not fall back to procedural");
    assert.equal(fairyBundle.json.hasKtkz, true);
    assert.equal(fairyBundle.json.geometrySource, "art-1s");
    assert.ok(fairyBundle.json.transform, "On-demand track.1s fallback must provide display transform");
    assert.equal(fairyBundle.json.textures.ad_board_a?.found, true, "On-demand track.1s bundle must resolve cross-theme textures");

    const fairyKtrk = await fetchBytes(baseUrl, "/api/art/track-ktrk?track=fairy_R01");
    assert.equal(fairyKtrk.status, 200, "GET /api/art/track-ktrk must serve on-demand KTRK bytes from artDir track.1s");
    assert.equal(fairyKtrk.buf.subarray(0, 4).toString("ascii"), "KTRK");

    const fairySidecars = await fetchJson(baseUrl, "/api/art/track-sidecars?track=fairy_R01");
    assert.equal(fairySidecars.status, 200);
    assert.ok(fairySidecars.json.entry && fairySidecars.json.entry.bounds, "GET /api/art/track-sidecars must fall back to artDir track.1s entry");

    // Explicitly procedural demo track must NOT be overridden even if artDir exists
    const demoBundle = await fetchJson(baseUrl, "/api/art/track-bundle?track=demo_R01");
    assert.equal(demoBundle.status, 200);
    assert.equal(demoBundle.json.procedural, true);
    assert.equal(demoBundle.json.geometrySource, "none");

    // 6d. Nested wrapper & per-archive split unpacked art layouts resolve track, theme, and kart models
    const nestedArtDir = path.join(tmpDir, "unpacked-nested-art");
    fs.mkdirSync(path.join(nestedArtDir, "extracted", "track", "fairy_R01"), { recursive: true });
    fs.mkdirSync(path.join(nestedArtDir, "extracted", "theme", "fairy", "texture"), { recursive: true });
    fs.mkdirSync(path.join(nestedArtDir, "extracted", "kart_", "demo_kart"), { recursive: true });
    fs.writeFileSync(
      path.join(nestedArtDir, "extracted", "track", "fairy_R01", "track.1s"),
      buildSyntheticOneS({ meshName: "nested_road", texName: "nested_tex" })
    );
    fs.writeFileSync(path.join(nestedArtDir, "extracted", "theme", "fairy", "texture", "nested_tex.png"), crossOwnPng);
    fs.writeFileSync(path.join(nestedArtDir, "extracted", "kart_", "demo_kart", "model.1s"), Buffer.from([0xaa, 0x47, 0x49, 0x02]));
    fs.writeFileSync(path.join(nestedArtDir, "extracted", "kart_", "demo_kart", "0.png"), fakePng);

    const cfgNested = await fetchJson(baseUrl, "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artDir: nestedArtDir }),
    });
    assert.equal(cfgNested.status, 200, `Expected nested artDir acceptance: ${cfgNested.text}`);
    assert.ok(cfgNested.json.assets.kartsWithModel.includes("demo_kart"), "Nested wrapper kart_/demo_kart/model.1s must be detected");
    const nestedTex = await fetchBytes(baseUrl, "/api/art/texture?track=fairy_R01&name=nested_tex");
    assert.equal(nestedTex.status, 200, "Nested wrapper theme texture must resolve");
    assert.deepEqual(nestedTex.buf, crossOwnPng);
    const nestedBundle = await fetchJson(baseUrl, "/api/art/track-bundle?track=fairy_R01");
    assert.equal(nestedBundle.status, 200);
    assert.equal(nestedBundle.json.geometrySource, "art-1s");
    assert.equal(nestedBundle.json.textures.nested_tex?.found, true);
    const nestedKartTex = await fetchBytes(baseUrl, "/api/art/kart-texture?kart=demo_kart&slot=0");
    assert.equal(nestedKartTex.status, 200, "Nested wrapper kart texture slot 0 must resolve");
    assert.deepEqual(nestedKartTex.buf, fakePng);

    const splitArtDir = path.join(tmpDir, "unpacked-split-art");
    fs.mkdirSync(path.join(splitArtDir, "pack_tracks", "track", "fairy_R01"), { recursive: true });
    fs.mkdirSync(path.join(splitArtDir, "pack_theme", "theme", "fairy", "texture"), { recursive: true });
    fs.mkdirSync(path.join(splitArtDir, "pack_karts", "kart_", "demo_kart"), { recursive: true });
    fs.writeFileSync(
      path.join(splitArtDir, "pack_tracks", "track", "fairy_R01", "track.1s"),
      buildSyntheticOneS({ meshName: "split_road", texName: "split_tex" })
    );
    fs.writeFileSync(path.join(splitArtDir, "pack_theme", "theme", "fairy", "texture", "split_tex.png"), crossAdPng);
    fs.writeFileSync(path.join(splitArtDir, "pack_karts", "kart_", "demo_kart", "model.1s"), Buffer.from([0xaa, 0x47, 0x49, 0x02]));
    fs.writeFileSync(path.join(splitArtDir, "pack_karts", "kart_", "demo_kart", "1.png"), crossMechPng);

    const cfgSplit = await fetchJson(baseUrl, "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artDir: splitArtDir }),
    });
    assert.equal(cfgSplit.status, 200, `Expected split artDir acceptance: ${cfgSplit.text}`);
    assert.ok(cfgSplit.json.assets.kartsWithModel.includes("demo_kart"), "Per-archive split kart_/demo_kart/model.1s must be detected");
    const splitTex = await fetchBytes(baseUrl, "/api/art/texture?track=fairy_R01&name=split_tex");
    assert.equal(splitTex.status, 200, "Per-archive split theme texture must resolve");
    assert.deepEqual(splitTex.buf, crossAdPng);
    const splitKartTex = await fetchBytes(baseUrl, "/api/art/kart-texture?kart=demo_kart&slot=1");
    assert.equal(splitKartTex.status, 200, "Per-archive split kart texture slot 1 must resolve");
    assert.deepEqual(splitKartTex.buf, crossMechPng);

    // 7. `rekart-arena replay --no-serve` CLI integration
    const cliReplayRes = await runReplayCli([
      "--submission", RULE_BOT_DIR,
      "--steps", "60",
      "--replays-dir", replaysDir,
      "--out-id", "cli-smoke-tt",
      "--no-serve",
      "--json",
    ]);
    assert.equal(cliReplayRes.ok, true);
    assert.equal(cliReplayRes.summary.replayId, "cli-smoke-tt");
    assert.equal(typeof cliReplayRes.summary.laps, "number");
    assert.equal(typeof cliReplayRes.summary.cars[0].lap, "number");
    assert.equal(typeof cliReplayRes.summary.cars[0].lapsCompleted, "number");
    assert.equal(typeof cliReplayRes.summary.cars[0].lapProgress, "number");
    assert.ok(fs.existsSync(cliReplayRes.summary.jsonPath));
    assert.ok(fs.existsSync(cliReplayRes.summary.ksvPath));

    // 8. External Python/PyTorch metrics.jsonl auto-discovery
    const extDir = path.join(runsDir, "external-py-ppo-demo");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "metrics.jsonl"),
      [
        JSON.stringify({
          ts: "2026-12-09T08:00:00Z",
          iteration: 1,
          step: 250,
          targetSteps: 1000,
          reward: 3.5,
          bestReward: 3.5,
          avgSpeedKmh: 92.1,
          maxSpeedKmh: 120.4,
          stepsPerSec: 1800,
        }),
        JSON.stringify({
          ts: "2026-12-09T08:00:02Z",
          iteration: 2,
          step: 500,
          targetSteps: 1000,
          reward: 7.2,
          bestReward: 7.2,
          avgSpeedKmh: 118.6,
          maxSpeedKmh: 155.0,
          stepsPerSec: 2100,
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const extDetail = await fetchJson(baseUrl, "/api/runs/external-py-ppo-demo");
    assert.equal(extDetail.status, 200);
    assert.equal(extDetail.json.run.progressPct, 50);
    assert.equal(extDetail.json.run.status, "running");
    assert.equal(extDetail.json.run.bestReward, 7.2);
    assert.equal(extDetail.json.run.maxSpeedKmh, 155);

    // 9. Monitor-only enforcement on POST /api/runs/:id/stop
    const blockedStop = await fetchJson(baseUrl, `/api/runs/${encodeURIComponent(runId)}/stop`, {
      method: "POST",
    });
    assert.equal(blockedStop.status, 403, `POST /api/runs/:id/stop must be blocked (403), got ${blockedStop.status}`);
    assert.equal(blockedStop.json.code, "MONITOR_ONLY");

    // 10. Task 1: Persistent local config (.rekart-arena.local.json), precedence chain & restart reload
    const cfgSandbox = path.join(tmpDir, "cfg-sandbox");
    const autoCacheDir = path.join(cfgSandbox, ".rekart-arena-cache");
    const packFromConfig = path.join(cfgSandbox, "pack-config");
    const packFromEnv = path.join(cfgSandbox, "pack-env");
    const packFromCli = path.join(cfgSandbox, "pack-cli");
    const artFromHint = path.join(cfgSandbox, "art-hint");
    const artFromConfig = path.join(cfgSandbox, "art-config");
    const artFromEnv = path.join(cfgSandbox, "art-env");
    const artFromCli = path.join(cfgSandbox, "art-cli");

    for (const pDir of [autoCacheDir, packFromConfig, packFromEnv, packFromCli]) {
      fs.mkdirSync(path.join(pDir, "karts"), { recursive: true });
      fs.writeFileSync(path.join(pDir, "tracks.json"), JSON.stringify({ default: "demo_R01", tracks: {} }), "utf8");
    }
    for (const aDir of [artFromHint, artFromConfig, artFromEnv, artFromCli]) {
      fs.mkdirSync(path.join(aDir, "track"), { recursive: true });
    }
    writePackArtSourceHint(autoCacheDir, artFromHint);

    // 10a. Auto-detect fallback when no CLI / Env / Config present
    const resAuto = resolveLocalEnvironment({ cli: {}, env: {}, cwd: cfgSandbox });
    assert.equal(resAuto.packDir, autoCacheDir);
    assert.equal(resAuto.sources.packDir, "auto");
    assert.equal(resAuto.artDir, artFromHint);
    assert.equal(resAuto.sources.artDir, "auto");
    assert.equal(resAuto.warnings.length, 0);

    // 10b. Config beats Auto
    const localCfgFile = path.join(cfgSandbox, LOCAL_CONFIG_FILENAME);
    writeLocalConfig(
      {
        packDir: packFromConfig,
        artDir: artFromConfig,
        runsDir: path.join(cfgSandbox, "custom-runs"),
        replaysDir: path.join(cfgSandbox, "custom-replays"),
        defaults: {
          team: "cfg-team",
          trackId: "village_R01",
          kartId: "cottonX",
          sampler: "waypoints_ego",
          envs: 8,
          steps: 8192,
        },
      },
      { configPath: localCfgFile }
    );
    const resCfg = resolveLocalEnvironment({ cli: {}, env: {}, cwd: cfgSandbox });
    assert.equal(resCfg.packDir, packFromConfig);
    assert.equal(resCfg.sources.packDir, "config");
    assert.equal(resCfg.artDir, artFromConfig);
    assert.equal(resCfg.sources.artDir, "config");
    assert.equal(resCfg.runsDir, path.join(cfgSandbox, "custom-runs"));
    assert.equal(resCfg.sources.runsDir, "config");
    assert.equal(resCfg.defaults.team, "cfg-team");
    assert.equal(resCfg.defaults.trackId, "village_R01");
    assert.equal(resCfg.defaults.kartId, "cottonX");
    assert.equal(resCfg.defaults.sampler, "waypoints_ego");
    assert.equal(resCfg.defaults.envs, 8);
    assert.equal(resCfg.defaults.steps, 8192);
    assert.ok(formatResolvedPathsLog(resCfg).includes("(config)"));

    // 10c. Env beats Config
    const resEnv = resolveLocalEnvironment({
      cli: {},
      env: { [ENV_PACK_DIR]: packFromEnv, [ENV_ART_DIR]: artFromEnv },
      cwd: cfgSandbox,
    });
    assert.equal(resEnv.packDir, packFromEnv);
    assert.equal(resEnv.sources.packDir, "env");
    assert.equal(resEnv.artDir, artFromEnv);
    assert.equal(resEnv.sources.artDir, "env");

    // 10d. CLI beats Env & Config
    const resCli = resolveLocalEnvironment({
      cli: { packDir: packFromCli, artDir: artFromCli },
      env: { [ENV_PACK_DIR]: packFromEnv, [ENV_ART_DIR]: artFromEnv },
      cwd: cfgSandbox,
    });
    assert.equal(resCli.packDir, packFromCli);
    assert.equal(resCli.sources.packDir, "cli");
    assert.equal(resCli.artDir, artFromCli);
    assert.equal(resCli.sources.artDir, "cli");

    // 10e. Missing path diagnostics emit explicit warnings
    const resMissing = resolveLocalEnvironment({
      cli: {
        packDir: path.join(cfgSandbox, "does-not-exist-pack"),
        artDir: path.join(cfgSandbox, "does-not-exist-art"),
      },
      env: {},
      cwd: cfgSandbox,
    });
    assert.ok(
      resMissing.warnings.some((w) => w.includes("packDir (cli) does not exist")),
      `Expected missing packDir warning, got: ${JSON.stringify(resMissing.warnings)}`
    );
    assert.ok(
      resMissing.warnings.some((w) => w.includes("artDir (cli) does not exist")),
      `Expected missing artDir warning, got: ${JSON.stringify(resMissing.warnings)}`
    );

    // 10f. POST /api/config { persist: true } persists & survives full server restart
    const persistCfgPath = path.join(cfgSandbox, "restart-local.json");
    const srv1 = createDashboardServer({
      runsDir: path.join(cfgSandbox, "r1"),
      replaysDir: path.join(cfgSandbox, "rep1"),
      configPath: persistCfgPath,
    });
    try {
      await new Promise((resolve, reject) => {
        srv1.server.once("error", reject);
        srv1.server.listen(0, "127.0.0.1", resolve);
      });
      const url1 = `http://127.0.0.1:${srv1.server.address().port}`;
      const pRes = await fetchJson(url1, "/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          packDir: packFromConfig,
          artDir: artFromConfig,
          persist: true,
        }),
      });
      assert.equal(pRes.status, 200, `Persist config failed: ${pRes.text}`);
      assert.equal(pRes.json.persisted, true);
      assert.ok(fs.existsSync(persistCfgPath), "Persisted .rekart-arena.local.json must exist on disk");
    } finally {
      await srv1.closeAll();
    }

    const reloaded = resolveLocalEnvironment({ cli: {}, env: {}, cwd: cfgSandbox, configPath: persistCfgPath });
    assert.equal(reloaded.packDir, packFromConfig);
    assert.equal(reloaded.artDir, artFromConfig);
    const srv2 = createDashboardServer({
      runsDir: reloaded.runsDir,
      replaysDir: reloaded.replaysDir,
      packDir: reloaded.packDir,
      configArtDir: reloaded.artDir,
      configPath: persistCfgPath,
      defaults: reloaded.defaults,
      sources: reloaded.sources,
    });
    try {
      await new Promise((resolve, reject) => {
        srv2.server.once("error", reject);
        srv2.server.listen(0, "127.0.0.1", resolve);
      });
      const url2 = `http://127.0.0.1:${srv2.server.address().port}`;
      const cfgAfterRestart = await fetchJson(url2, "/api/config");
      assert.equal(cfgAfterRestart.status, 200);
      assert.equal(cfgAfterRestart.json.packDir, packFromConfig);
      assert.equal(cfgAfterRestart.json.artDir, artFromConfig);
      assert.equal(cfgAfterRestart.json.sources.packDir, "config");
      assert.equal(cfgAfterRestart.json.sources.artDir, "config");
    } finally {
      await srv2.closeAll();
    }

    // 10g. CLI --help documents REKART_ARENA_PACK_DIR & REKART_ARENA_ART_DIR
    const dashHelp = execFileSync(process.execPath, [path.join(__dirname, "serve-dashboard.mjs"), "--help"], {
      encoding: "utf8",
    });
    assert.ok(dashHelp.includes("REKART_ARENA_PACK_DIR"), "dashboard --help must mention REKART_ARENA_PACK_DIR");
    assert.ok(dashHelp.includes("REKART_ARENA_ART_DIR"), "dashboard --help must mention REKART_ARENA_ART_DIR");
    assert.ok(dashHelp.includes(".rekart-arena.local.json"), "dashboard --help must mention .rekart-arena.local.json");

    // 10h. initFromExtractedPack writes <out>/.local-art-source.json & persists .rekart-arena.local.json with --save-config
    const initArtDir = path.join(cfgSandbox, "init-unpacked-art");
    const initPackSrc = path.join(cfgSandbox, "init-pack-src");
    const initOutDir = path.join(cfgSandbox, "init-pack-out");
    const initCfgPath = path.join(cfgSandbox, "init-local.json");
    fs.mkdirSync(path.join(initArtDir, "track"), { recursive: true });
    fs.mkdirSync(path.join(initPackSrc, "karts"), { recursive: true });
    fs.copyFileSync(
      path.resolve(__dirname, "..", "..", "WebClient", "public", "assets", "demo-pack", "karts", "demo_kart.json"),
      path.join(initPackSrc, "karts", "demo_kart.json")
    );
    fs.writeFileSync(
      path.join(initPackSrc, "tracks.json"),
      JSON.stringify({ default: "demo_R01", mirrorX: false, tracks: {} }, null, 2),
      "utf8"
    );
    const initRes = initFromExtractedPack({
      packDir: initPackSrc,
      outDir: initOutDir,
      artDir: initArtDir,
      saveConfig: true,
      configPath: initCfgPath,
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.artHintDir, initArtDir);
    assert.equal(initRes.localConfigPath, initCfgPath);
    const writtenHint = JSON.parse(fs.readFileSync(path.join(initOutDir, ".local-art-source.json"), "utf8"));
    assert.equal(writtenHint.unpackedDir, initArtDir);
    const writtenLocal = readLocalConfig({ configPath: initCfgPath });
    assert.equal(writtenLocal.exists, true);
    assert.equal(writtenLocal.config.packDir, initOutDir);
    assert.equal(writtenLocal.config.artDir, initArtDir);

    // 11. Task 3: Canonical CCW winding & Z-up normal unit tests (both mirrorX=false and mirrorX=true)
    // Known CW horizontal ground quad in Z-up: raw (v1-v0) x (v2-v0) points -Z!
    const cwQuadPositions = new Float32Array([
      0, 0, 0,
      0, 10, 0,
      10, 10, 0,
      10, 0, 0,
    ]);
    const cwQuadIndices = new Uint32Array([0, 1, 2, 0, 2, 3]);

    const normNoMirror = normalizeMeshGeometryCcw({
      positions: cwQuadPositions,
      indices: cwQuadIndices,
      mirrorX: false,
      ensureUpwardZ: true,
    });
    assert.equal(normNoMirror.flippedForCanonicalCcw, true, "CW quad must be flipped to CCW");
    for (let v = 0; v < 4; v += 1) {
      assert.ok(
        normNoMirror.normals[v * 3 + 2] > 0.99,
        `Unmirrored CW ground quad vertex ${v} normal Z must be > 0, got ${normNoMirror.normals[v * 3 + 2]}`
      );
    }

    const normMirrored = normalizeMeshGeometryCcw({
      positions: cwQuadPositions,
      indices: cwQuadIndices,
      mirrorX: true,
      centerX: 5,
      ensureUpwardZ: true,
    });
    assert.equal(normMirrored.flippedForMirror, true);
    for (let v = 0; v < 4; v += 1) {
      assert.ok(
        normMirrored.normals[v * 3 + 2] > 0.99,
        `Mirrored CW ground quad vertex ${v} normal Z must be > 0, got ${normMirrored.normals[v * 3 + 2]}`
      );
    }

    // Already-CCW horizontal ground quad must ALSO point +Z in both mirrorX=false and mirrorX=true
    const ccwQuadIndices = new Uint32Array([0, 3, 2, 0, 2, 1]);
    for (const mirrorFlag of [false, true]) {
      const resQuad = normalizeMeshGeometryCcw({
        positions: cwQuadPositions,
        indices: ccwQuadIndices,
        mirrorX: mirrorFlag,
        centerX: 5,
        ensureUpwardZ: false,
      });
      for (let v = 0; v < 4; v += 1) {
        assert.ok(
          resQuad.normals[v * 3 + 2] > 0.99,
          `CCW ground quad (mirrorX=${mirrorFlag}) vertex ${v} normal Z must stay > 0, got ${resQuad.normals[v * 3 + 2]}`
        );
      }
    }

    // Closed CW cube must normalize to positive signed volume (> 0) for both mirrorX=false and mirrorX=true
    const cubePos = new Float32Array([
      0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0,
      0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1,
    ]);
    // Intentionally inward (CW) cube indices
    const cwCubeIdx = new Uint32Array([
      4, 7, 6, 4, 6, 5, // top (CW)
      0, 1, 2, 0, 2, 3, // bottom (CW)
      0, 4, 5, 0, 5, 1, // -Y (CW)
      2, 6, 7, 2, 7, 3, // +Y (CW)
      1, 5, 6, 1, 6, 2, // +X (CW)
      3, 7, 4, 3, 4, 0, // -X (CW)
    ]);
    assert.ok(computeSignedVolume(cubePos, cwCubeIdx) < -0.99);
    for (const mirrorFlag of [false, true]) {
      const fixedCube = normalizeMeshGeometryCcw({
        positions: cubePos,
        indices: cwCubeIdx,
        mirrorX: mirrorFlag,
        ensureOutwardClosed: true,
      });
      assert.ok(fixedCube.signedVolume > 0.99, `Closed cube (mirrorX=${mirrorFlag}) must have positive outward volume`);
    }

    // Inverse-transpose normal transform orthogonality under non-uniform scale & reflection
    const nonUniformReflect = [
      -2, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 0.5, 0,
      0, 0, 0, 1,
    ];
    // Original tangent (1, 0, 1), original normal (1, 0, -1)/sqrt(2)
    const tTransformed = [-2 * 1, 0, 0.5 * 1];
    const nTransformed = transformNormalInverseTranspose(nonUniformReflect, Math.SQRT1_2, 0, -Math.SQRT1_2);
    const orthoDot = tTransformed[0] * nTransformed[0] + tTransformed[1] * nTransformed[1] + tTransformed[2] * nTransformed[2];
    assert.ok(Math.abs(orthoDot) < 1e-6, `Transformed normal must remain orthogonal to tangent, dot=${orthoDot}`);

    // Mirror-aligned lighting helper & debug URL query parser
    assert.deepEqual(alignLightPositionForMirrorX([300, -180, 500], false), [300, -180, 500]);
    assert.deepEqual(alignLightPositionForMirrorX([300, -180, 500], true), [-300, -180, 500]);
    assert.deepEqual(parseDebugQueryParams("?debug=normals"), {
      hasDebugParam: true,
      mode: "normals",
      forceFrontSide: false,
    });
    assert.deepEqual(parseDebugQueryParams("?debug=normals,frontside"), {
      hasDebugParam: true,
      mode: "normals",
      forceFrontSide: true,
    });
    assert.deepEqual(parseDebugQueryParams("?debug=litwhite"), {
      hasDebugParam: true,
      mode: "litwhite",
      forceFrontSide: false,
    });

    // Basic lighting & exposure parameter alignment invariants
    const viewerSrc = fs.readFileSync(path.join(__dirname, "replay-viewer.js"), "utf8");
    assert.equal(viewerSrc.includes("ACESFilmicToneMapping"), false, "Viewer must not use ACESFilmicToneMapping");
    assert.equal(viewerSrc.includes("buildProceduralEnvMap"), false, "Viewer must not bind a Y-up procedural envMap");
    assert.ok(viewerSrc.includes("THREE.NoToneMapping"), "Viewer must default to THREE.NoToneMapping");
    assert.ok(viewerSrc.includes("DEFAULT_EXPOSURE = 1.0"), "Viewer default exposure must be 1.0");
    assert.ok(viewerSrc.includes("DEFAULT_HEMI_INTENSITY = 1.6"), "Viewer default hemi intensity must be 1.6");
    assert.ok(viewerSrc.includes("DEFAULT_SUN_INTENSITY = 2.0"), "Viewer default sun intensity must be 2.0");
    assert.ok(viewerSrc.includes("DEFAULT_AMBIENT_INTENSITY = 0.35"), "Viewer default ambient intensity must be 0.35");

    // Rendering performance & quality invariants (batching, on-demand rAF, hardware GPU quality preserved)
    assert.ok(viewerSrc.includes("antialias: options.antialias !== undefined ? Boolean(options.antialias) : true"), "Hardware GPU viewer must preserve default antialias: true");
    assert.ok(viewerSrc.includes("new THREE.MeshLambertMaterial("), "Track meshes should use MeshLambertMaterial on hardware GPUs");
    assert.ok(viewerSrc.includes("track_batch_"), "Track KTRK submeshes must be batched per material");
    assert.ok(viewerSrc.includes("collision_wire_merged"), "Collidable wireframe meshes must be merged into a single batch");
    assert.ok(viewerSrc.includes("if (!this._isVisible) return true;"), "On-demand render loop must stay paused while viewport is scrolled out of view");
    assert.ok(viewerSrc.includes("this._softwareRenderer ? this._renderIntervalMs : 0"), "Hardware GPUs must not be artificially capped below native rAF cadence");
    const mergeIdxStart = viewerSrc.indexOf("const buildMergedGeometry");
    const mergeSnippet = viewerSrc.slice(mergeIdxStart, mergeIdxStart + 1200);
    assert.ok(
      mergeSnippet.indexOf("geo.setIndex(") !== -1 &&
        mergeSnippet.indexOf("geo.computeVertexNormals()") > mergeSnippet.indexOf("geo.setIndex("),
      "Merged BufferGeometry must call setIndex() before computeVertexNormals()"
    );

    // Optional real unpacked kart verification when caller supplies REKART_ARENA_TEST_ART_DIR
    const optTestArtDir = String(process.env.REKART_ARENA_TEST_ART_DIR || "").trim();
    if (optTestArtDir && fs.existsSync(path.join(optTestArtDir, "kart_", "cottonX", "model.1s"))) {
      for (const kid of ["cottonX", "brushX"]) {
        const km = readKartArtModel({ kartId: kid, artDir: optTestArtDir });
        assert.ok(km, `Expected kart model for ${kid}`);
        assert.equal(km.normalsFrame, KART_NORMALS_FRAME_ZUP_CCW);
        assert.equal(km.winding, "ccw");
        for (const m of km.meshes) {
          const vol = computeSignedVolume(m.positions, m.indices);
          assert.ok(vol >= -1e-5, `Kart ${kid}/${m.name} must not have inward negative volume (${vol})`);
        }
      }
    }

    console.log(
      `PASS arena/dashboard (monitor-only=OK, live progress=${sawIntermediate ? "mid-run+100%" : "100%"}, sampler=lidar_1d, verify=OK [688 MACs], replays=tt+battle+ghost+ksv-import, art-bridge=OK, local-config=OK, layout-css=OK, normals-ccw=OK, viewer-perf=OK, external_jsonl=OK)`
    );
  } finally {
    await handle.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error("FAIL arena/dashboard:", err);
  process.exit(1);
});
