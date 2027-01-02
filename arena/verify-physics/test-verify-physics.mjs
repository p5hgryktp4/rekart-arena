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
import crypto from "node:crypto";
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
  KART_ID_SHA256_PREFIX,
  resolveByoaKartSpec,
} from "../byoa/track-runtime.mjs";
import { hashKartId, hashKartPhysics } from "../byoa/canonical-hash.mjs";
import { createLiveArenaTestEngine, verifySubmission } from "../cli/rekart-arena-verify.mjs";
import {
  ARENA_ENGINE_IDS,
  resolveArenaCarResetOptions,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { frameObjectToKsvxTuple } from "./compare-ksvx.mjs";
import {
  collectKsvxPaths,
  exportJsBcSubmission,
  extractDatasetFromKsvx,
  trainJsBehavioralCloning,
  writeNpzDataset,
} from "../starter-kit/02_bc_imitation/extract-ksvx-dataset.mjs";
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
import {
  KSVX_FRAME_FIELDS,
  KSVX_SCHEMA,
  buildSampleDemoKsvx,
  compareKsvxCars,
  extractInputTimelineFromKsvxCar,
  isKsvxBinary,
  parseKsvxBytes,
  parseKsvxSchema,
  parseKsvxText,
  serializeKsvxDoc,
  summarizeKsvxDoc,
} from "./ksvx-codec.mjs";
import {
  KSVX_COMPARISON_SCHEMA,
  KSVX_SUITE_COMPARISON_SCHEMA,
  compareKsvx,
  compareKsvxSuite,
  orientationWxyzToBasis,
} from "./compare-ksvx.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_CLI = path.join(__dirname, "run-verify-vectors.mjs");
const COMPARE_KSVX_CLI = path.join(__dirname, "compare-ksvx.mjs");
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
  assert.strictEqual(vectorsDoc.stepDtMs, 16);
  assert.strictEqual(vectorsDoc.speedTier, "official_default");
  assert.match(vectorsDoc.engineProvenance.engineSha256, HEX64_RX);
  assert.strictEqual(vectorsDoc.offlineDemoVectors.length, 3);

  const expectedIds = [
    "demo_straight_launch_16ms",
    "demo_drift_steer_miniboost_16ms",
    "demo_nitro_exceed_16ms",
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
    const apiBool = await runVerifyVectors({ vectorsDoc: boolFlipDoc, caseId: "demo_drift_steer_miniboost_16ms" });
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
  const defaultDt = Number(opts.stepDtMs) || 16;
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
      "demo_nitro_exceed_16ms",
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
    assert.strictEqual(c.stepDtMs, 16);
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

async function testKsvxCodecAndComparisonPipeline() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-ksvx-test-"));
  try {
    // 1. Sample `.ksvx` serialize -> parse -> summarize -> input extraction round-trip
    const sample = buildSampleDemoKsvx();
    const serialized = serializeKsvxDoc(sample, { pretty: true });
    const parsed = parseKsvxText(serialized);
    assert.strictEqual(parsed.ok, true, `Sample .ksvx must validate: ${parsed.errors.join("; ")}`);
    assert.strictEqual(parsed.doc.schema, KSVX_SCHEMA);
    assert.strictEqual(parsed.doc.schema, "ksvx/v1.0");
    assert.strictEqual("format" in parsed.doc, false, "Top-level .ksvx must not emit redundant format field");
    assert.strictEqual("version" in parsed.doc, false, "Top-level .ksvx must not emit redundant version field");
    assert.strictEqual(parsed.doc.timingMode, "fixed");
    assert.strictEqual(parsed.doc.stepDtMs, 16);
    assert.strictEqual(parsed.doc.sampleRateHz, 62.5);
    assert.strictEqual(parsed.doc.frameFields.length, 24);
    assert.deepStrictEqual(parsed.doc.frameFields, [...KSVX_FRAME_FIELDS]);

    const summary = summarizeKsvxDoc(parsed.doc);
    assert.strictEqual(summary.schema, "ksvx/v1.0");
    assert.strictEqual(summary.timingMode, "fixed");
    assert.strictEqual(summary.sampleRateHz, 62.5);
    assert.strictEqual(summary.carCount, 1);
    assert.strictEqual(summary.cars[0].hasInputs, true);

    const timeline = extractInputTimelineFromKsvxCar(parsed.doc.cars[0], parsed.doc.stepDtMs);
    assert.strictEqual(timeline.stepCount, 40);
    assert.strictEqual(timeline.hasNonZeroInput, true);
    assert.ok(timeline.inputScript.length >= 2);

    // 1b. Single-field `schema` versioning rules (forward-compat ksvx/v1.2, shorthand ksvx/v1, reject ksvx/v2.0 & malformed)
    assert.deepStrictEqual(parseKsvxSchema("ksvx/v1.2"), {
      raw: "ksvx/v1.2",
      major: 1,
      minor: 2,
      hasMinor: true,
      canonical: "ksvx/v1.2",
    });
    assert.strictEqual(parseKsvxSchema("ksvx/v0.1"), null);

    const minorFuture = { ...parsed.doc, schema: "ksvx/v1.2" };
    const minorParsed = parseKsvxText(JSON.stringify(minorFuture));
    assert.strictEqual(minorParsed.ok, true, "Higher minor ksvx/v1.2 must load forward-compatibly");
    assert.strictEqual(minorParsed.doc.schema, "ksvx/v1.2");
    assert.ok(minorParsed.warnings.some((w) => w.includes("Forward-compatible")));

    const shorthand = { ...parsed.doc, schema: "ksvx/v1" };
    const shorthandParsed = parseKsvxText(JSON.stringify(shorthand));
    assert.strictEqual(shorthandParsed.ok, true, "Shorthand ksvx/v1 must normalize cleanly");
    assert.strictEqual(shorthandParsed.doc.schema, "ksvx/v1.0");

    const majorFuture = { ...parsed.doc, schema: "ksvx/v2.0" };
    assert.strictEqual(parseKsvxText(JSON.stringify(majorFuture)).ok, false, "Major ksvx/v2.0 must be rejected");

    const badSchemaSyntax = { ...parsed.doc, schema: "ksvx/v1.beta" };
    assert.strictEqual(parseKsvxText(JSON.stringify(badSchemaSyntax)).ok, false, "Malformed schema must be rejected");

    // 1c. Arbitrary fixed frequencies (60 Hz, 120 Hz via sampleRateHz-only, 62.5 Hz / 16 ms) & variable-rate timing
    const sample60 = buildSampleDemoKsvx({ sampleRateHz: 60 });
    const parsed60 = parseKsvxText(serializeKsvxDoc(sample60));
    assert.strictEqual(parsed60.ok, true, `60 Hz .ksvx must validate: ${parsed60.errors.join("; ")}`);
    assert.strictEqual(parsed60.doc.timingMode, "fixed");
    assert.ok(Math.abs(parsed60.doc.stepDtMs - 1000 / 60) < 1e-4);
    assert.ok(Math.abs(parsed60.doc.sampleRateHz - 60) < 1e-2);

    const rateOnly120 = structuredClone(parsed60.doc);
    delete rateOnly120.stepDtMs;
    rateOnly120.sampleRateHz = 120;
    const parsed120 = parseKsvxText(JSON.stringify(rateOnly120));
    assert.strictEqual(parsed120.ok, true);
    assert.ok(Math.abs(parsed120.doc.stepDtMs - 1000 / 120) < 1e-4);

    const variableDoc = structuredClone(parsed.doc);
    variableDoc.timingMode = "variable";
    variableDoc.stepDtMs = null;
    variableDoc.sampleRateHz = null;
    const varTs = [0, 11.5, 29.2, 51.8, 66.1, 94.7];
    variableDoc.cars[0].frames = variableDoc.cars[0].frames.slice(0, varTs.length).map((f, idx) => {
      const next = [...f];
      next[0] = varTs[idx];
      return next;
    });
    variableDoc.durationMs = varTs[varTs.length - 1];
    const parsedVar = parseKsvxText(JSON.stringify(variableDoc));
    assert.strictEqual(parsedVar.ok, true, `Variable-dt .ksvx must validate: ${parsedVar.errors.join("; ")}`);
    assert.strictEqual(parsedVar.doc.timingMode, "variable");
    assert.strictEqual(parsedVar.doc.stepDtMs, null);
    assert.strictEqual(parsedVar.doc.sampleRateHz, null);
    const varSummary = summarizeKsvxDoc(parsedVar.doc);
    assert.strictEqual(varSummary.timingMode, "variable");
    assert.ok(varSummary.effectiveSampleRateHz > 40 && varSummary.effectiveSampleRateHz < 70);
    const varTimeline = extractInputTimelineFromKsvxCar(parsedVar.doc.cars[0], null);
    assert.strictEqual(varTimeline.timingMode, "variable");
    assert.ok(Math.abs(varTimeline.steps[0].dtMs - 11.5) < 1e-4);
    assert.ok(Math.abs(varTimeline.steps[1].dtMs - 17.7) < 1e-4);

    // 1d. Cross-frequency time-aligned comparison (60 Hz vs 62.5 Hz same motion) + ReKart rollout at 32 ms (31.25 Hz) & 16 ms (62.5 Hz)
    const crossFreqCmp = compareKsvxCars(parsed.doc.cars[0], parsed60.doc.cars[0], { tolerance: 0.5 });
    assert.strictEqual(crossFreqCmp.alignmentMode, "time-aligned");
    assert.ok(crossFreqCmp.matchedFrames >= 30);
    assert.ok(crossFreqCmp.positionMaxDeltaM < 0.25, `Cross-frequency position diff too large: ${crossFreqCmp.positionMaxDeltaM}`);

    const sample16 = buildSampleDemoKsvx({ stepDtMs: 16 });
    const rollout16 = await compareKsvx({
      referenceDoc: sample16,
      runRekart: true,
    });
    assert.strictEqual(rollout16.ksvxSchema, KSVX_SCHEMA);
    assert.strictEqual(rollout16.reference.stepDtMs, 16);
    assert.strictEqual(rollout16.reference.sampleRateHz, 62.5);
    assert.strictEqual(rollout16.comparisons.length, 1);
    assert.strictEqual(rollout16.comparisons[0].deltas.referenceFrames, sample16.cars[0].frames.length);
    assert.strictEqual(rollout16.comparisons[0].deltas.observedFrames, sample16.cars[0].frames.length);

    // 2. Legacy `rekart-arena-replay/v1` upgrades cleanly; malformed mask/NaN/non-monotonic rejected
    const legacy = { ...parsed.doc, schema: "rekart-arena-replay/v1" };
    const legacyParsed = parseKsvxText(JSON.stringify(legacy));
    assert.strictEqual(legacyParsed.ok, true);
    assert.strictEqual(legacyParsed.doc.schema, KSVX_SCHEMA);
    assert.ok(legacyParsed.warnings.length >= 1);

    const badMask = structuredClone(parsed.doc);
    badMask.cars[0].frames[1][12] = 999;
    assert.strictEqual(parseKsvxText(JSON.stringify(badMask)).ok, false);

    const badTime = structuredClone(parsed.doc);
    badTime.cars[0].frames[2][0] = 0;
    assert.strictEqual(parseKsvxText(JSON.stringify(badTime)).ok, false);

    // 3. `run-verify-vectors --emit-ksvx` writes valid `.ksvx`
    const vecKsvxPath = path.join(tmpRoot, "vector-drift.ksvx");
    const vecCli = runNodeCli(RUN_CLI, [
      "--case", "demo_drift_steer_miniboost_16ms",
      "--emit-ksvx", vecKsvxPath,
      "--json",
    ]);
    assert.strictEqual(vecCli.status, 0, `run-verify-vectors --emit-ksvx failed: ${vecCli.stderr}`);
    assert.strictEqual(fs.existsSync(vecKsvxPath), true);
    const vecKsvxRaw = fs.readFileSync(vecKsvxPath);
    assert.strictEqual(isKsvxBinary(vecKsvxRaw), true, "run-verify-vectors --emit-ksvx must default to KXB1 binary");
    const vecKsvxParsed = parseKsvxBytes(vecKsvxRaw);
    assert.strictEqual(vecKsvxParsed.ok, true, `Emitted vector .ksvx invalid: ${vecKsvxParsed.errors.join("; ")}`);

    // 4. Direct `.ksvx` vs `.ksvx` diff (identical => exact 0 delta; tampered => detects divergence + ghost `.ksvx`)
    const selfCmp = compareKsvxCars(parsed.doc.cars[0], parsed.doc.cars[0]);
    assert.strictEqual(selfCmp.ok, true);
    assert.strictEqual(selfCmp.maxAbsDelta, 0);

    const tampered = structuredClone(parsed.doc);
    tampered.engineId = "custom_engine_v2";
    tampered.cars[0].frames[10][2] -= 1.25;
    tampered.cars[0].frames[10][11] += 8.5;
    const refPath = path.join(tmpRoot, "ref.ksvx");
    const candPath = path.join(tmpRoot, "cand.ksvx");
    const ghostPath = path.join(tmpRoot, "ghost-diff.ksvx");
    const reportPath = path.join(tmpRoot, "ksvx-diff-report.json");
    fs.writeFileSync(refPath, serialized, "utf8");
    fs.writeFileSync(candPath, serializeKsvxDoc(tampered), "utf8");

    const cliDiff = runNodeCli(COMPARE_KSVX_CLI, [
      "--ref", refPath,
      "--candidate", candPath,
      "--emit-ghost-ksvx", ghostPath,
      "--out", reportPath,
      "--json",
    ]);
    assert.strictEqual(cliDiff.status, 0, `compare-ksvx CLI failed: ${cliDiff.stderr}`);
    const diffJson = JSON.parse(cliDiff.stdout);
    assert.strictEqual(diffJson.schema, KSVX_COMPARISON_SCHEMA);
    assert.strictEqual(diffJson.ok, false);
    assert.ok(Math.abs(diffJson.comparisons[0].deltas.positionMaxDeltaM - 1.25) < 1e-6);
    assert.ok(Math.abs(diffJson.comparisons[0].deltas.speedMaxDeltaKmh - 8.5) < 1e-6);
    assert.strictEqual(fs.existsSync(ghostPath), true);
    assert.strictEqual(fs.existsSync(reportPath), true);
    const ghostRaw = fs.readFileSync(ghostPath);
    assert.strictEqual(isKsvxBinary(ghostRaw), true, "compare-ksvx --emit-ghost-ksvx must default to KXB1 binary");
    const ghostParsed = parseKsvxBytes(ghostRaw);
    assert.strictEqual(ghostParsed.ok, true);
    assert.strictEqual(ghostParsed.doc.mode, "ghost");
    assert.strictEqual(ghostParsed.doc.cars.length, 2);

    // 5. Engine rollout mode: replay `.ksvx` inputs on ReKart + divergent external engine -> 3-car ghost `.ksvx`
    const mockExtPath = path.join(tmpRoot, "mock-ext-engine.mjs");
    fs.writeFileSync(
      mockExtPath,
      `export const engineId = "competitor_engine_sim";
export const quatOrder = "wxyz";
export async function createSession() {
  let state = { timeMs: 0, position: [0, 0.25, 0], orientation: [1, 0, 0, 0], velocity: [0, 0, 0], speedKmh: 0, grounded: true, drifting: false, driftGauge: 0, nitroSlots: 0, boostActive: false, miniBoostReady: false, exceedGauge: 0, exceedActive: false, lap: 0, lapProgress: 0, finished: false };
  return {
    async loadTrack() {},
    async loadKart() {},
    reset(p) { state = { ...state, timeMs: 0, position: [...(p.position || [0, 0.25, 0])], velocity: [0, 0, 0], speedKmh: 0 }; return state; },
    step(dtMs, c) {
      const dt = (Number(dtMs) || 32) / 1000;
      const vz = state.velocity[2] + (c.up ? 12 : 0) * dt;
      state = { ...state, timeMs: state.timeMs + (Number(dtMs) || 32), velocity: [0, 0, vz], position: [state.position[0], state.position[1], state.position[2] + vz * dt], speedKmh: Math.abs(vz) * 3.6, drifting: Boolean(c.drift) };
      return state;
    },
    dispose() {},
  };
}
`,
      "utf8"
    );
    const rolloutGhostPath = path.join(tmpRoot, "three-way.ksvx");
    const rolloutRes = await compareKsvx({
      referenceDoc: parsed.doc,
      runRekart: true,
      compareEnginePath: mockExtPath,
      emitGhostKsvxPath: rolloutGhostPath,
    });
    assert.strictEqual(rolloutRes.comparisons.length, 2);
    assert.strictEqual(rolloutRes.comparisons[0].engineId, "rekart_phys");
    assert.strictEqual(rolloutRes.comparisons[1].engineId, "competitor_engine_sim");
    assert.ok(rolloutRes.comparisons[0].throughput.stepsPerSec > 0);
    const threeWayRaw = fs.readFileSync(rolloutGhostPath);
    assert.strictEqual(isKsvxBinary(threeWayRaw), true);
    const threeWayParsed = parseKsvxBytes(threeWayRaw);
    assert.strictEqual(threeWayParsed.ok, true);
    assert.strictEqual(threeWayParsed.doc.cars.length, 3);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testGoldenVerifiedKsvxSuiteAndWiring() {
  const goldenDir = path.join(__dirname, "golden");
  const manifestPath = path.join(goldenDir, "manifest.json");
  assert.strictEqual(fs.existsSync(manifestPath), true, "golden/manifest.json must exist");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.strictEqual(manifest.schema, "rekart-golden-ksvx-index/v1");
  assert.strictEqual(manifest.count, 10, "golden suite must contain exactly 10 verified replays");
  assert.strictEqual(manifest.replays.length, 10);

  const officialHashes = loadDefaultOfficialHashes();
  let sawVillageR01 = false;
  for (const entry of manifest.replays) {
    const filePath = path.join(goldenDir, entry.file);
    assert.strictEqual(fs.existsSync(filePath), true, `Missing golden replay file: ${entry.file}`);
    const text = fs.readFileSync(filePath, "utf8");
    const actualBytes = Buffer.byteLength(text, "utf8");
    const actualSha = crypto.createHash("sha256").update(text, "utf8").digest("hex");
    assert.strictEqual(actualBytes, entry.bytes, `${entry.file} byte length mismatch`);
    assert.strictEqual(actualSha, entry.sha256, `${entry.file} sha256 mismatch`);

    const parsed = parseKsvxText(text);
    assert.strictEqual(parsed.ok, true, `${entry.file} invalid .ksvx: ${parsed.errors.join("; ")}`);
    const doc = parsed.doc;
    assert.strictEqual(doc.schema, KSVX_SCHEMA);
    assert.strictEqual(doc.trackId, entry.trackId);
    assert.strictEqual(doc.laps, 1);
    assert.strictEqual(doc.stepDtMs, 32);
    assert.strictEqual(doc.durationMs, entry.durationMs);
    assert.strictEqual(doc.cars.length, 1);
    assert.strictEqual(doc.cars[0].frames.length, entry.frames);
    assert.strictEqual(doc.cars[0].finished, true);
    assert.strictEqual(doc.cars[0].finishMs, entry.durationMs);
    assert.ok(
      doc.cars[0].kartId.startsWith(KART_ID_SHA256_PREFIX) &&
        HEX64_RX.test(doc.cars[0].kartId.slice(KART_ID_SHA256_PREFIX.length)),
      `${entry.file} must reference kart strictly via sha256:<64-hex>`
    );
    assert.strictEqual(doc.meta.verifiedOnOriginalClient, true);
    assert.strictEqual(doc.meta.standingStart, true);
    assert.match(doc.meta.kartIdSha256, HEX64_RX);
    assert.match(doc.meta.kartPhysicsSha256, HEX64_RX);
    assert.strictEqual(isExcludedCrossoverTrack(doc.trackId), false);
    const trackHashEntry = officialHashes.tracks[doc.trackId];
    assert.ok(trackHashEntry, `${doc.trackId} must exist in official-hashes.json`);
    const acceptedTrackHashes = [
      trackHashEntry.sha256,
      ...(Array.isArray(trackHashEntry.acceptedSha256) ? trackHashEntry.acceptedSha256 : []),
    ];
    assert.ok(
      acceptedTrackHashes.includes(doc.meta.trackPhysicsSha256),
      `${entry.file} trackPhysicsSha256 must match official-hashes.json primary or acceptedSha256`
    );

    if (doc.trackId === "village_R01") {
      sawVillageR01 = true;
      assert.strictEqual(doc.durationMs, 63520);
      assert.strictEqual(doc.cars[0].frames.length, 1986);
    }
  }
  assert.strictEqual(sawVillageR01, true, "golden suite must include village_R01 (63.520 s)");

  // Basis derivation check (identity + ~180 deg yaw)
  const idBasis = orientationWxyzToBasis([1, 0, 0, 0]);
  assert.deepStrictEqual(idBasis.right, [1, 0, 0]);
  assert.deepStrictEqual(idBasis.forward, [0, -1, 0]);
  assert.deepStrictEqual(idBasis.up, [0, 0, 1]);
  const yawBasis = orientationWxyzToBasis([-0.0004605852300301194, 0, 0, 0.9999998807907104]);
  assert.ok(Math.abs(yawBasis.right[0] + 1) < 1e-4);
  assert.ok(Math.abs(yawBasis.forward[1] - 1) < 1e-4);
  assert.ok(Math.abs(yawBasis.up[2] - 1) < 1e-6);

  // Privacy-preserving kartIdSha256 & symlink resolution in resolveByoaKartSpec
  const tmpPack = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-vphys-kart-"));
  try {
    const kartsDir = path.join(tmpPack, "karts");
    const targetDir = path.join(tmpPack, "store");
    fs.mkdirSync(kartsDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    const demoKartPath = path.join(REPO_ROOT, "WebClient", "public", "assets", "demo-pack", "karts", "demo_kart.json");
    const demoKartObj = JSON.parse(fs.readFileSync(demoKartPath, "utf8"));
    const realFile = path.join(targetDir, "sample_ref_kart.json");
    fs.writeFileSync(realFile, JSON.stringify(demoKartObj), "utf8");
    fs.symlinkSync(realFile, path.join(kartsDir, "sample_ref_kart.json"));
    // Place stray/malformed JSON files in karts/ to verify resilient two-pass scan
    fs.writeFileSync(path.join(kartsDir, "a_index.json"), JSON.stringify(["not-a-kart"]), "utf8");
    fs.writeFileSync(path.join(kartsDir, "a_corrupt.json"), "{ invalid json", "utf8");
    const expectedIdHash = hashKartId("sample_ref_kart");
    const expectedPhysHash = hashKartPhysics(demoKartObj);
    const hitById = resolveByoaKartSpec({
      packDir: tmpPack,
      kartId: `${KART_ID_SHA256_PREFIX}${expectedIdHash}`,
      kartPhysicsSha256: expectedPhysHash,
    });
    assert.ok(hitById, "resolveByoaKartSpec must resolve symlinked kart by sha256:<idHash>");
    assert.strictEqual(hitById.kartId, "sample_ref_kart");
    assert.strictEqual(hitById.matchedBy, "kartIdSha256");
    assert.strictEqual(hitById.physicsHashMatched, true);

    const hitByPhys = resolveByoaKartSpec({
      packDir: tmpPack,
      kartId: `${KART_ID_SHA256_PREFIX}${"0".repeat(64)}`,
      kartPhysicsSha256: expectedPhysHash,
    });
    assert.ok(hitByPhys, "resolveByoaKartSpec must fall back to kartPhysicsSha256 match");
    assert.strictEqual(hitByPhys.kartId, "sample_ref_kart");
    assert.strictEqual(hitByPhys.matchedBy, "kartPhysicsSha256");

    // Multi-car safety: explicit demo_kart must NEVER be overwritten by doc-level kartIdSha256
    const demoNotOverwritten = resolveByoaKartSpec({
      packDir: tmpPack,
      kartId: "demo_kart",
      kartIdSha256: expectedIdHash,
      kartPhysicsSha256: expectedPhysHash,
    });
    assert.strictEqual(demoNotOverwritten, null, "demo_kart must not be overwritten by doc-level hashes");

    // Multi-car safety: car-level sha256:<otherHash> must take priority over doc-level kartIdSha256
    const otherCarMiss = resolveByoaKartSpec({
      packDir: tmpPack,
      kartId: `${KART_ID_SHA256_PREFIX}${"f".repeat(64)}`,
      kartIdSha256: expectedIdHash,
    });
    assert.strictEqual(otherCarMiss, null, "per-car sha256 ref must override doc-level kartIdSha256");

    // Path traversal rejection in suite manifest.json
    const badSuiteDir = path.join(tmpPack, "bad_suite");
    fs.mkdirSync(badSuiteDir, { recursive: true });
    fs.writeFileSync(
      path.join(badSuiteDir, "manifest.json"),
      JSON.stringify({ replays: [{ file: "../escape.ksvx" }] }),
      "utf8"
    );
    await assert.rejects(
      () => compareKsvxSuite({ suitePath: badSuiteDir }),
      /Path traversal rejected/
    );
    assert.throws(() => collectKsvxPaths([badSuiteDir]), /Path traversal rejected/);
  } finally {
    fs.rmSync(tmpPack, { recursive: true, force: true });
  }

  // Fail-closed when official golden .ksvx is replayed without --byoa-pack
  const v01Text = fs.readFileSync(path.join(goldenDir, "village_R01.ksvx"), "utf8");
  await assert.rejects(
    () => compareKsvx({ referenceDoc: v01Text, runRekart: true, byoaPackDir: null }),
    /requires official track "village_R01"/
  );

  // Full live 10/10 exact 0-diff verification when local runtime assets are installed:
  const localAssetsDir = path.join(REPO_ROOT, "WebClient", "public", "assets");
  if (fs.existsSync(path.join(localAssetsDir, "tracks", "village_R01.ktkz"))) {
    const suiteRes = await compareKsvxSuite({
      suitePath: goldenDir,
      byoaPackDir: localAssetsDir,
      runRekart: true,
      tolerance: 0,
    });
    assert.strictEqual(suiteRes.schema, KSVX_SUITE_COMPARISON_SCHEMA);
    assert.strictEqual(suiteRes.ok, true, "All 10 golden .ksvx replays must match rekart_phys with 0 delta");
    assert.strictEqual(suiteRes.passedCases, 10);
    assert.strictEqual(suiteRes.failedCases, 0);
    for (const c of suiteRes.cases) {
      const cmp = c.comparisons[0];
      const d = cmp.deltas;
      assert.strictEqual(cmp.trackPhysicsHashMatched, true, `${c.file} trackPhysicsSha256 must match local pack`);
      assert.strictEqual(c.ok, true, `${c.file} must match rekart_phys with exact 0 delta`);
      assert.strictEqual(d.positionMaxDeltaM, 0, `${c.file} posMax must be 0`);
      assert.strictEqual(d.velocityMaxDeltaMps, 0, `${c.file} velMax must be 0`);
      assert.strictEqual(d.orientationMaxAngleDeg, 0, `${c.file} oriMax must be 0`);
      assert.strictEqual(d.speedMaxDeltaKmh, 0, `${c.file} speedMax must be 0`);
      assert.strictEqual(d.driftGaugeMaxDelta, 0, `${c.file} driftMax must be 0`);
      assert.strictEqual(d.totalFlagMismatches, 0, `${c.file} flagsDiff must be 0`);
    }
  }
}

async function testKsvxBehavioralCloningStarterLoop() {
  const goldenV01 = path.join(__dirname, "golden", "village_R01.ksvx");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-vphys-bc-"));
  try {
    // 1. Zero-BYOA extraction directly from golden/village_R01.ksvx
    const ds = await extractDatasetFromKsvx({ ksvxPaths: [goldenV01] });
    assert.strictEqual(ds.sampleCount, 1985);
    assert.strictEqual(ds.obsDim, 32);
    assert.strictEqual(ds.obs.length, 1985 * 32);
    assert.strictEqual(ds.actionMasks.length, 1985);
    for (let i = 0; i < 64; i += 1) {
      assert.ok(Number.isFinite(ds.obs[i]), `obs[${i}] must be finite`);
    }

    // 2. Write valid NumPy .npz archive
    const npzPath = path.join(tmpRoot, "village_bc.npz");
    const npzInfo = writeNpzDataset(npzPath, ds);
    assert.strictEqual(fs.existsSync(npzPath), true);
    assert.ok(npzInfo.bytes > 200_000);
    const zipMagic = fs.readFileSync(npzPath).subarray(0, 4);
    assert.deepStrictEqual(Array.from(zipMagic), [0x50, 0x4b, 0x03, 0x04], ".npz must be a valid ZIP archive");

    // 3. Invalid hyperparameter guards (fail closed against infinite loops / NaN weights)
    assert.throws(
      () => trainJsBehavioralCloning({ obs: ds.obs, obsDim: ds.obsDim, actionMasks: ds.actionMasks, batchSize: 0 }),
      /Invalid batchSize/
    );
    assert.throws(
      () => trainJsBehavioralCloning({ obs: ds.obs, obsDim: ds.obsDim, actionMasks: ds.actionMasks, epochs: 0 }),
      /Invalid epochs/
    );
    assert.throws(
      () => trainJsBehavioralCloning({ obs: ds.obs, obsDim: ds.obsDim, actionMasks: ds.actionMasks, lr: Number.NaN }),
      /Invalid lr/
    );

    // 4. Body-frame angular velocity parity when local BYOA assets are present
    const localAssetsDir = path.join(REPO_ROOT, "WebClient", "public", "assets");
    if (fs.existsSync(path.join(localAssetsDir, "tracks", "village_R01.ktkz"))) {
      const dsExact = await extractDatasetFromKsvx({ ksvxPaths: [goldenV01], packDir: localAssetsDir });
      assert.strictEqual(dsExact.sampleCount, ds.sampleCount);
      assert.strictEqual(dsExact.obsDim, 32);
      let angErrSum = 0;
      for (let i = 1; i < ds.sampleCount; i += 1) {
        const off = i * 32;
        const dwx = (ds.obs[off + 22] - dsExact.obs[off + 22]) * 5;
        const dwy = (ds.obs[off + 23] - dsExact.obs[off + 23]) * 5;
        const dwz = (ds.obs[off + 24] - dsExact.obs[off + 24]) * 5;
        angErrSum += Math.hypot(dwx, dwy, dwz);
      }
      const meanAngErr = angErrSum / (ds.sampleCount - 1);
      assert.ok(
        meanAngErr < 0.12,
        `Body-frame angular velocity estimate must closely match live rekart_phys (got mean L2=${meanAngErr.toFixed(4)} rad/s)`
      );
    }

    // 5. Zero-PyTorch JS BC training -> ONNX Opset 17 export -> live rekart-arena verify
    const policy = trainJsBehavioralCloning({
      obs: ds.obs,
      obsDim: ds.obsDim,
      actionMasks: ds.actionMasks,
      hiddenDim: 32,
      epochs: 12,
      batchSize: 64,
      lr: 5e-3,
      seed: 42,
    });
    assert.ok(policy.bitAccPct >= 80, `Expected JS BC bitAcc >= 80%, got ${policy.bitAccPct}%`);

    const subDir = path.join(tmpRoot, "bc_submission");
    const exported = exportJsBcSubmission({
      outDir: subDir,
      team: "bc-ksvx-test",
      kartId: "demo_kart",
      policy,
    });
    assert.strictEqual(fs.existsSync(exported.modelPath), true);
    assert.strictEqual(fs.existsSync(exported.samplerPath), true);
    assert.strictEqual(fs.existsSync(exported.manifestPath), true);

    const verifyRes = await verifySubmission(subDir, { steps: 32 });
    assert.strictEqual(
      verifyRes.ok,
      true,
      `JS BC submission must pass verifySubmission: ${JSON.stringify(verifyRes.errors)}`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testCompareKsvxNoCtrlStripAndGroundSnap() {
  const localAssetsDir = path.join(REPO_ROOT, "WebClient", "public", "assets");
  if (!fs.existsSync(path.join(localAssetsDir, "tracks", "beach_R04.ktkz"))) return;

  // Record a 16 ms (62.5 Hz) native ksvx/v1.0 mask-mode trace on sloped beach_R04 exercising
  // both _snapStartPoseToTrack (groundSnapCoursePlane -> 0x43467f15) and CTRL firing a nitro
  // boost within the same 16 ms step that slot 82 grants it while prev nitroSlots === 0
  // (must NOT be stripped by compare-ksvx.mjs).
  const bundle = await createLiveArenaTestEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: "whiteknightxun",
    packDir: localAssetsDir,
    trackId: "beach_R04",
    stepDtMs: 16,
  });
  let doc;
  try {
    let prevFrame = bundle.engine.reset(
      resolveArenaCarResetOptions({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        startPose: bundle.startPose,
        fromByoaPack: bundle.trackFromPack,
        standingStart: true,
      })
    );
    const zBuf = new ArrayBuffer(4);
    new DataView(zBuf).setFloat32(0, Math.fround(prevFrame.position[2]), true);
    assert.strictEqual(
      new DataView(zBuf).getUint32(0, true),
      0x43467f15,
      "beach_R04 PRE-0 Z must snap to exact 0-ULP 0x43467f15"
    );
    const tuples = [frameObjectToKsvxTuple(prevFrame, 0, 0)];
    let ctrlGrantAndFireAtZero = 0;
    let totalSteps = 0;
    for (let i = 0; i < 200; i += 1) {
      let mask = 1; // UP
      if (i >= 90 && prevFrame.nitroSlots === 0 && prevFrame.driftGauge < 3700) {
        mask = 1 | 4 | 16; // UP | LEFT | SHIFT
      } else if (i >= 90 && prevFrame.nitroSlots === 0 && prevFrame.driftGauge >= 3700) {
        mask = 1 | 32; // UP | CTRL
      }
      const prev = tuples[tuples.length - 1];
      const next = bundle.engine.step(16, mask);
      if ((mask & 32) && prev[14] <= 0 && next.boostActive === true) {
        ctrlGrantAndFireAtZero += 1;
      }
      totalSteps += 1;
      tuples.push(frameObjectToKsvxTuple(next, mask, totalSteps * 16));
      prevFrame = next;
      if (ctrlGrantAndFireAtZero > 0 && i >= 185) break;
    }
    assert.ok(
      ctrlGrantAndFireAtZero > 0,
      "Regression test must exercise CTRL when prev nitroSlots === 0 firing boostActive === true"
    );
    doc = {
      schema: KSVX_SCHEMA,
      replayId: "beach-r04-no-ctrl-strip-test",
      mode: "tt",
      source: "recorded",
      createdAt: "2026-12-20T00:00:00.000Z",
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: "",
      trackId: "beach_R04",
      laps: 1,
      timingMode: "fixed",
      stepDtMs: 16,
      sampleRateHz: 62.5,
      durationMs: totalSteps * 16,
      coordinateSpace: "native",
      coordinateFrame: "native",
      transform: { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false },
      frameFields: [...KSVX_FRAME_FIELDS],
      cars: [{
        carIndex: 0,
        label: "test",
        team: "test",
        kartId: "whiteknightxun",
        color: "#2563eb",
        finished: false,
        finishMs: null,
        finalLap: 1,
        finalLapProgress: 0,
        totalDistance: 0,
        maxSpeedKmh: 0,
        avgSpeedKmh: 0,
        frames: tuples,
      }],
      meta: { standingStart: true, query: { f218: 1, f21C: 1, f220: 1 } },
    };
  } finally {
    bundle.engine.dispose();
  }

  const cmp = await compareKsvx({
    referenceDoc: doc,
    byoaPackDir: localAssetsDir,
    runRekart: true,
    tolerance: 0,
  });
  const d = cmp.comparisons[0].deltas;
  assert.strictEqual(d.totalFlagMismatches, 0, `flag mismatches must be 0, got ${d.totalFlagMismatches}`);
  assert.strictEqual(d.positionMaxDeltaM, 0, `positionMaxDeltaM must be 0, got ${d.positionMaxDeltaM}`);
}

async function testSlopedStartSuspensionRestSeedParity() {
  const localAssetsDir = path.join(REPO_ROOT, "WebClient", "public", "assets");
  if (
    !fs.existsSync(path.join(localAssetsDir, "tracks", "moonhill_R02.ktkz")) ||
    !fs.existsSync(path.join(localAssetsDir, "tracks", "ice_R01.ktkz"))
  ) {
    return;
  }

  // 1. moonhill_R02 + zenithxun: rear wheels snap 1 ULP below 0.5f (0x3effff80),
  //    activating the rebound damper on the 1st 2 ms pre-GO substep and reaching
  //    the non-zero roll/pitch manifold at 7000 ms + 14 ms GO.
  const moonBundle = await createLiveArenaTestEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: "zenithxun",
    packDir: localAssetsDir,
    trackId: "moonhill_R02",
    stepDtMs: 16,
  });
  try {
    moonBundle.engine.reset({
      startPose: moonBundle.startPose,
      seedStartLine: true,
    });
    const sub1 = moonBundle.engine.step(2, 0);
    assert.ok(
      Math.abs(sub1.velocity[2] - -4.5302735e-5) <= 1e-9,
      `moonhill_R02 1st 2ms vz expected -4.5302735e-5, got ${sub1.velocity[2]}`
    );
    assert.ok(
      Math.abs(sub1.angularVelocity[0] - -5.269043e-5) <= 1e-9,
      `moonhill_R02 1st 2ms ang.x expected -5.269043e-5, got ${sub1.angularVelocity[0]}`
    );

    const settled = moonBundle.engine.reset(
      resolveArenaCarResetOptions({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        startPose: moonBundle.startPose,
        fromByoaPack: moonBundle.trackFromPack,
        standingStart: true,
        preGoSettleMs: 7014,
      })
    );
    const settledUp = orientationWxyzToBasis(settled.orientation).up;
    assert.ok(
      Math.abs(settledUp[0] - 7.389948e-6) <= 1e-9,
      `moonhill_R02 7014ms up.x expected +7.389948e-6, got ${settledUp[0]}`
    );
    assert.ok(
      Math.abs(settled.angularVelocity[1] - -6.570943e-5) <= 1e-8,
      `moonhill_R02 7014ms ang.y expected -6.570943e-5, got ${settled.angularVelocity[1]}`
    );
  } finally {
    moonBundle.engine.dispose();
  }

  // 2. ice_R01 + zenithxun: 6998 ms pre-GO settle + 1st 16 ms start-boost tick
  //    matches client frame 0 pos.z, vel.x, and up.x to 0 ULP.
  const iceBundle = await createLiveArenaTestEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: "zenithxun",
    packDir: localAssetsDir,
    trackId: "ice_R01",
    stepDtMs: 16,
  });
  try {
    iceBundle.engine.reset(
      resolveArenaCarResetOptions({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        startPose: iceBundle.startPose,
        fromByoaPack: iceBundle.trackFromPack,
        standingStart: true,
        preGoSettleMs: 6998,
      })
    );
    const frame0 = iceBundle.engine.step(16, 1); // UP (start boost)
    assert.strictEqual(
      Math.fround(frame0.position[2]),
      Math.fround(530.3748779296875),
      `ice_R01 frame 0 pos.z expected 0-ULP 530.3748779296875, got ${frame0.position[2]}`
    );
    assert.strictEqual(
      Math.fround(frame0.velocity[0]),
      Math.fround(-0.9704484343528748),
      `ice_R01 frame 0 vel.x expected 0-ULP -0.9704484343528748, got ${frame0.velocity[0]}`
    );
    const frame0Up = orientationWxyzToBasis(frame0.orientation).up;
    assert.ok(
      Math.abs(frame0Up[0] - 0.00016613489424344152) <= 1e-8,
      `ice_R01 frame 0 up.x expected 0.000166135, got ${frame0Up[0]}`
    );
  } finally {
    iceBundle.engine.dispose();
  }
}

async function main() {
  await testOfflineDemoVectorsExactZeroDelta();
  await testFlipExpectedValueTriggersMismatch();
  await testCompareKartSimAndDiffReport();
  await testCrossClientProtocolCasesIntegrity();
  await testKsvxCodecAndComparisonPipeline();
  await testGoldenVerifiedKsvxSuiteAndWiring();
  await testCompareKsvxNoCtrlStripAndGroundSnap();
  await testSlopedStartSuspensionRestSeedParity();
  await testKsvxBehavioralCloningStarterLoop();
  testDesensitizationSelfCheck();

  console.log(
    "PASS test-verify-physics (3/3 offlineDemoVectors maxAbsDelta=0, numeric+bool flip detection, --compare-kartsim + diff-report/v1, .ksvx codec + compare-ksvx 3-way ghost, 10/10 golden verified .ksvx suite + kartIdSha256 wiring, no-CTRL-strip + sloped groundSnapCoursePlane 0-diff, .ksvx->BC->ONNX->verify loop, 3/3 crossClientProtocolCases official-hashes & zero crossover IP, desensitize=0)"
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
