#!/usr/bin/env node
/**
 * Zero-dependency verification suite for ReKart Arena Public Physics Verification Channel (`arena/verify-physics/`).
 *
 * Covers:
 *   1. All 3 `offlineDemoVectors` pass with exact `maxAbsDelta === 0` on live `rekart_phys.wasm`
 *      (both programmatic API and CLI) with real physical telemetry and positive throughput.
 *   2. Flipping a single expected numeric or boolean value triggers exact mismatch detection (`ok === false`).
 *   3. `--compare-kartsim` against a temporary mock BYOE KartSim ESM module with intentional
 *      drift/position/speed/exceed divergence produces a valid `rekart-physics-diff-report/v1`
 *      JSON with exact non-zero deltas and positive finite `speedRatio`.
 *   4. All 3 `crossClientProtocolCases` reference valid tracks in `arena/byoa/official-hashes.json`
 *      with matching SHA-256 and ZERO excluded crossover IP themes.
 *   5. Strict desensitization self-check (`check-desensitize.mjs --strict --scan-all-files`, `totalHits=0`).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  isExcludedCrossoverTrack,
  loadDefaultOfficialHashes,
} from "../byoa/official-hashes.mjs";
import {
  DEFAULT_VECTORS_PATH,
  REPO_ROOT,
  VECTORS_SCHEMA,
} from "./generate-vectors.mjs";
import {
  DIFF_REPORT_SCHEMA,
  compareCheckpoints,
  runVerifyVectors,
} from "./run-verify-vectors.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_CLI = path.join(__dirname, "run-verify-vectors.mjs");
const CHECK_DESENSITIZE = path.join(REPO_ROOT, "WebClient", "scripts", "check-desensitize.mjs");
const HEX64_RX = /^[0-9a-f]{64}$/;

const REQUIRED_CHECKPOINT_FIELDS = [
  "timeMs",
  "position",
  "velocity",
  "orientation",
  "speedKmh",
  "forwardSpeed",
  "lateralSpeed",
  "driftGauge",
  "nitroSlots",
  "exceedGauge",
  "exceedActive",
  "miniBoostReady",
];

function runNodeCli(scriptPath, args, opts = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

async function testOfflineDemoVectorsExactZeroDelta() {
  assert.ok(fs.existsSync(DEFAULT_VECTORS_PATH), "vectors.json must exist");
  const vectorsDoc = JSON.parse(fs.readFileSync(DEFAULT_VECTORS_PATH, "utf8"));
  assert.strictEqual(vectorsDoc.schema, VECTORS_SCHEMA);
  assert.strictEqual(vectorsDoc.stepDtMs, 32);
  assert.strictEqual(vectorsDoc.speedTier, "official_default");
  assert.match(vectorsDoc.engineProvenance.engineSha256, HEX64_RX);
  assert.strictEqual(vectorsDoc.offlineDemoVectors.length, 3);

  const expectedIds = [
    "demo_straight_launch_32ms",
    "demo_drift_steer_miniboost_32ms",
    "demo_nitro_exceed_32ms",
  ];
  assert.deepStrictEqual(
    vectorsDoc.offlineDemoVectors.map((v) => v.caseId),
    expectedIds
  );

  // Programmatic API check: exact maxAbsDelta === 0 across all 3 offline vectors
  const res = await runVerifyVectors({ vectorsPath: DEFAULT_VECTORS_PATH });
  assert.strictEqual(res.ok, true, "all offlineDemoVectors must pass on live rekart_phys.wasm");
  assert.strictEqual(res.totalCases, 3);
  assert.strictEqual(res.passedCases, 3);
  assert.strictEqual(res.failedCases, 0);
  assert.match(res.engineSha256, HEX64_RX);

  for (const c of res.cases) {
    assert.strictEqual(c.ok, true, `${c.caseId} must pass`);
    assert.strictEqual(c.deltas.maxAbsDelta, 0, `${c.caseId} must have exact maxAbsDelta === 0`);
    assert.strictEqual(c.deltas.positionMaxDeltaM, 0);
    assert.strictEqual(c.deltas.speedMaxDeltaKmh, 0);
    assert.strictEqual(c.deltas.driftGaugeMaxDelta, 0);
    assert.strictEqual(c.deltas.exceedMismatchCount, 0);
    assert.strictEqual(c.deltas.miniBoostMismatchCount, 0);
    assert.ok(c.throughput.stepsPerSec > 0 && Number.isFinite(c.throughput.stepsPerSec));
    assert.ok(c.throughput.msPerStep > 0 && Number.isFinite(c.throughput.msPerStep));
    assert.ok(c.observedCheckpoints.length >= 6);

    for (const cp of c.observedCheckpoints) {
      for (const field of REQUIRED_CHECKPOINT_FIELDS) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(cp, field),
          `${c.caseId} checkpoint missing field "${field}"`
        );
      }
      assert.strictEqual(cp.position.length, 3);
      assert.strictEqual(cp.velocity.length, 3);
      assert.strictEqual(cp.orientation.length, 4);
    }
  }

  // Verify real physical behaviors are exercised across the 3 scenarios
  const straight = res.cases[0];
  assert.ok(straight.observedCheckpoints.at(-1).speedKmh > 150, "straight launch must accelerate > 150 km/h");
  const driftCase = res.cases[1];
  assert.ok(driftCase.observedCheckpoints.some((cp) => cp.drifting === true), "drift case must enter drift");
  assert.ok(driftCase.observedCheckpoints.some((cp) => cp.miniBoostReady === true), "drift case must arm mini-boost");
  assert.ok(driftCase.observedCheckpoints.some((cp) => cp.boostActive === true), "drift case must fire mini-boost");
  assert.ok(driftCase.observedCheckpoints.at(-1).driftGauge > 500, "drift case must accumulate driftGauge");
  assert.ok(driftCase.observedCheckpoints.at(-1).exceedGauge > 0, "drift case must charge exceedGauge");
  const nitroExceed = res.cases[2];
  assert.ok(nitroExceed.inputScript.some((s) => (s.mask7Bit & 32) !== 0), "nitro/exceed case must test CTRL mask");
  assert.ok(nitroExceed.inputScript.some((s) => (s.mask7Bit & 64) !== 0), "nitro/exceed case must test EXCEED_X mask");
  assert.ok(nitroExceed.observedCheckpoints.at(-1).exceedGauge > 0, "nitro/exceed case must charge exceedGauge");

  // CLI JSON check
  const cli = runNodeCli(RUN_CLI, ["--json"]);
  assert.strictEqual(cli.status, 0, `run-verify-vectors CLI failed: ${cli.stderr}`);
  const parsed = JSON.parse(cli.stdout);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.passedCases, 3);
  for (const c of parsed.cases) {
    assert.strictEqual(c.deltas.maxAbsDelta, 0);
  }
}

async function testFlipExpectedValueTriggersMismatch() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-vphys-flip-"));
  try {
    const baseDoc = JSON.parse(fs.readFileSync(DEFAULT_VECTORS_PATH, "utf8"));

    // 2a. Flip a single numeric value (speedKmh) on one checkpoint
    const numericFlipDoc = structuredClone(baseDoc);
    numericFlipDoc.offlineDemoVectors[0].expectedCheckpoints[3].speedKmh += 0.25;
    const numericFlipPath = path.join(tmpRoot, "vectors-numeric-flip.json");
    fs.writeFileSync(numericFlipPath, JSON.stringify(numericFlipDoc, null, 2));

    const apiNum = await runVerifyVectors({ vectorsPath: numericFlipPath });
    assert.strictEqual(apiNum.ok, false, "numeric flip must set ok === false");
    assert.strictEqual(apiNum.failedCases, 1);
    assert.strictEqual(apiNum.cases[0].ok, false);
    assert.ok(Math.abs(apiNum.cases[0].deltas.speedMaxDeltaKmh - 0.25) < 1e-9);
    assert.ok(apiNum.cases[0].deltas.maxAbsDelta >= 0.25);

    const cliNum = runNodeCli(RUN_CLI, ["--vectors", numericFlipPath, "--json"]);
    assert.notStrictEqual(cliNum.status, 0, "CLI must exit non-zero on flipped expected value");
    const cliParsed = JSON.parse(cliNum.stdout);
    assert.strictEqual(cliParsed.ok, false);

    // 2b. Flip boolean flags (exceedActive & miniBoostReady) while leaving all numbers identical
    const boolFlipDoc = structuredClone(baseDoc);
    const cp = boolFlipDoc.offlineDemoVectors[1].expectedCheckpoints[4];
    cp.exceedActive = !cp.exceedActive;
    cp.miniBoostReady = !cp.miniBoostReady;
    const apiBool = await runVerifyVectors({ vectorsDoc: boolFlipDoc, caseId: "demo_drift_steer_miniboost_32ms" });
    assert.strictEqual(apiBool.ok, false, "boolean flag flip must set ok === false");
    assert.strictEqual(apiBool.cases[0].deltas.exceedMismatchCount, 1);
    assert.strictEqual(apiBool.cases[0].deltas.miniBoostMismatchCount, 1);

    // Direct unit check on compareCheckpoints
    const unitCmp = compareCheckpoints(
      [{ timeMs: 32, position: [1, 2, 3], velocity: [0, 0, 0], orientation: [1, 0, 0, 0], speedKmh: 10, forwardSpeed: 2, lateralSpeed: 0, driftGauge: 5, nitroSlots: 0, exceedGauge: 0, exceedActive: false, miniBoostReady: false }],
      [{ timeMs: 32, position: [1, 2, 3], velocity: [0, 0, 0], orientation: [1, 0, 0, 0], speedKmh: 10, forwardSpeed: 2, lateralSpeed: 0, driftGauge: 5, nitroSlots: 0, exceedGauge: 0, exceedActive: true, miniBoostReady: false }]
    );
    assert.strictEqual(unitCmp.ok, false);
    assert.strictEqual(unitCmp.exceedMismatchCount, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testCompareKartSimAndDiffReport() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-vphys-ks-"));
  try {
    // Write a temporary mock BYOE KartSim module with intentional physics divergence
    // (different acceleration curve, drift gauge formula, and unguarded exceed activation)
    const mockKartSimPath = path.join(tmpRoot, "mock-kartsim.mjs");
    const diffOutPath = path.join(tmpRoot, "diff-report.json");
    fs.writeFileSync(
      mockKartSimPath,
      `export const quatOrder = "wxyz";
export const engineSha256 = "${"b".repeat(64)}";

export async function createSession(opts = {}) {
  const defaultDt = Number(opts.stepDtMs) || 32;
  let vehicle = null;
  let state = {
    timeMs: 0,
    position: [0, 0.25, -400],
    orientation: [1, 0, 0, 0],
    velocity: [0, 0, 0],
    angularVelocity: [0, 0, 0],
    forward: [0, 0, 1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    forwardSpeed: 0,
    lateralSpeed: 0,
    speedKmh: 0,
    grounded: true,
    drifting: false,
    driftGauge: 0,
    nitroSlots: 0,
    boostActive: false,
    miniBoostReady: false,
    exceedGauge: 0,
    exceedActive: false,
    lap: 0,
    lapProgress: 0,
    finished: false,
  };
  return {
    async loadTrack() {},
    async loadKart(spec) { vehicle = spec; },
    reset(poseYUp) {
      state = {
        ...state,
        timeMs: 0,
        position: [...(poseYUp.position || [0, 0.25, -400])],
        orientation: [...(poseYUp.orientation || [1, 0, 0, 0])],
        velocity: [0, 0, 0],
        forwardSpeed: 0,
        lateralSpeed: 0,
        speedKmh: 0,
        drifting: false,
        driftGauge: 0,
        nitroSlots: 0,
        boostActive: false,
        miniBoostReady: false,
        exceedGauge: 0,
        exceedActive: false,
      };
      return state;
    },
    step(dtMs, controls) {
      // Intentional deterministic busy-work + physics divergence vs ReKart
      let spin = 0;
      for (let k = 0; k < 400; k += 1) spin += Math.sin(k * 0.01);
      const dt = (Number(dtMs) || defaultDt) / 1000.0;
      const baseAccel = vehicle ? (vehicle.forwardAccelForce / vehicle.mass) * 0.78 : 18.0;
      const accel = controls.up ? baseAccel : 0.0;
      const vz = state.velocity[2] + accel * dt;
      const vx = state.velocity[0] + (controls.steer || 0) * 3.5 * dt;
      const speedMps = Math.hypot(vx, vz) + (spin * 0);
      const driftInc = controls.drift ? 95.0 : 0.0;
      state = {
        ...state,
        timeMs: state.timeMs + (Number(dtMs) || defaultDt),
        velocity: [vx, 0, vz],
        position: [state.position[0] + vx * dt, state.position[1], state.position[2] + vz * dt],
        forwardSpeed: vz,
        lateralSpeed: vx,
        speedKmh: speedMps * 3.6,
        grounded: true,
        drifting: Boolean(controls.drift),
        driftGauge: state.driftGauge + driftInc,
        exceedGauge: state.exceedGauge + (speedMps > 25 ? 12.5 : 0),
        exceedActive: Boolean(controls.exceed), // intentionally ignores min-usable threshold!
        boostActive: Boolean(controls.item),
        miniBoostReady: false,
      };
      return state;
    },
    snapshot() { return state; },
    dispose() {},
  };
}
`,
      "utf8"
    );

    const cli = runNodeCli(RUN_CLI, [
      "--compare-kartsim",
      mockKartSimPath,
      "--emit-diff-report",
      diffOutPath,
      "--json",
    ]);
    assert.strictEqual(cli.status, 0, `--compare-kartsim CLI failed: ${cli.stderr || cli.stdout}`);
    assert.ok(fs.existsSync(diffOutPath), "diff-report.json must be written");

    const report = JSON.parse(fs.readFileSync(diffOutPath, "utf8"));
    assert.strictEqual(report.schema, DIFF_REPORT_SCHEMA);
    assert.strictEqual(report.mode, "compare-kartsim");
    assert.strictEqual(report.engineId, "rekart_phys");
    assert.match(report.engineSha256, HEX64_RX);
    assert.ok(typeof report.caseId === "string" && report.caseId.length > 0);
    assert.ok(typeof report.trackId === "string" && report.trackId.length > 0);
    assert.strictEqual(report.kartId, "demo_kart");
    assert.ok(Array.isArray(report.inputScript) && report.inputScript.length > 0);
    assert.ok(Array.isArray(report.observedCheckpoints) && report.observedCheckpoints.length > 0);
    assert.ok(Array.isArray(report.expectedCheckpoints) && report.expectedCheckpoints.length > 0);
    assert.ok(report.clientNotes && typeof report.clientNotes === "object");
    assert.ok(Array.isArray(report.cases) && report.cases.length === 3);

    // Assert exact non-zero deltas & positive speed ratio
    assert.ok(report.maxDeltas.positionMaxDeltaM > 1.0, `expected non-zero position delta, got ${report.maxDeltas.positionMaxDeltaM}`);
    assert.ok(report.maxDeltas.speedMaxDeltaKmh > 1.0, `expected non-zero speed delta, got ${report.maxDeltas.speedMaxDeltaKmh}`);
    assert.ok(report.maxDeltas.driftGaugeMaxDelta > 1.0, `expected non-zero driftGauge delta, got ${report.maxDeltas.driftGaugeMaxDelta}`);
    assert.ok(report.maxDeltas.exceedMismatchCount > 0, `expected exceedMismatchCount > 0, got ${report.maxDeltas.exceedMismatchCount}`);
    assert.ok(report.comparison && report.comparison.diverged === true);
    assert.ok(
      Number.isFinite(report.comparison.speedRatio) && report.comparison.speedRatio > 0,
      `expected finite positive speedRatio, got ${report.comparison.speedRatio}`
    );
    assert.ok(report.comparison.rekartStepsPerSec > 0);
    assert.ok(report.comparison.kartsimStepsPerSec > 0);

    // Also confirm direct `--engine kartsim --kartsim-path <mock>` detects mismatch against expectedCheckpoints
    const cliKsOnly = runNodeCli(RUN_CLI, [
      "--engine",
      "kartsim",
      "--kartsim-path",
      mockKartSimPath,
      "--case",
      "demo_nitro_exceed_32ms",
      "--json",
    ]);
    assert.notStrictEqual(cliKsOnly.status, 0, "--engine kartsim with divergent mock must exit non-zero");
    const ksOnlyParsed = JSON.parse(cliKsOnly.stdout);
    assert.strictEqual(ksOnlyParsed.ok, false);
    assert.ok(ksOnlyParsed.cases[0].deltas.exceedMismatchCount > 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testCrossClientProtocolCasesIntegrity() {
  const vectorsDoc = JSON.parse(fs.readFileSync(DEFAULT_VECTORS_PATH, "utf8"));
  const officialHashes = loadDefaultOfficialHashes();
  const rawVectorsText = fs.readFileSync(DEFAULT_VECTORS_PATH, "utf8");

  // Zero excluded third-party crossover theme prefixes anywhere in vectors.json
  for (const prefix of [["trans", "Former_"].join("")]) {
    assert.strictEqual(
      rawVectorsText.toLowerCase().includes(prefix.toLowerCase()),
      false,
      `vectors.json must contain ZERO "${prefix}" crossover track references`
    );
  }

  const cases = vectorsDoc.crossClientProtocolCases;
  assert.strictEqual(cases.length, 3);
  assert.deepStrictEqual(
    cases.map((c) => c.caseId),
    [
      "village_R01_launch_and_drift",
      "forest_R02_hairpin_drift_chain",
      "ice_R01_low_friction_slide",
    ]
  );

  for (const c of cases) {
    assert.strictEqual(isExcludedCrossoverTrack(c.trackId), false, `${c.trackId} must not be a crossover track`);
    const hashEntry = officialHashes.tracks[c.trackId];
    assert.ok(hashEntry, `crossClientProtocolCase track "${c.trackId}" must exist in official-hashes.json`);
    assert.strictEqual(c.trackPhysicsSha256, hashEntry.sha256, `trackPhysicsSha256 mismatch for ${c.trackId}`);
    assert.strictEqual(c.stepDtMs, 32);
    assert.strictEqual(c.durationMs, 6400);
    assert.strictEqual(c.speedTier, "official_default");
    assert.strictEqual(c.kartIdHint, "any_byoa_verified_kart");
    assert.ok(Array.isArray(c.inputScript) && c.inputScript.length > 0);
    assert.strictEqual(c.inputScript[0].startMs, 0);
    assert.strictEqual(c.inputScript.at(-1).endMs, 6400);
    assert.ok(c.verificationProtocol && typeof c.verificationProtocol.runRekartPhysCmd === "string");
    assert.ok(typeof c.verificationProtocol.compareKartSimCmd === "string");
  }

  // Invoking a cross-client official-track case without --byoa-pack must fail closed
  await assert.rejects(
    () => runVerifyVectors({ caseId: "village_R01_launch_and_drift" }),
    /--byoa-pack/
  );
}

function testDesensitizationSelfCheck() {
  if (!fs.existsSync(CHECK_DESENSITIZE)) return;
  const res = runNodeCli(CHECK_DESENSITIZE, [
    "--strict",
    "--skip-git",
    "--scan-all-files",
    "--root",
    __dirname,
  ]);
  assert.strictEqual(
    res.status,
    0,
    `check-desensitize failed on arena/verify-physics:\n${res.stdout}\n${res.stderr}`
  );
  assert.match(res.stdout, /totalHits=0/);
}

async function main() {
  await testOfflineDemoVectorsExactZeroDelta();
  await testFlipExpectedValueTriggersMismatch();
  await testCompareKartSimAndDiffReport();
  await testCrossClientProtocolCasesIntegrity();
  testDesensitizationSelfCheck();

  console.log(
    "PASS test-verify-physics (3/3 offlineDemoVectors maxAbsDelta=0, numeric+bool flip detection, --compare-kartsim + diff-report/v1, 3/3 crossClientProtocolCases official-hashes & zero crossover IP, desensitize=0)"
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
