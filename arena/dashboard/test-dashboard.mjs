#!/usr/bin/env node
/*
 * ReKart Arena — Local Training Control Panel End-to-End Test Suite
 *
 * Verifies:
 *   1. Dashboard HTTP server & self-explanatory HTML control panel UI
 *   2. Real starter training launched via POST /api/runs/start against live rekart_phys.wasm
 *   3. Accurate real-time progress reporting (intermediate progressPct > 0 & < 100 -> 100%)
 *   4. Exported ONNX model + sampler passes real POST /api/runs/:id/verify (determinism + MACs)
 *   5. External Python/PyTorch metrics.jsonl auto-discovery & progress computation
 *   6. Path-traversal rejection & clean stop control via POST /api/runs/:id/stop
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createDashboardServer } from "./serve-dashboard.mjs";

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
  return { status: res.status, text, json };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-dashboard-"));
  const runsDir = path.join(tmpDir, "runs");
  const handle = createDashboardServer({ runsDir });

  try {
    await new Promise((resolve, reject) => {
      handle.server.once("error", reject);
      handle.server.listen(0, "127.0.0.1", resolve);
    });
    const addr = handle.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Health + HTML Control Panel UI
    const health = await fetchJson(baseUrl, "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const htmlRes = await fetchJson(baseUrl, "/");
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes("progress-bar"), "HTML must contain progress-bar");
    assert.ok(htmlRes.text.includes("runErrorBox"), "HTML must contain runErrorBox");
    assert.ok(htmlRes.text.includes("reward-chart"), "HTML must contain reward-chart");
    assert.ok(htmlRes.text.includes("speed-chart"), "HTML must contain speed-chart");
    assert.ok(htmlRes.text.includes("/api/runs/start"), "HTML must wire /api/runs/start");
    assert.ok(htmlRes.text.includes("metrics.jsonl"), "HTML must document external metrics.jsonl");
    assert.ok(htmlRes.text.includes("dashboardLangSwitch"), "HTML must include trilingual locale switcher");
    assert.ok(
      htmlRes.text.includes("로컬 학습 제어판") && htmlRes.text.includes("本地训练控制面板") && htmlRes.text.includes("Local Training Control Panel"),
      "HTML must include zh/en/ko dashboard translations"
    );
    assert.equal(htmlRes.text.includes("Malgun Gothic"), false, "Dashboard CSS must not include Malgun Gothic");

    // 2. Path traversal guard
    const badPath = await fetchJson(baseUrl, "/api/runs/..%2Fetc");
    assert.equal(badPath.status, 400);

    // 3. Start real training run with 5 iterations & live progress polling
    const startRes = await fetchJson(baseUrl, "/api/runs/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        team: "dash-sim-bot",
        steps: 640, // 4 envs * 32 evalSteps * 5 iters = 640 steps
        envs: 4,
        evalSteps: 32,
        stepDelayMs: 90,
        seed: 7,
      }),
    });
    assert.equal(startRes.status, 201, `Unexpected start response: ${startRes.text}`);
    const runId = startRes.json.runId;
    assert.ok(runId && typeof runId === "string");

    let sawIntermediate = false;
    let finalDetail = null;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const detailRes = await fetchJson(baseUrl, `/api/runs/${encodeURIComponent(runId)}`);
      assert.equal(detailRes.status, 200);
      const r = detailRes.json.run;
      if (r.progressPct > 0 && r.progressPct < 100) {
        sawIntermediate = true;
      }
      if (r.status === "completed" || r.status === "failed") {
        finalDetail = detailRes.json;
        break;
      }
      await sleep(45);
    }

    assert.ok(finalDetail, "Training run did not finish within timeout");
    assert.equal(finalDetail.run.status, "completed", `Run failed: ${finalDetail.run.error}`);
    assert.equal(finalDetail.run.progressPct, 100);
    assert.equal(finalDetail.run.currentStep, 640);
    assert.equal(finalDetail.run.targetSteps, 640);
    assert.ok(finalDetail.metrics.length === 5, `Expected 5 metric rows, got ${finalDetail.metrics.length}`);
    assert.ok(
      sawIntermediate || finalDetail.metrics.some((m) => m.progressPct > 0 && m.progressPct < 100),
      "Control panel must observe strictly intermediate progress (0 < pct < 100) before completion"
    );
    // Verify monotonic step & progressPct across recorded telemetry
    for (let i = 1; i < finalDetail.metrics.length; i += 1) {
      assert.ok(finalDetail.metrics[i].step > finalDetail.metrics[i - 1].step);
      assert.ok(finalDetail.metrics[i].progressPct > finalDetail.metrics[i - 1].progressPct);
    }
    assert.ok(finalDetail.run.stepsPerSec > 0, "Expected positive steps/s throughput");
    assert.ok(finalDetail.run.maxSpeedKmh > 25, `Expected kart acceleration >25 km/h, got ${finalDetail.run.maxSpeedKmh}`);
    assert.equal(finalDetail.run.submissionReady, true);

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
    assert.equal(verifyRes.json.verifyResult.ok, true, `Submission failed verify: ${JSON.stringify(verifyRes.json.verifyResult.errors)}`);
    assert.equal(verifyRes.json.verifyResult.determinism.ok, true);
    assert.ok(verifyRes.json.verifyResult.onnx.macs > 0 && verifyRes.json.verifyResult.onnx.macs <= 36_000_000);

    // 5. External Python/PyTorch metrics.jsonl auto-discovery
    const extDir = path.join(runsDir, "external-py-ppo-demo");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "metrics.jsonl"),
      [
        JSON.stringify({ ts: "2026-12-09T08:00:00Z", iteration: 1, step: 250, targetSteps: 1000, reward: 3.5, bestReward: 3.5, avgSpeedKmh: 92.1, maxSpeedKmh: 120.4, stepsPerSec: 1800 }),
        JSON.stringify({ ts: "2026-12-09T08:00:02Z", iteration: 2, step: 500, targetSteps: 1000, reward: 7.2, bestReward: 7.2, avgSpeedKmh: 118.6, maxSpeedKmh: 155.0, stepsPerSec: 2100 }),
      ].join("\n") + "\n",
      "utf8"
    );
    const extDetail = await fetchJson(baseUrl, "/api/runs/external-py-ppo-demo");
    assert.equal(extDetail.status, 200);
    assert.equal(extDetail.json.run.progressPct, 50);
    assert.equal(extDetail.json.run.status, "running");
    assert.equal(extDetail.json.run.bestReward, 7.2);
    assert.equal(extDetail.json.run.maxSpeedKmh, 155);

    // 6. Stop running job cleanly
    const longStart = await fetchJson(baseUrl, "/api/runs/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        team: "stop-test",
        steps: 100000,
        envs: 2,
        evalSteps: 32,
        stepDelayMs: 120,
      }),
    });
    assert.equal(longStart.status, 201);
    const stopId = longStart.json.runId;
    await sleep(150);
    const stopRes = await fetchJson(baseUrl, `/api/runs/${encodeURIComponent(stopId)}/stop`, {
      method: "POST",
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.stopping, true);

    let stoppedStatus = null;
    const stopDeadline = Date.now() + 8000;
    while (Date.now() < stopDeadline) {
      const d = await fetchJson(baseUrl, `/api/runs/${encodeURIComponent(stopId)}`);
      if (d.json && d.json.run && d.json.run.status === "stopped") {
        stoppedStatus = d.json.run.status;
        break;
      }
      await sleep(50);
    }
    assert.equal(stoppedStatus, "stopped", "Stopped training run did not transition to status=stopped");

    console.log(
      `PASS arena/dashboard (live progress=${sawIntermediate ? "mid-run+100%" : "100%"}, verify=OK, macs=${verifyRes.json.verifyResult.onnx.macs}, external_jsonl=OK, stop=OK)`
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
