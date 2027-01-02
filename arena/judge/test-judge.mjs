#!/usr/bin/env node
/*
 * ReKart Arena — Comprehensive Live E2E Test Suite for Open Judge & Sandbox TEE (`M2`).
 *
 * Verifies:
 *   1. TEE Remote Attestation + RSA-OAEP-SHA256 / AES-256-GCM decrypt-in-memory
 *      roundtrip + tampered measurement/nonce/signature rejection + RAM zeroization
 *      + whitelist egress stripping attempted leaked weights/obs/logits/stack traces.
 *   2. Container/gVisor/Firecracker isolation specs + Dockerfile.judge + `< 10 CNY/day`
 *      Scale-to-Zero AMD SEV-SNP Spot cost estimator.
 *   3. 1-Car-1-Sandbox OS process isolation driving live `rekart_phys.wasm` + `demo_kart.json`
 *      (4 isolated OS processes, all 4 geometry queries, stripped env, public-only opponents)
 *      + hostile workers (`infinite_loop` timeout SIGKILL, `oversized_ipc`, `malformed_ipc`,
 *      `invalid_mask`, `extra_action_fields`, `forbidden_query`) killed cleanly without
 *      crashing the referee or leaking other cars.
 *   4. Real `.ksv` replay produced from live `rekart_phys.wasm` 4-car run decodes cleanly
 *      via `parseKsvFile` (`ksv-codec.js`) with matching racer count & physical trajectories.
 *   5. Hardest-First Fail-Fast Time Trial aborts immediately on hardest track DNF without
 *      evaluating remaining tracks, and passes cleanly when all tracks finish.
 *   6. Daily 100 compute-point quota (`1/5/15/5`, exhaustion rejection, UTC daily reset),
 *      GitHub 30-day + manual whitelist + 1-user-1-team registration gate, banned kart
 *      blacklist, 1 active battle model/team/board, one-click irreversible ciphertext purge,
 *      symmetric 8-slot rotation (Latin square), Plackett-Luce ratings, and strict
 *      `rekart_phys` vs `kartsim` leaderboard isolation (`assertSameEngineLeaderboard`).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import {
  ARENA_ENGINE_IDS,
  assertSameEngineLeaderboard,
  resolveArenaCarResetOptions,
  resolveArenaLeaderboardId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  computeKsvDataHash,
  computeKsvHeaderHash,
  parseKsvFile,
} from "../../WebClient/public/play/ksv-codec.js";
import { buildSampleDemoKsvx } from "../../WebClient/public/play/ksvx-codec.js";
import { prepareSubmissionDir } from "../cli/rekart-arena-prepare.mjs";
import { recordReplay } from "../dashboard/replay-runner.mjs";
import { zipSync } from "../../WebClient/public/vendor/fflate.js";

import {
  TEE_SEASON_KEY_MODE,
  assertDigestHex,
  createAttestedSeasonKeyVault,
  createSimulatedSevSnpSigner,
  createTeeEnclave,
  encryptSubmissionEnvelope,
  encryptSubmissionForSeasonVault,
  verifyAttestationReport,
  whitelistEgress,
} from "./tee-enclave.mjs";
import {
  EGRESS_ALLOWED_KEYS,
  assertNoForbiddenEgress,
  inspectEgressCandidate,
  sanitizeKsvxEgressDoc,
} from "./whitelist-egress.mjs";
import {
  formatReplayArtifactFrame,
  packJudgeTrackReplays,
  parseReplayArtifactFrame,
} from "./replay-artifacts.mjs";
import {
  ARENA_SANDBOX_LIMITS,
  buildDockerSandboxArgs,
  buildFirecrackerMicroVmSpec,
  buildGVisorRuntimeSpec,
  estimateDailyCost,
} from "./sandbox-spec.mjs";
import { createCarSandbox } from "./sandbox-host.mjs";
import {
  DAILY_BATTLE_ROUNDS as LEDGER_DAILY_BATTLE_ROUNDS,
  DAILY_COMPUTE_POINTS,
  SUBMISSION_POINT_COSTS,
  createQuotaLedger,
} from "./quota-ledger.mjs";
import {
  DAILY_BATTLE_ROUNDS,
  DAILY_BATTLE_SCHEDULE_SCHEMA,
  ELIMINATION_TOURNAMENT_SCHEMA,
  MAX_ACTIVE_BATTLE_POOL,
  PROMOTION_GAUNTLET_SCHEMA,
  applyInPlaceModelUpdate,
  evaluateBattleQualifier,
  planDailyBattleSchedule,
  planEliminationHeats,
  resolveBattleBatchRotationOffsets,
  resolveEffectiveBattleRounds,
  runEliminationTournament,
  runPromotionRelegationGauntlet,
  selectDailyChallengers,
} from "./matchmaker.mjs";
import {
  ARENA_TIERS,
  MONTHLY_SNAPSHOT_SCHEMA,
  activeTierCountForSampleSize,
  assignLeaderboardTiers,
  buildMonthlyLeaderboardSnapshot,
  computeTierQuotas,
} from "./tiers.mjs";
import {
  DEFAULT_TAS_PROBE_CONFIG,
  DEFAULT_TAS_THRESHOLDS,
  TAS_CLASSIFICATION_SCHEMA,
  analyzeActionTraceForTas,
  classifySubmissionTas,
  sanitizeTasClassification,
} from "./tas-detector.mjs";
import {
  OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  buildGhostRecordFromFrames,
  buildSymmetricGridRotations,
  buildSyntheticArenaTrack,
  exportRaceToKsv,
  hasNonIdentityTrackTransform,
  mapNativeDynamicWorldToWebMirrored,
  mapNativeOpponentsToWebMirrored,
  mapNativePublicFrameToWebMirrored,
  rehydrateTrackFromWorkerThread,
  runBattleMatch,
  runBattleRotationSeries,
  runTasReplayTrack,
  runTimeTrialEvent,
  serializeTrackForWorkerThread,
  sortTracksHardestFirst,
  swapControlMaskLeftRight,
  updatePlackettLuceRatings,
} from "./race-runner.mjs";
import { loadByoaTrackRuntime } from "../byoa/track-runtime.mjs";
import {
  detectJudgeEvaluationAnomaly,
  emitJudgeAnomalyAlert,
  evaluateLocalStandardJob,
  loadTracksForBoard,
  resolveBoardTrackIds,
  runJudgeWorkerCycle,
  safeReadNoFollowJson,
} from "./judge-runner-cli.mjs";
import {
  buildBattleMatchFrameMarkers,
  readSubmissionManifestHints,
  runBattleMatchInDocker,
  runDailyBattleBoardBatch,
} from "./battle-runner-cli.mjs";
import { packJudgeBattleReplays } from "./replay-artifacts.mjs";
import {
  SEASON_HISTORICAL_TEE_MEASUREMENTS_SHA256,
  assertTmpfsBackedDir,
  auditPlaintextSubmissionInMemory,
  createGcpCloudKmsUnwrapper,
  decryptConfidentialEnvelopeInMemory,
  exchangeConfidentialSpaceTokenForGcpAccessToken,
  parseRawSnpReport,
  publishConfidentialAttestation,
  runConfidentialBattlePools,
  runConfidentialJudgeCycle,
  runLocalSimConfidentialSelfTest,
  validateDockerImageDigestRef,
  validateEndpointUrl,
} from "./judge-confidential-cli.mjs";
import { handleArenaApiRequest, mintTeamApiToken } from "../api/worker.mjs";
import {
  encryptSubmissionForTee,
  submitSubmission,
  uploadEncryptedEnvelopeBinary,
} from "../cli/rekart-arena-submit.mjs";
import { packSubmissionZip } from "../cli/rekart-arena-verify.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE_PATH = path.join(__dirname, "Dockerfile.judge");
const RULE_BOT_DIR = path.resolve(__dirname, "..", "starter-kit", "01_rule_bot");
const CI_STEP_TIMEOUT_MS = process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 500 : 120;
const CI_FIRST_STEP_TIMEOUT_MS = process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 1000 : 300;

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function sha384Hex(str) {
  return crypto.createHash("sha384").update(str).digest("hex");
}

async function testTeeAttestationEncryptionAndEgress() {
  const expectedMeasurement = sha256Hex("rekart-judge-reproducible-build-v2");
  const tamperedMeasurement = sha256Hex("malicious-modified-judge-build");
  const signer = createSimulatedSevSnpSigner();
  const enclave = createTeeEnclave({
    measurementSha256: expectedMeasurement,
    attestationSigner: signer,
  });

  const nonce = crypto.randomBytes(16).toString("hex");
  const report = enclave.getAttestationReport({ nonce });

  // Valid attestation passes
  const verified = verifyAttestationReport(report, {
    expectedMeasurementSha256: expectedMeasurement,
    expectedNonce: nonce,
    trustedRootPublicKeyPem: signer.rootPublicKeyPem,
  });
  assert.strictEqual(verified.ok, true);
  assert.strictEqual(verified.measurementSha256, expectedMeasurement);

  // Tampered measurement MUST be rejected
  assert.throws(
    () =>
      verifyAttestationReport(
        { ...report, measurementSha256: tamperedMeasurement },
        {
          expectedMeasurementSha256: expectedMeasurement,
          expectedNonce: nonce,
          trustedRootPublicKeyPem: signer.rootPublicKeyPem,
        }
      ),
    (err) => err && err.code === "MEASUREMENT_MISMATCH"
  );

  // Replayed / mismatched nonce MUST be rejected
  assert.throws(
    () =>
      verifyAttestationReport(report, {
        expectedMeasurementSha256: expectedMeasurement,
        expectedNonce: "different-client-nonce-value",
        trustedRootPublicKeyPem: signer.rootPublicKeyPem,
      }),
    (err) => err && err.code === "NONCE_MISMATCH"
  );

  // Swapped public key MUST be rejected
  const roguePair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  assert.throws(
    () =>
      verifyAttestationReport(
        { ...report, pkTeePem: roguePair.publicKey },
        {
          expectedMeasurementSha256: expectedMeasurement,
          expectedNonce: nonce,
          trustedRootPublicKeyPem: signer.rootPublicKeyPem,
        }
      ),
    (err) => err && err.code === "KEY_BINDING_MISMATCH"
  );

  // Tampered signature MUST be rejected
  const badSig = Buffer.from(report.signatureBase64, "base64");
  badSig[0] ^= 0xff;
  assert.throws(
    () =>
      verifyAttestationReport(
        { ...report, signatureBase64: badSig.toString("base64") },
        {
          expectedMeasurementSha256: expectedMeasurement,
          expectedNonce: nonce,
          trustedRootPublicKeyPem: signer.rootPublicKeyPem,
        }
      ),
    (err) => err && err.code === "SIGNATURE_INVALID"
  );

  // Debug-enabled enclave report MUST be rejected
  assert.throws(
    () =>
      verifyAttestationReport(
        { ...report, policyFlags: { debugDisabled: false, migrateDisabled: true, smtAllowed: false } },
        {
          expectedMeasurementSha256: expectedMeasurement,
          expectedNonce: nonce,
          trustedRootPublicKeyPem: signer.rootPublicKeyPem,
        }
      ),
    (err) => err && err.code === "DEBUG_ENABLED"
  );

  // Hybrid RSA-OAEP-SHA256 + AES-256-GCM decrypt-in-memory roundtrip
  const secretWeights = Buffer.from(
    JSON.stringify({
      manifest: { kartId: "demo_kart", version: 2 },
      modelWeightsCanary: "CONFIDENTIAL_NEURAL_WEIGHTS_DO_NOT_LEAK_948271",
    }),
    "utf8"
  );
  const envelope = encryptSubmissionEnvelope(
    secretWeights,
    report,
    {
      expectedMeasurementSha256: expectedMeasurement,
      expectedNonce: nonce,
      trustedRootPublicKeyPem: signer.rootPublicKeyPem,
    },
    { teamId: "team_alpha", submissionId: "sub_001", kartId: "demo_kart" }
  );

  // Verify ciphertext does not expose plaintext canary
  assert.ok(!envelope.ciphertextBase64.includes("CONFIDENTIAL_NEURAL_WEIGHTS"));
  assert.ok(!JSON.stringify(envelope).includes("CONFIDENTIAL_NEURAL_WEIGHTS"));

  // Decrypt strictly in RAM and verify automatic zeroization after callback
  let escapedBufRef = null;
  const decryptedCopy = await enclave.withDecryptedSubmission(envelope, (plaintextBuf) => {
    escapedBufRef = plaintextBuf;
    assert.ok(Buffer.isBuffer(plaintextBuf));
    assert.ok(plaintextBuf.equals(secretWeights));
    return Buffer.from(plaintextBuf);
  });
  assert.ok(decryptedCopy.equals(secretWeights));
  assert.strictEqual(enclave.stats.diskWrites, 0);
  assert.strictEqual(enclave.stats.decryptedCount, 1);
  // Plaintext RAM buffer MUST be zeroized right after callback exits
  assert.ok(escapedBufRef.every((b) => b === 0), "decrypted buffer must be zeroized in RAM");

  // Tampered ciphertext MUST fail integrity / GCM verification
  const tamperedCipher = Buffer.from(envelope.ciphertextBase64, "base64");
  tamperedCipher[0] ^= 0x01;
  assert.throws(
    () =>
      enclave.decryptSubmissionInMemory({
        ...envelope,
        ciphertextBase64: tamperedCipher.toString("base64"),
      }),
    (err) => err && err.code === "CIPHERTEXT_CORRUPTED"
  );

  // Destroyed enclave MUST refuse further decryption
  enclave.destroy();
  assert.strictEqual(enclave.destroyed, true);
  assert.throws(
    () => enclave.decryptSubmissionInMemory(envelope),
    (err) => err && err.code === "ENCLAVE_DESTROYED"
  );

  // AMD SEV-SNP SHA-384 (96-hex, 48-byte launch digest) + SHA-256 (64-hex) image digest support
  const sevLaunchSha384 = sha384Hex("amd-sev-snp-ovmf-kernel-initrd-launch-digest-v1");
  const badLaunchSha384 = sha384Hex("tampered-sev-snp-launch-digest");
  assert.strictEqual(assertDigestHex(expectedMeasurement, "sha256"), expectedMeasurement);
  assert.strictEqual(assertDigestHex(sevLaunchSha384, "sha384"), sevLaunchSha384);
  assert.throws(() => assertDigestHex("abcd1234", "too-short"), /64-character SHA-256 or 96-character SHA-384/);

  const sevSigner = createSimulatedSevSnpSigner({ keyId: "amd-sev-snp-vcek-sha384-v1" });
  const sevEnclave = createTeeEnclave({
    measurementSha256: expectedMeasurement,
    launchMeasurementSha384: sevLaunchSha384,
    imageDigest: expectedMeasurement,
    attestationSigner: sevSigner,
  });
  assert.strictEqual(sevEnclave.launchMeasurementSha384, sevLaunchSha384);
  assert.strictEqual(sevEnclave.measurementSha384, sevLaunchSha384);
  const sevNonce = crypto.randomBytes(16).toString("hex");
  const sevReport = sevEnclave.getAttestationReport({ nonce: sevNonce });
  assert.strictEqual(sevReport.launchMeasurementSha384, sevLaunchSha384);
  assert.strictEqual(sevReport.measurementSha384, sevLaunchSha384);

  const sevVerifiedDual = verifyAttestationReport(sevReport, {
    expectedMeasurementSha256: expectedMeasurement,
    expectedLaunchMeasurementSha384: sevLaunchSha384,
    expectedNonce: sevNonce,
    trustedRootPublicKeyPem: sevSigner.rootPublicKeyPem,
  });
  assert.strictEqual(sevVerifiedDual.ok, true);
  assert.strictEqual(sevVerifiedDual.launchMeasurementSha384, sevLaunchSha384);

  const sevVerifiedGeneric = verifyAttestationReport(sevReport, {
    expectedMeasurement: sevLaunchSha384,
    expectedNonce: sevNonce,
    trustedRootPublicKeyPem: sevSigner.rootPublicKeyPem,
  });
  assert.strictEqual(sevVerifiedGeneric.ok, true);

  assert.throws(
    () =>
      verifyAttestationReport(sevReport, {
        expectedMeasurementSha384: badLaunchSha384,
        expectedNonce: sevNonce,
        trustedRootPublicKeyPem: sevSigner.rootPublicKeyPem,
      }),
    (err) => err && err.code === "MEASUREMENT_MISMATCH"
  );
  assert.throws(
    () =>
      verifyAttestationReport(
        { ...sevReport, launchMeasurementSha384: badLaunchSha384, measurementSha384: badLaunchSha384 },
        {
          expectedMeasurementSha256: expectedMeasurement,
          expectedNonce: sevNonce,
          trustedRootPublicKeyPem: sevSigner.rootPublicKeyPem,
        }
      ),
    (err) => err && (err.code === "REPORT_DATA_TAMPERED" || err.code === "SIGNATURE_INVALID")
  );

  const sevEnvelope = encryptSubmissionEnvelope(
    secretWeights,
    sevReport,
    {
      expectedMeasurementSha256: expectedMeasurement,
      expectedLaunchMeasurementSha384: sevLaunchSha384,
      expectedNonce: sevNonce,
      trustedRootPublicKeyPem: sevSigner.rootPublicKeyPem,
    },
    { teamId: "team_sev", submissionId: "sub_sev_001", kartId: "demo_kart" }
  );
  assert.strictEqual(sevEnvelope.launchMeasurementSha384, sevLaunchSha384);
  const sevPlainCopy = await sevEnclave.withDecryptedSubmission(sevEnvelope, (buf) => Buffer.from(buf));
  assert.ok(sevPlainCopy.equals(secretWeights));
  assert.throws(
    () =>
      sevEnclave.decryptSubmissionInMemory({
        ...sevEnvelope,
        launchMeasurementSha384: badLaunchSha384,
        measurementSha384: badLaunchSha384,
      }),
    (err) => err && err.code === "MEASUREMENT_MISMATCH"
  );
  sevEnclave.destroy();

  // Hardcoded whitelistEgress MUST strip any attempted leaked weights/obs/logits/stack traces
  const validSha = sha256Hex("rekart-phys-wasm-test");
  const dirtyCandidate = {
    runId: "run_egress_001",
    engineId: "rekart_phys",
    engineSha256: validSha,
    leaderboardId: "rekart_phys:single_tt_highway",
    finishTimesMs: { team_alpha: 51200 },
    standings: [
      {
        rank: 1,
        racerId: "alpha_bot",
        teamId: "team_alpha",
        slotIndex: 0,
        finishTimeMs: 51200,
        dnf: false,
        lapsCompleted: 2,
        distanceMeters: 1850.5,
        logits: [0.91, 0.02, 0.07],
        observations: [[1, 2, 3]],
      },
    ],
    ratingDeltas: [
      { teamId: "team_alpha", ratingBefore: 1500, ratingAfter: 1514.2, delta: 14.2, rawWeights: "leak" },
    ],
    ksvBytes: null,
    weights: Buffer.from("SECRET_MODEL_WEIGHTS"),
    observations: [[0.1, 0.2, 0.3]],
    logits: [1.5, -0.4, 2.2],
    hiddenState: [0.01, 0.02],
    stackTrace: "Error: boom\n    at secretFn (/app/internal.mjs:10:2)",
    privateKey: "-----BEGIN PRIVATE KEY-----",
  };

  const audit = inspectEgressCandidate(dirtyCandidate);
  assert.strictEqual(audit.clean, false);
  assert.ok(audit.forbiddenKeys.includes("weights"));
  assert.ok(audit.forbiddenKeys.includes("observations"));
  assert.ok(audit.forbiddenKeys.includes("logits"));
  assert.ok(audit.forbiddenKeys.includes("stackTrace"));

  assert.throws(
    () => assertNoForbiddenEgress(dirtyCandidate),
    (err) => err && err.code === "FORBIDDEN_EGRESS"
  );

  const sanitized = whitelistEgress(dirtyCandidate);
  assert.deepStrictEqual(Object.keys(sanitized), [...EGRESS_ALLOWED_KEYS]);
  assert.strictEqual("weights" in sanitized, false);
  assert.strictEqual("observations" in sanitized, false);
  assert.strictEqual("logits" in sanitized, false);
  assert.strictEqual("hiddenState" in sanitized, false);
  assert.strictEqual("stackTrace" in sanitized, false);
  assert.strictEqual("privateKey" in sanitized, false);
  assert.strictEqual("logits" in sanitized.standings[0], false);
  assert.strictEqual("observations" in sanitized.standings[0], false);
  assert.strictEqual("rawWeights" in sanitized.ratingDeltas[0], false);

  // Stack trace smuggling inside an allowed string field MUST be rejected
  assert.throws(
    () =>
      whitelistEgress({
        ...sanitized,
        runId: "run_1\n    at Object.leak (/secret/path.mjs:12:3)",
      }),
    /stack-trace/
  );

  console.log("  [1/10] PASS TEE attestation (SHA-256 + AMD SEV-SNP SHA-384), RSA-OAEP+AES-256-GCM RAM decrypt/zeroize, whitelist egress");
}

async function testSandboxSpecsAndCostBudget() {
  const dockerArgs = buildDockerSandboxArgs({ carSlotIndex: 3, cpuPinIndex: 3 });
  assert.ok(dockerArgs.includes("--network=none"));
  assert.ok(dockerArgs.includes("--read-only"));
  assert.ok(dockerArgs.includes("--tmpfs"));
  assert.ok(dockerArgs.includes("/run/submission:ro,noexec,size=128m"));
  assert.ok(dockerArgs.includes("--memory=1024m"));
  assert.ok(dockerArgs.includes("--memory-swap=1024m"));
  assert.ok(dockerArgs.includes("--cap-drop=ALL"));
  assert.ok(dockerArgs.includes("--ulimit"));
  assert.ok(dockerArgs.includes("core=0"));
  assert.ok(dockerArgs.includes("--cpus=1"));
  assert.ok(dockerArgs.includes("--cpuset-cpus=3"));

  const gvisor = buildGVisorRuntimeSpec({ carSlotIndex: 0 });
  assert.strictEqual(gvisor.runtime, "runsc");
  assert.strictEqual(gvisor.network, "none");
  assert.strictEqual(gvisor.coreDumpLimitBytes, 0);
  assert.ok(gvisor.commandLine.includes("--runtime=runsc"));

  const fc = buildFirecrackerMicroVmSpec({ carSlotIndex: 2 });
  assert.deepStrictEqual(fc["network-interfaces"], []);
  assert.strictEqual(fc.drives[0].is_read_only, true);
  assert.strictEqual(fc["machine-config"].vcpu_count, 1);
  assert.strictEqual(fc.security.coreDumpLimitBytes, 0);

  // Dockerfile.judge verification
  assert.ok(fs.existsSync(DOCKERFILE_PATH), "Dockerfile.judge must exist");
  const dockerfileText = fs.readFileSync(DOCKERFILE_PATH, "utf8");
  assert.ok(dockerfileText.includes("ulimit -c 0"), "Dockerfile.judge must enforce ulimit -c 0");
  assert.ok(dockerfileText.includes("USER 65532:65532"), "Dockerfile.judge must run as non-root");
  assert.ok(dockerfileText.includes("--network=none"), "Dockerfile.judge must document --network=none");
  assert.ok(dockerfileText.includes("onnxruntime"), "Dockerfile.judge must document onnxruntime layer");
  assert.ok(dockerfileText.includes("wasi"), "Dockerfile.judge must document WASI runtime layer");

  // < 10 CNY/day Scale-to-Zero Spot cost checks
  const azure8h = estimateDailyCost({ profileId: "azure_dc8as_v5_spot", activeHoursPerDay: 8 });
  const gcp8h = estimateDailyCost({ profileId: "gcp_c3d_standard_8_spot", activeHoursPerDay: 8 });
  const azureMatches = estimateDailyCost({
    profileId: "azure_dc8as_v5_spot",
    matchesPerDay: 2000,
    avgSecondsPerMatch: 5,
  });
  assert.strictEqual(azure8h.withinBudget, true);
  assert.ok(azure8h.dailyCny > 3.5 && azure8h.dailyCny < ARENA_SANDBOX_LIMITS.dailyBudgetCny);
  assert.ok(Math.abs(azure8h.dailyCny - 8 * 0.072 * 7.2) < 1e-3);
  assert.strictEqual(gcp8h.withinBudget, true);
  assert.ok(gcp8h.dailyCny > 5.0 && gcp8h.dailyCny < ARENA_SANDBOX_LIMITS.dailyBudgetCny);
  assert.ok(Math.abs(gcp8h.dailyCny - 8 * 0.1 * 7.2) < 1e-3);
  assert.strictEqual(azureMatches.withinBudget, true);
  assert.strictEqual(azureMatches.estimatedMatchesPerDay, 2000);
  assert.ok(azureMatches.dailyCny > 1.0 && azureMatches.dailyCny < 3.0);

  console.log(
    `  [2/10] PASS Sandbox specs (Docker/gVisor/Firecracker/Dockerfile.judge) & cost budget (Azure=${azure8h.dailyCny} CNY/day, GCP=${gcp8h.dailyCny} CNY/day < 10 CNY/day)`
  );
}

async function testLiveMultiCarSandboxesHostileIsolationAndKsv() {
  // Set a canary host secret in parent env to prove sandboxed workers cannot read it!
  process.env.REKART_HOST_SECRET_CANARY = "SUPER_SECRET_HOST_TOKEN_DO_NOT_LEAK";
  try {
    const track = buildSyntheticArenaTrack({
      trackId: "arena_battle_demo",
      targetDistanceMeters: 25,
    });

    // Inline bot verifies environment stripping & opponent privacy inside its isolated OS process.
    const isolationVerifierCode = `
      function step(frame, opponents, _ctx, stepIndex) {
        if (process.env.REKART_HOST_SECRET_CANARY) {
          throw new Error("LEAKED_HOST_ENV");
        }
        if (process.env.REKART_SANDBOX_ISOLATED !== "1") {
          throw new Error("MISSING_SANDBOX_MARKER");
        }
        for (const opp of opponents) {
          if ("nitroSlots" in opp || "driftGauge" in opp || "exceedGauge" in opp || "weights" in opp) {
            throw new Error("LEAKED_PRIVATE_OPPONENT_STATE");
          }
        }
        return stepIndex >= 4 ? (BITS.UP | BITS.EXCEED_X) : BITS.UP;
      }
    `;

    // 4 live cars running in 4 separate OS processes driving real rekart_phys.wasm + demo_kart.json
    const battle = await runBattleMatch({
      runId: "battle_live_4car_001",
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      boardKey: "battle_classic_pool",
      track,
      maxSteps: 140,
      stepDtMs: 16,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      exportKsv: true,
      racers: [
        { racerId: "bot_follower", teamId: "team_a", botSpec: { kind: "builtin", policy: "course_follower" } },
        { racerId: "bot_probe", teamId: "team_b", botSpec: { kind: "builtin", policy: "query_probe" } },
        { racerId: "bot_drift", teamId: "team_c", botSpec: { kind: "builtin", policy: "drift_demo" } },
        { racerId: "bot_inline", teamId: "team_d", botSpec: { kind: "inline", code: isolationVerifierCode } },
      ],
      extraLeakedFieldsForTest: {
        weights: "SHOULD_BE_STRIPPED_BY_WHITELIST_EGRESS",
        observations: [[1, 2, 3]],
        logits: [0.5, 0.5],
        stackTrace: "Error: nope\n    at test:1:1",
      },
    });

    const { egress, diagnostics } = battle;

    // Verify whitelist egress strictly stripped all leaked fields
    assert.deepStrictEqual(Object.keys(egress), [...EGRESS_ALLOWED_KEYS]);
    assert.strictEqual(egress.engineId, "rekart_phys");
    assert.strictEqual(egress.leaderboardId, "rekart_phys:battle_classic_pool");
    assert.strictEqual(egress.engineSha256.length, 64);
    assert.strictEqual("weights" in egress, false);
    assert.strictEqual("observations" in egress, false);
    assert.strictEqual("logits" in egress, false);

    // Verify 4 distinct OS child PIDs (1-Car-1-Sandbox) & real geometry queries executed
    const pids = diagnostics.sandboxes.map((s) => s.stats.pid);
    assert.strictEqual(new Set(pids).size, 4, "all 4 cars must run in distinct OS processes");
    for (const pid of pids) {
      assert.notStrictEqual(pid, process.pid, "car sandbox PID must differ from referee PID");
    }
    assert.ok(diagnostics.sandboxes[0].stats.totalQueries > 0, "course_follower must execute live geometry queries");
    assert.strictEqual(diagnostics.sandboxes[1].stats.totalQueries, 4, "query_probe must execute all 4 geometry queries");

    // All 4 cars finished on real rekart_phys.wasm physics
    assert.strictEqual(egress.standings.length, 4);
    for (const row of egress.standings) {
      assert.strictEqual(row.dnf, false, `expected ${row.racerId} to finish`);
      assert.ok(row.finishTimeMs > 0, `expected positive finishTimeMs for ${row.racerId}`);
      assert.ok(row.distanceMeters >= 25, `expected distance >= 25m for ${row.racerId}, got ${row.distanceMeters}`);
    }

    // Plackett-Luce rating deltas exist and are zero-sum
    assert.strictEqual(egress.ratingDeltas.length, 4);
    const deltaSum = egress.ratingDeltas.reduce((acc, d) => acc + d.delta, 0);
    assert.ok(Math.abs(deltaSum) < 0.01, `Plackett-Luce deltas must be zero-sum (got ${deltaSum})`);

    // Real `.ksv` replay produced from live 4-car `rekart_phys.wasm` run decodes cleanly via parseKsvFile!
    assert.ok(egress.ksvBytes instanceof Uint8Array && egress.ksvBytes.length > 64, "valid .ksv bytes expected");
    const parsedKsv = parseKsvFile(egress.ksvBytes);
    assert.strictEqual(parsedKsv.version, 12);
    assert.strictEqual(parsedKsv.trackId, "arena_battle_demo");
    assert.strictEqual(parsedKsv.racers.length, 4, "KSV must contain all 4 live racers");
    assert.strictEqual(parsedKsv.players.length, 4);
    assert.strictEqual(parsedKsv.headerPlayerHash, computeKsvHeaderHash(parsedKsv.players));
    assert.strictEqual(parsedKsv.dataIntegrityHash, computeKsvDataHash(parsedKsv.racers));
    for (let i = 0; i < 4; i += 1) {
      const stamps = parsedKsv.racers[i].stamps;
      assert.ok(stamps.length >= 80, `racer ${i} expected >= 80 KSV stamps (incl. 70-tick countdown), got ${stamps.length}`);
      assert.strictEqual(stamps[0].tick, 0, "first KSV stamp must start at tick 0");
      assert.strictEqual(stamps[69].tick, 69, "KSV export must pad 7000ms (70-tick) pre-GO countdown");
      assert.strictEqual(stamps[69].status, 0, "pre-GO countdown ticks must stay idle (status=0)");
      assert.strictEqual(stamps[69].xRaw, stamps[0].xRaw, "kart must stay stationary throughout pre-GO countdown");
      assert.strictEqual(stamps[70].tick, 70, "tick 70 (7000ms) is exact GO");
      const pStart = stamps[0].position;
      const pEnd = stamps[stamps.length - 1].position;
      const travel = Math.hypot(pEnd[0] - pStart[0], pEnd[1] - pStart[1], pEnd[2] - pStart[2]);
      assert.ok(travel >= 20, `racer ${i} KSV trajectory must reflect live physics motion (got ${travel.toFixed(2)}m)`);
    }
    assert.strictEqual(parsedKsv.regionCode, 0x002f, "KSV export must use allowed regionCode 0x002f");
    for (const p of parsedKsv.players) {
      assert.ok(p.characterItemId >= 1, `characterItemId must be >= 1, got ${p.characterItemId}`);
      assert.ok(p.paintItemId >= 1, `paintItemId must be >= 1, got ${p.paintItemId}`);
      assert.ok(p.kartItemId >= 1, `kartItemId must be >= 1, got ${p.kartItemId}`);
    }

    // Hostile worker isolation tests inside a live match (must kill ONLY hostile car; healthy car finishes!)
    const nonTimeoutIpcLimitMs = process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 250 : 50;
    const hostileAttacks = [
      { attack: "infinite_loop", expectedCode: "STEP_TIMEOUT", stepTimeoutMs: 8, firstStepTimeoutMs: 12 },
      { attack: "oversized_ipc", expectedCode: "OVERSIZED_IPC", stepTimeoutMs: nonTimeoutIpcLimitMs, firstStepTimeoutMs: nonTimeoutIpcLimitMs },
      { attack: "malformed_ipc", expectedCode: "MALFORMED_IPC", stepTimeoutMs: nonTimeoutIpcLimitMs, firstStepTimeoutMs: nonTimeoutIpcLimitMs },
      { attack: "invalid_mask", expectedCode: "INVALID_ACTION_MASK", stepTimeoutMs: nonTimeoutIpcLimitMs, firstStepTimeoutMs: nonTimeoutIpcLimitMs },
      { attack: "extra_action_fields", expectedCode: "INVALID_ACTION_PAYLOAD", stepTimeoutMs: nonTimeoutIpcLimitMs, firstStepTimeoutMs: nonTimeoutIpcLimitMs },
      { attack: "forbidden_query", expectedCode: "FORBIDDEN_QUERY", stepTimeoutMs: nonTimeoutIpcLimitMs, firstStepTimeoutMs: nonTimeoutIpcLimitMs },
    ];

    for (const h of hostileAttacks) {
      const res = await runBattleMatch({
        runId: `hostile_${h.attack}`,
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        boardKey: "battle_security_check",
        track: buildSyntheticArenaTrack({ trackId: `sec_${h.attack}`, targetDistanceMeters: 15 }),
        maxSteps: 100,
        stepDtMs: 16,
        stepTimeoutMs: CI_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
        exportKsv: true,
        racers: [
          { racerId: "healthy_car", teamId: "team_good", botSpec: { kind: "builtin", policy: "straight" } },
          {
            racerId: `hostile_${h.attack}`,
            teamId: "team_evil",
            stepTimeoutMs: h.stepTimeoutMs,
            firstStepTimeoutMs: h.firstStepTimeoutMs,
            botSpec: { kind: "hostile", attack: h.attack, triggerStep: 1 },
          },
        ],
      });

      const goodRow = res.egress.standings.find((s) => s.teamId === "team_good");
      const evilRow = res.egress.standings.find((s) => s.teamId === "team_evil");
      const evilDiag = res.diagnostics.sandboxes.find((s) => s.teamId === "team_evil");
      assert.strictEqual(goodRow.dnf, false, `healthy car must survive hostile ${h.attack}`);
      assert.strictEqual(goodRow.rank, 1);
      assert.strictEqual(evilRow.dnf, true, `hostile ${h.attack} must be DNF`);
      assert.strictEqual(evilDiag.disqualified, true);
      assert.strictEqual(
        evilDiag.violation.code,
        h.expectedCode,
        `expected violation ${h.expectedCode} for ${h.attack}, got ${evilDiag.violation.code}`
      );
    }

    // Direct single-sandbox strict 8ms timeout check on infinite loop + temp dir cleanup
    const rogue = await createCarSandbox({
      carId: "rogue_loop",
      slotIndex: 0,
      botSpec: { kind: "hostile", attack: "infinite_loop", triggerStep: 0 },
      stepTimeoutMs: 8,
    });
    const rogueDir = rogue.sandboxDir;
    await assert.rejects(
      () => rogue.step({ position: [0, 0, 0], orientation: [1, 0, 0, 0], velocity: [0, 0, 0] }),
      (err) => err && err.code === "STEP_TIMEOUT"
    );
    assert.strictEqual(rogue.alive, false);
    await rogue.close();
    assert.strictEqual(fs.existsSync(rogueDir), false, "sandbox temp cwd must be purged on close");

    // Live 8-car battle across 8 distinct OS sandboxes + 8-racer KSV export & roundtrip
    const battle8 = await runBattleMatch({
      runId: "battle_live_8car_001",
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      boardKey: "battle_highway_8ai",
      track: buildSyntheticArenaTrack({ trackId: "arena_8ai_demo", targetDistanceMeters: 15 }),
      maxSteps: 100,
      stepDtMs: 16,
      stepTimeoutMs: 150,
      firstStepTimeoutMs: 400,
      exportKsv: true,
      racers: Array.from({ length: 8 }, (_, idx) => ({
        racerId: `ai_car_${idx + 1}`,
        teamId: `team_8ai_${idx + 1}`,
        botSpec: { kind: "builtin", policy: idx % 2 === 0 ? "straight" : "steer_left" },
      })),
    });
    const pids8 = battle8.diagnostics.sandboxes.map((s) => s.stats.pid);
    assert.strictEqual(new Set(pids8).size, 8, "all 8 battle cars must run in 8 distinct OS processes");
    const parsed8 = parseKsvFile(battle8.egress.ksvBytes);
    assert.strictEqual(parsed8.racers.length, 8, "8-car KSV must decode all 8 racers");

    console.log(
      `  [3/10] PASS 1-Car-1-Sandbox live 4-car & 8-car rekart_phys.wasm battles + 6 hostile worker attack kills (incl. 8ms timeout SIGKILL)`
    );
    console.log(
      `  [4/10] PASS Real .ksv replay export & parseKsvFile roundtrip (4-car=${egress.ksvBytes.length}B, 8-car=${battle8.egress.ksvBytes.length}B, v${parsedKsv.version})`
    );
  } finally {
    delete process.env.REKART_HOST_SECRET_CANARY;
  }
}

async function testHardestFirstFailFastTimeTrial() {
  // Supply tracks in ascending difficulty order; scheduler MUST re-order hardest-first!
  const tracks = [
    buildSyntheticArenaTrack({
      trackId: "track_easy",
      historicalDnfRate: 0.05,
      targetDistanceMeters: 12,
    }),
    buildSyntheticArenaTrack({
      trackId: "track_medium",
      historicalDnfRate: 0.38,
      targetDistanceMeters: 16,
    }),
    buildSyntheticArenaTrack({
      trackId: "track_hardest",
      historicalDnfRate: 0.89,
      targetDistanceMeters: 250, // unreachable in maxSteps=30 -> guaranteed DNF
    }),
  ];

  const sortedIds = sortTracksHardestFirst(tracks).map((t) => t.trackId);
  assert.deepStrictEqual(sortedIds, ["track_hardest", "track_medium", "track_easy"]);

  // Fail-Fast on track #1 (hardest): remaining 2 tracks MUST NOT be evaluated
  const failRun = await runTimeTrialEvent({
    runId: "tt_failfast_001",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "classic_tt",
    tracks,
    maxSteps: 30,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    racer: { racerId: "tt_bot", teamId: "team_tt", botSpec: { kind: "builtin", policy: "straight" } },
  });

  assert.strictEqual(failRun.schedule.passed, false);
  assert.strictEqual(failRun.schedule.failedTrackId, "track_hardest");
  assert.deepStrictEqual(failRun.schedule.evaluatedTrackIds, ["track_hardest"]);
  assert.deepStrictEqual(failRun.schedule.skippedTrackIds, ["track_medium", "track_easy"]);
  assert.strictEqual(failRun.schedule.totalTimeMs, null);
  assert.strictEqual(failRun.egress.standings[0].dnf, true);
  assert.strictEqual(failRun.egress.finishTimesMs.track_hardest, null);
  assert.strictEqual("track_medium" in failRun.egress.finishTimesMs, false);
  assert.strictEqual("track_easy" in failRun.egress.finishTimesMs, false);

  // Passing multi-track TT verifies hardest-first ordering & summed totalTimeMs
  const passTracks = [
    buildSyntheticArenaTrack({ trackId: "tt_easy_pass", historicalDnfRate: 0.1, targetDistanceMeters: 10 }),
    buildSyntheticArenaTrack({ trackId: "tt_hard_pass", historicalDnfRate: 0.72, targetDistanceMeters: 14 }),
  ];
  const passRun = await runTimeTrialEvent({
    runId: "tt_pass_002",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "classic_tt",
    tracks: passTracks,
    maxSteps: 220,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    racer: { racerId: "tt_bot", teamId: "team_tt", botSpec: { kind: "builtin", policy: "straight" } },
  });

  assert.strictEqual(passRun.schedule.passed, true);
  assert.deepStrictEqual(passRun.schedule.evaluatedTrackIds, ["tt_hard_pass", "tt_easy_pass"]);
  assert.deepStrictEqual(passRun.schedule.skippedTrackIds, []);
  const sumMs =
    passRun.egress.finishTimesMs.tt_hard_pass + passRun.egress.finishTimesMs.tt_easy_pass;
  assert.strictEqual(passRun.schedule.totalTimeMs, sumMs);
  assert.strictEqual(passRun.egress.standings[0].finishTimeMs, sumMs);

  console.log(
    `  [5/10] PASS Hardest-First Fail-Fast TT (aborted on track #1 "${failRun.schedule.failedTrackId}", skipped ${failRun.schedule.skippedTrackIds.length} tracks; 2-track pass=${sumMs}ms)`
  );
}

async function testQuotaGovernanceRotationAndEngineIsolation() {
  let fakeNowMs = Date.parse("2026-12-09T04:00:00.000Z");
  const ledger = createQuotaLedger({
    bannedKartIds: ["banned_proto_999"],
    getNowMs: () => fakeNowMs,
  });

  assert.strictEqual(DAILY_COMPUTE_POINTS, 100);
  assert.deepStrictEqual(SUBMISSION_POINT_COSTS, {
    single_tt: 1,
    weekly_tt: 2,
    classic_tt: 5,
    hard_tt: 5,
    popular_tt: 5,
    all_tt: 20,
    battle_single: 5,
    battle_classic: 5,
    battle_hard: 5,
    battle_popular: 5,
    battle_update: 5,
  });

  // No GitHub account-age restriction by default (0-day account registers immediately)
  const regNewbie = ledger.registerTeam({
    teamId: "team_newbie",
    githubUserId: "gh_new_1",
    githubLogin: "freshdev",
    accountAgeDays: 0,
  });
  assert.strictEqual(regNewbie.teamId, "team_newbie");

  // Optional non-zero minAccountAgeDays override still works if configured explicitly
  const gatedLedger = createQuotaLedger({ minAccountAgeDays: 30 });
  assert.throws(
    () =>
      gatedLedger.registerTeam({
        teamId: "team_gated",
        githubUserId: "gh_gated_1",
        githubLogin: "freshdev2",
        accountAgeDays: 12,
      }),
    (err) => err && err.code === "GITHUB_ACCOUNT_TOO_NEW"
  );
  gatedLedger.approveManualWhitelist("gh_gated_1", "verified");
  assert.strictEqual(
    gatedLedger.registerTeam({
      teamId: "team_gated",
      githubUserId: "gh_gated_1",
      githubLogin: "freshdev2",
      accountAgeDays: 12,
    }).teamId,
    "team_gated"
  );

  // Standard account registration
  ledger.registerTeam({
    teamId: "team_alpha",
    githubUserId: "gh_1001",
    githubLogin: "alice",
  });

  // Strict 1-user = 1-team gate (cannot create second team or join another team)
  assert.throws(
    () =>
      ledger.registerTeam({
        teamId: "team_duplicate",
        githubUserId: "gh_1001",
        githubLogin: "alice",
        accountAgeDays: 45,
      }),
    (err) => err && err.code === "ONE_ACCOUNT_ONE_TEAM"
  );
  assert.throws(
    () =>
      ledger.addTeamMember({
        teamId: "team_newbie",
        githubUserId: "gh_1001",
        githubLogin: "alice",
        accountAgeDays: 45,
      }),
    (err) => err && err.code === "ONE_ACCOUNT_ONE_TEAM"
  );

  // Daily 100 compute points consumption (1 + 5 + 15 + 5 = 26 -> 74 left)
  const meas = sha256Hex("rekart-judge-v2");
  const enclave = createTeeEnclave({ measurementSha256: meas });
  const nonce = "quota-test-nonce-1234";
  const report = enclave.getAttestationReport({ nonce });
  const env1 = encryptSubmissionEnvelope(Buffer.from("payload_v1"), report, {
    expectedMeasurementSha256: meas,
    expectedNonce: nonce,
    trustedRootPublicKeyPem: enclave.rootPublicKeyPem,
  });
  const env2 = encryptSubmissionEnvelope(Buffer.from("payload_v2"), report, {
    expectedMeasurementSha256: meas,
    expectedNonce: nonce,
    trustedRootPublicKeyPem: enclave.rootPublicKeyPem,
  });

  // Banned kart rejected without deducting points
  assert.throws(
    () =>
      ledger.recordEncryptedSubmission({
        teamId: "team_alpha",
        submissionId: "sub_banned",
        mode: "single_tt",
        engineId: "rekart_phys",
        leaderboardId: "rekart_phys:single_tt",
        kartId: "banned_proto_999",
        envelope: env1,
      }),
    (err) => err && err.code === "BANNED_KART"
  );
  assert.strictEqual(ledger.getQuotaStatus("team_alpha").remaining, 100);

  // Plaintext submission rejected
  assert.throws(
    () =>
      ledger.recordEncryptedSubmission({
        teamId: "team_alpha",
        submissionId: "sub_plain",
        mode: "single_tt",
        engineId: "rekart_phys",
        leaderboardId: "rekart_phys:single_tt",
        kartId: "demo_kart",
        envelope: { weights: "plaintext" },
      }),
    (err) => err && err.code === "PLAINTEXT_SUBMISSION_FORBIDDEN"
  );

  // Record 1/5/15/5 encrypted submissions
  ledger.recordEncryptedSubmission({
    teamId: "team_alpha",
    submissionId: "sub_single",
    mode: "single_tt",
    engineId: "rekart_phys",
    leaderboardId: "rekart_phys:single_tt",
    envelope: env1,
  });
  ledger.recordEncryptedSubmission({
    teamId: "team_alpha",
    submissionId: "sub_classic",
    mode: "classic_tt",
    engineId: "rekart_phys",
    leaderboardId: "rekart_phys:classic_tt",
    envelope: env1,
  });
  ledger.recordEncryptedSubmission({
    teamId: "team_alpha",
    submissionId: "sub_all",
    mode: "all_tt",
    engineId: "rekart_phys",
    leaderboardId: "rekart_phys:all_tt",
    envelope: env1,
  });
  const b1 = ledger.recordEncryptedSubmission({
    teamId: "team_alpha",
    submissionId: "sub_battle_v1",
    mode: "battle_update",
    engineId: "rekart_phys",
    leaderboardId: "rekart_phys:battle_classic_pool",
    envelope: env1,
  });
  assert.strictEqual(b1.replacedActiveSubmissionId, null);
  assert.strictEqual(ledger.getQuotaStatus("team_alpha").spent, 31);
  assert.strictEqual(ledger.getQuotaStatus("team_alpha").remaining, 69);

  // Updating active battle model replaces v1 (strictly 1 active battle model/team/board)
  const b2 = ledger.recordEncryptedSubmission({
    teamId: "team_alpha",
    submissionId: "sub_battle_v2",
    mode: "battle_update",
    engineId: "rekart_phys",
    leaderboardId: "rekart_phys:battle_classic_pool",
    envelope: env2,
  });
  assert.strictEqual(b2.replacedActiveSubmissionId, "sub_battle_v1");
  assert.strictEqual(
    ledger.getActiveBattleModel("team_alpha", "rekart_phys:battle_classic_pool").submissionId,
    "sub_battle_v2"
  );
  assert.strictEqual(ledger.getQuotaStatus("team_alpha").remaining, 64);

  // Drain remaining 64 points: 3*20 (60) + 4*1 (4) = 64 -> 0 remaining
  for (let i = 0; i < 3; i += 1) ledger.consumePoints("team_alpha", "all_tt");
  for (let i = 0; i < 4; i += 1) ledger.consumePoints("team_alpha", "single_tt");
  assert.strictEqual(ledger.getQuotaStatus("team_alpha").remaining, 0);

  // Exhaustion rejection
  assert.throws(
    () => ledger.consumePoints("team_alpha", "single_tt"),
    (err) => err && err.code === "QUOTA_EXCEEDED"
  );

  // Daily UTC reset restores full 100 points
  fakeNowMs += 24 * 60 * 60 * 1000;
  assert.strictEqual(ledger.getQuotaStatus("team_alpha").remaining, 100);
  ledger.consumePoints("team_alpha", "single_tt");
  assert.strictEqual(ledger.getQuotaStatus("team_alpha").remaining, 99);

  // One-click irreversible ciphertext purge
  assert.strictEqual(ledger.getTeamSubmissions("team_alpha").length, 5);
  const purgeReceipt = ledger.purgeTeamSubmissions("team_alpha");
  assert.strictEqual(purgeReceipt.irreversible, true);
  assert.strictEqual(purgeReceipt.purgedCount, 5);
  assert.ok(purgeReceipt.purgedBytes > 0);
  assert.strictEqual(purgeReceipt.clearedBattleSlots, 1);
  assert.deepStrictEqual(ledger.getTeamSubmissions("team_alpha"), []);
  assert.strictEqual(ledger.getActiveBattleModel("team_alpha", "rekart_phys:battle_classic_pool"), null);
  enclave.destroy();

  // Symmetric 8-slot rotation (exact Latin square: every team in every slot 1..8 once)
  const eightTeams = Array.from({ length: 8 }, (_, i) => ({
    teamId: `team_${i + 1}`,
    racerId: `bot_${i + 1}`,
  }));
  const schedule8 = buildSymmetricGridRotations(eightTeams);
  assert.strictEqual(schedule8.length, 8);
  const slotCounts = new Map(eightTeams.map((t) => [t.teamId, new Array(8).fill(0)]));
  for (const round of schedule8) {
    assert.strictEqual(round.slots.length, 8);
    for (let s = 0; s < 8; s += 1) {
      assert.strictEqual(round.slots[s].slotIndex, s);
      assert.strictEqual(round.slots[s].gridNumber, s + 1);
      slotCounts.get(round.slots[s].racer.teamId)[s] += 1;
    }
  }
  for (const [teamId, counts] of slotCounts.entries()) {
    assert.deepStrictEqual(
      counts,
      [1, 1, 1, 1, 1, 1, 1, 1],
      `${teamId} must occupy every grid slot 1..8 exactly once`
    );
  }

  // Plackett-Luce 8-car rating properties (zero-sum, rank-monotonic, upset bonus)
  const plEqual = updatePlackettLuceRatings(
    eightTeams.map((t, i) => ({
      teamId: t.teamId,
      rank: i + 1,
      rating: 1500,
      engineId: "rekart_phys",
    })),
    { engineId: "rekart_phys" }
  );
  const plSum = plEqual.reduce((a, b) => a + b.delta, 0);
  assert.ok(Math.abs(plSum) < 0.01, `8-car Plackett-Luce must be zero-sum (got ${plSum})`);
  for (let i = 0; i < 7; i += 1) {
    assert.ok(plEqual[i].delta > plEqual[i + 1].delta, "Plackett-Luce must be strictly rank-monotonic");
  }
  const plUpset = updatePlackettLuceRatings(
    [
      { teamId: "underdog", rank: 1, rating: 1300, engineId: "rekart_phys" },
      { teamId: "favorite", rank: 2, rating: 1700, engineId: "rekart_phys" },
    ],
    { engineId: "rekart_phys" }
  );
  const plExpected = updatePlackettLuceRatings(
    [
      { teamId: "favorite", rank: 1, rating: 1700, engineId: "rekart_phys" },
      { teamId: "underdog", rank: 2, rating: 1300, engineId: "rekart_phys" },
    ],
    { engineId: "rekart_phys" }
  );
  assert.ok(plUpset[0].delta > plExpected[0].delta * 3, "upset win must grant much larger rating gain");

  // Strict `rekart_phys` vs `kartsim` leaderboard isolation (`assertSameEngineLeaderboard`)
  assert.strictEqual(
    resolveArenaLeaderboardId("rekart_phys", "battle_classic_pool"),
    "rekart_phys:battle_classic_pool"
  );
  assert.strictEqual(
    resolveArenaLeaderboardId("kartsim", "battle_classic_pool"),
    "kartsim:battle_classic_pool"
  );
  assert.throws(
    () => assertSameEngineLeaderboard({ engineId: "rekart_phys" }, { engineId: "kartsim" }),
    /Cross-engine leaderboard comparison forbidden/
  );
  assert.throws(
    () =>
      updatePlackettLuceRatings([
        { teamId: "a", rank: 1, rating: 1500, engineId: "rekart_phys" },
        { teamId: "b", rank: 2, rating: 1500, engineId: "kartsim" },
      ]),
    /Cross-engine leaderboard comparison forbidden/
  );

  // Live Option A BYOE secondary `kartsim` engine run via race-runner + strict engine binding
  const mockKartSimSha = sha256Hex("kartsim-byoe-engine-v1");
  const mockKartSimModule = {
    engineSha256: mockKartSimSha,
    quatOrder: "wxyz",
    async createSession() {
      let pos = [0, 0, 0];
      let timeMs = 0;
      return {
        loadTrack() {},
        loadKart() {},
        reset(pose) {
          pos = [...pose.position];
          timeMs = 0;
          return { timeMs, position: pos, orientation: [1, 0, 0, 0], velocity: [0, 0, 0], grounded: true };
        },
        step(dtMs, ctrl) {
          timeMs += dtMs;
          const dz = ctrl.up ? 2.0 : 0; // Y-up +Z corresponds to Z-up -Y forward
          pos = [pos[0], pos[1], pos[2] + dz];
          return {
            timeMs,
            position: pos,
            orientation: [1, 0, 0, 0],
            velocity: [0, 0, dz / (dtMs / 1000)],
            forwardSpeed: ctrl.up ? 62.5 : 0,
            speedKmh: ctrl.up ? 225 : 0,
            grounded: true,
          };
        },
        dispose() {},
      };
    },
  };

  const ksMatch = await runBattleMatch({
    runId: "kartsim_iso_001",
    engineId: ARENA_ENGINE_IDS.SECONDARY,
    boardKey: "single_tt_highway",
    track: buildSyntheticArenaTrack({ trackId: "highway_demo", targetDistanceMeters: 10 }),
    maxSteps: 40,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    kartsimModule: mockKartSimModule,
    racers: [
      { racerId: "ks_bot_1", teamId: "team_ks_1", engineId: "kartsim", botSpec: { kind: "builtin", policy: "straight" } },
    ],
  });
  assert.strictEqual(ksMatch.egress.engineId, "kartsim");
  assert.strictEqual(ksMatch.egress.engineSha256, mockKartSimSha);
  assert.strictEqual(ksMatch.egress.leaderboardId, "kartsim:single_tt_highway");
  assert.strictEqual(ksMatch.egress.standings[0].dnf, false);

  // Mixing a rekart_phys racer into a kartsim match MUST fail closed!
  await assert.rejects(
    () =>
      runBattleMatch({
        runId: "mixed_forbidden",
        engineId: ARENA_ENGINE_IDS.SECONDARY,
        boardKey: "single_tt_highway",
        kartsimModule: mockKartSimModule,
        racers: [{ racerId: "rp_bot", teamId: "team_rp", engineId: "rekart_phys" }],
      }),
    /Cross-engine leaderboard comparison forbidden/
  );

  console.log(
    "  [6/10] PASS Quota ledger (100pts 1/5/20/5 + reset + GitHub 30d/1-user-1-team + purge), 8-slot rotation, Plackett-Luce & rekart_phys/kartsim isolation"
  );
}

async function testLiveRekartPhysCollisionAndDraftLockstep() {
  // Neutral default driverId check (no legacy character ID leaks)
  const sampleGhost = buildGhostRecordFromFrames({
    trackId: "arena_floor",
    frames: [
      { timeMs: 0, position: [0, 120, 0.25], orientation: [1, 0, 0, 0], velocity: [0, 0, 0], speedKmh: 0, grounded: true },
      { timeMs: 16, position: [0, 119, 0.25], orientation: [1, 0, 0, 0], velocity: [0, -10, 0], speedKmh: 36, grounded: true },
    ],
    masks: [0, 1],
  });
  assert.strictEqual(sampleGhost.driverId, "demo_driver");
  assert.strictEqual(sampleGhost.officialColorId, 1, "default officialColorId should be 1 for KSV compatibility");
  assert.strictEqual(sampleGhost.ksvMeta.coordinateSpace, "raw-ksv");

  // Web-mirrored BYOA trackTransform MUST be inverted back to native KTRK world coordinates on KSV export
  // (regression for smoke-forest-r02 writing Web [-200.4, -289.9, 0] instead of native [738.85, 338.69, 60.40]).
  const forestTf = {
    centerX: 538.4914265,
    centerY: 628.61585,
    groundZ: 60.39529,
    mirrorX: true,
  };
  assert.strictEqual(hasNonIdentityTrackTransform(forestTf), true);
  assert.strictEqual(hasNonIdentityTrackTransform({ centerX: 0, centerY: 0, groundZ: 0, mirrorX: false }), false);
  const forestWebGhost = buildGhostRecordFromFrames({
    trackId: "forest_R02",
    kartId: "unmapped_custom_kart",
    frames: [
      { timeMs: 0, position: [-200.3616, -289.93, 0], orientation: [0.016574, 0, 0, 0.999863], velocity: [0, 0, 0], speedKmh: 0, grounded: true },
      { timeMs: 200, position: [-199.5, -285.0, 0.2], orientation: [0.04, 0, 0, 0.9992], velocity: [4, 24, 1], speedKmh: 87, grounded: true },
      { timeMs: 400, position: [-198.0, -278.0, 0.5], orientation: [0.06, 0, 0, 0.9982], velocity: [7, 35, 1.5], speedKmh: 128, grounded: true },
    ],
    masks: [0, 1, 1],
    trackTransform: forestTf,
    riderName: "forest-compat-test",
  });
  assert.strictEqual(forestWebGhost.ksvMeta.coordinateSpace, "web-track");
  const forestKsv = exportRaceToKsv([forestWebGhost], {
    trackId: "forest_R02",
    trackTransform: forestTf,
    playerNames: ["forest-compat-test"],
  });
  assert.strictEqual(forestKsv.countdownMs, 7000, "exportRaceToKsv must default to 7000ms pre-GO countdown");
  const forestParsed = parseKsvFile(forestKsv.bytes);
  assert.strictEqual(forestParsed.regionCode, 0x002f);
  assert.strictEqual(forestParsed.bestTimeMs, 400, "bestTimeMs must reflect race duration excluding countdown");
  assert.strictEqual(forestParsed.players[0].characterItemId, 1);
  assert.strictEqual(forestParsed.players[0].paintItemId, 1);
  assert.strictEqual(forestParsed.players[0].characterColorItemId, 1);
  assert.strictEqual(forestParsed.players[0].kartItemId, 1336, "unknown kartId must fall back to valid non-zero kartItemId (1336)");
  const fStamps = forestParsed.racers[0].stamps;
  assert.strictEqual(fStamps[0].tick, 0);
  assert.strictEqual(fStamps[69].tick, 69);
  assert.strictEqual(fStamps[69].status, 0);
  assert.strictEqual(fStamps[70].tick, 70);
  // Native forest_R02 start grid is [738.85, 338.69, 60.40], orientation qz < -0.99 (mirrorX conjugated)
  assert.ok(Math.abs(fStamps[0].position[0] - 738.85) < 0.2, `expected native X ~738.85, got ${fStamps[0].position[0]}`);
  assert.ok(Math.abs(fStamps[0].position[1] - 338.69) < 0.2, `expected native Y ~338.69, got ${fStamps[0].position[1]}`);
  assert.ok(Math.abs(fStamps[0].position[2] - 60.40) < 0.2, `expected native Z ~60.40, got ${fStamps[0].position[2]}`);
  assert.ok(fStamps[0].orientation[3] < -0.99, `mirrorX orientation must conjugate qz to negative, got ${fStamps[0].orientation}`);
  assert.strictEqual(fStamps[69].xRaw, fStamps[0].xRaw);
  assert.strictEqual(fStamps[69].yRaw, fStamps[0].yRaw);
  assert.strictEqual(fStamps[69].zRaw, fStamps[0].zRaw);
  assert.ok(fStamps[72].position[1] > fStamps[70].position[1] + 2.0, "post-GO frames must advance along native track");

  // Identity/native trackTransform and non-finite transforms must keep coordinates untouched
  assert.strictEqual(hasNonIdentityTrackTransform({ centerX: Infinity, centerY: 0, groundZ: 0, mirrorX: false }), false);
  const nativeIdentityGhost = buildGhostRecordFromFrames({
    trackId: "forest_R02",
    frames: [
      { timeMs: 0, position: [738.85, 338.69, 60.4], orientation: [-0.0166, 0, 0, 0.9999], velocity: [0, 0, 0], speedKmh: 0, grounded: true },
      { timeMs: 200, position: [738.0, 343.6, 60.6], orientation: [-0.02, 0, 0, 0.9998], velocity: [-4, 24, 1], speedKmh: 87, grounded: true },
    ],
    masks: [0, 1],
    trackTransform: { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false },
  });
  assert.strictEqual(nativeIdentityGhost.ksvMeta.coordinateSpace, "raw-ksv");
  const nativeKsv = parseKsvFile(exportRaceToKsv([nativeIdentityGhost], { trackId: "forest_R02" }).bytes);
  assert.ok(Math.abs(nativeKsv.racers[0].stamps[0].position[0] - 738.85) < 0.2);
  assert.ok(Math.abs(nativeKsv.racers[0].stamps[0].position[2] - 60.40) < 0.2);

  // Non-mirrored shifted trackTransform (explicit mirrorX:false AND omitted mirrorX) must translate +centerX
  // without flipping X sign or conjugating quaternion!
  for (const tfVariant of [
    { centerX: 500, centerY: 600, groundZ: 60, mirrorX: false },
    { centerX: 500, centerY: 600, groundZ: 60 },
  ]) {
    const noMirrorGhost = buildGhostRecordFromFrames({
      trackId: "forest_R02",
      frames: [
        { timeMs: 0, position: [200.0, -250.0, 0.4], orientation: [0.02, 0, 0, 0.9998], velocity: [0, 0, 0], speedKmh: 0, grounded: true },
        { timeMs: 200, position: [204.0, -245.0, 0.6], orientation: [0.05, 0, 0, 0.9987], velocity: [20, 25, 1], speedKmh: 115, grounded: true },
      ],
      masks: [0, 1],
      trackTransform: tfVariant,
    });
    const nmKsv = parseKsvFile(exportRaceToKsv([noMirrorGhost], { trackId: "forest_R02", trackTransform: tfVariant }).bytes);
    const nmSt0 = nmKsv.racers[0].stamps[0];
    assert.ok(Math.abs(nmSt0.position[0] - 700.0) < 0.2, `non-mirrored X must add +centerX (got ${nmSt0.position[0]})`);
    assert.ok(Math.abs(nmSt0.position[1] - 350.0) < 0.2, `non-mirrored Y must add +centerY (got ${nmSt0.position[1]})`);
    assert.ok(Math.abs(nmSt0.position[2] - 60.4) < 0.2, `non-mirrored Z must add +groundZ (got ${nmSt0.position[2]})`);
    assert.ok(nmSt0.orientation[3] > 0.99, `non-mirrored orientation must keep positive qz (got ${nmSt0.orientation})`);
  }

  // Untrimmed KSV tape (`countdownTrimmedMs === 0`) must NOT be double-padded by exportRaceToKsv
  const untrimmedGhost = {
    ...forestWebGhost,
    ksvMeta: { ...forestWebGhost.ksvMeta, countdownTrimmedMs: 0 },
  };
  const untrimmedRes = exportRaceToKsv([untrimmedGhost], { trackId: "forest_R02", trackTransform: forestTf });
  assert.strictEqual(untrimmedRes.countdownMs, 0, "exportRaceToKsv must not double-pad untrimmed KSVs");

  // Multi-car Arena KSV export must resolve exact official kartItemId & characterItemId
  // even when KART_CATALOG_TUPLES is empty (public / Docker / Confidential TEE container)
  {
    const { KART_CATALOG_TUPLES } = await import("../../WebClient/public/engine/catalog-metadata.js");
    const savedWk = KART_CATALOG_TUPLES.whiteknightxun;
    try {
      delete KART_CATALOG_TUPLES.whiteknightxun;
      const battleGhosts = [
        buildGhostRecordFromFrames({
          trackId: "village_R01",
          kartId: "whiteknightxun",
          driverId: "kephi",
          officialColorId: 2,
          frames: [
            { timeMs: 0, position: [143.6, 520.7, 26.85], orientation: [0, 0, 0, 1], velocity: [0, 0, 0], speedKmh: 0, grounded: true },
            { timeMs: 300, position: [143.6, 530.0, 26.85], orientation: [0, 0, 0, 1], velocity: [0, 30, 0], speedKmh: 108, grounded: true },
          ],
          masks: [0, 1],
          riderName: "Rollerlau",
        }),
        buildGhostRecordFromFrames({
          trackId: "village_R01",
          kartId: "whiteKnightXUN",
          driverId: "marid",
          officialColorId: 19,
          frames: [
            { timeMs: 0, position: [145.6, 520.7, 26.85], orientation: [0, 0, 0, 1], velocity: [0, 0, 0], speedKmh: 0, grounded: true },
            { timeMs: 300, position: [145.6, 531.0, 26.85], orientation: [0, 0, 0, 1], velocity: [0, 32, 0], speedKmh: 115, grounded: true },
          ],
          masks: [0, 1],
          riderName: "apenix",
        }),
      ];
      const bEnc = exportRaceToKsv(battleGhosts, { trackId: "village_R01", playerNames: ["Rollerlau", "apenix"] });
      const bParsed = parseKsvFile(bEnc.bytes);
      assert.deepStrictEqual(bParsed.modeBytes, [0xff, 1], "battle KSV must use SpeedIndividual (1)");
      assert.deepStrictEqual(bParsed.players.map((p) => p.characterItemId), [5, 6], "kephi=5 & marid=6 must resolve without character-colors.json");
      assert.deepStrictEqual(bParsed.players.map((p) => p.kartItemId), [1636, 1636], "whiteknightxun=1636 must resolve even with empty KART_CATALOG_TUPLES");
      assert.deepStrictEqual(bParsed.players.map((p) => p.paintItemId), [2, 19]);
      assert.deepStrictEqual(bParsed.players.map((p) => p.flagsBytes), [[0, 0], [1, 0]]);
    } finally {
      if (savedWk !== undefined) KART_CATALOG_TUPLES.whiteknightxun = savedWk;
      else delete KART_CATALOG_TUPLES.whiteknightxun;
    }
  }

  // 1. Live 2-car converging side-swipe collision vs isolated solo run
  const collideTrack = buildSyntheticArenaTrack({
    trackId: "arena_collision_lab",
    targetDistanceMeters: 500,
  });

  const soloBaseline = await runBattleMatch({
    runId: "collision_solo_baseline",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "collision_verify",
    track: collideTrack,
    maxSteps: 72,
    stepDtMs: 16,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racers: [
      {
        racerId: "car_a",
        teamId: "team_a",
        slotIndex: 0,
        botSpec: { kind: "builtin", policy: "steer_right", params: { turnAfterStep: 2 } },
      },
    ],
  });

  const twoCarCollide = await runBattleMatch({
    runId: "collision_live_2car",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "collision_verify",
    track: collideTrack,
    maxSteps: 72,
    stepDtMs: 16,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: true,
    racers: [
      {
        racerId: "car_a",
        teamId: "team_a",
        slotIndex: 0,
        botSpec: { kind: "builtin", policy: "steer_right", params: { turnAfterStep: 2 } },
      },
      {
        racerId: "car_b",
        teamId: "team_b",
        slotIndex: 1,
        botSpec: { kind: "builtin", policy: "steer_left", params: { turnAfterStep: 2 } },
      },
    ],
  });

  assert.strictEqual(twoCarCollide.diagnostics.multiplayerPhysicsActive, true);
  assert.ok(
    twoCarCollide.diagnostics.collisionEvents > 0,
    `expected live rekart_phys collisionEvents > 0, got ${twoCarCollide.diagnostics.collisionEvents}`
  );
  const soloCarA = soloBaseline.diagnostics.sandboxes[0];
  const battleCarA = twoCarCollide.diagnostics.sandboxes[0];
  const battleCarB = twoCarCollide.diagnostics.sandboxes[1];
  assert.ok(battleCarA.collisionCount > 0, "car_a must receive live collision impulse");
  assert.ok(battleCarB.collisionCount > 0, "car_b must receive live collision impulse");

  const lateralDeflectionM = Math.abs(battleCarA.finalPosition[0] - soloCarA.finalPosition[0]);
  const velocityDeflectionMps = Math.hypot(
    battleCarA.finalVelocity[0] - soloCarA.finalVelocity[0],
    battleCarA.finalVelocity[1] - soloCarA.finalVelocity[1],
    battleCarA.finalVelocity[2] - soloCarA.finalVelocity[2]
  );
  assert.ok(
    lateralDeflectionM > 0.1,
    `expected measurable lateral deflection > 0.1m vs solo baseline (got ${lateralDeflectionM.toFixed(4)}m)`
  );
  assert.ok(
    velocityDeflectionMps > 0.5,
    `expected measurable velocity deflection > 0.5m/s vs solo baseline (got ${velocityDeflectionMps.toFixed(4)}m/s)`
  );

  // 2. Live 2-car slipstream / draft state machine + DRAFT physics boost vs solo run
  const draftTrack = buildSyntheticArenaTrack({
    trackId: "arena_draft_lab",
    minX: 0,
    maxX: 200,
    minY: 0,
    maxY: 1200,
    targetDistanceMeters: 800,
  });
  const followerStartPose = {
    ...draftTrack.startPose,
    position: [0, 260, 0.25],
  };
  const leaderStartPose = {
    ...draftTrack.startPose,
    position: [0, 253, 0.25], // 7m ahead along -Y driving axis
  };

  const soloFollower = await runBattleMatch({
    runId: "draft_solo_follower",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "draft_verify",
    track: draftTrack,
    maxSteps: 330,
    stepDtMs: 16,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racers: [
      {
        racerId: "follower",
        teamId: "team_follow",
        slotIndex: 0,
        startPose: followerStartPose,
        botSpec: { kind: "builtin", policy: "straight" },
      },
    ],
  });

  const draftBattle = await runBattleMatch({
    runId: "draft_live_2car",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "draft_verify",
    track: draftTrack,
    maxSteps: 330,
    stepDtMs: 16,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racers: [
      {
        racerId: "leader",
        teamId: "team_lead",
        slotIndex: 0,
        startPose: leaderStartPose,
        botSpec: { kind: "builtin", policy: "straight" },
      },
      {
        racerId: "follower",
        teamId: "team_follow",
        slotIndex: 1,
        startPose: followerStartPose,
        botSpec: { kind: "builtin", policy: "straight" },
      },
    ],
  });

  assert.ok(
    draftBattle.diagnostics.draftChargingSteps > 0,
    `expected draftChargingSteps > 0, got ${draftBattle.diagnostics.draftChargingSteps}`
  );
  assert.ok(
    draftBattle.diagnostics.draftSteps > 0,
    `expected active slipstream draftSteps > 0, got ${draftBattle.diagnostics.draftSteps}`
  );
  const followerDiag = draftBattle.diagnostics.sandboxes[1];
  const soloFollowerDiag = soloFollower.diagnostics.sandboxes[0];
  assert.ok(followerDiag.draftActiveSteps > 0, "follower must activate slipstream draft");
  assert.ok(
    followerDiag.distanceMeters > soloFollowerDiag.distanceMeters + 0.5,
    `expected slipstream follower distance (${followerDiag.distanceMeters}m) > solo (${soloFollowerDiag.distanceMeters}m)`
  );

  console.log(
    `  [7/10] PASS Real rekart_phys multi-car collision (events=${twoCarCollide.diagnostics.collisionEvents}, latDeflect=${lateralDeflectionM.toFixed(3)}m, velDeflect=${velocityDeflectionMps.toFixed(3)}m/s) & slipstream draft (activeSteps=${draftBattle.diagnostics.draftSteps}, gain=+${(followerDiag.distanceMeters - soloFollowerDiag.distanceMeters).toFixed(2)}m)`
  );
}

async function testRealDualComponentSubmissionBattle() {
  assert.ok(fs.existsSync(path.join(RULE_BOT_DIR, "manifest.json")), "01_rule_bot manifest.json missing");
  assert.ok(fs.existsSync(path.join(RULE_BOT_DIR, "sampler.mjs")), "01_rule_bot sampler.mjs missing");
  assert.ok(fs.existsSync(path.join(RULE_BOT_DIR, "model.onnx")), "01_rule_bot model.onnx missing");

  const track = buildSyntheticArenaTrack({
    trackId: "arena_submission_battle",
    targetDistanceMeters: 25,
  });

  // 1. Live 2-car battle with BOTH cars running real `01_rule_bot` (`submission-dir`) in 2 separate OS processes
  const dirBattle = await runBattleMatch({
    runId: "real_submission_dir_2car",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "battle_submission_e2e",
    track,
    maxSteps: 150,
    stepDtMs: 16,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    initTimeoutMs: 8000,
    exportKsv: true,
    racers: [
      {
        racerId: "rule_bot_p1",
        teamId: "team_rule_1",
        slotIndex: 0,
        botSpec: { kind: "submission-dir", dirPath: RULE_BOT_DIR },
      },
      {
        racerId: "rule_bot_p2",
        teamId: "team_rule_2",
        slotIndex: 1,
        botSpec: { kind: "submission-dir", dirPath: RULE_BOT_DIR },
      },
    ],
  });

  const dirPids = dirBattle.diagnostics.sandboxes.map((s) => s.stats.pid);
  assert.strictEqual(new Set(dirPids).size, 2, "both real submissions must run in distinct OS processes");
  for (const pid of dirPids) {
    assert.notStrictEqual(pid, process.pid);
  }
  for (const sb of dirBattle.diagnostics.sandboxes) {
    assert.strictEqual(sb.disqualified, false, `submission ${sb.racerId} failed: ${JSON.stringify(sb.violation)}`);
    assert.strictEqual(sb.finished, true, `expected ${sb.racerId} to finish`);
    assert.ok(
      sb.stats.totalQueries >= 20,
      `expected ${sb.racerId} sampler.mjs to invoke live in-sandbox geometry queries (got ${sb.stats.totalQueries})`
    );
    assert.strictEqual(
      sb.stats.hostIpcQueries,
      0,
      `expected ${sb.racerId} to execute geometry queries with zero per-step host IPC (got ${sb.stats.hostIpcQueries})`
    );
  }
  const parsedDirKsv = parseKsvFile(dirBattle.egress.ksvBytes);
  assert.strictEqual(parsedDirKsv.racers.length, 2);

  // 2. Pack `01_rule_bot` into an in-memory .zip, encrypt with AMD SEV-SNP SHA-384 TEE enclave,
  //    decrypt strictly in RAM, and execute BOTH cars via `submission-zip` (zero plaintext disk writes!)
  const zipBytes = zipSync({
    "manifest.json": new Uint8Array(fs.readFileSync(path.join(RULE_BOT_DIR, "manifest.json"))),
    "sampler.mjs": new Uint8Array(fs.readFileSync(path.join(RULE_BOT_DIR, "sampler.mjs"))),
    "model.onnx": new Uint8Array(fs.readFileSync(path.join(RULE_BOT_DIR, "model.onnx"))),
  });

  const meas256 = sha256Hex("rekart-judge-submission-e2e-image");
  const meas384 = sha384Hex("amd-sev-snp-launch-digest-submission-e2e");
  const signer = createSimulatedSevSnpSigner();
  const enclave = createTeeEnclave({
    measurementSha256: meas256,
    launchMeasurementSha384: meas384,
    attestationSigner: signer,
  });
  try {
    const nonce = crypto.randomBytes(16).toString("hex");
    const report = enclave.getAttestationReport({ nonce });
    const envelope = encryptSubmissionEnvelope(
      zipBytes,
      report,
      {
        expectedMeasurementSha256: meas256,
        expectedLaunchMeasurementSha384: meas384,
        expectedNonce: nonce,
        trustedRootPublicKeyPem: signer.rootPublicKeyPem,
      },
      { teamId: "team_rule_zip", submissionId: "sub_rule_zip_001", kartId: "demo_kart" }
    );

    let decryptedRef = null;
    const zipBattle = await enclave.withDecryptedSubmission(envelope, async (plaintextZipBuf) => {
      decryptedRef = plaintextZipBuf;
      return runBattleMatch({
        runId: "real_submission_zip_2car",
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        boardKey: "battle_submission_e2e",
        track,
        maxSteps: 150,
        stepDtMs: 16,
        stepTimeoutMs: CI_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
        initTimeoutMs: 8000,
        exportKsv: true,
        racers: [
          {
            racerId: "rule_zip_p1",
            teamId: "team_zip_1",
            slotIndex: 0,
            botSpec: { kind: "submission-zip", zipBytes: plaintextZipBuf },
          },
          {
            racerId: "rule_zip_p2",
            teamId: "team_zip_2",
            slotIndex: 1,
            botSpec: { kind: "submission-zip", zipBytes: plaintextZipBuf },
          },
        ],
      });
    });

    assert.strictEqual(enclave.stats.diskWrites, 0);
    assert.ok(decryptedRef.every((b) => b === 0), "decrypted zip buffer must be zeroized in RAM");
    const zipPids = zipBattle.diagnostics.sandboxes.map((s) => s.stats.pid);
    assert.strictEqual(new Set(zipPids).size, 2);
    for (let i = 0; i < 2; i += 1) {
      assert.strictEqual(zipBattle.diagnostics.sandboxes[i].finished, true);
      assert.strictEqual(
        zipBattle.diagnostics.sandboxes[i].stats.totalQueries,
        dirBattle.diagnostics.sandboxes[i].stats.totalQueries,
        "submission-zip and submission-dir must execute identical geometry queries"
      );
      assert.strictEqual(
        zipBattle.egress.standings[i].finishTimeMs,
        dirBattle.egress.standings[i].finishTimeMs,
        "submission-zip and submission-dir must produce deterministic identical finish times"
      );
    }

    console.log(
      `  [8/10] PASS Real dual-component submission 2-car battle (01_rule_bot dir & TEE in-RAM zip, queries=${dirBattle.diagnostics.sandboxes[0].stats.totalQueries}/${dirBattle.diagnostics.sandboxes[1].stats.totalQueries}, finish=${dirBattle.egress.standings[0].finishTimeMs}ms/${dirBattle.egress.standings[1].finishTimeMs}ms)`
    );
  } finally {
    enclave.destroy();
  }
}

async function testTasAutoTaggingAndEgressSanitization() {
  const track = buildSyntheticArenaTrack({
    trackId: "arena_tas_probe_track",
    historicalDnfRate: 0.2,
    targetDistanceMeters: 25,
  });

  // 1. Open-loop memorized key-script bot MUST be tagged TAS (confidence="high", OPEN_LOOP_ZERO_FEEDBACK)
  //    while its Time Trial result stays VALID & SCORED (never rejected/disqualified!).
  const openLoopScriptCode = `
    function step(_frame, _opponents, _ctx, stepIndex) {
      if (stepIndex < 16) return BITS.UP;
      if (stepIndex < 32) return BITS.UP | BITS.LEFT | BITS.SHIFT;
      if (stepIndex < 48) return BITS.UP | BITS.RIGHT;
      return BITS.UP | BITS.CTRL;
    }
  `;
  const openLoopTt = await runTimeTrialEvent({
    runId: "tt_tas_open_loop_001",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "classic_tt",
    tracks: [track],
    maxSteps: 240,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racer: {
      racerId: "memorized_tape_bot",
      teamId: "team_tas_tape",
      botSpec: { kind: "inline", code: openLoopScriptCode },
    },
  });

  assert.strictEqual(openLoopTt.schedule.passed, true, "TAS submission must NOT be rejected");
  assert.strictEqual(openLoopTt.egress.standings[0].dnf, false, "TAS finish must remain scored");
  assert.ok(openLoopTt.egress.standings[0].finishTimeMs > 0, "TAS finishTimeMs must be preserved");
  assert.deepStrictEqual(openLoopTt.egress.tasClassification, {
    isTas: true,
    tag: "TAS",
    confidence: "high",
    reasons: ["OPEN_LOOP_ZERO_FEEDBACK"],
  });
  assert.strictEqual(openLoopTt.tasAnalysis.schema, TAS_CLASSIFICATION_SCHEMA);
  assert.ok(openLoopTt.tasAnalysis.metrics.perturbationMatchRate >= 0.98);
  assert.ok(openLoopTt.tasAnalysis.metrics.stateDivergenceM >= 0.35);

  // Verify default probe budget covers full race tracks via duration-derived steps (384 s = 24000 steps @ 16 ms)
  assert.strictEqual(DEFAULT_TAS_PROBE_CONFIG.maxProbeDurationMs, 384_000);
  assert.ok(
    DEFAULT_TAS_PROBE_CONFIG.maxProbeSteps >= 24000,
    `expected full-race probe step cap >= 24000 @ 16ms, got ${DEFAULT_TAS_PROBE_CONFIG.maxProbeSteps}`
  );

  // 2a. Closed-loop RL-style bot with rapid single-step (16ms) micro-adjustments MUST NOT
  //     be falsely flagged as TAS (no frame-chirping penalty against genuine closed-loop RL).
  const closedLoopChirperCode = `
    async function step(frame, _opponents, ctx, stepIndex) {
      const near = await ctx.queryCourseNearest(frame.position);
      const dx = (near && Array.isArray(near.point) ? near.point[0] : 0) - frame.position[0];
      const right = Array.isArray(frame.right) ? frame.right : [1, 0, 0];
      const latErr = dx * right[0];
      let mask = BITS.UP;
      if (latErr > 0.35) mask |= BITS.RIGHT;
      else if (latErr < -0.35) mask |= BITS.LEFT;
      if (stepIndex % 2 === 0) mask |= BITS.CTRL;
      return mask;
    }
  `;
  const chirperTt = await runTimeTrialEvent({
    runId: "tt_ai_rapid_micro_002",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "classic_tt",
    tracks: [track],
    maxSteps: 240,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racer: {
      racerId: "rapid_rl_bot",
      teamId: "team_rapid_rl",
      botSpec: { kind: "inline", code: closedLoopChirperCode },
    },
  });

  assert.strictEqual(chirperTt.schedule.passed, true, "closed-loop rapid micro bot must stay scored");
  assert.deepStrictEqual(chirperTt.egress.tasClassification, {
    isTas: false,
    tag: "AI",
    confidence: "none",
    reasons: [],
  });

  // 2b. Straight-ahead full-throttle start (UP only, no steering/drift) under +0.45m/+2.5deg
  //     start offset MUST NOT false-positive as OPEN_LOOP_ZERO_FEEDBACK.
  const straightUpOnly = Array.from({ length: 120 }, () => 1);
  const straightAnalysis = analyzeActionTraceForTas(straightUpOnly, straightUpOnly.slice(), {
    stepDtMs: 16,
    stateDivergenceM: 0.45,
  });
  assert.strictEqual(straightAnalysis.isTas, false);
  assert.strictEqual(straightAnalysis.tag, "AI");
  assert.strictEqual(straightAnalysis.confidence, "none");
  assert.deepStrictEqual(straightAnalysis.reasons, []);

  // 2c. Open-loop steering sequence with zero divergence (identical unperturbed start pose)
  //     must NOT trigger OPEN_LOOP_ZERO_FEEDBACK, while genuine divergence (>= 0.35m) DOES.
  //     Also verifies duration-derived minSteps (512ms = 32 steps @ 16ms, 16 steps @ 32ms).
  const shortSteerTape24 = Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? 1 | 4 : 1 | 8));
  const tooShort16ms = analyzeActionTraceForTas(shortSteerTape24, shortSteerTape24.slice(), {
    stepDtMs: 16,
    stateDivergenceM: 0.65,
  });
  assert.strictEqual(tooShort16ms.isTas, false, "24 steps @ 16ms (384ms < 512ms) must not trigger open-loop TAS");

  // Invalid / non-positive minSteps or Infinity stepDtMs must NEVER weaken the 512ms guard or leak Infinity
  const invalidMinStepsRes = analyzeActionTraceForTas(shortSteerTape24, shortSteerTape24.slice(), {
    stepDtMs: Infinity,
    stateDivergenceM: 0.65,
    thresholds: { minSteps: 0, minDurationMs: -10 },
  });
  assert.strictEqual(invalidMinStepsRes.isTas, false, "minSteps:0 / minDurationMs:-10 must fall back to 512ms guard");
  assert.strictEqual(invalidMinStepsRes.metrics.stepDtMs, 16, "Infinity stepDtMs must fall back to default 16ms");

  // Spreading DEFAULT_TAS_THRESHOLDS while overriding stepDtMs=32 must derive minSteps=16 (512ms @ 32ms)
  const spread32Res = analyzeActionTraceForTas(shortSteerTape24, shortSteerTape24.slice(), {
    stepDtMs: 32,
    stateDivergenceM: 0.65,
    thresholds: { ...DEFAULT_TAS_THRESHOLDS, openLoopMatchRate: 0.95 },
  });
  assert.strictEqual(spread32Res.isTas, true, "24 steps @ 32ms (768ms >= 512ms) must trigger even when spreading DEFAULT_TAS_THRESHOLDS");
  assert.strictEqual(spread32Res.metrics.stepDtMs, 32);

  // classifySubmissionTas without nominalRun.stepDtMs must inherit thresholds.stepDtMs consistently
  const inheritDtRes = classifySubmissionTas({
    declaredTas: false,
    nominalRun: { masks: shortSteerTape24, stateDivergenceM: 0.65 },
    perturbedRun: { masks: shortSteerTape24.slice() },
    thresholds: { stepDtMs: 32 },
  });
  assert.strictEqual(inheritDtRes.isTas, true);
  assert.strictEqual(inheritDtRes.metrics.stepDtMs, 32);

  const steerTape = Array.from({ length: 48 }, (_, i) => (i % 2 === 0 ? 1 | 4 : 1 | 8));
  const zeroDivAnalysis = analyzeActionTraceForTas(steerTape, steerTape.slice(), {
    stepDtMs: 16,
    stateDivergenceM: 0,
  });
  assert.strictEqual(zeroDivAnalysis.isTas, false);
  assert.strictEqual(zeroDivAnalysis.tag, "AI");

  const openLoopSteerAnalysis = analyzeActionTraceForTas(steerTape, steerTape.slice(), {
    stepDtMs: 16,
    stateDivergenceM: 0.65,
  });
  assert.strictEqual(openLoopSteerAnalysis.isTas, true);
  assert.strictEqual(openLoopSteerAnalysis.tag, "TAS");
  assert.strictEqual(openLoopSteerAnalysis.confidence, "high");
  assert.deepStrictEqual(openLoopSteerAnalysis.reasons, ["OPEN_LOOP_ZERO_FEEDBACK"]);

  // Verify fragile memorization collapse (`PERTURBATION_MEMORIZATION_COLLAPSE`)
  const nomTape = Array.from({ length: 40 }, () => 1 | 4);
  const pertTape = nomTape.slice();
  pertTape[38] = 1;
  pertTape[39] = 1; // 38/40 = 0.95 (>= 0.90, < 0.98)
  const collapseRes = classifySubmissionTas({
    declaredTas: false,
    nominalRun: { masks: nomTape, finished: true, stepDtMs: 16 },
    perturbedRun: { masks: pertTape, finished: false, probeTruncated: false, stepDtMs: 16 },
  });
  assert.strictEqual(collapseRes.isTas, true);
  assert.strictEqual(collapseRes.tag, "TAS");
  assert.strictEqual(collapseRes.confidence, "high");
  assert.deepStrictEqual(collapseRes.reasons, ["PERTURBATION_MEMORIZATION_COLLAPSE"]);

  // Truncated probe must NOT falsely trigger PERTURBATION_MEMORIZATION_COLLAPSE
  const truncatedRes = classifySubmissionTas({
    declaredTas: false,
    nominalRun: { masks: nomTape, finished: true, stepDtMs: 16 },
    perturbedRun: { masks: pertTape, finished: false, probeTruncated: true, stepDtMs: 16 },
  });
  assert.strictEqual(truncatedRes.isTas, false);
  assert.strictEqual(truncatedRes.tag, "AI");

  // 3. Closed-loop reactive `course_follower` bot (steers back toward centerline under +0.45m/+2.5deg offset)
  //    MUST be tagged `{ isTas: false, tag: "AI", confidence: "none", reasons: [] }`!
  const followerTt = await runTimeTrialEvent({
    runId: "tt_ai_follower_003",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "classic_tt",
    tracks: [track],
    maxSteps: 240,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racer: {
      racerId: "reactive_ai_follower",
      teamId: "team_reactive_ai",
      botSpec: { kind: "builtin", policy: "course_follower" },
    },
  });

  assert.strictEqual(followerTt.schedule.passed, true);
  assert.strictEqual(followerTt.egress.standings[0].dnf, false);
  assert.deepStrictEqual(followerTt.egress.tasClassification, {
    isTas: false,
    tag: "AI",
    confidence: "none",
    reasons: [],
  });
  assert.ok(
    followerTt.tasAnalysis.metrics.perturbationMatchRate < 0.98,
    `expected course_follower matchRate < 0.98, got ${followerTt.tasAnalysis.metrics.perturbationMatchRate}`
  );

  // 4. `declaredTas: true` immediately tags `{ isTas: true, tag: "TAS", confidence: "declared", reasons: ["DECLARED_TAS"] }`
  //    both via explicit `racer.declaredTas` AND automatically via `manifest.json` in submission-dir / submission-zip!
  const declaredDirectTt = await runTimeTrialEvent({
    runId: "tt_declared_tas_004",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "classic_tt",
    tracks: [track],
    maxSteps: 240,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racer: {
      racerId: "honest_tas_bot",
      teamId: "team_honest_tas",
      declaredTas: true,
      botSpec: { kind: "builtin", policy: "course_follower" },
    },
  });
  assert.strictEqual(declaredDirectTt.schedule.passed, true);
  assert.deepStrictEqual(declaredDirectTt.egress.tasClassification, {
    isTas: true,
    tag: "TAS",
    confidence: "declared",
    reasons: ["DECLARED_TAS"],
  });
  assert.strictEqual(declaredDirectTt.tasAnalysis.metrics.probeSkipped, true);

  // Automatic manifest.json `declaredTas: true` read for `submission-dir` & `submission-zip`
  const tmpSubDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-tas-manifest-"));
  try {
    const baseManifest = JSON.parse(fs.readFileSync(path.join(RULE_BOT_DIR, "manifest.json"), "utf8"));
    const tasManifestBytes = Buffer.from(
      JSON.stringify({ ...baseManifest, declaredTas: true }, null, 2),
      "utf8"
    );
    const samplerBytes = fs.readFileSync(path.join(RULE_BOT_DIR, "sampler.mjs"));
    const modelBytes = fs.readFileSync(path.join(RULE_BOT_DIR, "model.onnx"));
    fs.writeFileSync(path.join(tmpSubDir, "manifest.json"), tasManifestBytes);
    fs.writeFileSync(path.join(tmpSubDir, "sampler.mjs"), samplerBytes);
    fs.writeFileSync(path.join(tmpSubDir, "model.onnx"), modelBytes);

    const declaredDirTt = await runTimeTrialEvent({
      runId: "tt_declared_dir_005",
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      boardKey: "classic_tt",
      tracks: [track],
      maxSteps: 260,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      initTimeoutMs: 8000,
      exportKsv: false,
      racer: {
        racerId: "manifest_tas_dir",
        teamId: "team_manifest_dir",
        botSpec: { kind: "submission-dir", dirPath: tmpSubDir },
      },
    });
    assert.strictEqual(declaredDirTt.schedule.passed, true);
    assert.deepStrictEqual(declaredDirTt.egress.tasClassification, {
      isTas: true,
      tag: "TAS",
      confidence: "declared",
      reasons: ["DECLARED_TAS"],
    });

    const tasZipBytes = zipSync({
      "manifest.json": new Uint8Array(tasManifestBytes),
      "sampler.mjs": new Uint8Array(samplerBytes),
      "model.onnx": new Uint8Array(modelBytes),
    });
    const declaredZipTt = await runTimeTrialEvent({
      runId: "tt_declared_zip_006",
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      boardKey: "classic_tt",
      tracks: [track],
      maxSteps: 260,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      initTimeoutMs: 8000,
      exportKsv: false,
      racer: {
        racerId: "manifest_tas_zip",
        teamId: "team_manifest_zip",
        botSpec: { kind: "submission-zip", zipBytes: tasZipBytes },
      },
    });
    assert.strictEqual(declaredZipTt.schedule.passed, true);
    assert.deepStrictEqual(declaredZipTt.egress.tasClassification, {
      isTas: true,
      tag: "TAS",
      confidence: "declared",
      reasons: ["DECLARED_TAS"],
    });
  } finally {
    fs.rmSync(tmpSubDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  // 5. `whitelistEgress` MUST strip any smuggled extra keys inside `tasClassification`
  //    and reject them under `strictReject: true` / `assertNoForbiddenEgress`.
  const validSha = sha256Hex("rekart-phys-tas-egress-test");
  const dirtyTasEgress = {
    runId: "run_tas_egress_001",
    engineId: "rekart_phys",
    engineSha256: validSha,
    leaderboardId: "rekart_phys:classic_tt",
    finishTimesMs: { arena_tas_probe_track: 1408 },
    standings: [
      {
        rank: 1,
        racerId: "tas_smuggler",
        teamId: "team_smuggler",
        slotIndex: 0,
        finishTimeMs: 1408,
        dnf: false,
        lapsCompleted: 1,
        distanceMeters: 25.4,
      },
    ],
    ratingDeltas: [],
    ksvBytes: null,
    tasClassification: {
      isTas: true,
      tag: "TAS",
      confidence: "high",
      reasons: ["OPEN_LOOP_ZERO_FEEDBACK"],
      weights: "SMUGGLED_WEIGHTS",
      obs: [[1, 2, 3]],
      logits: [0.9, -0.2],
      rawMasks: [1, 5, 1, 9],
      metrics: { perturbationMatchRate: 1.0 },
    },
  };

  const tasAudit = inspectEgressCandidate(dirtyTasEgress);
  assert.strictEqual(tasAudit.clean, false);
  assert.ok(tasAudit.strippedKeys.includes("tasClassification.weights"));
  assert.ok(tasAudit.strippedKeys.includes("tasClassification.obs"));
  assert.ok(tasAudit.strippedKeys.includes("tasClassification.logits"));
  assert.ok(tasAudit.strippedKeys.includes("tasClassification.rawMasks"));
  assert.ok(tasAudit.strippedKeys.includes("tasClassification.metrics"));
  assert.ok(tasAudit.forbiddenKeys.includes("tasClassification.weights"));
  assert.ok(tasAudit.forbiddenKeys.includes("tasClassification.obs"));
  assert.ok(tasAudit.forbiddenKeys.includes("tasClassification.logits"));
  assert.ok(tasAudit.forbiddenKeys.includes("tasClassification.rawMasks"));

  assert.throws(
    () => assertNoForbiddenEgress(dirtyTasEgress),
    (err) => err && err.code === "FORBIDDEN_EGRESS"
  );
  assert.throws(
    () => whitelistEgress(dirtyTasEgress, { strictReject: true }),
    (err) => err && err.code === "FORBIDDEN_EGRESS"
  );

  const cleanTasEgress = whitelistEgress(dirtyTasEgress);
  assert.deepStrictEqual(Object.keys(cleanTasEgress), [...EGRESS_ALLOWED_KEYS]);
  assert.deepStrictEqual(cleanTasEgress.tasClassification, {
    isTas: true,
    tag: "TAS",
    confidence: "high",
    reasons: ["OPEN_LOOP_ZERO_FEEDBACK"],
  });
  assert.deepStrictEqual(Object.keys(cleanTasEgress.tasClassification), [
    "isTas",
    "tag",
    "confidence",
    "reasons",
  ]);
  assert.strictEqual("weights" in cleanTasEgress.tasClassification, false);
  assert.strictEqual("obs" in cleanTasEgress.tasClassification, false);
  assert.strictEqual("logits" in cleanTasEgress.tasClassification, false);
  assert.strictEqual("rawMasks" in cleanTasEgress.tasClassification, false);
  assert.strictEqual("metrics" in cleanTasEgress.tasClassification, false);

  // Disallowed covert / removed reason string inside `tasClassification.reasons` MUST be rejected fail-closed
  assert.throws(
    () =>
      sanitizeTasClassification({
        isTas: true,
        tag: "TAS",
        confidence: "high",
        reasons: ["SMUGGLED_SECRET_DATA"],
      }),
    /disallowed tasClassification reason/
  );
  assert.throws(
    () =>
      sanitizeTasClassification({
        isTas: true,
        tag: "TAS",
        confidence: "high",
        reasons: ["SUPERHUMAN_FRAME_CHIRPING"],
      }),
    /disallowed tasClassification reason/
  );

  console.log(
    `  [9/10] PASS TAS auto-tagging (open-loop=${openLoopTt.egress.tasClassification.tag}/${openLoopTt.egress.tasClassification.confidence} scored=${openLoopTt.egress.standings[0].finishTimeMs}ms, rapid-rl=${chirperTt.egress.tasClassification.tag}, straight=AI, reactive=${followerTt.egress.tasClassification.tag}, declared=TAS/declared, egress stripped)`
  );
}

async function testPersistentSeasonKmsAndDailyFourRoundBattle() {
  // 1. Persistent Attested Season Key Vault (Cloud KMS / Managed HSM Key Release)
  //    proving asynchronous multi-day 8-car ciphertext retention across Spot VM restarts.
  const allowedSha256 = sha256Hex("rekart-judge-season1-reproducible-oci-image");
  const allowedSha384 = sha384Hex("amd-sev-snp-season1-ovmf-kernel-initrd-launch-digest");
  const tamperedSha256 = sha256Hex("malicious-backdoored-judge-oci-image");
  const tamperedSha384 = sha384Hex("malicious-backdoored-sev-snp-launch-digest");

  const hwSigner = createSimulatedSevSnpSigner({ keyId: "amd-sev-snp-vcek-season-v1" });
  const rogueSigner = createSimulatedSevSnpSigner({ keyId: "untrusted-attacker-signer" });

  const seasonVault = createAttestedSeasonKeyVault({
    seasonId: "rekart-season-2026-s1",
    allowedMeasurementSha256: allowedSha256,
    allowedLaunchMeasurementSha384: allowedSha384,
    trustedRootPublicKeyPem: hwSigner.rootPublicKeyPem,
  });

  const pubInfo = seasonVault.getPublicKeyInfo();
  assert.deepStrictEqual(Object.keys(pubInfo).sort(), [
    "allowedLaunchMeasurementSha384",
    "allowedMeasurementSha256",
    "exportable",
    "pkSeasonPem",
    "pkSeasonSha256",
    "releasePolicyImmutable",
    "seasonId",
  ]);
  assert.strictEqual(pubInfo.exportable, false, "HSM season key must be non-exportable");
  assert.strictEqual(pubInfo.releasePolicyImmutable, true, "HSM release policy must be immutable");
  assert.strictEqual(Object.isFrozen(pubInfo), true, "Public key attestation info must be frozen");
  assert.strictEqual(pubInfo.seasonId, "rekart-season-2026-s1");
  assert.strictEqual(pubInfo.allowedMeasurementSha256, allowedSha256);
  assert.strictEqual(pubInfo.allowedLaunchMeasurementSha384, allowedSha384);
  assert.ok(pubInfo.pkSeasonPem.includes("BEGIN PUBLIC KEY"));
  assert.ok(!JSON.stringify(pubInfo).includes("PRIVATE KEY"), "getPublicKeyInfo must never expose private key");
  assert.ok(!JSON.stringify(seasonVault).includes("PRIVATE KEY"), "vault object must never expose private key");

  const day1Ms = Date.parse("2026-12-09T02:00:00.000Z");
  const day2Ms = Date.parse("2026-12-10T14:30:00.000Z");
  const day3Ms = Date.parse("2026-12-11T08:00:00.000Z");
  let fakeNowMs = day1Ms;

  const ledger = createQuotaLedger({ getNowMs: () => fakeNowMs });
  const battleBoardId = "rekart_phys:battle_classic_pool";
  for (let i = 1; i <= 8; i += 1) {
    ledger.registerTeam({
      teamId: `team_${i}`,
      githubUserId: `gh_season_${i}`,
      githubLogin: `racer_${i}`,
      accountAgeDays: 90,
    });
  }

  // Day 1: Enclave #1 is online; Team A (team_1) encrypts submission.zip to pkSeasonPem.
  const enclave1 = createTeeEnclave({
    measurementSha256: allowedSha256,
    launchMeasurementSha384: allowedSha384,
    attestationSigner: hwSigner,
  });
  const day1Nonce = crypto.randomBytes(16).toString("hex");
  const day1StaleReport = enclave1.getAttestationReport({ nonce: day1Nonce, timestamp: day1Ms });

  const teamAPayload = Buffer.from(
    JSON.stringify({
      team: "team_1",
      day: 1,
      weightsCanary: "CONFIDENTIAL_TEAM_A_DAY1_WEIGHTS_99812",
    }),
    "utf8"
  );
  const envTeamA = encryptSubmissionForSeasonVault(teamAPayload, pubInfo, {
    teamId: "team_1",
    submissionId: "sub_team_1_v1",
    kartId: "demo_kart",
    submittedAtMs: day1Ms,
  });
  assert.strictEqual(envTeamA.keyMode, TEE_SEASON_KEY_MODE);
  assert.ok(!JSON.stringify(envTeamA).includes("CONFIDENTIAL_TEAM_A_DAY1_WEIGHTS"));

  ledger.recordEncryptedSubmission({
    teamId: "team_1",
    submissionId: "sub_team_1_v1",
    mode: "battle_update",
    engineId: "rekart_phys",
    leaderboardId: battleBoardId,
    kartId: "demo_kart",
    envelope: envTeamA,
    nowMs: day1Ms,
  });
  assert.strictEqual(ledger.getQuotaStatus("team_1", day1Ms).remaining, 95);

  // Enclave #1 shuts down completely (Scale-to-Zero Spot VM termination!)
  const enclave1PkSha = enclave1.pkTeeSha256;
  enclave1.destroy();
  assert.strictEqual(enclave1.destroyed, true);
  assert.throws(
    () => enclave1.decryptWithSeasonKeyVault(envTeamA, seasonVault, { nowMs: day1Ms }),
    (err) => err && err.code === "ENCLAVE_DESTROYED"
  );

  // Day 2: ZERO Spot VMs running — Team B (team_2) + Teams 3..8 asynchronously upload encrypted
  // models targeting the same published `pkSeasonPem`.
  fakeNowMs = day2Ms;
  const teamBPayload = Buffer.from(
    JSON.stringify({
      team: "team_2",
      day: 2,
      weightsCanary: "CONFIDENTIAL_TEAM_B_DAY2_WEIGHTS_77451",
    }),
    "utf8"
  );
  const envTeamB = encryptSubmissionForSeasonVault(teamBPayload, pubInfo, {
    teamId: "team_2",
    submissionId: "sub_team_2_v1",
    kartId: "demo_kart",
    submittedAtMs: day2Ms,
  });
  assert.ok(!JSON.stringify(envTeamB).includes("CONFIDENTIAL_TEAM_B_DAY2_WEIGHTS"));
  ledger.recordEncryptedSubmission({
    teamId: "team_2",
    submissionId: "sub_team_2_v1",
    mode: "battle_update",
    engineId: "rekart_phys",
    leaderboardId: battleBoardId,
    kartId: "demo_kart",
    envelope: envTeamB,
    nowMs: day2Ms,
  });
  for (let i = 3; i <= 8; i += 1) {
    const envOther = encryptSubmissionForSeasonVault(
      Buffer.from(`team_${i}_day2_model_payload`, "utf8"),
      pubInfo,
      { teamId: `team_${i}`, submissionId: `sub_team_${i}_v1`, kartId: "demo_kart", submittedAtMs: day2Ms }
    );
    ledger.recordEncryptedSubmission({
      teamId: `team_${i}`,
      submissionId: `sub_team_${i}_v1`,
      mode: "battle_update",
      engineId: "rekart_phys",
      leaderboardId: battleBoardId,
      kartId: "demo_kart",
      envelope: envOther,
      nowMs: day2Ms,
    });
  }

  // Day 3: Fresh Spot VM Enclave #2 boots with a brand-new ephemeral keypair for one of the
  // 4 daily full-pool 8-car battle rounds at 20:00 UTC+8, presents its fresh AMD SEV-SNP attestation report
  // to `seasonVault`, decrypts BOTH Team A (Day 1) and Team B (Day 2) strictly in RAM,
  // and zeroizes both plaintext buffers immediately after use (`diskWrites === 0`)!
  fakeNowMs = day3Ms;
  const enclave2 = createTeeEnclave({
    measurementSha256: allowedSha256,
    launchMeasurementSha384: allowedSha384,
    attestationSigner: hwSigner,
  });
  assert.notStrictEqual(
    enclave2.pkTeeSha256,
    enclave1PkSha,
    "fresh Spot VM enclave #2 must generate a brand-new ephemeral keypair"
  );

  const retainedEnvA = ledger.getEncryptedEnvelope("sub_team_1_v1");
  const retainedEnvB = ledger.getEncryptedEnvelope("sub_team_2_v1");
  assert.ok(retainedEnvA && retainedEnvB);

  let teamABufRef = null;
  const decryptedA = await enclave2.withDecryptedSeasonSubmission(
    retainedEnvA,
    seasonVault,
    (plaintextBuf, meta) => {
      teamABufRef = plaintextBuf;
      assert.strictEqual(meta.seasonId, "rekart-season-2026-s1");
      assert.ok(plaintextBuf.equals(teamAPayload));
      return Buffer.from(plaintextBuf);
    },
    { attestationNonce: crypto.randomBytes(16).toString("hex"), nowMs: day3Ms }
  );
  assert.ok(decryptedA.equals(teamAPayload));
  assert.ok(teamABufRef.every((b) => b === 0), "Team A decrypted plaintext buffer must be zeroized in RAM");

  let teamBBufRef = null;
  const decryptedB = await enclave2.withDecryptedSeasonSubmission(
    retainedEnvB,
    seasonVault,
    (plaintextBuf, meta) => {
      teamBBufRef = plaintextBuf;
      assert.strictEqual(meta.seasonId, "rekart-season-2026-s1");
      assert.ok(plaintextBuf.equals(teamBPayload));
      return Buffer.from(plaintextBuf);
    },
    { attestationNonce: crypto.randomBytes(16).toString("hex"), nowMs: day3Ms }
  );
  assert.ok(decryptedB.equals(teamBPayload));
  assert.ok(teamBBufRef.every((b) => b === 0), "Team B decrypted plaintext buffer must be zeroized in RAM");
  assert.strictEqual(enclave2.stats.diskWrites, 0);
  assert.strictEqual(enclave2.stats.decryptedCount, 2);

  // Verify KMS recipient binding: `authorizeEnclaveUnwrap` returns an RSA-OAEP ciphertext
  // wrapped specifically to Enclave #2's `pkTeePem` (not raw 32-byte plaintext AES key).
  const directNonce = crypto.randomBytes(16).toString("hex");
  const directReport = enclave2.getAttestationReport({ nonce: directNonce, timestamp: day3Ms });
  const directRelease = seasonVault.authorizeEnclaveUnwrap(
    directReport,
    Buffer.from(retainedEnvA.wrappedKeyBase64, "base64"),
    { expectedNonce: directNonce, nowMs: day3Ms }
  );
  assert.strictEqual(directRelease.ok, true);
  assert.strictEqual(directRelease.recipientPkTeeSha256, enclave2.pkTeeSha256);
  assert.strictEqual(
    directRelease.rewrappedAesKeyBuffer.length,
    256,
    "KMS must re-wrap 32B AES key to attested enclave pkTeePem (256B RSA-2048 ciphertext)"
  );

  // Rogue Enclave #3a (tampered SHA-256 measurement) MUST be 100% denied by `seasonVault`!
  const rogueEnclave3a = createTeeEnclave({
    measurementSha256: tamperedSha256,
    launchMeasurementSha384: allowedSha384,
    attestationSigner: hwSigner,
  });
  assert.throws(
    () => rogueEnclave3a.decryptWithSeasonKeyVault(retainedEnvA, seasonVault, { nowMs: day3Ms }),
    (err) => err && err.code === "KMS_ATTESTATION_DENIED" && err.reasonCode === "MEASUREMENT_MISMATCH"
  );
  assert.strictEqual(rogueEnclave3a.stats.decryptedCount, 0);

  // Rogue Enclave #3b (tampered AMD SEV-SNP SHA-384 launch measurement) MUST be denied!
  const rogueEnclave3b = createTeeEnclave({
    measurementSha256: allowedSha256,
    launchMeasurementSha384: tamperedSha384,
    attestationSigner: hwSigner,
  });
  assert.throws(
    () => rogueEnclave3b.decryptWithSeasonKeyVault(retainedEnvB, seasonVault, { nowMs: day3Ms }),
    (err) => err && err.code === "KMS_ATTESTATION_DENIED" && err.reasonCode === "MEASUREMENT_MISMATCH"
  );

  // Rogue Enclave #3c (forged attestation signed by untrusted root key) MUST be denied!
  const rogueEnclave3c = createTeeEnclave({
    measurementSha256: allowedSha256,
    launchMeasurementSha384: allowedSha384,
    attestationSigner: rogueSigner,
  });
  assert.throws(
    () => rogueEnclave3c.decryptWithSeasonKeyVault(retainedEnvA, seasonVault, { nowMs: day3Ms }),
    (err) => err && err.code === "KMS_ATTESTATION_DENIED" && err.reasonCode === "SIGNATURE_INVALID"
  );

  // Host root caller without hardware attestation MUST be denied!
  const wrappedKeyBufA = Buffer.from(retainedEnvA.wrappedKeyBase64, "base64");
  assert.throws(
    () => seasonVault.authorizeEnclaveUnwrap(null, wrappedKeyBufA, { expectedNonce: directNonce, nowMs: day3Ms }),
    (err) => err && err.code === "KMS_ATTESTATION_DENIED"
  );
  assert.throws(
    () => seasonVault.authorizeEnclaveUnwrap({}, wrappedKeyBufA, { expectedNonce: directNonce, nowMs: day3Ms }),
    (err) => err && err.code === "KMS_ATTESTATION_DENIED"
  );

  // Stale Day 1 attestation replayed on Day 3 MUST be denied!
  assert.throws(
    () =>
      seasonVault.authorizeEnclaveUnwrap(day1StaleReport, wrappedKeyBufA, {
        expectedNonce: day1Nonce,
        nowMs: day3Ms,
        maxAgeMs: 300_000,
      }),
    (err) => err && err.code === "KMS_ATTESTATION_DENIED" && err.reasonCode === "ATTESTATION_EXPIRED"
  );

  // Debug-enabled enclave report MUST be denied!
  assert.throws(
    () =>
      seasonVault.authorizeEnclaveUnwrap(
        { ...directReport, policyFlags: { debugDisabled: false, migrateDisabled: true, smtAllowed: false } },
        wrappedKeyBufA,
        { expectedNonce: directNonce, nowMs: day3Ms }
      ),
    (err) => err && err.code === "KMS_ATTESTATION_DENIED" && err.reasonCode === "DEBUG_ENABLED"
  );
  assert.strictEqual(seasonVault.stats.unwrapCount, 3);
  assert.strictEqual(seasonVault.stats.deniedCount, 7);

  enclave2.destroy();
  rogueEnclave3a.destroy();
  rogueEnclave3b.destroy();
  rogueEnclave3c.destroy();

  // 2. Daily 4-Round Full-Pool 8-Car Battle Cadence (`DAILY_BATTLE_ROUNDS === 4` & `planDailyBattleSchedule`)
  assert.strictEqual(DAILY_BATTLE_ROUNDS, 4);
  assert.strictEqual(LEDGER_DAILY_BATTLE_ROUNDS, 4);

  const active8 = ledger.listActiveBattleModels(battleBoardId);
  assert.strictEqual(active8.length, 8);

  const daily8 = planDailyBattleSchedule(active8, { dayKey: "2026-12-11" });
  assert.strictEqual(daily8.schema, DAILY_BATTLE_SCHEDULE_SCHEMA);
  assert.strictEqual(daily8.batchTimeUtc8, "20:00");
  assert.strictEqual(daily8.engineId, "rekart_phys");
  assert.strictEqual(daily8.roundsPerDay, 4);
  assert.strictEqual(daily8.slotsPerMatch, 8);
  assert.strictEqual(daily8.matchesPerRound, 1);
  assert.strictEqual(daily8.totalMatches, 4);
  assert.strictEqual(daily8.rounds.length, 4);
  assert.deepStrictEqual(
    daily8.rounds.map((r) => r.scheduledUtcHour),
    [12, 12, 12, 12]
  );
  assert.deepStrictEqual(
    daily8.rounds.map((r) => r.scheduledUtc8Hour),
    [20, 20, 20, 20]
  );

  for (const round of daily8.rounds) {
    assert.strictEqual(round.matches.length, 1);
    const slots = round.matches[0].slots;
    assert.strictEqual(slots.length, 8);
    assert.strictEqual(new Set(slots.map((s) => s.teamId)).size, 8);
    assert.deepStrictEqual(
      slots.map((s) => s.gridNumber),
      [1, 2, 3, 4, 5, 6, 7, 8]
    );
  }
  for (let i = 1; i <= 8; i += 1) {
    const bal = daily8.slotBalanceByTeam[`team_${i}`];
    assert.strictEqual(bal.appearances, 4);
    assert.strictEqual(bal.distinctSlotsUsed, 4, `team_${i} must get 4 distinct grid slots across 4 daily rounds`);
    assert.strictEqual(bal.frontRowStarts, 2, `team_${i} must get 2 front-row starts across 4 daily rounds`);
    assert.strictEqual(bal.backRowStarts, 2, `team_${i} must get 2 back-row starts across 4 daily rounds`);
    assert.ok(bal.slotCounts.every((c) => c <= 1));
    assert.strictEqual(bal.submissionId, `sub_team_${i}_v1`);
  }

  // Verify 1..32 effective round cap (<= 1 round per distinct track; N=2 -> <=2, N=3 -> <=3) & N=5..7 front/back fairness
  for (let n = 1; n <= 32; n += 1) {
    assert.strictEqual(
      resolveEffectiveBattleRounds({ entrantCount: n, trackCount: 1, requestedRounds: 4 }),
      1,
      `single-track battle_single must run strictly 1 round per batch for N=${n}`
    );
    const expectedMulti = n === 2 ? 2 : n === 3 ? 3 : 4;
    assert.strictEqual(
      resolveEffectiveBattleRounds({ entrantCount: n, trackCount: 12, requestedRounds: 4 }),
      expectedMulti,
      `12-track battle_classic must run ${expectedMulti} distinct-track rounds for N=${n}`
    );
  }
  assert.deepStrictEqual(
    resolveBattleBatchRotationOffsets({ completedBatchesCount: 2, trackCount: 12, effectiveRounds: 4 }),
    { startRoundOffset: 8, trackOffset: 8 }
  );
  assert.deepStrictEqual(
    resolveBattleBatchRotationOffsets({ completedBatchesCount: 1, trackCount: 1, effectiveRounds: 1 }),
    { startRoundOffset: 1, trackOffset: 0 }
  );
  for (const n of [5, 6, 7]) {
    const subEntries = Array.from({ length: n }, (_, idx) => ({
      teamId: `fb_${n}_${idx + 1}`,
      submissionId: `sub_fb_${n}_${idx + 1}`,
    }));
    const schedN = planDailyBattleSchedule(subEntries, { roundsPerDay: 4 });
    const backs = Object.values(schedN.slotBalanceByTeam).map((b) => b.backRowStarts);
    assert.ok(
      Math.max(...backs) - Math.min(...backs) <= 1,
      `N=${n} back-row starts must differ by at most 1 across 4 rounds (got ${backs.join(",")})`
    );
  }

  // Team 1 updates its active battle model (costs 5 pts) —
  // next scheduled batch/round MUST include `sub_team_1_v2`!
  const envTeamAv2 = encryptSubmissionForSeasonVault(
    Buffer.from("team_1_improved_v2_weights", "utf8"),
    pubInfo,
    { teamId: "team_1", submissionId: "sub_team_1_v2", kartId: "demo_kart", submittedAtMs: day3Ms }
  );
  const updateReceipt = ledger.recordEncryptedSubmission({
    teamId: "team_1",
    submissionId: "sub_team_1_v2",
    mode: "battle_update",
    engineId: "rekart_phys",
    leaderboardId: battleBoardId,
    kartId: "demo_kart",
    envelope: envTeamAv2,
    nowMs: day3Ms,
  });
  assert.strictEqual(updateReceipt.quota.cost, 5);
  assert.strictEqual(updateReceipt.replacedActiveSubmissionId, "sub_team_1_v1");

  const updatedPool = ledger.listActiveBattleModels(battleBoardId);
  const nextRoundsSchedule = planDailyBattleSchedule(updatedPool, {
    roundsPerDay: DAILY_BATTLE_ROUNDS - 1,
    startRoundOffset: 1,
    dayKey: "2026-12-11",
  });
  assert.strictEqual(nextRoundsSchedule.rounds.length, 3);
  const team1NextRoundSlot = nextRoundsSchedule.rounds[0].matches[0].slots.find(
    (s) => s.teamId === "team_1"
  );
  assert.ok(team1NextRoundSlot);
  assert.strictEqual(
    team1NextRoundSlot.submissionId,
    "sub_team_1_v2",
    "updated active battle model must enter the next scheduled batch/round"
  );
  assert.strictEqual(nextRoundsSchedule.slotBalanceByTeam.team_1.submissionId, "sub_team_1_v2");
  assert.strictEqual(nextRoundsSchedule.slotBalanceByTeam.team_2.submissionId, "sub_team_2_v1");

  // Full-pool 16-team 8-car schedule: 2 balanced 8-car matches/round, 4 distinct start slots/team,
  // and deterministic opponent mixing across rounds.
  const sixteenActive = Array.from({ length: 16 }, (_, i) => ({
    teamId: `pool_team_${i + 1}`,
    submissionId: `sub_pool_${i + 1}`,
    engineId: "rekart_phys",
  }));
  const daily16 = planDailyBattleSchedule(sixteenActive, { dayKey: "2026-12-11" });
  assert.strictEqual(daily16.rounds.length, 4);
  assert.strictEqual(daily16.matchesPerRound, 2);
  assert.strictEqual(daily16.totalMatches, 8);
  const team1Opponents = new Set();
  for (const round of daily16.rounds) {
    assert.strictEqual(round.matches.length, 2);
    const seenInRound = new Set();
    for (const match of round.matches) {
      assert.strictEqual(match.slots.length, 8);
      const ids = match.slots.map((s) => s.teamId);
      for (const id of ids) seenInRound.add(id);
      if (ids.includes("pool_team_1")) {
        for (const id of ids) {
          if (id !== "pool_team_1") team1Opponents.add(id);
        }
      }
    }
    assert.strictEqual(seenInRound.size, 16, "every active team must race in every full-pool round");
  }
  assert.ok(
    team1Opponents.size > 7,
    `16-team 4-round schedule must mix opponents across matches (got ${team1Opponents.size} distinct opponents)`
  );
  for (const entry of sixteenActive) {
    const bal = daily16.slotBalanceByTeam[entry.teamId];
    assert.strictEqual(bal.appearances, 4);
    assert.strictEqual(bal.distinctSlotsUsed, 4, `${entry.teamId} must occupy 4 distinct 1..8 grid slots`);
  }

  // Full 32-team 4-round schedule (4 parallel 8-car tables/round, 16 matches/day, 4 distinct slots/team)
  // plus batchHourUtc8 wrap/validation edge cases.
  const thirtyTwoActive = Array.from({ length: 32 }, (_, i) => ({
    teamId: `pool32_team_${i + 1}`,
    submissionId: `sub_pool32_${i + 1}`,
    engineId: "rekart_phys",
  }));
  const daily32 = planDailyBattleSchedule(thirtyTwoActive, { dayKey: "2026-12-11" });
  assert.strictEqual(daily32.rounds.length, 4);
  assert.strictEqual(daily32.matchesPerRound, 4);
  assert.strictEqual(daily32.totalMatches, 16);
  assert.strictEqual(daily32.batchTimeUtc8, "20:00");
  const pool32Opponents = new Set();
  for (const round of daily32.rounds) {
    assert.strictEqual(round.matches.length, 4);
    for (const match of round.matches) {
      assert.strictEqual(match.slots.length, 8);
      const ids = match.slots.map((s) => s.teamId);
      if (ids.includes("pool32_team_1")) {
        for (const id of ids) {
          if (id !== "pool32_team_1") pool32Opponents.add(id);
        }
      }
    }
  }
  assert.ok(pool32Opponents.size >= 16, `32-team 4-round schedule must mix across tables (got ${pool32Opponents.size})`);
  for (const entry of thirtyTwoActive) {
    const bal = daily32.slotBalanceByTeam[entry.teamId];
    assert.strictEqual(bal.appearances, 4);
    assert.strictEqual(bal.distinctSlotsUsed, 4);
  }

  // Custom batchHourUtc8 UTC wrap (0 -> 16 UTC, 7 -> 23 UTC) and strict integer validation
  const midnightBatch = planDailyBattleSchedule(active8, { batchHourUtc8: 0 });
  assert.strictEqual(midnightBatch.batchTimeUtc8, "00:00");
  assert.deepStrictEqual(midnightBatch.rounds.map((r) => r.scheduledUtcHour), [16, 16, 16, 16]);
  assert.deepStrictEqual(midnightBatch.rounds.map((r) => r.scheduledUtc8Hour), [0, 0, 0, 0]);
  const earlyBatch = planDailyBattleSchedule(active8, { batchHourUtc8: 7 });
  assert.strictEqual(earlyBatch.batchTimeUtc8, "07:00");
  assert.deepStrictEqual(earlyBatch.rounds.map((r) => r.scheduledUtcHour), [23, 23, 23, 23]);
  for (const badHour of [-1, 24, 20.5, -0.5, NaN, null, "", false]) {
    assert.throws(
      () => planDailyBattleSchedule(active8, { batchHourUtc8: badHour }),
      /batchHourUtc8 must be an integer in 0\.\.23/
    );
  }

  // Fail-closed schedule checks: duplicate teamId & cross-engine mixing rejected
  assert.throws(
    () =>
      planDailyBattleSchedule([
        { teamId: "dup_team", submissionId: "s1", engineId: "rekart_phys" },
        { teamId: "dup_team", submissionId: "s2", engineId: "rekart_phys" },
      ]),
    (err) => err && err.code === "DUPLICATE_ACTIVE_TEAM"
  );
  assert.throws(
    () =>
      planDailyBattleSchedule([
        { teamId: "eng_a", submissionId: "s1", engineId: "rekart_phys" },
        { teamId: "eng_b", submissionId: "s2", engineId: "kartsim" },
      ]),
    /Cross-engine leaderboard comparison forbidden/
  );

  // Destroyed season vault refuses further unwraps
  seasonVault.destroy();
  assert.strictEqual(seasonVault.destroyed, true);
  assert.throws(
    () => seasonVault.authorizeEnclaveUnwrap(directReport, wrappedKeyBufA, { expectedNonce: directNonce, nowMs: day3Ms }),
    (err) => err && err.code === "KMS_VAULT_DESTROYED"
  );

  console.log(
    `  [10/10] PASS Persistent Season KMS TEE (multi-day async decrypt across Spot VM restart, diskWrites=0, 7 rogue/unattested denials) & Daily ${DAILY_BATTLE_ROUNDS}-Round Full-Pool 8-Car Schedule (20:00 UTC+8 batch, 8-team & 16-team balanced slots + next-batch model update)`
  );
}

async function testDeterministicTimeTrialAndEliminationBrackets() {
  assert.strictEqual(OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK, 1);

  const track = buildSyntheticArenaTrack({ trackId: "tt_multi_attempt", targetDistanceMeters: 12 });

  // 1a. Default official single-pass deterministic Time Trial runs exactly 1 attempt (never re-runs on finish)
  const singleTt = await runTimeTrialEvent({
    runId: "tt_single_attempt_001",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "single_tt",
    tracks: [track],
    maxSteps: 240,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: true,
    racer: { racerId: "bot_fast", teamId: "team_fast", botSpec: { kind: "builtin", policy: "straight" } },
  });
  assert.strictEqual(singleTt.schedule.passed, true);
  assert.strictEqual(singleTt.schedule.trackResults[0].rawResult.attempts, 1);
  assert.strictEqual(singleTt.attemptSummaries.tt_multi_attempt.attempts, 1);
  assert.strictEqual(singleTt.attemptSummaries.tt_multi_attempt.completedAttempts, 1);
  assert.strictEqual(singleTt.attemptSummaries.tt_multi_attempt.stepTimeoutRetries, undefined);
  assert.ok(singleTt.schedule.trackResults[0].finishTimeMs > 0);

  // 1b. Non-STEP_TIMEOUT failure (plain DNF) does NOT trigger any retry
  const dnfTrack = buildSyntheticArenaTrack({ trackId: "tt_dnf_no_retry", targetDistanceMeters: 10000 });
  const dnfTt = await runTimeTrialEvent({
    runId: "tt_dnf_001",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "single_tt",
    tracks: [dnfTrack],
    maxSteps: 8,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racer: { racerId: "bot_dnf", teamId: "team_dnf", botSpec: { kind: "builtin", policy: "straight" } },
  });
  assert.strictEqual(dnfTt.schedule.passed, false);
  assert.strictEqual(dnfTt.schedule.trackResults[0].reason, "DNF");
  assert.strictEqual(dnfTt.attemptSummaries.tt_dnf_no_retry.attempts, 1);
  assert.strictEqual(dnfTt.attemptSummaries.tt_dnf_no_retry.stepTimeoutRetries, undefined);

  // 1c. Transient STEP_TIMEOUT automatically retries ONCE and recovers cleanly
  let transientCalls = 0;
  const transientTt = await runTimeTrialEvent({
    runId: "tt_transient_timeout_001",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "single_tt",
    tracks: [track],
    maxSteps: 240,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racer: { racerId: "bot_fast", teamId: "team_fast", botSpec: { kind: "builtin", policy: "straight" } },
    runMatchImpl: async (opts) => {
      transientCalls += 1;
      if (transientCalls === 1) {
        return {
          egress: {
            engineSha256: "a".repeat(64),
            standings: [{ teamId: "team_fast", racerId: "bot_fast", rank: 1, dnf: true, finishTimeMs: null, distanceMeters: 3 }],
            ksvBytes: null,
            ksvxDoc: null,
          },
          diagnostics: {
            sandboxes: [{
              racerId: "bot_fast",
              teamId: "team_fast",
              finished: false,
              disqualified: true,
              violation: { code: "STEP_TIMEOUT", message: "transient host jitter" },
            }],
          },
        };
      }
      return runBattleMatch(opts);
    },
  });
  assert.strictEqual(transientCalls, 2, "transient STEP_TIMEOUT must retry exactly once");
  assert.strictEqual(transientTt.schedule.passed, true);
  assert.strictEqual(transientTt.attemptSummaries.tt_multi_attempt.attempts, 2);
  assert.strictEqual(transientTt.attemptSummaries.tt_multi_attempt.completedAttempts, 1);
  assert.strictEqual(transientTt.attemptSummaries.tt_multi_attempt.stepTimeoutRetries, 1);
  assert.ok(transientTt.schedule.trackResults[0].finishTimeMs > 0);

  // 1d. Persistent STEP_TIMEOUT fails cleanly after at most 1 retry (never infinite loop)
  let persistentCalls = 0;
  const persistentTt = await runTimeTrialEvent({
    runId: "tt_persistent_timeout_001",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "single_tt",
    tracks: [track],
    maxSteps: 32,
    exportKsv: false,
    racer: { racerId: "bot_hang", teamId: "team_hang", botSpec: { kind: "builtin", policy: "straight" } },
    runMatchImpl: async () => {
      persistentCalls += 1;
      return {
        egress: {
          engineSha256: "a".repeat(64),
          standings: [{ teamId: "team_hang", racerId: "bot_hang", rank: 1, dnf: true, finishTimeMs: null, distanceMeters: 0 }],
          ksvBytes: null,
          ksvxDoc: null,
        },
        diagnostics: {
          sandboxes: [{
            racerId: "bot_hang",
            teamId: "team_hang",
            finished: false,
            disqualified: true,
            violation: { code: "STEP_TIMEOUT", message: "persistent timeout" },
          }],
        },
      };
    },
  });
  assert.strictEqual(persistentCalls, 2, "persistent STEP_TIMEOUT must stop after 1 retry");
  assert.strictEqual(persistentTt.schedule.passed, false);
  assert.strictEqual(persistentTt.schedule.trackResults[0].reason, "STEP_TIMEOUT");
  assert.strictEqual(persistentTt.attemptSummaries.tt_multi_attempt.attempts, 2);
  assert.strictEqual(persistentTt.attemptSummaries.tt_multi_attempt.stepTimeoutRetries, 1);

  // 1e. Explicit `attemptsPerTrack: 3` override capability remains intact and records best finish time cleanly
  const multiTt = await runTimeTrialEvent({
    runId: "tt_multi_attempt_001",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "single_tt",
    tracks: [track],
    attemptsPerTrack: 3,
    maxSteps: 240,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: true,
    racer: { racerId: "bot_fast", teamId: "team_fast", botSpec: { kind: "builtin", policy: "straight" } },
  });
  assert.strictEqual(multiTt.schedule.passed, true);
  assert.strictEqual(multiTt.schedule.trackResults[0].rawResult.attempts, 3);
  assert.strictEqual(multiTt.attemptSummaries.tt_multi_attempt.attempts, 3);
  assert.strictEqual(multiTt.attemptSummaries.tt_multi_attempt.completedAttempts, 3);
  assert.ok(multiTt.schedule.trackResults[0].finishTimeMs > 0);

  // 2. Grouped multi-round elimination tournament honors 8-car per-track cap for 6, 16, and 25 models
  const mockStrength = new Map();
  const runMockHeat = async ({ entries }) => {
    assert.ok(entries.length >= 2 && entries.length <= 8, `heat must have 2..8 cars, got ${entries.length}`);
    const sorted = [...entries].sort(
      (a, b) => (mockStrength.get(b.teamId) || 0) - (mockStrength.get(a.teamId) || 0)
    );
    return sorted.map((e, idx) => ({
      teamId: e.teamId,
      rank: idx + 1,
      dnf: false,
      finishTimeMs: 60_000 - (mockStrength.get(e.teamId) || 0) * 10 + idx,
    }));
  };

  // 6 models -> 1 round direct final
  const pool6 = Array.from({ length: 6 }, (_, i) => {
    const id = `elim6_${i + 1}`;
    mockStrength.set(id, (6 - i) * 10);
    return { teamId: id, engineId: ARENA_ENGINE_IDS.PRIMARY };
  });
  const t6 = await runEliminationTournament(pool6, runMockHeat);
  assert.strictEqual(t6.schema, ELIMINATION_TOURNAMENT_SCHEMA);
  assert.strictEqual(t6.totalRounds, 1);
  assert.strictEqual(t6.standings.length, 6);
  assert.strictEqual(t6.standings[0].teamId, "elim6_1");

  // 16 models -> 2 heats of 8 -> 8-car final
  const pool16 = Array.from({ length: 16 }, (_, i) => {
    const id = `elim16_${i + 1}`;
    mockStrength.set(id, (16 - i) * 10);
    return { teamId: id, engineId: ARENA_ENGINE_IDS.PRIMARY };
  });
  const t16 = await runEliminationTournament(pool16, runMockHeat);
  assert.strictEqual(t16.totalRounds, 2);
  assert.strictEqual(t16.rounds[0].heatCount, 2);
  assert.strictEqual(t16.rounds[1].heatCount, 1);
  assert.strictEqual(t16.rounds[1].entryCount, 8);
  assert.strictEqual(t16.standings.length, 16);
  assert.strictEqual(new Set(t16.standings.map((s) => s.teamId)).size, 16);
  assert.strictEqual(t16.standings[0].teamId, "elim16_1");

  // 25 models -> 4 heats (7/6/6/6) -> 2 semifinals -> 8-car final; zero duplicates or drops
  const pool25 = Array.from({ length: 25 }, (_, i) => {
    const id = `elim25_${i + 1}`;
    mockStrength.set(id, (25 - i) * 10);
    return { teamId: id, engineId: ARENA_ENGINE_IDS.PRIMARY };
  });
  const heats25 = planEliminationHeats(pool25);
  assert.strictEqual(heats25.length, 4);
  assert.ok(heats25.every((h) => h.entries.length <= 8));
  const t25 = await runEliminationTournament(pool25, runMockHeat);
  assert.ok(t25.totalRounds >= 2);
  assert.strictEqual(t25.rounds[t25.totalRounds - 1].isFinal, true);
  assert.ok(t25.rounds[t25.totalRounds - 1].entryCount <= 8);
  assert.strictEqual(t25.standings.length, 25);
  assert.strictEqual(new Set(t25.standings.map((s) => s.teamId)).size, 25);
  assert.strictEqual(t25.standings[0].teamId, "elim25_1");

  console.log(
    "  [11/12] PASS Deterministic Time Trial (OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK=1, STEP_TIMEOUT retry-once & explicit attemptsPerTrack>1) & >8-Car Grouped Multi-Round Elimination Brackets (6 / 16 / 25 entrants)"
  );
}

async function testSixTiersAndThirtyTwoSlotPromotionGauntlet() {
  // 1. 6-Tier Ladder (Master removed) + adaptive top-down activation
  assert.deepStrictEqual(
    ARENA_TIERS.map((t) => t.id),
    ["challenger", "diamond", "platinum", "gold", "silver", "bronze"]
  );
  assert.strictEqual(activeTierCountForSampleSize(0), 0);
  assert.strictEqual(activeTierCountForSampleSize(3), 1);
  assert.strictEqual(activeTierCountForSampleSize(6), 2);
  assert.strictEqual(activeTierCountForSampleSize(12), 3);
  assert.strictEqual(activeTierCountForSampleSize(20), 4);
  assert.strictEqual(activeTierCountForSampleSize(26), 5);
  assert.strictEqual(activeTierCountForSampleSize(32), 6);

  const q32 = computeTierQuotas(32).map((q) => [q.tier.id, q.count]);
  assert.deepStrictEqual(q32, [
    ["challenger", 2],
    ["diamond", 4],
    ["platinum", 6],
    ["gold", 8],
    ["silver", 6],
    ["bronze", 6],
  ]);

  const small5 = assignLeaderboardTiers(["a", "b", "c", "d", "e"].map((teamId) => ({ teamId })));
  assert.deepStrictEqual(small5.activeTiers, ["challenger", "diamond"]);
  assert.strictEqual(small5.entries[0].tier, "challenger");
  assert.strictEqual(small5.entries.some((e) => e.tier === "bronze"), false);

  // 2. Monthly snapshot builder
  const snap = buildMonthlyLeaderboardSnapshot({
    monthKey: "2026-12",
    frozenAt: "2027-01-01T00:00:00+08:00",
    boards: {
      single_tt: [{ teamId: "alpha", bestMs: 71200 }, { teamId: "beta", bestMs: 71800 }],
    },
  });
  assert.strictEqual(snap.schema, MONTHLY_SNAPSHOT_SCHEMA);
  assert.strictEqual(snap.boards.single_tt.champion.teamId, "alpha");
  assert.strictEqual(snap.boards.single_tt.champion.tier, "challenger");

  // 3. Updated board costs (weekly_tt=2, hard_tt=5, popular_tt=5, battle_hard=5, battle_popular=5)
  assert.strictEqual(SUBMISSION_POINT_COSTS.weekly_tt, 2);
  assert.strictEqual(SUBMISSION_POINT_COSTS.hard_tt, 5);
  assert.strictEqual(SUBMISSION_POINT_COSTS.popular_tt, 5);
  assert.strictEqual(SUBMISSION_POINT_COSTS.battle_hard, 5);
  assert.strictEqual(SUBMISSION_POINT_COSTS.battle_popular, 5);

  // 4. Free TT qualifier gate (finish required; DNF rejected)
  const qOk = evaluateBattleQualifier({
    teamId: "chall_1",
    submissionId: "sub_c1",
    requiredTracks: ["village_R01", "forest_R02"],
    ttRuns: [
      { trackId: "village_R01", finished: true, finishTimeMs: 72000 },
      { trackId: "forest_R02", finished: true, finishTimeMs: 91000 },
    ],
  });
  assert.strictEqual(qOk.qualified, true);
  assert.strictEqual(qOk.totalTimeMs, 163000);

  const qDnf = evaluateBattleQualifier({
    teamId: "chall_bad",
    requiredTracks: ["village_R01", "forest_R02"],
    ttRuns: [
      { trackId: "village_R01", finished: true, finishTimeMs: 72000 },
      { trackId: "forest_R02", finished: false, finishTimeMs: null },
    ],
  });
  assert.strictEqual(qDnf.qualified, false);
  assert.deepStrictEqual(qDnf.failedTracks, ["forest_R02"]);

  // 5. Daily challenger cap (10 qualified -> top 8 selected, 2 deferred)
  const tenChall = Array.from({ length: 10 }, (_, i) => ({
    teamId: `c_${i + 1}`,
    qualified: true,
    totalTimeMs: 80000 - i * 500,
  }));
  const capRes = selectDailyChallengers(tenChall);
  assert.strictEqual(capRes.selected.length, 8);
  assert.strictEqual(capRes.deferred.length, 2);
  assert.strictEqual(capRes.selected[0].teamId, "c_10");

  // 6. Full 32-slot active pool + in-place update widening sigma
  const pool32 = Array.from({ length: MAX_ACTIVE_BATTLE_POOL }, (_, i) => ({
    teamId: `inc_${String(i + 1).padStart(2, "0")}`,
    submissionId: `sub_inc_${i + 1}`,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    rating: 1900 - i * 15,
    sigma: 55,
  }));
  const upd = applyInPlaceModelUpdate(pool32, { teamId: "inc_05", submissionId: "sub_inc_5_v2" });
  assert.strictEqual(upd.replaced, true);
  assert.strictEqual(upd.previousSubmissionId, "sub_inc_5");
  const updatedRow = upd.activePool.find((e) => e.teamId === "inc_05");
  assert.strictEqual(updatedRow.submissionId, "sub_inc_5_v2");
  assert.ok(updatedRow.sigma >= 160, "in-place model update must widen sigma for rapid re-rating");

  // 7. Full 32-slot promotion/relegation gauntlet: K=3 (1 table of 8, 4 symmetric heats)
  const strength = new Map(pool32.map((e, i) => [e.teamId, 1000 - i * 10]));
  strength.set("darkhorse_a", 995);
  strength.set("darkhorse_b", 990);
  strength.set("weak_new", 10);
  const mockHeat = async ({ entries }) => {
    assert.ok(entries.length <= 8, `gauntlet table must stay <= 8 cars (got ${entries.length})`);
    return [...entries]
      .sort((a, b) => (strength.get(b.teamId) || 0) - (strength.get(a.teamId) || 0))
      .map((e, i) => ({ teamId: e.teamId, rank: i + 1, finishTimeMs: 70000 + i * 250 }));
  };

  const g3 = await runPromotionRelegationGauntlet({
    activePool: pool32,
    challengers: [
      { teamId: "darkhorse_a", qualified: true, totalTimeMs: 70500, engineId: ARENA_ENGINE_IDS.PRIMARY },
      { teamId: "darkhorse_b", qualified: true, totalTimeMs: 70900, engineId: ARENA_ENGINE_IDS.PRIMARY },
      { teamId: "weak_new", qualified: true, totalTimeMs: 85000, engineId: ARENA_ENGINE_IDS.PRIMARY },
    ],
    runHeatFn: mockHeat,
  });
  assert.strictEqual(g3.schema, PROMOTION_GAUNTLET_SCHEMA);
  assert.strictEqual(g3.mode, "single_table_4heat");
  assert.strictEqual(g3.heats.length, 4);
  assert.strictEqual(g3.activePool.length, 32);
  assert.strictEqual(g3.reservePool.length, 3);
  assert.ok(g3.promoted.includes("darkhorse_a") && g3.promoted.includes("darkhorse_b"));
  assert.strictEqual(g3.promoted.includes("weak_new"), false);
  assert.strictEqual(g3.relegated.length, 2);
  assert.ok(g3.reservePool.every((r) => r.status === "reserve" && r.retentionPolicy === "permanent_until_purge"));

  // 8. Full 32-slot promotion/relegation gauntlet: K=6 (14 entrants -> 2 tables x 3 Swiss rounds = 6 heats)
  const sixChall = Array.from({ length: 6 }, (_, i) => {
    const id = `swiss_c${i + 1}`;
    strength.set(id, i < 3 ? 985 - i : 50 - i);
    return { teamId: id, qualified: true, totalTimeMs: 71000 + i * 400, engineId: ARENA_ENGINE_IDS.PRIMARY };
  });
  const g6 = await runPromotionRelegationGauntlet({
    activePool: pool32,
    challengers: sixChall,
    runHeatFn: mockHeat,
  });
  assert.strictEqual(g6.mode, "swiss_2table_3round");
  assert.strictEqual(g6.heats.length, 6);
  assert.strictEqual(g6.activePool.length, 32);
  assert.strictEqual(g6.reservePool.length, 6);
  assert.deepStrictEqual(g6.promoted.sort(), ["swiss_c1", "swiss_c2", "swiss_c3"]);
  assert.strictEqual(g6.relegated.length, 3);
  assert.deepStrictEqual(
    g6.tierSummary.map((t) => [t.tier, t.count]),
    [
      ["challenger", 2],
      ["diamond", 4],
      ["platinum", 6],
      ["gold", 8],
      ["silver", 6],
      ["bronze", 6],
    ]
  );

  console.log(
    "  [12/12] PASS 6-Tier Adaptive Ladder (Challenger..Bronze), Monthly Snapshot & 32-Slot Free-TT + Promotion/Relegation Gauntlet (K=3 4-heat & K=6 Swiss)"
  );
}

async function testStandardJudgeConsumerEndToEnd() {
  assert.deepStrictEqual(resolveBoardTrackIds("single_tt", "village_R01"), ["village_R01"]);
  assert.strictEqual(resolveBoardTrackIds("classic_tt").length, 12);
  assert.strictEqual(resolveBoardTrackIds("hard_tt").length, 19);
  assert.strictEqual(resolveBoardTrackIds("popular_tt").length, 22);
  assert.strictEqual(resolveBoardTrackIds("battle_popular").length, 22);
  assert.strictEqual(resolveBoardTrackIds("all_tt").length, 141);
  assert.strictEqual(resolveBoardTrackIds("weekly_tt").length, 3);

  const kvMap = new Map();
  const memKv = {
    async get(k, type = "text") {
      if (!kvMap.has(k)) return null;
      const v = kvMap.get(k);
      if (type === "arrayBuffer") {
        if (v instanceof ArrayBuffer) return v;
        if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
        const enc = new TextEncoder().encode(String(v));
        return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
      }
      return typeof v === "string" ? v : new TextDecoder().decode(v);
    },
    async put(k, v) {
      kvMap.set(k, v);
    },
    async delete(k) {
      kvMap.delete(k);
    },
  };
  const judgeSecret = "test-e2e-judge-runner-secret-0123456";
  const signSecret = "test-e2e-team-signing-secret-0123456";
  const apiEnv = {
    ARENA_STORE: memKv,
    SEASON_PHASE: "phase0_prep",
    ENCLAVE_MODE: "gateway_prep",
    API_TOKEN_SIGNING_SECRET: signSecret,
    JUDGE_RUNNER_SECRET: judgeSecret,
  };
  const apiFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), apiEnv);
  const teamToken = await mintTeamApiToken({
    team: "apex-zero",
    secret: signSecret,
    expUnixSec: Math.floor(Date.now() / 1000) + 3600,
  });

  const ruleBotDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "starter-kit", "01_rule_bot");
  const upRes = await submitSubmission({
    inputPath: ruleBotDir,
    privacy: "standard",
    endpoint: "https://api.arena.rekart.racing",
    board: "single_tt",
    trackId: "village_R01",
    team: "apex-zero",
    token: teamToken,
    skipVerify: true,
    fetchImpl: apiFetch,
  });
  assert.strictEqual(upRes.ok, true, JSON.stringify(upRes.errors));
  const subId = upRes.upload.receipt.submissionId;

  const cycleRes = await runJudgeWorkerCycle({
    endpoint: "https://api.arena.rekart.racing",
    secret: judgeSecret,
    runnerId: "e2e-test-runner",
    allowSynthetic: true,
    attemptsPerTrack: 1,
    concurrency: 1,
    maxSteps: 360,
    fetchImpl: apiFetch,
  });
  assert.strictEqual(cycleRes.ok, true);
  assert.strictEqual(cycleRes.processedCount, 1);
  assert.strictEqual(cycleRes.processed[0].submissionId, subId);

  const subCheck = await (
    await apiFetch(`https://api.arena.rekart.racing/v1/submissions/${subId}`, {
      headers: { Authorization: `Bearer ${teamToken}` },
    })
  ).json();
  assert.ok(subCheck.submission.status === "scored" || subCheck.submission.status === "failed");
  assert.ok(subCheck.submission.evaluation && typeof subCheck.submission.evaluation.passed === "boolean");

  // Negative security checks: fail-closed missing/mismatched SHA-256, O_NOFOLLOW symlink rejection,
  // untrusted packageUrl rejection, and transient 503 download NOT permanently failing submission
  const tmpSecDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-judge-sec-"));
  try {
    const dummyZip = path.join(tmpSecDir, "dummy.zip");
    fs.writeFileSync(dummyZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]));
    const noShaRes = await evaluateLocalStandardJob({
      job: { submissionId: "sub_nosha_0001", board: "single_tt", team: "apex-zero" },
      zipPath: dummyZip,
      allowSynthetic: true,
    });
    assert.strictEqual(noShaRes.passed, false);
    assert.strictEqual(noShaRes.failureCode, "PACKAGE_SHA_MISSING");

    const badShaRes = await evaluateLocalStandardJob({
      job: { submissionId: "sub_badsha_0001", board: "single_tt", team: "apex-zero", packageSha256: "f".repeat(64) },
      zipPath: dummyZip,
      allowSynthetic: true,
    });
    assert.strictEqual(badShaRes.passed, false);
    assert.strictEqual(badShaRes.failureCode, "PACKAGE_SHA_MISMATCH");

    if (process.platform !== "win32") {
      const targetJson = path.join(tmpSecDir, "secret.json");
      const symJson = path.join(tmpSecDir, "result.json");
      fs.writeFileSync(targetJson, '{"secret":"host-secret"}\n', "utf8");
      fs.symlinkSync(targetJson, symJson);
      assert.throws(() => safeReadNoFollowJson(symJson), /ELOOP|symlink/i);
    }

    // Untrusted packageUrl MUST be rejected BEFORE any fetch with Authorization header!
    let evilFetched = false;
    await assert.rejects(
      () =>
        runJudgeWorkerCycle({
          endpoint: "https://api.arena.rekart.racing",
          secret: judgeSecret,
          fetchImpl: async (u) => {
            if (String(u).endsWith("/v1/judge/claim")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    submissionId: "sub_evil_0001",
                    board: "single_tt",
                    team: "apex-zero",
                    packageSha256: "a".repeat(64),
                    packageUrl: "@attacker.example/steal",
                    resultUrl: "/v1/judge/submissions/sub_evil_0001/result",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            evilFetched = true;
            return new Response("no", { status: 500 });
          },
        }),
      /Refusing untrusted job endpoint URLs/
    );
    assert.strictEqual(evilFetched, false);

    // Transient HTTP 503 package download MUST throw (leaving lease to retry) instead of POSTing failed result
    let postedPermanentFail = false;
    await assert.rejects(
      () =>
        runJudgeWorkerCycle({
          endpoint: "https://api.arena.rekart.racing",
          secret: judgeSecret,
          fetchImpl: async (u) => {
            if (String(u).endsWith("/v1/judge/claim")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    submissionId: "sub_retry_0001",
                    board: "single_tt",
                    team: "apex-zero",
                    packageSha256: "a".repeat(64),
                    packageUrl: "/v1/judge/submissions/sub_retry_0001/package",
                    resultUrl: "/v1/judge/submissions/sub_retry_0001/result",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            if (String(u).endsWith("/package")) {
              return new Response("upstream busy", { status: 503 });
            }
            postedPermanentFail = true;
            return new Response("{}", { status: 200 });
          },
        }),
      /Transient package download HTTP 503/
    );
    assert.strictEqual(postedPermanentFail, false);
  } finally {
    fs.rmSync(tmpSecDir, { recursive: true, force: true });
  }

  console.log(
    `  [13/14] PASS Standard-Channel Judge Consumer E2E (submit -> claim -> download -> verify + live rekart_phys -> result=${subCheck.submission.status}, SHA/symlink/URL/503 guards OK)`
  );
}

async function testConfidentialJudgeConsumerEndToEnd() {
  // 1. Self-contained local-sim full E2E loop (`publishAttestation -> CLI --privacy confidential -> worker -> judge-confidential-cli -> RAM decrypt -> rekart_phys -> leaderboard`)
  const selfTest = await runLocalSimConfidentialSelfTest({
    inputPath: RULE_BOT_DIR,
    board: "single_tt",
    trackId: "village_R01",
    team: "sev-local-sim",
    attemptsPerTrack: 1,
    maxSteps: 360,
  });
  assert.strictEqual(selfTest.ok, true);
  assert.strictEqual(selfTest.cycle.processedCount, 1);
  assert.strictEqual(selfTest.cycle.diskWrites, 0);
  assert.strictEqual(selfTest.cycle.processed[0].passed, true);
  assert.ok(selfTest.cycle.processed[0].finishTimeMs > 0);
  assert.strictEqual(selfTest.cycle.processed[0].unwrapMode, TEE_SEASON_KEY_MODE);
  assert.strictEqual(selfTest.enclaveStats.diskWrites, 0);
  assert.strictEqual(selfTest.enclaveStats.decryptedCount, 1);
  assert.strictEqual(selfTest.vaultStats.unwrapCount, 1);
  assert.strictEqual(selfTest.vaultStats.deniedCount, 0);
  assert.strictEqual(selfTest.leaderboard.count, 1);
  assert.strictEqual(selfTest.leaderboard.entries[0].team, "sev-local-sim");
  assert.strictEqual(selfTest.leaderboard.entries[0].rank, 1);
  assert.strictEqual(selfTest.leaderboard.entries[0].tier, "challenger");

  // 2. Multi-backend (`kv-json` + `kv-binary` + `r2`) confidential consumer E2E + buffer zeroization + shared leaderboard
  const kvMap = new Map();
  const memKv = {
    async get(k, type = "text") {
      if (!kvMap.has(k)) return null;
      const v = kvMap.get(k);
      if (type === "arrayBuffer") {
        if (v instanceof ArrayBuffer) return v.slice(0);
        if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
        const enc = new TextEncoder().encode(String(v));
        return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
      }
      return typeof v === "string" ? v : new TextDecoder().decode(v);
    },
    async put(k, v) {
      kvMap.set(k, v);
    },
    async delete(k) {
      kvMap.delete(k);
    },
  };
  const r2Objects = new Map();
  const r2Mp = new Map();
  let r2Seq = 0;
  const memR2 = {
    async head(key) {
      const rec = r2Objects.get(key);
      return rec ? { key, size: rec.byteLength, checksums: {} } : null;
    },
    async get(key, opts = {}) {
      const rec = r2Objects.get(key);
      if (!rec) return null;
      const slice =
        opts && opts.range
          ? rec.subarray(opts.range.offset, opts.range.offset + opts.range.length)
          : rec;
      return {
        key,
        size: slice.byteLength,
        body: new ReadableStream({
          start(c) {
            c.enqueue(slice);
            c.close();
          },
        }),
        async arrayBuffer() {
          return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        },
      };
    },
    async delete(key) {
      r2Objects.delete(key);
    },
    async createMultipartUpload(key) {
      const uploadId = `mpu_${++r2Seq}`;
      r2Mp.set(uploadId, { key, parts: new Map() });
      return { key, uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      return {
        async uploadPart(partNumber, data) {
          const arr = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
          const etag = `"${crypto.createHash("md5").update(arr).digest("hex")}"`;
          r2Mp.get(uploadId).parts.set(partNumber, { bytes: arr, etag });
          return { partNumber, etag };
        },
        async complete(parts) {
          const mp = r2Mp.get(uploadId);
          const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
          const total = sorted.reduce((acc, p) => acc + mp.parts.get(p.partNumber).bytes.byteLength, 0);
          const out = new Uint8Array(total);
          let off = 0;
          for (const p of sorted) {
            const b = mp.parts.get(p.partNumber).bytes;
            out.set(b, off);
            off += b.byteLength;
          }
          r2Objects.set(key, out);
          r2Mp.delete(uploadId);
          return { key, size: out.byteLength };
        },
        async abort() {
          r2Mp.delete(uploadId);
        },
      };
    },
  };

  const allowedSha256 = sha256Hex("rekart-judge-conf-e2e-image-v2");
  const allowedSha384 = sha384Hex("rekart-judge-conf-e2e-sev-snp-launch");
  const hwSigner = createSimulatedSevSnpSigner({ keyId: "amd-sev-snp-e2e-v2" });
  const seasonVault = createAttestedSeasonKeyVault({
    seasonId: "rekart-season-e2e",
    allowedMeasurementSha256: allowedSha256,
    allowedLaunchMeasurementSha384: allowedSha384,
    trustedRootPublicKeyPem: hwSigner.rootPublicKeyPem,
  });
  const enclave = createTeeEnclave({
    measurementSha256: allowedSha256,
    launchMeasurementSha384: allowedSha384,
    attestationSigner: hwSigner,
  });
  const gwEd = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const confSecret = "test-confidential-judge-secret-9876543210";
  const signSecret = "test-conf-e2e-signing-secret-0123456789";
  const baseApiEnv = {
    ARENA_STORE: memKv,
    SEASON_PHASE: "phase1_live",
    ENCLAVE_MODE: "sev_snp_live",
    CONFIDENTIAL_JUDGE_SECRET: confSecret,
    JUDGE_RUNNER_SECRET: "test-standard-judge-secret-111111111111",
    ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(gwEd.privateKey).toString("base64"),
    ATTESTATION_ROOT_PUBKEY_PEM: gwEd.publicKey,
    API_TOKEN_SIGNING_SECRET: signSecret,
  };
  const kvFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), baseApiEnv);
  const r2Fetch = (u, init = {}) =>
    handleArenaApiRequest(new Request(u, init), { ...baseApiEnv, ARENA_R2: memR2 });

  const tmpConfDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-conf-e2e-"));
  try {
    // Build & parse synthetic 1184-byte AMD SEV-SNP raw hardware report
    const snpBuf = Buffer.alloc(1184, 0);
    snpBuf.writeUInt32LE(2, 0);
    snpBuf.writeUInt32LE(0x30000, 8); // debug bit 19 == 0 -> debugDisabled=true
    Buffer.from(allowedSha384, "hex").copy(snpBuf, 144);
    const parsedSnp = parseRawSnpReport(snpBuf);
    assert.strictEqual(parsedSnp.policyFlags.debugDisabled, true);
    assert.strictEqual(parsedSnp.launchMeasurementSha384, allowedSha384);

    // Debug-bit set in raw SNP report MUST decode debugDisabled=false!
    const badSnpBuf = Buffer.from(snpBuf);
    badSnpBuf.writeUInt32LE(0x30000 | (1 << 19), 8);
    assert.strictEqual(parseRawSnpReport(badSnpBuf).policyFlags.debugDisabled, false);

    // Publish hardware attestation snapshot with verbatim snpReportBase64 + vcekCertChainPem + pkSeasonPem
    const mockVcek = "-----BEGIN CERTIFICATE-----\nMIIBVCEKSIME2E\n-----END CERTIFICATE-----";
    await publishConfidentialAttestation({
      endpoint: "https://api.arena.rekart.racing",
      secret: confSecret,
      attestationPayload: {
        platform: "amd-sev-snp",
        measurementSha256: allowedSha256,
        launchMeasurementSha384: allowedSha384,
        publicKeyPem: seasonVault.pkSeasonPem,
        snpReportBase64: snpBuf.toString("base64"),
        vcekCertChainPem: mockVcek,
        seasonId: seasonVault.seasonId,
        keyMode: TEE_SEASON_KEY_MODE,
        policyFlags: parsedSnp.policyFlags,
      },
      fetchImpl: kvFetch,
    });

    const teamTok = await mintTeamApiToken({
      team: "sev-multi-backend",
      secret: signSecret,
      expUnixSec: Math.floor(Date.now() / 1000) + 3600,
    });
    const packedZipPath = path.join(tmpConfDir, "rule-bot.zip");
    packSubmissionZip(RULE_BOT_DIR, packedZipPath);
    const ruleBotZipBytes = fs.readFileSync(packedZipPath);

    // Fetch live gateway attestation & encrypt rule-bot.zip locally
    const liveAtt = await (
      await kvFetch("https://api.arena.rekart.racing/v1/attestation?nonce=multi_backend_nonce_01")
    ).json();
    assert.strictEqual(liveAtt.snpReportBase64, snpBuf.toString("base64"));
    assert.strictEqual(liveAtt.vcekCertChainPem, mockVcek);

    const encRes = encryptSubmissionForTee(ruleBotZipBytes, liveAtt, {
      expectedMeasurementSha256: allowedSha256,
      expectedLaunchMeasurementSha384: allowedSha384,
      expectedNonce: liveAtt.nonce,
      trustedRootPublicKeyPem: gwEd.publicKey,
    });
    assert.strictEqual(encRes.ok, true);

    // Upload #1 via kv-binary & Upload #2 via r2
    const binUp = await uploadEncryptedEnvelopeBinary(
      "https://api.arena.rekart.racing",
      encRes.envelope,
      {
        board: "single_tt",
        trackId: "village_R01",
        team: "sev-multi-backend",
        token: teamTok,
        fetchImpl: kvFetch,
      }
    );
    assert.strictEqual(binUp.receipt.storageBackend, "kv-binary");
    const r2Up = await uploadEncryptedEnvelopeBinary(
      "https://api.arena.rekart.racing",
      encRes.envelope,
      {
        board: "single_tt",
        trackId: "forest_R02",
        team: "sev-multi-backend",
        token: teamTok,
        fetchImpl: r2Fetch,
      }
    );
    assert.strictEqual(r2Up.receipt.storageBackend, "r2");

    // Drain BOTH kv-binary and r2 confidential jobs through judge-confidential-cli in RAM (diskWrites === 0)!
    const multiCycle = await runConfidentialJudgeCycle({
      mode: "local-sim",
      endpoint: "https://api.arena.rekart.racing",
      secret: confSecret,
      runnerId: "sev-cvm-multi",
      enclave,
      seasonKeyVault: seasonVault,
      allowSynthetic: true,
      attemptsPerTrack: 1,
      concurrency: 1,
      maxSteps: 360,
      fetchImpl: r2Fetch,
    });
    assert.strictEqual(multiCycle.ok, true);
    assert.strictEqual(multiCycle.processedCount, 2);
    assert.strictEqual(multiCycle.diskWrites, 0);
    assert.strictEqual(multiCycle.processed[0].storageBackend, "kv-binary");
    assert.strictEqual(multiCycle.processed[0].passed, true);
    assert.strictEqual(multiCycle.processed[1].storageBackend, "r2");
    assert.strictEqual(multiCycle.processed[1].passed, true);
    assert.strictEqual(enclave.stats.diskWrites, 0);
    assert.strictEqual(enclave.stats.decryptedCount, 2);
    assert.strictEqual(seasonVault.stats.unwrapCount, 2);

    // Confirm teeAttestationSummary persisted on scored confidential submission metadata
    const scoredMeta = await (
      await r2Fetch(`https://api.arena.rekart.racing/v1/submissions/${r2Up.receipt.submissionId}`, {
        headers: { Authorization: `Bearer ${teamTok}` },
      })
    ).json();
    assert.strictEqual(scoredMeta.submission.status, "scored");
    assert.strictEqual(scoredMeta.submission.evaluation.teeAttestationSummary.platform, "amd-sev-snp");
    assert.strictEqual(scoredMeta.submission.evaluation.teeAttestationSummary.unwrapMode, TEE_SEASON_KEY_MODE);

    // 3. Explicit RAM buffer zeroization proof & GCP Cloud KMS REST asymmetricDecrypt unwrapper test
    const kmsRsa = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const kmsResource =
      "projects/rekart-test-proj/locations/asia-east1/keyRings/rekart/cryptoKeys/season/cryptoKeyVersions/1";
    assert.throws(
      () => createGcpCloudKmsUnwrapper({ kmsKeyVersion: "invalid/kms/path" }),
      /invalid GCP Cloud KMS/i
    );
    const kmsUnwrapper = createGcpCloudKmsUnwrapper({
      kmsKeyVersion: kmsResource,
      accessTokenProvider: async () => "mock-wif-gcp-access-token",
      fetchImpl: async (u, init = {}) => {
        assert.strictEqual(init.headers.Authorization, "Bearer mock-wif-gcp-access-token");
        if (String(u).endsWith("/publicKey")) {
          return new Response(
            JSON.stringify({
              pem: kmsRsa.publicKey,
              algorithm: "RSA_DECRYPT_OAEP_2048_SHA256",
              protectionLevel: "HSM",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (String(u).endsWith(":asymmetricDecrypt")) {
          const reqBody = JSON.parse(String(init.body || "{}"));
          const pt = crypto.privateDecrypt(
            {
              key: kmsRsa.privateKey,
              padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
              oaepHash: "sha256",
            },
            Buffer.from(reqBody.ciphertext, "base64")
          );
          return new Response(JSON.stringify({ plaintext: pt.toString("base64") }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const kmsPub = await kmsUnwrapper.getPublicKeyInfo();
    assert.strictEqual(kmsPub.protectionLevel, "HSM");
    const kmsEnv = encryptSubmissionForSeasonVault(ruleBotZipBytes, {
      seasonId: "rekart-kms-test",
      pkSeasonPem: kmsPub.publicKeyPem,
      pkSeasonSha256: kmsPub.publicKeySha256,
      allowedMeasurementSha256: allowedSha256,
      allowedLaunchMeasurementSha384: allowedSha384,
    });
    const kmsDec = await decryptConfidentialEnvelopeInMemory({
      envelope: kmsEnv,
      gcpKmsUnwrapper: kmsUnwrapper,
      expectedMeasurementSha256: allowedSha256,
      expectedLaunchMeasurementSha384: allowedSha384,
    });
    assert.strictEqual(kmsDec.unwrapMode, "gcp-cloud-kms-sev-snp");
    assert.strictEqual(kmsDec.diskWrites, 0);
    assert.strictEqual(Buffer.compare(kmsDec.plaintextBuffer, ruleBotZipBytes), 0);
    kmsDec.zeroize();
    assert.strictEqual(
      kmsDec.plaintextBuffer.every((b) => b === 0),
      true,
      "zeroize() MUST overwrite every plaintext byte in RAM to 0x00"
    );

    // 4. Negative security guards: untrusted envelopeUrl rejected before fetch; transient 503 throws without permanent fail;
    //    rogue enclave measurement rejected by seasonKeyVault (KMS_ATTESTATION_DENIED)
    let leakedAuthFetch = false;
    await assert.rejects(
      () =>
        runConfidentialJudgeCycle({
          mode: "local-sim",
          endpoint: "https://api.arena.rekart.racing",
          secret: confSecret,
          enclave,
          seasonKeyVault: seasonVault,
          fetchImpl: async (u) => {
            if (String(u).endsWith("/v1/judge/confidential/claim")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    submissionId: "sub_evil_conf01",
                    board: "single_tt",
                    team: "sev-team",
                    ciphertextSha256: "a".repeat(64),
                    envelopeUrl: "@evil.example/steal-secret",
                    resultUrl: "/v1/judge/confidential/submissions/sub_evil_conf01/result",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            leakedAuthFetch = true;
            return new Response("no", { status: 500 });
          },
        }),
      /Refusing untrusted confidential job URLs/
    );
    assert.strictEqual(leakedAuthFetch, false);

    let postedFailOn503 = false;
    await assert.rejects(
      () =>
        runConfidentialJudgeCycle({
          mode: "local-sim",
          endpoint: "https://api.arena.rekart.racing",
          secret: confSecret,
          enclave,
          seasonKeyVault: seasonVault,
          fetchImpl: async (u) => {
            if (String(u).endsWith("/v1/judge/confidential/claim")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    submissionId: "sub_503_conf01",
                    board: "single_tt",
                    team: "sev-team",
                    ciphertextSha256: "a".repeat(64),
                    envelopeUrl: "/v1/judge/confidential/submissions/sub_503_conf01/envelope",
                    resultUrl: "/v1/judge/confidential/submissions/sub_503_conf01/result",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            if (String(u).endsWith("/envelope")) {
              return new Response("retry later", { status: 503 });
            }
            postedFailOn503 = true;
            return new Response("{}", { status: 200 });
          },
        }),
      /Transient confidential envelope download HTTP 503/
    );
    assert.strictEqual(postedFailOn503, false);

    const rogueEnclave = createTeeEnclave({
      measurementSha256: sha256Hex("tampered-rogue-cvm-image"),
      launchMeasurementSha384: allowedSha384,
      attestationSigner: hwSigner,
    });
    try {
      await assert.rejects(
        () =>
          decryptConfidentialEnvelopeInMemory({
            envelope: encRes.envelope,
            enclave: rogueEnclave,
            seasonKeyVault: seasonVault,
          }),
        (err) => err && (err.code === "MEASUREMENT_MISMATCH" || err.code === "KMS_ATTESTATION_DENIED")
      );
      assert.strictEqual(rogueEnclave.stats.decryptedCount, 0);
    } finally {
      rogueEnclave.destroy();
    }

    // 5. T2 Security Review Regressions (P0-1, P0-2, P0-3, P1-3, P1-4, P2-3, P2-4)
    // P0-1: Dockerfile.judge MUST bundle all runtime/registry/confidential-cli dependencies for cos-stable containerized execution
    const dockerfileText = fs.readFileSync(DOCKERFILE_PATH, "utf8");
    for (const reqCopy of [
      "arena/byoa/official-hashes.mjs",
      "arena/byoa/track-runtime.mjs",
      "arena/byoa/track-pools.json",
      "arena/registry/weekly-tracks.json",
      "arena/judge/judge-confidential-cli.mjs",
      "arena/judge/replay-artifacts.mjs",
    ]) {
      assert.ok(
        dockerfileText.includes(reqCopy),
        `Dockerfile.judge must COPY ${reqCopy} for self-contained cos-stable execution`
      );
    }

    // P0-2: validateDockerImageDigestRef rejects mutable tags, leading '-', commas, spaces, shell metachars
    assert.strictEqual(
      validateDockerImageDigestRef(`ghcr.io/rekart/judge@sha256:${"a".repeat(64)}`),
      `ghcr.io/rekart/judge@sha256:${"a".repeat(64)}`
    );
    for (const badRef of [
      "ghcr.io/rekart/judge:latest",
      `-v@sha256:${"a".repeat(64)}`,
      `ghcr.io/rekart/judge@sha256:${"a".repeat(64)},enable-oslogin=TRUE`,
      `ghcr.io/rekart/judge@sha256:${"a".repeat(64)};id`,
      `ghcr.io/rekart/judge@sha256:${"a".repeat(63)}`,
      "",
    ]) {
      assert.throws(
        () => validateDockerImageDigestRef(badRef),
        (err) => err && err.code === "INVALID_DOCKER_IMAGE",
        `Must reject unsafe docker image ref "${badRef}"`
      );
    }

    // P0-3: Independent AND measurement enforcement + authenticated AAD binding against outer-header rewrite!
    // (a) SHA-256 matches, SHA-384 mismatches -> MUST fail closed
    await assert.rejects(
      () =>
        decryptConfidentialEnvelopeInMemory({
          envelope: kmsEnv,
          gcpKmsUnwrapper: kmsUnwrapper,
          expectedMeasurementSha256: allowedSha256,
          expectedLaunchMeasurementSha384: "0".repeat(96),
        }),
      (err) => err && err.code === "MEASUREMENT_MISMATCH"
    );
    // (b) SHA-256 unset, SHA-384 mismatches -> MUST STILL enforce SHA-384!
    await assert.rejects(
      () =>
        decryptConfidentialEnvelopeInMemory({
          envelope: kmsEnv,
          gcpKmsUnwrapper: kmsUnwrapper,
          expectedMeasurementSha256: "",
          expectedLaunchMeasurementSha384: "0".repeat(96),
        }),
      (err) => err && err.code === "MEASUREMENT_MISMATCH"
    );
    // (c) Untrusted gateway rewrites outer measurement headers to match active enclave, while authenticated AAD still carries old/other measurement!
    const rogueMeas256 = sha256Hex("old-untrusted-judge-image");
    const forgedAadEnv = encryptSubmissionForSeasonVault(ruleBotZipBytes, {
      seasonId: "rekart-kms-test",
      pkSeasonPem: kmsPub.publicKeyPem,
      pkSeasonSha256: kmsPub.publicKeySha256,
      allowedMeasurementSha256: rogueMeas256,
      allowedLaunchMeasurementSha384: allowedSha384,
    });
    const rewrittenOuterEnv = {
      ...forgedAadEnv,
      measurementSha256: allowedSha256,
      allowedMeasurementSha256: allowedSha256,
    };
    await assert.rejects(
      () =>
        decryptConfidentialEnvelopeInMemory({
          envelope: rewrittenOuterEnv,
          gcpKmsUnwrapper: kmsUnwrapper,
          expectedMeasurementSha256: allowedSha256,
          expectedLaunchMeasurementSha384: allowedSha384,
        }),
      (err) => err && err.code === "MEASUREMENT_MISMATCH" && /authenticated AAD/i.test(err.message)
    );
    // (d) Mismatched KMS key digest rejected BEFORE calling KMS asymmetricDecrypt!
    let kmsDecryptCalledOnKeyMismatch = false;
    const keyMismatchUnwrapper = createGcpCloudKmsUnwrapper({
      kmsKeyVersion: kmsResource,
      accessTokenProvider: async () => "tok",
      fetchImpl: async (u) => {
        if (String(u).endsWith("/publicKey")) {
          return new Response(
            JSON.stringify({
              pem: kmsRsa.publicKey,
              algorithm: "RSA_DECRYPT_OAEP_2048_SHA256",
              protectionLevel: "HSM",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        kmsDecryptCalledOnKeyMismatch = true;
        return new Response("{}", { status: 200 });
      },
    });
    await assert.rejects(
      () =>
        decryptConfidentialEnvelopeInMemory({
          envelope: { ...kmsEnv, pkSeasonSha256: "f".repeat(64) },
          gcpKmsUnwrapper: keyMismatchUnwrapper,
          expectedMeasurementSha256: allowedSha256,
          expectedLaunchMeasurementSha384: allowedSha384,
        }),
      (err) => err && err.code === "KEY_MISMATCH"
    );
    assert.strictEqual(kmsDecryptCalledOnKeyMismatch, false, "Must reject mismatched key digest BEFORE calling Cloud KMS unwrap");

    // P1-3: Cloud KMS MUST fail closed unless protectionLevel === "HSM" and algorithm is RSA_DECRYPT_OAEP_*_SHA256
    for (const [doc, expectedCode] of [
      [{ pem: kmsRsa.publicKey, algorithm: "RSA_DECRYPT_OAEP_2048_SHA256", protectionLevel: "SOFTWARE" }, "KMS_NOT_HSM_BACKED"],
      [{ pem: kmsRsa.publicKey, algorithm: "RSA_DECRYPT_OAEP_2048_SHA256" }, "KMS_NOT_HSM_BACKED"],
      [{ pem: kmsRsa.publicKey, algorithm: "RSA_DECRYPT_OAEP_2048_SHA512", protectionLevel: "HSM" }, "KMS_UNSUPPORTED_ALGORITHM"],
    ]) {
      const badKms = createGcpCloudKmsUnwrapper({
        kmsKeyVersion: kmsResource,
        accessTokenProvider: async () => "tok",
        fetchImpl: async () => new Response(JSON.stringify(doc), { status: 200 }),
      });
      await assert.rejects(
        () => badKms.getPublicKeyInfo(),
        (err) => err && err.code === expectedCode,
        `Expected ${expectedCode} for KMS key doc ${JSON.stringify(doc)}`
      );
    }

    // P1-3: Confidential Space Workload Identity Pool STS token exchange test
    const fakeAttTokenPath = path.join(tmpConfDir, "attestation_verifier_claims_token");
    fs.writeFileSync(fakeAttTokenPath, "eyJhbGciOiJSUzI1NiJ9.eyJod21vZGVsIjoiR0NQX0FNRF9TRVZfU05QIn0.sig", "utf8");
    const stsToken = await exchangeConfidentialSpaceTokenForGcpAccessToken({
      wipAudience: "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/rekart-tee/providers/cspace",
      csTokenPath: fakeAttTokenPath,
      fetchImpl: async (u, init = {}) => {
        assert.strictEqual(String(u), "https://sts.googleapis.com/v1/token");
        const body = JSON.parse(String(init.body || "{}"));
        assert.strictEqual(body.grantType, "urn:ietf:params:oauth:grant-type:token-exchange");
        assert.strictEqual(body.subjectTokenType, "urn:ietf:params:oauth:token-type:jwt");
        assert.ok(body.subjectToken.startsWith("eyJ"));
        return new Response(JSON.stringify({ access_token: "sts-attested-kms-token-001" }), { status: 200 });
      },
    });
    assert.strictEqual(stsToken, "sts-attested-kms-token-001");

    // P1-4: validateEndpointUrl enforces HTTPS for non-loopback and rejects userinfo/query/hash
    assert.strictEqual(validateEndpointUrl("https://api.arena.rekart.racing/"), "https://api.arena.rekart.racing");
    assert.strictEqual(validateEndpointUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
    for (const [badEp, expectedCode] of [
      ["http://api.arena.rekart.racing", "INSECURE_ENDPOINT_URL"],
      ["https://user:pass@api.arena.rekart.racing", "INVALID_ENDPOINT_URL"],
      ["https://api.arena.rekart.racing?foo=bar", "INVALID_ENDPOINT_URL"],
      ["https://api.arena.rekart.racing#frag", "INVALID_ENDPOINT_URL"],
      ["ftp://api.arena.rekart.racing", "INSECURE_ENDPOINT_URL"],
    ]) {
      assert.throws(
        () => validateEndpointUrl(badEp),
        (err) => err && err.code === expectedCode,
        `Must reject unsafe endpoint "${badEp}" with ${expectedCode}`
      );
    }

    // P1-4: assertTmpfsBackedDir MUST reject symlinks (SYMLINK_FORBIDDEN) even when allowNonTmpfs=true
    const realSubDir = path.join(tmpConfDir, "real-ram");
    fs.mkdirSync(realSubDir, { recursive: true });
    const symlinkSubDir = path.join(tmpConfDir, "symlink-ram");
    fs.symlinkSync(realSubDir, symlinkSubDir);
    assert.throws(
      () => assertTmpfsBackedDir(symlinkSubDir, { allowNonTmpfs: true }),
      (err) => err && err.code === "SYMLINK_FORBIDDEN"
    );

    // P1-4: Transient Cloud KMS HTTP 503 during decrypt MUST rethrow WITHOUT posting permanent submission failure!
    let postedPermanentFailOnKms503 = false;
    const flakyKms = createGcpCloudKmsUnwrapper({
      kmsKeyVersion: kmsResource,
      accessTokenProvider: async () => "tok",
      fetchImpl: async (u) => {
        if (String(u).endsWith("/publicKey")) {
          return new Response(
            JSON.stringify({
              pem: kmsRsa.publicKey,
              algorithm: "RSA_DECRYPT_OAEP_2048_SHA256",
              protectionLevel: "HSM",
            }),
            { status: 200 }
          );
        }
        return new Response("KMS unavailable", { status: 503 });
      },
    });
    await assert.rejects(
      () =>
        runConfidentialJudgeCycle({
          mode: "gcp-sev-snp",
          endpoint: "https://api.arena.rekart.racing",
          secret: confSecret,
          gcpKmsUnwrapper: flakyKms,
          expectedMeasurementSha256: allowedSha256,
          expectedLaunchMeasurementSha384: allowedSha384,
          fetchImpl: async (u) => {
            if (String(u).endsWith("/v1/judge/confidential/claim")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    submissionId: "sub_kms503_0001",
                    board: "single_tt",
                    team: "sev-team",
                    ciphertextSha256: kmsEnv.ciphertextSha256,
                    measurementSha256: allowedSha256,
                    launchMeasurementSha384: allowedSha384,
                    envelopeUrl: "/v1/judge/confidential/submissions/sub_kms503_0001/envelope",
                    resultUrl: "/v1/judge/confidential/submissions/sub_kms503_0001/result",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            if (String(u).endsWith("/envelope")) {
              return new Response(JSON.stringify(kmsEnv), {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  "X-Storage-Backend": "kv-json",
                  "X-Ciphertext-Sha256": kmsEnv.ciphertextSha256,
                },
              });
            }
            postedPermanentFailOnKms503 = true;
            return new Response("{}", { status: 200 });
          },
        }),
      (err) => err && err.transient === true
    );
    assert.strictEqual(postedPermanentFailOnKms503, false, "Transient KMS 503 must NOT permanently fail queued submission");

    // P2-3: Pre-decompression ZIP bomb guard rejects > 256 entries before inflating (clean structured failure)!
    const manyEntries = {};
    for (let i = 0; i < 260; i += 1) {
      manyEntries[`f_${i}.txt`] = new Uint8Array([0x61]);
    }
    const bombZipBuf = Buffer.from(zipSync(manyEntries, { level: 0 }));
    const bombAudit = await auditPlaintextSubmissionInMemory(bombZipBuf);
    assert.strictEqual(bombAudit.ok, false);
    assert.strictEqual(bombAudit.failureCode, "ZIP_BOMB_REJECTED");

    // P2-4: Mismatched job.submissionId vs job.envelopeUrl MUST be rejected before any envelope fetch!
    let fetchedMismatchedUrl = false;
    await assert.rejects(
      () =>
        runConfidentialJudgeCycle({
          mode: "local-sim",
          endpoint: "https://api.arena.rekart.racing",
          secret: confSecret,
          enclave,
          seasonKeyVault: seasonVault,
          fetchImpl: async (u) => {
            if (String(u).endsWith("/v1/judge/confidential/claim")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    submissionId: "sub_aaaa1111",
                    board: "single_tt",
                    team: "sev-team",
                    ciphertextSha256: "a".repeat(64),
                    envelopeUrl: "/v1/judge/confidential/submissions/sub_bbbb2222/envelope",
                    resultUrl: "/v1/judge/confidential/submissions/sub_aaaa1111/result",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            }
            fetchedMismatchedUrl = true;
            return new Response("{}", { status: 200 });
          },
        }),
      /Refusing untrusted confidential job URLs for sub_aaaa1111/
    );
    assert.strictEqual(fetchedMismatchedUrl, false);
  } finally {
    enclave.destroy();
    seasonVault.destroy();
    fs.rmSync(tmpConfDir, { recursive: true, force: true });
  }

  console.log(
    "  [14/14] PASS Confidential SEV-SNP Batch Consumer E2E (local-sim kv-json/kv-binary/r2 -> RAM unwrap & decrypt diskWrites=0 -> rekart_phys -> shared leaderboard, Cloud KMS unwrap, zeroize, SNP parser & URL/503/rogue guards OK)"
  );
}

async function testNativeUnrestrictedFrequencyTasJudgeEndToEnd() {
  const tmpTasDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-judge-tas-"));
  try {
    // Build an 8 ms (125 Hz) synthetic-track ksvx/v1.1 holding UP for 300 ticks (2400 ms) so synthetic track finishes!
    const demoDoc = buildSampleDemoKsvx({ stepDtMs: 8 });
    demoDoc.schema = "ksvx/v1.1";
    demoDoc.trackId = "village_R01";
    demoDoc.meta = { dualBoostAuto: false };
    const f0 = demoDoc.cars[0].frames[0].slice();
    f0[0] = 0;
    const frames = [f0];
    const frameEvents = [];
    for (let i = 1; i <= 320; i += 1) {
      const f = f0.slice();
      f[0] = i * 8;
      f[12] = 1; // UP
      frames.push(f);
      frameEvents.push(i === 1 ? [{ action: 2, down: true, timeMs: 4 }] : []);
    }
    demoDoc.cars[0].frames = frames;
    demoDoc.cars[0].inputLog = {
      actionSpace: "7bit",
      stepDtMs: 8,
      masks: Array.from({ length: frameEvents.length }, () => 1),
      frameEvents,
    };
    const ksvxPath = path.join(tmpTasDir, "tas_125hz.ksvx");
    fs.writeFileSync(ksvxPath, JSON.stringify(demoDoc), "utf8");

    const subDir = path.join(tmpTasDir, "sub");
    const prep = await prepareSubmissionDir({
      submissionKind: "tas",
      tasReplayPath: ksvxPath,
      team: "tas-judge-team",
      kartId: "demo_kart",
      outDir: subDir,
    });
    assert.strictEqual(prep.ok, true, `prepare TAS failed: ${JSON.stringify(prep.errors)}`);
    const zipPath = path.join(tmpTasDir, "tas_sub.zip");
    const packed = packSubmissionZip(subDir, zipPath);
    const zipBuf = fs.readFileSync(zipPath);

    // 1. Standard judge evaluates unrestricted-frequency TAS ZIP cleanly on synthetic track
    const stdRes = await evaluateLocalStandardJob({
      job: {
        submissionId: "sub_20261213_tasstd01",
        team: "tas-judge-team",
        board: "single_tt",
        trackId: "village_R01",
        kartId: "demo_kart",
        packageSha256: packed.sha256,
      },
      zipPath,
      allowSynthetic: true,
      runnerId: "tas-test-std",
    });
    assert.strictEqual(stdRes.passed, true, `standard TAS judge failed: ${JSON.stringify(stdRes)}`);
    assert.strictEqual(stdRes.tasTag, "TAS");
    assert.strictEqual(stdRes.metrics.submissionKind, "tas");
    assert.strictEqual(stdRes.metrics.stepDtMs, 8);
    assert.strictEqual(stdRes.metrics.sampleRateHz, 125);
    assert.strictEqual(stdRes.metrics.hasActionEvents, true);

    // 2. Confidential in-RAM judge evaluates identical TAS ZIP with exact same finishTimeMs
    const { evaluateConfidentialPlaintextInMemory } = await import("./judge-confidential-cli.mjs");
    const confRes = await evaluateConfidentialPlaintextInMemory({
      job: {
        submissionId: "sub_20261213_tasconf1",
        team: "tas-judge-team",
        board: "single_tt",
        trackId: "village_R01",
        kartId: "demo_kart",
      },
      plaintextBuffer: Buffer.from(zipBuf),
      allowSynthetic: true,
      runnerId: "tas-test-conf",
    });
    assert.strictEqual(confRes.passed, true, `confidential TAS judge failed: ${JSON.stringify(confRes)}`);
    assert.strictEqual(confRes.tasTag, "TAS");
    assert.strictEqual(confRes.finishTimeMs, stdRes.finishTimeMs);
    assert.strictEqual(confRes.metrics.stepDtMs, 8);

    // 3. Battle board must fail closed with TAS_BATTLE_FORBIDDEN
    const battleRes = await evaluateLocalStandardJob({
      job: {
        submissionId: "sub_20261213_tasbtl01",
        team: "tas-judge-team",
        board: "battle_single",
        kartId: "demo_kart",
        packageSha256: packed.sha256,
      },
      zipPath,
      allowSynthetic: true,
      runnerId: "tas-test-std",
    });
    assert.strictEqual(battleRes.passed, false);
    assert.strictEqual(battleRes.failureCode, "TAS_BATTLE_FORBIDDEN");

    // 4. Standalone physics invariant: XUN chargerEligible & sentinel itemId work with empty KART_CATALOG_TUPLES
    const { KART_CATALOG_TUPLES } = await import("../../WebClient/public/engine/catalog-metadata.js");
    const { ARENA_ENGINE_IDS, createArenaEngine } = await import("../../WebClient/public/engine/arena-engine-adapter.js");
    const { resolveOfficialKartRuntimeSpec } = await import("../byoa/official-hashes.mjs");
    const { loadDefaultRekartPhysAssets } = await import("./race-runner.mjs");
    const defaultAssets = loadDefaultRekartPhysAssets();
    const synthTrack = buildSyntheticArenaTrack({ trackId: "xun_meta_check", targetDistanceMeters: 15 });
    const savedWk = KART_CATALOG_TUPLES.whiteknightxun;
    const savedPm = KART_CATALOG_TUPLES.protoxm;
    try {
      delete KART_CATALOG_TUPLES.whiteknightxun;
      delete KART_CATALOG_TUPLES.protoxm;
      const wkSpec = resolveOfficialKartRuntimeSpec("whiteknightxun", {
        ...defaultAssets.demoKart,
        paramStatus: "oracle",
      }).kart;
      const wkEngine = await createArenaEngine({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        engineSha256: defaultAssets.wasmSha256,
        staticGeometry: synthTrack.staticGeometry,
        backendContext: {
          purpose: "product",
          wasmBytes: defaultAssets.wasmBytes,
          wasmModule: defaultAssets.wasmModule,
          sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
          expected: { sha256: defaultAssets.wasmSha256 },
          kart: { id: "whiteknightxun", ...wkSpec },
          track: {
            id: synthTrack.id,
            ktkzBytes: synthTrack.ktkzBytes,
            sidecarBytes: synthTrack.sidecarBytes,
            railBlobBytes: synthTrack.railBlobBytes,
            startPose: synthTrack.startPose,
          },
          query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
          ground: { enabled: true },
          race: { lapCount: 1 },
        },
      });
      await wkEngine.init();
      const wkBackend = wkEngine.backend;
      assert.strictEqual(wkBackend._kart.engineGrade, 9, "XUN engineGrade must be 9 without catalog-metadata.json");
      assert.strictEqual(wkBackend._kart.chargerEligible, true, "XUN chargerEligible must be true without catalog-metadata.json");
      assert.strictEqual(wkBackend._kart.dualEligible, true, "XUN dualEligible must be true without catalog-metadata.json");
      assert.strictEqual("whiteknightxun" in KART_CATALOG_TUPLES, false, "KART_CATALOG_TUPLES must remain untouched");

      const pmSpec = resolveOfficialKartRuntimeSpec("protoxm", {
        ...defaultAssets.demoKart,
        paramStatus: "oracle",
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      }).kart;
      const pmEngine = await createArenaEngine({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        engineSha256: defaultAssets.wasmSha256,
        staticGeometry: synthTrack.staticGeometry,
        backendContext: {
          purpose: "product",
          wasmBytes: defaultAssets.wasmBytes,
          wasmModule: defaultAssets.wasmModule,
          sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
          expected: { sha256: defaultAssets.wasmSha256 },
          kart: { id: "protoxm", ...pmSpec },
          track: {
            id: synthTrack.id,
            ktkzBytes: synthTrack.ktkzBytes,
            sidecarBytes: synthTrack.sidecarBytes,
            railBlobBytes: synthTrack.railBlobBytes,
            startPose: synthTrack.startPose,
          },
          query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
          ground: { enabled: true },
          race: { lapCount: 1 },
        },
      });
      await pmEngine.init();
      const pmBackend = pmEngine.backend;
      assert.strictEqual(pmBackend._kart.engineGrade, 7);
      assert.strictEqual(pmBackend._kart.itemId, 1097);
      assert.strictEqual(pmBackend._kart.dualAuto, 0, "protoxm (itemId=1097) must force manual dual booster without catalog-metadata.json");
      assert.strictEqual(pmBackend._kart.chargerEligible, false);
    } finally {
      if (savedWk !== undefined) KART_CATALOG_TUPLES.whiteknightxun = savedWk;
      else delete KART_CATALOG_TUPLES.whiteknightxun;
      if (savedPm !== undefined) KART_CATALOG_TUPLES.protoxm = savedPm;
      else delete KART_CATALOG_TUPLES.protoxm;
    }
  } finally {
    fs.rmSync(tmpTasDir, { recursive: true, force: true });
  }
  console.log("  [15/16] PASS Native Unrestricted-Frequency TAS Judge E2E (8ms/125Hz + actionEvents standard/confidential parity + battle forbid OK)");
}

async function testX108ReplayKsvxEgressAndFraming() {
  const track = buildSyntheticArenaTrack({
    trackId: "x108_replay_track",
    targetDistanceMeters: 18,
    historicalDnfRate: 0.1,
  });

  // 1. runTimeTrialEvent with exportKsvx: true & exportKsv: true retains winning attempt's .ksvx + .ksv
  const tt = await runTimeTrialEvent({
    runId: "x108_tt_01",
    boardKey: "single_tt",
    tracks: [track],
    racer: {
      racerId: "x108_team",
      teamId: "x108_team",
      kartId: "demo_kart",
      botSpec: { kind: "builtin", policy: "straight" },
    },
    attemptsPerTrack: 2,
    concurrency: 2,
    maxSteps: 360,
    exportKsv: true,
    exportKsvx: true,
  });

  assert.strictEqual(tt.schedule.passed, true);
  assert.ok(tt.egress.ksvxDoc, "egress.ksvxDoc must be populated when exportKsvx=true");
  assert.strictEqual(tt.egress.ksvxDoc.schema, "ksvx/v1.0");
  assert.strictEqual(tt.egress.ksvxDoc.trackId, "x108_replay_track");
  assert.strictEqual(tt.egress.ksvxDoc.stepDtMs, 8);
  assert.strictEqual(tt.egress.ksvxDoc.cars.length, 1);
  assert.ok(tt.egress.ksvxDoc.cars[0].frames.length >= 20, "winning .ksvx must have recorded frames");
  assert.ok(
    tt.egress.ksvxDoc.cars[0].frames.some((f) => (f[12] & 1) !== 0),
    "uniform public .ksvx must preserve complete 7-bit mask (UP key present)"
  );
  assert.deepStrictEqual(tt.egress.ksvxDoc.cars[0].debugPrimitives, []);
  if (tt.egress.ksvxDoc.cars[0].meta) {
    assert.ok(
      Number.isFinite(tt.egress.ksvxDoc.cars[0].meta.gaugeCap) && tt.egress.ksvxDoc.cars[0].meta.gaugeCap >= 100,
      "car.meta.gaugeCap must be positive finite when present"
    );
  }
  assert.strictEqual(tt.trackReplays.length, 1);
  assert.ok(tt.trackReplays[0].ksvBytes instanceof Uint8Array && tt.trackReplays[0].ksvBytes.length > 64);

  // 2. Anti-exfiltration: whitelistEgress / sanitizeKsvxEgressDoc strip & reject smuggled keys/debugPrimitives
  const dirtyKsvx = {
    ...tt.egress.ksvxDoc,
    leakedWeights: [1, 2, 3],
    meta: { ...tt.egress.ksvxDoc.meta, stackTrace: "at evil.js:1", secretToken: "nope" },
    cars: [
      {
        ...tt.egress.ksvxDoc.cars[0],
        logits: [0.9, 0.1],
        debugPrimitives: [{ type: "text", value: "EXFIL_SECRET" }],
      },
    ],
  };
  assert.throws(
    () =>
      whitelistEgress(
        {
          ...tt.egress,
          ksvxDoc: dirtyKsvx,
        },
        { strictReject: true }
      ),
    /blocked non-whitelisted egress keys/
  );
  const cleanKsvx = sanitizeKsvxEgressDoc(dirtyKsvx);
  assert.strictEqual(cleanKsvx.leakedWeights, undefined);
  assert.strictEqual(cleanKsvx.meta.stackTrace, undefined);
  assert.strictEqual(cleanKsvx.meta.secretToken, undefined);
  assert.strictEqual(cleanKsvx.cars[0].logits, undefined);
  assert.deepStrictEqual(cleanKsvx.cars[0].debugPrimitives, []);

  // 3. Container stdout replay artifact framing + host-side fail-closed re-validation (P0-1, P0-2, P1-1)
  const packed = packJudgeTrackReplays(tt.trackReplays);
  assert.strictEqual(packed.length, 1);
  assert.ok(packed[0].ksvxGzipBytes > 20 && packed[0].ksvxGzipBytes < packed[0].ksvxBytes);
  assert.ok(packed[0].ksvBytes > 64);
  const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const framedStdout = `noise\n${formatReplayArtifactFrame(packed, nonce)}\ntrailer`;
  const hostParsed = parseReplayArtifactFrame(framedStdout, nonce, {
    expectedTrackIds: new Set(["x108_replay_track"]),
  });
  assert.strictEqual(hostParsed.length, 1);
  assert.strictEqual(hostParsed[0].trackId, "x108_replay_track");
  assert.strictEqual(hostParsed[0].ksvxSha256, packed[0].ksvxSha256);
  // Host reconstructs clean valid `.ksv` deterministically (never trusting raw container ksvBase64)
  assert.ok(hostParsed[0].ksvBytes > 64);

  // P0-1 regression: trailing-bytes forged KSV packet MUST fail closed in whitelistEgress
  const forgedKsv = Buffer.alloc(64, 0x41);
  forgedKsv.writeUInt32LE(1, 0);
  forgedKsv[4] = 0x53;
  forgedKsv[5] = 0x00;
  assert.throws(
    () => whitelistEgress({ ...tt.egress, ksvBytes: forgedKsv }),
    /trailing bytes|KSV/i
  );

  // P0-2 regression: RFC-2822 comment smuggling in createdAt & path traversal in trackId/kartId MUST fail closed
  assert.throws(
    () =>
      sanitizeKsvxEgressDoc({
        ...tt.egress.ksvxDoc,
        createdAt: "2026-01-01 (SECRET_WEIGHTS\n at leak.js:1)",
      }),
    /createdAt/i
  );
  assert.throws(
    () => sanitizeKsvxEgressDoc({ ...tt.egress.ksvxDoc, trackId: "../../etc/passwd" }),
    /identifier/i
  );
  assert.throws(
    () =>
      sanitizeKsvxEgressDoc({
        ...tt.egress.ksvxDoc,
        cars: [{ ...tt.egress.ksvxDoc.cars[0], kartId: "../../secret" }],
      }),
    /identifier/i
  );

  // P1-1 regression: unexpected trackId outside board pool MUST fail closed
  assert.throws(
    () =>
      parseReplayArtifactFrame(framedStdout, nonce, {
        expectedTrackIds: new Set(["village_R01"]),
      }),
    /unexpected trackId/i
  );

  // Multi-track regression (22-track `popular_tt` > 48 MiB cumulative uncompressed JSON):
  // MUST NOT truncate at 15 tracks while still enforcing per-track 16 MiB gzip-bomb cap.
  const zlibMod = (await import("node:zlib")).default;
  const baseFrames = tt.egress.ksvxDoc.cars[0].frames;
  const denseFrames = [];
  while (denseFrames.length < 24000) {
    for (const f of baseFrames) {
      const nextRow = f.slice();
      const idx = denseFrames.length;
      nextRow[0] = idx * 8;
      nextRow[1] = 145.63218 + idx * 0.03125;
      nextRow[2] = -224.03941 + idx * 0.015625;
      nextRow[3] = 26.85012;
      nextRow[4] = 0.123456;
      nextRow[5] = -0.234567;
      nextRow[6] = 0.345678;
      nextRow[7] = 0.899876;
      denseFrames.push(nextRow);
      if (denseFrames.length >= 24000) break;
    }
  }
  const singleDenseDoc = sanitizeKsvxEgressDoc({
    ...tt.egress.ksvxDoc,
    trackId: "popular_track_01",
    durationMs: (denseFrames.length - 1) * 8,
    cars: [{ ...tt.egress.ksvxDoc.cars[0], finishMs: (denseFrames.length - 1) * 8, frames: denseFrames }],
  });
  const singleDensePacked = packJudgeTrackReplays([
    { trackId: "popular_track_01", finishTimeMs: 108000, ksvxDoc: singleDenseDoc, ksvBytes: null },
  ]);
  assert.ok(
    singleDensePacked[0].ksvxBytes > 2.4 * 1024 * 1024,
    `expected dense single-track .ksvx > 2.4 MiB, got ${singleDensePacked[0].ksvxBytes}`
  );
  const twentyTwoTracks = [];
  const expected22Set = new Set();
  for (let idx = 1; idx <= 22; idx += 1) {
    const tid = `popular_track_${String(idx).padStart(2, "0")}`;
    expected22Set.add(tid);
    const trackDoc = { ...singleDenseDoc, trackId: tid, replayId: `rpl_pop_${tid}` };
    const trackJson = Buffer.from(JSON.stringify(trackDoc), "utf8");
    const trackGz = zlibMod.gzipSync(trackJson, { level: 1 });
    twentyTwoTracks.push({
      trackId: tid,
      finishTimeMs: 100000 + idx * 100,
      ksvxBytes: trackJson.byteLength,
      ksvxGzipBase64: trackGz.toString("base64"),
    });
  }
  const totalUncompressed22 = twentyTwoTracks.reduce((acc, x) => acc + x.ksvxBytes, 0);
  assert.ok(
    totalUncompressed22 > 52 * 1024 * 1024,
    `expected 22-track cumulative JSON > 52 MiB, got ${totalUncompressed22}`
  );
  const framed22 = formatReplayArtifactFrame(twentyTwoTracks, nonce);
  const parsed22 = parseReplayArtifactFrame(framed22, nonce, { expectedTrackIds: expected22Set });
  assert.strictEqual(parsed22.length, 22, "all 22 popular_tt tracks must survive container replay framing without truncation");
  assert.strictEqual(parsed22[0].trackId, "popular_track_01");
  assert.strictEqual(parsed22[21].trackId, "popular_track_22");

  // Single-track > 16 MiB gzip bomb MUST still fail closed on host gunzipSync
  const bombGz = zlibMod.gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x20), { level: 1 });
  const bombFrame = formatReplayArtifactFrame(
    [{ trackId: "popular_track_01", finishTimeMs: 1000, ksvxGzipBase64: bombGz.toString("base64") }],
    nonce
  );
  assert.throws(
    () => parseReplayArtifactFrame(bombFrame, nonce, { expectedTrackIds: expected22Set }),
    /Cannot create a Buffer larger than|maxOutputLength|File size|ERR_BUFFER_TOO_LARGE/i
  );

  console.log(
    `  [16/16] PASS X-108 Judge .ksvx/.ksv Egress & Container Framing (frames=${tt.egress.ksvxDoc.cars[0].frames.length}, gzip=${packed[0].ksvxGzipBytes}B/${packed[0].ksvxBytes}B, hostKsv=${hostParsed[0].ksvBytes}B, P0-1/P0-2/P1-1 anti-exfil=OK)`
  );
}

async function testUnifiedEightMsPhysicsAndMixedFrequencyDecisionStride() {
  const track = buildSyntheticArenaTrack({
    trackId: "arena_mixed_freq_track",
    targetDistanceMeters: 500, // keep all 3 cars running full 32 physics ticks (256 ms @ 8 ms)
  });

  // Inline bot asserts it ALWAYS receives its own declared `frame.stepDtMs` (insulated from 8 ms physics),
  // and toggles CTRL on odd decision calls so we can verify non-decision physics frames hold the previous mask!
  const makeInsulatedBot = (expectedDtMs) => `
    function step(frame, _opponents, _ctx, stepIndex) {
      if (frame.stepDtMs !== ${expectedDtMs}) {
        throw new Error("Expected insulated frame.stepDtMs=" + ${expectedDtMs} + ", got " + frame.stepDtMs);
      }
      return BITS.UP | ((stepIndex % 2 === 1) ? BITS.CTRL : 0);
    }
  `;

  const battle = await runBattleMatch({
    runId: "mixed_freq_battle_01",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "battle_single",
    track,
    maxSteps: 32, // 32 physics ticks @ 8 ms = 256 ms
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    exportKsvx: true,
    includeTraceDiagnostics: true,
    racers: [
      {
        racerId: "car_8ms",
        teamId: "team_8ms",
        decisionStepDtMs: 8,
        botSpec: { kind: "inline", code: makeInsulatedBot(8) },
      },
      {
        racerId: "car_16ms",
        teamId: "team_16ms",
        decisionStepDtMs: 16,
        botSpec: { kind: "inline", code: makeInsulatedBot(16) },
      },
      {
        racerId: "car_32ms",
        teamId: "team_32ms",
        decisionStepDtMs: 32,
        botSpec: { kind: "inline", code: makeInsulatedBot(32) },
      },
    ],
  });

  const sbByTeam = new Map(battle.diagnostics.sandboxes.map((s) => [s.teamId, s]));
  const s8 = sbByTeam.get("team_8ms");
  const s16 = sbByTeam.get("team_16ms");
  const s32 = sbByTeam.get("team_32ms");

  assert.strictEqual(s8.disqualified, false, JSON.stringify(s8.violation));
  assert.strictEqual(s16.disqualified, false, JSON.stringify(s16.violation));
  assert.strictEqual(s32.disqualified, false, JSON.stringify(s32.violation));

  assert.strictEqual(s8.decisionStepDtMs, 8);
  assert.strictEqual(s8.decisionStride, 1);
  assert.strictEqual(s8.decisionStepsExecuted, 32, "8 ms car must decide on all 32 physics ticks");

  assert.strictEqual(s16.decisionStepDtMs, 16);
  assert.strictEqual(s16.decisionStride, 2);
  assert.strictEqual(s16.decisionStepsExecuted, 16, "16 ms car must decide on 16/32 physics ticks");

  assert.strictEqual(s32.decisionStepDtMs, 32);
  assert.strictEqual(s32.decisionStride, 4);
  assert.strictEqual(s32.decisionStepsExecuted, 8, "32 ms car must decide on 8/32 physics ticks");

  // Non-decision physics ticks MUST hold the previous mask verbatim
  assert.strictEqual(s32.actionMasks.length, 32);
  for (let b = 0; b < 8; b += 1) {
    const expectedMask = 1 | (b % 2 === 1 ? 32 : 0);
    for (let k = 0; k < 4; k += 1) {
      assert.strictEqual(
        s32.actionMasks[b * 4 + k],
        expectedMask,
        `32ms car tick ${b * 4 + k} must hold mask ${expectedMask}`
      );
    }
  }

  // Whitelisted egress standings preserve validated decisionStepDtMs & ksvx runs at unified 8 ms
  const standingByTeam = new Map(battle.egress.standings.map((r) => [r.teamId, r]));
  assert.strictEqual(standingByTeam.get("team_8ms").decisionStepDtMs, 8);
  assert.strictEqual(standingByTeam.get("team_16ms").decisionStepDtMs, 16);
  assert.strictEqual(standingByTeam.get("team_32ms").decisionStepDtMs, 32);
  assert.strictEqual(battle.egress.ksvxDoc.stepDtMs, 8);
  assert.strictEqual(battle.egress.ksvxDoc.sampleRateHz, 125);
  assert.strictEqual(battle.egress.ksvxDoc.cars.length, 3);

  // Submission-dir manifest `stepDtMs: 8` & default `16` work seamlessly in runTimeTrialEvent
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-8ms-manifest-"));
  try {
    const baseManifest = JSON.parse(fs.readFileSync(path.join(RULE_BOT_DIR, "manifest.json"), "utf8"));
    fs.writeFileSync(path.join(tmpDir, "manifest.json"), JSON.stringify({ ...baseManifest, stepDtMs: 8 }, null, 2));
    fs.copyFileSync(path.join(RULE_BOT_DIR, "sampler.mjs"), path.join(tmpDir, "sampler.mjs"));
    fs.copyFileSync(path.join(RULE_BOT_DIR, "model.onnx"), path.join(tmpDir, "model.onnx"));

    const shortTrack = buildSyntheticArenaTrack({ trackId: "tt_8ms_model", targetDistanceMeters: 12 });
    const tt8 = await runTimeTrialEvent({
      runId: "tt_8ms_01",
      boardKey: "single_tt",
      tracks: [shortTrack],
      maxSteps: 260,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      initTimeoutMs: 8000,
      exportKsv: false,
      exportKsvx: true,
      racer: {
        racerId: "bot_8ms",
        teamId: "team_8ms_tt",
        botSpec: { kind: "submission-dir", dirPath: tmpDir },
      },
    });
    assert.strictEqual(tt8.schedule.passed, true);
    assert.strictEqual(tt8.decisionStepDtMs, 8);
    assert.strictEqual(tt8.egress.standings[0].decisionStepDtMs, 8);
    assert.strictEqual(tt8.egress.ksvxDoc.stepDtMs, 8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(
    "  [17/17] PASS Unified 8 ms physics + mixed-frequency (8ms/16ms/32ms) battle stride, frame.stepDtMs insulation & 8ms TT"
  );
}

async function testClosedLoopNitroGrantAndConsumeInBattleMatch() {
  const track = buildSyntheticArenaTrack({
    trackId: "tt_nitro_grant_parity",
    targetDistanceMeters: 5000,
  });
  const driftAndBoostCode = `
    function step(frame, _opps, _ctx, stepIndex) {
      if ((frame.nitroSlots || 0) > 0 && !frame.boostActive) {
        return BITS.UP | BITS.CTRL;
      }
      if (frame.boostActive) return BITS.UP | BITS.LEFT;
      if (stepIndex < 80) return BITS.UP;
      const cyc = (stepIndex - 80) % 60;
      if (cyc < 22) return BITS.UP | BITS.LEFT | BITS.SHIFT;
      return BITS.UP | BITS.LEFT;
    }
  `;
  const battle = await runBattleMatch({
    runId: "closed_loop_nitro_grant_01",
    boardKey: "single_tt",
    track,
    maxSteps: 2800,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    initTimeoutMs: 8000,
    exportKsv: false,
    exportKsvx: true,
    racers: [
      {
        racerId: "nitro_probe_bot",
        teamId: "team_nitro_probe",
        decisionStepDtMs: 16,
        botSpec: { kind: "inline", code: driftAndBoostCode },
      },
    ],
  });

  const diag = battle.diagnostics.sandboxes[0];
  assert.strictEqual(diag.disqualified, false, JSON.stringify(diag.violation));
  const car = battle.egress.ksvxDoc && battle.egress.ksvxDoc.cars && battle.egress.ksvxDoc.cars[0];
  assert.ok(car && Array.isArray(car.frames) && car.frames.length > 500, "expected full KSVX frame trace");

  let maxNitroSlots = 0;
  let nitroConsumed = false;
  let boostAfterCtrlSteps = 0;
  let prevNitro = 0;
  for (const row of car.frames) {
    const mask = Number(row[12]) || 0;
    const nitroSlots = Number(row[14]) || 0;
    const boostActive = Number(row[15]) || 0;
    if (nitroSlots > maxNitroSlots) maxNitroSlots = nitroSlots;
    if (prevNitro > 0 && nitroSlots < prevNitro) {
      nitroConsumed = true;
    }
    if (nitroConsumed && boostActive === 1) {
      boostAfterCtrlSteps += 1;
    }
    prevNitro = nitroSlots;
    void mask;
  }

  assert.ok(
    maxNitroSlots >= 1,
    `Closed-loop runBattleMatch MUST invoke grantGaugeItem() so full drift gauge grants nitro slots (got maxNitroSlots=${maxNitroSlots})`
  );
  assert.ok(
    nitroConsumed && boostAfterCtrlSteps >= 100,
    `Closed-loop AI must be able to consume granted nitro and sustain boost (consumed=${nitroConsumed}, boostSteps=${boostAfterCtrlSteps})`
  );
  console.log(
    `  [18/18] PASS Closed-loop AI grantGaugeItem() nitro grant & boost consumption (maxNitro=${maxNitroSlots}, postConsumeBoostSteps=${boostAfterCtrlSteps})`
  );
}

async function testLocalEvaluatorVsJudgeClosedLoopTraceParity() {
  const {
    ARENA_PHYSICS_STEP_DT_MS,
    createArenaEngine,
    computeArenaDecisionStride,
  } = await import("../../WebClient/public/engine/arena-engine-adapter.js");
  const { legacySnapshotToCallerData } = await import(
    "../../WebClient/public/engine/rekart-phys-backend.js"
  );
  const { resolveOfficialKartRuntimeSpec } = await import("../byoa/official-hashes.mjs");
  const { loadDefaultRekartPhysAssets } = await import("./race-runner.mjs");

  const track = buildSyntheticArenaTrack({
    trackId: "tt_local_judge_parity",
    targetDistanceMeters: 5000,
  });
  const decisionStepDtMs = 16;
  const physicsStepDtMs = ARENA_PHYSICS_STEP_DT_MS;
  const decisionStride = computeArenaDecisionStride(decisionStepDtMs, physicsStepDtMs);
  const maxSteps = 2800;
  const parityMask = (frame, decisionIndex) => {
    if ((frame.nitroSlots || 0) > 0 && !frame.boostActive) return 1 | 32; // UP | CTRL
    if (frame.boostActive) return 1 | 4; // UP | LEFT
    if (decisionIndex < 80) return 1; // UP
    const cyc = (decisionIndex - 80) % 60;
    if (cyc < 22) return 1 | 4 | 16; // UP | LEFT | SHIFT
    return 1 | 4; // UP | LEFT
  };
  const botCode = `
    function step(frame, _opps, _ctx, stepIndex) {
      if ((frame.nitroSlots || 0) > 0 && !frame.boostActive) {
        return BITS.UP | BITS.CTRL;
      }
      if (frame.boostActive) return BITS.UP | BITS.LEFT;
      if (stepIndex < 80) return BITS.UP;
      const cyc = (stepIndex - 80) % 60;
      if (cyc < 22) return BITS.UP | BITS.LEFT | BITS.SHIFT;
      return BITS.UP | BITS.LEFT;
    }
  `;
  const battle = await runBattleMatch({
    runId: "local_judge_parity_01",
    boardKey: "single_tt",
    track,
    stepDtMs: physicsStepDtMs,
    maxSteps,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    initTimeoutMs: 8000,
    exportKsv: false,
    exportKsvx: true,
    racers: [
      {
        racerId: "parity_bot",
        teamId: "parity_team",
        decisionStepDtMs,
        startPose: track.startPose,
        botSpec: { kind: "inline", code: botCode },
      },
    ],
  });
  const diag = battle.diagnostics.sandboxes[0];
  assert.strictEqual(diag.disqualified, false, JSON.stringify(diag.violation));
  const ksCar = battle.egress.ksvxDoc && battle.egress.ksvxDoc.cars && battle.egress.ksvxDoc.cars[0];
  assert.ok(ksCar && Array.isArray(ksCar.frames) && ksCar.frames.length >= maxSteps, "missing KSVX trace");

  // Local-evaluator-style direct adapter loop with the same track/kart/step inputs
  // (synthetic harness using the draft caller-data slow path; does not spawn
  // eval_arena_local.mjs and does not cover sampler/precompute/ONNX lifecycle).
  const assets = loadDefaultRekartPhysAssets();
  const kartSpec = resolveOfficialKartRuntimeSpec("demo_kart", assets.demoKart).kart;
  const draftState = { active: false, draftActive: false, chargingVisual: false };
  const activeStartPose = track.startPose;
  const draftBit = 1 << 7;
  const engine = await createArenaEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: assets.wasmSha256,
    staticGeometry: track.staticGeometry || {
      id: track.id || track.trackId,
      routeSections: track.routeSections || [],
    },
    backendContext: {
      purpose: "product",
      wasmBytes: assets.wasmBytes,
      wasmModule: assets.wasmModule,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: assets.wasmSha256 },
      callerDataProvider: (frame) => {
        const sp = activeStartPose || {};
        const fallbackSnap = {
          right: Array.isArray(sp.right) ? sp.right : [1, 0, 0],
          up: Array.isArray(sp.up) ? sp.up : [0, 0, 1],
          forward: Array.isArray(sp.forward) ? sp.forward : [0, -1, 0],
          velocity: Array.isArray(sp.velocity) ? sp.velocity : [0, 0, 0],
          speed: 0,
          grounded: true,
        };
        const snap = frame && frame.previousSnapshot ? frame.previousSnapshot : fallbackSnap;
        const mapped = legacySnapshotToCallerData(snap);
        if (!mapped || mapped.ok === false) {
          return { ok: false, reason: (mapped && mapped.reason) || "caller-data-invalid" };
        }
        return {
          ok: true,
          data: {
            ...mapped,
            DRAFT: draftState.active ? 1 : 0,
            RESERVED_FLAG_1: draftBit,
          },
        };
      },
      kart: {
        id: "demo_kart",
        ...(kartSpec.paramStatus !== undefined ? { paramStatus: kartSpec.paramStatus } : {}),
        ...(Number.isInteger(kartSpec.engineGrade) ? { engineGrade: kartSpec.engineGrade } : {}),
        ...(Number.isInteger(kartSpec.itemId) ? { itemId: kartSpec.itemId } : {}),
        ...(Number.isInteger(kartSpec.speedSlotCapacity) && kartSpec.speedSlotCapacity > 0
          ? { speedSlotCapacity: kartSpec.speedSlotCapacity }
          : {}),
        core: kartSpec.core,
        runtime: kartSpec.runtime,
        geometry: kartSpec.geometry || { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: String(track.id || track.trackId || "arena_floor"),
        ktkzBytes: track.ktkzBytes,
        sidecarBytes: track.sidecarBytes,
        railBlobBytes: track.railBlobBytes || null,
        obsData: track.obsData || null,
        transform: track.transform || null,
        movableTrackMeshes: track.movableTrackMeshes || null,
        courseGraph: track.courseGraph || null,
        worldCourseGraph: track.worldCourseGraph || null,
        warpConfig: track.warpConfig || null,
        startPose: activeStartPose,
        lapCount: Number(track.laps) || 1,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: Number(track.laps) || 1 },
    },
  });
  await engine.init({ stepDtMs: physicsStepDtMs });
  let directFrame = engine.reset(
    resolveArenaCarResetOptions({
      startPose: activeStartPose,
      fromByoaPack: Boolean(track.fromByoaPack),
      standingStart: true,
    })
  );
  const mp = engine.backend && typeof engine.backend.mpExports === "function"
    ? engine.backend.mpExports()
    : null;
  if (mp && typeof mp.draftReset === "function") mp.draftReset();
  const directFrames = [directFrame];
  const directMasks = [0];
  let decisionIndex = 0;
  let mask = 0;
  for (let s = 0; s < maxSteps; s += 1) {
    if (s % decisionStride === 0) mask = parityMask(directFrame, decisionIndex++);
    directFrame = engine.step(physicsStepDtMs, mask);
    directFrames.push(directFrame);
    directMasks.push(mask);
  }
  engine.dispose();

  const near = (a, b, eps, label) => {
    assert.ok(
      Math.abs(Number(a) - Number(b)) <= eps,
      `${label}: direct=${a} judge=${b} eps=${eps}`
    );
  };
  let maxNitroSlots = 0;
  for (let i = 0; i < directFrames.length; i += 1) {
    const f = directFrames[i];
    const row = ksCar.frames[i];
    assert.ok(row, `missing judge KSVX row ${i}`);
    if (i > 0) near(i * physicsStepDtMs, row[0], 0.5, `row ${i} timeMs`);
    near(f.position[0], row[1], 2e-5, `row ${i} x`);
    near(f.position[1], row[2], 2e-5, `row ${i} y`);
    near(f.position[2], row[3], 2e-5, `row ${i} z`);
    near(f.orientation[0], row[4], 2e-6, `row ${i} qw`);
    near(f.orientation[1], row[5], 2e-6, `row ${i} qx`);
    near(f.orientation[2], row[6], 2e-6, `row ${i} qy`);
    near(f.orientation[3], row[7], 2e-6, `row ${i} qz`);
    near(f.velocity[0], row[8], 2e-4, `row ${i} vx`);
    near(f.velocity[1], row[9], 2e-4, `row ${i} vy`);
    near(f.velocity[2], row[10], 2e-4, `row ${i} vz`);
    near(f.speedKmh, row[11], 2e-3, `row ${i} speedKmh`);
    assert.strictEqual(Number(row[12]) & 0x7f, directMasks[i], `row ${i} mask`);
    near(f.driftGauge, row[13], 2e-3, `row ${i} driftGauge`);
    assert.strictEqual(Math.max(0, Math.min(3, Math.trunc(Number(f.nitroSlots) || 0))), row[14], `row ${i} nitroSlots`);
    if (f.nitroSlots > maxNitroSlots) maxNitroSlots = f.nitroSlots;
    assert.strictEqual(f.boostActive ? 1 : 0, row[15], `row ${i} boostActive`);
    assert.strictEqual(f.miniBoostReady ? 1 : 0, row[16], `row ${i} miniBoostReady`);
    assert.strictEqual(
      (f.dualBoostActive || f.dualBoostReady) ? 1 : 0,
      row[17],
      `row ${i} dualBoost`
    );
    near(f.exceedGauge, row[18], 2e-3, `row ${i} exceedGauge`);
    assert.strictEqual(f.exceedActive ? 1 : 0, row[19], `row ${i} exceedActive`);
    assert.strictEqual(f.drifting ? 1 : 0, row[20], `row ${i} drifting`);
    assert.strictEqual(f.grounded ? 1 : 0, row[21], `row ${i} grounded`);
    assert.strictEqual(Math.max(0, Math.trunc(Number(f.lap) || 0)), row[22], `row ${i} lap`);
    near(f.lapProgress, row[23], 2e-6, `row ${i} lapProgress`);
  }
  assert.ok(maxNitroSlots >= 1, `parity trace must exercise auto-granted nitro (got ${maxNitroSlots})`);
  console.log(
    `  [19/20] PASS Local-evaluator adapter loop vs Judge runBattleMatch closed-loop trace parity at KSVX precision (${maxSteps} physics steps, maxNitro=${maxNitroSlots})`
  );
}

async function testStandingStartBoostParityAcrossAiTasAndEightCarBattle() {
  const track = {
    ...buildSyntheticArenaTrack({ trackId: "byoa_startboost_parity", targetDistanceMeters: 250 }),
    fromByoaPack: true,
  };
  const maxSteps = 180; // 1440 ms @ 8 ms unified physics step

  // 1. AI TT via `runBattleMatch` on a BYOA track must arm official startBoost & stamp meta.standingStart=true.
  const aiMatch = await runBattleMatch({
    runId: "startboost_ai_tt",
    track,
    racers: [
      {
        racerId: "ai_straight",
        teamId: "team_ai",
        kartId: "demo_kart",
        botSpec: { kind: "builtin", policy: "straight" },
        decisionStepDtMs: 16,
      },
    ],
    maxSteps,
    stepDtMs: 8,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    exportKsvx: true,
  });
  const aiKsvx = aiMatch.egress.ksvxDoc;
  assert.ok(aiKsvx && aiKsvx.cars && aiKsvx.cars.length === 1, "AI TT must export KSVX");
  assert.strictEqual(aiKsvx.meta.standingStart, true, "BYOA AI TT KSVX must preserve meta.standingStart=true");
  // Strict TEE egress check: clean Judge egress (including meta.standingStart & car.meta.gaugeCap) must pass strictReject.
  const aiInspect = inspectEgressCandidate(aiMatch.egress);
  assert.strictEqual(
    aiInspect.clean,
    true,
    `clean BYOA AI TT egress must pass inspectEgressCandidate (stripped=${JSON.stringify(aiInspect.strippedKeys)})`
  );
  assertNoForbiddenEgress(aiMatch.egress);
  whitelistEgress(aiMatch.egress, { strictReject: true });
  assert.throws(
    () =>
      assertNoForbiddenEgress({
        ...aiMatch.egress,
        ksvxDoc: {
          ...aiKsvx,
          cars: [{ ...aiKsvx.cars[0], meta: { gaugeCap: 1000, secret: "leak" } }],
        },
      }),
    /whitelist-egress/i,
    "smuggled car.meta keys must be rejected by strict egress validator"
  );
  const aiFrames = aiKsvx.cars[0].frames;
  assert.ok(aiFrames.length >= 176, `expected >= 176 frames, got ${aiFrames.length}`);
  assert.strictEqual(aiFrames[1][15], 1, "AI TT frame 1 (t=8ms) must activate official startBoost");
  assert.ok(
    aiFrames[175][11] > 140,
    `AI TT speed at t=1400ms must reflect demo_kart startBoost (>140 km/h, got ${aiFrames[175][11]})`
  );

  // 2. Native TAS replay via `runTasReplayTrack` with identical UP inputs must match AI TT at KSVX precision.
  const tasTimeline = {
    stepDtMs: 8,
    minStepDtMs: 8,
    steps: Array.from({ length: maxSteps }, () => ({ dtMs: 8, mask7Bit: 1 })),
  };
  const tasRes = await runTasReplayTrack({
    runId: "startboost_tas_tt",
    track,
    racer: { racerId: "tas_straight", teamId: "team_tas", kartId: "demo_kart" },
    timeline: tasTimeline,
    exportKsv: false,
    exportKsvx: true,
  });
  assert.ok(tasRes.ksvxDoc && tasRes.ksvxDoc.cars.length === 1, "TAS replay must export KSVX");
  assert.strictEqual(tasRes.ksvxDoc.meta.standingStart, true, "BYOA TAS KSVX must preserve meta.standingStart=true");
  const tasFrames = tasRes.ksvxDoc.cars[0].frames;
  assert.strictEqual(aiFrames.length, tasFrames.length, "AI TT and TAS replay frame counts must match");
  for (let i = 0; i < aiFrames.length; i += 1) {
    assert.strictEqual(aiFrames[i][0], tasFrames[i][0], `row ${i} tMs must match`);
    assert.ok(Math.abs(aiFrames[i][1] - tasFrames[i][1]) <= 1e-5, `row ${i} x mismatch`);
    assert.ok(Math.abs(aiFrames[i][2] - tasFrames[i][2]) <= 1e-5, `row ${i} y mismatch`);
    assert.ok(Math.abs(aiFrames[i][3] - tasFrames[i][3]) <= 1e-5, `row ${i} z mismatch`);
    assert.ok(Math.abs(aiFrames[i][11] - tasFrames[i][11]) <= 1e-3, `row ${i} speedKmh mismatch`);
    assert.strictEqual(aiFrames[i][15], tasFrames[i][15], `row ${i} boostActive mismatch`);
  }

  // 3. 8-car multiplayer Battle (`slotIndex = 0..7`): ALL 8 slots must fire startBoost on BYOA tracks.
  const battleRacers = Array.from({ length: 8 }, (_, slot) => ({
    racerId: `racer_slot_${slot}`,
    teamId: `team_slot_${slot}`,
    kartId: "demo_kart",
    slotIndex: slot,
    botSpec: { kind: "builtin", policy: "straight" },
    decisionStepDtMs: 16,
  }));
  const battleMatch = await runBattleMatch({
    runId: "startboost_battle_8car",
    track,
    racers: battleRacers,
    maxSteps: 176,
    stepDtMs: 8,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    exportKsvx: true,
  });
  const battleKsvx = battleMatch.egress.ksvxDoc;
  assert.strictEqual(battleKsvx.meta.standingStart, true, "BYOA 8-car battle KSVX must preserve meta.standingStart=true");
  assert.strictEqual(inspectEgressCandidate(battleMatch.egress).clean, true, "clean 8-car battle egress must pass inspectEgressCandidate");
  assertNoForbiddenEgress(battleMatch.egress);
  whitelistEgress(battleMatch.egress, { strictReject: true });
  assert.strictEqual(battleKsvx.cars.length, 8);
  const startXSet = new Set();
  for (let slot = 0; slot < 8; slot += 1) {
    const carFrames = battleKsvx.cars[slot].frames;
    startXSet.add(Number(carFrames[0][1].toFixed(2)));
    assert.strictEqual(carFrames[1][15], 1, `battle slot ${slot} frame 1 must activate official startBoost`);
    assert.ok(
      carFrames[175][11] > 140,
      `battle slot ${slot} speed at 1.4s must reflect demo_kart startBoost (>140 km/h, got ${carFrames[175][11]})`
    );
  }
  assert.strictEqual(startXSet.size, 8, "all 8 battle slots must start at distinct staggered lateral grid positions");

  // 4. Synthetic non-BYOA tracks keep immediateRelease and stamp meta.standingStart=false.
  const synthTrack = buildSyntheticArenaTrack({ trackId: "synth_no_startboost", targetDistanceMeters: 250 });
  const synthMatch = await runBattleMatch({
    runId: "startboost_synth_check",
    track: synthTrack,
    racers: [
      {
        racerId: "synth_straight",
        teamId: "team_synth",
        kartId: "demo_kart",
        botSpec: { kind: "builtin", policy: "straight" },
        decisionStepDtMs: 16,
      },
    ],
    maxSteps: 176,
    stepDtMs: 8,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    exportKsvx: true,
  });
  assert.strictEqual(synthMatch.egress.ksvxDoc.meta.standingStart, false, "synthetic track must stamp standingStart=false");
  assert.strictEqual(inspectEgressCandidate(synthMatch.egress).clean, true, "clean synthetic egress must pass inspectEgressCandidate");
  assertNoForbiddenEgress(synthMatch.egress);
  whitelistEgress(synthMatch.egress, { strictReject: true });
  assert.strictEqual(synthMatch.egress.ksvxDoc.cars[0].frames[1][15], 0, "synthetic immediateRelease must not trigger startBoost");
  const synthSpd1400 = synthMatch.egress.ksvxDoc.cars[0].frames[175][11];
  assert.ok(
    aiFrames[175][11] > synthSpd1400 + 30,
    `BYOA standing-GO startBoost (${aiFrames[175][11].toFixed(2)} km/h) must exceed synthetic immediateRelease (${synthSpd1400.toFixed(2)} km/h) by >30 km/h`
  );

  console.log(
    `  [20/21] PASS BYOA standing-start startBoost parity: AI TT == TAS (spd@1.4s=${aiFrames[175][11].toFixed(2)} km/h), 8/8 battle slots startBoost active, meta.standingStart preserved`
  );
}

async function testBattleJudgeVsReplayStudioZeroUlpParity() {
  const battleTrack = buildSyntheticArenaTrack({
    trackId: "arena_mp_parity_lab",
    minX: 0,
    maxX: 200,
    minY: 0,
    maxY: 1400,
    targetDistanceMeters: 900,
  });
  const poseLeft = {
    ...battleTrack.startPose,
    position: [-1.15, 320, 0.25],
  };
  const poseRight = {
    ...battleTrack.startPose,
    position: [1.15, 320, 0.25],
  };
  const poseDraftLeader = {
    ...battleTrack.startPose,
    position: [18.0, 313, 0.25],
  };
  const poseDraftFollower = {
    ...battleTrack.startPose,
    position: [18.0, 320, 0.25],
  };
  const racers = [
    {
      racerId: "collider_hi_slot",
      teamId: "team_hi_slot",
      slotIndex: 6,
      decisionStepDtMs: 16,
      startPose: poseLeft,
      botSpec: { kind: "builtin", policy: "steer_right", params: { turnAfterStep: 2 } },
    },
    {
      racerId: "collider_lo_slot",
      teamId: "team_lo_slot",
      slotIndex: 1,
      decisionStepDtMs: 16,
      startPose: poseRight,
      botSpec: { kind: "builtin", policy: "steer_left", params: { turnAfterStep: 2 } },
    },
    {
      racerId: "draft_leader",
      teamId: "team_draft_lead",
      slotIndex: 3,
      decisionStepDtMs: 16,
      startPose: poseDraftLeader,
      botSpec: { kind: "builtin", policy: "straight" },
    },
    {
      racerId: "draft_follower",
      teamId: "team_draft_follow",
      slotIndex: 7,
      decisionStepDtMs: 16,
      startPose: poseDraftFollower,
      botSpec: { kind: "builtin", policy: "straight" },
    },
  ];

  const maxSteps = 560; // 4.48s @ 8 ms physics -> exercises multi-pair collision + >2.5s slipstream charge & active boost
  const judgeRes = await runBattleMatch({
    runId: "mp_parity_judge_4car",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "battle_parity_verify",
    track: battleTrack,
    racers,
    maxSteps,
    stepDtMs: 8,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: true,
    exportKsvx: true,
  });
  const studioRes = await recordReplay({
    mode: "battle",
    replayId: "mp_parity_studio_4car",
    track: battleTrack,
    entries: racers,
    maxSteps,
  });

  assert.ok(
    judgeRes.diagnostics.collisionEvents > 0,
    `expected live collisions > 0, got ${judgeRes.diagnostics.collisionEvents}`
  );
  assert.ok(
    judgeRes.diagnostics.draftSteps > 0,
    `expected live slipstream draftSteps > 0, got ${judgeRes.diagnostics.draftSteps}`
  );
  assert.strictEqual(
    studioRes.replay.meta.collisionEvents,
    judgeRes.diagnostics.collisionEvents,
    "Replay Studio Battle collisionEvents must match Judge exactly"
  );
  assert.strictEqual(
    studioRes.replay.meta.draftSteps,
    judgeRes.diagnostics.draftSteps,
    "Replay Studio Battle draftSteps must match Judge exactly"
  );

  const judgeKsv = parseKsvFile(judgeRes.egress.ksvBytes);
  const studioKsv = parseKsvFile(studioRes.ksvBytes);
  assert.strictEqual(studioKsv.racers.length, judgeKsv.racers.length, "KSV racer count parity");
  assert.strictEqual(studioKsv.dataIntegrityHash, judgeKsv.dataIntegrityHash, "KSV dataIntegrityHash 0-ULP parity");
  for (let i = 0; i < racers.length; i += 1) {
    const jStamps = judgeKsv.racers[i].stamps;
    const sStamps = studioKsv.racers[i].stamps;
    assert.strictEqual(sStamps.length, jStamps.length, `car ${i} KSV stamp count parity`);
    for (let f = 0; f < jStamps.length; f += 1) {
      assert.deepStrictEqual(sStamps[f], jStamps[f], `car ${i} KSV stamp ${f} 0-ULP parity`);
    }
    const jFrames = judgeRes.egress.ksvxDoc.cars[i].frames;
    const sFrames = studioRes.replay.cars[i].frames;
    assert.strictEqual(sFrames.length, jFrames.length, `car ${i} KSVX 8ms frame count parity`);
    for (let f = 0; f < jFrames.length; f += 1) {
      const jf = jFrames[f];
      const sf = sFrames[f];
      assert.strictEqual(sf[0], jf[0], `car ${i} frame ${f} tMs parity`);
      assert.strictEqual(sf[12], jf[12], `car ${i} frame ${f} mask parity`);
      assert.strictEqual(sf[15], jf[15], `car ${i} frame ${f} boostActive parity`);
      for (let c = 1; c <= 11; c += 1) {
        const tol = c === 11 ? 5.1e-4 : 2e-4; // buildKsvxDocFromCarStates rounds speedKmh to 3dp vs packFrameTuple 4dp
        assert.ok(Math.abs(sf[c] - jf[c]) <= tol, `car ${i} frame ${f} col ${c} mismatch (${sf[c]} vs ${jf[c]})`);
      }
    }
  }

  // Also verify authoritative self-draft fields (`draftActive`, `draftChargeFrac`, `draftHit`)
  // are stamped onto `frame` passed into a 16 ms decision-stride sandbox during 8 ms Battle physics.
  const draftProbeCode = `
    let sawHit = false;
    let sawCharge = false;
    let sawActive = false;
    function step(frame) {
      if (typeof frame.draftActive !== "boolean" || typeof frame.draftHit !== "boolean" || typeof frame.draftChargeFrac !== "number") {
        throw new Error("missing authoritative frame draft fields");
      }
      if (frame.draftHit) sawHit = true;
      if (frame.draftChargeFrac > 0.25 && frame.draftChargeFrac <= 1.0) sawCharge = true;
      if (frame.draftActive) sawActive = true;
      if (frame.timeMs >= 4400 && (!sawHit || !sawCharge || !sawActive)) {
        throw new Error("expected hit/charge/active transitions: " + JSON.stringify({ sawHit, sawCharge, sawActive }));
      }
      return BITS.UP;
    }
  `;
  const probeRes = await runBattleMatch({
    runId: "mp_draft_frame_probe",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    boardKey: "battle_parity_verify",
    track: battleTrack,
    maxSteps,
    stepDtMs: 8,
    stepTimeoutMs: CI_STEP_TIMEOUT_MS,
    firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
    exportKsv: false,
    racers: [
      {
        racerId: "probe_leader",
        teamId: "team_lead",
        slotIndex: 0,
        decisionStepDtMs: 16,
        startPose: poseDraftLeader,
        botSpec: { kind: "builtin", policy: "straight" },
      },
      {
        racerId: "probe_follower",
        teamId: "team_follow",
        slotIndex: 4,
        decisionStepDtMs: 16,
        startPose: poseDraftFollower,
        botSpec: { kind: "inline", code: draftProbeCode },
      },
    ],
  });
  assert.strictEqual(
    probeRes.diagnostics.sandboxes[1].disqualified,
    false,
    JSON.stringify(probeRes.diagnostics.sandboxes[1].violation)
  );
  assert.ok(probeRes.diagnostics.draftSteps > 0, "probe follower must activate authoritative draft");

  // Regression guard for 16 ms (`decisionStride = 2`) `windowDraftHit` OR-latching:
  // When `draftChargeFrac` crosses `1.0` on an odd `8 ms` substep (`simTimeMs = 8*(2k+1)`),
  // `rekart_phys_mp_draft_step_ex` sets `hit_this_frame = 1` + `draftActive = true` + 3000 ms cooldown
  // on that odd substep, then sets `hit_this_frame = 0` on the immediately following even `8 ms` substep
  // (`simTimeMs = 16*(k+1)`). Verify that a `decisionStepDtMs = 16` controller still observes
  // `frame.draftHit === true` on the exact `draftActive` rising-edge decision step (zero pulse loss),
  // resets `frame.draftHit === false` on the next `16 ms` decision step during cooldown, and matches
  // `recordReplay` (`replay-runner.mjs`) bit-for-bit when control masks depend on `frame.draftHit`!
  const poseOddSubstepFollower = {
    ...poseDraftFollower,
    position: [18.0, 319.5, 0.25],
  };
  const tmpLatchDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-window-drafthit-"));
  try {
    const baseManifest = JSON.parse(fs.readFileSync(path.join(RULE_BOT_DIR, "manifest.json"), "utf8"));
    fs.writeFileSync(
      path.join(tmpLatchDir, "manifest.json"),
      JSON.stringify({ ...baseManifest, stepDtMs: 16 }, null, 2),
      "utf8"
    );
    fs.copyFileSync(path.join(RULE_BOT_DIR, "model.onnx"), path.join(tmpLatchDir, "model.onnx"));
    fs.writeFileSync(
      path.join(tmpLatchDir, "sampler.mjs"),
      `
let prevDraftActive = false;
let sawRisingEdgeWithHit = false;
let checkedCooldownClear = false;
let checkClearNextStep = false;
export function precompute() { return { cacheBytes: 0 }; }
export function sample(frame) {
  if (checkClearNextStep) {
    if (frame.draftHit !== false) {
      throw new Error("windowDraftHit failed to clear on cooldown step after rising edge");
    }
    checkedCooldownClear = true;
    checkClearNextStep = false;
  }
  if (!prevDraftActive && frame.draftActive) {
    if (frame.draftHit !== true) {
      throw new Error("lost odd-substep draftHit pulse on 16 ms draftActive rising edge at t=" + frame.timeMs);
    }
    sawRisingEdgeWithHit = true;
    checkClearNextStep = true;
  }
  prevDraftActive = Boolean(frame.draftActive);
  if (frame.timeMs >= 4400 && (!sawRisingEdgeWithHit || !checkedCooldownClear)) {
    throw new Error("missing rising-edge draftHit or clear check: " + JSON.stringify({ sawRisingEdgeWithHit, checkedCooldownClear }));
  }
  const obs = new Float32Array(16);
  obs.fill(-1.0);
  obs[0] = 1.0; // UP
  obs[5] = frame.draftHit ? 1.0 : -1.0; // BOOST iff draftHit (proves Judge <-> Replay Studio mask parity!)
  return obs;
}
`,
      "utf8"
    );

    const latchJudgeRacers = [
      {
        racerId: "latch_leader",
        teamId: "team_lead",
        slotIndex: 0,
        decisionStepDtMs: 16,
        startPose: poseDraftLeader,
        botSpec: { kind: "builtin", policy: "straight" },
      },
      {
        racerId: "latch_follower",
        teamId: "team_follow",
        slotIndex: 4,
        decisionStepDtMs: 16,
        startPose: poseOddSubstepFollower,
        botSpec: { kind: "submission-dir", dirPath: tmpLatchDir },
      },
    ];
    const latchJudgeRes = await runBattleMatch({
      runId: "mp_draft_window_latch_judge",
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      boardKey: "battle_parity_verify",
      track: battleTrack,
      maxSteps,
      stepDtMs: 8,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      exportKsv: true,
      racers: latchJudgeRacers,
    });
    assert.strictEqual(
      latchJudgeRes.diagnostics.sandboxes[1].disqualified,
      false,
      JSON.stringify(latchJudgeRes.diagnostics.sandboxes[1].violation)
    );
    const latchStudioRes = await recordReplay({
      mode: "battle",
      replayId: "mp_draft_window_latch_studio",
      track: battleTrack,
      entries: [
        latchJudgeRacers[0],
        {
          racerId: "latch_follower",
          teamId: "team_follow",
          slotIndex: 4,
          decisionStepDtMs: 16,
          startPose: poseOddSubstepFollower,
          submissionDir: tmpLatchDir,
        },
      ],
      maxSteps,
    });
    assert.strictEqual(
      parseKsvFile(latchStudioRes.ksvBytes).dataIntegrityHash,
      parseKsvFile(latchJudgeRes.egress.ksvBytes).dataIntegrityHash,
      "Judge vs Replay Studio KSV 0-ULP parity with draftHit-dependent 16 ms controller"
    );
  } finally {
    fs.rmSync(tmpLatchDir, { recursive: true, force: true });
  }

  console.log(
    `  [21/21] PASS Judge vs Replay Studio 4-car Battle 0-ULP parity (collisions=${judgeRes.diagnostics.collisionEvents}, draftSteps=${judgeRes.diagnostics.draftSteps}, ksvStamps=${judgeKsv.racers[0].stamps.length}, frames=${studioRes.replay.cars[0].frames.length}) + 16ms windowDraftHit OR-latch parity`
  );
}

async function testCoordinateFrameCompatInStandardAndConfidentialJudge() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-judge-coordframe-"));
  try {
    const starterDir = path.resolve(__dirname, "..", "starter-kit", "01_rule_bot");
    const samplerSrc = fs.readFileSync(path.join(starterDir, "sampler.mjs"), "utf8");
    const modelBytes = fs.readFileSync(path.join(starterDir, "model.onnx"));
    const samplerPath = path.join(tmpDir, "sampler.mjs");
    const modelPath = path.join(tmpDir, "model.onnx");
    fs.writeFileSync(samplerPath, samplerSrc, "utf8");
    fs.writeFileSync(modelPath, modelBytes);

    // 1. Legacy submission (manifest omits coordinateFrame) evaluated with job.coordinateFrame="web-mirrored"
    const legacyDir = path.join(tmpDir, "legacy_sub");
    const prepLegacy = await prepareSubmissionDir({
      samplerPath,
      modelPath,
      team: "coord-legacy",
      kartId: "demo_kart",
      outDir: legacyDir,
    });
    assert.strictEqual(prepLegacy.ok, true, JSON.stringify(prepLegacy.errors));
    assert.strictEqual(prepLegacy.manifest.coordinateFrame, undefined);
    const legacyZip = path.join(tmpDir, "legacy.zip");
    const packedLegacy = packSubmissionZip(legacyDir, legacyZip);
    const legacyZipBuf = fs.readFileSync(legacyZip);

    const stdLegacy = await evaluateLocalStandardJob({
      job: {
        submissionId: "sub_20261219_coordstd1",
        team: "coord-legacy",
        board: "single_tt",
        trackId: "village_R01",
        kartId: "demo_kart",
        coordinateFrame: "web-mirrored",
        packageSha256: packedLegacy.sha256,
      },
      zipPath: legacyZip,
      allowSynthetic: true,
      attemptsPerTrack: 1,
      maxSteps: 600,
      runnerId: "coord-test-std",
    });
    assert.strictEqual(stdLegacy.passed, true, `standard web-mirrored compat job failed: ${JSON.stringify(stdLegacy)}`);
    assert.strictEqual(stdLegacy.metrics.coordinateFrame, "web-mirrored");

    const { evaluateConfidentialPlaintextInMemory } = await import("./judge-confidential-cli.mjs");
    const confLegacy = await evaluateConfidentialPlaintextInMemory({
      job: {
        submissionId: "sub_20261219_coordcnf1",
        team: "coord-legacy",
        board: "single_tt",
        trackId: "village_R01",
        kartId: "demo_kart",
        coordinateFrame: "web-mirrored",
      },
      plaintextBuffer: legacyZipBuf,
      allowSynthetic: true,
      attemptsPerTrack: 1,
      maxSteps: 600,
      runnerId: "coord-test-conf",
    });
    assert.strictEqual(confLegacy.passed, true, `confidential web-mirrored compat job failed: ${JSON.stringify(confLegacy)}`);
    assert.strictEqual(confLegacy.metrics.coordinateFrame, "web-mirrored");

    // 2. Explicit manifest.coordinateFrame="web-mirrored" works even when job omits coordinateFrame
    const explicitDir = path.join(tmpDir, "explicit_sub");
    const prepExplicit = await prepareSubmissionDir({
      samplerPath,
      modelPath,
      team: "coord-explicit",
      kartId: "demo_kart",
      coordinateFrame: "web-mirrored",
      outDir: explicitDir,
    });
    assert.strictEqual(prepExplicit.ok, true, JSON.stringify(prepExplicit.errors));
    assert.strictEqual(prepExplicit.manifest.coordinateFrame, "web-mirrored");
    const explicitZip = path.join(tmpDir, "explicit.zip");
    const packedExplicit = packSubmissionZip(explicitDir, explicitZip);

    const stdExplicit = await evaluateLocalStandardJob({
      job: {
        submissionId: "sub_20261221_coordstd2",
        team: "coord-explicit",
        board: "single_tt",
        trackId: "village_R01",
        kartId: "demo_kart",
        coordinateFrame: "native",
        packageSha256: packedExplicit.sha256,
      },
      zipPath: explicitZip,
      allowSynthetic: true,
      attemptsPerTrack: 1,
      maxSteps: 600,
      runnerId: "coord-test-std",
    });
    assert.strictEqual(stdExplicit.passed, true, `explicit manifest coordinateFrame job failed: ${JSON.stringify(stdExplicit)}`);
    assert.strictEqual(stdExplicit.metrics.coordinateFrame, "web-mirrored");

    console.log(
      "  [21/22] PASS coordinateFrame web-mirrored backward-compat in Standard & Confidential Judge (job fallback + manifest precedence)"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testX122DailyBattleReplayRunnerEndToEnd() {
  const synthTrack = buildSyntheticArenaTrack({ trackId: "village_R01" });
  const racers = [
    {
      racerId: "alpha-ai",
      teamId: "alpha-ai",
      kartId: "demo_kart",
      botSpec: { kind: "builtin", policy: "straight" },
    },
    {
      racerId: "beta-ai",
      teamId: "beta-ai",
      kartId: "demo_kart",
      botSpec: { kind: "builtin", policy: "straight" },
    },
  ];

  // 1. runBattleRotationSeries with exportKsvx:true preserves authoritative rank through whitelist-egress
  const series = await runBattleRotationSeries({
    runIdPrefix: "x122_series",
    boardKey: "battle_single",
    track: synthTrack,
    racers,
    roundCount: 2,
    maxSteps: 48,
    exportKsv: false,
    exportKsvx: true,
  });
  assert.strictEqual(series.rounds.length, 2);
  for (const r of series.rounds) {
    assert.ok(r.egress.ksvxDoc, "rotation round must export multi-car ksvxDoc");
    assert.strictEqual(r.egress.ksvxDoc.mode, "battle");
    assert.strictEqual(r.egress.ksvxDoc.cars.length, 2);
    assert.ok(
      r.egress.ksvxDoc.cars.every((c) => Number.isInteger(c.rank) && c.rank >= 1),
      "battle ksvxDoc cars must preserve authoritative rank"
    );
    assert.strictEqual(inspectEgressCandidate(r.egress).clean, true);
    assertNoForbiddenEgress(r.egress);
  }

  // 2. packJudgeBattleReplays rejects single-car TT doc and packs multi-car battle doc
  const singleCarDoc = {
    ...series.rounds[0].egress.ksvxDoc,
    mode: "tt",
    cars: [series.rounds[0].egress.ksvxDoc.cars[0]],
  };
  assert.throws(
    () => packJudgeBattleReplays([{ matchId: "r1_m1", ksvxDoc: singleCarDoc }]),
    /mode="battle" and >= 2 cars/i
  );
  const packed = packJudgeBattleReplays([
    { matchId: "r1_m1", roundNumber: 1, trackId: "village_R01", ksvxDoc: series.rounds[0].egress.ksvxDoc },
  ]);
  assert.strictEqual(packed.length, 1);
  assert.strictEqual(packed[0].racerCount, 2);
  assert.strictEqual(packed[0].matchId, "r1_m1");

  // 3. runDailyBattleBoardBatch E2E against live Gateway handler
  const { handleArenaApiRequest } = await import("../api/worker.mjs");
  const kvMap = new Map();
  const memKv = {
    async get(k, type) {
      if (!kvMap.has(k)) return null;
      const val = kvMap.get(k);
      if (type === "json") return JSON.parse(val);
      if (type === "arrayBuffer") {
        const b = Buffer.isBuffer(val) ? val : Buffer.from(val);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      }
      return val;
    },
    async put(k, v) { kvMap.set(k, v instanceof ArrayBuffer ? Buffer.from(new Uint8Array(v)) : v); },
    async delete(k) { kvMap.delete(k); },
    async list({ prefix = "", limit = 100 } = {}) {
      const keys = [...kvMap.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
  const stdSec = "x122_std_judge_secret_0123456789";
  const env = {
    ARENA_STORE: memKv,
    SEASON_PHASE: "phase1_live",
    ENCLAVE_MODE: "gateway_prep",
    JUDGE_RUNNER_SECRET: stdSec,
  };
  const nowMs = Date.parse("2026-12-22T20:05:00+08:00");
  const fetchImpl = (u, init = {}) => handleArenaApiRequest(new Request(u, init), env, nowMs);

  // Seed 2 active teams in battle_single pool
  await memKv.put(
    "battle_pool:phase1_live:battle_single",
    JSON.stringify({
      schema: "rekart-arena-battle-pool/v1",
      phase: "phase1_live",
      board: "battle_single",
      updatedAt: new Date(nowMs).toISOString(),
      slots: {
        "alpha-ai": {
          team: "alpha-ai",
          submissionId: "sub_x122_alpha_1",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs - 60_000).toISOString(),
        },
        "beta-ai": {
          team: "beta-ai",
          submissionId: "sub_x122_beta_1",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs - 30_000).toISOString(),
        },
      },
    })
  );

  const observedSingleGridOrder = [];
  const batchRes = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_single",
    roundsPerDay: 4,
    batchId: "2026-12-22T12:00:00Z-r1",
    runnerId: "x122-test-runner",
    allowSynthetic: true,
    fetchImpl,
    runMatchImpl: async ({ match, matchId, track, ratingsByTeam }) => {
      observedSingleGridOrder.push(match.slots.map((s) => s.teamId));
      const matchRacers = match.slots.map((s) => ({
        racerId: s.teamId,
        teamId: s.teamId,
        slotIndex: s.slotIndex,
        kartId: "demo_kart",
        botSpec: { kind: "builtin", policy: "straight" },
      }));
      return runBattleMatch({
        runId: `x122_${matchId}`,
        boardKey: "battle_single",
        track,
        racers: matchRacers,
        maxSteps: 48,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 250 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 500 : 300,
        exportKsv: false,
        exportKsvx: true,
        ratingsByTeam,
      });
    },
  });
  assert.strictEqual(batchRes.ok, true);
  assert.strictEqual(batchRes.skipped, false);
  assert.strictEqual(batchRes.rounds, 1, "1-track battle_single must run strictly 1 round per batch even when roundsPerDay=4");
  assert.strictEqual(batchRes.matchesExecuted, 1);
  assert.strictEqual(batchRes.uploadedReplays.length, 1);
  assert.deepStrictEqual(batchRes.queuedReplays, batchRes.uploadedReplays);

  // Second run with no new models must skip cleanly
  const skippedRes = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_single",
    roundsPerDay: 4,
    allowSynthetic: true,
    fetchImpl,
  });
  assert.strictEqual(skippedRes.ok, true);
  assert.strictEqual(skippedRes.skipped, true);
  assert.strictEqual(skippedRes.skipReason, "NO_NEW_MODELS_SINCE_LAST_BATCH");

  // When beta-ai updates its model for the next batch on battle_single, cross-batch startRoundOffset
  // rotates grid slots ([alpha-ai, beta-ai] -> [beta-ai, alpha-ai]) while still running 1 round!
  await memKv.put(
    "battle_pool:phase1_live:battle_single",
    JSON.stringify({
      schema: "rekart-arena-battle-pool/v1",
      phase: "phase1_live",
      board: "battle_single",
      updatedAt: new Date(nowMs + 5_000).toISOString(),
      slots: {
        "alpha-ai": {
          team: "alpha-ai",
          submissionId: "sub_x122_alpha_1",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs - 60_000).toISOString(),
        },
        "beta-ai": {
          team: "beta-ai",
          submissionId: "sub_x122_beta_2",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs + 5_000).toISOString(),
        },
      },
    })
  );
  const batchRes2 = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_single",
    roundsPerDay: 4,
    batchId: "2026-12-23T12:00:00Z-r1",
    runnerId: "x122-test-runner",
    allowSynthetic: true,
    fetchImpl,
    runMatchImpl: async ({ match, matchId, track, ratingsByTeam }) => {
      observedSingleGridOrder.push(match.slots.map((s) => s.teamId));
      return runBattleMatch({
        runId: `x122_b2_${matchId}`,
        boardKey: "battle_single",
        track,
        racers: match.slots.map((s) => ({
          racerId: s.teamId,
          teamId: s.teamId,
          slotIndex: s.slotIndex,
          kartId: "demo_kart",
          botSpec: { kind: "builtin", policy: "straight" },
        })),
        maxSteps: 48,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 250 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 500 : 300,
        exportKsv: false,
        exportKsvx: true,
        ratingsByTeam,
      });
    },
  });
  assert.strictEqual(batchRes2.ok, true);
  assert.strictEqual(batchRes2.rounds, 1);
  assert.strictEqual(batchRes2.matchesExecuted, 1);
  assert.notDeepStrictEqual(
    observedSingleGridOrder[1],
    observedSingleGridOrder[0],
    "consecutive 1-round single-track batches must rotate start grid slots across batches"
  );

  // Multi-track board (`battle_classic`, 12 tracks): 2 teams cap to 2 distinct-track rounds (never 4),
  // and subsequent batch advances trackOffset to tracks[2..3]!
  await memKv.put(
    "battle_pool:phase1_live:battle_classic",
    JSON.stringify({
      schema: "rekart-arena-battle-pool/v1",
      phase: "phase1_live",
      board: "battle_classic",
      updatedAt: new Date(nowMs).toISOString(),
      slots: {
        "alpha-ai": {
          team: "alpha-ai",
          submissionId: "sub_x122_c_alpha_1",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs - 60_000).toISOString(),
        },
        "beta-ai": {
          team: "beta-ai",
          submissionId: "sub_x122_c_beta_1",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs - 30_000).toISOString(),
        },
      },
    })
  );
  const classicTracksBatch1 = [];
  const classicBatch1 = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_classic",
    roundsPerDay: 4,
    batchId: "2026-12-22T12:00:00Z-classic-b1",
    runnerId: "x122-test-runner",
    allowSynthetic: true,
    fetchImpl,
    runMatchImpl: async ({ match, matchId, track, ratingsByTeam }) => {
      classicTracksBatch1.push(track.id || track.trackId);
      return runBattleMatch({
        runId: `x122_cb1_${matchId}`,
        boardKey: "battle_classic",
        track,
        racers: match.slots.map((s) => ({
          racerId: s.teamId,
          teamId: s.teamId,
          slotIndex: s.slotIndex,
          kartId: "demo_kart",
          botSpec: { kind: "builtin", policy: "straight" },
        })),
        maxSteps: 32,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 250 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 500 : 300,
        exportKsv: false,
        exportKsvx: true,
        ratingsByTeam,
      });
    },
  });
  assert.strictEqual(classicBatch1.rounds, 2, "2 entrants on multi-track board must cap at 2 rounds");
  assert.strictEqual(classicTracksBatch1.length, 2);
  assert.strictEqual(new Set(classicTracksBatch1).size, 2, "each track in a batch must be run at most once");

  const classicTracksBatch2 = [];
  const classicBatch2 = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_classic",
    roundsPerDay: 4,
    batchId: "2026-12-23T12:00:00Z-classic-b2",
    runnerId: "x122-test-runner",
    allowSynthetic: true,
    force: true,
    fetchImpl,
    runMatchImpl: async ({ match, matchId, track, ratingsByTeam }) => {
      classicTracksBatch2.push(track.id || track.trackId);
      return runBattleMatch({
        runId: `x122_cb2_${matchId}`,
        boardKey: "battle_classic",
        track,
        racers: match.slots.map((s) => ({
          racerId: s.teamId,
          teamId: s.teamId,
          slotIndex: s.slotIndex,
          kartId: "demo_kart",
          botSpec: { kind: "builtin", policy: "straight" },
        })),
        maxSteps: 32,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 250 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 500 : 300,
        exportKsv: false,
        exportKsvx: true,
        ratingsByTeam,
      });
    },
  });
  assert.strictEqual(classicBatch2.rounds, 2);
  assert.deepStrictEqual(
    classicTracksBatch2.filter((t) => classicTracksBatch1.includes(t)),
    [],
    "subsequent multi-track batch must advance trackOffset to fresh tracks instead of repeating tracks[0..1]"
  );

  // 4. Single-entrant 8-car self-play: clones 1 active team across 8 slots, preserves neutral Elo, exports 8-car .ksvx
  await memKv.put(
    "battle_pool:phase1_live:battle_popular",
    JSON.stringify({
      schema: "rekart-arena-battle-pool/v1",
      phase: "phase1_live",
      board: "battle_popular",
      updatedAt: new Date(nowMs).toISOString(),
      slots: {
        "solo-ai": {
          team: "solo-ai",
          submissionId: "sub_x122_solo_1",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs - 30_000).toISOString(),
        },
      },
    })
  );
  const observedSoloSlots = [];
  const soloRes = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_popular",
    roundsPerDay: 2,
    batchId: "2026-12-22T12:05:00Z-r2-solo",
    runnerId: "x122-test-runner",
    allowSynthetic: true,
    fetchImpl,
    runMatchImpl: async ({ match, matchId, track, ratingsByTeam }) => {
      assert.strictEqual(match.slots.length, 8, "1-entrant battle must clone model into 8 slots");
      observedSoloSlots.push(match.slots.map((s) => s.racerId));
      const matchRacers = match.slots.map((s) => ({
        racerId: s.racerId || s.teamId,
        teamId: s.teamId,
        slotIndex: s.slotIndex,
        kartId: "demo_kart",
        botSpec: { kind: "builtin", policy: "straight" },
      }));
      const res = await runBattleMatch({
        runId: `x122_solo_${matchId}`,
        boardKey: "battle_popular",
        track,
        racers: matchRacers,
        maxSteps: 48,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 250 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 500 : 300,
        exportKsv: false,
        exportKsvx: true,
        ratingsByTeam,
      });
      assert.strictEqual(res.egress.ratingDeltas.length, 0, "self-play must not emit Plackett-Luce rating deltas");
      assert.strictEqual(res.egress.ksvxDoc.cars.length, 8, "self-play .ksvx must contain all 8 cloned cars");
      assert.deepStrictEqual(
        res.egress.ksvxDoc.cars.map((c) => c.label),
        [
          "solo-ai_c1",
          "solo-ai_c2",
          "solo-ai_c3",
          "solo-ai_c4",
          "solo-ai_c5",
          "solo-ai_c6",
          "solo-ai_c7",
          "solo-ai_c8",
        ],
        "self-play .ksvx must label all 8 cloned cars distinctly"
      );
      assert.ok(
        res.egress.ksvxDoc.cars.every(
          (c) =>
            c.team === "solo-ai" &&
            Number.isInteger(c.rank) &&
            c.rank >= 1 &&
            (c.status === "finished" || c.status === "retired" || c.status === "dnf")
        ),
        "self-play .ksvx must preserve team attribution, integer rank, and race status on all 8 cars"
      );
      return res;
    },
  });
  assert.strictEqual(soloRes.ok, true);
  assert.strictEqual(soloRes.skipped, false);
  assert.strictEqual(soloRes.matchesExecuted, 2);
  assert.strictEqual(soloRes.uploadedReplays.length, 2);
  assert.deepStrictEqual(soloRes.queuedReplays, soloRes.uploadedReplays);
  assert.deepStrictEqual(observedSoloSlots[0], [
    "solo-ai_c1",
    "solo-ai_c2",
    "solo-ai_c3",
    "solo-ai_c4",
    "solo-ai_c5",
    "solo-ai_c6",
    "solo-ai_c7",
    "solo-ai_c8",
  ]);
  assert.strictEqual(soloRes.entries.length, 1);
  assert.strictEqual(soloRes.entries[0].team, "solo-ai");
  assert.strictEqual(soloRes.entries[0].rating, 1500);
  assert.strictEqual(soloRes.entries[0].ratingDelta, 0);
  assert.strictEqual(soloRes.entries[0].matches, 2);

  const soloSkippedRes = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_popular",
    roundsPerDay: 2,
    allowSynthetic: true,
    fetchImpl,
  });
  assert.strictEqual(soloSkippedRes.ok, true);
  assert.strictEqual(soloSkippedRes.skipped, true);
  assert.strictEqual(soloSkippedRes.skipReason, "NO_NEW_MODELS_SINCE_LAST_BATCH");

  // 4b. Single-entrant single-track self-play (`battle_single`) must cap rounds to 1 (no duplicate identical replays)
  await memKv.put(
    "battle_pool:phase1_live:battle_single",
    JSON.stringify({
      schema: "rekart-arena-battle-pool/v1",
      phase: "phase1_live",
      board: "battle_single",
      updatedAt: new Date(nowMs + 10_000).toISOString(),
      slots: {
        "solo-single": {
          team: "solo-single",
          submissionId: "sub_x122_solo_single_1",
          kartId: "demo_kart",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          activatedAt: new Date(nowMs + 10_000).toISOString(),
        },
      },
    })
  );
  const soloSingleRes = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_single",
    roundsPerDay: 4,
    batchId: "2026-12-22T12:10:00Z-r4-solo-single",
    runnerId: "x122-test-runner",
    allowSynthetic: true,
    force: true,
    fetchImpl,
    runMatchImpl: async ({ match, matchId, track, ratingsByTeam }) => {
      assert.strictEqual(match.slots.length, 8);
      return runBattleMatch({
        runId: `x122_solo_single_${matchId}`,
        boardKey: "battle_single",
        track,
        racers: match.slots.map((s) => ({
          racerId: s.racerId || s.teamId,
          teamId: s.teamId,
          slotIndex: s.slotIndex,
          kartId: "demo_kart",
          botSpec: { kind: "builtin", policy: "straight" },
        })),
        maxSteps: 32,
        stepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 250 : 120,
        firstStepTimeoutMs: process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1" ? 500 : 300,
        exportKsv: false,
        exportKsvx: true,
        ratingsByTeam,
      });
    },
  });
  assert.strictEqual(soloSingleRes.ok, true);
  assert.strictEqual(soloSingleRes.rounds, 1, "1-entrant single-track self-play must cap rounds to 1");
  assert.strictEqual(soloSingleRes.matchesExecuted, 1, "1-entrant single-track self-play must execute 1 match");
  assert.strictEqual(soloSingleRes.uploadedReplays.length, 1, "1-entrant single-track self-play must upload 1 replay");

  // 5. All-car step-0 DQ fail-closed guard (never silently publish wins=0/empty replays on infra/timeout failure)
  let step0PublishCalled = false;
  const guardedFetch = async (url, init) => {
    if (String(url).includes("/battle-results/")) {
      step0PublishCalled = true;
    }
    return fetchImpl(url, init);
  };
  await assert.rejects(
    () =>
      runDailyBattleBoardBatch({
        endpoint: "https://api.arena.rekart.racing",
        secret: stdSec,
        board: "battle_popular",
        roundsPerDay: 1,
        allowSynthetic: true,
        force: true,
        fetchImpl: guardedFetch,
        runMatchImpl: async ({ match }) => ({
          egress: {
            standings: match.slots.map((s) => ({
              rank: 1,
              racerId: s.racerId,
              teamId: s.teamId,
              slotIndex: s.slotIndex,
              finishTimeMs: null,
              dnf: true,
            })),
            ratingDeltas: [],
            ksvxDoc: null,
          },
          diagnostics: {
            trackId: "village_R01",
            sandboxes: match.slots.map((s) => ({
              racerId: s.racerId,
              teamId: s.teamId,
              slotIndex: s.slotIndex,
              finished: false,
              disqualified: true,
              violation: { code: "STEP_TIMEOUT", message: "step 0 exceeded 40ms" },
              framesRecorded: 1,
            })),
          },
        }),
      }),
    /ALL_CARS_STEP0_DISQUALIFIED/,
    "battle-runner must fail closed when all cars DQ at step 0 with <2 frames"
  );
  assert.strictEqual(step0PublishCalled, false, "step-0 all-car DQ must abort BEFORE publishing battle-results");

  // 6. Normal DNF (cars actually ran >=2 frames without DQ) must NOT falsely trigger step-0 DQ guard
  const normalDnfRes = await runDailyBattleBoardBatch({
    endpoint: "https://api.arena.rekart.racing",
    secret: stdSec,
    board: "battle_popular",
    roundsPerDay: 1,
    allowSynthetic: true,
    force: true,
    batchId: "2026-12-21T20:30:00Z-dnf-ok",
    fetchImpl,
    runMatchImpl: async ({ match }) => ({
      egress: {
        standings: match.slots.map((s) => ({
          rank: 1,
          racerId: s.racerId,
          teamId: s.teamId,
          slotIndex: s.slotIndex,
          finishTimeMs: null,
          dnf: true,
        })),
        ratingDeltas: [],
        ksvxDoc: null,
      },
      diagnostics: {
        trackId: "village_R01",
        sandboxes: match.slots.map((s) => ({
          racerId: s.racerId,
          teamId: s.teamId,
          slotIndex: s.slotIndex,
          finished: false,
          disqualified: false,
          violation: null,
          framesRecorded: 600,
        })),
      },
    }),
  });
  assert.strictEqual(normalDnfRes.ok, true);
  assert.strictEqual(normalDnfRes.matchDiagnostics.length, 1);
  assert.strictEqual(normalDnfRes.matchDiagnostics[0].step0Disqualified, 0);

  // 7. readSubmissionManifestHints extracts dualBoostAuto from submission ZIP
  const { zipSync } = await import("../../WebClient/public/vendor/fflate.js");
  const hintTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-battle-hints-"));
  try {
    const zipTruePath = path.join(hintTmpDir, "dual_true.zip");
    const manifestBase = {
      schema: "rekart-arena-submission/v2",
      team: "hint-team",
      engineId: "rekart_phys",
      kartId: "cotton_sr",
      stepDtMs: 16,
      speedTier: "official_default",
      sampler: { path: "sampler.mjs", format: "mjs" },
      model: { path: "model.onnx", opset: 17 },
      obsBytes: 64,
      hiddenStateBytes: 0,
      dualBoostAuto: true,
    };
    fs.writeFileSync(
      zipTruePath,
      Buffer.from(zipSync({ "manifest.json": new TextEncoder().encode(JSON.stringify(manifestBase)) }))
    );
    assert.deepStrictEqual(readSubmissionManifestHints(zipTruePath), { dualBoostAuto: true });

    const zipFalsePath = path.join(hintTmpDir, "dual_false.zip");
    fs.writeFileSync(
      zipFalsePath,
      Buffer.from(
        zipSync({
          "wrapped/manifest.json": new TextEncoder().encode(JSON.stringify({ ...manifestBase, dualBoostAuto: false })),
        })
      )
    );
    assert.deepStrictEqual(readSubmissionManifestHints(zipFalsePath), { dualBoostAuto: false });
  } finally {
    fs.rmSync(hintTmpDir, { recursive: true, force: true });
  }

  // 7b. runBattleMatchInDocker uses a unique per-invocation filename/inode (`match-job-<nonce>.json`)
  //     and cleans it up on exit so macOS/OrbStack VirtioFS never truncates growing JSON (`563B -> 573B`).
  {
    const dockerTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-docker-inode-"));
    try {
      const seenContainerJobPaths = [];
      const seenParsedPayloads = [];
      const fakeDockerExec = (_bin, args) => {
        if (args[0] === "rm") return "";
        const evalIdx = args.indexOf("--eval-match");
        const nonceIdx = args.indexOf("--frame-nonce");
        assert.ok(evalIdx > 0 && nonceIdx > 0, "expected --eval-match and --frame-nonce in docker args");
        const containerJobPath = args[evalIdx + 1];
        const nonce = args[nonceIdx + 1];
        assert.match(containerJobPath, /^\/in\/match-job-[0-9a-f]{32}\.json$/);
        seenContainerJobPaths.push(containerJobPath);
        const hostJobPath = path.join(dockerTmpDir, path.basename(containerJobPath));
        const rawText = fs.readFileSync(hostJobPath, "utf8");
        const parsedJob = JSON.parse(rawText);
        seenParsedPayloads.push({ bytes: Buffer.byteLength(rawText, "utf8"), parsedJob });
        const markers = buildBattleMatchFrameMarkers(nonce);
        return `${markers.start}\n${JSON.stringify({ egress: { standings: [], ratingDeltas: [] }, diagnostics: { ok: true } })}\n${markers.end}\n`;
      };
      const baseJob = {
        boardKey: "battle_single",
        trackId: "village_R01",
        allowSynthetic: false,
        maxSteps: 36000,
        firstStepTimeoutMs: 160,
        exportReplays: true,
        racers: [
          { racerId: "Rollerlau", teamId: "Rollerlau", slotIndex: 0, kartId: "whiteknightxun", decisionStepDtMs: 16, coordinateFrame: "web-mirrored", zipFileName: "Rollerlau.zip" },
          { racerId: "apenix", teamId: "apenix", slotIndex: 1, kartId: "whiteknightxun", decisionStepDtMs: 16, coordinateFrame: "native", zipFileName: "apenix.zip" },
        ],
      };
      runBattleMatchInDocker({
        dockerImage: "rekart-arena-judge-standard:latest",
        workDir: dockerTmpDir,
        matchJob: { runId: "2026-12-27T12:05:31Z-r4_r1_m1", ratingsByTeam: { apenix: 1543, Rollerlau: 1457 }, ...baseJob },
        execFileSyncImpl: fakeDockerExec,
      });
      runBattleMatchInDocker({
        dockerImage: "rekart-arena-judge-standard:latest",
        workDir: dockerTmpDir,
        matchJob: { runId: "2026-12-27T12:05:31Z-r4_r2_m1", ratingsByTeam: { apenix: 1552.0889, Rollerlau: 1447.9111 }, ...baseJob },
        execFileSyncImpl: fakeDockerExec,
      });
      assert.strictEqual(seenContainerJobPaths.length, 2);
      assert.notStrictEqual(seenContainerJobPaths[0], seenContainerJobPaths[1]);
      assert.ok(seenParsedPayloads[1].bytes > seenParsedPayloads[0].bytes);
      assert.strictEqual(seenParsedPayloads[1].parsedJob.racers[1].zipFileName, "apenix.zip");
      assert.deepStrictEqual(
        fs.readdirSync(dockerTmpDir).filter((f) => f.startsWith("match-job-")),
        [],
        "temporary match-job-<nonce>.json files must be removed in finally"
      );
    } finally {
      fs.rmSync(dockerTmpDir, { recursive: true, force: true });
    }
  }

  // 8. Mixed `standard` + `confidential` 8-car battle E2E + Option A in-season Judge digest rotation (`1799c428...` -> upgraded TEE)
  {
    const rollerlauDigest = "1799c428c6ba2c807944571a0f0af4426ba43339da840e14dd39f61aca9e5cbd";
    assert.ok(
      SEASON_HISTORICAL_TEE_MEASUREMENTS_SHA256.includes(rollerlauDigest),
      "historical-tee-measurements.json must include active Season 1 GHCR digest 1799c428..."
    );

    const mixKvMap = new Map();
    const mixKv = {
      async get(k, type = "text") {
        if (!mixKvMap.has(k)) return null;
        const v = mixKvMap.get(k);
        if (type === "arrayBuffer") {
          if (v instanceof ArrayBuffer) return v.slice(0);
          if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
          const enc = new TextEncoder().encode(String(v));
          return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
        }
        return typeof v === "string" ? v : new TextDecoder().decode(v);
      },
      async put(k, v) {
        mixKvMap.set(k, v);
      },
      async delete(k) {
        mixKvMap.delete(k);
      },
    };

    const gwEd = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "der" },
    });
    const kmsRsa = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const kmsResource =
      "projects/rekart-test-proj/locations/asia-east1/keyRings/rekart-kr/cryptoKeys/season-key/cryptoKeyVersions/1";

    const mixStdSec = "mixed-battle-standard-judge-secret-1111111111";
    const mixConfSec = "mixed-battle-confidential-judge-secret-2222222222";
    const mixSignSec = "mixed-battle-team-token-signing-secret-3333333333";
    const mixEnv = {
      ARENA_STORE: mixKv,
      SEASON_PHASE: "phase1_live",
      ENCLAVE_MODE: "sev_snp_live",
      JUDGE_RUNNER_SECRET: mixStdSec,
      CONFIDENTIAL_JUDGE_SECRET: mixConfSec,
      ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(gwEd.privateKey).toString("base64"),
      ATTESTATION_ROOT_PUBKEY_PEM: gwEd.publicKey,
      API_TOKEN_SIGNING_SECRET: mixSignSec,
    };

    const mixFetch = async (u, init = {}) => {
      const urlStr = String(u);
      if (urlStr === `https://cloudkms.googleapis.com/v1/${kmsResource}/publicKey`) {
        return new Response(
          JSON.stringify({
            pem: kmsRsa.publicKey,
            algorithm: "RSA_DECRYPT_OAEP_2048_SHA256",
            protectionLevel: "HSM",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (urlStr === `https://cloudkms.googleapis.com/v1/${kmsResource}:asymmetricDecrypt`) {
        const reqBody = JSON.parse(String(init.body || "{}"));
        const pt = crypto.privateDecrypt(
          {
            key: kmsRsa.privateKey,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256",
          },
          Buffer.from(reqBody.ciphertext, "base64")
        );
        return new Response(
          JSON.stringify({ plaintext: pt.toString("base64") }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return handleArenaApiRequest(new Request(urlStr, init), mixEnv, nowMs);
    };

    const kmsUnwrapper = createGcpCloudKmsUnwrapper({
      kmsKeyVersion: kmsResource,
      accessTokenProvider: async () => "mock-kms-sts-token",
      fetchImpl: mixFetch,
    });

    const simSnpReport = Buffer.alloc(1184, 0);
    simSnpReport.writeUInt32LE(2, 0);
    simSnpReport.writeUInt32LE(0x30000, 8);
    const launch384 = sha384Hex("rekart-confidential-space-vm");
    Buffer.from(launch384, "hex").copy(simSnpReport, 144);

    // Publish initial live attestation pinned to `1799c428...` (before Judge image upgrade)
    await publishConfidentialAttestation({
      endpoint: "https://api.arena.rekart.racing",
      secret: mixConfSec,
      attestationPayload: {
        platform: "amd-sev-snp",
        measurementSha256: rollerlauDigest,
        launchMeasurementSha384: launch384,
        publicKeyPem: kmsRsa.publicKey,
        snpReportBase64: simSnpReport.toString("base64"),
        seasonId: "rekart-arena-season-v1",
        keyMode: TEE_SEASON_KEY_MODE,
        policyFlags: { debugDisabled: true, migrateDisabled: true, smtAllowed: false },
      },
      fetchImpl: mixFetch,
    });

    const mixTmp = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-mix-btl-"));
    try {
      const rootPemPath = path.join(mixTmp, "root.pem");
      fs.writeFileSync(rootPemPath, gwEd.publicKey, "utf8");

      const stdTeamTok = await mintTeamApiToken({
        team: "apenix",
        secret: mixSignSec,
        expUnixSec: Math.floor(nowMs / 1000) + 3600,
      });
      const confTeamTok = await mintTeamApiToken({
        team: "Rollerlau",
        secret: mixSignSec,
        expUnixSec: Math.floor(nowMs / 1000) + 3600,
      });

      // Standard entrant (`apenix`) submits to `battle_single` & passes standard qualifier
      const stdUp = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        privacy: "standard",
        standardPrivacyAcknowledged: true,
        endpoint: "https://api.arena.rekart.racing",
        board: "battle_single",
        team: "apenix",
        token: stdTeamTok,
        nowMs,
        skipVerify: true,
        fetchImpl: mixFetch,
      });
      assert.strictEqual(stdUp.ok, true, JSON.stringify(stdUp.errors));
      const stdDrain = await runJudgeWorkerCycle({
        endpoint: "https://api.arena.rekart.racing",
        secret: mixStdSec,
        runnerId: "std-mac-mini",
        allowSynthetic: true,
        attemptsPerTrack: 1,
        maxSteps: 800,
        fetchImpl: mixFetch,
      });
      assert.strictEqual(stdDrain.processedCount, 1);

      // Pure-standard pool (`apenix` solo) does NOT run in confidential TEE
      const pureStdInTee = await runConfidentialBattlePools({
        endpoint: "https://api.arena.rekart.racing",
        secret: mixConfSec,
        runnerId: "tee-cvm-initial",
        gcpKmsUnwrapper: kmsUnwrapper,
        expectedMeasurementSha256: rollerlauDigest,
        allowSynthetic: true,
        roundsPerDay: 1,
        maxSteps: 36,
        boards: ["battle_single"],
        fetchImpl: mixFetch,
      });
      assert.strictEqual(pureStdInTee.executedBoards, 0);
      assert.strictEqual(pureStdInTee.results[0].skipped, true);
      assert.strictEqual(pureStdInTee.results[0].skipReason, "NO_CONFIDENTIAL_MODELS_IN_POOL");

      // Confidential entrant (`Rollerlau`) uploads encrypted against `1799c428...` & passes qualifier
      const confUp = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        privacy: "confidential",
        endpoint: "https://api.arena.rekart.racing",
        board: "battle_single",
        team: "Rollerlau",
        token: confTeamTok,
        expectedMeasurement: rollerlauDigest,
        rootKeyPath: rootPemPath,
        nowMs,
        skipVerify: true,
        fetchImpl: mixFetch,
      });
      assert.strictEqual(confUp.ok, true, JSON.stringify(confUp.errors));

      const confDrain = await runConfidentialJudgeCycle({
        mode: "gcp-sev-snp",
        endpoint: "https://api.arena.rekart.racing",
        secret: mixConfSec,
        runnerId: "tee-cvm-qual",
        gcpKmsUnwrapper: kmsUnwrapper,
        expectedMeasurementSha256: rollerlauDigest,
        expectedLaunchMeasurementSha384: launch384,
        allowSynthetic: true,
        attemptsPerTrack: 1,
        concurrency: 1,
        maxSteps: 800,
        fetchImpl: mixFetch,
      });
      assert.strictEqual(confDrain.processedCount, 1);
      assert.strictEqual(confDrain.processed[0].passed, true);

      // Standard runner (`enixs-mac-mini` / `battle-daily.yml`) MUST cleanly skip mixed confidential board (even with force=true!)
      const stdSkipMixed = await runDailyBattleBoardBatch({
        endpoint: "https://api.arena.rekart.racing",
        secret: mixStdSec,
        channel: "standard",
        board: "battle_single",
        force: true,
        allowSynthetic: true,
        fetchImpl: mixFetch,
      });
      assert.strictEqual(stdSkipMixed.ok, true);
      assert.strictEqual(stdSkipMixed.skipped, true);
      assert.strictEqual(stdSkipMixed.skipReason, "REQUIRES_CONFIDENTIAL_TEE");

      // Now simulate promoting a NEW Judge container digest (`upgradedDigest`) under the same KMS key
      const upgradedDigest = sha256Hex("rekart-judge-2026-12-26-option-a-upgrade");

      // Verify single-submission queue mode (`allowHistoricalMeasurements: false`) STILL rejects old digest,
      // AND outer-header tampering on historical mode (`outer !== AAD`) STILL fails closed!
      const rawCipherStr = await mixKv.get(`cipher:${confUp.upload.receipt.submissionId}:0`);
      if (rawCipherStr) {
        const storedEnv = JSON.parse(rawCipherStr);
        await assert.rejects(
          () =>
            decryptConfidentialEnvelopeInMemory({
              envelope: storedEnv,
              gcpKmsUnwrapper: kmsUnwrapper,
              expectedMeasurementSha256: upgradedDigest,
              allowHistoricalMeasurements: false,
            }),
          (err) => err && err.code === "MEASUREMENT_MISMATCH"
        );
        await assert.rejects(
          () =>
            decryptConfidentialEnvelopeInMemory({
              envelope: { ...storedEnv, measurementSha256: upgradedDigest },
              gcpKmsUnwrapper: kmsUnwrapper,
              expectedMeasurementSha256: upgradedDigest,
              allowHistoricalMeasurements: true,
            }),
          (err) => err && err.code === "MEASUREMENT_MISMATCH",
          "mismatched outer vs GCM AAD measurement must fail closed even when allowHistoricalMeasurements=true"
        );
      }

      // Upgraded SEV-SNP TEE runs `runConfidentialBattlePools`: unwraps `Rollerlau` (`1799c428...`) via Option A,
      // loads `apenix` standard zip in RAM, executes live lockstep 1-Car-1-Sandbox battle with `diskWrites === 0`,
      // uploads `.ksvx` replay, and publishes Plackett-Luce ratings for both teams!
      const teeBattleRes = await runConfidentialBattlePools({
        endpoint: "https://api.arena.rekart.racing",
        secret: mixConfSec,
        runnerId: "tee-cvm-upgraded",
        gcpKmsUnwrapper: kmsUnwrapper,
        expectedMeasurementSha256: upgradedDigest,
        allowSynthetic: true,
        roundsPerDay: 1,
        maxSteps: 48,
        batchId: "2026-12-26T12:00:00Z",
        boards: ["battle_single", "battle_popular"],
        fetchImpl: mixFetch,
      });
      assert.strictEqual(teeBattleRes.ok, true);
      assert.strictEqual(teeBattleRes.executedBoards, 1);
      assert.strictEqual(teeBattleRes.diskWrites, 0, "confidential + mixed TEE battle must execute with 0 disk writes");
      const singleRes = teeBattleRes.results.find((r) => r.board === "battle_single");
      const popRes = teeBattleRes.results.find((r) => r.board === "battle_popular");
      assert.strictEqual(singleRes.skipped, false);
      assert.strictEqual(singleRes.matchesExecuted, 1);
      assert.strictEqual(singleRes.uploadedReplays.length, 1);
      assert.strictEqual(popRes.skipped, true);

      const finalLb = await (
        await mixFetch("https://api.arena.rekart.racing/v1/leaderboard?board=battle_single")
      ).json();
      assert.strictEqual(finalLb.count, 2);
      assert.deepStrictEqual(
        finalLb.entries.map((e) => e.team).sort(),
        ["apenix", "rollerlau"]
      );
    } finally {
      fs.rmSync(mixTmp, { recursive: true, force: true });
    }
  }

  console.log(
    "  [22/22] PASS X-122 daily battle runner E2E (multi-car .ksvx rank preservation, 1-entrant 8-car self-play, battle-replays upload, battle-results auto-enqueue, no-new-model skip, step-0 all-car DQ guard & dualBoostAuto manifest hints)"
  );
}

async function main() {
  console.log("Running ReKart Arena Open Judge & Sandbox TEE E2E suite...");
  await testTeeAttestationEncryptionAndEgress();
  await testSandboxSpecsAndCostBudget();
  await testLiveMultiCarSandboxesHostileIsolationAndKsv();
  await testHardestFirstFailFastTimeTrial();
  await testQuotaGovernanceRotationAndEngineIsolation();
  await testLiveRekartPhysCollisionAndDraftLockstep();
  await testRealDualComponentSubmissionBattle();
  await testTasAutoTaggingAndEgressSanitization();
  await testPersistentSeasonKmsAndDailyFourRoundBattle();
  await testDeterministicTimeTrialAndEliminationBrackets();
  await testSixTiersAndThirtyTwoSlotPromotionGauntlet();
  await testStandardJudgeConsumerEndToEnd();
  await testConfidentialJudgeConsumerEndToEnd();
  await testNativeUnrestrictedFrequencyTasJudgeEndToEnd();
  await testX108ReplayKsvxEgressAndFraming();
  await testUnifiedEightMsPhysicsAndMixedFrequencyDecisionStride();
  await testClosedLoopNitroGrantAndConsumeInBattleMatch();
  await testLocalEvaluatorVsJudgeClosedLoopTraceParity();
  await testStandingStartBoostParityAcrossAiTasAndEightCarBattle();
  await testCoordinateFrameCompatInStandardAndConfidentialJudge();
  await testX122DailyBattleReplayRunnerEndToEnd();
  await testBattleJudgeVsReplayStudioZeroUlpParity();
  await testArenaAppearanceStampingInTimeTrialAndEightCarBattle();
  console.log("PASS test-judge (24/24 suites green)");
}

async function testArenaAppearanceStampingInTimeTrialAndEightCarBattle() {
  const {
    ARENA_OFFICIAL_DRIVER_POOL,
    resolveArenaTeamAppearance,
  } = await import("../../WebClient/public/play/arena-appearance.js");
  const {
    readSubmissionManifestHints,
    restampBattleKsvxAppearancesOnHost,
  } = await import("./battle-runner-cli.mjs");
  const synthTrack = buildSyntheticArenaTrack({ trackId: "arena_appearance_track", targetDistanceMeters: 8 });
  const testRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const localMetaPath = path.resolve(testRepoRoot, "WebClient", "public", "assets", "catalog-metadata.json");
  let expectedMainPool = [...ARENA_OFFICIAL_DRIVER_POOL];
  if (fs.existsSync(localMetaPath)) {
    const meta = JSON.parse(fs.readFileSync(localMetaPath, "utf8"));
    if (Array.isArray(meta?.classicDriverIds) && meta.classicDriverIds.length > 0) {
      expectedMainPool = [...new Set(meta.classicDriverIds.map((id) => String(id || "").trim()).filter(Boolean))];
    }
  }
  const expectedMainSet = new Set(expectedMainPool);
  const expectedDistinctIn8 = Math.min(8, expectedMainPool.length);

  // 1. Single-car Time Trial stamps deterministic team-hashed main-character driverId & non-zero officialColorId into .ksvx & .ksv
  const ttHashRes = await runTimeTrialEvent({
    runId: "tt_hash_appearance_01",
    boardKey: "single_tt",
    tracks: [synthTrack],
    racer: {
      racerId: "Nebula-Team",
      teamId: "Nebula-Team",
      kartId: "demo_kart",
      botSpec: { kind: "builtin", policy: "straight" },
    },
    maxSteps: 180,
    exportKsv: true,
    exportKsvx: true,
  });
  const expectedTeamSig = resolveArenaTeamAppearance(
    { team: "Nebula-Team" },
    { driverPool: expectedMainPool },
  );
  assert.ok(ttHashRes.egress.ksvxDoc && ttHashRes.egress.ksvxDoc.cars.length === 1);
  assert.strictEqual(ttHashRes.egress.ksvxDoc.cars[0].driverId, expectedTeamSig.driverId);
  assert.strictEqual(ttHashRes.egress.ksvxDoc.cars[0].driverSource, "team-hash");
  assert.ok(expectedMainSet.has(ttHashRes.egress.ksvxDoc.cars[0].driverId), "auto-filled TT driver must be an official main character");
  assert.strictEqual(ttHashRes.egress.ksvxDoc.cars[0].officialColorId, expectedTeamSig.officialColorId);
  assert.notStrictEqual(ttHashRes.egress.ksvxDoc.cars[0].driverId, "demo_driver");
  assert.ok(ttHashRes.egress.ksvxDoc.cars[0].officialColorId >= 1);

  // Explicit entrant preference on TT racer overrides team hash cleanly
  const ttPrefRes = await runTimeTrialEvent({
    runId: "tt_pref_appearance_01",
    boardKey: "single_tt",
    tracks: [synthTrack],
    racer: {
      racerId: "Nebula-Team",
      teamId: "Nebula-Team",
      kartId: "demo_kart",
      driverId: "tiera",
      officialColorId: 54,
      botSpec: { kind: "builtin", policy: "straight" },
    },
    maxSteps: 180,
    exportKsv: true,
    exportKsvx: true,
  });
  assert.strictEqual(ttPrefRes.egress.ksvxDoc.cars[0].driverId, "tiera");
  assert.strictEqual(ttPrefRes.egress.ksvxDoc.cars[0].driverSource, "preference");
  assert.strictEqual(ttPrefRes.egress.ksvxDoc.cars[0].officialColorId, 54);

  // 2. 8-Car Battle (with colliding preferences AND 1-team 8-car self-play) restricts auto-fills strictly to official main characters with minimal repeats
  const collidingRacers = Array.from({ length: 8 }, (_, idx) => ({
    racerId: `entrant-${idx + 1}`,
    teamId: `entrant-${idx + 1}`,
    kartId: "demo_kart",
    ...(idx < 3 ? { driverId: "dao", officialColorId: 27 } : {}),
    botSpec: { kind: "builtin", policy: "straight" },
  }));
  const battleRes = await runBattleMatch({
    runId: "battle_8car_appearance_dedup",
    boardKey: "battle_single",
    track: synthTrack,
    racers: collidingRacers,
    maxSteps: 64,
    exportKsv: true,
    exportKsvx: true,
  });
  const battleCars = battleRes.egress.ksvxDoc.cars;
  assert.strictEqual(battleCars.length, 8);
  assert.strictEqual(
    new Set(battleCars.map((c) => c.driverId)).size,
    expectedDistinctIn8,
    `8-car battle .ksvx must assign ${expectedDistinctIn8} distinct main driverIds`,
  );
  assert.ok(
    battleCars.every((c) => expectedMainSet.has(c.driverId)),
    `all 8 battle cars must use main characters, got ${battleCars.map((c) => c.driverId).join(",")}`,
  );
  assert.strictEqual(new Set(battleCars.map((c) => c.officialColorId)).size, 8, "8-car battle .ksvx must assign 8 distinct officialColorIds");
  assert.ok(battleCars.every((c) => c.driverId !== "demo_driver" && c.officialColorId >= 1));
  const { unpackVisualState } = await import("../../WebClient/public/play/ghost-schema.js");
  for (let carIdx = 0; carIdx < battleCars.length; carIdx += 1) {
    const bc = battleCars[carIdx];
    assert.ok(
      Array.isArray(bc.meta && bc.meta.webVisualStates) && bc.meta.webVisualStates.length === bc.frames.length,
      `battle car ${bc.label} must emit full per-frame webVisualStates`,
    );
    const decodedWvs = bc.meta.webVisualStates.map((w) => unpackVisualState(w));
    assert.ok(
      decodedWvs.every((v) => v.valid && v.draftRecorded && !v.draftOnly),
      `battle car ${bc.label} webVisualStates must carry full native visual state (draftOnly=false) + draftRecorded=true`,
    );
    let boostFrameCount = 0;
    let boostWithActionCount = 0;
    for (let i = 0; i < bc.frames.length; i += 1) {
      if (Number(bc.frames[i][15]) > 0 || Number(bc.frames[i][17]) > 0) {
        boostFrameCount += 1;
        if (decodedWvs[i].actionState > 0) boostWithActionCount += 1;
      }
    }
    if (boostFrameCount > 0) {
      assert.ok(
        boostWithActionCount > 0,
        `battle car ${bc.label} had ${boostFrameCount} boostActive frames but 0 non-zero actionState`,
      );
    }
  }
  const parsedKsv = parseKsvFile(battleRes.egress.ksvBytes);
  assert.strictEqual(parsedKsv.players.length, 8);

  // Self-play (same teamId across all 8 cars) uses only main characters with minimum repeats (8/8 when catalog-metadata.json present)
  const selfPlayRacers = Array.from({ length: 8 }, (_, idx) => ({
    racerId: `solo-bot_c${idx + 1}`,
    teamId: "solo-bot",
    kartId: "demo_kart",
    botSpec: { kind: "builtin", policy: "straight" },
  }));
  const selfPlayRes = await runBattleMatch({
    runId: "battle_selfplay_appearance_dedup",
    boardKey: "battle_single",
    track: synthTrack,
    racers: selfPlayRacers,
    maxSteps: 48,
    exportKsv: false,
    exportKsvx: true,
  });
  assert.strictEqual(new Set(selfPlayRes.egress.ksvxDoc.cars.map((c) => c.driverId)).size, expectedDistinctIn8);
  assert.ok(selfPlayRes.egress.ksvxDoc.cars.every((c) => expectedMainSet.has(c.driverId)));
  assert.strictEqual(new Set(selfPlayRes.egress.ksvxDoc.cars.map((c) => c.officialColorId)).size, 8);

  // 2b. Host-side restamp replaces legacy/Docker secondary auto-fills with main characters while preserving explicit preferences
  const legacyDockerDoc = {
    ...selfPlayRes.egress.ksvxDoc,
    cars: selfPlayRes.egress.ksvxDoc.cars.map((c, idx) => ({
      ...c,
      driverId: ["taki", "brodi", "neo", "mobi", "erini", "tiera", "wonwon", "kwanwoo"][idx],
      driverSource: undefined,
    })),
  };
  const slotPrefs = legacyDockerDoc.cars.map((c, idx) => ({
    label: c.label,
    driverId: idx === 0 ? "tiera" : null,
    officialColorId: null,
  }));
  const restamped = restampBattleKsvxAppearancesOnHost(legacyDockerDoc, slotPrefs, {
    mainDriverPool: expectedMainPool,
  });
  assert.strictEqual(restamped.changed, true);
  assert.strictEqual(restamped.ksvxDoc.cars[0].driverId, "tiera", "explicit entrant preference must be preserved");
  assert.strictEqual(restamped.ksvxDoc.cars[0].driverSource, "preference");
  const autoFilledRestamped = restamped.ksvxDoc.cars.slice(1);
  assert.ok(
    autoFilledRestamped.every((c) => expectedMainSet.has(c.driverId)),
    `auto-filled slots must be restamped strictly to main characters, got ${autoFilledRestamped.map((c) => c.driverId).join(",")}`,
  );
  assert.strictEqual(new Set(autoFilledRestamped.map((c) => c.driverId)).size, 7);

  // 3. readSubmissionManifestHints extracts optional driverId & officialColorId when present
  const hintDir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-app-hints-"));
  try {
    const zipPrefPath = path.join(hintDir, "pref.zip");
    fs.writeFileSync(
      zipPrefPath,
      Buffer.from(
        zipSync({
          "manifest.json": new TextEncoder().encode(
            JSON.stringify({
              schema: "rekart-arena-submission/v2",
              team: "pref-hint-team",
              engineId: "rekart_phys",
              kartId: "cotton_sr",
              stepDtMs: 16,
              speedTier: "official_default",
              sampler: { path: "sampler.mjs", format: "mjs" },
              model: { path: "model.onnx", opset: 17 },
              obsBytes: 64,
              hiddenStateBytes: 0,
              dualBoostAuto: true,
              preferredDriverId: "kephi",
              preferredColorId: 11,
            }),
          ),
        }),
      ),
    );
    assert.deepStrictEqual(readSubmissionManifestHints(zipPrefPath), {
      dualBoostAuto: true,
      driverId: "kephi",
      officialColorId: 11,
    });
  } finally {
    fs.rmSync(hintDir, { recursive: true, force: true });
  }
  console.log(
    "  [24/24] PASS Arena deterministic TT team-hash & 8-car Battle character/paint deduplication (.ksvx + .ksv + manifest hints)",
  );

  // =========================================================================
  // 25. Strict 0-Deviation `web-mirrored` Battle Sandbox Boundary Adapter +
  //     Mixed `native` vs `web-mirrored` Head-to-Head 8-Car Battle Completion
  // =========================================================================
  const mirrorPackDir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-mirror-battle-pack-"));
  const repoRoot = path.resolve(__dirname, "..", "..");
  try {
    fs.mkdirSync(path.join(mirrorPackDir, "tracks"), { recursive: true });
    fs.mkdirSync(path.join(mirrorPackDir, "karts"), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "WebClient", "public", "assets", "demo-pack", "karts", "demo_kart.json"),
      path.join(mirrorPackDir, "karts", "demo_kart.json")
    );

    // Build a real KTRK v2 `.ktkz` + v8 official closed-loop circular course graph
    // at offset native coordinates (`centerX=256, centerY=456, groundZ=32, mirrorX=true`):
    //   - In `native` space, the loop curves counter-clockwise (requires continuous LEFT steering).
    //   - In `web-mirrored` space (`x' = 256 - x`), the loop curves clockwise (requires continuous RIGHT steering).
    const trackId = "mirror_curve_R01";
    const cx = 256;
    const cy = 456;
    const gz = 32;
    const radius = 80;
    const floorMinX = 32;
    const floorMaxX = 480;
    const floorMinY = 232;
    const floorMaxY = 680;
    const ktrkVerts = [
      [floorMinX, floorMinY, gz, 0, 0],
      [floorMaxX, floorMinY, gz, 1, 0],
      [floorMaxX, floorMaxY, gz, 1, 1],
      [floorMinX, floorMaxY, gz, 0, 1],
    ];
    const ktrkIndices = [0, 1, 2, 0, 2, 3];
    const rawKtrk = Buffer.alloc(44 + 204 + ktrkVerts.length * 20 + ktrkIndices.length * 4);
    rawKtrk.write("KTRK", 0, "ascii");
    rawKtrk.writeUInt32LE(2, 4);
    rawKtrk.writeUInt32LE(1, 8);
    rawKtrk.writeUInt32LE(ktrkVerts.length, 12);
    rawKtrk.writeUInt32LE(ktrkIndices.length / 3, 16);
    const bMin = [floorMinX, floorMinY, gz];
    const bMax = [floorMaxX, floorMaxY, gz];
    for (let a = 0; a < 3; a += 1) {
      rawKtrk.writeFloatLE(bMin[a], 20 + a * 4);
      rawKtrk.writeFloatLE(bMax[a], 32 + a * 4);
    }
    let kOff = 44;
    rawKtrk.write("ROAD_MAIN_0", kOff, 48, "ascii");
    rawKtrk.write(trackId, kOff + 96, 96, "ascii");
    rawKtrk.writeUInt32LE(1, kOff + 192);
    rawKtrk.writeUInt32LE(ktrkVerts.length, kOff + 196);
    rawKtrk.writeUInt32LE(ktrkIndices.length, kOff + 200);
    kOff += 204;
    for (const v of ktrkVerts) {
      for (let c = 0; c < 5; c += 1) {
        rawKtrk.writeFloatLE(v[c], kOff);
        kOff += 4;
      }
    }
    for (const idx of ktrkIndices) {
      rawKtrk.writeUInt32LE(idx, kOff);
      kOff += 4;
    }
    const zlibMod = await import("node:zlib");
    const compKtrk = zlibMod.default.deflateRawSync(rawKtrk);
    const ktkzBuf = Buffer.alloc(8 + compKtrk.length);
    ktkzBuf.write("KTKZ", 0, "ascii");
    ktkzBuf.writeUInt32LE(rawKtrk.length, 4);
    compKtrk.copy(ktkzBuf, 8);
    fs.writeFileSync(path.join(mirrorPackDir, "tracks", `${trackId}.ktkz`), ktkzBuf);

    const numEls = 16;
    const gateHalfW = 40;
    const gateH = 10;
    const elements = [];
    for (let i = 0; i < numEls; i += 1) {
      const a0 = (i / numEls) * Math.PI * 2;
      const aMid = ((i + 0.5) / numEls) * Math.PI * 2;
      const a1 = ((i + 1) / numEls) * Math.PI * 2;
      const ptAt = (ang) => [
        Math.fround(cx + radius * Math.cos(ang)),
        Math.fround(cy + radius * Math.sin(ang)),
        gz,
        Math.fround(-Math.sin(ang)),
        Math.fround(Math.cos(ang)),
        0,
      ];
      const rx = Math.cos(a0);
      const ry = Math.sin(a0);
      const tx = -Math.sin(a0);
      const ty = Math.cos(a0);
      const gx = cx + radius * rx;
      const gy = cy + radius * ry;
      const pL0 = [Math.fround(gx - gateHalfW * rx), Math.fround(gy - gateHalfW * ry), gz - 1];
      const pR0 = [Math.fround(gx + gateHalfW * rx), Math.fround(gy + gateHalfW * ry), gz - 1];
      const pR1 = [Math.fround(gx + gateHalfW * rx), Math.fround(gy + gateHalfW * ry), gz + gateH];
      const pL1 = [Math.fround(gx - gateHalfW * rx), Math.fround(gy - gateHalfW * ry), gz + gateH];
      const segLen = (2 * Math.PI * radius) / numEls;
      elements.push({
        id: i,
        name: `seg_${i}`,
        roadIndex: 0,
        childIndex: (i + 1) % numEls,
        next: [(i + 1) % numEls],
        prev: [(i + numEls - 1) % numEls],
        finishGate: i === 0,
        length: segLen,
        path: [ptAt(a0), ptAt(aMid), ptAt(a1)],
        gate: {
          triA: [pL0, pR0, pR1],
          triB: [pL0, pR1, pL1],
          tangent: [tx, ty, 0],
        },
        runtimeElementId: i,
        runtimeElementIndex: i,
        runtimeSourceKind: "road",
      });
    }
    const graphDoc = {
      graphVersion: 8,
      graphFlags: 1,
      edgeBinding: "target-gate",
      startElementId: 0,
      finishElementId: 0,
      runtimeElementCount: numEls,
      runtimeStartElementId: 0,
      runtimeFinishElementId: 0,
      runtimeExtraElements: [],
      elements,
    };
    fs.writeFileSync(
      path.join(mirrorPackDir, "tracks", `graph_${trackId}.json`),
      JSON.stringify(graphDoc)
    );
    fs.writeFileSync(
      path.join(mirrorPackDir, "tracks.json"),
      JSON.stringify({
        default: trackId,
        mirrorX: true,
        tracks: {
          [trackId]: {
            display: "Mirror Curve Test Circuit",
            mode: "speed",
            difficulty: 2,
            ktkz: `tracks/${trackId}.ktkz`,
            meshCount: 1,
            vertexCount: 4,
            triangleCount: 2,
            collidableMeshCount: 1,
            bounds: { min: bMin, max: bMax },
            cMin: bMin,
            cMax: bMax,
            cGroundZ: gz,
            mirrorX: true,
            laps: 1,
          },
        },
      })
    );
    // Start 0.04 rad (~3.2 m) past element 0's gate so the car must drive the full 360-deg circular loop (~500 m) to cross finishGate 0!
    const aStart = 0.04;
    const natStartX = Math.fround(cx + radius * Math.cos(aStart));
    const natStartY = Math.fround(cy + radius * Math.sin(aStart));
    const natFwdX = Math.fround(-Math.sin(aStart));
    const natFwdY = Math.fround(Math.cos(aStart));
    // Native Z-up basis: right = up x forward = [-fwdY, fwdX, 0]; quat from +180 deg + aStart around Z (`forward=[0,-1,0]` at q=[1,0,0,0])
    const natHalfYaw = (Math.PI + aStart) * 0.5;
    const natQuat = [Math.fround(Math.cos(natHalfYaw)), 0, 0, Math.fround(Math.sin(natHalfYaw))];
    const mirQuat = [natQuat[0], natQuat[1], -natQuat[2], -natQuat[3]];
    fs.writeFileSync(
      path.join(mirrorPackDir, "track-start.json"),
      JSON.stringify({
        version: 1,
        tracks: {
          [trackId]: {
            status: "official",
            mirrorX: true,
            position: [Math.fround(cx - natStartX), Math.fround(natStartY - cy), 0],
            forward: [-natFwdX, natFwdY, 0],
            right: [-natFwdY, -natFwdX, 0],
            up: [0, 0, 1],
            orientation: mirQuat,
            native: {
              position: [natStartX, natStartY, gz],
              forward: [natFwdX, natFwdY, 0],
              right: [-natFwdY, natFwdX, 0],
              up: [0, 0, 1],
              orientation: natQuat,
              groundZ: gz,
            },
          },
        },
      })
    );
    fs.writeFileSync(
      path.join(mirrorPackDir, "track-properties.json"),
      JSON.stringify({
        version: 1,
        defaultLapCount: 1,
        tracks: {
          [trackId]: { lapCount: 1, lapSource: "authored", courseGates: true },
        },
      })
    );

    const nativeTrack = loadByoaTrackRuntime({
      packDir: mirrorPackDir,
      trackId,
      nativeCoordinates: true,
    });
    const mirroredTrack = loadByoaTrackRuntime({
      packDir: mirrorPackDir,
      trackId,
      nativeCoordinates: false,
    });
    assert.ok(nativeTrack && mirroredTrack);
    assert.strictEqual(nativeTrack.coordinateFrame, "native");
    assert.strictEqual(mirroredTrack.coordinateFrame, "web-mirrored");
    assert.deepStrictEqual(nativeTrack.renderTransform, {
      centerX: cx,
      centerY: cy,
      groundZ: gz,
      mirrorX: true,
    });

    // Build a minimal identity ONNX model (1x8 float32 -> 1x7 float32 logits) + closed-loop steering sampler
    // that queries `trackWorld` (`queryCourseNearest` + `queryRaysBatch`) and uses `frame.position`,
    // `frame.forward`, `frame.right`, `frame.lateralSpeed`, and `frame.steerAngleRad` to steer around the loop.
    const { buildMinimalLinearOnnx } = await import("../cli/test-cli.mjs").catch(() => ({ buildMinimalLinearOnnx: null }));
    let identityOnnxBytes;
    if (typeof buildMinimalLinearOnnx === "function") {
      identityOnnxBytes = buildMinimalLinearOnnx();
    } else {
      const ruleModelPath = path.join(RULE_BOT_DIR, "model.onnx");
      identityOnnxBytes = fs.readFileSync(ruleModelPath);
    }
    const ruleManifest = JSON.parse(
      fs.readFileSync(path.join(RULE_BOT_DIR, "manifest.json"), "utf8")
    );
    const ruleObsFloats = Math.max(7, Math.trunc((Number(ruleManifest.obsBytes) || 64) / 4));

    const makeSteeringSubmissionZip = (coordFrame, teamSlug) => {
      const samplerSrc = `
let cachedPoints = [];
export function precompute(trackWorld) {
  const sec = trackWorld && Array.isArray(trackWorld.routeSections) ? trackWorld.routeSections[0] : null;
  cachedPoints = sec && Array.isArray(sec.points) ? sec.points : [];
  return { cacheBytes: cachedPoints.length * 24 };
}
export function sample(frame, queries) {
  const obs = new Float32Array(${ruleObsFloats});
  const pos = frame.position;
  const rgt = frame.right;
  const rays = queries.queryRaysBatch([[pos[0], pos[1], pos[2] + 4]], [[0, 0, -1]], 16, 0);
  const nearest = queries.queryCourseNearest(pos);
  let bestIdx = 0;
  let bestD2 = Infinity;
  for (let i = 0; i < cachedPoints.length; i += 1) {
    const p = cachedPoints[i];
    const d2 = (p[0] - pos[0]) ** 2 + (p[1] - pos[1]) ** 2;
    if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
  }
  const target = cachedPoints.length > 2
    ? cachedPoints[(bestIdx + 3) % (cachedPoints.length - 1)]
    : nearest.point;
  const dx = target[0] - pos[0];
  const dy = target[1] - pos[1];
  const dist = Math.hypot(dx, dy) || 1;
  const rawLat = ((dx / dist) * rgt[0] + (dy / dist) * rgt[1]) - 0.008 * (frame.lateralSpeed || 0) + 0.02 * (frame.steerAngleRad || 0);
  const steerSignal = ${JSON.stringify(coordFrame)} === "web-mirrored" ? -rawLat : rawLat;
  const grounded = rays && rays[0] && rays[0].hit ? 1.0 : -1.0;
  obs[0] = grounded > 0 ? 1.0 : -1.0; // UP throttle (requires valid ground raycast in active coordinate frame!)
  obs[1] = -1.0;                      // DOWN
  obs[2] = steerSignal > 0.025 ? 1.0 : -1.0;  // LEFT
  obs[3] = steerSignal < -0.025 ? 1.0 : -1.0; // RIGHT
  obs[4] = -1.0;                      // SHIFT
  obs[5] = frame.miniBoostReady || (frame.nitroSlots > 0 && !frame.boostActive) ? 1.0 : -1.0; // CTRL
  obs[6] = -1.0;                      // EXCEED_X
  return obs;
}
`;
      const manifest = {
        ...ruleManifest,
        team: teamSlug,
        kartId: "demo_kart",
        stepDtMs: 16,
        coordinateFrame: coordFrame,
      };
      return Buffer.from(
        zipSync({
          "manifest.json": new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
          [ruleManifest.sampler.path]: new TextEncoder().encode(samplerSrc),
          [ruleManifest.model.path]: new Uint8Array(identityOnnxBytes),
        })
      );
    };

    const webMirroredZip = makeSteeringSubmissionZip("web-mirrored", "roller-mirrored");
    const nativeZip = makeSteeringSubmissionZip("native", "apenix-native");

    // Verify `readSubmissionManifestHints` preserves explicit `coordinateFrame: "web-mirrored"`
    const mirroredHints = readSubmissionManifestHints(webMirroredZip);
    assert.strictEqual(mirroredHints.coordinateFrame, "web-mirrored");

    // Verify `serializeTrackForWorkerThread` + V8 structured clone + `rehydrateTrackFromWorkerThread`
    // preserve non-enumerable `startPose.groundSnapCoursePlane === true` and `railBlobBytes.railGraph`
    const v8Mod = await import("node:v8");
    const clonedByoaTrack = rehydrateTrackFromWorkerThread(
      v8Mod.default.deserialize(v8Mod.default.serialize(serializeTrackForWorkerThread(mirroredTrack)))
    );
    assert.strictEqual(
      clonedByoaTrack.startPose.groundSnapCoursePlane,
      mirroredTrack.startPose.groundSnapCoursePlane,
      "worker_threads track clone must preserve startPose.groundSnapCoursePlane"
    );
    if (mirroredTrack.startPose.groundSnapCoursePlane === true) {
      assert.strictEqual(
        Object.getOwnPropertyDescriptor(clonedByoaTrack.startPose, "groundSnapCoursePlane").enumerable,
        false
      );
    }
    assert.deepStrictEqual(
      clonedByoaTrack.railBlobBytes && clonedByoaTrack.railBlobBytes.railGraph,
      mirroredTrack.railBlobBytes && mirroredTrack.railBlobBytes.railGraph,
      "worker_threads track clone must preserve non-enumerable railBlobBytes.railGraph"
    );
    if (clonedByoaTrack.railBlobBytes && clonedByoaTrack.railBlobBytes.railGraph !== undefined) {
      assert.strictEqual(
        Object.getOwnPropertyDescriptor(clonedByoaTrack.railBlobBytes, "railGraph").enumerable,
        false
      );
    }

    // 25A. Strict 0-Deviation Single-Car Parity:
    //      `runTimeTrialEvent` (`nativeCoordinates: false`) vs `runBattleMatch` (`native` track + `coordinateFrame: "web-mirrored"`)
    const ttMirrored = await runTimeTrialEvent({
      runId: "tt_web_mirrored_0diff",
      boardKey: "single_tt",
      tracks: [mirroredTrack],
      racer: {
        racerId: "roller-mirrored",
        teamId: "roller-mirrored",
        kartId: "demo_kart",
        decisionStepDtMs: 16,
        botSpec: { kind: "submission-zip", zipBytes: webMirroredZip },
      },
      maxSteps: 4000,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      exportKsv: false,
      exportKsvx: false,
    });
    assert.strictEqual(ttMirrored.schedule.passed, true, "web-mirrored model must finish mirrored TT track");
    const ttFinishMs = ttMirrored.egress.standings[0].finishTimeMs;
    assert.ok(Number.isInteger(ttFinishMs) && ttFinishMs > 2000);

    // Run standalone `runBattleMatch` on `mirroredTrack` to capture exact per-step TT decisionMasks
    const ttDirectMatch = await runBattleMatch({
      runId: "tt_direct_web_mirrored_0diff",
      boardKey: "single_tt",
      track: mirroredTrack,
      racers: [
        {
          racerId: "roller-mirrored",
          teamId: "roller-mirrored",
          slotIndex: 0,
          kartId: "demo_kart",
          decisionStepDtMs: 16,
          coordinateFrame: "web-mirrored",
          botSpec: { kind: "submission-zip", zipBytes: webMirroredZip },
        },
      ],
      maxSteps: 4000,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      exportKsv: false,
      exportKsvx: false,
      includeTraceDiagnostics: true,
    });
    const ttDiag = ttDirectMatch.diagnostics.sandboxes[0];
    assert.strictEqual(ttDirectMatch.egress.standings[0].finishTimeMs, ttFinishMs);
    assert.ok(
      ttDiag.decisionMasks.some((m) => (m & (1 << 3)) !== 0),
      "web-mirrored bot must actively emit RIGHT steering masks along the clockwise mirrored loop"
    );

    // Now run `runBattleMatch` on the NATIVE physics track with `coordinateFrame: "web-mirrored"`
    const battleMirroredOnNative = await runBattleMatch({
      runId: "battle_web_mirrored_on_native_0diff",
      boardKey: "battle_single",
      track: nativeTrack,
      mirroredTrack,
      racers: [
        {
          racerId: "roller-mirrored",
          teamId: "roller-mirrored",
          slotIndex: 0,
          kartId: "demo_kart",
          decisionStepDtMs: 16,
          coordinateFrame: "web-mirrored",
          botSpec: { kind: "submission-zip", zipBytes: webMirroredZip },
        },
      ],
      maxSteps: 4000,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      exportKsv: false,
      exportKsvx: false,
      includeTraceDiagnostics: true,
    });
    const battleDiag = battleMirroredOnNative.diagnostics.sandboxes[0];
    assert.strictEqual(battleDiag.finished, true, "web-mirrored model on native battle track must finish");
    assert.strictEqual(
      battleMirroredOnNative.egress.standings[0].finishTimeMs,
      ttFinishMs,
      `0-deviation parity required: TT finishTimeMs (${ttFinishMs}) !== Battle finishTimeMs (${battleMirroredOnNative.egress.standings[0].finishTimeMs})`
    );
    assert.deepStrictEqual(
      battleDiag.modelDecisionMasks,
      ttDiag.decisionMasks,
      "0-deviation parity required: web-mirrored model emitted decision masks must match TT frame-for-frame"
    );
    assert.deepStrictEqual(
      battleDiag.decisionMasks,
      ttDiag.decisionMasks,
      "Driver-seat LEFT/RIGHT mask bits are invariant across mirrored TT and native battle ((-1)*(-1)=+1)"
    );

    // 25B. Mixed `native` + `web-mirrored` 2-Car Head-to-Head Battle on Native Physics World
    //      (also exercising lazy `nativeTrack.getMirroredStaticGeometry()` when `mirroredTrack` is omitted!)
    const mixedBattle = await runBattleMatch({
      runId: "battle_mixed_native_vs_web_mirrored",
      boardKey: "battle_single",
      track: nativeTrack,
      racers: [
        {
          racerId: "apenix-native",
          teamId: "apenix-native",
          slotIndex: 0,
          kartId: "demo_kart",
          decisionStepDtMs: 16,
          coordinateFrame: "native",
          botSpec: { kind: "submission-zip", zipBytes: nativeZip },
        },
        {
          racerId: "roller-mirrored",
          teamId: "roller-mirrored",
          slotIndex: 1,
          kartId: "demo_kart",
          decisionStepDtMs: 16,
          coordinateFrame: "web-mirrored",
          botSpec: { kind: "submission-zip", zipBytes: webMirroredZip },
        },
      ],
      maxSteps: 4000,
      stepTimeoutMs: CI_STEP_TIMEOUT_MS,
      firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
      exportKsv: true,
      exportKsvx: true,
    });
    assert.strictEqual(mixedBattle.egress.standings.length, 2);
    for (const row of mixedBattle.egress.standings) {
      assert.strictEqual(
        row.dnf,
        false,
        `Both native & web-mirrored cars must finish head-to-head battle (${row.teamId} DNF)`
      );
      assert.ok(Number.isInteger(row.finishTimeMs) && row.finishTimeMs > 2000);
    }
    assert.strictEqual(mixedBattle.egress.ksvxDoc.coordinateFrame, "native");
    assert.strictEqual(mixedBattle.egress.ksvxDoc.cars.length, 2);
    assert.ok(mixedBattle.egress.ksvxDoc.cars.every((c) => c.finished === true && c.finishMs > 2000));

    // 25C. Verify opponent & dynamicWorld boundary transforms (AABB X-swap + triangle `(v0, v2, v1)` winding flip)
    const tf = nativeTrack.renderTransform;
    const mappedFrame = mapNativePublicFrameToWebMirrored(
      {
        position: [336, 456, 32],
        orientation: [0.70710678, 0, 0, 0.70710678],
        velocity: [10, 20, 1],
        angularVelocity: [0.1, 0.2, 0.5],
        forward: [-1, 0, 0],
        right: [0, -1, 0],
        up: [0, 0, 1],
        lateralSpeed: 3.5,
        steerAngleRad: -0.22,
      },
      tf
    );
    assert.deepStrictEqual(mappedFrame.position, [-80, 0, 0]);
    assert.deepStrictEqual(mappedFrame.velocity, [-10, 20, 1]);
    assert.deepStrictEqual(mappedFrame.forward, [1, 0, 0]);
    assert.deepStrictEqual(mappedFrame.right, [0, 1, 0]);
    assert.strictEqual(mappedFrame.lateralSpeed, -3.5);
    assert.strictEqual(mappedFrame.steerAngleRad, 0.22);
    const mappedOpp = mapNativeOpponentsToWebMirrored(
      [{ slotIndex: 1, position: [260, 466, 32], orientation: [1, 0, 0, 0], velocity: [4, -2, 0] }],
      tf
    );
    assert.deepStrictEqual(mappedOpp[0].position, [-4, 10, 0]);
    assert.deepStrictEqual(mappedOpp[0].velocity, [-4, -2, 0]);
    const mappedDyn = mapNativeDynamicWorldToWebMirrored(
      {
        timeMs: 128,
        opponents: [],
        dynamicObstacles: {
          count: 1,
          items: [{ id: 0, min: [250, 450, 32], max: [270, 460, 36], center: [260, 455, 34], velocity: [5, -1, 0], triCount: 1 }],
          hasTriangles: true,
          triangles: new Float32Array([250, 450, 32, 270, 450, 32, 270, 460, 32]),
          velocities: new Float32Array([5, -1, 0]),
          obstacleIds: new Uint16Array([0]),
        },
        movableSurfaces: null,
        eventZones: null,
      },
      tf,
      mappedOpp
    );
    assert.deepStrictEqual(mappedDyn.dynamicObstacles.items[0].min, [-14, -6, 0]);
    assert.deepStrictEqual(mappedDyn.dynamicObstacles.items[0].max, [6, 4, 4]);
    assert.deepStrictEqual(Array.from(mappedDyn.dynamicObstacles.velocities), [-5, -1, 0]);
    // Winding flipped `(v0, v2, v1)`: v0=[6,-6,0], v2=[-14,4,0], v1=[-14,-6,0]
    assert.deepStrictEqual(Array.from(mappedDyn.dynamicObstacles.triangles), [6, -6, 0, -14, 4, 0, -14, -6, 0]);
  } finally {
    fs.rmSync(mirrorPackDir, { recursive: true, force: true });
  }
  console.log(
    "  [25/25] PASS 8-car Battle web-mirrored sandbox boundary adapter (strict 0-frame/0-ms parity vs mirrored TT + mixed native/web-mirrored 2-car finish)"
  );

  // =========================================================================
  // 26. Anti-False-Kill Double Insurance + Worker-Thread Multi-Track Isolation
  //     + Per-Track Telemetry & Judge Anomaly Detection / Alerting
  // =========================================================================
  {
    const baseFrame = {
      timeMs: 16,
      position: [0, 0, 0],
      orientation: [1, 0, 0, 0],
      velocity: [0, 10, 0],
      angularVelocity: [0, 0, 0],
      forward: [0, 1, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
      speedKmh: 36,
      lateralSpeed: 0,
      steerAngleRad: 0,
      grounded: true,
      drifting: false,
      boostActive: false,
      miniBoostReady: false,
      exceedActive: false,
      lap: 0,
      lapProgress: 0.05,
      finished: false,
    };

    // 26A-1. Fast worker (< 5 ms) MUST survive a 125 ms synchronous host event-loop stall (0 false STEP_TIMEOUT!)
    const fastSbx = await createCarSandbox({
      carId: "anti_false_kill_fast",
      slotIndex: 0,
      botSpec: { kind: "builtin", policy: "straight" },
      stepTimeoutMs: 45,
      firstStepTimeoutMs: 200,
    });
    try {
      const m0 = await fastSbx.step(baseFrame);
      assert.strictEqual(m0.mask, 1);

      const pendingFast = fastSbx.step({ ...baseFrame, timeMs: 32 });
      // Block parent Node.js event loop synchronously for 125 ms (> 2.7x the 45 ms stepTimeoutMs!)
      const stallStart = Date.now();
      while (Date.now() - stallStart < 125) {
        // Intentional synchronous main-thread stall simulating WASM BVH init / .ksvx export
      }
      const m1 = await pendingFast;
      assert.strictEqual(m1.mask, 1, "Fast worker must not be false-killed by a 125 ms host event-loop stall");
      assert.strictEqual(fastSbx.violation, null);
      assert.ok(
        fastSbx.stats.workerMaxStepMs < 45,
        `Expected tamper-proof workerMaxStepMs < 45 ms, got ${fastSbx.stats.workerMaxStepMs}`
      );
    } finally {
      await fastSbx.close();
    }

    // 26A-2. Genuinely slow worker (> 45 ms deterministic busy-loop) MUST STILL be killed with STEP_TIMEOUT
    //        even when the host event loop ALSO stalls for 85 ms!
    const ruleManifest = JSON.parse(fs.readFileSync(path.join(RULE_BOT_DIR, "manifest.json"), "utf8"));
    const identityOnnxBytes = fs.readFileSync(path.join(RULE_BOT_DIR, ruleManifest.model.path));
    const slowSamplerSrc = `
      let calls = 0;
      export function sample(frameState) {
        calls += 1;
        const obs = new Float32Array(16);
        obs[0] = 1.0;
        if (calls >= 2) {
          let acc = 0;
          for (let i = 0; i < 250000000; i += 1) {
            acc = (acc + (i & 3)) | 0;
          }
          obs[15] = acc === -999999999 ? 1.0 : 0.0;
        }
        return obs;
      }
    `;
    const slowZipBytes = Buffer.from(
      zipSync({
        "manifest.json": new TextEncoder().encode(
          JSON.stringify({ ...ruleManifest, name: "slow-worker-test", team: "slow-worker-test" })
        ),
        [ruleManifest.sampler.path]: new TextEncoder().encode(slowSamplerSrc),
        [ruleManifest.model.path]: new Uint8Array(identityOnnxBytes),
      })
    );
    const slowSbx = await createCarSandbox({
      carId: "anti_false_kill_genuine_slow",
      slotIndex: 0,
      botSpec: { kind: "submission-zip", zipBytes: slowZipBytes },
      stepTimeoutMs: 45,
      firstStepTimeoutMs: 300,
    });
    try {
      await slowSbx.step(baseFrame);
      const pendingSlow = slowSbx.step({ ...baseFrame, timeMs: 32 });
      const hostStall2 = Date.now();
      while (Date.now() - hostStall2 < 85) {
        // Host also stalls 85 ms, so hostOverrunMs >= 40 ms triggers Guard 2 cross-check
      }
      await assert.rejects(
        () => pendingSlow,
        (err) => err && err.code === "STEP_TIMEOUT",
        "Genuinely slow worker (> 45 ms) must still be killed with STEP_TIMEOUT during host stall"
      );
      assert.strictEqual(slowSbx.violation.code, "STEP_TIMEOUT");
      assert.strictEqual(slowSbx.violation.details.stepIndex, 1);
      assert.strictEqual(slowSbx.violation.details.timeoutMs, 45);
      assert.ok(slowSbx.violation.details.hostElapsedMs >= 45);
    } finally {
      await slowSbx.close();
    }

    // 26B. Dedicated `node:worker_threads` Multi-Track Isolation (`concurrency: 4` vs `concurrency: 1`)
    //      with `.ksv` + `.ksvx` export enabled across staggered track lengths
    const multiTracks = [160, 210, 260, 310, 360, 420].map((targetMeters, idx) =>
      buildSyntheticArenaTrack({
        trackId: `iso_track_R0${idx + 1}`,
        targetMeters,
      })
    );
    const racerSpec = {
      racerId: "iso-rule-bot",
      teamId: "iso-rule-bot",
      kartId: "demo_kart",
      decisionStepDtMs: 16,
      botSpec: { kind: "submission-dir", dirPath: RULE_BOT_DIR },
    };
    const [ttSeq, ttPar] = await Promise.all([
      runTimeTrialEvent({
        runId: "tt_worker_iso_seq",
        boardKey: "popular_tt",
        tracks: multiTracks,
        racer: racerSpec,
        concurrency: 1,
        maxSteps: 2000,
        stepTimeoutMs: CI_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
        exportKsv: true,
        exportKsvx: true,
      }),
      runTimeTrialEvent({
        runId: "tt_worker_iso_par4",
        boardKey: "popular_tt",
        tracks: multiTracks,
        racer: racerSpec,
        concurrency: 4,
        maxSteps: 2000,
        stepTimeoutMs: CI_STEP_TIMEOUT_MS,
        firstStepTimeoutMs: CI_FIRST_STEP_TIMEOUT_MS,
        exportKsv: true,
        exportKsvx: true,
      }),
    ]);
    assert.strictEqual(ttPar.schedule.passed, true, "concurrency=4 worker-thread TT must pass all 6 tracks");
    assert.strictEqual(ttPar.schedule.totalTimeMs, ttSeq.schedule.totalTimeMs, "concurrency=4 totalTimeMs must match concurrency=1 identically");
    assert.deepStrictEqual(ttPar.egress.finishTimesMs, ttSeq.egress.finishTimesMs, "per-track finishTimesMs must be 0-ms identical");
    assert.strictEqual(ttPar.trackReplays.length, 6);
    for (const tr of ttPar.schedule.trackResults) {
      const tel = tr.rawResult && tr.rawResult.telemetry;
      assert.ok(tel && tel.stepsCompleted > 10, `track ${tr.trackId} must expose telemetry.stepsCompleted`);
      assert.ok(Number.isFinite(tel.p99StepMs) && tel.p99StepMs >= 0);
      assert.ok(Number.isFinite(tel.workerP99StepMs) && tel.workerP99StepMs >= 0);
      assert.ok(Number.isFinite(tel.workerMaxStepMs) && tel.workerMaxStepMs >= tel.workerP99StepMs);
    }

    // 26C. Judge Anomaly Detector & Ops Alert Delivery
    const contentionAnom = detectJudgeEvaluationAnomaly(
      { submissionId: "sub_20261227_a1c5242312070c99", board: "popular_tt", team: "Rollerlau" },
      {
        passed: false,
        failureCode: "STEP_TIMEOUT",
        failureReason: "Did not finish on china_R11: STEP_TIMEOUT",
        metrics: { samplerP99Ms: 0.167, e2eP99Ms: 0.218 },
        trackResults: [
          { trackId: "castle_R01", finished: true, finishTimeMs: 132896, attempts: 2 },
          {
            trackId: "china_R11",
            finished: false,
            finishTimeMs: null,
            attempts: 2,
            reason: "STEP_TIMEOUT",
            telemetry: {
              stepsCompleted: 2943,
              workerP99StepMs: 0.42,
              workerMaxStepMs: 0.89,
              timeoutStepIndex: 2943,
              timeoutLimitMs: 60,
              timeoutHostElapsedMs: 134.2,
              timeoutHostOverrunMs: 74.2,
            },
          },
        ],
      }
    );
    assert.ok(contentionAnom);
    assert.strictEqual(contentionAnom.anomalous, true);
    assert.strictEqual(contentionAnom.severity, "critical");
    assert.strictEqual(contentionAnom.code, "SUSPECTED_HOST_CONTENTION_TIMEOUT");

    const infraAnom = detectJudgeEvaluationAnomaly(
      { submissionId: "sub_20261227_infra0001", board: "single_tt", team: "Alpha" },
      {
        passed: false,
        failureCode: "CONTAINER_EVAL_FAILED",
        failureReason: "Isolated judge container failed or timed out during evaluation",
        trackResults: [],
      }
    );
    assert.strictEqual(infraAnom.severity, "critical");
    assert.strictEqual(infraAnom.code, "HARD_JUDGE_INFRA_FAILURE");

    const decodeAnom = detectJudgeEvaluationAnomaly(
      { submissionId: "sub_20261227_decode0001", board: "popular_tt", team: "Rollerlau" },
      {
        passed: false,
        failureCode: "decode",
        failureReason: "Did not finish on fengshen_R01: decode",
        trackResults: [{ trackId: "fengshen_R01", finished: false, attempts: 1, reason: "decode" }],
      }
    );
    assert.strictEqual(decodeAnom.severity, "critical");
    assert.strictEqual(decodeAnom.code, "HARD_JUDGE_INFRA_FAILURE");

    // Deterministic post-preflight infinite loop (`hostOverrunMs = 0.5 ms`, `attempts = 2`, all failed)
    // raises a `warning` for ops visibility without letting a hostile entrant force CI exitCode=2
    const postPreflightHangWarn = detectJudgeEvaluationAnomaly(
      { submissionId: "sub_20261227_hang0001", board: "single_tt", team: "RogueBot" },
      {
        passed: false,
        failureCode: "STEP_TIMEOUT",
        failureReason: "Did not finish on village_R01: STEP_TIMEOUT",
        metrics: { e2eP99Ms: 0.19 },
        trackResults: [
          {
            trackId: "village_R01",
            finished: false,
            attempts: 2,
            reason: "STEP_TIMEOUT",
            telemetry: {
              stepsCompleted: 312,
              workerMaxStepMs: 0.35,
              timeoutStepIndex: 313,
              timeoutHostOverrunMs: 0.5,
            },
          },
        ],
      }
    );
    assert.strictEqual(postPreflightHangWarn.anomalous, false);
    assert.strictEqual(postPreflightHangWarn.severity, "warning");
    assert.strictEqual(postPreflightHangWarn.code, "FAST_PREFLIGHT_RUNTIME_STEP_TIMEOUT");

    // Normal entrant DNF and genuinely slow entrant (`workerMaxStepMs: 78.4`, `timeoutHostOverrunMs: 0.4`) produce null
    assert.strictEqual(
      detectJudgeEvaluationAnomaly(
        { submissionId: "sub_20261227_dnf0001", board: "single_tt", team: "NormalDnf" },
        { passed: false, failureCode: "DNF", trackResults: [{ trackId: "village_R01", finished: false, reason: "DNF" }] }
      ),
      null
    );
    assert.strictEqual(
      detectJudgeEvaluationAnomaly(
        { submissionId: "sub_20261227_slow0001", board: "single_tt", team: "SlowModel" },
        {
          passed: false,
          failureCode: "STEP_TIMEOUT",
          metrics: { e2eP99Ms: 0.4 },
          trackResults: [
            {
              trackId: "village_R01",
              finished: false,
              attempts: 2,
              reason: "STEP_TIMEOUT",
              telemetry: { workerMaxStepMs: 78.4, timeoutWorkerMs: 78.4, timeoutHostOverrunMs: 0.4 },
            },
          ],
        }
      ),
      null
    );

    let deliveredBody = null;
    const alertRes = await emitJudgeAnomalyAlert(contentionAnom, {
      alertWebhookUrl: "http://127.0.0.1:8787/send/mock-secret",
      fetchImpl: async (_url, init) => {
        deliveredBody = JSON.parse(init.body);
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    assert.strictEqual(alertRes.logged, true);
    assert.strictEqual(alertRes.webhookSent, true);
    assert.ok(deliveredBody && deliveredBody.text.includes("[ReKart Judge][CRITICAL]"));
    assert.ok(deliveredBody.text.includes("sub_20261227_a1c5242312070c99"));

    // Portal track missing `warp-config.json` (e.g. `abyss_R01`) MUST fail closed as
    // `TRACK_WIRING_INVALID` (`HARD_JUDGE_INFRA_FAILURE`), NEVER silently degrading to
    // 3s deferred portal lock and blaming the entrant with a false `DNF`!
    const tmpWarpPack = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-judge-warp-gate-"));
    try {
      const ktrkConv = await import("../byoa/convert-unpacked.mjs");
      const built = ktrkConv.buildKtrkBinary([
        {
          name: "road_0",
          texture: "asphalt",
          flags: 1,
          vertCount: 3,
          verts: new Float32Array([0, 0, 0, 0, 0, 20, 0, 0, 1, 0, 0, 20, 0, 0, 1]),
          indices: [0, 1, 2],
        },
      ]);
      fs.mkdirSync(path.join(tmpWarpPack, "tracks"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpWarpPack, "tracks", "abyss_R01.ktkz"),
        ktrkConv.wrapKtkz(built.rawKtrk)
      );
      fs.writeFileSync(
        path.join(tmpWarpPack, "tracks", "graph_abyss_R01.json"),
        JSON.stringify({
          graphVersion: 2,
          startElementId: 0,
          elements: [
            {
              id: 0,
              name: "warpnext",
              next: [1],
              path: [
                [0, 0, 0.25, 0, 1, 0, 0, 0, 1],
                [0, 5, 0.25, 0, 1, 0, 0, 0, 1],
              ],
            },
            {
              id: 1,
              name: "road",
              next: [0],
              path: [
                [0, 50, 0.25, 0, 1, 0, 0, 0, 1],
                [0, 60, 0.25, 0, 1, 0, 0, 0, 1],
              ],
            },
          ],
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpWarpPack, "tracks.json"),
        JSON.stringify({
          default: "abyss_R01",
          mirrorX: false,
          tracks: {
            abyss_R01: {
              mode: "speed",
              ktkz: "tracks/abyss_R01.ktkz",
              meshCount: 1,
              vertexCount: 3,
              triangleCount: 1,
              collidableMeshCount: 1,
              bounds: built.stats.bounds,
              cMin: [0, 0, 0],
              cMax: [20, 20, 0],
              cGroundZ: 0,
              mirrorX: false,
              legacyCourse: false,
            },
          },
        }),
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpWarpPack, "track-start.json"),
        JSON.stringify({
          version: 1,
          tracks: {
            abyss_R01: {
              status: "official",
              mirrorX: false,
              position: [0, 0, 0.25],
              orientation: [1, 0, 0, 0],
              right: [1, 0, 0],
              up: [0, 0, 1],
              forward: [0, 1, 0],
              native: {
                position: [0, 0, 0.25],
                orientation: [1, 0, 0, 0],
                right: [1, 0, 0],
                up: [0, 0, 1],
                forward: [0, 1, 0],
              },
            },
          },
        }),
        "utf8"
      );

      assert.throws(
        () =>
          loadTracksForBoard({
            board: "single_tt",
            trackId: "abyss_R01",
            packDir: tmpWarpPack,
            allowSynthetic: false,
          }),
        (err) => err && err.code === "TRACK_WIRING_INVALID" && /WARPNEXT_MISSING_WARP_CONFIG/.test(err.message)
      );

      const wiringAnom = detectJudgeEvaluationAnomaly(
        { submissionId: "sub_20270101_3a7dd4535a63f7f0", board: "single_tt", team: "TasTeam" },
        {
          passed: false,
          failureCode: "TRACK_WIRING_INVALID",
          failureReason: "Judge track wiring invalid for abyss_R01: [WARPNEXT_MISSING_WARP_CONFIG]",
          trackResults: [],
        }
      );
      assert.ok(wiringAnom && wiringAnom.anomalous === true);
      assert.strictEqual(wiringAnom.severity, "critical");
      assert.strictEqual(wiringAnom.code, "HARD_JUDGE_INFRA_FAILURE");

      // Once `warp-config.json` is supplied, `loadTracksForBoard` succeeds cleanly
      fs.writeFileSync(
        path.join(tmpWarpPack, "warp-config.json"),
        JSON.stringify({
          version: 2,
          tracks: {
            abyss_R01: {
              inType: "fairy",
              outType: "fairy",
              outTime: 0,
              outFovAdjust: false,
              outFovBase: 1000,
            },
          },
        }),
        "utf8"
      );
      const loadedAbyss = loadTracksForBoard({
        board: "single_tt",
        trackId: "abyss_R01",
        packDir: tmpWarpPack,
        allowSynthetic: false,
      });
      assert.strictEqual(loadedAbyss.length, 1);
      assert.strictEqual(loadedAbyss[0].warpConfig.inType, "fairy");
    } finally {
      fs.rmSync(tmpWarpPack, { recursive: true, force: true });
    }
  }
  console.log(
    "  [26/26] PASS Anti-false-kill double insurance (125ms host stall recovery + genuine slow SIGKILL), worker_threads concurrency=4 0-diff isolation & Judge Anomaly alerting"
  );

  // ── 27. Lossless .ksvx quaternion export (zero 6dp truncation) & TAS slope pre-GO settle T* auto-probing ──
  {
    const { validateTasReplayBytes } = await import("../cli/submission-spec.mjs");
    const { encodeKsvxBinary } = await import("../../WebClient/public/play/ksvx-bin.js");
    const { buildTrackSidecar } = await import("../../WebClient/public/engine/rekart-phys-track.js");
    const zlibMod = await import("node:zlib");

    // Build a synthetic sloped BYOA track (`fromByoaPack: true`, `groundSnapCoursePlane: true`)
    const minX = 0, maxX = 200, minY = 0, maxY = 400;
    const zAt = (x, y) => (y - 200) * 0.12 + (x - 100) * 0.04;
    const verts = [
      [minX, minY, zAt(minX, minY), 0, 0],
      [maxX, minY, zAt(maxX, minY), 0, 0],
      [maxX, maxY, zAt(maxX, maxY), 0, 0],
      [minX, maxY, zAt(minX, maxY), 0, 0],
    ];
    const zs = verts.map((v) => v[2]);
    const bMin = [minX, minY, Math.min(...zs) - 2];
    const bMax = [maxX, maxY, Math.max(...zs) + 10];
    const indices = [0, 1, 2, 0, 2, 3];
    const raw = Buffer.alloc(44 + 204 + verts.length * 20 + indices.length * 4);
    raw.write("KTRK", 0, "ascii");
    raw.writeUInt32LE(2, 4);
    raw.writeUInt32LE(1, 8);
    raw.writeUInt32LE(4, 12);
    raw.writeUInt32LE(2, 16);
    for (let a = 0; a < 3; a += 1) {
      raw.writeFloatLE(bMin[a], 20 + a * 4);
      raw.writeFloatLE(bMax[a], 32 + a * 4);
    }
    let off = 44;
    raw.write("SLOPE_TAS_0", off, 48, "ascii");
    raw.write("slope_tas", off + 96, 96, "ascii");
    raw.writeUInt32LE(1, off + 192);
    raw.writeUInt32LE(4, off + 196);
    raw.writeUInt32LE(6, off + 200);
    off += 204;
    for (const v of verts) {
      for (let c = 0; c < 5; c += 1) {
        raw.writeFloatLE(v[c], off);
        off += 4;
      }
    }
    for (const idx of indices) {
      raw.writeUInt32LE(idx, off);
      off += 4;
    }
    const deflated = zlibMod.default.deflateRawSync(raw);
    const ktkzBuf = Buffer.alloc(8 + deflated.length);
    ktkzBuf.write("KTKZ", 0, "ascii");
    ktkzBuf.writeUInt32LE(raw.length, 4);
    deflated.copy(ktkzBuf, 8);

    const baseSyn = buildSyntheticArenaTrack({ trackId: "slope_tas", laps: 1 });
    const entry = {
      id: "slope_tas",
      ktkz: "tracks/slope_tas.ktkz",
      textures: null,
      archive: null,
      meshCount: 1,
      vertexCount: 4,
      triangleCount: 2,
      collidableMeshCount: 1,
      bounds: { min: bMin, max: bMax },
      cMin: [minX, minY, 0],
      cMax: [maxX, maxY, bMax[2]],
      cGroundZ: 0,
      mirrorX: true,
    };
    const sidecarBytes = buildTrackSidecar({
      trackId: entry.id,
      entry,
      properties: null,
      meshProperties: [],
      railBlob: null,
      playable: true,
      isDefault: true,
    }).bytes;
    const slopedPose = {
      ...baseSyn.startPose,
      position: [0, 120, zAt(100, 320) + 1.2],
    };
    Object.defineProperty(slopedPose, "groundSnapCoursePlane", {
      value: true,
      enumerable: false,
      configurable: true,
    });
    const slopedByoaTrack = {
      ...baseSyn,
      id: "slope_tas",
      trackId: "slope_tas",
      fromByoaPack: true,
      ktkzBytes: new Uint8Array(ktkzBuf),
      sidecarBytes,
      transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: true },
      startPose: slopedPose,
    };

    const timeline60 = {
      stepDtMs: 16,
      steps: Array.from({ length: 60 }, () => ({ dtMs: 16, mask7Bit: 1 })),
    };

    for (const [targetSettleMs, expectedTier] of [
      [3000, "tier0-exact"],
      [7000, "tier1-exact"],
      [5432, "tier2-exact"],
    ]) {
      const generated = await runTasReplayTrack({
        runId: `tas_settle_${targetSettleMs}`,
        track: slopedByoaTrack,
        racer: { racerId: "replica-tas", teamId: "replica-tas", kartId: "demo_kart" },
        timeline: timeline60,
        preGoSettleMs: targetSettleMs,
        exportKsvx: true,
      });
      assert.strictEqual(generated.resolvedPreGoSettleMs, targetSettleMs);
      assert.ok(generated.ksvxDoc, "runTasReplayTrack with exportKsvx:true must emit ksvxDoc");

      // Verify lossless IEEE-754 quaternion export (NOT truncated to 6 decimal places!)
      const exportedQuat = generated.ksvxDoc.cars[0].frames[0].slice(4, 8);
      const hasFullPrecision = exportedQuat.some((q) => Math.abs(q - Number(q.toFixed(6))) > 1e-12);
      assert.strictEqual(
        hasFullPrecision,
        true,
        `Judge .ksvx export must preserve full IEEE-754 quaternion precision (got ${JSON.stringify(exportedQuat)})`
      );

      // Round-trip through binary KXB1 -> validateTasReplayBytes -> runTasReplayTrack with auto T* probe!
      const kxb1Bytes = encodeKsvxBinary(generated.ksvxDoc);
      const validated = validateTasReplayBytes(kxb1Bytes, `slope_${targetSettleMs}.ksvx`);
      assert.strictEqual(validated.ok, true, `validateTasReplayBytes failed: ${validated.errors.join("; ")}`);
      assert.deepStrictEqual(validated.refGoQuatWxyz, exportedQuat);
      assert.strictEqual(validated.refGoQuatMirrored, true);

      const replayed = await runTasReplayTrack({
        runId: `tas_replayed_${targetSettleMs}`,
        track: slopedByoaTrack,
        racer: { racerId: "replica-tas", teamId: "replica-tas", kartId: "demo_kart" },
        timeline: validated.timeline,
        exportKsvx: true,
      });
      assert.strictEqual(replayed.resolvedPreGoSettleMs, targetSettleMs);
      assert.strictEqual(replayed.settleProbeTier, expectedTier);
      assert.deepStrictEqual(
        replayed.ksvxDoc.cars[0].frames,
        generated.ksvxDoc.cars[0].frames,
        `0-ULP frame-by-frame trajectory parity required for auto-probed T*=${targetSettleMs}ms`
      );
    }
  }
  console.log(
    "  [27/28] PASS Lossless IEEE-754 .ksvx quaternion export (0-ULP KXB1 round-trip) & TAS slope pre-GO T* auto-probing (3000/7000/5432ms)"
  );

  // -------------------------------------------------------------------------
  // [28/28] Judge TAS public .ksvx preserves ksvx/v1.1 non-trivial `frameEvents`
  //         (intra-step pulses, L+R steer overlap, coast key-release, & anti-exfil)
  // -------------------------------------------------------------------------
  {
    const { validateTasReplayBytes } = await import("../cli/submission-spec.mjs");
    const { rolloutEngineFromKsvx } = await import("../verify-physics/compare-ksvx.mjs");
    const tasFinishTrack = buildSyntheticArenaTrack({
      trackId: "verify_tas_frame_events_lab",
      minX: 0,
      maxX: 1200,
      minY: 0,
      maxY: 1200,
      targetDistanceMeters: 80,
    });

    // Build a 240-step (3.84s @ 16ms) TAS timeline that crosses the 160m finish line
    // (triggering post-finish coast frames while keys are still held!) AND embeds:
    //   - overlapping LEFT + RIGHT hold where latest key-down determines steer (+1 vs -1)
    //   - intra-frame UP release+press pulse ([2:false, 2:true]) with unchanged end-of-frame mask
    //   - intra-frame SHIFT+LEFT drift tap & CTRL tap
    const nonTrivialSteps = [];
    let heldMask = 0;
    const setBit = (bit, on) => {
      if (on) heldMask |= bit;
      else heldMask &= ~bit;
    };
    for (let i = 0; i < 240; i += 1) {
      const actionEvents = [];
      if (i === 0) {
        actionEvents.push({ action: 2, down: true }); // UP down
        setBit(1, true);
      } else if (i === 20) {
        // Press RIGHT then LEFT in the same frame -> both held (mask has 4|8=12), LEFT wins!
        // Stripping frameEvents loses key-down order on overlapping L+R hold and diverges >50m.
        actionEvents.push({ action: 1, down: true }, { action: 0, down: true });
        setBit(8, true);
        setBit(4, true);
      } else if (i === 40) {
        // Add SHIFT drift tap while L+R overlap stays held
        actionEvents.push({ action: 4, down: true });
        setBit(16, true);
      } else if (i === 52) {
        // Release SHIFT, RIGHT, & LEFT, keep UP, plus intra-frame UP release+press pulse
        actionEvents.push(
          { action: 4, down: false },
          { action: 1, down: false },
          { action: 0, down: false },
          { action: 2, down: false },
          { action: 2, down: true }
        );
        setBit(16, false);
        setBit(8, false);
        setBit(4, false);
      }
      nonTrivialSteps.push({
        dtMs: 16,
        mask7Bit: heldMask,
        actionEvents,
      });
    }

    const tasRes = await runTasReplayTrack({
      runId: "tas_fe_roundtrip",
      track: tasFinishTrack,
      racer: { racerId: "tas_fe_bot", teamId: "tas_fe_team", kartId: "demo_kart", dualBoostAuto: false },
      timeline: { stepDtMs: 16, timingMode: "fixed", steps: nonTrivialSteps },
      dualBoostAuto: false,
      exportKsv: true,
      exportKsvx: true,
    });
    assert.strictEqual(tasRes.finished, true, "tas_frame_events_lab TAS run must finish");
    assert.ok(tasRes.ksvxDoc, "exportKsvx:true must produce sanitized ksvxDoc");
    assert.strictEqual(tasRes.ksvxDoc.schema, "ksvx/v1.1", "non-trivial TAS frameEvents must emit ksvx/v1.1");
    assert.strictEqual(tasRes.ksvxDoc.meta.dualBoostAuto, false, "explicit dualBoostAuto=false must persist in ksvxDoc.meta");
    const exportedCar = tasRes.ksvxDoc.cars[0];
    assert.ok(Array.isArray(exportedCar.frameEvents), "exported car must carry frameEvents");
    assert.strictEqual(
      exportedCar.frameEvents.length,
      exportedCar.frames.length - 1,
      "exported car.frameEvents must cover race steps + post-finish coast steps"
    );
    assert.ok(
      exportedCar.frames.length - 1 > tasRes.stepsExecuted,
      "test must exercise post-finish coast steps appended after finish line"
    );
    // First post-finish coast step must explicitly release held UP (action 2)
    assert.deepStrictEqual(
      exportedCar.frameEvents[tasRes.stepsExecuted],
      [{ action: 2, down: false }],
      "first post-finish coast frameEvents entry must release held keys"
    );

    // Must pass strict TEE egress whitelist + container artifact framing round-trip
    const fullEgress = whitelistEgress(
      {
        runId: "tas_fe_roundtrip",
        engineId: "rekart_phys",
        engineSha256: tasRes.engineSha256,
        leaderboardId: "rekart_phys:single_tt",
        finishTimesMs: { verify_tas_frame_events_lab: tasRes.finishTimeMs },
        standings: [
          {
            rank: 1,
            racerId: "tas_fe_bot",
            teamId: "tas_fe_team",
            slotIndex: 0,
            finishTimeMs: tasRes.finishTimeMs,
            dnf: false,
            lapsCompleted: 1,
            distanceMeters: tasRes.distanceMeters,
          },
        ],
        ratingDeltas: [],
        ksvBytes: tasRes.ksvBytes,
        ksvxDoc: tasRes.ksvxDoc,
        tasClassification: { isTas: true, tag: "TAS", confidence: "declared", reasons: ["DECLARED_TAS"] },
      },
      { strictReject: true }
    );
    assert.strictEqual(fullEgress.ksvxDoc.schema, "ksvx/v1.1");

    const packedArtifacts = packJudgeTrackReplays([
      {
        trackId: "verify_tas_frame_events_lab",
        finishTimeMs: tasRes.finishTimeMs,
        ksvxDoc: fullEgress.ksvxDoc,
        ksvBytes: fullEgress.ksvBytes,
      },
    ]);
    const feNonce = "f1e2d3c4b5a697880123456789abcdef";
    const parsedArtifacts = parseReplayArtifactFrame(
      formatReplayArtifactFrame(packedArtifacts, feNonce),
      feNonce,
      { expectedTrackIds: new Set(["verify_tas_frame_events_lab"]) }
    );
    const publicKsvxBytes = zlib.gunzipSync(Buffer.from(parsedArtifacts[0].ksvxGzipBase64, "base64"));
    const publicValidated = validateTasReplayBytes(new Uint8Array(publicKsvxBytes), {
      relPath: "verify_tas_frame_events_lab.ksvx",
      expectedTrackId: "verify_tas_frame_events_lab",
    });
    assert.strictEqual(publicValidated.ok, true);
    assert.strictEqual(publicValidated.dualBoostAuto, false);
    assert.strictEqual(publicValidated.timingSummary.hasActionEvents, true);
    assert.strictEqual(
      publicValidated.timingSummary.timingMode,
      "fixed",
      "16ms TAS with post-finish coast must preserve fixed 16ms grid without trailing 8ms remainder"
    );
    assert.strictEqual(publicValidated.timingSummary.stepDtMs, 16);
    assert.ok(
      Math.abs(exportedCar.frames[tasRes.stepsExecuted][3]) < 1.0,
      "car must stay grounded on z=0 plane throughout race"
    );

    // Re-running the Judge-published public .ksvx (only up to race finish, plus full compare-ksvx rollout
    // across race + coast frames) must match 0-ULP / 0 ms!
    const raceOnlySteps = publicValidated.timeline.steps.slice(0, tasRes.stepsExecuted);
    const replayedJudge = await runTasReplayTrack({
      runId: "tas_fe_roundtrip",
      track: tasFinishTrack,
      racer: {
        racerId: "tas_fe_bot",
        teamId: "tas_fe_team",
        kartId: "demo_kart",
        dualBoostAuto: publicValidated.dualBoostAuto,
      },
      timeline: { ...publicValidated.timeline, steps: raceOnlySteps },
      dualBoostAuto: publicValidated.dualBoostAuto,
      exportKsv: false,
      exportKsvx: true,
    });
    assert.strictEqual(replayedJudge.finished, true);
    assert.strictEqual(replayedJudge.finishTimeMs, tasRes.finishTimeMs);
    assert.deepStrictEqual(
      replayedJudge.ksvxDoc.cars[0].frames,
      exportedCar.frames,
      "Public Judge .ksvx must reproduce 0-ULP identical race + coast trajectory when replayed"
    );

    const cmpRollout = await rolloutEngineFromKsvx({
      engineId: "rekart_phys",
      referenceDoc: fullEgress.ksvxDoc,
      referenceCar: fullEgress.ksvxDoc.cars[0],
    });
    for (let fIdx = 0; fIdx < exportedCar.frames.length; fIdx += 1) {
      const rf = exportedCar.frames[fIdx];
      const cf = cmpRollout.car.frames[fIdx];
      const dp = Math.hypot(rf[1] - cf[1], rf[2] - cf[2], rf[3] - cf[3]);
      assert.ok(dp <= 2e-5, `compare-ksvx rollout frame[${fIdx}] (coast included) pos delta ${dp} > 2e-5m`);
    }

    // Control check: stripping frameEvents from the same doc MUST diverge on L+R overlap!
    const strippedDoc = {
      ...fullEgress.ksvxDoc,
      schema: "ksvx/v1.0",
      cars: [{ ...exportedCar, frameEvents: undefined }],
    };
    delete strippedDoc.cars[0].frameEvents;
    const strippedRollout = await rolloutEngineFromKsvx({
      engineId: "rekart_phys",
      referenceDoc: strippedDoc,
      referenceCar: strippedDoc.cars[0],
    });
    const fEnd = tasRes.stepsExecuted;
    const strippedErr = Math.hypot(
      exportedCar.frames[fEnd][1] - strippedRollout.car.frames[fEnd][1],
      exportedCar.frames[fEnd][2] - strippedRollout.car.frames[fEnd][2]
    );
    assert.ok(
      strippedErr > 0.5,
      `Control check failed: stripping frameEvents should diverge by >0.5m (got ${strippedErr.toFixed(4)}m)`
    );

    // Anti-exfiltration: smuggled keys inside frameEvents[i][j] must be blocked in strictReject mode
    const smuggledDoc = {
      ...fullEgress.ksvxDoc,
      cars: [
        {
          ...exportedCar,
          frameEvents: exportedCar.frameEvents.map((evs, idx) =>
            idx === 0 ? [{ action: 2, down: true, secretTensor: "leak" }] : evs
          ),
        },
      ],
    };
    assert.throws(
      () => whitelistEgress({ ...fullEgress, ksvxDoc: smuggledDoc }, { strictReject: true }),
      /blocked non-whitelisted egress keys/
    );
    const cleanedSmuggled = sanitizeKsvxEgressDoc(smuggledDoc);
    assert.deepStrictEqual(cleanedSmuggled.cars[0].frameEvents[0], [{ action: 2, down: true }]);

    // Selective persistence: trivial mask-only TAS continues to emit ksvx/v1.0 without frameEvents
    const trivialRes = await runTasReplayTrack({
      runId: "tas_trivial_v10",
      track: tasFinishTrack,
      racer: { racerId: "tas_triv", teamId: "tas_triv", kartId: "demo_kart" },
      timeline: {
        stepDtMs: 16,
        steps: Array.from({ length: 40 }, () => ({ dtMs: 16, mask7Bit: 1 })),
      },
      exportKsv: false,
      exportKsvx: true,
    });
    assert.strictEqual(trivialRes.ksvxDoc.schema, "ksvx/v1.0");
    assert.strictEqual(trivialRes.ksvxDoc.cars[0].frameEvents, undefined);
  }
  console.log(
    "  [28/29] PASS Judge TAS public .ksvx ksvx/v1.1 frameEvents & dualBoostAuto round-trip (race + coast 0-ULP, strict anti-exfiltration)"
  );

  // -------------------------------------------------------------------------
  // [29/30] X-134: STEP_TIMEOUT diagnostic details preservation across retry &
  //         accurate STEP_TIMEOUT_RECOVERED vs HOST_STALL_RECOVERED classification
  // -------------------------------------------------------------------------
  {
    const x134Track = buildSyntheticArenaTrack({
      trackId: "verify_x134_retry_diag",
      minX: 0,
      maxX: 600,
      minY: 0,
      maxY: 600,
      targetDistanceMeters: 30,
    });

    // 1. Real `runBattleMatch` (`executeMatch`) hitting STEP_TIMEOUT MUST preserve `violation.details` (`stepIndex`, `timeoutMs`, `hostElapsedMs`, `hostOverrunMs`)
    const slowBotFile = path.join(os.tmpdir(), `rekart_x134_slow_${process.pid}.mjs`);
    fs.writeFileSync(
      slowBotFile,
      [
        "export async function createBot() {",
        "  let n = 0;",
        "  return {",
        "    step() {",
        "      n += 1;",
        "      if (n === 3) {",
        "        const end = Date.now() + 90;",
        "        while (Date.now() < end) {}",
        "      }",
        "      return 1;",
        "    }",
        "  };",
        "}",
      ].join("\n"),
      "utf8"
    );
    try {
      const slowMatch = await runBattleMatch({
        runId: "x134_real_timeout_details",
        track: x134Track,
        racers: [
          {
            racerId: "slow_car",
            teamId: "slow_team",
            botSpec: { kind: "module", modulePath: slowBotFile },
          },
        ],
        maxSteps: 10,
        stepTimeoutMs: 25,
        firstStepTimeoutMs: 25,
        exportKsv: false,
      });
      const sbxDiag = slowMatch.diagnostics.sandboxes[0];
      assert.strictEqual(sbxDiag.disqualified, true);
      assert.ok(sbxDiag.violation && sbxDiag.violation.code === "STEP_TIMEOUT");
      assert.ok(
        sbxDiag.violation.details && Number.isInteger(sbxDiag.violation.details.stepIndex),
        "executeMatch must preserve SandboxViolationError.details on c.violation"
      );
      assert.strictEqual(sbxDiag.violation.details.stepIndex, 2);
      assert.strictEqual(sbxDiag.violation.details.timeoutMs, 25);
      assert.ok(Number(sbxDiag.violation.details.hostElapsedMs) >= 25);
    } finally {
      fs.rmSync(slowBotFile, { force: true });
    }

    // 2. `runTimeTrialEvent` where attempt 1 hits STEP_TIMEOUT (`hostStallRecovered=0`) and retry attempt 2 finishes (`hostStallRecovered=0`):
    //    MUST preserve attempt 1's timeout diagnostics (`recoveredTimeout*`, `stepTimeoutRetriesRecovered=1`)
    //    and `detectJudgeEvaluationAnomaly` MUST emit `STEP_TIMEOUT_RECOVERED` (never `HOST_STALL_RECOVERED` with `hostStallRecovered=0`)!
    let mockCallIdx = 0;
    const retryEvt = await runTimeTrialEvent({
      runId: "x134_retry_preserve",
      boardKey: "single_tt",
      tracks: [x134Track],
      racer: { racerId: "retry_bot", teamId: "retry_team", botSpec: { kind: "builtin", policy: "straight" } },
      attemptsPerTrack: 1,
      stepTimeoutRetryLimit: 1,
      exportKsv: false,
      exportKsvx: false,
      runMatchImpl: async () => {
        mockCallIdx += 1;
        if (mockCallIdx === 1) {
          return {
            egress: {
              engineSha256: "a".repeat(64),
              standings: [{ racerId: "retry_bot", teamId: "retry_team", dnf: true, finishTimeMs: null, distanceMeters: 42.5 }],
              ksvBytes: null,
              ksvxDoc: null,
            },
            diagnostics: {
              sandboxes: [
                {
                  disqualified: true,
                  violation: {
                    code: "STEP_TIMEOUT",
                    message: "Worker exceeded single-frame timeout (60ms) at step 144",
                    details: {
                      stepIndex: 144,
                      timeoutMs: 60,
                      hostElapsedMs: 92.4,
                      hostOverrunMs: 32.4,
                      workerMs: 1.25,
                    },
                  },
                  stats: {
                    stepsCompleted: 144,
                    p99StepMs: 1.1,
                    maxStepMs: 1.8,
                    workerP99StepMs: 0.9,
                    workerMaxStepMs: 1.25,
                    hostStallRecovered: 0,
                    maxHostOverrunMs: 32.4,
                  },
                },
              ],
            },
          };
        }
        return {
          egress: {
            engineSha256: "a".repeat(64),
            standings: [{ racerId: "retry_bot", teamId: "retry_team", dnf: false, finishTimeMs: 74200, distanceMeters: 1200 }],
            ksvBytes: null,
            ksvxDoc: null,
          },
          diagnostics: {
            sandboxes: [
              {
                disqualified: false,
                violation: null,
                stats: {
                  stepsCompleted: 4637,
                  p99StepMs: 1.0,
                  maxStepMs: 2.1,
                  workerP99StepMs: 0.8,
                  workerMaxStepMs: 1.4,
                  hostStallRecovered: 0,
                  maxHostOverrunMs: 0,
                },
              },
            ],
          },
        };
      },
    });

    assert.strictEqual(retryEvt.schedule.passed, true);
    const tr0 = retryEvt.schedule.trackResults[0].rawResult;
    assert.strictEqual(tr0.finished, true);
    assert.strictEqual(tr0.attempts, 2);
    assert.strictEqual(tr0.telemetry.hostStallRecovered, undefined, "0 in-process stalls must not populate hostStallRecovered");
    assert.strictEqual(tr0.telemetry.maxHostOverrunMs, 32.4, "maxHostOverrunMs from attempt 1 must be preserved across retry");
    assert.strictEqual(tr0.telemetry.stepTimeoutRetriesRecovered, 1);
    assert.strictEqual(tr0.telemetry.recoveredTimeoutStepIndex, 144);
    assert.strictEqual(tr0.telemetry.recoveredTimeoutLimitMs, 60);
    assert.strictEqual(tr0.telemetry.recoveredTimeoutHostElapsedMs, 92.4);
    assert.strictEqual(tr0.telemetry.recoveredTimeoutHostOverrunMs, 32.4);
    assert.strictEqual(tr0.telemetry.recoveredTimeoutWorkerMs, 1.25);

    const retryAnom = detectJudgeEvaluationAnomaly(
      { submissionId: "sub_20270102_x134retry", board: "single_tt", team: "RetryTeam" },
      {
        passed: true,
        trackResults: [
          {
            trackId: "verify_x134_retry_diag",
            finished: true,
            finishTimeMs: tr0.finishTimeMs,
            attempts: tr0.attempts,
            telemetry: tr0.telemetry,
          },
        ],
      }
    );
    assert.ok(retryAnom && retryAnom.anomalous === false);
    assert.strictEqual(retryAnom.severity, "warning");
    assert.strictEqual(retryAnom.code, "STEP_TIMEOUT_RECOVERED");
    assert.ok(!retryAnom.summary.includes("hostStallRecovered=0"), `Must never emit contradictory hostStallRecovered=0: ${retryAnom.summary}`);
    assert.ok(retryAnom.summary.includes("step=144"));
    assert.ok(retryAnom.summary.includes("hostOverrunMs=32.4"));
    assert.ok(retryAnom.summary.includes("workerMs=1.25"));

    // 3. Genuine in-process `hostStallRecovered > 0` continues to classify as `HOST_STALL_RECOVERED`
    const inProcAnom = detectJudgeEvaluationAnomaly(
      { submissionId: "sub_20270102_x134stall", board: "single_tt", team: "StallTeam" },
      {
        passed: true,
        trackResults: [
          {
            trackId: "village_R01",
            finished: true,
            finishTimeMs: 71000,
            attempts: 1,
            telemetry: { stepsCompleted: 4400, hostStallRecovered: 3, maxHostOverrunMs: 18.5 },
          },
        ],
      }
    );
    assert.ok(inProcAnom && inProcAnom.code === "HOST_STALL_RECOVERED");
    assert.ok(inProcAnom.summary.includes("hostStallRecovered=3"));
  }
  console.log(
    "  [29/30] PASS X-134 STEP_TIMEOUT violation.details preservation across track retry & STEP_TIMEOUT_RECOVERED vs HOST_STALL_RECOVERED classification"
  );

  // -------------------------------------------------------------------------
  // [30/30] Flat-start periodic dynamic-door TAS 7000 ms scene-clock fallback
  //         + explicit manifest / .ksvx meta preGoSettleMs & sceneClockAtGoMs
  // -------------------------------------------------------------------------
  {
    const { validateManifest, validateTasReplayBytes } = await import("../cli/submission-spec.mjs");
    const { rolloutEngineFromKsvx } = await import("../verify-physics/compare-ksvx.mjs");

    // 1. Validate fail-closed & accepted bounds for preGoSettleMs / sceneClockAtGoMs in manifest & .ksvx
    const baseTasManifest = {
      schema: "rekart-arena-submission/v2",
      submissionKind: "tas",
      team: "periodic_gate_lab",
      engineId: "rekart_phys",
      kartId: "demo_kart",
      replay: "gate.ksvx",
    };
    const mOk = validateManifest({
      ...baseTasManifest,
      preGoSettleMs: 6998,
      sceneClockAtGoMs: 7000,
    });
    assert.strictEqual(mOk.ok, true, `expected valid TAS manifest, got ${JSON.stringify(mOk.errors)}`);
    assert.strictEqual(mOk.normalized.preGoSettleMs, 6998);
    assert.strictEqual(mOk.normalized.sceneClockAtGoMs, 7000);
    assert.strictEqual(
      validateManifest({ ...baseTasManifest, preGoSettleMs: 1999 }).errors[0]?.code,
      "MANIFEST_INVALID_PRE_GO_SETTLE_MS"
    );
    assert.strictEqual(
      validateManifest({ ...baseTasManifest, sceneClockAtGoMs: 10001 }).errors[0]?.code,
      "MANIFEST_INVALID_SCENE_CLOCK_MS"
    );

    // 2. Construct a flat-start (`up = [0, 0, 1]`, `fromByoaPack: true`) track with a periodic
    //    vertical collidable gate across the drive path (`y in [103.5, 104.5]`, kart starts at `[0, 120, 0]`
    //    driving along `-Y`, target distance `32 m`):
    //    - Period = 10000 ms (`cycleType: 0`):
    //      * `t in [0, 5500]`: gate stays closed at `z_offset = 0`, blocking `sceneClockAtGoMs = 3000`.
    //      * `t in [6000, 9800]`: gate lifts open (`z_offset = +25`), clearing `sceneClockAtGoMs = 7000` / `6998`.
    const baseFlatTrack = buildSyntheticArenaTrack({
      trackId: "verify_flat_periodic_gate",
      minX: 0,
      maxX: 1000,
      minY: 0,
      maxY: 1000,
      targetDistanceMeters: 32,
    });
    const periodicDoorObs = {
      version: 1,
      staticMeshIndices: [],
      geometries: [
        {
          positions: [
            -20, 104.5, -2,
            20, 104.5, -2,
            20, 104.5, 6,
            -20, 104.5, 6,
            -20, 103.5, -2,
            20, 103.5, -2,
            20, 103.5, 6,
            -20, 103.5, 6,
          ],
          indices: [
            0, 1, 2, 0, 2, 3,
            2, 1, 0, 3, 2, 0,
            4, 6, 5, 4, 7, 6,
            5, 6, 4, 6, 7, 4,
          ],
        },
      ],
      obstacles: [
        {
          name: "mo_door_test",
          animated: true,
          root: {
            kind: "mesh",
            name: "mo_door_mesh",
            geoId: 0,
            collidable: true,
            visible: true,
            transform: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], s: [1, 1, 1] },
            anim: {
              startMs: 0,
              endMs: 10000,
              cycleType: 0,
              trans: {
                kind: 1,
                startMs: 0,
                endMs: 10000,
                keys: [
                  0, 0, 0, 0,
                  5500, 0, 0, 0,
                  6000, 0, 0, 25,
                  9800, 0, 0, 25,
                  10000, 0, 0, 0,
                ],
              },
            },
          },
        },
      ],
    };
    const flatPeriodicDoorTrack = {
      ...baseFlatTrack,
      fromByoaPack: true,
      obsData: periodicDoorObs,
      transform: null,
      startPose: {
        ...baseFlatTrack.startPose,
        position: [0, 120, 0],
      },
    };

    const doorSteps = Array.from({ length: 260 }, () => ({ dtMs: 8, mask7Bit: 1 }));

    const dnfAt3000 = await runTasReplayTrack({
      runId: "flat_door_3000",
      track: flatPeriodicDoorTrack,
      racer: { racerId: "door_bot", teamId: "door_team", kartId: "demo_kart" },
      timeline: { stepDtMs: 8, timingMode: "fixed", refGoQuatWxyz: [1, 0, 0, 0], steps: doorSteps },
      sceneClockAtGoMs: 3000,
      exportKsv: false,
      exportKsvx: false,
    });
    assert.strictEqual(dnfAt3000.finished, false, "3000 ms scene clock must hit the closed periodic door and DNF");
    assert.ok(dnfAt3000.distanceMeters < 25, `expected blocked distance < 25 m, got ${dnfAt3000.distanceMeters}`);

    const autoFallbackRes = await runTasReplayTrack({
      runId: "flat_door_auto_7000",
      track: flatPeriodicDoorTrack,
      racer: { racerId: "door_bot", teamId: "door_team", kartId: "demo_kart" },
      timeline: { stepDtMs: 8, timingMode: "fixed", refGoQuatWxyz: [1, 0, 0, 0], steps: doorSteps },
      exportKsv: false,
      exportKsvx: true,
    });
    assert.strictEqual(autoFallbackRes.finished, true, "flat-start dynamic-obstacle TAS must recover via 7000 ms scene-clock fallback");
    assert.strictEqual(autoFallbackRes.resolvedPreGoSettleMs, 7000);
    assert.strictEqual(autoFallbackRes.resolvedSceneClockAtGoMs, 7000);
    assert.strictEqual(autoFallbackRes.settleProbeTier, "dnf-fallback-7000-scene");
    assert.ok(autoFallbackRes.ksvxDoc && autoFallbackRes.ksvxDoc.meta);
    assert.strictEqual(autoFallbackRes.ksvxDoc.meta.sceneClockAtGoMs, 7000);

    const doorEgress = whitelistEgress(
      {
        runId: "flat_door_auto_7000",
        engineId: "rekart_phys",
        engineSha256: autoFallbackRes.engineSha256,
        leaderboardId: "rekart_phys:single_tt",
        finishTimesMs: { verify_flat_periodic_gate: autoFallbackRes.finishTimeMs },
        standings: [
          {
            rank: 1,
            racerId: "door_bot",
            teamId: "door_team",
            slotIndex: 0,
            finishTimeMs: autoFallbackRes.finishTimeMs,
            dnf: false,
            lapsCompleted: 1,
            distanceMeters: autoFallbackRes.distanceMeters,
          },
        ],
        ksvxDoc: autoFallbackRes.ksvxDoc,
      },
      { strictReject: true }
    );
    assert.strictEqual(doorEgress.ksvxDoc.meta.sceneClockAtGoMs, 7000);

    const { encodeKsvxBinary } = await import("../../WebClient/public/play/ksvx-bin.js");
    const doorKsvxBytes = encodeKsvxBinary(doorEgress.ksvxDoc);
    const doorChecked = validateTasReplayBytes(doorKsvxBytes, { relPath: "door.ksvx" });
    assert.strictEqual(doorChecked.ok, true);
    assert.strictEqual(doorChecked.sceneClockAtGoMs, 7000);

    const doorRollout = await rolloutEngineFromKsvx({
      engineId: "rekart_phys",
      referenceDoc: doorEgress.ksvxDoc,
      referenceCar: doorEgress.ksvxDoc.cars[0],
      trackOverride: flatPeriodicDoorTrack,
    });
    assert.strictEqual(doorRollout.car.frames.length, doorEgress.ksvxDoc.cars[0].frames.length);
    let maxDoorPosDelta = 0;
    for (let fIdx = 0; fIdx < doorRollout.car.frames.length; fIdx += 1) {
      const a = doorEgress.ksvxDoc.cars[0].frames[fIdx];
      const b = doorRollout.car.frames[fIdx];
      const dp = Math.hypot(a[1] - b[1], a[2] - b[2], a[3] - b[3]);
      if (dp > maxDoorPosDelta) maxDoorPosDelta = dp;
    }
    assert.ok(maxDoorPosDelta <= 2e-5, `compare-ksvx rollout must honor meta.sceneClockAtGoMs=7000 (maxDelta=${maxDoorPosDelta})`);

    const explicit6998Event = await runTimeTrialEvent({
      runId: "flat_door_explicit_6998",
      tracks: [flatPeriodicDoorTrack],
      racer: {
        racerId: "door_bot_6998",
        teamId: "door_team_6998",
        kartId: "demo_kart",
        preGoSettleMs: 6998,
        botSpec: {
          kind: "tas-replay",
          ksvxBytes: encodeKsvxBinary({
            ...doorEgress.ksvxDoc,
            cars: [
              {
                ...doorEgress.ksvxDoc.cars[0],
                frames: doorEgress.ksvxDoc.cars[0].frames.slice(0, autoFallbackRes.stepsExecuted + 1),
              },
            ],
            meta: { standingStart: true, tasTag: "TAS" },
          }),
        },
      },
      exportKsv: false,
      exportKsvx: true,
    });
    assert.strictEqual(explicit6998Event.egress.standings[0].dnf, false);
    assert.strictEqual(explicit6998Event.egress.standings[0].finishTimeMs, autoFallbackRes.finishTimeMs);
    assert.strictEqual(explicit6998Event.egress.ksvxDoc.meta.sceneClockAtGoMs, 6998);

    const badMetaBytes = encodeKsvxBinary({
      ...doorEgress.ksvxDoc,
      meta: { ...doorEgress.ksvxDoc.meta, sceneClockAtGoMs: 99999 },
    });
    assert.strictEqual(
      validateTasReplayBytes(badMetaBytes, { relPath: "bad.ksvx" }).errors[0]?.code,
      "TAS_INVALID_SCENE_CLOCK_MS"
    );
    const badSettleBytes = encodeKsvxBinary({
      ...doorEgress.ksvxDoc,
      meta: { ...doorEgress.ksvxDoc.meta, sceneClockAtGoMs: 7000, preGoSettleMs: 1500 },
    });
    assert.strictEqual(
      validateTasReplayBytes(badSettleBytes, { relPath: "bad_settle.ksvx" }).errors[0]?.code,
      "TAS_INVALID_PRE_GO_SETTLE_MS"
    );
  }
  console.log(
    "  [30/30] PASS Flat-start periodic dynamic-obstacle 7000 ms scene-clock fallback & explicit preGoSettleMs/sceneClockAtGoMs round-trip"
  );
}

main().catch((err) => {
  console.error("FAIL test-judge:", err);
  process.exit(1);
});
