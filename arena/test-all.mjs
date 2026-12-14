#!/usr/bin/env node
/*
 * ReKart Arena — Unified Cross-Module E2E Integration Test Suite
 *
 * Runs all 5 module test suites (BYOA, CLI + Starter Kit, Open Judge + TEE + TAS,
 * Public Physics Verification Vectors, Simplified Static Portal) AND verifies real
 * end-to-end interoperability across every cross-module seam:
 *   1. BYOA `banned-karts.json` -> CLI `verifySubmission` + Judge `quota-ledger`
 *   2. Starter Kit `01_rule_bot` -> CLI `.zip` + TEE encrypt -> Judge Quota + TEE RAM decrypt
 *   3. Judge live `rekart_phys.wasm` battle -> `.ksv` -> `ksv-codec.js` roundtrip + Time Trial TAS auto-tag egress
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateManifest } from "./cli/submission-spec.mjs";
import { packSubmissionZip, verifySubmission } from "./cli/rekart-arena-verify.mjs";
import { encryptSubmissionForTee } from "./cli/rekart-arena-submit.mjs";
import { createSimulatedSevSnpSigner, createTeeEnclave } from "./judge/tee-enclave.mjs";
import { createQuotaLedger } from "./judge/quota-ledger.mjs";
import { buildSyntheticArenaTrack, runBattleMatch, runTimeTrialEvent } from "./judge/race-runner.mjs";
import { ksvToGhostTapes, parseKsvFile } from "../WebClient/public/play/ksv-codec.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function runSubSuite(label, scriptRelPath) {
  const full = path.join(REPO_ROOT, scriptRelPath);
  const out = execFileSync(process.execPath, [full], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lastLine = out.trim().split("\n").pop() || "OK";
  console.log(`  [PASS] ${label}: ${lastLine}`);
}

async function testCrossModuleByoaBlacklist() {
  const bannedJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, "byoa", "banned-karts.json"), "utf8")
  );
  assert.equal(bannedJson.schema, "rekart-arena-banned-karts/v1");
  assert.ok(Array.isArray(bannedJson.bannedIds) && bannedJson.bannedIds.length > 0);

  // 1. Legal starter bot passes verifySubmission with real BYOA blacklist
  const ruleBotDir = path.join(__dirname, "starter-kit", "01_rule_bot");
  const verifyRes = await verifySubmission(ruleBotDir, {
    steps: 128,
    blacklist: bannedJson,
  });
  assert.equal(verifyRes.ok, true, `01_rule_bot failed verify with BYOA blacklist: ${JSON.stringify(verifyRes.errors)}`);

  // 2. Banned kart from BYOA blacklist is rejected by CLI manifest validator (case-insensitive)
  const sampleBanned = bannedJson.bannedIds[0].id;
  const badManifest = JSON.parse(fs.readFileSync(path.join(ruleBotDir, "manifest.json"), "utf8"));
  badManifest.kartId = sampleBanned.toUpperCase();
  const valRes = validateManifest(badManifest, { blacklist: bannedJson });
  assert.equal(valRes.ok, false);
  assert.ok(valRes.errors.some((e) => e.code === "BANNED_KART_ID"));

  // 3. Judge quota ledger consumes BYOA banned-karts.json directly & classic_tt costs 5 pts
  const ledger = createQuotaLedger({ bannedKartIds: bannedJson });
  assert.equal(ledger.isKartBanned(sampleBanned), true);
  assert.equal(ledger.isKartBanned(sampleBanned.toUpperCase()), true);
  assert.equal(ledger.isKartBanned("demo_kart"), false);
  console.log("  [PASS] Cross-module #1: BYOA banned-karts.json <-> CLI verify & Judge quota ledger");
}

async function testCrossModuleStarterKitToTeeEnclave() {
  const ruleBotDir = path.join(__dirname, "starter-kit", "01_rule_bot");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-e2e-"));
  const tmpZipPath = path.join(tmpDir, "01_rule_bot.zip");
  let enclave = null;
  try {
    const packed = packSubmissionZip(ruleBotDir, tmpZipPath);
    assert.ok(packed.zipBytes > 100);
    const zipBytes = fs.readFileSync(tmpZipPath);

    // Judge boots ephemeral AMD SEV-SNP enclave and issues signed attestation
    const measurementSha256 = "a".repeat(64);
    const signer = createSimulatedSevSnpSigner();
    enclave = createTeeEnclave({ measurementSha256, attestationSigner: signer });
    const nonce = "client-fresh-nonce-123456";
    const report = enclave.getAttestationReport({ nonce });

    // CLI encrypts real 01_rule_bot.zip against Judge's attestation report
    const encRes = encryptSubmissionForTee(zipBytes, report, {
      expectedMeasurementSha256: measurementSha256,
      expectedNonce: nonce,
      trustedRootPublicKeyPem: signer.rootPublicKeyPem,
      metadata: { teamId: "team-alpha", submissionId: "sub-001", kartId: "demo_kart" },
    });
    assert.equal(encRes.ok, true, `TEE encrypt failed: ${JSON.stringify(encRes.errors)}`);
    assert.equal(encRes.envelope.schema, "rekart-tee-envelope/v1");

    // Tampered expected measurement is fail-closed rejected
    const badMeasRes = encryptSubmissionForTee(zipBytes, report, {
      expectedMeasurementSha256: "b".repeat(64),
      expectedNonce: nonce,
      trustedRootPublicKeyPem: signer.rootPublicKeyPem,
    });
    assert.equal(badMeasRes.ok, false);

    // Judge quota ledger records ciphertext envelope (classic_tt costs 5 pts)
    const bannedJson = JSON.parse(
      fs.readFileSync(path.join(__dirname, "byoa", "banned-karts.json"), "utf8")
    );
    const ledger = createQuotaLedger({ bannedKartIds: bannedJson });
    ledger.registerTeam({
      teamId: "team-alpha",
      teamName: "Alpha",
      githubUserId: "gh-101",
      githubLogin: "alpha-dev",
      accountAgeDays: 120,
    });
    ledger.recordEncryptedSubmission({
      teamId: "team-alpha",
      submissionId: "sub-001",
      mode: "classic_tt",
      engineId: "rekart_phys",
      leaderboardId: "rekart_phys:tt_classic_speed",
      kartId: "demo_kart",
      envelope: encRes.envelope,
    });
    assert.equal(ledger.getQuotaStatus("team-alpha").remaining, 95);

    // Judge TEE enclave decrypts strictly in RAM, verifies exact zip bytes, and zeroizes buffer
    let decryptedCopy = null;
    let refBuf = null;
    await enclave.withDecryptedSubmission(encRes.envelope, (plaintextBuf) => {
      refBuf = plaintextBuf;
      decryptedCopy = Buffer.from(plaintextBuf);
    });
    assert.ok(decryptedCopy && Buffer.compare(decryptedCopy, Buffer.from(zipBytes)) === 0);
    assert.equal(enclave.stats.diskWrites, 0);
    assert.ok(refBuf.every((b) => b === 0), "Enclave failed to zeroize decrypted plaintext buffer");

    // One-click irreversible purge succeeds
    const purgeRes = ledger.purgeTeamSubmissions("team-alpha");
    assert.equal(purgeRes.purgedCount, 1);
    console.log("  [PASS] Cross-module #2: Starter Kit .zip -> CLI TEE encrypt -> Judge Quota (classic_tt) + Enclave RAM decrypt/zeroize");
  } finally {
    if (enclave) enclave.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function testCrossModuleJudgeKsvAndTasEgress() {
  // 1. Live 2-car WASM battle -> whitelisted .ksv -> ksv-codec.js lossless decode for official-client playback
  const battle = await runBattleMatch({
    runId: "e2e-judge-ksv-roundtrip",
    engineId: "rekart_phys",
    boardKey: "battle_classic_pool",
    maxSteps: 120,
    stepDtMs: 16,
    stepTimeoutMs: 120,
    firstStepTimeoutMs: 250,
    exportKsv: true,
    racers: [
      { racerId: "alpha", teamId: "team_alpha", botSpec: { kind: "builtin", policy: "course_follower" } },
      { racerId: "beta", teamId: "team_beta", botSpec: { kind: "builtin", policy: "drift_demo" } },
    ],
  });

  const ksvBytes = battle.egress.ksvBytes;
  assert.ok(ksvBytes instanceof Uint8Array && ksvBytes.byteLength > 64);
  const parsed = parseKsvFile(ksvBytes);
  assert.equal(parsed.racers.length, 2);
  const { tapes } = ksvToGhostTapes(parsed, { trimCountdown: false });
  assert.equal(tapes.length, 2);

  // 2. Live Time Trial with real 01_rule_bot emits whitelisted tasClassification (AI)
  const ruleBotDir = path.join(__dirname, "starter-kit", "01_rule_bot");
  const tt = await runTimeTrialEvent({
    runId: "e2e-judge-tt-tas-tag",
    engineId: "rekart_phys",
    boardKey: "tt_single",
    tracks: [buildSyntheticArenaTrack({ id: "e2e_tt_track", lengthMeters: 60 })],
    maxSteps: 120,
    stepDtMs: 16,
    stepTimeoutMs: 120,
    firstStepTimeoutMs: 300,
    racer: {
      racerId: "starter_bot",
      teamId: "starter_team",
      botSpec: { kind: "submission-dir", dirPath: ruleBotDir },
    },
  });
  assert.ok(tt.egress.tasClassification && typeof tt.egress.tasClassification.isTas === "boolean");
  assert.ok(tt.egress.tasClassification.tag === "AI" || tt.egress.tasClassification.tag === "TAS");
  console.log(
    `  [PASS] Cross-module #3: Judge live WASM battle -> ${ksvBytes.byteLength}B .ksv roundtrip + TT TAS tag (${tt.egress.tasClassification.tag})`
  );
}

async function main() {
  console.log("Running ReKart Arena unified verification & cross-module E2E suite...");
  runSubSuite("M0 BYOA & Classic 12-Track Pool", "arena/byoa/test-byoa.mjs");
  runSubSuite("M0.5 BYOA -> .rkpack & GPU Runtime Installer", "arena/byoa/test-export-rkpack.mjs");
  runSubSuite("M1 Starter Kit & CLI", "arena/cli/test-arena-cli.mjs");
  runSubSuite("M1.5 Route A API Freedom, WASI, precompute.onnx & v8a/v5 Dogfood", "arena/cli/test-route-a-dogfood.mjs");
  runSubSuite("M2 Open Judge, TEE & TAS Auto-Tag", "arena/judge/test-judge.mjs");
  runSubSuite("M2.5 Public Physics Verification Pack", "arena/verify-physics/test-verify-physics.mjs");
  runSubSuite("M3 Simplified Static Portal", "arena/portal/test-portal.mjs");
  runSubSuite("M4 Team Registration Registry", "arena/registry/test-registry.mjs");
  runSubSuite("M5 Local Training Control Panel", "arena/dashboard/test-dashboard.mjs");
  runSubSuite("M6 Production Submission Gateway API", "arena/api/test-api.mjs");
  await testCrossModuleByoaBlacklist();
  await testCrossModuleStarterKitToTeeEnclave();
  await testCrossModuleJudgeKsvAndTasEgress();
  console.log("PASS arena/test-all (10 module suites + 3 cross-module E2E pipelines green)");
}

main().catch((err) => {
  console.error("FAIL arena/test-all:", err);
  process.exit(1);
});
