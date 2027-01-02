#!/usr/bin/env node
/*
 * ReKart Arena — Production Submission Gateway API Test Suite
 *
 * Tests `arena/api/worker.mjs` end-to-end with real Node WebCrypto + in-memory KV
 * AND full interoperability with `rekart-arena-submit.mjs` (`submitSubmission` /
 * 64-hex SHA-256 + 96-hex SHA-384 + `--root-key` Ed25519 signature verification).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  analyzeKsvxReplayForRender,
  deletePublishedReplay,
  fetchReplayQueueStatus,
  renderAndPublishLocalKsvx,
  retryFailedReplays,
  runReplayRenderWorkerCycle,
  uploadMediaBinary,
} from "../replays/render-worker-cli.mjs";

import {
  BINARY_UPLOAD_INIT_SCHEMA,
  BOARD_COSTS,
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  CONFIDENTIAL_BATCH_SCHEDULE,
  DAILY_COMPUTE_POINTS_LIMIT,
  HIGHLIGHTS_SCHEMA,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  KV_BINARY_CHUNK_BYTES,
  LEGACY_WEB_MIRRORED_CUTOFF_MS,
  MAX_JSON_CIPHERTEXT_BYTES,
  MAX_PACKAGE_BYTES,
  MAX_REPLAY_VIDEO_R2_BYTES,
  PRIVACY_MODES,
  R2_MULTIPART_CHUNK_BYTES,
  SESSION_TTL_SECONDS,
  UPLOAD_REQUEST_SCHEMA,
  canonicalizeEmail,
  computeNextConfidentialBatchUtc8,
  createR2PresignedPutUrl,
  createStreamingSha256,
  getUtc8DateKey,
  handleArenaApiRequest,
  handleArenaScheduledEvent,
  highlightsStorageKey,
  isValidTeamSlug,
  mintSessionToken,
  mintTeamApiToken,
  resolveSubmissionCoordinateFrame,
  verifyEnvelopeMeasurements,
} from "./worker.mjs";
import {
  MAX_DELIVERY_ATTEMPTS,
  SAME_BOARD_COOLDOWN_MS,
  buildDiscordHighlightPayload,
  isValidDiscordWebhookUrl,
} from "./record-events.mjs";
import {
  encryptSubmissionForTee,
  submitSubmission,
  uploadEncryptedEnvelope,
  uploadEncryptedEnvelopeBinary,
  uploadStandardPackage,
} from "../cli/rekart-arena-submit.mjs";
import {
  createAttestedSeasonKeyVault,
  createTeeEnclave,
  encryptSubmissionForSeasonVault,
  verifyAttestationReport,
} from "../judge/tee-enclave.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RULE_BOT_DIR = path.resolve(__dirname, "..", "starter-kit", "01_rule_bot");

function createMemoryKv() {
  const map = new Map();
  const putOpts = new Map();
  return {
    _map: map,
    _putOpts: putOpts,
    async get(k, type = "text") {
      if (!map.has(k)) return null;
      const v = map.get(k);
      if (type === "arrayBuffer") {
        if (v instanceof ArrayBuffer) return v.slice(0);
        if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
        return new TextEncoder().encode(String(v)).buffer;
      }
      if (v instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(v));
      if (ArrayBuffer.isView(v)) return new TextDecoder().decode(v);
      return String(v);
    },
    async put(k, v, opts = undefined) {
      if (v instanceof ArrayBuffer) {
        map.set(k, v.slice(0));
      } else if (ArrayBuffer.isView(v)) {
        map.set(k, v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
      } else {
        map.set(k, String(v));
      }
      putOpts.set(k, opts || null);
    },
    async delete(k) {
      map.delete(k);
      putOpts.delete(k);
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      const pfx = String(prefix || "");
      const cap = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 1000)));
      const matched = [];
      for (const key of map.keys()) {
        if (!pfx || key.startsWith(pfx)) {
          matched.push({ name: key });
        }
      }
      matched.sort((a, b) => a.name.localeCompare(b.name));
      return {
        keys: matched.slice(0, cap),
        list_complete: matched.length <= cap,
      };
    },
  };
}

function createMemoryR2() {
  const objects = new Map(); // key -> { bytes: Uint8Array, sha256: Uint8Array | null }
  const multiparts = new Map(); // uploadId -> { key, parts: Map<partNumber, { bytes: Uint8Array, etag: string }> }
  let seq = 0;

  function makeStream(bytes) {
    return new ReadableStream({
      start(controller) {
        const step = 1024 * 1024;
        for (let off = 0; off < bytes.byteLength; off += step) {
          controller.enqueue(bytes.subarray(off, Math.min(bytes.byteLength, off + step)));
        }
        controller.close();
      },
    });
  }

  return {
    _objects: objects,
    _multiparts: multiparts,
    async put(key, data, opts = {}) {
      let arr;
      if (data && typeof data.getReader === "function") {
        const reader = data.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const u8 = value instanceof Uint8Array ? value : new Uint8Array(value);
          chunks.push(u8);
          total += u8.byteLength;
        }
        arr = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          arr.set(c, off);
          off += c.byteLength;
        }
      } else {
        arr =
          data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : new TextEncoder().encode(String(data || ""));
      }
      if (opts && opts.sha256) {
        const actualHex = crypto.createHash("sha256").update(arr).digest("hex");
        const expectedHex =
          typeof opts.sha256 === "string"
            ? opts.sha256.toLowerCase()
            : Buffer.from(opts.sha256).toString("hex");
        if (actualHex !== expectedHex) {
          throw new Error(`R2 sha256 checksum mismatch (${actualHex} != ${expectedHex})`);
        }
      }
      const copy = new Uint8Array(arr.byteLength);
      copy.set(arr);
      objects.set(key, { bytes: copy, sha256: null, httpMetadata: opts?.httpMetadata || null });
      return { key, size: copy.byteLength };
    },
    putDirect(key, bytes, sha256Bytes = null) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      objects.set(key, { bytes: copy, sha256: sha256Bytes ? new Uint8Array(sha256Bytes) : null });
    },
    async head(key) {
      const rec = objects.get(key);
      if (!rec) return null;
      return {
        key,
        size: rec.bytes.byteLength,
        checksums: rec.sha256 ? { sha256: rec.sha256.buffer.slice(0) } : {},
      };
    },
    async get(key, opts = {}) {
      const rec = objects.get(key);
      if (!rec) return null;
      let slice = rec.bytes;
      if (opts && opts.range && typeof opts.range === "object") {
        const off = Math.max(0, Number(opts.range.offset) || 0);
        const len = Math.max(0, Number(opts.range.length) || 0);
        slice = rec.bytes.subarray(off, Math.min(rec.bytes.byteLength, off + len));
      }
      return {
        key,
        size: slice.byteLength,
        body: makeStream(slice),
        async arrayBuffer() {
          return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        },
      };
    },
    async delete(key) {
      if (Array.isArray(key)) {
        for (const k of key) objects.delete(k);
        return;
      }
      objects.delete(key);
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      const pfx = String(prefix || "");
      const cap = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 1000)));
      const matched = [];
      for (const [k, rec] of objects.entries()) {
        if (!pfx || k.startsWith(pfx)) {
          matched.push({ key: k, size: rec.bytes.byteLength });
        }
      }
      matched.sort((a, b) => a.key.localeCompare(b.key));
      return {
        objects: matched.slice(0, cap),
        truncated: matched.length > cap,
        cursor: null,
      };
    },
    async createMultipartUpload(key) {
      const uploadId = `r2mpu_${++seq}`;
      multiparts.set(uploadId, { key, parts: new Map() });
      return { key, uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      return {
        async uploadPart(partNumber, data) {
          const mp = multiparts.get(uploadId);
          if (!mp || mp.key !== key) throw new Error("R2 multipart session not found");
          const arr = data instanceof Uint8Array ? data : new Uint8Array(data);
          const copy = new Uint8Array(arr.byteLength);
          copy.set(arr);
          const etag = `"${crypto.createHash("md5").update(copy).digest("hex")}"`;
          mp.parts.set(partNumber, { bytes: copy, etag });
          return { partNumber, etag };
        },
        async complete(uploadedParts) {
          const mp = multiparts.get(uploadId);
          if (!mp || mp.key !== key) throw new Error("R2 multipart session not found");
          const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
          let total = 0;
          for (const p of sorted) {
            const stored = mp.parts.get(p.partNumber);
            if (!stored || stored.etag !== p.etag) throw new Error(`Missing/mismatched R2 part ${p.partNumber}`);
            total += stored.bytes.byteLength;
          }
          const combined = new Uint8Array(total);
          let off = 0;
          for (const p of sorted) {
            const stored = mp.parts.get(p.partNumber);
            combined.set(stored.bytes, off);
            off += stored.bytes.byteLength;
          }
          objects.set(key, { bytes: combined, sha256: null });
          multiparts.delete(uploadId);
          return { key, size: combined.byteLength };
        },
        async abort() {
          multiparts.delete(uploadId);
        },
      };
    },
  };
}

function makeMockEnv(kv) {
  const rsa = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const ed = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  return {
    ARENA_STORE: kv,
    SEASON_PHASE: "phase0_prep",
    ENCLAVE_MODE: "gateway_prep",
    ALLOW_PREP_CONFIDENTIAL: "1",
    ALLOW_PREP_BATTLE: "1",
    JUDGE_RUNNER_SECRET: "test-judge-runner-secret-0123456789",
    TEE_PUBLIC_KEY_PEM: rsa.publicKey,
    TEE_MEASUREMENT_SHA256: "a".repeat(64),
    TEE_LAUNCH_MEASUREMENT_SHA384: "b".repeat(96),
    ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(ed.privateKey).toString("base64"),
    ATTESTATION_ROOT_PUBKEY_PEM: ed.publicKey,
    ATTESTATION_KEY_ID: "rekart-arena-gateway-test-v1",
    API_TOKEN_SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
    API_ADMIN_TOKEN: "test-admin-secret-token-9876543210",
  };
}

function makeFetchAdapter(env) {
  return async (url, init = {}) => {
    const req = new Request(url, init);
    return handleArenaApiRequest(req, env);
  };
}

async function main() {
  const kv = createMemoryKv();
  const env = makeMockEnv(kv);
  const fetchImpl = makeFetchAdapter(env);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-api-test-"));

  try {
    // 1. Health endpoint
    const healthRes = await fetchImpl("https://api.arena.rekart.racing/v1/health");
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.decryptionPrivateKeyInGateway, false);
    assert.deepEqual(health.privacyModes, PRIVACY_MODES);
    assert.deepEqual(health.confidentialBatchSchedule, CONFIDENTIAL_BATCH_SCHEDULE);
    assert.deepEqual(health.confidentialBatchSchedule, {
      intervalHours: 24,
      timezone: "UTC+8",
      dailyRunsUtc8: ["20:00"],
    });
    assert.equal(health.boards.all_tt, 20);
    assert.equal(health.limits.dailyComputePoints, DAILY_COMPUTE_POINTS_LIMIT);

    // 2. Root public key + Attestation with client nonce
    const rootRes = await fetchImpl("https://api.arena.rekart.racing/v1/attestation/root-key");
    assert.equal(rootRes.status, 200);
    const rootPem = await rootRes.text();
    const rootPemPath = path.join(tmpDir, "root.pem");
    fs.writeFileSync(rootPemPath, rootPem, "utf8");

    const attRes = await fetchImpl("https://api.arena.rekart.racing/v1/attestation?nonce=custom_nonce_12345");
    assert.equal(attRes.status, 200);
    const att = await attRes.json();
    assert.equal(att.nonce, "custom_nonce_12345");
    assert.equal(att.measurementSha256, "a".repeat(64));
    assert.equal(att.launchMeasurementSha384, "b".repeat(96));

    // Mint team-scoped HMAC Bearer tokens
    const expFuture = Math.floor(Date.now() / 1000) + 3600;
    const teamToken = await mintTeamApiToken({
      team: "api-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });
    const rivalToken = await mintTeamApiToken({
      team: "rival-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });

    // 2b. Unauthenticated submission & purge MUST fail closed with HTTP 401
    const unauthUp = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "api-team",
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(unauthUp.ok, false);
    assert.ok(unauthUp.errors[0].message.includes("HTTP 401"));

    const unauthPurge = await fetchImpl("https://api.arena.rekart.racing/v1/teams/api-team/purge", {
      method: "POST",
    });
    assert.equal(unauthPurge.status, 401);

    // 2c. Rival team token attempting to submit as api-team MUST fail with HTTP 403
    const crossTeamUp = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "api-team",
      token: rivalToken,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(crossTeamUp.ok, false);
    assert.ok(crossTeamUp.errors[0].message.includes("HTTP 403"));

    // 3. Real CLI submitSubmission using 64-hex SHA-256 + Ed25519 root key + team Bearer token
    const up256 = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "api-team",
      token: teamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_sha256_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(up256.ok, true, `SHA-256 upload failed: ${JSON.stringify(up256.errors)}`);
    assert.equal(up256.uploaded, true);
    assert.equal(up256.privacyMode, "confidential");
    assert.equal(up256.queueTier, "confidential_batch_24h");
    assert.match(String(up256.nextBatchAtUtc8 || ""), /^\d{4}-\d{2}-\d{2}T20:00:00\+08:00$/);
    assert.equal(up256.upload.status, 201);
    assert.equal(up256.upload.receipt.privacyMode, "confidential");
    assert.equal(up256.upload.receipt.queueTier, "confidential_batch_24h");
    assert.equal(up256.upload.receipt.payloadKind, "tee_ciphertext");
    assert.equal(up256.upload.receipt.costPoints, BOARD_COSTS.single_tt);
    assert.equal(up256.upload.receipt.remainingPointsToday, 99);

    // 4. Real CLI submitSubmission using 96-hex SHA-384 + Ed25519 root key on all_tt (20 pts)
    const up384 = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "all_tt",
      team: "api-team",
      token: teamToken,
      expectedMeasurement: "b".repeat(96),
      expectedNonce: "cli_nonce_sha384_002",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(up384.ok, true, `SHA-384 upload failed: ${JSON.stringify(up384.errors)}`);
    assert.equal(up384.upload.receipt.costPoints, 20);
    assert.equal(up384.upload.receipt.remainingPointsToday, 79);

    // 5. Verify plaintext ZIP is fail-closed rejected (HTTP 400) when privacyMode is omitted (legacy confidential)
    const badPlain = await fetchImpl("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teamToken}`,
      },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        board: "single_tt",
        team: "api-team",
        envelope: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12).toString("base64"),
          authTagBase64: Buffer.alloc(16).toString("base64"),
          ciphertextBase64: Buffer.from("PK\x03\x04plaintext-zip", "latin1").toString("base64"),
          ciphertextSha256: crypto
            .createHash("sha256")
            .update(Buffer.from("PK\x03\x04plaintext-zip", "latin1"))
            .digest("hex"),
        },
      }),
    });
    assert.equal(badPlain.status, 400);

    // 6. Verify daily 100-point quota enforces HTTP 429
    for (let i = 0; i < 3; i += 1) {
      const r = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        privacy: "confidential",
        endpoint: "https://api.arena.rekart.racing",
        board: "all_tt",
        team: "api-team",
        token: teamToken,
        expectedMeasurement: "a".repeat(64),
        rootKeyPath: rootPemPath,
        skipVerify: true,
        fetchImpl,
      });
      assert.equal(r.ok, true);
    }
    // Used so far: 1 + 20 + 60 = 81; next all_tt (20 pts) -> 101 > 100 -> 429!
    const overQuota = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "all_tt",
      team: "api-team",
      token: teamToken,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(overQuota.ok, false);
    assert.ok(overQuota.errors[0].message.includes("HTTP 429"));

    // 7. Verify receipt GET + rival 403 block + one-click team purge
    const subId = up256.upload.receipt.submissionId;
    const rivalGet = await fetchImpl(`https://api.arena.rekart.racing/v1/submissions/${subId}`, {
      headers: { Authorization: `Bearer ${rivalToken}` },
    });
    assert.equal(rivalGet.status, 403);

    const getRec = await fetchImpl(`https://api.arena.rekart.racing/v1/submissions/${subId}`, {
      headers: { Authorization: `Bearer ${teamToken}` },
    });
    assert.equal(getRec.status, 200);

    const rivalPurge = await fetchImpl("https://api.arena.rekart.racing/v1/teams/api-team/purge", {
      method: "POST",
      headers: { Authorization: `Bearer ${rivalToken}` },
    });
    assert.equal(rivalPurge.status, 403);

    const purgeRes = await fetchImpl("https://api.arena.rekart.racing/v1/teams/api-team/purge", {
      method: "POST",
      headers: { Authorization: `Bearer ${teamToken}` },
    });
    assert.equal(purgeRes.status, 200);
    const purgeBody = await purgeRes.json();
    assert.equal(purgeBody.purgedCount, 5);

    const afterPurge = await fetchImpl(`https://api.arena.rekart.racing/v1/submissions/${subId}`, {
      headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
    });
    assert.equal(afterPurge.status, 404);

    // 8. Verify UTC+8 date helper
    assert.equal(getUtc8DateKey(Date.parse("2026-12-09T17:00:00Z")), "2026-12-10");
    assert.equal(getUtc8DateKey(Date.parse("2026-12-09T15:59:59Z")), "2026-12-09");

    // 9. Unified team slug validation across HMAC tokens, upload, quota, and purge:
    //    dots/hyphens/underscores/uppercase up to 64 chars pass end-to-end; "..", leading "."/"-"/"_", > 64 chars rejected
    const slug64 = "T" + "a.b_c-d".repeat(9);
    assert.equal(slug64.length, 64);
    for (const dottedTeam of ["Team.Alpha_01-RC", slug64]) {
      assert.equal(isValidTeamSlug(dottedTeam), true);
      const dottedToken = await mintTeamApiToken({
        team: dottedTeam,
        secret: env.API_TOKEN_SIGNING_SECRET,
        expUnixSec: expFuture,
      });
      const dottedUp = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        privacy: "confidential",
        endpoint: "https://api.arena.rekart.racing",
        board: "single_tt",
        team: dottedTeam,
        token: dottedToken,
        expectedMeasurement: "a".repeat(64),
        rootKeyPath: rootPemPath,
        skipVerify: true,
        fetchImpl,
      });
      assert.equal(dottedUp.ok, true, `Dotted/64-char team "${dottedTeam}" upload failed: ${JSON.stringify(dottedUp.errors)}`);
      assert.equal(dottedUp.upload.receipt.team, dottedTeam.toLowerCase());

      const quotaRes = await fetchImpl(`https://api.arena.rekart.racing/v1/quota/${encodeURIComponent(dottedTeam)}`);
      assert.equal(quotaRes.status, 200);
      const quotaJson = await quotaRes.json();
      assert.equal(quotaJson.team, dottedTeam.toLowerCase());
      assert.equal(quotaJson.used, BOARD_COSTS.single_tt);

      const purgeDotted = await fetchImpl(
        `https://api.arena.rekart.racing/v1/teams/${encodeURIComponent(dottedTeam)}/purge`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${dottedToken}` },
        }
      );
      assert.equal(purgeDotted.status, 200);
      const purgeDottedJson = await purgeDotted.json();
      assert.equal(purgeDottedJson.purgedCount, 1);
    }

    for (const badSlug of ["team..bad", ".leading-dot", "-leading-dash", "_leading-under", `${slug64}x`]) {
      assert.equal(isValidTeamSlug(badSlug), false);
      await assert.rejects(
        () =>
          mintTeamApiToken({
            team: badSlug,
            secret: env.API_TOKEN_SIGNING_SECRET,
            expUnixSec: expFuture,
          }),
        /Invalid team slug/i
      );
      const badQuota = await fetchImpl(`https://api.arena.rekart.racing/v1/quota/${encodeURIComponent(badSlug)}`);
      assert.equal(badQuota.status, 400, `Expected 400 for quota/${badSlug}`);

      const badPurge = await fetchImpl(
        `https://api.arena.rekart.racing/v1/teams/${encodeURIComponent(badSlug)}/purge`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
        }
      );
      assert.equal(badPurge.status, 400, `Expected 400 for purge/${badSlug}`);

      const badSubmit = await submitSubmission({
        inputPath: RULE_BOT_DIR,
        privacy: "confidential",
        endpoint: "https://api.arena.rekart.racing",
        board: "single_tt",
        team: badSlug,
        token: env.API_ADMIN_TOKEN,
        expectedMeasurement: "a".repeat(64),
        rootKeyPath: rootPemPath,
        skipVerify: true,
        fetchImpl,
      });
      assert.equal(badSubmit.ok, false, `Expected rejection for submit with team="${badSlug}"`);
      assert.ok(badSubmit.errors[0].message.includes("HTTP 400"));
    }

    // 10. GitHub OAuth Web Flow + Anonymous Registration + Self-Service Upload Token
    const oauthEnv = {
      ...env,
      GITHUB_OAUTH_CLIENT_ID: "Ov23liTestClientId123",
      GITHUB_OAUTH_CLIENT_SECRET: "test-gh-client-secret-abcdef123456",
      PORTAL_BASE_URL: "https://arena.rekart.racing",
    };
    const mockGitHubFetch = async (urlStr, init = {}) => {
      const u = String(urlStr);
      if (u === "https://github.com/login/oauth/access_token") {
        const body = JSON.parse(init.body || "{}");
        if (body.code === "web_code_alice") {
          return new Response(JSON.stringify({ access_token: "gho_alice_tok" }), { status: 200 });
        }
        if (body.device_code === "dev_code_pending") {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
        }
        if (body.device_code === "dev_code_bob") {
          return new Response(JSON.stringify({ access_token: "gho_bob_tok" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 });
      }
      if (u === "https://github.com/login/device/code") {
        return new Response(
          JSON.stringify({
            device_code: "dev_code_bob",
            user_code: "WDJB-MJHT",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
          }),
          { status: 200 }
        );
      }
      if (u === "https://api.github.com/user") {
        const auth = String((init.headers && init.headers.Authorization) || "");
        if (auth === "Bearer gho_alice_tok") {
          return new Response(
            JSON.stringify({ id: 551001, login: "secret-alice-gh-login", email: "alice@example.com" }),
            { status: 200 }
          );
        }
        if (auth === "Bearer gho_bob_tok") {
          return new Response(
            JSON.stringify({ id: 552002, login: "secret-bob-gh-login", email: "bob@example.com" }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      throw new Error(`Unexpected external fetch URL: ${u}`);
    };
    const oauthApi = (urlStr, init = {}) =>
      handleArenaApiRequest(new Request(urlStr, init), oauthEnv, null, mockGitHubFetch);

    // Health reports oauthConfigured & deviceFlowConfigured
    const hOauth = await (await oauthApi("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(hOauth.oauthConfigured, true);
    assert.equal(hOauth.deviceFlowConfigured, true);

    // Open redirect rejected: evil return_to falls back to arena.rekart.racing
    const startEvil = await oauthApi(
      "https://api.arena.rekart.racing/v1/auth/github/start?return_to=https://evil.example/steal"
    );
    assert.equal(startEvil.status, 302);
    const evilLoc = new URL(startEvil.headers.get("Location"));
    assert.equal(evilLoc.origin, "https://github.com");
    assert.equal(evilLoc.searchParams.get("client_id"), oauthEnv.GITHUB_OAUTH_CLIENT_ID);
    const state1 = evilLoc.searchParams.get("state");
    assert.ok(state1 && state1.length >= 32);

    // Callback exchanges code -> single-use auth_code -> redirects to safe portal origin
    const cbRes = await oauthApi(
      `https://api.arena.rekart.racing/v1/auth/github/callback?code=web_code_alice&state=${encodeURIComponent(state1)}`
    );
    assert.equal(cbRes.status, 302);
    const cbLoc = new URL(cbRes.headers.get("Location"));
    assert.equal(cbLoc.origin, "https://arena.rekart.racing");
    assert.equal(cbLoc.hash, "#/leaderboard");
    const authCode = cbLoc.searchParams.get("auth_code");
    assert.ok(authCode && authCode.length >= 32);

    // Exchange single-use auth_code -> stateless sessionToken (reusing auth_code fails 401)
    const sessRes = await oauthApi("https://api.arena.rekart.racing/v1/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: authCode }),
    });
    assert.equal(sessRes.status, 200);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.ok, true);
    assert.ok(sessJson.sessionToken.startsWith("rekart_sess_v1."));
    assert.equal(SESSION_TTL_SECONDS, 30 * 24 * 3600);
    const sessExpMs = Date.parse(sessJson.expiresAt);
    const ttlDeltaMs = sessExpMs - Date.now();
    assert.ok(
      ttlDeltaMs > (SESSION_TTL_SECONDS - 60) * 1000 && ttlDeltaMs <= (SESSION_TTL_SECONDS + 60) * 1000,
      `OAuth sessionToken must default to 30-day TTL (got delta=${ttlDeltaMs}ms)`
    );

    // Session stays valid 29 days later and expires with 401 SESSION_EXPIRED after 30 days
    const meDay29 = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/auth/me", {
        headers: { Authorization: `Bearer ${sessJson.sessionToken}` },
      }),
      oauthEnv,
      sessExpMs - 24 * 3600 * 1000
    );
    assert.equal(meDay29.status, 200);
    const meDay31 = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/auth/me", {
        headers: { Authorization: `Bearer ${sessJson.sessionToken}` },
      }),
      oauthEnv,
      sessExpMs + 1000
    );
    assert.equal(meDay31.status, 401);
    assert.equal((await meDay31.json()).code, "SESSION_EXPIRED");
    assert.equal(JSON.stringify(sessJson).includes("secret-alice-gh-login"), false);

    const sessReplay = await oauthApi("https://api.arena.rekart.racing/v1/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: authCode }),
    });
    assert.equal(sessReplay.status, 401);

    // Register team via sessionToken -> returns 201 + live upload apiToken
    const regAlice = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessJson.sessionToken}`,
      },
      body: JSON.stringify({ team: "Apex-OAuth.01", bio: "Local PPO bot", rulesAccepted: true }),
    });
    assert.equal(regAlice.status, 201);
    const regAliceJson = await regAlice.json();
    assert.equal(regAliceJson.ok, true);
    assert.equal(regAliceJson.action, "registered");
    assert.equal(regAliceJson.team.teamSlug, "Apex-OAuth.01");
    assert.ok(regAliceJson.apiToken.startsWith("rekart_v1.apex-oauth.01."));

    // Public GET /v1/teams exposes teamSlug/bio ONLY — zero ownerHash or GitHub username
    const teamsRes = await oauthApi("https://api.arena.rekart.racing/v1/teams");
    assert.equal(teamsRes.status, 200);
    const teamsJson = await teamsRes.json();
    assert.equal(teamsJson.count, 1);
    assert.equal(teamsJson.teams[0].teamSlug, "Apex-OAuth.01");
    assert.equal("ownerHash" in teamsJson.teams[0], false);
    assert.equal(JSON.stringify(teamsJson).includes("secret-alice-gh-login"), false);
    // KV itself must NEVER store GitHub username or access token
    for (const val of kv._map.values()) {
      assert.equal(String(val).includes("secret-alice-gh-login"), false);
      assert.equal(String(val).includes("gho_alice_tok"), false);
    }

    // Minted upload apiToken immediately works for encrypted POST /v1/submissions!
    const liveSelfSubmit = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "Apex-OAuth.01",
      token: regAliceJson.apiToken,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl: oauthApi,
    });
    assert.equal(liveSelfSubmit.ok, true, JSON.stringify(liveSelfSubmit.errors));
    assert.equal(liveSelfSubmit.upload.status, 201);

    // 11. GitHub Device Flow (CLI) + Duplicate Slug 409 + 3-Team Limit 403 + Token Re-Issue
    const devStart = await oauthApi("https://api.arena.rekart.racing/v1/auth/github/device/start", {
      method: "POST",
    });
    assert.equal(devStart.status, 200);
    const devStartJson = await devStart.json();
    assert.equal(devStartJson.userCode, "WDJB-MJHT");
    assert.equal(devStartJson.verificationUri, "https://github.com/login/device");

    const devPending = await oauthApi("https://api.arena.rekart.racing/v1/auth/github/device/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: "dev_code_pending" }),
    });
    assert.equal(devPending.status, 202);
    assert.equal((await devPending.json()).pending, true);

    const devOk = await oauthApi("https://api.arena.rekart.racing/v1/auth/github/device/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: "dev_code_bob" }),
    });
    assert.equal(devOk.status, 200);
    const bobSess = await devOk.json();
    assert.ok(bobSess.sessionToken.startsWith("rekart_sess_v1."));

    // Bob cannot steal Alice's slug (case-insensitive 409) or mint Alice's token (403)
    const bobSteal = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bobSess.sessionToken}`,
      },
      body: JSON.stringify({ team: "apex-oauth.01", rulesAccepted: true }),
    });
    assert.equal(bobSteal.status, 409);

    const bobStealTok = await oauthApi("https://api.arena.rekart.racing/v1/teams/Apex-OAuth.01/token", {
      method: "POST",
      headers: { Authorization: `Bearer ${bobSess.sessionToken}` },
    });
    assert.equal(bobStealTok.status, 403);

    // Bob registers 3 teams, 4th rejected (403), updating existing succeeds (200), re-issuing token succeeds (200)
    for (const s of ["bob-1", "bob-2", "bob-3"]) {
      const r = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobSess.sessionToken}` },
        body: JSON.stringify({ team: s, rulesAccepted: true }),
      });
      assert.equal(r.status, 201);
    }
    const bob4th = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobSess.sessionToken}` },
      body: JSON.stringify({ team: "bob-4", rulesAccepted: true }),
    });
    assert.equal(bob4th.status, 403);

    const bobUpd = await oauthApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobSess.sessionToken}` },
      body: JSON.stringify({ team: "bob-1", bio: "v2 RL", rulesAccepted: true }),
    });
    assert.equal(bobUpd.status, 200);
    assert.equal((await bobUpd.json()).action, "updated");

    const bobTok = await oauthApi("https://api.arena.rekart.racing/v1/teams/bob-1/token", {
      method: "POST",
      headers: { Authorization: `Bearer ${bobSess.sessionToken}` },
    });
    assert.equal(bobTok.status, 200);
    assert.ok((await bobTok.json()).apiToken.startsWith("rekart_v1.bob-1."));

    // 10. Boards (weekly_tt=2, hard_tt=5, popular_tt=5, battle_hard=5, battle_popular=5 permanent retention) + single_tt custom trackId
    assert.equal(BOARD_COSTS.weekly_tt, 2);
    assert.equal(BOARD_COSTS.hard_tt, 5);
    assert.equal(BOARD_COSTS.popular_tt, 5);
    assert.equal(BOARD_COSTS.battle_hard, 5);
    assert.equal(BOARD_COSTS.battle_popular, 5);
    const freshTeamToken = await mintTeamApiToken({
      team: "board-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });
    const upSingleCustom = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      trackId: "forest_R02",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_single_custom",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upSingleCustom.ok, true, JSON.stringify(upSingleCustom.errors));
    assert.equal(upSingleCustom.upload.receipt.trackId, "forest_R02");
    assert.equal(upSingleCustom.upload.receipt.costPoints, 1);

    const upWeekly = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "weekly_tt",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_weekly_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upWeekly.ok, true, JSON.stringify(upWeekly.errors));
    assert.equal(upWeekly.upload.receipt.costPoints, 2);

    const upBattleHard = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "battle_hard",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_battle_hard_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upBattleHard.ok, true, JSON.stringify(upBattleHard.errors));
    assert.equal(upBattleHard.upload.receipt.costPoints, 5);
    assert.equal(upBattleHard.upload.receipt.retentionPolicy, "permanent_until_purge");
    assert.equal(upBattleHard.upload.receipt.qualifierRequired, true);
    assert.equal(upBattleHard.upload.receipt.status, "queued_qualifier_tt");

    const upPopularTt = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "popular_tt",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_popular_tt_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upPopularTt.ok, true, JSON.stringify(upPopularTt.errors));
    assert.equal(upPopularTt.upload.receipt.costPoints, 5);

    const upBattlePopular = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "battle_popular",
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_battle_popular_001",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(upBattlePopular.ok, true, JSON.stringify(upBattlePopular.errors));
    assert.equal(upBattlePopular.upload.receipt.costPoints, 5);
    assert.equal(upBattlePopular.upload.receipt.retentionPolicy, "permanent_until_purge");
    assert.equal(upBattlePopular.upload.receipt.qualifierRequired, true);
    assert.equal(upBattlePopular.upload.receipt.status, "queued_qualifier_tt");

    const excludedTrackId = ["trans", "Former", "_R01"].join("");
    const badTrackRes = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      trackId: excludedTrackId,
      team: "board-team",
      token: freshTeamToken,
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "cli_nonce_bad_track",
      rootKeyPath: rootPemPath,
      skipVerify: true,
      fetchImpl,
    });
    assert.equal(badTrackRes.ok, false, "excluded crossover trackId must fail closed");

    // 12. Email OTP (Resend) + Cloudflare Turnstile + Canonical Anti-Abuse + Zero PII in KV
    assert.equal(canonicalizeEmail("R.a.c.e.r+bot1@googlemail.com").canonicalEmail, "racer@gmail.com");
    assert.equal(canonicalizeEmail("racer@gmail.com").canonicalEmail, "racer@gmail.com");
    assert.equal(canonicalizeEmail("user+tag@qq.com").canonicalEmail, "user@qq.com");
    assert.equal(canonicalizeEmail("test@10minutemail.com").code, "DISPOSABLE_EMAIL_REJECTED");
    assert.equal(canonicalizeEmail("x@sub.guerrillamail.com").code, "DISPOSABLE_EMAIL_REJECTED");
    assert.equal(canonicalizeEmail("bad\r\n@gmail.com").code, "INVALID_EMAIL");

    const sentEmails = [];
    const mockEmailUpstreamFetch = async (url, init = {}) => {
      const u = String(url);
      if (u === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        const bodyStr = String(init.body || "");
        const params = new URLSearchParams(bodyStr);
        const ok = params.get("response") === "ts_valid_token" && params.get("secret") === "ts_secret_test";
        return new Response(JSON.stringify({ success: ok }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u === "https://api.resend.com/emails") {
        assert.equal(init.headers && init.headers.Authorization, "Bearer re_test_key_123");
        const payload = JSON.parse(String(init.body || "{}"));
        sentEmails.push(payload);
        return new Response(JSON.stringify({ id: `email_${sentEmails.length}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected upstream URL: ${u}`);
    };

    const emailEnv = {
      ...env,
      RESEND_API_KEY: "re_test_key_123",
      EMAIL_FROM: "ReKart Arena <noreply@rekart.racing>",
      TURNSTILE_SITE_KEY: "0x4AAAAAAA_site_key_demo",
      TURNSTILE_SECRET_KEY: "ts_secret_test",
    };
    let emailNowMs = Date.parse("2026-12-09T12:00:00+08:00");
    const emailApi = (url, init = {}) =>
      handleArenaApiRequest(new Request(url, init), emailEnv, emailNowMs, mockEmailUpstreamFetch);

    const authCfgRes = await emailApi("https://api.arena.rekart.racing/v1/auth/config");
    assert.equal(authCfgRes.status, 200);
    const authCfg = await authCfgRes.json();
    assert.equal(authCfg.emailOtpEnabled, true);
    assert.equal(authCfg.turnstileRequired, true);
    assert.equal(authCfg.turnstileSiteKey, "0x4AAAAAAA_site_key_demo");

    // Turnstile fail-closed: missing -> 400, bad -> 403
    const tsMissing = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "R.a.c.e.r+test@gmail.com" }),
    });
    assert.equal(tsMissing.status, 400);
    assert.equal((await tsMissing.json()).code, "TURNSTILE_REQUIRED");

    const tsBad = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "R.a.c.e.r+test@gmail.com", turnstileToken: "ts_fake" }),
    });
    assert.equal(tsBad.status, 403);
    assert.equal((await tsBad.json()).code, "TURNSTILE_FAILED");

    // Disposable email rejected before sending
    const dispRes = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "spam@mailinator.com", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(dispRes.status, 400);
    assert.equal((await dispRes.json()).code, "DISPOSABLE_EMAIL_REJECTED");
    assert.equal(sentEmails.length, 0);

    // Valid Email OTP dispatch via Resend
    const otpStart = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "R.a.c.e.r+test@gmail.com", locale: "zh", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(otpStart.status, 200);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].from, "ReKart Arena <noreply@rekart.racing>");
    assert.deepEqual(sentEmails[0].to, ["R.a.c.e.r+test@gmail.com"]);
    const codeMatch = String(sentEmails[0].text || "").match(/\b(\d{6})\b/);
    assert.ok(codeMatch, "Resend email text must contain 6-digit OTP");
    const otpCode1 = codeMatch[1];

    // ZERO plaintext email & ZERO plaintext OTP in KV!
    for (const [k, v] of kv._map.entries()) {
      assert.equal(String(k).toLowerCase().includes("racer"), false, `KV key leaked email: ${k}`);
      assert.equal(String(v).toLowerCase().includes("racer"), false, `KV value leaked email: ${k}`);
      assert.equal(String(v).includes(otpCode1), false, `KV value leaked plaintext OTP: ${k}`);
    }

    // 60s cooldown enforced even on canonical alias variant
    const cdRes = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "racer@googlemail.com", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(cdRes.status, 429);
    assert.equal((await cdRes.json()).code, "OTP_COOLDOWN");

    // Wrong OTP -> 401 with attemptsRemaining
    const wrongOtp = otpCode1 === "000000" ? "111111" : "000000";
    const badVerify = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "racer@gmail.com", code: wrongOtp }),
    });
    assert.equal(badVerify.status, 401);
    const badVerifyJson = await badVerify.json();
    assert.equal(badVerifyJson.code, "OTP_INVALID");
    assert.equal(badVerifyJson.attemptsRemaining, 4);

    // Correct OTP succeeds -> standard sessionToken, single-use replay fails 401
    const okVerify = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "racer@gmail.com", code: otpCode1 }),
    });
    assert.equal(okVerify.status, 200);
    const okVerifyJson = await okVerify.json();
    assert.equal(okVerifyJson.ok, true);
    assert.equal(okVerifyJson.authMethod, "email");
    assert.ok(okVerifyJson.sessionToken.startsWith("rekart_sess_v1."));
    assert.equal(
      okVerifyJson.expiresAt,
      new Date((Math.floor(emailNowMs / 1000) + SESSION_TTL_SECONDS) * 1000).toISOString(),
      "Email OTP sessionToken must default to 30-day TTL"
    );

    const replayVerify = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "racer@gmail.com", code: otpCode1 }),
    });
    assert.equal(replayVerify.status, 401);
    assert.equal((await replayVerify.json()).code, "OTP_EXPIRED");

    // Register team via Email OTP session -> zero email in public registry
    const emailTeamReg = await emailApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${okVerifyJson.sessionToken}`,
      },
      body: JSON.stringify({ team: "email-racer-01", bio: "No GitHub needed", rulesAccepted: true }),
    });
    assert.equal(emailTeamReg.status, 201);
    const emailTeamJson = await emailTeamReg.json();
    assert.equal(emailTeamJson.team.entryType, "model");
    assert.ok(emailTeamJson.apiToken.startsWith("rekart_v1.email-racer-01."));

    // Division selection & Human registration validation (required skillLevel, optional bio, zero upload token)
    const badEntryType = await emailApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${okVerifyJson.sessionToken}` },
      body: JSON.stringify({ team: "bad-div-01", entryType: "robot", rulesAccepted: true }),
    });
    assert.equal(badEntryType.status, 400);
    assert.equal((await badEntryType.json()).code, "INVALID_ENTRY_TYPE");

    const missingHumanSkill = await emailApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${okVerifyJson.sessionToken}` },
      body: JSON.stringify({ team: "HumanRacer01", entryType: "human", rulesAccepted: true }),
    });
    assert.equal(missingHumanSkill.status, 400);
    assert.equal((await missingHumanSkill.json()).code, "INVALID_SKILL_LEVEL");

    const humanReg = await emailApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${okVerifyJson.sessionToken}` },
      body: JSON.stringify({
        team: "HumanRacer01",
        entryType: "human",
        skillLevel: "pro",
        bio: "Speed main since 2007",
        rulesAccepted: true,
      }),
    });
    assert.equal(humanReg.status, 201);
    const humanRegJson = await humanReg.json();
    assert.equal(humanRegJson.team.entryType, "human");
    assert.equal(humanRegJson.team.skillLevel, "pro");
    assert.equal(humanRegJson.team.bio, "Speed main since 2007");
    assert.equal(humanRegJson.apiToken, null);

    const humanTokenErr = await emailApi("https://api.arena.rekart.racing/v1/teams/HumanRacer01/token", {
      method: "POST",
      headers: { Authorization: `Bearer ${okVerifyJson.sessionToken}` },
    });
    assert.equal(humanTokenErr.status, 400);
    assert.equal((await humanTokenErr.json()).code, "HUMAN_ENTRY_NO_UPLOAD_TOKEN");

    // Existing team record stored without entryType defaults cleanly to entryType: "model" in GET /v1/teams
    const rawEmailTeamsDoc = JSON.parse(kv._map.get("registry:teams:v1"));
    const legacyTeamIdx = rawEmailTeamsDoc.teams.findIndex((t) => t.teamSlug === "email-racer-01");
    assert.ok(legacyTeamIdx >= 0);
    delete rawEmailTeamsDoc.teams[legacyTeamIdx].entryType;
    kv._map.set("registry:teams:v1", JSON.stringify(rawEmailTeamsDoc));
    const publicEmailTeams = await (await emailApi("https://api.arena.rekart.racing/v1/teams")).json();
    const pubEmailModel = publicEmailTeams.teams.find((t) => t.teamSlug === "email-racer-01");
    const pubHuman = publicEmailTeams.teams.find((t) => t.teamSlug === "HumanRacer01");
    assert.equal(pubEmailModel.entryType, "model");
    assert.equal(pubHuman.entryType, "human");
    assert.equal(pubHuman.skillLevel, "pro");

    // Updating a human entry preserves human division & updates skillLevel/optional bio
    const humanUpdate = await emailApi("https://api.arena.rekart.racing/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${okVerifyJson.sessionToken}` },
      body: JSON.stringify({
        team: "HumanRacer01",
        entryType: "human",
        skillLevel: "veteran",
        bio: "",
        rulesAccepted: true,
      }),
    });
    assert.equal(humanUpdate.status, 200);
    const humanUpdateJson = await humanUpdate.json();
    assert.equal(humanUpdateJson.team.entryType, "human");
    assert.equal(humanUpdateJson.team.skillLevel, "veteran");
    assert.equal(humanUpdateJson.team.bio, "");
    assert.equal(humanUpdateJson.apiToken, null);

    // Advance clock past 60s cooldown, verify alias maps to SAME ownerHash and sees email-racer-01 + lockout on 5 failures
    emailNowMs += 65_000;
    const otpStart2 = await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "r.a.c.e.r+second@googlemail.com", locale: "en", turnstileToken: "ts_valid_token" }),
    });
    assert.equal(otpStart2.status, 200);
    const otpCode2 = String(sentEmails[1].text || "").match(/\b(\d{6})\b/)[1];
    const okVerify2 = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "r.a.c.e.r+second@googlemail.com", code: otpCode2 }),
    });
    assert.equal(okVerify2.status, 200);
    const okVerify2Json = await okVerify2.json();
    assert.ok(
      okVerify2Json.teams.some((t) => t.teamSlug === "email-racer-01"),
      "Canonical Gmail alias must map to the exact same anonymous ownerHash"
    );

    // 5 failed attempts lock out and delete OTP
    emailNowMs += 65_000;
    await emailApi("https://api.arena.rekart.racing/v1/auth/email/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ email: "lockout@example.org", locale: "ko", turnstileToken: "ts_valid_token" }),
    });
    const otpCode3 = String(sentEmails[2].text || "").match(/\b(\d{6})\b/)[1];
    const wrong3 = otpCode3 === "999999" ? "888888" : "999999";
    for (let i = 0; i < 4; i += 1) {
      const r = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "lockout@example.org", code: wrong3 }),
      });
      assert.equal(r.status, 401);
    }
    const r5 = await emailApi("https://api.arena.rekart.racing/v1/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "lockout@example.org", code: wrong3 }),
    });
    assert.equal(r5.status, 429);
    assert.equal((await r5.json()).code, "OTP_TOO_MANY_ATTEMPTS");

    // 13. Pure-JS streaming SHA-256 parity against Node crypto (empty, boundary blocks, 9 MiB multi-chunk)
    for (const sample of [
      Buffer.alloc(0),
      Buffer.from("abc"),
      Buffer.alloc(55, 0x61),
      Buffer.alloc(56, 0x62),
      Buffer.alloc(64, 0x63),
      Buffer.alloc(128, 0x64),
    ]) {
      const expected = crypto.createHash("sha256").update(sample).digest("hex");
      const h = createStreamingSha256();
      await h.update(sample.subarray(0, Math.floor(sample.length / 2)));
      await h.update(sample.subarray(Math.floor(sample.length / 2)));
      assert.equal(await h.digestHex(), expected, `streaming SHA-256 mismatch for len=${sample.length}`);
    }

    // 14. AWS SigV4 R2 Presigned PUT URL structure, content-length binding & independent HMAC vector verification
    const sampleSha = crypto.createHash("sha256").update(Buffer.from("ciphertext-sample")).digest("hex");
    const sigRes = await createR2PresignedPutUrl({
      accountId: "acct1234567890",
      bucketName: "rekart-arena-ciphertexts",
      objectKey: "cipher/sub_20261210_deadbeef/payload.bin",
      accessKeyId: "AKIA_TEST_KEY",
      secretAccessKey: "SECRET_TEST_KEY_0123456789",
      contentLength: 17,
      sha256HexDigest: sampleSha,
      expiresSec: 900,
      nowMs: Date.parse("2026-12-10T09:00:00Z"),
    });
    const sigUrl = new URL(sigRes.putUrl);
    assert.equal(sigUrl.hostname, "acct1234567890.r2.cloudflarestorage.com");
    assert.equal(sigUrl.pathname, "/rekart-arena-ciphertexts/cipher/sub_20261210_deadbeef/payload.bin");
    assert.equal(sigUrl.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.equal(sigUrl.searchParams.get("X-Amz-Date"), "20261210T090000Z");
    assert.equal(sigUrl.searchParams.get("X-Amz-Expires"), "900");
    assert.equal(sigUrl.searchParams.get("X-Amz-SignedHeaders"), "content-length;content-type;host;x-amz-checksum-sha256");
    assert.equal(sigRes.putHeaders["Content-Type"], "application/octet-stream");
    assert.equal(sigRes.putHeaders["Content-Length"], "17");
    assert.equal(sigRes.putHeaders["x-amz-checksum-sha256"], Buffer.from(sampleSha, "hex").toString("base64"));
    // Independently recompute SigV4 via node:crypto HMAC-SHA256 to prove bit-exact spec conformance
    const indepCanQuery =
      "X-Amz-Algorithm=AWS4-HMAC-SHA256" +
      "&X-Amz-Credential=" + encodeURIComponent("AKIA_TEST_KEY/20261210/auto/s3/aws4_request") +
      "&X-Amz-Date=20261210T090000Z" +
      "&X-Amz-Expires=900" +
      "&X-Amz-SignedHeaders=" + encodeURIComponent("content-length;content-type;host;x-amz-checksum-sha256");
    const indepCanReq = [
      "PUT",
      "/rekart-arena-ciphertexts/cipher/sub_20261210_deadbeef/payload.bin",
      indepCanQuery,
      `content-length:17\ncontent-type:application/octet-stream\nhost:acct1234567890.r2.cloudflarestorage.com\nx-amz-checksum-sha256:${Buffer.from(sampleSha, "hex").toString("base64")}\n`,
      "content-length;content-type;host;x-amz-checksum-sha256",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const indepSts = [
      "AWS4-HMAC-SHA256",
      "20261210T090000Z",
      "20261210/auto/s3/aws4_request",
      crypto.createHash("sha256").update(indepCanReq).digest("hex"),
    ].join("\n");
    const hMac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
    const expectedSig = crypto
      .createHmac("sha256", hMac(hMac(hMac(hMac("AWS4SECRET_TEST_KEY_0123456789", "20261210"), "auto"), "s3"), "aws4_request"))
      .update(indepSts)
      .digest("hex");
    assert.equal(sigUrl.searchParams.get("X-Amz-Signature"), expectedSig, "AWS SigV4 signature mismatch");

    // 15. Legacy JSON POST /v1/submissions hard-capped at 4 MiB ciphertext -> 413 USE_BINARY_UPLOAD
    const binTeamToken = await mintTeamApiToken({
      team: "large-pkg-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });
    const overJsonBytes = new Uint8Array(MAX_JSON_CIPHERTEXT_BYTES + 1024);
    overJsonBytes[0] = 0xab; // non-ZIP ciphertext
    const overJsonRes = await fetchImpl("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${binTeamToken}`,
      },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        board: "single_tt",
        team: "large-pkg-team",
        envelope: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          ciphertextBase64: Buffer.from(overJsonBytes).toString("base64"),
          ciphertextSha256: crypto.createHash("sha256").update(overJsonBytes).digest("hex"),
        },
      }),
    });
    assert.equal(overJsonRes.status, 413);
    assert.equal((await overJsonRes.json()).code, "USE_BINARY_UPLOAD");

    // 16. Mode 1 (kv_binary — works without R2): 12 MiB real TEE-encrypted submission (3 x 4 MiB binary chunks)
    //     + full streaming SHA-256 + TEE enclave binary decryption roundtrip (zero base64!) + purge
    const realEnclave = createTeeEnclave({
      measurementSha256: "a".repeat(64),
      launchMeasurementSha384: "b".repeat(96),
    });
    const realAtt = realEnclave.getAttestationReport({ nonce: "bin_roundtrip_nonce_01" });
    const fakeZip12M = Buffer.alloc(12 * 1024 * 1024 + 321, 0x5a);
    fakeZip12M[0] = 0x50; fakeZip12M[1] = 0x4b; fakeZip12M[2] = 0x03; fakeZip12M[3] = 0x04;
    const enc12M = encryptSubmissionForTee(fakeZip12M, realAtt, {
      expectedMeasurement: "a".repeat(64),
      expectedNonce: "bin_roundtrip_nonce_01",
      trustedRootPublicKeyPem: realEnclave.rootPublicKeyPem,
    });
    assert.equal(enc12M.ok, true, `encrypt 12 MiB failed: ${JSON.stringify(enc12M.errors)}`);

    const kvBinKv = createMemoryKv();
    const kvBinEnv = makeMockEnv(kvBinKv);
    const kvBinFetch = makeFetchAdapter(kvBinEnv);
    const kvBinHealth = await (await kvBinFetch("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(kvBinHealth.r2Connected, false);
    assert.equal(kvBinHealth.binaryUploadMode, "kv_binary");
    assert.equal(kvBinHealth.limits.maxJsonCiphertextBytes, MAX_JSON_CIPHERTEXT_BYTES);
    assert.equal(kvBinHealth.limits.binaryChunkBytes, KV_BINARY_CHUNK_BYTES);

    // Auto-selects binary upload because 12 MiB > 4 MiB JSON fast-path cap!
    const upKvBin = await uploadEncryptedEnvelope("https://api.arena.rekart.racing", enc12M.envelope, {
      board: "classic_tt",
      team: "large-pkg-team",
      token: binTeamToken,
      fetchImpl: kvBinFetch,
    });
    assert.equal(upKvBin.status, 201);
    assert.equal(upKvBin.uploadMode, "kv_binary");
    assert.equal(upKvBin.partCount, 2); // ceil((12 MiB + 321 B) / 8 MiB) = 2 parts
    assert.equal(upKvBin.receipt.storageBackend, "kv-binary");
    assert.equal(upKvBin.receipt.sha256VerificationMode, "full_digest");
    assert.equal(upKvBin.receipt.ciphertextBytes, enc12M.envelope.ciphertextBytes);

    // Reassemble raw binary KV chunks + header and decrypt directly in TEE Enclave RAM (ZERO Base64!)
    const subIdKvBin = upKvBin.receipt.submissionId;
    const storedHdr = JSON.parse(await kvBinKv.get(`cipher_hdr:${subIdKvBin}`));
    const reassembled = Buffer.concat(
      await Promise.all(
        Array.from({ length: upKvBin.partCount }, async (_, idx) =>
          Buffer.from(await kvBinKv.get(`cipher_bin:${subIdKvBin}:${idx}`, "arrayBuffer"))
        )
      )
    );
    assert.equal(reassembled.byteLength, fakeZip12M.byteLength);
    const decHandle = realEnclave.decryptSubmissionInMemory({
      ...storedHdr,
      ciphertextBuffer: reassembled,
    });
    assert.equal(Buffer.compare(decHandle.plaintextBuffer, fakeZip12M), 0, "TEE binary roundtrip mismatch");
    decHandle.zeroize();

    // Negative checks on binary upload protocol: plaintext ZIP in part 0, bad chunk SHA, missing part, abort, purge
    const plainZipBuf = Buffer.alloc(64 * 1024, 0x41);
    plainZipBuf[0] = 0x50; plainZipBuf[1] = 0x4b; plainZipBuf[2] = 0x03; plainZipBuf[3] = 0x04;
    const plainSha = crypto.createHash("sha256").update(plainZipBuf).digest("hex");
    const badInitRes = await kvBinFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${binTeamToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "single_tt",
        team: "large-pkg-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          ciphertextBytes: plainZipBuf.byteLength,
          ciphertextSha256: plainSha,
        },
      }),
    });
    assert.equal(badInitRes.status, 201);
    const badInit = await badInitRes.json();
    const plainPartRes = await kvBinFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${badInit.uploadId}/parts/0`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${binTeamToken}`,
        "Content-Type": "application/octet-stream",
        "X-Chunk-Sha256": plainSha,
      },
      body: plainZipBuf,
    });
    assert.equal(plainPartRes.status, 400);
    assert.equal((await plainPartRes.json()).code, "PLAINTEXT_REJECTED");

    // Incomplete upload cannot complete
    const incComp = await kvBinFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${badInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(incComp.status, 400);
    assert.equal((await incComp.json()).code, "UPLOAD_INCOMPLETE");

    // Abort cleans up session
    const abortRes = await kvBinFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${badInit.uploadId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(abortRes.status, 200);
    assert.equal(kvBinKv._map.has(`upload:${badInit.uploadId}`), false);

    // Concurrent multi-part upload (Promise.all) succeeds with zero race conditions!
    const concPayload = Buffer.alloc(KV_BINARY_CHUNK_BYTES * 2 + 123, 0x99);
    const concSha = crypto.createHash("sha256").update(concPayload).digest("hex");
    const concInitRes = await kvBinFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${binTeamToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "single_tt",
        team: "large-pkg-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 3).toString("base64"),
          authTagBase64: Buffer.alloc(16, 4).toString("base64"),
          ciphertextBytes: concPayload.byteLength,
          ciphertextSha256: concSha,
        },
      }),
    });
    assert.equal(concInitRes.status, 201);
    const concInit = await concInitRes.json();
    assert.equal(concInit.partCount, 3);
    const partResList = await Promise.all(
      [0, 1, 2].map((idx) => {
        const chunk = concPayload.subarray(
          idx * KV_BINARY_CHUNK_BYTES,
          Math.min(concPayload.byteLength, (idx + 1) * KV_BINARY_CHUNK_BYTES)
        );
        return kvBinFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${concInit.uploadId}/parts/${idx}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${binTeamToken}`,
            "Content-Type": "application/octet-stream",
            "X-Chunk-Sha256": crypto.createHash("sha256").update(chunk).digest("hex"),
          },
          body: chunk,
        });
      })
    );
    for (const pr of partResList) assert.equal(pr.status, 200);
    const concComp = await kvBinFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${concInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(concComp.status, 201);
    // Replay of /complete MUST fail (404)
    const concReplay = await kvBinFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${concInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(concReplay.status, 404);

    // Purge wipes ALL KV binary chunks + headers + metadata
    const purgeKvBin = await kvBinFetch("https://api.arena.rekart.racing/v1/teams/large-pkg-team/purge", {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(purgeKvBin.status, 200);
    assert.equal((await purgeKvBin.json()).purgedCount, 2);
    for (const k of kvBinKv._map.keys()) {
      assert.equal(k.startsWith("cipher_bin:"), false, `Unpurged binary KV chunk: ${k}`);
      assert.equal(k.startsWith("cipher_hdr:"), false, `Unpurged cipher header: ${k}`);
    }

    // 17. Mode 2 (r2_multipart — R2 binding only, 8 MiB parts): 18 MiB upload + streaming full SHA-256 + delete
    const r2MpuKv = createMemoryKv();
    const r2MpuBucket = createMemoryR2();
    const r2MpuEnv = {
      ...makeMockEnv(r2MpuKv),
      ARENA_R2: r2MpuBucket,
      VERIFY_MULTIPART_FULL_SHA256: "1",
    };
    const r2MpuFetch = makeFetchAdapter(r2MpuEnv);
    const r2MpuHealth = await (await r2MpuFetch("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(r2MpuHealth.r2Connected, true);
    assert.equal(r2MpuHealth.binaryUploadMode, "r2_multipart");
    assert.equal(r2MpuHealth.limits.binaryChunkBytes, R2_MULTIPART_CHUNK_BYTES);

    const payload18M = Buffer.alloc(18 * 1024 * 1024 + 77, 0x3c);
    const sha18M = crypto.createHash("sha256").update(payload18M).digest("hex");
    const upR2Mpu = await uploadEncryptedEnvelope(
      "https://api.arena.rekart.racing",
      {
        schema: "rekart-tee-envelope/v1",
        measurementSha256: "a".repeat(64),
        launchMeasurementSha384: "b".repeat(96),
        wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
        ivBase64: Buffer.alloc(12, 5).toString("base64"),
        authTagBase64: Buffer.alloc(16, 6).toString("base64"),
        ciphertextBytes: payload18M.byteLength,
        ciphertextSha256: sha18M,
        ciphertextBuffer: payload18M,
      },
      {
        board: "battle_classic",
        team: "large-pkg-team",
        token: binTeamToken,
        fetchImpl: r2MpuFetch,
      }
    );
    assert.equal(upR2Mpu.status, 201);
    assert.equal(upR2Mpu.uploadMode, "r2_multipart");
    assert.equal(upR2Mpu.partCount, 3);
    assert.equal(upR2Mpu.receipt.storageBackend, "r2");
    assert.equal(upR2Mpu.receipt.sha256VerificationMode, "full_digest");
    assert.equal(r2MpuBucket._objects.has(upR2Mpu.receipt.r2Key), true);
    const delR2Mpu = await r2MpuFetch(`https://api.arena.rekart.racing/v1/submissions/${upR2Mpu.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(delR2Mpu.status, 200);
    assert.equal(r2MpuBucket._objects.has(upR2Mpu.receipt.r2Key), false);

    // 18. Mode 3 (r2_presigned_put — direct client -> R2, 0 MB Worker RAM, 0 ms Worker CPU):
    //     Full 64 MiB (MAX_PACKAGE_BYTES exact boundary!) + zero Authorization leak + R2 checksum enforcement + delete
    const r2PreKv = createMemoryKv();
    const r2PreBucket = createMemoryR2();
    const r2PreEnv = {
      ...makeMockEnv(r2PreKv),
      ARENA_R2: r2PreBucket,
      R2_ACCOUNT_ID: "e529fc6bdd9d27765ecb431aeeeb8d17",
      R2_BUCKET_NAME: "rekart-arena-ciphertexts",
      R2_ACCESS_KEY_ID: "r2_test_access_key",
      R2_SECRET_ACCESS_KEY: "r2_test_secret_access_key_0123456789",
    };
    let sawR2Put = 0;
    const r2PreFetch = async (urlStr, init = {}) => {
      const u = new URL(String(urlStr));
      if (u.hostname === "e529fc6bdd9d27765ecb431aeeeb8d17.r2.cloudflarestorage.com") {
        sawR2Put += 1;
        assert.equal(init.method, "PUT");
        // Security invariant: gateway Bearer token MUST NEVER be sent to R2 presigned PUT URL!
        const hdrs = new Headers(init.headers || {});
        assert.equal(hdrs.get("Authorization"), null, "Bearer token must NEVER leak to R2 presigned URL");
        assert.equal(u.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
        assert.ok(u.searchParams.get("X-Amz-Signature"));
        const expectedB64 = hdrs.get("x-amz-checksum-sha256");
        assert.ok(expectedB64, "x-amz-checksum-sha256 header required");
        const bodyBuf = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body);
        const actualShaBytes = crypto.createHash("sha256").update(bodyBuf).digest();
        if (actualShaBytes.toString("base64") !== expectedB64) {
          return new Response("BadDigest", { status: 400 });
        }
        const key = decodeURIComponent(u.pathname.replace(/^\/rekart-arena-ciphertexts\//, ""));
        r2PreBucket.putDirect(key, bodyBuf, actualShaBytes);
        return new Response(null, { status: 200 });
      }
      return handleArenaApiRequest(new Request(urlStr, init), r2PreEnv);
    };

    const r2PreHealth = await (await r2PreFetch("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(r2PreHealth.r2Connected, true);
    assert.equal(r2PreHealth.binaryUploadMode, "r2_presigned_put");

    // Full 64 MiB exact Route A limit upload!
    const payload64M = Buffer.alloc(MAX_PACKAGE_BYTES, 0x77);
    payload64M[0] = 0xde; payload64M[1] = 0xad; payload64M[2] = 0xbe; payload64M[3] = 0xef;
    const sha64M = crypto.createHash("sha256").update(payload64M).digest("hex");
    const up64M = await uploadEncryptedEnvelope(
      "https://api.arena.rekart.racing",
      {
        schema: "rekart-tee-envelope/v1",
        measurementSha256: "a".repeat(64),
        launchMeasurementSha384: "b".repeat(96),
        wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
        ivBase64: Buffer.alloc(12, 7).toString("base64"),
        authTagBase64: Buffer.alloc(16, 8).toString("base64"),
        ciphertextBytes: MAX_PACKAGE_BYTES,
        ciphertextSha256: sha64M,
        ciphertextBuffer: payload64M,
      },
      {
        board: "all_tt",
        team: "large-pkg-team",
        token: binTeamToken,
        fetchImpl: r2PreFetch,
      }
    );
    assert.equal(sawR2Put, 1);
    assert.equal(up64M.status, 201);
    assert.equal(up64M.uploadMode, "r2_presigned_put");
    assert.equal(up64M.receipt.storageBackend, "r2");
    assert.equal(up64M.receipt.sha256VerificationMode, "r2_checksum");
    assert.equal(up64M.receipt.ciphertextBytes, MAX_PACKAGE_BYTES);
    assert.equal(r2PreBucket._objects.has(up64M.receipt.r2Key), true);

    // Delete removes 64 MiB R2 object cleanly
    const del64M = await r2PreFetch(`https://api.arena.rekart.racing/v1/submissions/${up64M.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(del64M.status, 200);
    assert.equal(r2PreBucket._objects.has(up64M.receipt.r2Key), false);

    // Tampered checksum during direct R2 PUT triggers 400 + automatic CLI abort cleanup
    await assert.rejects(
      () =>
        uploadEncryptedEnvelope(
          "https://api.arena.rekart.racing",
          {
            schema: "rekart-tee-envelope/v1",
            measurementSha256: "a".repeat(64),
            launchMeasurementSha384: "b".repeat(96),
            wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
            ivBase64: Buffer.alloc(12, 7).toString("base64"),
            authTagBase64: Buffer.alloc(16, 8).toString("base64"),
            ciphertextBytes: 1024,
            ciphertextSha256: "f".repeat(64), // wrong SHA!
            ciphertextBuffer: Buffer.alloc(1024, 0x22),
          },
          {
            board: "single_tt",
            team: "large-pkg-team",
            token: binTeamToken,
            uploadTransport: "binary",
            fetchImpl: r2PreFetch,
          }
        ),
      /Direct R2 presigned PUT failed \(HTTP 400\)/
    );
    for (const k of r2PreKv._map.keys()) {
      assert.equal(k.startsWith("upload:"), false, `CLI abort must clean up failed upload session: ${k}`);
    }

    // 19. Security & Race-Condition Regressions (T2 Review P1-1..P1-4 & P2-1..P2-4)
    // 19a. Abandoned battle_classic kv_binary upload stages ONLY in TTL-bounded upload_bin:* (ZERO cipher_bin:* leak)
    const secKv = createMemoryKv();
    const secEnv = makeMockEnv(secKv);
    let secNowMs = Date.parse("2026-12-10T10:00:00Z");
    const secFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), secEnv, secNowMs);
    const battleStageBuf = Buffer.alloc(1024, 0xaa);
    const battleStageSha = crypto.createHash("sha256").update(battleStageBuf).digest("hex");
    const battleInitRes = await secFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${binTeamToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "battle_classic",
        team: "large-pkg-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          ciphertextBytes: battleStageBuf.byteLength,
          ciphertextSha256: battleStageSha,
        },
      }),
    });
    assert.equal(battleInitRes.status, 201);
    const battleInit = await battleInitRes.json();

    // Rival team MUST get 403 on PUT /parts, POST /complete, and DELETE /uploads/:id
    const rivalPart = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${battleInit.uploadId}/parts/0`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${rivalToken}`, "Content-Type": "application/octet-stream", "X-Chunk-Sha256": battleStageSha },
      body: battleStageBuf,
    });
    assert.equal(rivalPart.status, 403);
    const rivalComp = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${battleInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rivalToken}` },
    });
    assert.equal(rivalComp.status, 403);
    const rivalAbort = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${battleInit.uploadId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${rivalToken}` },
    });
    assert.equal(rivalAbort.status, 403);

    // Owner uploads part 0 for battle_classic -> MUST go to upload_bin:* with expirationTtl, NOT cipher_bin:*!
    const battlePut = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${battleInit.uploadId}/parts/0`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${binTeamToken}`, "Content-Type": "application/octet-stream", "X-Chunk-Sha256": battleStageSha },
      body: battleStageBuf,
    });
    assert.equal(battlePut.status, 200);
    assert.equal(secKv._map.has(`upload_bin:${battleInit.uploadId}:0`), true);
    assert.ok(secKv._putOpts.get(`upload_bin:${battleInit.uploadId}:0`)?.expirationTtl > 0, "staging chunk must have TTL");
    assert.equal(secKv._map.has(`cipher_bin:${battleInit.submissionId}:0`), false, "uncommitted battle part must not write cipher_bin");

    // Expired session -> 410 UPLOAD_EXPIRED + cleans up upload_bin:* staging keys
    secNowMs += 3700 * 1000;
    const expRes = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${battleInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(expRes.status, 410);
    assert.equal((await expRes.json()).code, "UPLOAD_EXPIRED");
    assert.equal(secKv._map.has(`upload_bin:${battleInit.uploadId}:0`), false);

    // 19b. Committed submission MUST survive stale post-complete PUT /parts & DELETE /uploads/:id (409 UPLOAD_ALREADY_COMPLETED)
    const staleInitRes = await secFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${binTeamToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "battle_classic",
        team: "large-pkg-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          ciphertextBytes: battleStageBuf.byteLength,
          ciphertextSha256: battleStageSha,
        },
      }),
    });
    const staleInit = await staleInitRes.json();
    const savedSessionRaw = secKv._map.get(`upload:${staleInit.uploadId}`);
    assert.equal((await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${staleInit.uploadId}/parts/0`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${binTeamToken}`, "Content-Type": "application/octet-stream", "X-Chunk-Sha256": battleStageSha },
      body: battleStageBuf,
    })).status, 200);
    assert.equal((await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${staleInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    })).status, 201);
    // Simulate KV eventual consistency where stale upload:${uploadId} is still visible after /complete
    secKv._map.set(`upload:${staleInit.uploadId}`, savedSessionRaw);
    const postCompletePut = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${staleInit.uploadId}/parts/0`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${binTeamToken}`, "Content-Type": "application/octet-stream", "X-Chunk-Sha256": battleStageSha },
      body: battleStageBuf,
    });
    assert.equal(postCompletePut.status, 409);
    assert.equal((await postCompletePut.json()).code, "UPLOAD_ALREADY_COMPLETED");
    secKv._map.set(`upload:${staleInit.uploadId}`, savedSessionRaw);
    const postCompleteDel = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${staleInit.uploadId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(postCompleteDel.status, 409);
    assert.equal((await postCompleteDel.json()).code, "UPLOAD_ALREADY_COMPLETED");
    assert.equal(secKv._map.has(`cipher_bin:${staleInit.submissionId}:0`), true, "Committed ciphertext must remain intact");

    // Deleting a single TT submission MUST NOT attach 45-day expirationTtl to team_subs:${team} (P1-4)
    const ttRes = await uploadEncryptedEnvelope("https://api.arena.rekart.racing", {
      schema: "rekart-tee-envelope/v1",
      measurementSha256: "a".repeat(64),
      launchMeasurementSha384: "b".repeat(96),
      wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
      ivBase64: Buffer.alloc(12, 1).toString("base64"),
      authTagBase64: Buffer.alloc(16, 2).toString("base64"),
      ciphertextBytes: battleStageBuf.byteLength,
      ciphertextSha256: battleStageSha,
      ciphertextBuffer: battleStageBuf, // small ciphertextBuffer-only envelope auto-routes to binary (P2-3)
    }, {
      board: "single_tt",
      team: "large-pkg-team",
      token: binTeamToken,
      fetchImpl: secFetch,
    });
    assert.equal(ttRes.status, 201);
    assert.equal(ttRes.uploadMode, "kv_binary");
    assert.equal((await secFetch(`https://api.arena.rekart.racing/v1/submissions/${ttRes.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    })).status, 200);
    assert.equal(secKv._putOpts.get("team_subs:large-pkg-team"), null, "team_subs index must remain permanent without TTL");

    // 19c. Quota 429 re-check at /complete when quota is exhausted between init and complete
    const qInitRes = await secFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${binTeamToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "all_tt",
        team: "large-pkg-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          ciphertextBytes: battleStageBuf.byteLength,
          ciphertextSha256: battleStageSha,
        },
      }),
    });
    const qInit = await qInitRes.json();
    await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${qInit.uploadId}/parts/0`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${binTeamToken}`, "Content-Type": "application/octet-stream", "X-Chunk-Sha256": battleStageSha },
      body: battleStageBuf,
    });
    // Exhaust daily quota before /complete
    const secUtc8Day = getUtc8DateKey(secNowMs);
    await secKv.put(`quota:large-pkg-team:${secUtc8Day}`, JSON.stringify({ used: 95 }));
    const qComp = await secFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${qInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(qComp.status, 429);
    assert.equal((await qComp.json()).code, "QUOTA_EXCEEDED");

    // 19d. R2 presigned PUT: plaintext ZIP rejected & deleted on /complete + missing ARENA_R2 fails closed with 503 on DELETE
    const zipPlain1K = Buffer.alloc(1024, 0x33);
    zipPlain1K[0] = 0x50; zipPlain1K[1] = 0x4b; zipPlain1K[2] = 0x03; zipPlain1K[3] = 0x04;
    const zipPlainSha = crypto.createHash("sha256").update(zipPlain1K).digest("hex");
    await assert.rejects(
      () =>
        uploadEncryptedEnvelope("https://api.arena.rekart.racing", {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: "a".repeat(64),
          launchMeasurementSha384: "b".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 7).toString("base64"),
          authTagBase64: Buffer.alloc(16, 8).toString("base64"),
          ciphertextBytes: zipPlain1K.byteLength,
          ciphertextSha256: zipPlainSha,
          ciphertextBuffer: zipPlain1K,
        }, {
          board: "single_tt",
          team: "large-pkg-team",
          token: binTeamToken,
          fetchImpl: r2PreFetch,
        }),
      /Unencrypted ZIP bytes detected/
    );
    assert.equal(r2PreBucket._objects.size, 0, "Plaintext ZIP R2 object must be deleted on /complete rejection");

    // Re-upload valid R2 object then simulate missing ARENA_R2 on DELETE -> MUST return 503 (never lie purged: true!)
    const okR2Sub = await uploadEncryptedEnvelope("https://api.arena.rekart.racing", {
      schema: "rekart-tee-envelope/v1",
      measurementSha256: "a".repeat(64),
      launchMeasurementSha384: "b".repeat(96),
      wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
      ivBase64: Buffer.alloc(12, 7).toString("base64"),
      authTagBase64: Buffer.alloc(16, 8).toString("base64"),
      ciphertextBytes: battleStageBuf.byteLength,
      ciphertextSha256: battleStageSha,
      ciphertextBuffer: battleStageBuf,
    }, {
      board: "single_tt",
      team: "large-pkg-team",
      token: binTeamToken,
      fetchImpl: r2PreFetch,
    });
    assert.equal(okR2Sub.status, 201);
    const brokenR2Env = { ...r2PreEnv, ARENA_R2: null };
    const brokenDel = await handleArenaApiRequest(
      new Request(`https://api.arena.rekart.racing/v1/submissions/${okR2Sub.receipt.submissionId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${binTeamToken}` },
      }),
      brokenR2Env
    );
    assert.equal(brokenDel.status, 503);
    assert.equal((await brokenDel.json()).code, "R2_STORAGE_UNAVAILABLE");
    assert.equal(r2PreKv._map.has(`meta:${okR2Sub.receipt.submissionId}`), true, "meta must not be deleted when R2 delete failed");

    // 19e. Malformed percent-encoding returns HTTP 400 (never uncaught URIError 500)
    const badPct1 = await secFetch("https://api.arena.rekart.racing/v1/submissions/%ZZ", {
      method: "GET",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(badPct1.status, 400);
    const badPct2 = await secFetch("https://api.arena.rekart.racing/v1/submissions/uploads/%ZZ/complete", {
      method: "POST",
      headers: { Authorization: `Bearer ${binTeamToken}` },
    });
    assert.equal(badPct2.status, 400);

    // 19f. CLI auto-fallback on HTTP 413 USE_BINARY_UPLOAD + SeasonKeyVault decryptWithSeasonKeyVault(ciphertextBuffer)
    let forced413Calls = 0;
    const fallbackFetch = async (u, init = {}) => {
      const parsed = new URL(String(u));
      if (init.method === "POST" && parsed.pathname === "/v1/submissions") {
        forced413Calls += 1;
        return new Response(JSON.stringify({ ok: false, code: "USE_BINARY_UPLOAD", error: "Use binary upload" }), {
          status: 413,
          headers: { "Content-Type": "application/json" },
        });
      }
      return secFetch(u, init);
    };
    const fallbackRes = await uploadEncryptedEnvelope("https://api.arena.rekart.racing", {
      schema: "rekart-tee-envelope/v1",
      measurementSha256: "a".repeat(64),
      launchMeasurementSha384: "b".repeat(96),
      wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
      ivBase64: Buffer.alloc(12, 1).toString("base64"),
      authTagBase64: Buffer.alloc(16, 2).toString("base64"),
      ciphertextBase64: battleStageBuf.toString("base64"),
      ciphertextBytes: battleStageBuf.byteLength,
      ciphertextSha256: battleStageSha,
    }, {
      board: "single_tt",
      team: "large-pkg-team",
      token: binTeamToken,
      fetchImpl: fallbackFetch,
    });
    assert.equal(forced413Calls, 1);
    assert.equal(fallbackRes.status, 201);
    assert.equal(fallbackRes.uploadMode, "kv_binary");

    // SeasonKeyVault raw ciphertextBuffer decryption roundtrip (zero base64!)
    const vault = createAttestedSeasonKeyVault({
      seasonId: "s1_2026",
      allowedMeasurementSha256: "a".repeat(64),
      trustedRootPublicKeyPem: realEnclave.rootPublicKeyPem,
    });
    const seasonZip = Buffer.from("PK\x03\x04season-binary-payload-0123456789", "latin1");
    const seasonEnv = encryptSubmissionForSeasonVault(seasonZip, vault.getPublicKeyInfo(), {});
    const seasonRawBuf = Buffer.from(seasonEnv.ciphertextBase64, "base64");
    const seasonHdrOnly = { ...seasonEnv };
    delete seasonHdrOnly.ciphertextBase64;
    const decSeason = realEnclave.decryptWithSeasonKeyVault(
      { ...seasonHdrOnly, ciphertextBuffer: seasonRawBuf },
      vault
    );
    assert.equal(Buffer.compare(decSeason.plaintextBuffer, seasonZip), 0);
    decSeason.zeroize();
    vault.destroy();

    // 20. Dual-Channel Privacy Isolation (`standard` instant vs `confidential` 24h batch) + UTC+8 Batch Boundaries
    // 20a. Exact nextBatchAtUtc8 boundary verification (00:00 / 03:59 / 19:59 / 20:00 / 23:59 + year rollover)
    assert.equal(
      computeNextConfidentialBatchUtc8(Date.parse("2026-12-10T00:00:00+08:00")),
      "2026-12-10T20:00:00+08:00"
    );
    assert.equal(
      computeNextConfidentialBatchUtc8(Date.parse("2026-12-10T03:59:00+08:00")),
      "2026-12-10T20:00:00+08:00"
    );
    assert.equal(
      computeNextConfidentialBatchUtc8(Date.parse("2026-12-10T19:59:59+08:00")),
      "2026-12-10T20:00:00+08:00"
    );
    assert.equal(
      computeNextConfidentialBatchUtc8(Date.parse("2026-12-10T20:00:00+08:00")),
      "2026-12-11T20:00:00+08:00"
    );
    assert.equal(
      computeNextConfidentialBatchUtc8(Date.parse("2026-12-10T23:59:00+08:00")),
      "2026-12-11T20:00:00+08:00"
    );
    assert.equal(
      computeNextConfidentialBatchUtc8(Date.parse("2026-12-31T20:00:00+08:00")),
      "2027-01-01T20:00:00+08:00"
    );

    const dualKv = createMemoryKv();
    const dualR2 = createMemoryR2();
    const dualEnvKv = makeMockEnv(dualKv);
    const dualEnvR2Pre = {
      ...makeMockEnv(createMemoryKv()),
      ARENA_R2: dualR2,
      R2_ACCOUNT_ID: "e529fc6bdd9d27765ecb431aeeeb8d17",
      R2_BUCKET_NAME: "rekart-arena-ciphertexts",
      R2_ACCESS_KEY_ID: "r2_dual_key",
      R2_SECRET_ACCESS_KEY: "r2_dual_secret_0123456789abcdef",
    };
    const dualTeamToken = await mintTeamApiToken({
      team: "dual-team",
      secret: dualEnvKv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });
    const dualNowMs = Date.parse("2026-12-10T03:59:00+08:00");
    let attestationFetchCount = 0;
    const dualKvFetch = async (u, init = {}) => {
      if (new URL(String(u)).pathname.includes("/attestation")) attestationFetchCount += 1;
      return handleArenaApiRequest(new Request(u, init), dualEnvKv, dualNowMs);
    };

    // 20b. Fail-closed rejections: missing standardPrivacyAcknowledged, truthy string "true", invalid privacyMode,
    //      plaintext sent to confidential, non-ZIP bytes sent to standard, bad packageSha256
    const sampleZipBuf = Buffer.alloc(1024, 0x42);
    sampleZipBuf[0] = 0x50; sampleZipBuf[1] = 0x4b; sampleZipBuf[2] = 0x03; sampleZipBuf[3] = 0x04;
    const sampleZipSha = crypto.createHash("sha256").update(sampleZipBuf).digest("hex");

    const noAckJson = await dualKvFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "standard",
        board: "single_tt",
        team: "dual-team",
        packageBytes: sampleZipBuf.byteLength,
        packageSha256: sampleZipSha,
        packageBase64: sampleZipBuf.toString("base64"),
      }),
    });
    assert.equal(noAckJson.status, 400);
    assert.equal((await noAckJson.json()).code, "STANDARD_PRIVACY_ACK_REQUIRED");

    const stringAckInit = await dualKvFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: "true", // must be strict boolean true!
        board: "single_tt",
        team: "dual-team",
        packageBytes: sampleZipBuf.byteLength,
        packageSha256: sampleZipSha,
      }),
    });
    assert.equal(stringAckInit.status, 400);
    assert.equal((await stringAckInit.json()).code, "STANDARD_PRIVACY_ACK_REQUIRED");

    const badPrivacyMode = await dualKvFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "plaintext",
        board: "single_tt",
        team: "dual-team",
      }),
    });
    assert.equal(badPrivacyMode.status, 400);
    assert.equal((await badPrivacyMode.json()).code, "INVALID_PRIVACY_MODE");

    // Plain package fields sent to confidential (or omitted privacyMode) MUST be rejected with HTTP 400
    const plainToConf = await dualKvFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "confidential",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        team: "dual-team",
        packageBytes: sampleZipBuf.byteLength,
        packageSha256: sampleZipSha,
        packageBase64: sampleZipBuf.toString("base64"),
      }),
    });
    assert.equal(plainToConf.status, 400);
    assert.equal((await plainToConf.json()).code, "UNENCRYPTED_PAYLOAD_REJECTED");

    const plainOmittedMode = await dualKvFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        team: "dual-team",
        packageBytes: sampleZipBuf.byteLength,
        packageSha256: sampleZipSha,
        packageBase64: sampleZipBuf.toString("base64"),
      }),
    });
    assert.equal(plainOmittedMode.status, 400);
    assert.equal((await plainOmittedMode.json()).code, "UNENCRYPTED_PAYLOAD_REJECTED");

    // Non-ZIP bytes sent to standard channel MUST be rejected (HTTP 400 INVALID_SUBMISSION_ZIP)
    const nonZipBuf = Buffer.alloc(1024, 0x99);
    const nonZipSha = crypto.createHash("sha256").update(nonZipBuf).digest("hex");
    const nonZipStd = await dualKvFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        team: "dual-team",
        packageBytes: nonZipBuf.byteLength,
        packageSha256: nonZipSha,
        packageBase64: nonZipBuf.toString("base64"),
      }),
    });
    assert.equal(nonZipStd.status, 400);
    assert.equal((await nonZipStd.json()).code, "INVALID_SUBMISSION_ZIP");

    // Bad packageSha256 on standard channel MUST be rejected (HTTP 400 PACKAGE_SHA_MISMATCH)
    const badShaStd = await dualKvFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        team: "dual-team",
        packageBytes: sampleZipBuf.byteLength,
        packageSha256: "f".repeat(64),
        packageBase64: sampleZipBuf.toString("base64"),
      }),
    });
    assert.equal(badShaStd.status, 400);
    assert.equal((await badShaStd.json()).code, "PACKAGE_SHA_MISMATCH");

    // 20c. Standard small submission via CLI submitSubmission (NO --expected-measurement, ZERO /v1/attestation calls!)
    const stdSmall = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "standard",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "dual-team",
      token: dualTeamToken,
      skipVerify: true,
      fetchImpl: dualKvFetch,
    });
    assert.equal(stdSmall.ok, true, `Standard small upload failed: ${JSON.stringify(stdSmall.errors)}`);
    assert.equal(attestationFetchCount, 0, "Standard channel must NEVER fetch /v1/attestation");
    assert.equal(stdSmall.privacyMode, "standard");
    assert.equal(stdSmall.queueTier, "standard_instant");
    assert.equal(stdSmall.nextBatchAtUtc8, null);
    assert.equal(stdSmall.upload.status, 201);
    assert.equal(stdSmall.upload.uploadMode, "json_small");
    assert.equal(stdSmall.upload.receipt.privacyMode, "standard");
    assert.equal(stdSmall.upload.receipt.queueTier, "standard_instant");
    assert.equal(stdSmall.upload.receipt.payloadKind, "standard_zip");
    assert.equal(stdSmall.upload.receipt.status, "queued_standard_instant");
    assert.equal(stdSmall.upload.receipt.costPoints, 1);
    assert.equal(stdSmall.upload.receipt.remainingPointsToday, 99);
    assert.equal(dualKv._map.has(`pkg_bin:${stdSmall.upload.receipt.submissionId}:0`), true);
    assert.equal(dualKv._map.has(`cipher_hdr:${stdSmall.upload.receipt.submissionId}`), false);

    // 20d. Large 10 MiB standard ZIP via kv_binary (auto-routed > 4 MiB) + GET + DELETE + /purge verification
    const bigStdZip = Buffer.alloc(10 * 1024 * 1024 + 512, 0x37);
    bigStdZip[0] = 0x50; bigStdZip[1] = 0x4b; bigStdZip[2] = 0x03; bigStdZip[3] = 0x04;
    const bigStdSha = crypto.createHash("sha256").update(bigStdZip).digest("hex");
    const stdBigKv = await uploadStandardPackage("https://api.arena.rekart.racing", bigStdZip, {
      board: "classic_tt",
      team: "dual-team",
      token: dualTeamToken,
      standardPrivacyAcknowledged: true,
      fetchImpl: dualKvFetch,
    });
    assert.equal(stdBigKv.status, 201);
    assert.equal(stdBigKv.uploadMode, "kv_binary");
    assert.equal(stdBigKv.partCount, 2);
    assert.equal(stdBigKv.receipt.privacyMode, "standard");
    assert.equal(stdBigKv.receipt.queueTier, "standard_instant");
    assert.equal(stdBigKv.receipt.payloadKind, "standard_zip");
    assert.equal(stdBigKv.receipt.packageBytes, bigStdZip.byteLength);
    assert.equal(stdBigKv.receipt.packageSha256, bigStdSha);
    assert.equal(stdBigKv.receipt.sha256VerificationMode, "full_digest");
    assert.equal(stdBigKv.receipt.remainingPointsToday, 94);
    assert.equal(dualKv._map.has(`pkg_bin:${stdBigKv.receipt.submissionId}:0`), true);
    assert.equal(dualKv._map.has(`pkg_bin:${stdBigKv.receipt.submissionId}:1`), true);

    // Confidential submission at 03:59 UTC+8 returns exact nextBatchAtUtc8 = 20:00 UTC+8 (same day)
    const dualRootPemPath = path.join(tmpDir, "dual-root.pem");
    fs.writeFileSync(dualRootPemPath, dualEnvKv.ATTESTATION_ROOT_PUBKEY_PEM, "utf8");
    const confTimed = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "dual-team",
      token: dualTeamToken,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: dualRootPemPath,
      nowMs: dualNowMs,
      skipVerify: true,
      fetchImpl: dualKvFetch,
    });
    assert.equal(confTimed.ok, true, JSON.stringify(confTimed.errors));
    assert.equal(confTimed.privacyMode, "confidential");
    assert.equal(confTimed.queueTier, "confidential_batch_24h");
    assert.equal(confTimed.nextBatchAtUtc8, "2026-12-10T20:00:00+08:00");
    assert.equal(confTimed.upload.receipt.nextBatchAtUtc8, "2026-12-10T20:00:00+08:00");

    // GET + DELETE single standard submission + /purge wipes remaining standard & confidential submissions cleanly
    const getStd = await dualKvFetch(`https://api.arena.rekart.racing/v1/submissions/${stdSmall.upload.receipt.submissionId}`, {
      headers: { Authorization: `Bearer ${dualTeamToken}` },
    });
    assert.equal(getStd.status, 200);
    assert.equal((await getStd.json()).submission.privacyMode, "standard");

    const delStd = await dualKvFetch(`https://api.arena.rekart.racing/v1/submissions/${stdSmall.upload.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${dualTeamToken}` },
    });
    assert.equal(delStd.status, 200);
    assert.equal(dualKv._map.has(`pkg_bin:${stdSmall.upload.receipt.submissionId}:0`), false);

    const purgeDual = await dualKvFetch("https://api.arena.rekart.racing/v1/teams/dual-team/purge", {
      method: "POST",
      headers: { Authorization: `Bearer ${dualTeamToken}` },
    });
    assert.equal(purgeDual.status, 200);
    assert.equal((await purgeDual.json()).purgedCount, 2); // stdBigKv + confTimed
    for (const k of dualKv._map.keys()) {
      assert.equal(k.startsWith("pkg_bin:"), false, `Unpurged standard pkg_bin chunk: ${k}`);
      assert.equal(k.startsWith("cipher:"), false, `Unpurged cipher entry: ${k}`);
    }

    // 20e. Standard large ZIP via R2 presigned PUT (verifies standard/ prefix, PK\x03\x04 check, SHA-256, & DELETE)
    const dualR2Fetch = async (urlStr, init = {}) => {
      const u = new URL(String(urlStr));
      if (u.hostname === "e529fc6bdd9d27765ecb431aeeeb8d17.r2.cloudflarestorage.com") {
        const hdrs = new Headers(init.headers || {});
        assert.equal(hdrs.get("Authorization"), null, "Bearer token must NEVER leak to R2 presigned URL");
        const bodyBuf = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body);
        const actualShaBytes = crypto.createHash("sha256").update(bodyBuf).digest();
        if (actualShaBytes.toString("base64") !== hdrs.get("x-amz-checksum-sha256")) {
          return new Response("BadDigest", { status: 400 });
        }
        const key = decodeURIComponent(u.pathname.replace(/^\/rekart-arena-ciphertexts\//, ""));
        dualR2.putDirect(key, bodyBuf, actualShaBytes);
        return new Response(null, { status: 200 });
      }
      return handleArenaApiRequest(new Request(urlStr, init), dualEnvR2Pre, dualNowMs);
    };
    const stdR2Res = await uploadStandardPackage("https://api.arena.rekart.racing", bigStdZip, {
      board: "battle_single",
      team: "dual-team",
      token: dualTeamToken,
      standardPrivacyAcknowledged: true,
      fetchImpl: dualR2Fetch,
    });
    assert.equal(stdR2Res.status, 201);
    assert.equal(stdR2Res.uploadMode, "r2_presigned_put");
    assert.equal(stdR2Res.receipt.privacyMode, "standard");
    assert.equal(stdR2Res.receipt.queueTier, "standard_instant");
    assert.equal(stdR2Res.receipt.payloadKind, "standard_zip");
    assert.ok(stdR2Res.receipt.r2Key.startsWith("standard/"), `Expected standard/ R2 prefix, got ${stdR2Res.receipt.r2Key}`);
    assert.equal(dualR2._objects.has(stdR2Res.receipt.r2Key), true);
    const delStdR2 = await dualR2Fetch(`https://api.arena.rekart.racing/v1/submissions/${stdR2Res.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${dualTeamToken}` },
    });
    assert.equal(delStdR2.status, 200);
    assert.equal(dualR2._objects.has(stdR2Res.receipt.r2Key), false);

    // Non-ZIP uploaded directly to R2 presigned PUT under standard mode MUST fail closed & delete R2 object!
    const fakeStdInitRes = await dualR2Fetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        team: "dual-team",
        packageBytes: nonZipBuf.byteLength,
        packageSha256: nonZipSha,
      }),
    });
    assert.equal(fakeStdInitRes.status, 201);
    const fakeStdInit = await fakeStdInitRes.json();
    const fakePutRes = await dualR2Fetch(fakeStdInit.putUrl, {
      method: "PUT",
      headers: fakeStdInit.putHeaders,
      body: nonZipBuf,
    });
    assert.equal(fakePutRes.status, 200);
    const fakeCompRes = await dualR2Fetch(`https://api.arena.rekart.racing${fakeStdInit.completeUrl}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${dualTeamToken}` },
    });
    assert.equal(fakeCompRes.status, 400);
    assert.equal((await fakeCompRes.json()).code, "INVALID_SUBMISSION_ZIP");
    assert.equal(dualR2._objects.size, 0, "Invalid non-ZIP R2 object must be deleted on /complete rejection");

    // 20f. Standard R2 multipart (10 MiB, 2 parts) + part 0 non-ZIP fail-closed + 413 USE_BINARY_UPLOAD fallback
    const dualMpuKv = createMemoryKv();
    const dualMpuR2 = createMemoryR2();
    const dualMpuEnv = {
      ...makeMockEnv(dualMpuKv),
      ARENA_R2: dualMpuR2,
      VERIFY_MULTIPART_FULL_SHA256: "1",
    };
    const dualMpuFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), dualMpuEnv, dualNowMs);
    const stdMpuRes = await uploadStandardPackage("https://api.arena.rekart.racing", bigStdZip, {
      board: "hard_tt",
      team: "dual-team",
      token: dualTeamToken,
      standardPrivacyAcknowledged: true,
      fetchImpl: dualMpuFetch,
    });
    assert.equal(stdMpuRes.status, 201);
    assert.equal(stdMpuRes.uploadMode, "r2_multipart");
    assert.equal(stdMpuRes.partCount, 2);
    assert.equal(stdMpuRes.receipt.privacyMode, "standard");
    assert.equal(stdMpuRes.receipt.queueTier, "standard_instant");
    assert.equal(stdMpuRes.receipt.sha256VerificationMode, "full_digest");
    assert.ok(stdMpuRes.receipt.r2Key.startsWith("standard/"));
    assert.equal(dualMpuR2._objects.has(stdMpuRes.receipt.r2Key), true);

    // Part 0 non-ZIP bytes rejected on binary part upload for standard mode
    const badPartInit = await (
      await dualMpuFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
        body: JSON.stringify({
          schema: BINARY_UPLOAD_INIT_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          team: "dual-team",
          packageBytes: nonZipBuf.byteLength,
          packageSha256: nonZipSha,
        }),
      })
    ).json();
    const badStdPart0 = await dualMpuFetch(
      `https://api.arena.rekart.racing/v1/submissions/uploads/${badPartInit.uploadId}/parts/0`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${dualTeamToken}`,
          "Content-Type": "application/octet-stream",
          "X-Chunk-Sha256": nonZipSha,
        },
        body: nonZipBuf,
      }
    );
    assert.equal(badStdPart0.status, 400);
    assert.equal((await badStdPart0.json()).code, "INVALID_SUBMISSION_ZIP");

    // Standard HTTP 413 USE_BINARY_UPLOAD auto-fallback on small package
    let std413Count = 0;
    const std413Fetch = async (u, init = {}) => {
      if (init.method === "POST" && new URL(String(u)).pathname === "/v1/submissions") {
        std413Count += 1;
        return new Response(JSON.stringify({ ok: false, code: "USE_BINARY_UPLOAD", error: "Use binary upload" }), {
          status: 413,
          headers: { "Content-Type": "application/json" },
        });
      }
      return dualMpuFetch(u, init);
    };
    const stdFallbackRes = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
      board: "single_tt",
      team: "dual-team",
      token: dualTeamToken,
      standardPrivacyAcknowledged: true,
      fetchImpl: std413Fetch,
    });
    assert.equal(std413Count, 1);
    assert.equal(stdFallbackRes.status, 201);
    assert.equal(stdFallbackRes.uploadMode, "r2_multipart");
    assert.equal(stdFallbackRes.receipt.privacyMode, "standard");

    // 20g. Regression checks: computeNextConfidentialBatchUtc8(null|""|NaN), kv_binary standard part 0 non-ZIP,
    //      and 64 MiB (8-part) kv_binary KV subrequest budget (< 50 Free-tier cap on complete + SHA mismatch + late quota rollback)
    for (const badTs of [null, "", undefined, Number.NaN]) {
      const fallbackBatch = computeNextConfidentialBatchUtc8(badTs);
      assert.ok(
        Date.parse(fallbackBatch) > Date.now() - 1000,
        `computeNextConfidentialBatchUtc8(${JSON.stringify(badTs)}) must fall back to current time, got ${fallbackBatch}`
      );
      assert.equal(fallbackBatch.startsWith("1970-"), false, "Must never coerce null/empty timestamp to epoch 1970");
    }

    // Standard kv_binary part 0 non-ZIP rejected before staging upload_bin:
    const badKvStdInit = await (
      await dualKvFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${dualTeamToken}` },
        body: JSON.stringify({
          schema: BINARY_UPLOAD_INIT_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          team: "dual-team",
          packageBytes: nonZipBuf.byteLength,
          packageSha256: nonZipSha,
        }),
      })
    ).json();
    const badKvStdPart0 = await dualKvFetch(
      `https://api.arena.rekart.racing/v1/submissions/uploads/${badKvStdInit.uploadId}/parts/0`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${dualTeamToken}`,
          "Content-Type": "application/octet-stream",
          "X-Chunk-Sha256": nonZipSha,
        },
        body: nonZipBuf,
      }
    );
    assert.equal(badKvStdPart0.status, 400);
    assert.equal((await badKvStdPart0.json()).code, "INVALID_SUBMISSION_ZIP");
    assert.equal(dualKv._map.has(`upload_bin:${badKvStdInit.uploadId}:0`), false);

    // 64 MiB (8 x 8 MiB) kv_binary KV subrequest budget verification
    const makeCountingKv = () => {
      const inner = createMemoryKv();
      let ops = 0;
      let quotaReadHook = null;
      return {
        _inner: inner,
        resetOps() {
          ops = 0;
        },
        getOps() {
          return ops;
        },
        setQuotaReadHook(fn) {
          quotaReadHook = fn;
        },
        async get(key, type) {
          ops += 1;
          if (quotaReadHook && String(key).startsWith("quota:")) {
            const override = quotaReadHook(key);
            if (override !== undefined) return override;
          }
          return inner.get(key, type);
        },
        async put(key, value, opts) {
          ops += 1;
          return inner.put(key, value, opts);
        },
        async delete(key) {
          ops += 1;
          return inner.delete(key);
        },
      };
    };

    const budgetKv = makeCountingKv();
    const budgetEnv = {
      ...makeMockEnv(budgetKv),
      VERIFY_MULTIPART_FULL_SHA256: "1",
    };
    const budgetFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), budgetEnv, dualNowMs);
    const budgetToken = await mintTeamApiToken({
      team: "budget-team",
      secret: budgetEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: expFuture,
    });
    const part8MiBZip = Buffer.alloc(KV_BINARY_CHUNK_BYTES, 0x33);
    part8MiBZip[0] = 0x50;
    part8MiBZip[1] = 0x4b;
    part8MiBZip[2] = 0x03;
    part8MiBZip[3] = 0x04;
    const part8MiBTail = Buffer.alloc(KV_BINARY_CHUNK_BYTES, 0x44);
    const part0Sha = crypto.createHash("sha256").update(part8MiBZip).digest("hex");
    const partTailSha = crypto.createHash("sha256").update(part8MiBTail).digest("hex");
    const full64Hasher = crypto.createHash("sha256");
    full64Hasher.update(part8MiBZip);
    for (let i = 1; i < 8; i += 1) full64Hasher.update(part8MiBTail);
    const full64Sha = full64Hasher.digest("hex");
    const full64Bytes = KV_BINARY_CHUNK_BYTES * 8; // exactly 64 MiB

    const uploadAll8Parts = async ({ declaredSha, board = "battle_single" }) => {
      const initRes = await budgetFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${budgetToken}` },
        body: JSON.stringify({
          schema: BINARY_UPLOAD_INIT_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board,
          team: "budget-team",
          packageBytes: full64Bytes,
          packageSha256: declaredSha,
        }),
      });
      assert.equal(initRes.status, 201);
      const initJson = await initRes.json();
      assert.equal(initJson.uploadMode, "kv_binary");
      assert.equal(initJson.partCount, 8);
      for (let i = 0; i < 8; i += 1) {
        const chunk = i === 0 ? part8MiBZip : part8MiBTail;
        const cSha = i === 0 ? part0Sha : partTailSha;
        const putRes = await budgetFetch(
          `https://api.arena.rekart.racing/v1/submissions/uploads/${initJson.uploadId}/parts/${i}`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${budgetToken}`,
              "Content-Type": "application/octet-stream",
              "X-Chunk-Sha256": cSha,
            },
            body: chunk,
          }
        );
        assert.equal(putRes.status, 200);
      }
      return initJson;
    };

    // (a) 64 MiB kv_binary success -> <= 35 KV ops (< 50 CF Free-tier cap)
    const ok64Init = await uploadAll8Parts({ declaredSha: full64Sha });
    budgetKv.resetOps();
    const ok64Comp = await budgetFetch(`https://api.arena.rekart.racing${ok64Init.completeUrl}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${budgetToken}` },
    });
    const ok64Ops = budgetKv.getOps();
    assert.equal(ok64Comp.status, 201);
    const ok64Body = await ok64Comp.json();
    assert.equal(ok64Body.sha256VerificationMode, "full_digest");
    assert.ok(ok64Ops <= 38, `64 MiB kv_binary /complete success used ${ok64Ops} KV ops (must be <= 38 < 50)`);
    assert.equal(budgetKv._inner._map.has(`pkg_bin:${ok64Init.submissionId}:7`), true);

    // (b) 64 MiB kv_binary SHA-256 mismatch rollback -> <= 40 KV ops (< 50), upload session closed & 0 pkg_bin leaked
    const badSha64Init = await uploadAll8Parts({ declaredSha: "f".repeat(64) });
    budgetKv.resetOps();
    const badSha64Comp = await budgetFetch(`https://api.arena.rekart.racing${badSha64Init.completeUrl}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${budgetToken}` },
    });
    const badSha64Ops = budgetKv.getOps();
    assert.equal(badSha64Comp.status, 400);
    assert.equal((await badSha64Comp.json()).code, "PACKAGE_SHA_MISMATCH");
    assert.ok(badSha64Ops <= 40, `64 MiB kv_binary SHA mismatch rollback used ${badSha64Ops} KV ops (must be <= 40 < 50)`);
    assert.equal(budgetKv._inner._map.has(`upload:${badSha64Init.uploadId}`), false, "upload session must be deleted on rollback");
    for (let i = 0; i < 8; i += 1) {
      assert.equal(
        budgetKv._inner._map.has(`pkg_bin:${badSha64Init.submissionId}:${i}`),
        false,
        `Promoted pkg_bin chunk ${i} leaked after SHA mismatch rollback`
      );
    }

    // (c) 64 MiB kv_binary post-promotion late quota 429 rollback -> <= 40 KV ops (< 50), upload closed & 0 pkg_bin leaked
    const quotaRaceInit = await uploadAll8Parts({ declaredSha: full64Sha, board: "battle_single" });
    let quotaReads = 0;
    budgetKv.setQuotaReadHook(() => {
      quotaReads += 1;
      return quotaReads === 1 ? JSON.stringify({ used: 5 }) : JSON.stringify({ used: 99 });
    });
    budgetKv.resetOps();
    const quotaRaceComp = await budgetFetch(`https://api.arena.rekart.racing${quotaRaceInit.completeUrl}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${budgetToken}` },
    });
    const quotaRaceOps = budgetKv.getOps();
    budgetKv.setQuotaReadHook(null);
    assert.equal(quotaRaceComp.status, 429);
    assert.equal((await quotaRaceComp.json()).code, "QUOTA_EXCEEDED");
    assert.ok(quotaRaceOps <= 40, `64 MiB kv_binary late quota rollback used ${quotaRaceOps} KV ops (must be <= 40 < 50)`);
    assert.equal(budgetKv._inner._map.has(`upload:${quotaRaceInit.uploadId}`), false);
    for (let i = 0; i < 8; i += 1) {
      assert.equal(
        budgetKv._inner._map.has(`pkg_bin:${quotaRaceInit.submissionId}:${i}`),
        false,
        `Promoted pkg_bin chunk ${i} leaked after late quota 429 rollback`
      );
    }

    // 21. Warmup Leaderboard, Judge Queue (claim / lease reclaim / multi-part package stream / result),
    //     Stage 0 server-side time stripping, 503 CONFIDENTIAL_CHANNEL_NOT_OPEN_YET, repository_dispatch & team seeding
    const warmKv = createMemoryKv();
    const warmEnv = {
      ...makeMockEnv(warmKv),
      ALLOW_PREP_CONFIDENTIAL: "0",
      ALLOW_PREP_BATTLE: "0",
      JUDGE_DISPATCH_REPO: "p5hgryktp4/rekart-arena-ops",
      GITHUB_DISPATCH_TOKEN: "ghp_test_dispatch_token_1234567890",
    };
    const dispatchCalls = [];
    const mockOutboundFetch = async (u, init = {}) => {
      dispatchCalls.push({ url: String(u), method: init.method, body: JSON.parse(String(init.body || "{}")) });
      return new Response(null, { status: 204 });
    };
    const pendingWaits = [];
    const mockCtx = { waitUntil: (p) => pendingWaits.push(p) };
    let warmNow = Date.parse("2026-12-11T04:00:00+08:00");
    const warmFetch = (u, init = {}) =>
      handleArenaApiRequest(new Request(u, init), warmEnv, warmNow, mockOutboundFetch, mockCtx);

    // 21a. /v1/health reports confidentialChannelOpen=false in gateway_prep without ALLOW_PREP_CONFIDENTIAL=1,
    //      and confidential uploads fail closed with 503 CONFIDENTIAL_CHANNEL_NOT_OPEN_YET
    const warmHealth = await (await warmFetch("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(warmHealth.version, "1.5.0");
    assert.equal(warmHealth.endpoints.replays, "/v1/replays");
    assert.equal(warmHealth.endpoints.replayDetail, "/v1/replays/:id");
    assert.equal(warmHealth.confidentialChannelOpen, false);
    assert.equal(warmHealth.battleBoardsOpen, false);
    assert.equal(warmHealth.endpoints.leaderboard, "/v1/leaderboard");
    assert.equal(warmHealth.endpoints.teamSubmissions, "/v1/teams/:team/submissions");
    assert.equal(warmHealth.endpoints.enterSubmission, "/v1/submissions/:id/enter");
    assert.equal(warmHealth.endpoints.battleSlots, "/v1/teams/:team/battle-slots");
    assert.equal(warmHealth.endpoints.judgeBattlePool, "/v1/judge/battle-pool/:board");

    const warmExp = Math.floor(warmNow / 1000) + 7200;
    const alphaTok = await mintTeamApiToken({
      team: "apex-zero",
      secret: warmEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: warmExp,
    });
    const betaTok = await mintTeamApiToken({
      team: "drift-tensor",
      secret: warmEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: warmExp,
    });

    const confBlockedSmall = await warmFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "confidential",
        board: "single_tt",
        team: "apex-zero",
        envelope: { schema: "rekart-tee-envelope/v1" },
      }),
    });
    assert.equal(confBlockedSmall.status, 503);
    assert.equal((await confBlockedSmall.json()).code, "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET");

    const confBlockedBin = await warmFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        privacyMode: "confidential",
        board: "single_tt",
        team: "apex-zero",
        envelopeHeader: { schema: "rekart-tee-envelope/v1" },
      }),
    });
    assert.equal(confBlockedBin.status, 503);
    assert.equal((await confBlockedBin.json()).code, "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET");

    // 21a2. Battle boards fail closed with 503 BATTLE_BOARD_NOT_OPEN_YET in Stage 0 (zero quota charge),
    //       and open automatically when SEASON_PHASE === "phase1_live"
    for (const blockedBattleBoard of ["battle_single", "battle_classic", "battle_hard", "battle_popular"]) {
      const batBlockedSmall = await warmFetch("https://api.arena.rekart.racing/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: blockedBattleBoard,
          team: "apex-zero",
          packageBase64: Buffer.from("PK\x03\x04battle").toString("base64"),
          packageSha256: crypto.createHash("sha256").update(Buffer.from("PK\x03\x04battle")).digest("hex"),
        }),
      });
      assert.equal(batBlockedSmall.status, 503, `Stage 0 must block ${blockedBattleBoard} on /v1/submissions`);
      assert.equal((await batBlockedSmall.json()).code, "BATTLE_BOARD_NOT_OPEN_YET");
    }
    const batBlockedBin = await warmFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "battle_single",
        team: "apex-zero",
        packageBytes: 1024,
        packageSha256: "0".repeat(64),
      }),
    });
    assert.equal(batBlockedBin.status, 503, "Stage 0 must block battle_single on /v1/submissions/uploads");
    assert.equal((await batBlockedBin.json()).code, "BATTLE_BOARD_NOT_OPEN_YET");
    const quotaAfterBlockedBattle = await (
      await warmFetch("https://api.arena.rekart.racing/v1/quota/apex-zero", {
        headers: { Authorization: `Bearer ${alphaTok}` },
      })
    ).json();
    assert.equal(quotaAfterBlockedBattle.used, 0, "Blocked Stage 0 battle upload must not deduct quota");
    assert.equal(quotaAfterBlockedBattle.remaining, DAILY_COMPUTE_POINTS_LIMIT);
    assert.equal(warmKv._map.size, 0, "Blocked Stage 0 battle uploads must not write any KV keys");
    assert.equal(dispatchCalls.length, 0, "Blocked Stage 0 battle uploads must not trigger repository_dispatch");

    const aliasBlocked = await warmFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "battle_classic_12",
        team: "apex-zero",
        packageBase64: Buffer.from("PK\x03\x04alias").toString("base64"),
        packageSha256: crypto.createHash("sha256").update(Buffer.from("PK\x03\x04alias")).digest("hex"),
      }),
    });
    assert.equal(aliasBlocked.status, 400, "Alias battle board ID must be rejected as INVALID_BOARD");
    assert.equal((await aliasBlocked.json()).code, "INVALID_BOARD");

    const defaultProdEnv = { ...warmEnv };
    delete defaultProdEnv.ALLOW_PREP_BATTLE;
    const defaultProdHealth = await (
      await handleArenaApiRequest(new Request("https://api.arena.rekart.racing/v1/health"), defaultProdEnv, warmNow)
    ).json();
    assert.equal(defaultProdHealth.battleBoardsOpen, false, "Production default without ALLOW_PREP_BATTLE must close battle boards");

    const p1Health = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/health"),
        { ...warmEnv, SEASON_PHASE: "phase1_live" },
        warmNow
      )
    ).json();
    assert.equal(p1Health.battleBoardsOpen, true, "Stage 1 phase1_live must automatically open battle boards");

    // 21a3. Regression: standard upload with team: null MUST resolve to auth.team (team token) or
    //       "anonymous-zip" (admin token), NEVER string "false" from nullish-coalesced (!isStandard && ...)!
    const nullTeamZip = Buffer.from("PK\x03\x04null-team-regression");
    const nullTeamSha = crypto.createHash("sha256").update(nullTeamZip).digest("hex");
    const nullTeamSmall = await warmFetch("https://api.arena.rekart.racing/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        trackId: "village_R01",
        team: null,
        packageBase64: nullTeamZip.toString("base64"),
        packageSha256: nullTeamSha,
      }),
    });
    assert.equal(nullTeamSmall.status, 201, "Standard small upload with team:null must fall back to auth.team");
    const nullTeamSmallJson = await nullTeamSmall.json();
    assert.equal(nullTeamSmallJson.team, "apex-zero");
    await warmFetch(`https://api.arena.rekart.racing/v1/submissions/${nullTeamSmallJson.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${alphaTok}` },
    });

    const nullTeamBinInit = await warmFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        trackId: "village_R01",
        team: null,
        packageBytes: nullTeamZip.byteLength,
        packageSha256: nullTeamSha,
      }),
    });
    assert.equal(nullTeamBinInit.status, 201, "Standard binary upload init with team:null must fall back to auth.team");
    const nullTeamBinJson = await nullTeamBinInit.json();
    const nullTeamBinSession = JSON.parse(warmKv._map.get(`upload:${nullTeamBinJson.uploadId}`) || "{}");
    assert.equal(nullTeamBinSession.team, "apex-zero");
    // Clean up pending upload session & reset alpha quota/dispatch log for clean 21b+ assertions
    warmKv._map.delete(`upload:${nullTeamBinJson.uploadId}`);
    warmKv._map.delete(`quota:apex-zero:${getUtc8DateKey(warmNow)}`);
    warmKv._map.delete("team_subs:apex-zero");
    dispatchCalls.length = 0;

    // 21b. POST /v1/admin/teams/seed (auth required, idempotent, preserves existing real teams)
    const unauthSeed = await warmFetch("https://api.arena.rekart.racing/v1/admin/teams/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({ teams: ["apex-zero"] }),
    });
    assert.equal(unauthSeed.status, 401);

    const seedRes1 = await warmFetch("https://api.arena.rekart.racing/v1/admin/teams/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({
        teams: [
          { teamSlug: "Apex-Zero", registeredAt: "2026-12-09T03:18:00.000Z" },
          { teamSlug: "drift-tensor", registeredAt: "2026-12-09T06:42:00.000Z" },
        ],
      }),
    });
    assert.equal(seedRes1.status, 200);
    const seedJson1 = await seedRes1.json();
    assert.equal(seedJson1.addedCount, 2);
    const seedRes2 = await warmFetch("https://api.arena.rekart.racing/v1/admin/teams/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({ teams: ["apex-zero", "veloce-rl"] }),
    });
    const seedJson2 = await seedRes2.json();
    assert.equal(seedJson2.addedCount, 1);
    assert.equal(seedJson2.skippedCount, 1);
    assert.equal(seedJson2.totalCount, 3);

    // 21c. Standard small + 10 MiB multi-part uploads enqueue into judge_queue:standard & fire repository_dispatch
    const subAlpha1 = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
      board: "single_tt",
      trackId: "village_R01",
      team: "apex-zero",
      token: alphaTok,
      standardPrivacyAcknowledged: true,
      fetchImpl: warmFetch,
    });
    assert.equal(subAlpha1.status, 201);
    const subBetaBig = await uploadStandardPackage("https://api.arena.rekart.racing", bigStdZip, {
      board: "single_tt",
      trackId: "village_R01",
      team: "drift-tensor",
      token: betaTok,
      standardPrivacyAcknowledged: true,
      fetchImpl: warmFetch,
    });
    assert.equal(subBetaBig.status, 201);
    const subAlphaCustomTrack = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
      board: "single_tt",
      trackId: "forest_R02",
      team: "apex-zero",
      token: alphaTok,
      standardPrivacyAcknowledged: true,
      fetchImpl: warmFetch,
    });
    assert.equal(subAlphaCustomTrack.status, 201);
    await Promise.all(pendingWaits);
    assert.equal(dispatchCalls.length, 3);
    assert.equal(dispatchCalls[0].url, "https://api.github.com/repos/p5hgryktp4/rekart-arena-ops/dispatches");
    assert.equal(dispatchCalls[0].body.event_type, "standard_submission_queued");

    // 21d. Judge claim rejects team tokens (401), claims with lease, reclaims after lease expires
    const badClaim = await warmFetch("https://api.arena.rekart.racing/v1/judge/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({ runnerId: "bad" }),
    });
    assert.equal(badClaim.status, 401);

    const claim1 = await (
      await warmFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "mac-mini-1", leaseMs: 60000 }),
      })
    ).json();
    assert.equal(claim1.ok, true);
    assert.equal(claim1.job.submissionId, subAlpha1.receipt.submissionId);
    assert.equal(claim1.job.attempts, 1);

    // Advance past lease expiry without publishing result -> reclaimed cleanly with attempts=2!
    warmNow += 65000;
    const claimReclaimed = await (
      await warmFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "mac-mini-2", leaseMs: 60000 }),
      })
    ).json();
    assert.equal(claimReclaimed.job.submissionId, subAlpha1.receipt.submissionId);
    assert.equal(claimReclaimed.job.attempts, 2);

    // Download 1-part package & verify exact bytes
    const pkg1Res = await warmFetch(`https://api.arena.rekart.racing${claimReclaimed.job.packageUrl}`, {
      headers: { Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
    });
    assert.equal(pkg1Res.status, 200);
    const pkg1Buf = Buffer.from(await pkg1Res.arrayBuffer());
    assert.equal(crypto.createHash("sha256").update(pkg1Buf).digest("hex"), sampleZipSha);

    // Report result for apex-zero (102,400 ms AI)
    const res1 = await (
      await warmFetch(`https://api.arena.rekart.racing${claimReclaimed.job.resultUrl}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 102400,
          tasTag: "AI",
          runnerId: "mac-mini-2",
          trackResults: [{ trackId: "village_R01", finished: true, finishTimeMs: 102400, attempts: 10 }],
        }),
      })
    ).json();
    assert.equal(res1.ok, true);
    assert.equal(res1.status, "scored");
    assert.equal(res1.leaderboard.rank, 1);

    // Claim & stream 10 MiB multi-part kv_binary package for drift-tensor (98,150 ms TAS -> takes #1!)
    const claim2 = await (
      await warmFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "mac-mini-2" }),
      })
    ).json();
    assert.equal(claim2.job.submissionId, subBetaBig.receipt.submissionId);
    const pkg2Res = await warmFetch(`https://api.arena.rekart.racing${claim2.job.packageUrl}`, {
      headers: { Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
    });
    assert.equal(pkg2Res.status, 200);
    const pkg2Buf = Buffer.from(await pkg2Res.arrayBuffer());
    assert.equal(pkg2Buf.byteLength, bigStdZip.byteLength);
    assert.equal(crypto.createHash("sha256").update(pkg2Buf).digest("hex"), bigStdSha);

    await warmFetch(`https://api.arena.rekart.racing${claim2.job.resultUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({ passed: true, finishTimeMs: 98150, tasTag: "TAS", runnerId: "mac-mini-2" }),
    });

    // Claim & score forest_R02 so scoredSingleTrackIds exposes it
    const claim3 = await (
      await warmFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "mac-mini-2" }),
      })
    ).json();
    await warmFetch(`https://api.arena.rekart.racing${claim3.job.resultUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({ passed: true, finishTimeMs: 95000, tasTag: "AI", runnerId: "mac-mini-2" }),
    });

    // 21e. GET /v1/leaderboard in Stage 0 MUST strip finishTimeMs server-side, preserve display casing & filter AI/TAS
    const lbWarmupAllRes = await warmFetch(
      "https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=all"
    );
    assert.equal(lbWarmupAllRes.headers.get("Vary"), "Authorization");
    const lbWarmupAll = await lbWarmupAllRes.json();
    assert.equal(lbWarmupAll.ok, true);
    assert.equal(lbWarmupAll.warmupRankOnly, true);
    assert.equal(lbWarmupAll.count, 2);
    assert.equal(lbWarmupAll.entries[0].team, "drift-tensor");
    assert.equal(lbWarmupAll.entries[0].rank, 1);
    assert.equal(lbWarmupAll.entries[0].tier, "challenger");
    assert.equal(lbWarmupAll.entries[0].tasTag, "TAS");
    assert.equal(lbWarmupAll.entries[0].finishTimeMs, undefined, "Stage 0 MUST strip finishTimeMs server-side!");
    assert.equal(lbWarmupAll.entries[0].submissionId, undefined, "Stage 0 MUST strip submissionId server-side!");
    assert.equal(lbWarmupAll.entries[0].isMine, undefined, "Anonymous viewer must not get isMine flag");
    assert.ok(
      "kartId" in lbWarmupAll.entries[0],
      "Stage 0 warmup entries must expose kartId (kart choice is public; only times stay hidden)"
    );
    assert.equal(lbWarmupAll.entries[0].kartId, null, "Warmup uploads without a kartId must surface kartId: null");
    assert.equal(lbWarmupAll.entries[1].team, "Apex-Zero"); // preserves display casing from registry
    assert.equal(lbWarmupAll.entries[1].rank, 2);
    assert.equal(lbWarmupAll.entries[1].finishTimeMs, undefined);
    assert.ok(lbWarmupAll.scoredSingleTrackIds.includes("village_R01"));
    assert.ok(lbWarmupAll.scoredSingleTrackIds.includes("forest_R02"));

    // 21e-2. Pre-Stage-1 own-time visibility: authenticated owner sees ONLY their own team's finishTimeMs!
    //   (a) Team Bearer token (`rekart_v1.*`) reveals own team only, others stay strictly stripped
    const lbWarmupTeamTok = await (
      await warmFetch("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=all", {
        headers: { Authorization: `Bearer ${alphaTok}` },
      })
    ).json();
    assert.equal(lbWarmupTeamTok.warmupRankOnly, true);
    assert.equal(lbWarmupTeamTok.entries[0].team, "drift-tensor");
    assert.equal(lbWarmupTeamTok.entries[0].finishTimeMs, undefined, "Other team's time MUST stay hidden");
    assert.equal(lbWarmupTeamTok.entries[0].isMine, undefined);
    assert.equal(lbWarmupTeamTok.entries[1].team, "Apex-Zero");
    assert.equal(lbWarmupTeamTok.entries[1].finishTimeMs, 102400, "Team token owner MUST see own submitted time");
    assert.equal(lbWarmupTeamTok.entries[1].isMine, true);

    //   (b) Web sessionToken (`rekart_sess_v1.*`) resolves owned teams via registry (and excludes seeded teams!)
    const ownerAHash = "11111111111111111111111111111111";
    const ownerBHash = "22222222222222222222222222222222";
    const sessOwnerA = await mintSessionToken({
      ownerHash: ownerAHash,
      secret: warmEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(warmNow / 1000) + 3600,
    });
    const sessOwnerB = await mintSessionToken({
      ownerHash: ownerBHash,
      secret: warmEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(warmNow / 1000) + 3600,
    });
    const sessZeroHash = await mintSessionToken({
      ownerHash: "00000000000000000000000000000000",
      secret: warmEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(warmNow / 1000) + 3600,
    });
    const sessExpiredA = await mintSessionToken({
      ownerHash: ownerAHash,
      secret: warmEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(warmNow / 1000) - 60,
    });

    // Register a real team for Owner A and score it on village_R01
    const regOwnerA = await (
      await warmFetch("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessOwnerA}` },
        body: JSON.stringify({ team: "OwnerA-Bot", entryType: "model", bio: "owner A", rulesAccepted: true }),
      })
    ).json();
    assert.equal(regOwnerA.ok, true);
    const subOwnerA = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
      board: "single_tt",
      trackId: "village_R01",
      team: "ownera-bot",
      token: regOwnerA.apiToken,
      standardPrivacyAcknowledged: true,
      fetchImpl: warmFetch,
    });
    assert.equal(subOwnerA.status, 201);
    const claimOwnerA = await (
      await warmFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "mac-mini-2" }),
      })
    ).json();
    assert.equal(claimOwnerA.job.submissionId, subOwnerA.receipt.submissionId);
    const resOwnerA = await (
      await warmFetch(`https://api.arena.rekart.racing${claimOwnerA.job.resultUrl}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ passed: true, finishTimeMs: 100500, tasTag: "AI", runnerId: "mac-mini-2" }),
      })
    ).json();
    assert.equal(resOwnerA.ok, true);

    const lbOwnerA = await (
      await warmFetch("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=all", {
        headers: { Authorization: `Bearer ${sessOwnerA}` },
      })
    ).json();
    assert.equal(lbOwnerA.warmupRankOnly, true);
    assert.equal(lbOwnerA.count, 3);
    assert.equal(lbOwnerA.entries[0].team, "drift-tensor");
    assert.equal(lbOwnerA.entries[0].finishTimeMs, undefined);
    assert.equal(lbOwnerA.entries[0].isMine, undefined);
    assert.equal(lbOwnerA.entries[1].team, "OwnerA-Bot");
    assert.equal(lbOwnerA.entries[1].finishTimeMs, 100500, "Logged-in web owner MUST see own submitted time in Stage 0");
    assert.equal(lbOwnerA.entries[1].isMine, true);
    assert.equal(lbOwnerA.entries[2].team, "Apex-Zero");
    assert.equal(lbOwnerA.entries[2].finishTimeMs, undefined);
    assert.equal(lbOwnerA.entries[2].isMine, undefined);

    // Owner B (no matching team) sees ZERO times
    const lbOwnerB = await (
      await warmFetch("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=all", {
        headers: { Authorization: `Bearer ${sessOwnerB}` },
      })
    ).json();
    assert.equal(lbOwnerB.entries.every((e) => e.finishTimeMs === undefined && e.isMine === undefined), true);

    // Crafted all-zero ownerHash session MUST NOT match seeded teams (seeded:true exclusion)
    const lbZeroSeed = await (
      await warmFetch("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=all", {
        headers: { Authorization: `Bearer ${sessZeroHash}` },
      })
    ).json();
    assert.equal(
      lbZeroSeed.entries.every((e) => e.finishTimeMs === undefined && e.isMine === undefined),
      true,
      "Seeded teams must never match a session ownerHash"
    );

    // Expired / tampered / admin tokens degrade gracefully to HTTP 200 masked public leaderboard (never 401/leak)
    for (const badAuth of [sessExpiredA, `${sessOwnerA}00`, warmEnv.API_ADMIN_TOKEN, "not-a-valid-token"]) {
      const badRes = await warmFetch(
        "https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=all",
        { headers: { Authorization: `Bearer ${badAuth}` } }
      );
      assert.equal(badRes.status, 200);
      const badDoc = await badRes.json();
      assert.equal(badDoc.warmupRankOnly, true);
      assert.equal(badDoc.entries.every((e) => e.finishTimeMs === undefined && e.isMine === undefined), true);
    }

    // Clean up OwnerA-Bot submission & team record so downstream assertions stay unchanged
    const delOwnerA = await warmFetch(`https://api.arena.rekart.racing/v1/submissions/${subOwnerA.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${regOwnerA.apiToken}` },
    });
    assert.equal(delOwnerA.status, 200);
    const regBeforeCleanup = JSON.parse(warmKv._map.get("registry:teams:v1"));
    regBeforeCleanup.teams = regBeforeCleanup.teams.filter((t) => t.teamSlug !== "OwnerA-Bot");
    warmKv._map.set("registry:teams:v1", JSON.stringify(regBeforeCleanup));

    const lbWarmupAi = await (
      await warmFetch("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=ai")
    ).json();
    assert.equal(lbWarmupAi.count, 1);
    assert.equal(lbWarmupAi.entries[0].team, "Apex-Zero");
    assert.equal(lbWarmupAi.entries[0].rank, 1);

    // Stage 1 (phase1_live) exposes exact finishTimeMs for everyone and marks owned row with isMine:true
    const p1Env = { ...warmEnv, SEASON_PHASE: "phase1_live" };
    // Copy board key for phase1 verification
    warmKv._map.set(
      "lb:phase1_live:single_tt:village_R01",
      warmKv._map.get("lb:phase0_prep:single_tt:village_R01")
    );
    const lbP1 = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01", {
          headers: { Authorization: `Bearer ${alphaTok}` },
        }),
        p1Env,
        warmNow
      )
    ).json();
    assert.equal(lbP1.warmupRankOnly, false);
    assert.equal(lbP1.entries[0].finishTimeMs, 98150);
    assert.equal(lbP1.entries[0].isMine, undefined);
    assert.equal(lbP1.entries[1].finishTimeMs, 102400);
    assert.equal(lbP1.entries[1].isMine, true);

    // Deleting a scored submission removes it cleanly from the leaderboard
    const delScored = await warmFetch(`https://api.arena.rekart.racing/v1/submissions/${subBetaBig.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${betaTok}` },
    });
    assert.equal(delScored.status, 200);
    const lbAfterDel = await (
      await warmFetch("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01")
    ).json();
    assert.equal(lbAfterDel.count, 1);
    assert.equal(lbAfterDel.entries[0].team, "Apex-Zero");

    // 21f. Negative security regressions (P1-1, P1-2, P1-5, P2-2, P2-5):
    //   - GET /package & POST /result reject team tokens (401)
    const teamPkgDeny = await warmFetch(`https://api.arena.rekart.racing${claimReclaimed.job.packageUrl}`, {
      headers: { Authorization: `Bearer ${alphaTok}` },
    });
    assert.equal(teamPkgDeny.status, 401);
    const teamResDeny = await warmFetch(`https://api.arena.rekart.racing${claimReclaimed.job.resultUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${alphaTok}` },
      body: JSON.stringify({ passed: true, finishTimeMs: 1000 }),
    });
    assert.equal(teamResDeny.status, 401);

    //   - Confidential submission MUST be rejected with 403 on BOTH /package AND /result!
    const confEnvAllowed = { ...warmEnv, ALLOW_PREP_CONFIDENTIAL: "1" };
    const confRootPemPath2 = path.join(tmpDir, "warm-root.pem");
    fs.writeFileSync(confRootPemPath2, confEnvAllowed.ATTESTATION_ROOT_PUBKEY_PEM, "utf8");
    const confSub2 = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      team: "apex-zero",
      token: alphaTok,
      expectedMeasurement: "a".repeat(64),
      rootKeyPath: confRootPemPath2,
      nowMs: warmNow,
      skipVerify: true,
      fetchImpl: (u, init = {}) => handleArenaApiRequest(new Request(u, init), confEnvAllowed, warmNow),
    });
    assert.equal(confSub2.ok, true, JSON.stringify(confSub2.errors));
    const confSubId = confSub2.upload.receipt.submissionId;

    const confPkgDeny = await warmFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${confSubId}/package`, {
      headers: { Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
    });
    assert.equal(confPkgDeny.status, 403);
    assert.equal((await confPkgDeny.json()).code, "CONFIDENTIAL_PACKAGE_FORBIDDEN");

    const confResDeny = await warmFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${confSubId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({ passed: true, finishTimeMs: 50000, runnerId: "mac-mini-2" }),
    });
    assert.equal(confResDeny.status, 403);
    assert.equal((await confResDeny.json()).code, "CONFIDENTIAL_PACKAGE_FORBIDDEN");

    //   - Stale runner / already-finalized result MUST return 409 (cannot clobber scored result!)
    const clobberScored = await warmFetch(`https://api.arena.rekart.racing${claimReclaimed.job.resultUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({ passed: false, failureCode: "STALE", runnerId: "mac-mini-1" }),
    });
    assert.equal(clobberScored.status, 409);
    assert.equal((await clobberScored.json()).code, "SUBMISSION_ALREADY_FINALIZED");

    //   - Mismatched lease holder while status==="running" MUST return 409 JUDGE_LEASE_LOST
    const leaseSub = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
      board: "single_tt",
      trackId: "village_R01",
      team: "apex-zero",
      token: alphaTok,
      standardPrivacyAcknowledged: true,
      fetchImpl: warmFetch,
    });
    assert.equal(leaseSub.status, 201);
    const leaseClaim = await (
      await warmFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "holder-runner" }),
      })
    ).json();
    const wrongRunnerRes = await warmFetch(`https://api.arena.rekart.racing${leaseClaim.job.resultUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({ passed: false, runnerId: "stale-runner" }),
    });
    assert.equal(wrongRunnerRes.status, 409);
    assert.equal((await wrongRunnerRes.json()).code, "JUDGE_LEASE_LOST");

    //   - POST /v1/admin/teams/seed accepts API_ADMIN_TOKEN (P1-2) and supports replaceSeeded without dropping real teams
    const adminSeedRes = await warmFetch("https://api.arena.rekart.racing/v1/admin/teams/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.API_ADMIN_TOKEN}` },
      body: JSON.stringify({ teams: ["zero-brake-99"] }),
    });
    assert.equal(adminSeedRes.status, 200);
    assert.equal((await adminSeedRes.json()).addedCount, 1);

    const existingRegBeforeReplace = JSON.parse(warmKv._map.get("registry:teams:v1"));
    existingRegBeforeReplace.teams.unshift({
      teamSlug: "real-user-team",
      bio: "",
      status: "registered",
      registeredAt: "2026-12-09T12:00:00.000Z",
      updatedAt: "2026-12-09T12:00:00.000Z",
      ownerHash: "f".repeat(32),
    });
    warmKv._map.set("registry:teams:v1", JSON.stringify(existingRegBeforeReplace));

    const badReplaceRes = await warmFetch("https://api.arena.rekart.racing/v1/admin/teams/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.API_ADMIN_TOKEN}` },
      body: JSON.stringify({ replaceSeeded: true, teams: ["veloce_rl", "../bad"] }),
    });
    assert.equal(badReplaceRes.status, 400);
    assert.equal((await badReplaceRes.json()).code, "INVALID_TEAM_SLUG");
    assert.equal(JSON.parse(warmKv._map.get("registry:teams:v1")).teams.length, 5);

    const replaceSeedRes = await warmFetch("https://api.arena.rekart.racing/v1/admin/teams/seed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${warmEnv.API_ADMIN_TOKEN}` },
      body: JSON.stringify({
        replaceSeeded: true,
        teams: [
          { teamSlug: "veloce_rl", registeredAt: "2026-12-09T09:15:00.000Z" },
          { teamSlug: "ZeroBrake99", registeredAt: "2026-12-10T08:11:00.000Z" },
          { teamSlug: "real-user-team" },
        ],
      }),
    });
    assert.equal(replaceSeedRes.status, 200);
    const replaceSeedJson = await replaceSeedRes.json();
    assert.equal(replaceSeedJson.replaceSeeded, true);
    assert.equal(replaceSeedJson.removedCount, 4);
    assert.equal(replaceSeedJson.addedCount, 2);
    assert.equal(replaceSeedJson.skippedCount, 1);
    assert.equal(replaceSeedJson.totalCount, 3);
    assert.deepEqual(replaceSeedJson.skipped, ["real-user-team"]);
    assert.deepEqual(
      JSON.parse(warmKv._map.get("registry:teams:v1")).teams.map((t) => t.teamSlug),
      ["real-user-team", "veloce_rl", "ZeroBrake99"]
    );

    //   - Fail-closed phase stripping: any non-phase1_live phase (e.g. "before_all") MUST strip others' finishTimeMs
    //     while allowing authenticated owners to view their own submitted time (P2-2)
    const beforeAllEnv = { ...warmEnv, SEASON_PHASE: "before_all" };
    warmKv._map.set("lb:before_all:single_tt:village_R01", warmKv._map.get("lb:phase0_prep:single_tt:village_R01"));
    const lbBeforeAll = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01"),
        beforeAllEnv,
        warmNow
      )
    ).json();
    assert.equal(lbBeforeAll.warmupRankOnly, true);
    assert.equal(lbBeforeAll.entries[0].finishTimeMs, undefined);
    const lbBeforeAllOwner = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01", {
          headers: { Authorization: `Bearer ${alphaTok}` },
        }),
        beforeAllEnv,
        warmNow
      )
    ).json();
    assert.equal(lbBeforeAllOwner.warmupRankOnly, true);
    assert.equal(lbBeforeAllOwner.entries[0].team, "Apex-Zero");
    assert.equal(lbBeforeAllOwner.entries[0].finishTimeMs, 102400);
    assert.equal(lbBeforeAllOwner.entries[0].isMine, true);

    //   - Bounded KV ops on /v1/judge/claim with 30 stale queue entries (P1-5: stays <= 25 KV ops < 50!)
    const backlogKv = makeCountingKv();
    const backlogEnv = { ...makeMockEnv(backlogKv), ALLOW_PREP_CONFIDENTIAL: "0" };
    const staleQueue = Array.from({ length: 30 }, (_, idx) => ({
      submissionId: `sub_stale_${String(idx).padStart(8, "0")}`,
      board: "single_tt",
      trackId: "village_R01",
      team: "apex-zero",
      phase: "phase0_prep",
      status: "queued",
      attempts: 0,
      leaseExpiresAt: 0,
    }));
    await backlogKv.put("judge_queue:standard", JSON.stringify(staleQueue));
    backlogKv.resetOps();
    const drain1 = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${backlogEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "drain-runner" }),
      }),
      backlogEnv,
      warmNow
    );
    const drain1Ops = backlogKv.getOps();
    assert.equal(drain1.status, 200);
    assert.ok(drain1Ops <= 25, `claim with 30 stale entries used ${drain1Ops} KV ops (must be <= 25 < 50)`);
    const drain1Body = await drain1.json();
    assert.equal(drain1Body.job, null);
    assert.equal(drain1Body.queueRemaining, 10);

    // 22. Multi-Model Freedom Suite:
    //     (a) Dual-track AI & TAS non-overwrite per team per board
    //     (b) weekly_tt -> single_tt auto-sync + opt-out (--no-sync-single)
    //     (c) GET /v1/teams/:team/submissions + POST /v1/submissions/:id/enter refcounted reuse + DELETE rollback
    //     (d) Persistent KV battle slots (auto-activate, switch, withdraw, delete cleanup, judge roster, Stage 0 guard)
    const flexKv = createMemoryKv();
    const flexNow = Date.parse("2026-12-22T10:00:00+08:00");
    const flexEnv = {
      ...makeMockEnv(flexKv),
      SEASON_PHASE: "phase1_live",
      ALLOW_PREP_CONFIDENTIAL: "0",
      ALLOW_PREP_BATTLE: "0",
    };
    const flexFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), flexEnv, flexNow);
    const flexExp = Math.floor(flexNow / 1000) + 7200;
    const flexAlphaTok = await mintTeamApiToken({
      team: "apex-zero",
      secret: flexEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: flexExp,
    });
    const flexBetaTok = await mintTeamApiToken({
      team: "drift-tensor",
      secret: flexEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: flexExp,
    });

    const uploadStdZip = async (tok, team, board, payloadStr, extra = {}) => {
      const buf = Buffer.from(`PK\x03\x04${String(payloadStr).padEnd(32, "_")}`);
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      const res = await flexFetch("https://api.arena.rekart.racing/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board,
          team,
          kartId: extra.kartId || "demo_kart",
          ...(extra.trackId ? { trackId: extra.trackId } : {}),
          ...(typeof extra.syncSingleTracks === "boolean" ? { syncSingleTracks: extra.syncSingleTracks } : {}),
          packageBase64: buf.toString("base64"),
          packageSha256: sha,
        }),
      });
      assert.equal(res.status, 201, `uploadStdZip failed for ${board}`);
      return { receipt: await res.json(), buf, sha };
    };
    const scoreStdSub = async (subId, { passed = true, finishTimeMs = 100000, tasTag = "AI", trackResults = [] } = {}) => {
      const res = await flexFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${subId}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ passed, finishTimeMs, tasTag, trackResults, runnerId: "flex-judge" }),
      });
      assert.equal(res.status, 200, `scoreStdSub failed for ${subId}`);
      return res.json();
    };

    // 22a. AI & TAS dual-track separation: same team's AI and TAS scores are ranked independently (neither covers the other!)
    const aiSlow = await uploadStdZip(flexAlphaTok, "apex-zero", "single_tt", "ai-slow-v1", { trackId: "village_R01" });
    await scoreStdSub(aiSlow.receipt.submissionId, { finishTimeMs: 120000, tasTag: "AI" });
    const aiFast = await uploadStdZip(flexAlphaTok, "apex-zero", "single_tt", "ai-fast-v2", { trackId: "village_R01" });
    await scoreStdSub(aiFast.receipt.submissionId, { finishTimeMs: 110000, tasTag: "AI" });
    const tasFastest = await uploadStdZip(flexAlphaTok, "apex-zero", "single_tt", "tas-fastest-v1", { trackId: "village_R01" });
    const tasScoreRes = await scoreStdSub(tasFastest.receipt.submissionId, { finishTimeMs: 95000, tasTag: "TAS" });
    assert.equal(tasScoreRes.leaderboard.rank, 1);
    assert.equal(tasScoreRes.leaderboard.totalEntries, 2, "TAS and AI entries for apex-zero must count as 2 independent leaderboard entries");

    const lbAll = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=all")).json();
    assert.equal(lbAll.count, 2, "Combined tas=all view MUST keep both TAS and AI entries for the same team without overwriting either");
    assert.equal(lbAll.entries[0].rank, 1);
    assert.equal(lbAll.entries[0].finishTimeMs, 95000);
    assert.equal(lbAll.entries[0].tasTag, "TAS");
    assert.equal(lbAll.entries[0].kartId, "demo_kart", "Phase 1 live entries must carry the submitted kartId for the portal kart column");
    assert.equal(lbAll.entries[1].rank, 2);
    assert.equal(lbAll.entries[1].finishTimeMs, 110000);
    assert.equal(lbAll.entries[1].tasTag, "AI");
    assert.equal(lbAll.entries[1].submissionId, aiFast.receipt.submissionId);

    const lbAi = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=ai")).json();
    assert.equal(lbAi.count, 1, "Pure AI filter must retain apex-zero AI record independently of TAS");
    assert.equal(lbAi.entries[0].finishTimeMs, 110000);
    assert.equal(lbAi.entries[0].tasTag, "AI");
    assert.equal(lbAi.entries[0].submissionId, aiFast.receipt.submissionId);

    const lbTas = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=tas")).json();
    assert.equal(lbTas.count, 1);
    assert.equal(lbTas.entries[0].finishTimeMs, 95000);
    assert.equal(lbTas.entries[0].tasTag, "TAS");

    // Reverse direction too: a faster AI submission for a second team MUST NOT cover its slower TAS record!
    const betaTas = await uploadStdZip(flexBetaTok, "drift-tensor", "single_tt", "beta-tas-slow", { trackId: "village_R01" });
    await scoreStdSub(betaTas.receipt.submissionId, { finishTimeMs: 115000, tasTag: "TAS" });
    const betaAi = await uploadStdZip(flexBetaTok, "drift-tensor", "single_tt", "beta-ai-fast", { trackId: "village_R01" });
    await scoreStdSub(betaAi.receipt.submissionId, { finishTimeMs: 100000, tasTag: "AI" });
    const lbAllWithBeta = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=all")).json();
    assert.equal(lbAllWithBeta.count, 4, "2 teams x (AI + TAS) must produce 4 independent rows");
    assert.deepEqual(
      lbAllWithBeta.entries.map((e) => `${e.team}:${e.tasTag}:${e.finishTimeMs}`),
      [
        "apex-zero:TAS:95000",
        "drift-tensor:AI:100000",
        "apex-zero:AI:110000",
        "drift-tensor:TAS:115000",
      ]
    );
    // Clean up beta's temporary entries so downstream §22 assertions see the exact same baseline
    await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${betaTas.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${flexBetaTok}` },
    });
    const lbAfterBetaTasDel = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=all")).json();
    assert.equal(lbAfterBetaTasDel.count, 3, "Deleting drift-tensor TAS must NOT affect drift-tensor AI");
    assert.equal(lbAfterBetaTasDel.entries.some((e) => e.team === "drift-tensor" && e.tasTag === "AI" && e.finishTimeMs === 100000), true);
    await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${betaAi.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${flexBetaTok}` },
    });

    // 22b. weekly_tt auto-syncs per-track times to single_tt by default, and respects syncSingleTracks: false opt-out
    const wkSync = await uploadStdZip(flexAlphaTok, "apex-zero", "weekly_tt", "wk-sync-default");
    assert.equal(wkSync.receipt.syncSingleTracks, true);
    const wkSyncScore = await scoreStdSub(wkSync.receipt.submissionId, {
      finishTimeMs: 198000,
      tasTag: "AI",
      trackResults: [
        { trackId: "china_R06", finished: true, finishTimeMs: 61000, attempts: 10 },
        { trackId: "camelot_R02", finished: true, finishTimeMs: 72000, attempts: 10 },
        { trackId: "castle_R02", finished: true, finishTimeMs: 65000, attempts: 10 },
      ],
    });
    assert.deepEqual(wkSyncScore.syncedSingleTracks, ["china_R06", "camelot_R02", "castle_R02"]);
    const lbChina = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=china_R06")).json();
    assert.equal(lbChina.count, 1);
    assert.equal(lbChina.entries[0].finishTimeMs, 61000);
    assert.ok(lbChina.scoredSingleTrackIds.includes("china_R06"));

    const wkNoSync = await uploadStdZip(flexBetaTok, "drift-tensor", "weekly_tt", "wk-opt-out", { syncSingleTracks: false });
    assert.equal(wkNoSync.receipt.syncSingleTracks, false);
    const wkNoSyncScore = await scoreStdSub(wkNoSync.receipt.submissionId, {
      finishTimeMs: 190000,
      tasTag: "AI",
      trackResults: [
        { trackId: "china_R06", finished: true, finishTimeMs: 58000, attempts: 10 },
        { trackId: "camelot_R02", finished: true, finishTimeMs: 68000, attempts: 10 },
        { trackId: "castle_R02", finished: true, finishTimeMs: 64000, attempts: 10 },
      ],
    });
    assert.equal(wkNoSyncScore.syncedSingleTracks, undefined);
    const lbChinaAfterNoSync = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=china_R06")).json();
    assert.equal(lbChinaAfterNoSync.count, 1, "syncSingleTracks=false must NOT touch single_tt leaderboard");

    // 22c. List team submissions + zero-reupload POST /v1/submissions/:id/enter (refcounted blob) + DELETE rollback
    const listDeny = await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/submissions", {
      headers: { Authorization: `Bearer ${flexBetaTok}` },
    });
    assert.equal(listDeny.status, 403);
    const listAlpha = await (
      await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/submissions", {
        headers: { Authorization: `Bearer ${flexAlphaTok}` },
      })
    ).json();
    assert.equal(listAlpha.ok, true);
    assert.ok(listAlpha.count >= 4);

    // Reuse aiSlow (120000ms) on classic_tt without re-uploading bytes!
    const enterDenyOther = await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${aiSlow.receipt.submissionId}/enter`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexBetaTok}` },
      body: JSON.stringify({ board: "classic_tt" }),
    });
    assert.equal(enterDenyOther.status, 403);

    const enterClassicRes = await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${aiSlow.receipt.submissionId}/enter`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
      body: JSON.stringify({ board: "classic_tt" }),
    });
    assert.equal(enterClassicRes.status, 201);
    const enterClassic = await enterClassicRes.json();
    assert.equal(enterClassic.reusedFrom, aiSlow.receipt.submissionId);
    assert.equal(enterClassic.uploadMode, "model_reuse");
    assert.equal(enterClassic.costPoints, BOARD_COSTS.classic_tt);
    assert.equal(enterClassic.blobId, aiSlow.receipt.submissionId);

    // Judge package download for reused submission serves exact original ZIP bytes
    const reusedPkgRes = await flexFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${enterClassic.submissionId}/package`, {
      headers: { Authorization: `Bearer ${flexEnv.JUDGE_RUNNER_SECRET}` },
    });
    assert.equal(reusedPkgRes.status, 200);
    const reusedPkgBytes = Buffer.from(await reusedPkgRes.arrayBuffer());
    assert.equal(Buffer.compare(reusedPkgBytes, aiSlow.buf), 0);

    // Deleting aiFast (110000ms) MUST automatically roll back single_tt:village_R01 AI record to aiSlow (120000ms)!
    const delFastRes = await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${aiFast.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${flexAlphaTok}` },
    });
    assert.equal(delFastRes.status, 200);
    assert.equal((await delFastRes.json()).blobDeleted, true);
    const lbAiRolledBack = await (await flexFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=ai")).json();
    assert.equal(lbAiRolledBack.count, 1, "Deleting fastest AI record must automatically restore next-best AI submission");
    assert.equal(lbAiRolledBack.entries[0].submissionId, aiSlow.receipt.submissionId);
    assert.equal(lbAiRolledBack.entries[0].finishTimeMs, 120000);

    // Deleting source aiSlow while enterClassic still references the shared blob MUST preserve the blob!
    const delSrcRes = await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${aiSlow.receipt.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${flexAlphaTok}` },
    });
    assert.equal(delSrcRes.status, 200);
    assert.equal((await delSrcRes.json()).blobDeleted, false, "Shared blob must stay intact while reused submission exists");
    const reusedPkgAfterSrcDel = await flexFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${enterClassic.submissionId}/package`, {
      headers: { Authorization: `Bearer ${flexEnv.JUDGE_RUNNER_SECRET}` },
    });
    assert.equal(reusedPkgAfterSrcDel.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await reusedPkgAfterSrcDel.arrayBuffer()), aiSlow.buf), 0);

    // Deleting the last referencing submission frees the blob cleanly
    const delLastRefRes = await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${enterClassic.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${flexAlphaTok}` },
    });
    assert.equal(delLastRefRes.status, 200);
    assert.equal((await delLastRefRes.json()).blobDeleted, true);
    assert.equal(flexKv._map.has(`pkg_bin:${aiSlow.receipt.submissionId}:0`), false);

    // 22d. Persistent Gateway Battle Slots: auto-activation, switch, withdraw, delete cleanup, judge roster & Stage 0 guard
    const bat1 = await uploadStdZip(flexAlphaTok, "apex-zero", "battle_single", "battle-model-1", { kartId: "practicev1" });
    const bat1Score = await scoreStdSub(bat1.receipt.submissionId, { finishTimeMs: 102000, tasTag: "AI" });
    assert.equal(bat1Score.battleSlot.submissionId, bat1.receipt.submissionId);
    assert.equal(bat1Score.battleSlot.replacedSubmissionId, null);

    const bat2 = await uploadStdZip(flexAlphaTok, "apex-zero", "battle_single", "battle-model-2", { kartId: "demo_kart" });
    const bat2Score = await scoreStdSub(bat2.receipt.submissionId, { finishTimeMs: 99000, tasTag: "AI" });
    assert.equal(bat2Score.battleSlot.submissionId, bat2.receipt.submissionId);
    assert.equal(bat2Score.battleSlot.replacedSubmissionId, bat1.receipt.submissionId);

    // Switch back to bat1 without paying quota
    const quotaBeforeSwitch = await (await flexFetch("https://api.arena.rekart.racing/v1/quota/apex-zero")).json();
    const switchBackRes = await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots/battle_single", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
      body: JSON.stringify({ submissionId: bat1.receipt.submissionId }),
    });
    assert.equal(switchBackRes.status, 200);
    const switchBack = await switchBackRes.json();
    assert.equal(switchBack.slot.submissionId, bat1.receipt.submissionId);
    assert.equal(switchBack.slot.replacedSubmissionId, bat2.receipt.submissionId);
    const quotaAfterSwitch = await (await flexFetch("https://api.arena.rekart.racing/v1/quota/apex-zero")).json();
    assert.equal(quotaAfterSwitch.used, quotaBeforeSwitch.used, "Switching qualified battle slot must cost 0 points");

    // Reject switching to wrong board (weekly_tt)
    const wrongBoardSwitch = await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots/battle_single", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
      body: JSON.stringify({ submissionId: wkSync.receipt.submissionId }),
    });
    assert.equal(wrongBoardSwitch.status, 400);
    assert.equal((await wrongBoardSwitch.json()).code, "BOARD_MISMATCH");

    // Judge battle-pool roster returns active standard model with packageUrl
    const judgeRoster = await (
      await flexFetch("https://api.arena.rekart.racing/v1/judge/battle-pool/battle_single", {
        headers: { Authorization: `Bearer ${flexEnv.JUDGE_RUNNER_SECRET}` },
      })
    ).json();
    assert.equal(judgeRoster.ok, true);
    assert.equal(judgeRoster.count, 1);
    assert.equal(judgeRoster.entries[0].submissionId, bat1.receipt.submissionId);
    assert.equal(judgeRoster.entries[0].packageUrl, `/v1/judge/submissions/${bat1.receipt.submissionId}/package`);

    // Withdraw from battle_single without affecting TT leaderboard
    const withdrawRes = await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots/battle_single", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${flexAlphaTok}` },
    });
    assert.equal(withdrawRes.status, 200);
    assert.equal((await withdrawRes.json()).hadActiveModel, true);
    const slotsAfterWithdraw = await (
      await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots", {
        headers: { Authorization: `Bearer ${flexAlphaTok}` },
      })
    ).json();
    assert.equal(slotsAfterWithdraw.slots.battle_single, null);
    assert.equal(slotsAfterWithdraw.eligibleByBoard.battle_single.length, 2);

    // Stage 0 blocks battle slot activation with 503 BATTLE_BOARD_NOT_OPEN_YET
    const stage0BattlePut = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots/battle_single", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
        body: JSON.stringify({ submissionId: bat1.receipt.submissionId }),
      }),
      { ...flexEnv, SEASON_PHASE: "phase0_prep" },
      flexNow
    );
    assert.equal(stage0BattlePut.status, 503);
    assert.equal((await stage0BattlePut.json()).code, "BATTLE_BOARD_NOT_OPEN_YET");

    // 22e. Security & Free-tier 50-KV-op regressions from T2 review:
    //   - Cross-team battle-slots 403, unqualified 409, cross-phase 409 PHASE_MISMATCH, Stage 0 POST /enter 503
    const crossTeamSlots = await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots", {
      headers: { Authorization: `Bearer ${flexBetaTok}` },
    });
    assert.equal(crossTeamSlots.status, 403);
    const unqualBat = await uploadStdZip(flexAlphaTok, "apex-zero", "battle_single", "unqualified-battle-model");
    const unqualPut = await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots/battle_single", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
      body: JSON.stringify({ submissionId: unqualBat.receipt.submissionId }),
    });
    assert.equal(unqualPut.status, 409);
    assert.equal((await unqualPut.json()).code, "QUALIFIER_NOT_PASSED");

    const phase0BatMeta = JSON.parse(flexKv._map.get(`meta:${bat1.receipt.submissionId}`));
    flexKv._map.set(`meta:sub_20261210_phase0bat1`, JSON.stringify({ ...phase0BatMeta, submissionId: "sub_20261210_phase0bat1", phase: "phase0_prep" }));
    const phaseMismatchPut = await flexFetch("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots/battle_single", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
      body: JSON.stringify({ submissionId: "sub_20261210_phase0bat1" }),
    });
    assert.equal(phaseMismatchPut.status, 409);
    assert.equal((await phaseMismatchPut.json()).code, "PHASE_MISMATCH");

    const stage0EnterBat = await handleArenaApiRequest(
      new Request(`https://api.arena.rekart.racing/v1/submissions/${wkSync.receipt.submissionId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
        body: JSON.stringify({ board: "battle_single" }),
      }),
      { ...flexEnv, SEASON_PHASE: "phase0_prep" },
      flexNow
    );
    assert.equal(stage0EnterBat.status, 503);
    assert.equal((await stage0EnterBat.json()).code, "BATTLE_BOARD_NOT_OPEN_YET");

    //   - Monotonic blob_refs.permanent: TT -> battle -> TT MUST stay permanent with NO TTL downgrade!
    const ttBase = await uploadStdZip(flexAlphaTok, "apex-zero", "single_tt", "monotonic-perm-base", { trackId: "village_R01" });
    const permEnterBat = await (
      await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${ttBase.receipt.submissionId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
        body: JSON.stringify({ board: "battle_single" }),
      })
    ).json();
    assert.equal(permEnterBat.ok, true);
    const permEnterTt2 = await (
      await flexFetch(`https://api.arena.rekart.racing/v1/submissions/${ttBase.receipt.submissionId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexAlphaTok}` },
        body: JSON.stringify({ board: "classic_tt" }),
      })
    ).json();
    assert.equal(permEnterTt2.ok, true);
    const refsKeyMonotonic = `blob_refs:${ttBase.receipt.submissionId}`;
    const refsParsed = JSON.parse(flexKv._map.get(refsKeyMonotonic));
    assert.equal(refsParsed.permanent, true, "blob_refs.permanent must remain monotonically true after subsequent TT reuse");
    assert.equal(flexKv._putOpts.get(refsKeyMonotonic), null, "Permanent blob_refs must NOT have expirationTtl");

    //   - Confidential R2 reuse onto battle_single promotes KV cipher_hdr:<blobId> to permanent (no expirationTtl)
    const r2ConfKv = createMemoryKv();
    const r2ConfBucket = createMemoryR2();
    const r2ConfEnv = { ...makeMockEnv(r2ConfKv), ARENA_R2: r2ConfBucket, SEASON_PHASE: "phase1_live", ALLOW_PREP_CONFIDENTIAL: "1", ALLOW_PREP_BATTLE: "1" };
    const r2ConfBlobId = "sub_20261222_r2conf01";
    r2ConfBucket.putDirect(`cipher/${r2ConfBlobId}/payload.bin`, Buffer.from("cipher-bytes-r2-test"));
    await r2ConfKv.put(`cipher_hdr:${r2ConfBlobId}`, JSON.stringify({ schema: "rekart-tee-envelope/v1" }), { expirationTtl: 3600 });
    await r2ConfKv.put(
      `meta:${r2ConfBlobId}`,
      JSON.stringify({
        submissionId: r2ConfBlobId,
        privacyMode: "confidential",
        payloadKind: "tee_ciphertext",
        storageBackend: "r2",
        r2Key: `cipher/${r2ConfBlobId}/payload.bin`,
        team: "apex-zero",
        board: "single_tt",
        retentionPolicy: "ttl_45d",
        measurementSha256: r2ConfEnv.TEE_MEASUREMENT_SHA256,
        launchMeasurementSha384: r2ConfEnv.TEE_LAUNCH_MEASUREMENT_SHA384,
        ciphertextBytes: 20,
        ciphertextSha256: "c".repeat(64),
        envelopeSchema: "rekart-tee-envelope/v1",
      }),
      { expirationTtl: 3600 }
    );
    const r2ConfTok = await mintTeamApiToken({ team: "apex-zero", secret: r2ConfEnv.API_TOKEN_SIGNING_SECRET, expUnixSec: flexExp });
    const r2PromRes = await handleArenaApiRequest(
      new Request(`https://api.arena.rekart.racing/v1/submissions/${r2ConfBlobId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${r2ConfTok}` },
        body: JSON.stringify({ board: "battle_single" }),
      }),
      r2ConfEnv,
      flexNow
    );
    assert.equal(r2PromRes.status, 201);
    assert.equal(r2ConfKv._putOpts.get(`cipher_hdr:${r2ConfBlobId}`), null, "Confidential R2 cipher_hdr must be promoted to permanent on battle reuse");

    //   - Bounded KV ops (< 50) across hard_tt 19-track sync, list submissions/battle-slots, DELETE rollback, and team purge
    const flexBudgetKv = makeCountingKv();
    const flexBudgetEnv = { ...makeMockEnv(flexBudgetKv), SEASON_PHASE: "phase1_live", ALLOW_PREP_CONFIDENTIAL: "0" };
    const flexBudgetTok = await mintTeamApiToken({ team: "apex-zero", secret: flexBudgetEnv.API_TOKEN_SIGNING_SECRET, expUnixSec: flexExp });
    const hardZip = Buffer.from("PK\x03\x04hard-tt-19-tracks-budget-check-00000000");
    const hardSha = crypto.createHash("sha256").update(hardZip).digest("hex");
    const hardUp = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/submissions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexBudgetTok}` },
          body: JSON.stringify({
            schema: UPLOAD_REQUEST_SCHEMA,
            privacyMode: "standard",
            standardPrivacyAcknowledged: true,
            board: "hard_tt",
            team: "apex-zero",
            syncSingleTracks: true,
            packageBase64: hardZip.toString("base64"),
            packageSha256: hardSha,
          }),
        }),
        flexBudgetEnv,
        flexNow
      )
    ).json();
    const hard19Tracks = Array.from({ length: 19 }, (_, idx) => ({
      trackId: `mine_R${String(idx + 1).padStart(2, "0")}`,
      finished: true,
      finishTimeMs: 70000 + idx * 100,
      attempts: 10,
    }));
    flexBudgetKv.resetOps();
    const hardRes = await handleArenaApiRequest(
      new Request(`https://api.arena.rekart.racing/v1/judge/submissions/${hardUp.submissionId}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${flexBudgetEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ passed: true, finishTimeMs: 1350000, tasTag: "AI", trackResults: hard19Tracks, runnerId: "budget-judge" }),
      }),
      flexBudgetEnv,
      flexNow
    );
    const hardResOps = flexBudgetKv.getOps();
    assert.equal(hardRes.status, 200);
    assert.ok(hardResOps < 50, `hard_tt 19-track sync used ${hardResOps} KV ops (must be < 50)`);

    // Seed 50 team submissions and verify list, battle-slots, DELETE rollback, and purge all stay < 50 KV ops
    const fakeTeamSubs = [hardUp.submissionId];
    for (let i = 0; i < 49; i += 1) {
      const fid = `sub_20261222_many${String(i).padStart(4, "0")}`;
      fakeTeamSubs.push(fid);
      await flexBudgetKv.put(`meta:${fid}`, JSON.stringify({ submissionId: fid, team: "apex-zero", board: "single_tt", trackId: "village_R01", phase: "phase1_live", status: "scored", privacyMode: "standard", payloadKind: "standard_zip", storageBackend: "kv-binary", partCount: 1, evaluation: { passed: true, finishTimeMs: 120000 + i * 10, tasTag: "AI", evaluatedAt: "2026-12-22T02:00:00Z" } }));
    }
    await flexBudgetKv.put("team_subs:apex-zero", JSON.stringify(fakeTeamSubs));

    flexBudgetKv.resetOps();
    const listBudgetRes = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/teams/apex-zero/submissions", {
        headers: { Authorization: `Bearer ${flexBudgetTok}` },
      }),
      flexBudgetEnv,
      flexNow
    );
    assert.equal(listBudgetRes.status, 200);
    assert.ok(flexBudgetKv.getOps() < 50, `GET /teams/:team/submissions used ${flexBudgetKv.getOps()} KV ops (must be < 50)`);

    flexBudgetKv.resetOps();
    const slotsBudgetRes = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/teams/apex-zero/battle-slots", {
        headers: { Authorization: `Bearer ${flexBudgetTok}` },
      }),
      flexBudgetEnv,
      flexNow
    );
    assert.equal(slotsBudgetRes.status, 200);
    assert.ok(flexBudgetKv.getOps() < 50, `GET /teams/:team/battle-slots used ${flexBudgetKv.getOps()} KV ops (must be < 50)`);

    flexBudgetKv.resetOps();
    const delBudgetRes = await handleArenaApiRequest(
      new Request(`https://api.arena.rekart.racing/v1/submissions/${hardUp.submissionId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${flexBudgetTok}` },
      }),
      flexBudgetEnv,
      flexNow
    );
    assert.equal(delBudgetRes.status, 200);
    assert.ok(flexBudgetKv.getOps() < 50, `DELETE hard_tt with 19 synced tracks + 49 remaining subs used ${flexBudgetKv.getOps()} KV ops (must be < 50)`);

    flexBudgetKv.resetOps();
    const purgeBudgetRes = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/teams/apex-zero/purge", {
        method: "POST",
        headers: { Authorization: `Bearer ${flexBudgetTok}` },
      }),
      flexBudgetEnv,
      flexNow
    );
    assert.equal(purgeBudgetRes.status, 200);
    assert.ok(flexBudgetKv.getOps() < 50, `POST /teams/:team/purge used ${flexBudgetKv.getOps()} KV ops (must be < 50)`);

    // 23. Confidential Channel Gateway Suite:
    //     (a) Dedicated CONFIDENTIAL_JUDGE_SECRET fail-closed 503 & strict separation from JUDGE_RUNNER_SECRET (401)
    //     (b) POST /v1/judge/confidential/attestation/publish + GET /v1/attestation (sev_snp_live KV + fallback) + /v1/health
    //     (c) Enqueue into judge_queue:confidential across POST /submissions (kv-json), binary /complete (kv-binary & r2), and POST /enter
    //     (d) Strict cross-channel 403 blocks (standard <-> confidential) on claim/package/envelope/result
    //     (e) Stream envelope across ALL 3 backends (kv-json, multi-part kv-binary, r2) + shared leaderboard/weekly sync/battle pool
    //     (f) Lease reclaim, 409 JUDGE_LEASE_LOST, 409 SUBMISSION_ALREADY_FINALIZED, DELETE/purge queue cleanup, and < 50 KV ops!
    const confKv = createMemoryKv();
    const confNowBase = Date.parse("2026-12-23T19:00:00+08:00");
    let confNow = confNowBase;
    const confSecret = "confidential-sev-snp-runner-secret-9876543210";
    const confBaseEnv = {
      ...makeMockEnv(confKv),
      SEASON_PHASE: "phase1_live",
      ENCLAVE_MODE: "sev_snp_live",
      CONFIDENTIAL_JUDGE_SECRET: confSecret,
    };
    const confFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), confBaseEnv, confNow);
    const confExp = Math.floor(confNow / 1000) + 7200;
    const confTeamTok = await mintTeamApiToken({
      team: "sev-team",
      secret: confBaseEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: confExp,
    });
    const confStdTeamTok = await mintTeamApiToken({
      team: "std-team",
      secret: confBaseEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: confExp,
    });

    // 23a. Fail-closed 503 when CONFIDENTIAL_JUDGE_SECRET is unset & /v1/health confidentialChannelReady=false
    const unconfiguredConfEnv = { ...confBaseEnv, CONFIDENTIAL_JUDGE_SECRET: "" };
    const unconfHealth = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/health"),
        unconfiguredConfEnv,
        confNow
      )
    ).json();
    assert.equal(unconfHealth.confidentialChannelReady, false);
    assert.equal(unconfHealth.confidentialJudgeConfigured, false);
    assert.equal(unconfHealth.confidentialEndpoints.claim, "/v1/judge/confidential/claim");
    assert.equal(
      unconfHealth.confidentialEndpoints.envelope,
      "/v1/judge/confidential/submissions/:id/envelope"
    );
    assert.equal(
      unconfHealth.confidentialEndpoints.result,
      "/v1/judge/confidential/submissions/:id/result"
    );
    assert.equal(
      unconfHealth.confidentialEndpoints.publishAttestation,
      "/v1/judge/confidential/attestation/publish"
    );

    for (const [method, ep] of [
      ["POST", "/v1/judge/confidential/claim"],
      ["GET", "/v1/judge/confidential/submissions/sub_20261223_00000001/envelope"],
      ["POST", "/v1/judge/confidential/submissions/sub_20261223_00000001/result"],
      ["POST", "/v1/judge/confidential/attestation/publish"],
    ]) {
      const r503 = await handleArenaApiRequest(
        new Request(`https://api.arena.rekart.racing${ep}`, {
          method,
          headers: { Authorization: `Bearer ${confSecret}` },
        }),
        unconfiguredConfEnv,
        confNow
      );
      assert.equal(r503.status, 503, `Expected 503 on ${ep} when CONFIDENTIAL_JUDGE_SECRET unset`);
      assert.equal((await r503.json()).code, "CONFIDENTIAL_JUDGE_AUTH_NOT_CONFIGURED");
    }

    // Strict secret separation: JUDGE_RUNNER_SECRET & team token MUST get 401 on confidential endpoints;
    // CONFIDENTIAL_JUDGE_SECRET MUST get 401 on standard endpoints!
    for (const badTok of [confBaseEnv.JUDGE_RUNNER_SECRET, confTeamTok]) {
      const r401 = await confFetch("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${badTok}` },
        body: JSON.stringify({ runnerId: "rogue" }),
      });
      assert.equal(r401.status, 401);
      assert.equal((await r401.json()).code, "CONFIDENTIAL_JUDGE_AUTH_INVALID");
    }
    const confSecretOnStdClaim = await confFetch("https://api.arena.rekart.racing/v1/judge/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
      body: JSON.stringify({ runnerId: "cross" }),
    });
    assert.equal(confSecretOnStdClaim.status, 401);
    assert.equal((await confSecretOnStdClaim.json()).code, "JUDGE_AUTH_INVALID");

    // 23b. P1-6 fail-closed 503 in sev_snp_live before KV publish (NEVER fall back to static env!),
    //      then P2-2 raw SNP report verification + publish live hardware attestation + gateway_prep+ALLOW_PREP_CONFIDENTIAL KV serving!
    const prePublishAttRes = await confFetch(
      "https://api.arena.rekart.racing/v1/attestation?nonce=pre_publish_nonce_01"
    );
    assert.equal(prePublishAttRes.status, 503, "sev_snp_live MUST fail closed 503 before live KV attestation publish (P1-6)");
    assert.equal((await prePublishAttRes.json()).code, "LIVE_ATTESTATION_NOT_PUBLISHED");

    const prePublishHealth = await (await confFetch("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(prePublishHealth.confidentialChannelReady, false);
    assert.equal(prePublishHealth.confidentialSecretDistinct, true);
    assert.equal(prePublishHealth.liveHardwareAttestationPublished, false);

    // P2-1: Identical CONFIDENTIAL_JUDGE_SECRET === JUDGE_RUNNER_SECRET MUST fail closed 503
    const nonDistinctEnv = {
      ...confBaseEnv,
      CONFIDENTIAL_JUDGE_SECRET: confBaseEnv.JUDGE_RUNNER_SECRET,
    };
    const nonDistinctHealth = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/health"),
        nonDistinctEnv,
        confNow
      )
    ).json();
    assert.equal(nonDistinctHealth.confidentialSecretDistinct, false);
    assert.equal(nonDistinctHealth.confidentialJudgeConfigured, false);
    assert.equal(nonDistinctHealth.confidentialChannelReady, false);
    const nonDistinctClaim = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${confBaseEnv.JUDGE_RUNNER_SECRET}`,
        },
        body: JSON.stringify({ runnerId: "shared-secret" }),
      }),
      nonDistinctEnv,
      confNow
    );
    assert.equal(nonDistinctClaim.status, 503);
    assert.equal((await nonDistinctClaim.json()).code, "CONFIDENTIAL_JUDGE_SECRET_NOT_DISTINCT");

    // Nit-1: /v1/judge/confidential/claim rejects > 16 KiB body (413) and JSON array body (400)
    const oversizedClaimRes = await confFetch("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
      body: JSON.stringify({ runnerId: "big", pad: "x".repeat(20 * 1024) }),
    });
    assert.equal(oversizedClaimRes.status, 413);
    assert.equal((await oversizedClaimRes.json()).code, "BODY_TOO_LARGE");

    const arrayClaimRes = await confFetch("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
      body: JSON.stringify(["not", "an", "object"]),
    });
    assert.equal(arrayClaimRes.status, 400);
    assert.equal((await arrayClaimRes.json()).code, "INVALID_JSON");

    const liveRsa = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const liveMeas256 = "d".repeat(64);
    const liveMeas384 = "e".repeat(96);
    function makeMockSnpReportBase64(launchMeasHex, { debugEnabled = false } = {}) {
      const buf = Buffer.alloc(1184, 0);
      let policyLo = 1 << 16; // smtAllowed=1, migrateDisabled=1, debugDisabled=1
      if (debugEnabled) policyLo |= 1 << 19;
      buf.writeUInt32LE(policyLo >>> 0, 8);
      Buffer.from(launchMeasHex, "hex").copy(buf, 144);
      return buf.toString("base64");
    }
    const mockSnpReportB64 = makeMockSnpReportBase64(liveMeas384);
    const mockVcekPem = "-----BEGIN CERTIFICATE-----\nMIIBTESTVCEKCHAIN\n-----END CERTIFICATE-----";
    const mockKeyAtt = {
      provider: "gcp-cloud-kms",
      protectionLevel: "HSM",
      exportable: false,
      releasePolicyImmutable: true,
    };

    // P2-2: Reject missing/short snpReportBase64 (400 INVALID_SNP_REPORT)
    const missingReportPub = await confFetch(
      "https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          publicKeyPem: liveRsa.publicKey,
          snpReportBase64: Buffer.alloc(64).toString("base64"),
        }),
      }
    );
    assert.equal(missingReportPub.status, 400);
    assert.equal((await missingReportPub.json()).code, "INVALID_SNP_REPORT");

    // P2-2: Reject raw SNP report with policy bit 19 (debug enabled) set (400 DEBUG_ENABLED)
    const rawDbgReportPub = await confFetch(
      "https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          publicKeyPem: liveRsa.publicKey,
          snpReportBase64: makeMockSnpReportBase64(liveMeas384, { debugEnabled: true }),
        }),
      }
    );
    assert.equal(rawDbgReportPub.status, 400);
    assert.equal((await rawDbgReportPub.json()).code, "DEBUG_ENABLED");

    // P2-2: Reject raw SNP report whose measurement bytes 144..192 disagree with launchMeasurementSha384 (400 SNP_MEASUREMENT_MISMATCH)
    const mismatchReportPub = await confFetch(
      "https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          publicKeyPem: liveRsa.publicKey,
          snpReportBase64: makeMockSnpReportBase64("f".repeat(96)),
        }),
      }
    );
    assert.equal(mismatchReportPub.status, 400);
    assert.equal((await mismatchReportPub.json()).code, "SNP_MEASUREMENT_MISMATCH");

    // Reject debug-enabled policyFlags hardware attestation publish (400 DEBUG_ENABLED)
    const badDbgPub = await confFetch(
      "https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          publicKeyPem: liveRsa.publicKey,
          snpReportBase64: mockSnpReportB64,
          policyFlags: { debugDisabled: false },
        }),
      }
    );
    assert.equal(badDbgPub.status, 400);
    assert.equal((await badDbgPub.json()).code, "DEBUG_ENABLED");

    // Reject invalid non-RSA key (400 INVALID_PUBLIC_KEY)
    const badKeyPub = await confFetch(
      "https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          publicKeyPem: "not-a-valid-pem",
        }),
      }
    );
    assert.equal(badKeyPub.status, 400);
    assert.equal((await badKeyPub.json()).code, "INVALID_PUBLIC_KEY");

    const pubRes = await confFetch(
      "https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          publicKeyPem: liveRsa.publicKey,
          snpReportBase64: mockSnpReportB64,
          vcekCertChainPem: mockVcekPem,
          keyAttestation: mockKeyAtt,
          publishedAt: "2026-12-23T11:00:00.000Z",
        }),
      }
    );
    assert.equal(pubRes.status, 200);
    const pubBody = await pubRes.json();
    assert.equal(pubBody.ok, true);
    assert.equal(pubBody.key, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY);

    // /v1/health reflects live published attestation & confidentialChannelReady=true
    const liveHealth = await (await confFetch("https://api.arena.rekart.racing/v1/health")).json();
    assert.equal(liveHealth.confidentialChannelReady, true);
    assert.equal(liveHealth.liveHardwareAttestationPublished, true);
    assert.equal(liveHealth.measurementSha256, liveMeas256);
    assert.equal(liveHealth.launchMeasurementSha384, liveMeas384);

    // GET /v1/attestation in sev_snp_live returns fresh client nonce + Ed25519 signature + verbatim hardware report & publicKeyPem!
    const liveAtt = await (
      await confFetch("https://api.arena.rekart.racing/v1/attestation?nonce=client_fresh_nonce_77")
    ).json();
    assert.equal(liveAtt.attestationSource, "kv_sev_snp_live");
    assert.equal(liveAtt.nonce, "client_fresh_nonce_77");
    assert.equal(liveAtt.measurementSha256, liveMeas256);
    assert.equal(liveAtt.launchMeasurementSha384, liveMeas384);
    assert.equal(liveAtt.snpReportBase64, mockSnpReportB64);
    assert.equal(liveAtt.vcekCertChainPem, mockVcekPem);
    assert.deepEqual(liveAtt.keyAttestation, mockKeyAtt);
    assert.equal(liveAtt.publicKeyPem, liveRsa.publicKey.trim());
    assert.equal(liveAtt.pkTeePem, liveRsa.publicKey.trim());
    const verifiedLiveAtt = verifyAttestationReport(liveAtt, {
      expectedMeasurementSha256: liveMeas256,
      expectedLaunchMeasurementSha384: liveMeas384,
      expectedNonce: "client_fresh_nonce_77",
      trustedRootPublicKeyPem: confBaseEnv.ATTESTATION_ROOT_PUBKEY_PEM,
      nowMs: confNow,
    });
    assert.equal(verifiedLiveAtt.ok, true);

    // P1-6: gateway_prep + ALLOW_PREP_CONFIDENTIAL=1 ALSO serves live KV snapshot when published (smooth dry-run cutover!)
    const prepDryEnv = {
      ...confBaseEnv,
      ENCLAVE_MODE: "gateway_prep",
      ALLOW_PREP_CONFIDENTIAL: "1",
    };
    const prepDryAtt = await (
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/attestation?nonce=prep_dry_nonce_01"),
        prepDryEnv,
        confNow
      )
    ).json();
    assert.equal(prepDryAtt.attestationSource, "kv_sev_snp_live");
    assert.equal(prepDryAtt.measurementSha256, liveMeas256);
    assert.equal(prepDryAtt.launchMeasurementSha384, liveMeas384);
    assert.equal(prepDryAtt.publicKeyPem, liveRsa.publicKey.trim());

    // P0-3: Independent AND measurement verification (NEVER ok256 || ok384!)
    assert.equal(
      verifyEnvelopeMeasurements(
        { isJudgeSchema: true, envMeas256: liveMeas256, envMeas384: "" },
        liveMeas256,
        liveMeas384
      ).ok,
      false,
      "Must reject missing SHA-384 when active SHA-384 is configured"
    );
    assert.equal(
      verifyEnvelopeMeasurements(
        { isJudgeSchema: true, envMeas256: liveMeas256, envMeas384: "0".repeat(96) },
        liveMeas256,
        liveMeas384
      ).ok,
      false,
      "Must reject mismatched SHA-384 even when SHA-256 matches"
    );
    assert.equal(
      verifyEnvelopeMeasurements(
        { isJudgeSchema: true, envMeas256: "0".repeat(64), envMeas384: liveMeas384 },
        liveMeas256,
        liveMeas384
      ).ok,
      false,
      "Must reject mismatched SHA-256 even when SHA-384 matches"
    );
    assert.equal(
      verifyEnvelopeMeasurements(
        { isJudgeSchema: true, envMeas256: "", envMeas384: "0".repeat(96) },
        "",
        liveMeas384
      ).ok,
      false,
      "Must enforce active SHA-384 even when active SHA-256 is unset"
    );
    assert.equal(
      verifyEnvelopeMeasurements(
        { isJudgeSchema: true, envMeas256: liveMeas256, envMeas384: liveMeas384 },
        liveMeas256,
        liveMeas384
      ).ok,
      true
    );

    // HTTP-level P0-3 check: valid SHA-256 + wrong SHA-384 returns 409 MEASUREMENT_MISMATCH
    const badMeasPayload = Buffer.alloc(64, 0x77);
    const badMeasRes = await confFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confTeamTok}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "single_tt",
        team: "sev-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: "0".repeat(96),
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          ciphertextBytes: badMeasPayload.byteLength,
          ciphertextSha256: crypto.createHash("sha256").update(badMeasPayload).digest("hex"),
        },
      }),
    });
    assert.equal(badMeasRes.status, 409);
    assert.equal((await badMeasRes.json()).code, "MEASUREMENT_MISMATCH");

    // P1-1: Oversized canonical envelopeHeader (> 6144 bytes) -> 400 ENVELOPE_HEADER_TOO_LARGE,
    //       and arbitrary non-canonical bloat fields are stripped from persisted cipher_hdr:<id>!
    const bigHdrRes = await confFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confTeamTok}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "single_tt",
        team: "sev-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          aad: "A".repeat(7000),
          ciphertextBytes: badMeasPayload.byteLength,
          ciphertextSha256: crypto.createHash("sha256").update(badMeasPayload).digest("hex"),
        },
      }),
    });
    assert.equal(bigHdrRes.status, 400);
    assert.equal((await bigHdrRes.json()).code, "ENVELOPE_HEADER_TOO_LARGE");

    const stripInitRes = await confFetch("https://api.arena.rekart.racing/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confTeamTok}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        board: "single_tt",
        team: "sev-team",
        envelopeHeader: {
          schema: "rekart-tee-envelope/v1",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
          ivBase64: Buffer.alloc(12, 1).toString("base64"),
          authTagBase64: Buffer.alloc(16, 2).toString("base64"),
          ciphertextBytes: badMeasPayload.byteLength,
          ciphertextSha256: crypto.createHash("sha256").update(badMeasPayload).digest("hex"),
          evilInjectedField: "Z".repeat(8000),
        },
      }),
    });
    assert.equal(stripInitRes.status, 201);
    const stripInit = await stripInitRes.json();
    const storedStripSession = JSON.parse(confKv._map.get(`upload:${stripInit.uploadId}`));
    assert.equal("evilInjectedField" in storedStripSession.envelopeHeader, false, "Non-canonical fields must be stripped from envelopeHeader");
    assert.ok(Buffer.byteLength(JSON.stringify(storedStripSession.envelopeHeader), "utf8") <= 6144);
    await confFetch(`https://api.arena.rekart.racing/v1/submissions/uploads/${stripInit.uploadId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${confTeamTok}` },
    });

    // 23c. Enqueue across kv-json, multi-part kv-binary (9 MiB = 2 parts), r2, and POST /enter + standard isolation!
    const liveRootPemPath = path.join(tmpDir, "live-conf-root.pem");
    fs.writeFileSync(liveRootPemPath, confBaseEnv.ATTESTATION_ROOT_PUBKEY_PEM, "utf8");

    // (1) Standard submission in same gateway (must stay isolated in judge_queue:standard!)
    const stdPeerZip = Buffer.from("PK\x03\x04standard-peer-model-for-shared-lb-000000");
    const stdPeerUp = await uploadStandardPackage("https://api.arena.rekart.racing", stdPeerZip, {
      board: "single_tt",
      trackId: "village_R01",
      team: "std-team",
      token: confStdTeamTok,
      standardPrivacyAcknowledged: true,
      fetchImpl: confFetch,
    });
    assert.equal(stdPeerUp.status, 201);
    const stdPeerId = stdPeerUp.receipt.submissionId;

    // (2) Confidential kv-json small submission via submitSubmission
    const confJsonSub = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      trackId: "village_R01",
      team: "sev-team",
      token: confTeamTok,
      expectedMeasurement: liveMeas384,
      rootKeyPath: liveRootPemPath,
      nowMs: confNow,
      skipVerify: true,
      fetchImpl: confFetch,
    });
    assert.equal(confJsonSub.ok, true, JSON.stringify(confJsonSub.errors));
    const confJsonId = confJsonSub.upload.receipt.submissionId;
    assert.equal(confJsonSub.upload.receipt.storageBackend, "kv-json");

    // (3) Confidential multi-part kv-binary submission (9 MiB = 2 KV chunks)
    const bigPlainZip = Buffer.concat([
      Buffer.from("PK\x03\x04"),
      crypto.randomBytes(9 * 1024 * 1024),
    ]);
    const encBigKv = encryptSubmissionForTee(bigPlainZip, liveAtt, {
      expectedMeasurementSha256: liveMeas256,
      expectedLaunchMeasurementSha384: liveMeas384,
      expectedNonce: liveAtt.nonce,
      trustedRootPublicKeyPem: confBaseEnv.ATTESTATION_ROOT_PUBKEY_PEM,
      nowMs: confNow,
    });
    assert.equal(encBigKv.ok, true);
    const confBinUp = await uploadEncryptedEnvelopeBinary(
      "https://api.arena.rekart.racing",
      encBigKv.envelope,
      {
        board: "weekly_tt",
        team: "sev-team",
        token: confTeamTok,
        fetchImpl: confFetch,
      }
    );
    assert.equal(confBinUp.status, 201);
    const confBinId = confBinUp.receipt.submissionId;
    assert.equal(confBinUp.receipt.storageBackend, "kv-binary");
    assert.equal(confBinUp.receipt.partCount, 2);

    // (4) Confidential R2 submission (via ARENA_R2 multipart)
    const confR2Bucket = createMemoryR2();
    const confR2Env = { ...confBaseEnv, ARENA_R2: confR2Bucket };
    const confR2Fetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), confR2Env, confNow);
    const r2PlainZip = Buffer.concat([Buffer.from("PK\x03\x04"), crypto.randomBytes(64 * 1024)]);
    const encR2 = encryptSubmissionForTee(r2PlainZip, liveAtt, {
      expectedMeasurementSha256: liveMeas256,
      expectedLaunchMeasurementSha384: liveMeas384,
      expectedNonce: liveAtt.nonce,
      trustedRootPublicKeyPem: confBaseEnv.ATTESTATION_ROOT_PUBKEY_PEM,
      nowMs: confNow,
    });
    assert.equal(encR2.ok, true);
    const confR2Up = await uploadEncryptedEnvelopeBinary(
      "https://api.arena.rekart.racing",
      encR2.envelope,
      {
        board: "battle_single",
        team: "sev-team",
        token: confTeamTok,
        fetchImpl: confR2Fetch,
      }
    );
    assert.equal(confR2Up.status, 201);
    const confR2Id = confR2Up.receipt.submissionId;
    assert.equal(confR2Up.receipt.storageBackend, "r2");

    // (5) Reuse confidential kv-json submission onto classic_tt via POST /enter -> enqueues into judge_queue:confidential!
    const confReuseRes = await confFetch(
      `https://api.arena.rekart.racing/v1/submissions/${confJsonId}/enter`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confTeamTok}` },
        body: JSON.stringify({ board: "classic_tt" }),
      }
    );
    assert.equal(confReuseRes.status, 201);
    const confReuseId = (await confReuseRes.json()).submissionId;

    // Verify queue isolation: judge_queue:standard has ONLY stdPeerId; judge_queue:confidential has ONLY the 4 confidential IDs
    const stdQueueAfter = JSON.parse(confKv._map.get(JUDGE_QUEUE_STANDARD_KEY));
    const confQueueAfter = JSON.parse(confKv._map.get(JUDGE_QUEUE_CONFIDENTIAL_KEY));
    assert.deepEqual(
      stdQueueAfter.map((q) => q.submissionId),
      [stdPeerId]
    );
    assert.deepEqual(
      confQueueAfter.map((q) => q.submissionId),
      [confJsonId, confBinId, confR2Id, confReuseId]
    );

    // Cross-channel 403 assertions:
    //   - Confidential endpoints MUST reject standard submission with 403 STANDARD_PACKAGE_FORBIDDEN
    const stdOnConfEnv = await confFetch(
      `https://api.arena.rekart.racing/v1/judge/confidential/submissions/${stdPeerId}/envelope`,
      { headers: { Authorization: `Bearer ${confSecret}` } }
    );
    assert.equal(stdOnConfEnv.status, 403);
    assert.equal((await stdOnConfEnv.json()).code, "STANDARD_PACKAGE_FORBIDDEN");

    const stdOnConfRes = await confFetch(
      `https://api.arena.rekart.racing/v1/judge/confidential/submissions/${stdPeerId}/result`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({ passed: true, finishTimeMs: 90000, runnerId: "cvm-1" }),
      }
    );
    assert.equal(stdOnConfRes.status, 403);
    assert.equal((await stdOnConfRes.json()).code, "STANDARD_PACKAGE_FORBIDDEN");

    //   - Standard endpoints MUST STILL reject confidential submission with 403 CONFIDENTIAL_PACKAGE_FORBIDDEN
    const confOnStdPkg = await confFetch(
      `https://api.arena.rekart.racing/v1/judge/submissions/${confJsonId}/package`,
      { headers: { Authorization: `Bearer ${confBaseEnv.JUDGE_RUNNER_SECRET}` } }
    );
    assert.equal(confOnStdPkg.status, 403);
    assert.equal((await confOnStdPkg.json()).code, "CONFIDENTIAL_PACKAGE_FORBIDDEN");

    const confSecretOnConfPkg = await confFetch(
      `https://api.arena.rekart.racing/v1/judge/submissions/${confJsonId}/package`,
      { headers: { Authorization: `Bearer ${confSecret}` } }
    );
    assert.equal(confSecretOnConfPkg.status, 403);
    assert.equal((await confSecretOnConfPkg.json()).code, "CONFIDENTIAL_PACKAGE_FORBIDDEN");

    //   - Confidential TEE secret CAN download standard opponent packages for mixed-channel 8-car battles
    const confSecretOnStdPkg = await confFetch(
      `https://api.arena.rekart.racing/v1/judge/submissions/${stdPeerId}/package`,
      { headers: { Authorization: `Bearer ${confSecret}` } }
    );
    assert.equal(confSecretOnStdPkg.status, 200);
    assert.equal(confSecretOnStdPkg.headers.get("content-type"), "application/zip");
    assert.ok((await confSecretOnStdPkg.arrayBuffer()).byteLength > 0);

    const confOnStdRes = await confFetch(
      `https://api.arena.rekart.racing/v1/judge/submissions/${confJsonId}/result`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confBaseEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ passed: true, finishTimeMs: 90000, runnerId: "mac-mini" }),
      }
    );
    assert.equal(confOnStdRes.status, 403);
    assert.equal((await confOnStdRes.json()).code, "CONFIDENTIAL_PACKAGE_FORBIDDEN");

    // Score standard submission via standard channel (101,000 ms AI) and confirm standard claim drains ONLY standard
    const stdClaim1 = await (
      await confFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confBaseEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "mac-mini" }),
      })
    ).json();
    assert.equal(stdClaim1.job.submissionId, stdPeerId);
    const stdClaim2 = await (
      await confFetch("https://api.arena.rekart.racing/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confBaseEnv.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "mac-mini" }),
      })
    ).json();
    assert.equal(stdClaim2.job, null, "Standard /v1/judge/claim MUST NEVER claim confidential jobs!");
    await confFetch(`https://api.arena.rekart.racing${stdClaim1.job.resultUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confBaseEnv.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({ passed: true, finishTimeMs: 101000, tasTag: "AI", runnerId: "mac-mini" }),
    });

    // 23d. Claim #1 (kv-json): verify fields, lease reclaim, wrong runner 409, missing runner 409, envelope download & score!
    const cClaim1 = await (
      await confFetch("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({ runnerId: "cvm-1", leaseMs: 60000 }),
      })
    ).json();
    assert.equal(cClaim1.ok, true);
    assert.equal(cClaim1.job.submissionId, confJsonId);
    assert.equal(cClaim1.job.blobId, confJsonId);
    assert.equal(cClaim1.job.storageBackend, "kv-json");
    assert.equal(cClaim1.job.measurementSha256, liveMeas256);
    assert.equal(cClaim1.job.launchMeasurementSha384, liveMeas384);
    assert.equal(cClaim1.job.envelopeUrl, `/v1/judge/confidential/submissions/${confJsonId}/envelope`);
    assert.equal(cClaim1.job.resultUrl, `/v1/judge/confidential/submissions/${confJsonId}/result`);
    assert.equal(cClaim1.job.attempts, 1);

    // Wrong runner & omitted runnerId while lease is active -> 409 JUDGE_LEASE_LOST
    for (const payload of [
      { passed: true, finishTimeMs: 95000, runnerId: "stale-cvm" },
      { passed: true, finishTimeMs: 95000 },
    ]) {
      const lostRes = await confFetch(`https://api.arena.rekart.racing${cClaim1.job.resultUrl}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify(payload),
      });
      assert.equal(lostRes.status, 409);
      assert.equal((await lostRes.json()).code, "JUDGE_LEASE_LOST");
    }

    // Expire lease -> reclaimed by cvm-2 with attempts=2
    confNow += 65000;
    const cClaim1Reclaim = await (
      await confFetch("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({ runnerId: "cvm-2", leaseMs: 60000 }),
      })
    ).json();
    assert.equal(cClaim1Reclaim.job.submissionId, confJsonId);
    assert.equal(cClaim1Reclaim.job.attempts, 2);

    // Download kv-json envelope
    const envJsonRes = await confFetch(`https://api.arena.rekart.racing${cClaim1Reclaim.job.envelopeUrl}`, {
      headers: { Authorization: `Bearer ${confSecret}` },
    });
    assert.equal(envJsonRes.status, 200);
    assert.ok(envJsonRes.headers.get("content-type").includes("application/json"));
    assert.equal(envJsonRes.headers.get("x-storage-backend"), "kv-json");
    const envJsonObj = await envJsonRes.json();
    assert.equal(envJsonObj.ciphertextSha256, cClaim1Reclaim.job.ciphertextSha256);

    // Publish confidential score (98,500 ms AI -> beats standard 101,000 ms for #1 on shared leaderboard!)
    const cScore1 = await (
      await confFetch(`https://api.arena.rekart.racing${cClaim1Reclaim.job.resultUrl}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 98500,
          tasTag: "AI",
          runnerId: "cvm-2",
          teeAttestationSummary: {
            platform: "amd-sev-snp",
            measurementSha256: liveMeas256,
            launchMeasurementSha384: liveMeas384,
            unwrapMode: "gcp-cloud-kms-sev-snp",
          },
        }),
      })
    ).json();
    assert.equal(cScore1.ok, true);
    assert.equal(cScore1.status, "scored");
    assert.equal(cScore1.leaderboard.rank, 1);

    // Duplicate publish -> 409 SUBMISSION_ALREADY_FINALIZED
    const cDupRes = await confFetch(`https://api.arena.rekart.racing${cClaim1Reclaim.job.resultUrl}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
      body: JSON.stringify({ passed: false, runnerId: "cvm-2" }),
    });
    assert.equal(cDupRes.status, 409);
    assert.equal((await cDupRes.json()).code, "SUBMISSION_ALREADY_FINALIZED");

    // Verify shared leaderboard ranks confidential #1 (98,500 ms) ahead of standard #2 (101,000 ms) identically!
    const sharedLb = await (
      await confFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01")
    ).json();
    assert.equal(sharedLb.count, 2);
    assert.equal(sharedLb.entries[0].team, "sev-team");
    assert.equal(sharedLb.entries[0].finishTimeMs, 98500);
    assert.equal(sharedLb.entries[1].team, "std-team");
    assert.equal(sharedLb.entries[1].finishTimeMs, 101000);

    // 23e. Claim #2 (multi-part kv-binary, 9 MiB) -> stream raw binary + X-Envelope-Header-Base64 + weekly_tt->single_tt sync!
    const cClaim2 = await (
      await confFetch("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({ runnerId: "cvm-2" }),
      })
    ).json();
    assert.equal(cClaim2.job.submissionId, confBinId);
    assert.equal(cClaim2.job.storageBackend, "kv-binary");
    const envBinRes = await confFetch(`https://api.arena.rekart.racing${cClaim2.job.envelopeUrl}`, {
      headers: { Authorization: `Bearer ${confSecret}` },
    });
    assert.equal(envBinRes.status, 200);
    assert.equal(envBinRes.headers.get("content-type"), "application/octet-stream");
    assert.equal(envBinRes.headers.get("x-storage-backend"), "kv-binary");
    assert.equal(envBinRes.headers.get("x-ciphertext-sha256"), encBigKv.envelope.ciphertextSha256);
    const decodedBinHdr = JSON.parse(
      Buffer.from(envBinRes.headers.get("x-envelope-header-base64"), "base64").toString("utf8")
    );
    assert.equal(decodedBinHdr.ciphertextSha256, encBigKv.envelope.ciphertextSha256);
    const streamedBinBytes = Buffer.from(await envBinRes.arrayBuffer());
    assert.equal(streamedBinBytes.byteLength, encBigKv.envelope.ciphertextBytes);
    assert.equal(
      crypto.createHash("sha256").update(streamedBinBytes).digest("hex"),
      encBigKv.envelope.ciphertextSha256
    );
    const cScore2 = await (
      await confFetch(`https://api.arena.rekart.racing${cClaim2.job.resultUrl}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 185000,
          tasTag: "AI",
          runnerId: "cvm-2",
          trackResults: [
            { trackId: "china_R06", finished: true, finishTimeMs: 60000, attempts: 10 },
            { trackId: "camelot_R02", finished: true, finishTimeMs: 63000, attempts: 10 },
            { trackId: "castle_R02", finished: true, finishTimeMs: 62000, attempts: 10 },
          ],
        }),
      })
    ).json();
    assert.equal(cScore2.ok, true);
    assert.deepEqual(cScore2.syncedSingleTracks, ["china_R06", "camelot_R02", "castle_R02"]);
    const syncedChinaLb = await (
      await confFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=china_R06")
    ).json();
    assert.equal(syncedChinaLb.count, 1);
    assert.equal(syncedChinaLb.entries[0].team, "sev-team");
    assert.equal(syncedChinaLb.entries[0].finishTimeMs, 60000);

    // 23f. Claim #3 (R2 backend, battle_single) -> stream R2 ciphertext + X-Envelope-Header-Base64 + upsertBattlePoolSlot!
    const cClaim3 = await (
      await confR2Fetch("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({ runnerId: "cvm-2" }),
      })
    ).json();
    assert.equal(cClaim3.job.submissionId, confR2Id);
    assert.equal(cClaim3.job.storageBackend, "r2");
    const envR2Res = await confR2Fetch(`https://api.arena.rekart.racing${cClaim3.job.envelopeUrl}`, {
      headers: { Authorization: `Bearer ${confSecret}` },
    });
    assert.equal(envR2Res.status, 200);
    assert.equal(envR2Res.headers.get("content-type"), "application/octet-stream");
    assert.equal(envR2Res.headers.get("x-storage-backend"), "r2");
    const streamedR2Bytes = Buffer.from(await envR2Res.arrayBuffer());
    assert.equal(
      crypto.createHash("sha256").update(streamedR2Bytes).digest("hex"),
      encR2.envelope.ciphertextSha256
    );
    const cScore3 = await (
      await confR2Fetch(`https://api.arena.rekart.racing${cClaim3.job.resultUrl}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({ passed: true, finishTimeMs: 97000, tasTag: "AI", runnerId: "cvm-2" }),
      })
    ).json();
    assert.equal(cScore3.ok, true);
    assert.equal(cScore3.battleSlot.board, "battle_single");
    assert.equal(cScore3.battleSlot.submissionId, confR2Id);

    // 23g. DELETE removes queued confidential submission (#4 confReuseId) from judge_queue:confidential!
    const delQueuedConf = await confFetch(`https://api.arena.rekart.racing/v1/submissions/${confReuseId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${confTeamTok}` },
    });
    assert.equal(delQueuedConf.status, 200);
    const queueAfterDel = JSON.parse(confKv._map.get(JUDGE_QUEUE_CONFIDENTIAL_KEY) || "[]");
    assert.equal(
      queueAfterDel.some((item) => item.submissionId === confReuseId),
      false,
      "DELETE must remove confidential submission from judge_queue:confidential"
    );

    // 23h. Bounded KV ops checks on confidential claim (30 stale entries <= 25 ops) & 19-track hard_tt confidential result (< 50 ops)
    const confOpsKv = makeCountingKv();
    const confOpsEnv = {
      ...makeMockEnv(confOpsKv),
      SEASON_PHASE: "phase1_live",
      ENCLAVE_MODE: "sev_snp_live",
      CONFIDENTIAL_JUDGE_SECRET: confSecret,
    };
    const staleConfQueue = Array.from({ length: 30 }, (_, idx) => ({
      submissionId: `sub_cstale_${String(idx).padStart(8, "0")}`,
      board: "single_tt",
      trackId: "village_R01",
      team: "sev-team",
      phase: "phase1_live",
      status: "queued",
      attempts: 0,
      leaseExpiresAt: 0,
    }));
    await confOpsKv.put(JUDGE_QUEUE_CONFIDENTIAL_KEY, JSON.stringify(staleConfQueue));
    confOpsKv.resetOps();
    const cDrainRes = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/judge/confidential/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({ runnerId: "cvm-drain" }),
      }),
      confOpsEnv,
      confNow
    );
    const cDrainOps = confOpsKv.getOps();
    assert.equal(cDrainRes.status, 200);
    assert.ok(cDrainOps <= 25, `confidential claim with 30 stale entries used ${cDrainOps} KV ops (must be <= 25 < 50)`);
    const cDrainBody = await cDrainRes.json();
    assert.equal(cDrainBody.job, null);
    assert.equal(cDrainBody.queueRemaining, 10);

    // 19-track confidential hard_tt result publication stays strictly < 50 KV ops
    // (Nit-2: seed confHardId INSIDE JUDGE_QUEUE_CONFIDENTIAL_KEY so real queue removal is counted!)
    const confHardId = "sub_20261223_confhard01";
    await confOpsKv.put(
      JUDGE_QUEUE_CONFIDENTIAL_KEY,
      JSON.stringify([
        {
          submissionId: confHardId,
          board: "hard_tt",
          team: "sev-team",
          phase: "phase1_live",
          status: "running",
          runnerId: "cvm-hard",
          attempts: 1,
          leaseExpiresAt: confNow + 60000,
        },
      ])
    );
    await confOpsKv.put(
      `meta:${confHardId}`,
      JSON.stringify({
        submissionId: confHardId,
        status: "running",
        runnerId: "cvm-hard",
        privacyMode: "confidential",
        payloadKind: "tee_ciphertext",
        board: "hard_tt",
        syncSingleTracks: true,
        phase: "phase1_live",
        team: "sev-team",
        kartId: "demo_kart",
        storageBackend: "kv-binary",
        partCount: 8,
        ciphertextBytes: 64 * 1024 * 1024,
        ciphertextSha256: "f".repeat(64),
      })
    );
    for (let p = 0; p < 8; p += 1) {
      await confOpsKv.put(`cipher_bin:${confHardId}:${p}`, new Uint8Array([p]));
    }
    await confOpsKv.put(`cipher_hdr:${confHardId}`, JSON.stringify({ schema: "rekart-tee-envelope/v1" }));
    await confOpsKv.put("team_subs:sev-team", JSON.stringify([confHardId]));
    confOpsKv.resetOps();
    const cHardRes = await handleArenaApiRequest(
      new Request(`https://api.arena.rekart.racing/v1/judge/confidential/submissions/${confHardId}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 1320000,
          tasTag: "AI",
          runnerId: "cvm-hard",
          trackResults: hard19Tracks,
        }),
      }),
      confOpsEnv,
      confNow
    );
    const cHardOps = confOpsKv.getOps();
    assert.equal(cHardRes.status, 200);
    assert.ok(cHardOps < 50, `confidential hard_tt 19-track sync (incl queue removal) used ${cHardOps} KV ops (must be < 50)`);
    assert.equal(JSON.parse((await confOpsKv.get(JUDGE_QUEUE_CONFIDENTIAL_KEY)) || "[]").length, 0);

    // P1-5: DELETE on an 8-part kv-binary hard_tt submission with 19 synced single tracks MUST stay <= 46 KV ops!
    const confOpsTeamTok = await mintTeamApiToken({
      team: "sev-team",
      secret: confOpsEnv.API_TOKEN_SIGNING_SECRET,
      expUnixSec: confExp,
    });
    confOpsKv.resetOps();
    const del8PartHardRes = await handleArenaApiRequest(
      new Request(`https://api.arena.rekart.racing/v1/submissions/${confHardId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${confOpsTeamTok}` },
      }),
      confOpsEnv,
      confNow
    );
    const del8PartHardOps = confOpsKv.getOps();
    assert.equal(del8PartHardRes.status, 200);
    assert.ok(
      del8PartHardOps <= 46,
      `DELETE 8-part kv-binary 19-track hard_tt used ${del8PartHardOps} KV ops (must be <= 46)`
    );

    // P1-5: POST /teams/:team/purge with multiple heavy 8-part + 19-track submissions MUST stay <= 46 KV ops & defer cleanly!
    const heavyPurgeIds = [];
    for (let h = 0; h < 6; h += 1) {
      const hid = `sub_20261223_heavy00${h}`;
      heavyPurgeIds.push(hid);
      await confOpsKv.put(
        `meta:${hid}`,
        JSON.stringify({
          submissionId: hid,
          team: "sev-team",
          board: "hard_tt",
          phase: "phase1_live",
          status: "scored",
          privacyMode: "confidential",
          payloadKind: "tee_ciphertext",
          storageBackend: "kv-binary",
          partCount: 8,
          evaluation: {
            passed: true,
            finishTimeMs: 1300000 + h * 1000,
            syncedSingleTracks: hard19Tracks.map((t) => t.trackId),
          },
        })
      );
      await confOpsKv.put(`cipher_hdr:${hid}`, JSON.stringify({ schema: "rekart-tee-envelope/v1" }));
      for (let p = 0; p < 8; p += 1) {
        await confOpsKv.put(`cipher_bin:${hid}:${p}`, new Uint8Array([h, p]));
      }
    }
    await confOpsKv.put("team_subs:sev-team", JSON.stringify(heavyPurgeIds));
    confOpsKv.resetOps();
    const heavyPurgeRes = await handleArenaApiRequest(
      new Request("https://api.arena.rekart.racing/v1/teams/sev-team/purge", {
        method: "POST",
        headers: { Authorization: `Bearer ${confOpsTeamTok}` },
      }),
      confOpsEnv,
      confNow
    );
    const heavyPurgeOps = confOpsKv.getOps();
    assert.equal(heavyPurgeRes.status, 200);
    const heavyPurgeBody = await heavyPurgeRes.json();
    assert.ok(
      heavyPurgeOps <= 46,
      `Heavy multi-part team purge used ${heavyPurgeOps} KV ops (must be <= 46)`
    );
    assert.ok(heavyPurgeBody.purgedCount >= 1, "Purge must make forward progress on heavy 8-part 19-track submissions");
    assert.ok(heavyPurgeBody.remainingCount >= 1 && heavyPurgeBody.hasMore === true, "Heavy multi-part purge must defer remaining IDs before exceeding 46 KV ops");
    // Follow-up purge calls drain all remaining deferred submissions, each strictly <= 46 KV ops!
    let totalHeavyPurged = heavyPurgeBody.purgedCount;
    let purgeRounds = 1;
    let hasMorePurge = heavyPurgeBody.hasMore;
    while (hasMorePurge && purgeRounds < 10) {
      confOpsKv.resetOps();
      const nextRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/teams/sev-team/purge", {
          method: "POST",
          headers: { Authorization: `Bearer ${confOpsTeamTok}` },
        }),
        confOpsEnv,
        confNow
      );
      assert.equal(nextRes.status, 200);
      assert.ok(confOpsKv.getOps() <= 46, `Follow-up heavy purge round ${purgeRounds + 1} used ${confOpsKv.getOps()} KV ops (must be <= 46)`);
      const nextBody = await nextRes.json();
      totalHeavyPurged += nextBody.purgedCount;
      hasMorePurge = nextBody.hasMore;
      purgeRounds += 1;
    }
    assert.equal(totalHeavyPurged, 6);
    assert.equal(hasMorePurge, false);

    // Team purge cleans BOTH standard and confidential queues cleanly
    const purgeConfSub = await submitSubmission({
      inputPath: RULE_BOT_DIR,
      privacy: "confidential",
      endpoint: "https://api.arena.rekart.racing",
      board: "single_tt",
      trackId: "village_R01",
      team: "sev-team",
      token: confTeamTok,
      expectedMeasurement: liveMeas384,
      rootKeyPath: liveRootPemPath,
      nowMs: confNow,
      skipVerify: true,
      fetchImpl: confFetch,
    });
    assert.equal(purgeConfSub.ok, true);
    const purgeConfRes = await confR2Fetch("https://api.arena.rekart.racing/v1/teams/sev-team/purge", {
      method: "POST",
      headers: { Authorization: `Bearer ${confTeamTok}` },
    });
    assert.equal(purgeConfRes.status, 200);
    const confQueuePostPurge = JSON.parse(confKv._map.get(JUDGE_QUEUE_CONFIDENTIAL_KEY) || "[]");
    assert.equal(confQueuePostPurge.length, 0, "Team purge must clean judge_queue:confidential");

    // 23b. Confidential Space OIDC RS256 JWT attestation publish (when /dev/sev-guest is launcher-held)
    {
      const csKeyPair = await crypto.webcrypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"]
      );
      const csJwk = await crypto.webcrypto.subtle.exportKey("jwk", csKeyPair.publicKey);
      csJwk.kid = "cs-test-kid-1";
      csJwk.use = "sig";
      csJwk.alg = "RS256";
      const b64u = (buf) =>
        Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const signCsJwt = async (claims) => {
        const h = b64u(JSON.stringify({ alg: "RS256", kid: "cs-test-kid-1", typ: "JWT" }));
        const p = b64u(JSON.stringify(claims));
        const sig = await crypto.webcrypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          csKeyPair.privateKey,
          Buffer.from(`${h}.${p}`, "utf8")
        );
        return `${h}.${p}.${b64u(new Uint8Array(sig))}`;
      };
      const csEnv = { ...confBaseEnv, __TEST_CS_JWKS: { keys: [csJwk] } };
      const csFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), csEnv, confNow);
      const nowSec = Math.floor(confNow / 1000);
      const validClaims = {
        iss: "https://confidentialcomputing.googleapis.com",
        iat: nowSec - 10,
        exp: nowSec + 3600,
        hwmodel: "GCP_AMD_SEV_SNP",
        secboot: true,
        dbgstat: "disabled-since-boot",
        swname: "CONFIDENTIAL_SPACE",
        submods: { container: { image_digest: `sha256:${liveMeas256}` } },
      };

      const validCsJwt = await signCsJwt(validClaims);
      const csPubOk = await csFetch("https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          publicKeyPem: realAtt.pkTeePem,
          confidentialSpaceJwt: validCsJwt,
          policyFlags: { debugDisabled: true },
        }),
      });
      assert.equal(csPubOk.status, 200);
      const csPubDoc = await csPubOk.json();
      assert.equal(csPubDoc.attestation.attestationSource, "kv_gcp_confidential_space_live");
      assert.equal(csPubDoc.attestation.confidentialSpaceClaims.hwmodel, "GCP_AMD_SEV_SNP");

      // GET /v1/attestation must expose verbatim Google-signed confidentialSpaceJwt
      const csAttGet = await csFetch("https://api.arena.rekart.racing/v1/attestation?nonce=csnonce01");
      assert.equal(csAttGet.status, 200);
      const csAttDoc = await csAttGet.json();
      assert.equal(csAttDoc.confidentialSpaceJwt, validCsJwt);
      assert.equal(csAttDoc.attestationSource, "kv_gcp_confidential_space_live");

      // Negative 1: tampered signature rejected
      const badSigJwt = `${validCsJwt.slice(0, -4)}AAAA`;
      const badSigRes = await csFetch("https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          publicKeyPem: realAtt.pkTeePem,
          confidentialSpaceJwt: badSigJwt,
        }),
      });
      assert.equal(badSigRes.status, 400);
      assert.equal((await badSigRes.json()).code, "CS_JWT_SIGNATURE_INVALID");

      // Negative 2: mismatched container image_digest rejected
      const wrongDigestJwt = await signCsJwt({
        ...validClaims,
        submods: { container: { image_digest: `sha256:${"0".repeat(64)}` } },
      });
      const wrongDigRes = await csFetch("https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          publicKeyPem: realAtt.pkTeePem,
          confidentialSpaceJwt: wrongDigestJwt,
        }),
      });
      assert.equal(wrongDigRes.status, 400);
      assert.equal((await wrongDigRes.json()).code, "CS_IMAGE_DIGEST_MISMATCH");

      // Negative 3: debug-enabled Confidential Space image rejected
      const debugCsJwt = await signCsJwt({ ...validClaims, dbgstat: "enabled" });
      const debugCsRes = await csFetch("https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          publicKeyPem: realAtt.pkTeePem,
          confidentialSpaceJwt: debugCsJwt,
        }),
      });
      assert.equal(debugCsRes.status, 400);
      assert.equal((await debugCsRes.json()).code, "DEBUG_ENABLED");

      // Intel TDX Confidential Space token must publish honestly as platform="intel-tdx"
      const tdxJwt = await signCsJwt({ ...validClaims, hwmodel: "GCP_INTEL_TDX" });
      const tdxMismatchRes = await csFetch("https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          publicKeyPem: realAtt.pkTeePem,
          confidentialSpaceJwt: tdxJwt,
        }),
      });
      assert.equal(tdxMismatchRes.status, 400);
      assert.equal((await tdxMismatchRes.json()).code, "PLATFORM_HWMODEL_MISMATCH");

      const tdxPubOk = await csFetch("https://api.arena.rekart.racing/v1/judge/confidential/attestation/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${confSecret}` },
        body: JSON.stringify({
          platform: "intel-tdx",
          measurementSha256: liveMeas256,
          publicKeyPem: realAtt.pkTeePem,
          confidentialSpaceJwt: tdxJwt,
          policyFlags: { debugDisabled: true },
        }),
      });
      assert.equal(tdxPubOk.status, 200);
      const tdxPubDoc = await tdxPubOk.json();
      assert.equal(tdxPubDoc.attestation.platform, "intel-tdx");
      assert.equal(tdxPubDoc.attestation.confidentialSpaceClaims.hwmodel, "GCP_INTEL_TDX");

      const tdxAttGet = await csFetch("https://api.arena.rekart.racing/v1/attestation?nonce=tdxnonce01");
      assert.equal(tdxAttGet.status, 200);
      const tdxAttDoc = await tdxAttGet.json();
      assert.equal(tdxAttDoc.platform, "intel-tdx");
      assert.equal(tdxAttDoc.confidentialSpaceJwt, tdxJwt);
      assert.equal(tdxAttDoc.policyFlags.hwmodel, "GCP_INTEL_TDX");
    }

    realEnclave.destroy();

    // 24. Objective Leaderboard Highlights, Outbox + Cron Trilingual Discord Delivery & Warmup Strategy A
    {
      // 24a. Webhook URL SSRF validation
      assert.equal(
        isValidDiscordWebhookUrl("https://discord.com/api/webhooks/1581525307037450251/AbCdEf_123-xyz"),
        true
      );
      assert.equal(isValidDiscordWebhookUrl("https://evil.example.com/api/webhooks/123/abc"), false);
      assert.equal(isValidDiscordWebhookUrl("http://discord.com/api/webhooks/123/abc"), false);
      assert.equal(
        isValidDiscordWebhookUrl("https://discord.com/channels/1580129799123370006/1581525307037450251"),
        false,
        "Channel URL must not be accepted as a webhook URL"
      );

      // 24b. Warmup Strategy A (phase0_prep): objective milestones recorded & sent to Discord WITHOUT any exact times
      const hlWarmKv = createMemoryKv();
      const hlWarmWebhook = "https://discord.com/api/webhooks/1581525307037450251/WarmupTestToken_01";
      const hlWarmEnv = {
        ...makeMockEnv(hlWarmKv),
        SEASON_PHASE: "phase0_prep",
        DISCORD_WEBHOOK_URL: hlWarmWebhook,
      };
      let hlNow = Date.parse("2026-12-13T10:00:00+08:00");
      const hlExp = Math.floor(hlNow / 1000) + 86400;

      // Seed mixed-case team display slugs (matches real registration behavior)
      const seedRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/admin/teams/seed", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${hlWarmEnv.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({ teams: ["TeamAlpha", "TeamBeta", "TeamGamma", "TeamDelta", "TeamEcho"] }),
        }),
        hlWarmEnv,
        hlNow
      );
      assert.equal(seedRes.status, 200);

      const submitAndScore = async (envObj, team, { board = "single_tt", trackId = "village_R01", finishTimeMs, tasTag = "AI", kartId = "whiteKnightXUN", trackResults = [], syncSingleTracks } = {}) => {
        const tok = await mintTeamApiToken({ team, secret: envObj.API_TOKEN_SIGNING_SECRET, expUnixSec: Math.floor(hlNow / 1000) + 86400 });
        const zip = Buffer.from(`PK\x03\x04hl-${team}-${board}-${trackId || ""}-${finishTimeMs}-${hlNow}`);
        const sha = crypto.createHash("sha256").update(zip).digest("hex");
        const upRes = await handleArenaApiRequest(
          new Request("https://api.arena.rekart.racing/v1/submissions", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
            body: JSON.stringify({
              schema: UPLOAD_REQUEST_SCHEMA,
              privacyMode: "standard",
              standardPrivacyAcknowledged: true,
              board,
              ...(board === "single_tt" ? { trackId } : {}),
              ...(typeof syncSingleTracks === "boolean" ? { syncSingleTracks } : {}),
              team,
              kartId,
              packageBase64: zip.toString("base64"),
              packageSha256: sha,
            }),
          }),
          envObj,
          hlNow
        );
        assert.equal(upRes.status, 201, `upload failed for ${team}`);
        const upDoc = await upRes.json();
        const res = await handleArenaApiRequest(
          new Request(`https://api.arena.rekart.racing/v1/judge/submissions/${upDoc.submissionId}/result`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${envObj.JUDGE_RUNNER_SECRET}` },
            body: JSON.stringify({
              passed: true,
              finishTimeMs,
              tasTag,
              trackResults,
              runnerId: "hl-judge-1",
            }),
          }),
          envObj,
          hlNow
        );
        assert.equal(res.status, 200, `score failed for ${team}`);
        return res.json();
      };

      // (1) First finish on featured single_tt village_R01 -> first_benchmark (NO times in warmup!)
      const w1 = await submitAndScore(hlWarmEnv, "TeamAlpha", { finishTimeMs: 52345 });
      assert.equal(w1.highlight.kind, "first_benchmark");
      assert.equal(w1.highlight.warmupRankOnly, true);
      assert.equal(w1.highlight.finishTimeMs, undefined, "Warmup highlight MUST strip finishTimeMs");
      assert.equal(w1.highlight.improvementMs, undefined, "Warmup highlight MUST strip improvementMs");

      // (2) Direct single_tt submission on non-featured track (abyss_R01) 0->1 -> emits first_benchmark!
      hlNow += 10000;
      const wCold1 = await submitAndScore(hlWarmEnv, "TeamAlpha", { trackId: "abyss_R01", finishTimeMs: 91200 });
      assert.equal(wCold1.highlight.kind, "first_benchmark", "Direct single_tt 0->1 on any track must emit first_benchmark");
      assert.equal(wCold1.highlight.trackId, "abyss_R01");
      assert.equal(wCold1.highlight.warmupRankOnly, true);
      assert.equal(wCold1.highlight.finishTimeMs, undefined);

      // (3) Beating abyss_R01 #1 -> crown_change!
      hlNow += 10000;
      const wCold2 = await submitAndScore(hlWarmEnv, "TeamBeta", { trackId: "abyss_R01", finishTimeMs: 89500 });
      assert.equal(wCold2.highlight.kind, "crown_change");
      assert.equal(wCold2.highlight.previousLeaderTeam, "TeamAlpha");
      assert.equal(wCold2.highlight.finishTimeMs, undefined);

      // (4) Crown change on village_R01 -> TeamBeta beats TeamAlpha!
      hlNow += 10000;
      const w2 = await submitAndScore(hlWarmEnv, "TeamBeta", { finishTimeMs: 51111 });
      assert.equal(w2.highlight.kind, "crown_change");
      assert.equal(w2.highlight.previousLeaderTeam, "TeamAlpha");
      assert.equal(w2.highlight.finishTimeMs, undefined);

      // (5) 3rd entrant on village_R01 (N=3 < 4) -> NO podium/tier spam despite Challenger top-down fill!
      hlNow += 10000;
      const w3 = await submitAndScore(hlWarmEnv, "TeamGamma", { finishTimeMs: 54000 });
      assert.equal(w3.highlight, undefined, "N=3 entrant at #3 must not trigger podium or Challenger spam");

      // (6) 4th entrant entering #4 -> NO highlight; 5th entrant jumping straight into #2 (N=5 >= 4) -> podium_entry!
      hlNow += 10000;
      const w4 = await submitAndScore(hlWarmEnv, "TeamDelta", { finishTimeMs: 56000 });
      assert.equal(w4.highlight, undefined, "Rank #4 entry must not trigger highlight");
      hlNow += 10000;
      const w4Pb = await submitAndScore(hlWarmEnv, "TeamDelta", { finishTimeMs: 55000 });
      assert.equal(w4Pb.highlight, undefined, "Non-leader self-improvement staying #4 must NEVER trigger highlight");
      hlNow += 10000;
      const w5 = await submitAndScore(hlWarmEnv, "TeamEcho", { finishTimeMs: 51500 });
      assert.equal(w5.highlight.kind, "podium_entry");
      assert.equal(w5.highlight.rank, 2);
      assert.equal(w5.highlight.finishTimeMs, undefined);

      // Verify GET /v1/highlights & GET /v1/highlights.xml strictly omit all timing numbers in warmup
      const hlGetRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/highlights?limit=10"),
        hlWarmEnv,
        hlNow
      );
      assert.equal(hlGetRes.status, 200);
      const hlGetDoc = await hlGetRes.json();
      assert.equal(hlGetDoc.schema, HIGHLIGHTS_SCHEMA);
      assert.equal(hlGetDoc.warmupRankOnly, true);
      assert.equal(hlGetDoc.count, 5);
      const rawHlJson = JSON.stringify(hlGetDoc);
      for (const secretTime of ["52345", "51111", "51500", "91200", "89500", "0:51", "0:52", "1:31", "delivery", "finishTimeMs", "improvementMs", "replayId"]) {
        assert.equal(rawHlJson.includes(secretTime), false, `Warmup /v1/highlights must not leak ${secretTime}`);
      }

      const rssRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/highlights.xml"),
        hlWarmEnv,
        hlNow
      );
      assert.equal(rssRes.status, 200);
      assert.ok((rssRes.headers.get("content-type") || "").includes("application/rss+xml"));
      const rssText = await rssRes.text();
      assert.ok(rssText.includes("<rss version=\"2.0\">") && rssText.includes("TeamBeta"));
      assert.equal(rssText.includes("0:51"), false, "Warmup RSS must not leak exact race times");

      // Cron scheduled() delivers all 4 warmup events trilingually (中文/EN/한국어), oldest first,
      // handles 429 retry cleanly, never leaks times, and is strictly idempotent!
      const discordPosts = [];
      let simulate429Once = true;
      const mockDiscordFetch = async (url, init) => {
        if (simulate429Once) {
          simulate429Once = false;
          return new Response("rate limited", { status: 429, headers: { "Retry-After": "10" } });
        }
        discordPosts.push({ url, body: JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      };

      const cron1 = await handleArenaScheduledEvent(hlWarmEnv, hlNow + 1000, mockDiscordFetch);
      assert.equal(cron1.retried, 1);
      assert.equal(cron1.sent, 4);
      assert.equal(discordPosts.length, 4);

      // Before retry-after (10s) elapses -> 0 sends
      const cronEarly = await handleArenaScheduledEvent(hlWarmEnv, hlNow + 5000, mockDiscordFetch);
      assert.equal(cronEarly.processed, 0);
      assert.equal(discordPosts.length, 4);

      // After retry-after elapses -> remaining 1st event sends; 3rd cron run sends 0 (idempotent!)
      const cron2 = await handleArenaScheduledEvent(hlWarmEnv, hlNow + 15000, mockDiscordFetch);
      assert.equal(cron2.sent, 1);
      assert.equal(discordPosts.length, 5);
      const cron3 = await handleArenaScheduledEvent(hlWarmEnv, hlNow + 60000, mockDiscordFetch);
      assert.equal(cron3.processed, 0);
      assert.equal(discordPosts.length, 5);

      for (const post of discordPosts) {
        assert.equal(post.url, hlWarmWebhook);
        assert.deepEqual(post.body.allowed_mentions, { parse: [] });
        const emb = post.body.embeds[0];
        assert.ok(emb.description.includes("**中文**") && emb.description.includes("**EN**") && emb.description.includes("**한국어**"));
        assert.ok(emb.url.startsWith("https://arena.rekart.racing/#/leaderboard?board=tt_single&track="));
        const embStr = JSON.stringify(emb);
        assert.equal(embStr.includes("0:51"), false, "Warmup Discord embed must never leak exact times");
        assert.equal(embStr.includes("0:52"), false, "Warmup Discord embed must never leak exact times");
      }

      // 24c. Stage 1 Live (phase1_live): exact times + deltas, TAS vs pure-AI #1, record_broken threshold & cooldown, multi-track folding
      const hlLiveKv = createMemoryKv();
      const hlLiveEnv = {
        ...makeMockEnv(hlLiveKv),
        SEASON_PHASE: "phase1_live",
        DISCORD_WEBHOOK_URL: hlWarmWebhook,
      };
      hlNow = Date.parse("2026-12-22T12:00:00+08:00");
      await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/admin/teams/seed", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${hlLiveEnv.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({ teams: ["AiTeam1", "AiTeam2", "TasMaster", "WeeklyKing"] }),
        }),
        hlLiveEnv,
        hlNow
      );

      // First benchmark in Stage 1 -> includes exact finishTimeMs
      const l1 = await submitAndScore(hlLiveEnv, "AiTeam1", { finishTimeMs: 51000, tasTag: "AI" });
      assert.equal(l1.highlight.kind, "first_benchmark");
      assert.equal(l1.highlight.warmupRankOnly, false);
      assert.equal(l1.highlight.finishTimeMs, 51000);

      // TAS takes overall #1 -> crown_change with improvementMs
      hlNow += 60000;
      const lTas = await submitAndScore(hlLiveEnv, "TasMaster", { finishTimeMs: 49500, tasTag: "TAS" });
      assert.equal(lTas.highlight.kind, "crown_change");
      assert.equal(lTas.highlight.previousLeaderTeam, "AiTeam1");
      assert.equal(lTas.highlight.finishTimeMs, 49500);
      assert.equal(lTas.highlight.improvementMs, 1500);

      // Pure AI takes Pure-AI #1 (50,200 ms: slower than TAS 49,500, faster than AiTeam1 51,000) -> ai_crown_change!
      hlNow += 60000;
      const lAiCrown = await submitAndScore(hlLiveEnv, "AiTeam2", { finishTimeMs: 50200, tasTag: "AI" });
      assert.equal(lAiCrown.highlight.kind, "ai_crown_change");
      assert.equal(lAiCrown.highlight.previousLeaderTeam, "AiTeam1");
      assert.equal(lAiCrown.highlight.finishTimeMs, 50200);
      assert.equal(lAiCrown.highlight.improvementMs, 800);

      // Overall TAS #1 team (TasMaster, 49,500 TAS) submits a 49,900 AI run -> takes Pure-AI #1 with AI time (49,900, NOT TAS 49,500!)
      hlNow += 60000;
      const lTasTeamAiCrown = await submitAndScore(hlLiveEnv, "TasMaster", { finishTimeMs: 49900, tasTag: "AI" });
      assert.equal(lTasTeamAiCrown.highlight.kind, "ai_crown_change");
      assert.equal(lTasTeamAiCrown.highlight.previousLeaderTeam, "AiTeam2");
      assert.equal(lTasTeamAiCrown.highlight.finishTimeMs, 49900, "Pure-AI crown highlight must report AI finishTimeMs, never TAS time");
      assert.equal(lTasTeamAiCrown.highlight.improvementMs, 300);

      // Tiny #1 improvement (< 100ms on single_tt) -> NO spam!
      hlNow += 60000;
      const lTiny = await submitAndScore(hlLiveEnv, "TasMaster", { finishTimeMs: 49450, tasTag: "TAS" });
      assert.equal(lTiny.highlight, undefined, "<100ms single_tt #1 improvement must not trigger");

      // Significant #1 extension (>= 100ms) within 30m cooldown -> suppressed; after 30m -> emitted!
      hlNow += 60000;
      const lCooldown = await submitAndScore(hlLiveEnv, "TasMaster", { finishTimeMs: 49200, tasTag: "TAS" });
      assert.equal(lCooldown.highlight, undefined, "Repeated #1 extension within 30m cooldown must be suppressed");
      hlNow += SAME_BOARD_COOLDOWN_MS + 5000;
      const lAfterCd = await submitAndScore(hlLiveEnv, "TasMaster", { finishTimeMs: 49000, tasTag: "TAS" });
      assert.equal(lAfterCd.highlight.kind, "record_broken");
      assert.equal(lAfterCd.highlight.finishTimeMs, 49000);
      assert.equal(lAfterCd.highlight.improvementMs, 200);

      // Multi-track weekly_tt with syncSingleTracks breaks village_R01 #1 -> folded into 1 event with syncedTrackRecords!
      hlNow += 60000;
      const lWeekly = await submitAndScore(hlLiveEnv, "WeeklyKing", {
        board: "weekly_tt",
        finishTimeMs: 180000,
        tasTag: "AI",
        syncSingleTracks: true,
        trackResults: [
          { trackId: "village_R01", finished: true, finishTimeMs: 48500, attempts: 1 },
          { trackId: "forest_R02", finished: true, finishTimeMs: 65000, attempts: 1 },
          { trackId: "mine_R01", finished: true, finishTimeMs: 66500, attempts: 1 },
        ],
      });
      assert.equal(lWeekly.highlight.kind, "first_benchmark");
      assert.equal(lWeekly.highlight.board, "weekly_tt");
      assert.equal(lWeekly.highlight.syncedTrackRecords.length, 1);
      assert.equal(lWeekly.highlight.syncedTrackRecords[0].trackId, "village_R01");
      assert.equal(lWeekly.highlight.syncedTrackRecords[0].finishTimeMs, 48500);

      const liveEmbed = buildDiscordHighlightPayload({
        ...lWeekly.highlight,
        replayId: "rpl_20261222_weeklyking_village_R01",
        hasKsv: true,
        replayCount: 3,
        syncedTrackRecords: lWeekly.highlight.syncedTrackRecords.map((s) => ({
          ...s,
          replayId: `rpl_20261222_weeklyking_${s.trackId}`,
        })),
      });
      assert.ok(liveEmbed.embeds[0].description.includes("3:00.000"));
      const replayField = liveEmbed.embeds[0].fields.find((f) => f.name.includes("回放"));
      assert.ok(replayField, "Stage 1 Discord highlight with replayId must include 3-in-1 Replay field");
      assert.ok(
        replayField.value.includes("https://arena.rekart.racing/#/replays?id=rpl_20261222_weeklyking_village_R01&board=tt_weekly_3") &&
          replayField.value.includes("https://api.arena.rekart.racing/v1/replays/rpl_20261222_weeklyking_village_R01/ksvx") &&
          replayField.value.includes("https://api.arena.rekart.racing/v1/replays/rpl_20261222_weeklyking_village_R01/ksv")
      );
      const bonusField = liveEmbed.embeds[0].fields.find((f) => f.name.includes("Bonus Single-Track"));
      assert.ok(
        bonusField &&
          bonusField.value.includes("https://arena.rekart.racing/#/replays?id=rpl_20261222_weeklyking_village_R01") &&
          bonusField.value.length <= 1024
      );

      // Battle highlight with `hasKsv: false` emits Web Watch + `.ksvx` ONLY (never a dead `.ksv` link)
      const btlEmbed = buildDiscordHighlightPayload({
        id: "hl_btl_test",
        phase: "phase1_live",
        kind: "record_broken",
        board: "battle_single",
        team: "apenix",
        tasTag: "AI",
        decisionStepDtMs: 16,
        rank: 1,
        tier: "challenger",
        totalEntries: 4,
        rating: 1552,
        ratingDelta: 9,
        replayId: "rpl_btl_battle_single_test_village_R01",
        hasKsv: false,
        evaluatedAt: "2027-01-01T04:00:00.000Z",
      });
      const btlReplayField = btlEmbed.embeds[0].fields.find((f) => f.name.includes("回放"));
      assert.ok(btlReplayField && btlReplayField.value.includes("/ksvx"));
      assert.equal(btlReplayField.value.includes("/ksv)"), false, "Battle embed with hasKsv=false must omit .ksv link");

      // Direct single_tt on non-featured track (abyss_R01): TAS sets 0->1 first_benchmark, then first Pure-AI sets ai_crown_change!
      hlNow += 60000;
      const lAbyssTas = await submitAndScore(hlLiveEnv, "TasMaster", {
        board: "single_tt",
        trackId: "abyss_R01",
        finishTimeMs: 78368,
        tasTag: "TAS",
      });
      assert.equal(lAbyssTas.highlight.kind, "first_benchmark");
      assert.equal(lAbyssTas.highlight.trackId, "abyss_R01");
      assert.equal(lAbyssTas.highlight.finishTimeMs, 78368);

      hlNow += 60000;
      const lAbyssAi1 = await submitAndScore(hlLiveEnv, "AiTeam1", {
        board: "single_tt",
        trackId: "abyss_R01",
        finishTimeMs: 92400,
        tasTag: "AI",
      });
      assert.equal(lAbyssAi1.highlight.kind, "ai_crown_change", "First Pure-AI #1 under a TAS #1 on any direct single_tt track must emit ai_crown_change");
      assert.equal(lAbyssAi1.highlight.trackId, "abyss_R01");
      assert.equal(lAbyssAi1.highlight.finishTimeMs, 92400);

      // 24d. Unconfigured webhook = 0 KV writes; stale (>24h) pending item skipped; retry exhausts to failed; admin endpoints enforced
      const unconfKv = makeCountingKv();
      await unconfKv.put(
        highlightsStorageKey("phase1_live"),
        JSON.stringify({
          schema: HIGHLIGHTS_SCHEMA,
          phase: "phase1_live",
          updatedAt: new Date(hlNow - 48 * 3600 * 1000).toISOString(),
          items: [
            {
              ...l1.highlight,
              evaluatedAt: new Date(hlNow - 48 * 3600 * 1000).toISOString(),
              delivery: { discord: { status: "pending", attempts: 0, nextAttemptAtMs: 0, sentAt: null, lastError: null } },
            },
          ],
        })
      );
      unconfKv.resetOps();
      const unconfRes = await handleArenaScheduledEvent({ ...makeMockEnv(unconfKv), SEASON_PHASE: "phase1_live" }, hlNow);
      assert.equal(unconfRes.configuredChannels.length, 0);
      assert.equal(unconfKv.getOps(), 0, "Unconfigured webhook must perform 0 KV ops");

      const staleRes = await handleArenaScheduledEvent(
        { ...makeMockEnv(unconfKv), SEASON_PHASE: "phase1_live", DISCORD_WEBHOOK_URL: hlWarmWebhook },
        hlNow,
        async () => {
          throw new Error("Stale >24h item must NOT be sent");
        }
      );
      assert.equal(staleRes.skipped, 1);

      // Admin endpoints: 401 unauthorized, 503 unconfigured, 200 configured
      const unauthTest = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/admin/notifications/test", { method: "POST" }),
        hlLiveEnv,
        hlNow
      );
      assert.equal(unauthTest.status, 401);
      const unconfTest = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/admin/notifications/test", {
          method: "POST",
          headers: { Authorization: `Bearer ${hlLiveEnv.JUDGE_RUNNER_SECRET}` },
        }),
        { ...hlLiveEnv, DISCORD_WEBHOOK_URL: "" },
        hlNow
      );
      assert.equal(unconfTest.status, 503);
      assert.equal((await unconfTest.json()).code, "DISCORD_WEBHOOK_NOT_CONFIGURED");

      const testPosts = [];
      const okTest = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/admin/notifications/test", {
          method: "POST",
          headers: { Authorization: `Bearer ${hlLiveEnv.JUDGE_RUNNER_SECRET}` },
        }),
        hlLiveEnv,
        hlNow,
        async (url, init) => {
          testPosts.push({ url, body: JSON.parse(init.body) });
          return new Response(null, { status: 204 });
        }
      );
      assert.equal(okTest.status, 200);
      assert.equal(testPosts.length, 1);
      assert.ok(testPosts[0].body.embeds[0].description.includes("**中文**") && testPosts[0].body.embeds[0].description.includes("**한국어**"));

      // Repeated 500 exhausts MAX_DELIVERY_ATTEMPTS -> failed
      let failClock = hlNow + 1000;
      const failEnv = { ...makeMockEnv(createMemoryKv()), SEASON_PHASE: "phase1_live", DISCORD_WEBHOOK_URL: hlWarmWebhook };
      await submitAndScore(failEnv, "RetryTeam", { finishTimeMs: 50000 });
      for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
        const step = await handleArenaScheduledEvent(failEnv, failClock, async () => new Response("err", { status: 500 }));
        if (attempt < MAX_DELIVERY_ATTEMPTS) {
          assert.equal(step.retried, 1);
        } else {
          assert.equal(step.failed, 1);
        }
        failClock += 2 * 3600 * 1000;
      }
      const afterFail = await handleArenaScheduledEvent(failEnv, failClock, async () => {
        throw new Error("Failed item must not keep retrying indefinitely");
      });
      assert.equal(afterFail.processed, 0);
    }

    // 28. Native unrestricted-frequency TAS (`submissionKind: "tas"`): battle reject + TT tasTiming preservation
    {
      const tasKv = createMemoryKv();
      const tasEnv = { ...makeMockEnv(tasKv), SEASON_PHASE: "phase1_live" };
      const tasNow = Date.UTC(2026, 11, 13, 4, 0, 0);
      const tasTeam = "tas-api-team";
      const tasTok = await mintTeamApiToken({
        team: tasTeam,
        secret: tasEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: Math.floor(tasNow / 1000) + 3600,
      });
      const dummyZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(60, 0x41)]);
      const dummySha = crypto.createHash("sha256").update(dummyZip).digest("hex");

      // Battle board upload with submissionKind: "tas" must be rejected with 400 TAS_BATTLE_FORBIDDEN
      const rejBattle = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/submissions", {
          method: "POST",
          headers: { Authorization: `Bearer ${tasTok}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            schema: "rekart-arena-upload-request/v1",
            privacyMode: "standard",
            standardPrivacyAcknowledged: true,
            board: "battle_single",
            submissionKind: "tas",
            team: tasTeam,
            engineId: "rekart_phys",
            kartId: "whiteknightxun",
            packageBytes: dummyZip.byteLength,
            packageSha256: dummySha,
            packageBase64: dummyZip.toString("base64"),
          }),
        }),
        tasEnv,
        tasNow
      );
      assert.equal(rejBattle.status, 400);
      assert.equal((await rejBattle.json()).code, "TAS_BATTLE_FORBIDDEN");

      // single_tt upload with submissionKind: "tas" succeeds and persists tasTiming on leaderboard
      const okTt = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/submissions", {
          method: "POST",
          headers: { Authorization: `Bearer ${tasTok}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            schema: "rekart-arena-upload-request/v1",
            privacyMode: "standard",
            standardPrivacyAcknowledged: true,
            board: "single_tt",
            trackId: "village_R01",
            submissionKind: "tas",
            team: tasTeam,
            engineId: "rekart_phys",
            kartId: "whiteknightxun",
            packageBytes: dummyZip.byteLength,
            packageSha256: dummySha,
            packageBase64: dummyZip.toString("base64"),
          }),
        }),
        tasEnv,
        tasNow
      );
      assert.equal(okTt.status, 201);
      const okTtDoc = await okTt.json();
      assert.equal(okTtDoc.submissionKind, "tas");

      // Reusing a TAS submission to enter a battle board must fail closed with 400 TAS_BATTLE_FORBIDDEN
      const rejEnter = await handleArenaApiRequest(
        new Request(`https://api.arena.rekart.racing/v1/submissions/${okTtDoc.submissionId}/enter`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tasTok}`, "Content-Type": "application/json" },
          body: JSON.stringify({ board: "battle_single" }),
        }),
        tasEnv,
        tasNow + 1000
      );
      assert.equal(rejEnter.status, 400);
      assert.equal((await rejEnter.json()).code, "TAS_BATTLE_FORBIDDEN");

      // Judge reports scored 90968 ms with 125 Hz TAS timing metadata -> exposed in public leaderboard
      const scoreRes = await handleArenaApiRequest(
        new Request(`https://api.arena.rekart.racing/v1/judge/submissions/${okTtDoc.submissionId}/result`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tasEnv.JUDGE_RUNNER_SECRET}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            passed: true,
            finishTimeMs: 90968,
            tasTag: "TAS",
            runnerId: "tas-api-runner",
            trackResults: [{ trackId: "village_R01", finished: true, finishTimeMs: 90968, attempts: 1 }],
            metrics: {
              submissionKind: "tas",
              timingMode: "fixed",
              stepDtMs: 8,
              sampleRateHz: 125,
              effectiveSampleRateHz: 125,
              hasActionEvents: true,
            },
          }),
        }),
        tasEnv,
        tasNow + 2000
      );
      assert.equal(scoreRes.status, 200);

      const lbRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01&tas=tas"),
        tasEnv,
        tasNow + 3000
      );
      assert.equal(lbRes.status, 200);
      const lbDoc = await lbRes.json();
      assert.equal(lbDoc.entries.length, 1);
      assert.equal(lbDoc.entries[0].finishTimeMs, 90968);
      assert.equal(lbDoc.entries[0].tasTag, "TAS");
      assert.deepEqual(lbDoc.entries[0].tasTiming, {
        timingMode: "fixed",
        stepDtMs: 8,
        sampleRateHz: 125,
        effectiveSampleRateHz: 125,
        hasActionEvents: true,
      });
    }

    // 25. X-108 Route A: Judge replay staging -> auto-enqueue ALL passing TT runs -> isolated ARENA_MEDIA_R2
    //     -> self-hosted render worker claim/render/upload/publish -> public /v1/replays + Range 206 + CDN URLs
    {
      const rplKv = createMemoryKv();
      const privateCipherR2 = createMemoryR2();
      const publicMediaR2 = createMemoryR2();
      const stdSec = "std_judge_secret_x108_123456";
      const confSec = "conf_judge_secret_x108_654321";
      const pubSec = "replay_pub_secret_x108_987654";

      const rplEnv = {
        ARENA_STORE: rplKv,
        ARENA_R2: privateCipherR2,
        ARENA_MEDIA_R2: publicMediaR2,
        SEASON_PHASE: "phase1_live",
        ENCLAVE_MODE: "gateway_prep",
        API_TOKEN_SIGNING_SECRET: "api_sign_x108_secret_000111222",
        JUDGE_RUNNER_SECRET: stdSec,
        CONFIDENTIAL_JUDGE_SECRET: confSec,
        REPLAY_PUBLISHER_SECRET: pubSec,
      };
      const rplNow = Date.parse("2026-12-22T12:00:00+08:00");
      const rplFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), rplEnv, rplNow);

      // 23a. Health reports mediaR2Connected & replayPublisherSecretDistinct
      const hDoc = await (await rplFetch("https://api.arena.rekart.racing/v1/health")).json();
      assert.equal(hDoc.mediaR2Connected, true);
      assert.equal(hDoc.replayPublisherConfigured, true);
      assert.equal(hDoc.replayPublisherSecretDistinct, true);

      // 23b. Colliding REPLAY_PUBLISHER_SECRET with JUDGE_RUNNER_SECRET fails closed with 503
      const collideEnv = { ...rplEnv, REPLAY_PUBLISHER_SECRET: stdSec };
      const collideRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/replays/queue/claim", {
          method: "POST",
          headers: { Authorization: `Bearer ${stdSec}`, "Content-Type": "application/json" },
          body: "{}",
        }),
        collideEnv,
        rplNow,
      );
      assert.equal(collideRes.status, 503);
      assert.equal((await collideRes.json()).code, "REPLAY_PUBLISHER_SECRET_NOT_DISTINCT");

      // 23c. Submit standard single_tt run, claim job (includes replaysUrl), stage .ksvx.gz + .ksv, post passed /result
      const rplTok = await mintTeamApiToken({
        team: "speed-lab",
        secret: rplEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: Math.floor(rplNow / 1000) + 7200,
      });
      const subRes = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
        board: "single_tt",
        trackId: "village_R01",
        team: "speed-lab",
        kartId: "whiteknightxun",
        token: rplTok,
        standardPrivacyAcknowledged: true,
        fetchImpl: rplFetch,
      });
      assert.equal(subRes.status, 201);
      const subId = subRes.receipt.submissionId;

      const claimDoc = await (
        await rplFetch("https://api.arena.rekart.racing/v1/judge/claim", {
          method: "POST",
          headers: { Authorization: `Bearer ${stdSec}`, "Content-Type": "application/json" },
          body: JSON.stringify({ runnerId: "std-node-1" }),
        })
      ).json();
      assert.ok(claimDoc.job);
      assert.equal(claimDoc.job.replaysUrl, `/v1/judge/submissions/${subId}/replays`);

      // Stage gzipped .ksvx + .ksv via judge replays endpoint
      const sampleKsvxObj = {
        schema: "ksvx/v1.0",
        replayId: `rpl_${subId}`,
        mode: "tt",
        source: "recorded",
        engineId: "rekart_phys",
        engineSha256: "a".repeat(64),
        trackId: "village_R01",
        laps: 1,
        timingMode: "fixed",
        stepDtMs: 16,
        durationMs: 50432,
        coordinateSpace: "native",
        coordinateFrame: "native",
        cars: [{ carIndex: 0, label: "speed-lab", team: "speed-lab", kartId: "whiteknightxun", frames: [[0,0,0,0,1,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,0,1,0,0]] }],
      };
      const ksvxJsonBuf = Buffer.from(JSON.stringify(sampleKsvxObj), "utf8");
      const ksvxGzBuf = zlib.gzipSync(ksvxJsonBuf);
      const ksvxSha = crypto.createHash("sha256").update(ksvxJsonBuf).digest("hex");
      const ksvxGzSha = crypto.createHash("sha256").update(ksvxGzBuf).digest("hex");
      const dummyKsvBuf = Buffer.from("KSV_TEST_BYTES_0123456789");
      const ksvSha = crypto.createHash("sha256").update(dummyKsvBuf).digest("hex");

      // Confidential endpoint must reject standard submission with 403
      const crossDeny = await rplFetch(`https://api.arena.rekart.racing/v1/judge/confidential/submissions/${subId}/replays`, {
        method: "POST",
        headers: { Authorization: `Bearer ${confSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({ trackId: "village_R01", ksvxGzipBase64: ksvxGzBuf.toString("base64") }),
      });
      assert.equal(crossDeny.status, 403);

      const stageRes = await rplFetch(`https://api.arena.rekart.racing${claimDoc.job.replaysUrl}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${stdSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          trackId: "village_R01",
          engineId: "rekart_phys",
          engineSha256: "a".repeat(64),
          kartId: "whiteknightxun",
          laps: 1,
          stepDtMs: 16,
          durationMs: 50432,
          finishTimeMs: 50432,
          frameCount: 3152,
          ksvxSha256: ksvxSha,
          ksvxGzipSha256: ksvxGzSha,
          ksvxBytes: ksvxJsonBuf.byteLength,
          ksvxGzipBytes: ksvxGzBuf.byteLength,
          ksvxGzipBase64: ksvxGzBuf.toString("base64"),
          ksvSha256: ksvSha,
          ksvBytes: dummyKsvBuf.byteLength,
          ksvBase64: dummyKsvBuf.toString("base64"),
        }),
      });
      assert.equal(stageRes.status, 200);
      const stageDoc = await stageRes.json();
      assert.equal(stageDoc.ok, true);
      assert.equal(stageDoc.storageBackend, "media_r2");
      const replayId = stageDoc.replayId;

      // Post passed /result -> auto-enqueues into replay_render_queue:v1
      const resPost = await rplFetch(`https://api.arena.rekart.racing${claimDoc.job.resultUrl}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${stdSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 50432,
          tasTag: "AI",
          runnerId: "std-node-1",
          trackResults: [{ trackId: "village_R01", finished: true, finishTimeMs: 50432, attempts: 10 }],
          replayArtifacts: [{ replayId, trackId: "village_R01", finishTimeMs: 50432, ksvxSha256: ksvxSha }],
        }),
      });
      assert.equal(resPost.status, 200);
      const resDoc = await resPost.json();
      assert.deepEqual(resDoc.queuedReplays, [replayId]);

      // Before rendering completes, public /v1/replays list returns 0 ready items,
      // while TT leaderboard already exposes replayId/ksvxUrl/ksvUrl, raw .ksvx/.ksv are downloadable,
      // and GET /v1/replays/:id reports status="rendering".
      const preList = await (await rplFetch("https://api.arena.rekart.racing/v1/replays")).json();
      assert.equal(preList.total, 0);

      const liveLbWithReplay = await (
        await rplFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01")
      ).json();
      assert.equal(liveLbWithReplay.entries.length, 1);
      assert.equal(liveLbWithReplay.entries[0].replayId, replayId);
      assert.equal(liveLbWithReplay.entries[0].ksvxUrl, `/v1/replays/${replayId}/ksvx`);
      assert.equal(liveLbWithReplay.entries[0].ksvUrl, `/v1/replays/${replayId}/ksv`);

      // Stage 0 warmup secrecy: non-owner must NEVER see replayId/ksvxUrl/ksvUrl
      const warmupLbCheck = await (
        await handleArenaApiRequest(
          new Request("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01"),
          { ...rplEnv, SEASON_PHASE: "phase0_prep" },
          rplNow,
        )
      ).json();
      if (warmupLbCheck.entries.length > 0) {
        assert.equal(warmupLbCheck.entries[0].replayId, undefined);
        assert.equal(warmupLbCheck.entries[0].ksvxUrl, undefined);
        assert.equal(warmupLbCheck.entries[0].ksvUrl, undefined);
      }

      const stagedDetail = await (await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}`)).json();
      assert.equal(stagedDetail.ok, true);
      assert.equal(stagedDetail.status, "rendering");
      assert.equal(stagedDetail.replay.videoUrl, null);
      assert.equal(stagedDetail.replay.ksvxUrl, `/v1/replays/${replayId}/ksvx`);
      assert.equal((await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/ksvx`)).status, 200);
      assert.equal((await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/ksv`)).status, 200);
      assert.equal((await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/video`)).status, 404);

      // 23d. Run self-hosted render worker cycle E2E (mock renderer writes valid MP4 + JPG/WebP bytes)
      const fakeMp4 = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(2048, 0x5a)]);
      const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
      const fakeWebp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ");
      const ttRenderCalls = [];
      const workerCycle = await runReplayRenderWorkerCycle({
        endpoint: "https://api.arena.rekart.racing",
        secret: pubSec,
        workerId: "mac-m4-render-01",
        fetchImpl: rplFetch,
        renderImpl: async (opts) => {
          ttRenderCalls.push({
            mode: opts.mode,
            autoFollow: opts.autoFollow,
            povIndex: opts.povIndex,
            overlay: opts.overlay,
            width: opts.width,
            height: opts.height,
            fps: opts.fps,
          });
          assert.ok(fs.existsSync(opts.ksvx), "render worker must pass downloaded .ksvx source");
          fs.writeFileSync(opts.out, fakeMp4);
          fs.writeFileSync(opts.poster, fakeJpg);
          if (opts.posterWebp) fs.writeFileSync(opts.posterWebp, fakeWebp);
          return { ok: true, loadInfo: { kartId: "whiteknightxun" } };
        },
      });
      assert.equal(workerCycle.processedCount, 1);
      assert.equal(workerCycle.processed[0].status, "ready");
      assert.equal(workerCycle.processed[0].replayId, replayId);
      assert.deepEqual(ttRenderCalls, [
        { mode: "chase_near", autoFollow: false, povIndex: 0, overlay: "client-replay-theater", width: 1920, height: 1080, fps: 60 },
      ], "X-123: TT replay render worker must render fixed chase_near (autoFollow=false) at 1080p60 with client-replay-theater overlay");

      // 23e. Bucket isolation check: ALL replay artifacts live in publicMediaR2; privateCipherR2 has ZERO replay objects!
      const publicKeys = [...publicMediaR2._objects.keys()];
      const privateKeys = [...privateCipherR2._objects.keys()];
      assert.ok(publicKeys.some((k) => k.endsWith(".mp4")), "MP4 must be stored in dedicated ARENA_MEDIA_R2");
      assert.ok(publicKeys.some((k) => k.endsWith(".jpg")), "poster JPG must be stored in dedicated ARENA_MEDIA_R2");
      assert.ok(publicKeys.some((k) => k.endsWith(".ksvx.gz")), "ksvx must be stored in dedicated ARENA_MEDIA_R2");
      assert.equal(
        privateKeys.some((k) => k.includes("public/replays/")),
        false,
        "private ARENA_R2 must NEVER receive public replay artifacts"
      );

      // 23f. Public GET /v1/replays list, filtering, detail, Range 206 video streaming, .ksvx & .ksv downloads
      const pubList = await (await rplFetch("https://api.arena.rekart.racing/v1/replays?board=single_tt&track=village_R01&tag=AI")).json();
      assert.equal(pubList.total, 1);
      assert.equal(pubList.items[0].replayId, replayId);
      assert.equal(pubList.items[0].cameraMode, "chase_near");
      assert.equal(pubList.items[0].overlayStyle, "client-replay-theater");
      assert.equal(pubList.items[0].width, 1920);
      assert.equal(pubList.items[0].height, 1080);
      assert.equal(pubList.items[0].fps, 60);
      assert.equal(pubList.items[0].videoUrl, `/v1/replays/${replayId}/video`);

      const tasFiltered = await (await rplFetch("https://api.arena.rekart.racing/v1/replays?tag=TAS")).json();
      assert.equal(tasFiltered.total, 0);

      const detailDoc = await (await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}`)).json();
      assert.equal(detailDoc.ok, true);
      assert.equal(detailDoc.replay.finishTimeMs, 50432);

      const rangeRes = await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/video`, {
        headers: { Range: "bytes=0-127" },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("Content-Type"), "video/mp4");
      assert.equal(rangeRes.headers.get("Content-Range"), `bytes 0-127/${fakeMp4.byteLength}`);
      const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
      assert.ok(rangeBytes.equals(fakeMp4.subarray(0, 128)));

      const ksvxDown = await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/ksvx`);
      assert.equal(ksvxDown.status, 200);
      assert.equal(ksvxDown.headers.get("Content-Encoding"), "gzip");
      assert.ok(String(ksvxDown.headers.get("Content-Disposition") || "").includes(`${replayId}.ksvx`));

      const ksvDown = await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/ksv`);
      assert.equal(ksvDown.status, 200);
      assert.ok(Buffer.from(await ksvDown.arrayBuffer()).equals(dummyKsvBuf));

      // 23g. Manual re-record enqueue by replayId + HEAD /video + R2 metadata + dynamic CDN list URLs + symmetric secret distinctness
      const headVideo = await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/video`, { method: "HEAD" });
      assert.equal(headVideo.status, 200);
      assert.equal(headVideo.headers.get("Accept-Ranges"), "bytes");
      assert.equal(headVideo.headers.get("Content-Length"), String(fakeMp4.byteLength));

      // Verify R2 httpMetadata carries contentEncoding & contentDisposition for direct CDN downloads (P1-2)
      const ksvxR2Key = publicKeys.find((k) => k.endsWith(".ksvx.gz"));
      assert.equal(publicMediaR2._objects.get(ksvxR2Key).httpMetadata.contentEncoding, "gzip");
      assert.ok(String(publicMediaR2._objects.get(ksvxR2Key).httpMetadata.contentDisposition).includes("attachment"));

      // Symmetric secret distinctness on judge claim when JUDGE_RUNNER_SECRET === REPLAY_PUBLISHER_SECRET
      const symCollideRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/judge/claim", {
          method: "POST",
          headers: { Authorization: `Bearer ${stdSec}`, "Content-Type": "application/json" },
          body: "{}",
        }),
        { ...rplEnv, REPLAY_PUBLISHER_SECRET: stdSec },
        rplNow,
      );
      assert.equal(symCollideRes.status, 503);
      assert.equal((await symCollideRes.json()).code, "REPLAY_PUBLISHER_SECRET_NOT_DISTINCT");

      // P0-3 regression: render-worker MUST reject SSRF publishUrl, path-traversal replayId, and non-HTTPS remote endpoint
      await assert.rejects(
        () =>
          runReplayRenderWorkerCycle({
            endpoint: "http://evil.example",
            secret: pubSec,
            fetchImpl: rplFetch,
            renderImpl: async () => ({ ok: true }),
          }),
        /https:\/\//i
      );
      await assert.rejects(
        () =>
          runReplayRenderWorkerCycle({
            endpoint: "https://api.arena.rekart.racing",
            secret: pubSec,
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    replayId: "rpl_good_1234",
                    sourceUrl: "/v1/replays/queue/rpl_good_1234/source",
                    videoUploadUrl: "/v1/replays/rpl_good_1234/media/video",
                    posterUploadUrl: "/v1/replays/rpl_good_1234/media/poster",
                    publishUrl: "@attacker.example/steal",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            renderImpl: async () => ({ ok: true }),
          }),
        /Refusing untrusted replay job URLs/i
      );
      await assert.rejects(
        () =>
          runReplayRenderWorkerCycle({
            endpoint: "https://api.arena.rekart.racing",
            secret: pubSec,
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  ok: true,
                  job: {
                    replayId: "../../escape",
                    sourceUrl: "/v1/replays/queue/..%2F..%2Fescape/source",
                    videoUploadUrl: "/v1/replays/..%2F..%2Fescape/media/video",
                    posterUploadUrl: "/v1/replays/..%2F..%2Fescape/media/poster",
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            renderImpl: async () => ({ ok: true }),
          }),
        /Refusing untrusted replay job replayId/i
      );

      // P0-4 regression: 19-track hard_tt + syncSingleTracks + 19 replayArtifacts stays strictly < 50 KV ops!
      const kvOpsCounter = { ops: 0 };
      const countedKv = {
        async get(k, type) { kvOpsCounter.ops += 1; return rplKv.get(k, type); },
        async put(k, v, opts) { kvOpsCounter.ops += 1; return rplKv.put(k, v, opts); },
        async delete(k) { kvOpsCounter.ops += 1; return rplKv.delete(k); },
        async list(opts) { kvOpsCounter.ops += 1; return rplKv.list(opts); },
      };
      const hardEnv = { ...rplEnv, ARENA_STORE: countedKv };
      const hardFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), hardEnv, rplNow);
      const hardSub = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
        board: "hard_tt",
        team: "speed-lab",
        kartId: "whiteknightxun",
        token: rplTok,
        standardPrivacyAcknowledged: true,
        syncSingleTracks: true,
        fetchImpl: hardFetch,
      });
      assert.equal(hardSub.status, 201);
      const hardId = hardSub.receipt.submissionId;
      const hardSubPart = hardId.replace(/^sub_/, "");
      const hardTracks19 = Array.from({ length: 19 }, (_, idx) => `hard_R${String(idx + 1).padStart(2, "0")}`);
      kvOpsCounter.ops = 0;
      const hardResultRes = await hardFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${hardId}/result`, {
        method: "POST",
        headers: { Authorization: `Bearer ${stdSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 950_000,
          tasTag: "AI",
          runnerId: "std-node-1",
          trackResults: hardTracks19.map((tid) => ({ trackId: tid, finished: true, finishTimeMs: 50_000, attempts: 10 })),
          replayArtifacts: hardTracks19.map((tid) => ({
            replayId: `rpl_${hardSubPart}_${tid}`,
            trackId: tid,
            finishTimeMs: 50_000,
          })),
        }),
      });
      assert.equal(hardResultRes.status, 200);
      const hardResDoc = await hardResultRes.json();
      assert.equal(hardResDoc.queuedReplays.length, 19);
      assert.ok(
        kvOpsCounter.ops < 50,
        `19-track hard_tt + syncSingleTracks + 19 queued replays MUST stay < 50 KV ops, got ${kvOpsCounter.ops}`
      );

      const reEnqueueRes = await rplFetch("https://api.arena.rekart.racing/v1/replays/queue/enqueue", {
        method: "POST",
        headers: { Authorization: `Bearer ${pubSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({ replayId }),
      });
      assert.equal(reEnqueueRes.status, 200);
      assert.deepEqual((await reEnqueueRes.json()).queuedReplays, [replayId]);

      // Dynamic CDN URL resolution on BOTH GET /v1/replays AND GET /v1/replays/:id (P2-5)
      const cdnEnv = { ...rplEnv, MEDIA_PUBLIC_BASE_URL: "https://media.arena.rekart.racing" };
      const cdnDetail = await (
        await handleArenaApiRequest(
          new Request(`https://api.arena.rekart.racing/v1/replays/${replayId}`),
          cdnEnv,
          rplNow,
        )
      ).json();
      const cdnList = await (
        await handleArenaApiRequest(
          new Request("https://api.arena.rekart.racing/v1/replays"),
          cdnEnv,
          rplNow,
        )
      ).json();
      assert.ok(
        cdnDetail.replay.videoUrl.startsWith("https://media.arena.rekart.racing/public/replays/"),
        `Expected CDN video URL, got ${cdnDetail.replay.videoUrl}`
      );
      assert.equal(cdnList.items[0].videoUrl, cdnDetail.replay.videoUrl);

      // 23h. R2 1 GiB video cap + chunked multipart upload (bypasses Cloudflare Edge 100 MiB request cap)
      assert.equal(MAX_REPLAY_VIDEO_R2_BYTES, 1024 * 1024 * 1024);
      const oversizeMpuInit = await rplFetch(
        `https://api.arena.rekart.racing/v1/replays/${replayId}/media/video/multipart/init`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${pubSec}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            totalBytes: MAX_REPLAY_VIDEO_R2_BYTES + 1,
            sha256: "a".repeat(64),
          }),
        },
      );
      assert.equal(oversizeMpuInit.status, 413);
      assert.equal((await oversizeMpuInit.json()).code, "MEDIA_TOO_LARGE");

      const mpuTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-r2-mpu-"));
      try {
        const partSize = 5 * 1024 * 1024;
        const bigMp4 = Buffer.alloc(partSize + 4096, 0x33);
        Buffer.from("00000018667479706d703432", "hex").copy(bigMp4, 0);
        // Distinct boundary bytes across the 5 MiB part split
        for (let i = 0; i < 64; i += 1) bigMp4[partSize - 32 + i] = i & 0xff;
        const bigMp4Path = path.join(mpuTmpDir, "big-1080p60.mp4");
        fs.writeFileSync(bigMp4Path, bigMp4);

        const mpuUp = await uploadMediaBinary({
          baseUrl: "https://api.arena.rekart.racing",
          uploadPath: `/v1/replays/${replayId}/media/video`,
          authHeaders: { Authorization: `Bearer ${pubSec}`, Accept: "application/json" },
          filePath: bigMp4Path,
          contentType: "video/mp4",
          fetchImpl: rplFetch,
          multipartThresholdBytes: 1024 * 1024,
          partSize,
        });
        assert.equal(mpuUp.ok, true);
        assert.equal(mpuUp.storageBackend, "media_r2");
        assert.equal(mpuUp.multipartParts, 2);
        assert.equal(mpuUp.bytes, bigMp4.byteLength);

        const spanStart = partSize - 32;
        const spanEnd = partSize + 31;
        const spanRes = await rplFetch(`https://api.arena.rekart.racing/v1/replays/${replayId}/video`, {
          headers: { Range: `bytes=${spanStart}-${spanEnd}` },
        });
        assert.equal(spanRes.status, 206);
        assert.equal(spanRes.headers.get("Content-Range"), `bytes ${spanStart}-${spanEnd}/${bigMp4.byteLength}`);
        assert.ok(
          Buffer.from(await spanRes.arrayBuffer()).equals(bigMp4.subarray(spanStart, spanEnd + 1)),
          "Range 206 across R2 multipart part boundary must match exact bytes"
        );
      } finally {
        fs.rmSync(mpuTmpDir, { recursive: true, force: true });
      }
    }

    // 25b. X-109 Arena battle auto-recording: every battle replay renders TWO videos at 720p60:
    //      (1) 追尾近景+自动跟拍 chase_near (autoFollow=true)  (2) champion fixed 追尾近景 chase_near (champion POV slot).
    {
      const frame24 = (t, lap = 3, lapProgress = 1) => [
        t, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, lap, lapProgress,
      ];
      const frameFields = [
        "timeMs", "x", "y", "z", "q0", "q1", "q2", "q3", "vx", "vy", "vz", "speedKmh", "mask",
        "driftGauge", "nitroSlots", "boost", "miniBoost", "dualBoost", "exceedGauge", "exceed",
        "drifting", "grounded", "lap", "lapProgress",
      ];
      const buildBattleDoc = () => ({
        schema: "ksvx/v1.0",
        replayId: "rpl_battle_doc",
        mode: "battle",
        source: "recorded",
        engineId: "rekart_phys",
        engineSha256: "b".repeat(64),
        trackId: "village_R01",
        laps: 2,
        timingMode: "fixed",
        stepDtMs: 16,
        durationMs: 97124,
        coordinateSpace: "native",
        coordinateFrame: "native",
        frameFields,
        cars: [
          { carIndex: 0, label: "宝宝", team: "apex-zero", kartId: "whiteknightxun", finished: true, finishMs: 96491, rank: 4, status: "finished", frames: [frame24(0), frame24(97124)] },
          { carIndex: 1, label: "小乖", team: "tas-lab", kartId: "whiteknightxun", finished: true, finishMs: 96224, rank: 2, status: "finished", frames: [frame24(0), frame24(97124)] },
          { carIndex: 2, label: "黑妞", team: "speed-lab", kartId: "whiteknightxun", finished: true, finishMs: 97124, rank: 5, status: "finished", frames: [frame24(0), frame24(97124)] },
          { carIndex: 3, label: "胖墩", team: "nova-racing", kartId: "whiteknightxun", finished: true, finishMs: 95907, rank: 1, status: "finished", frames: [frame24(0), frame24(97124)] },
          { carIndex: 4, label: "小强", team: "delta-ai", kartId: "whiteknightxun", finished: true, finishMs: 96424, rank: 3, status: "finished", frames: [frame24(0), frame24(97124)] },
        ],
      });

      // Pure analysis: champion slot accounts for Replay Theater player-first slot ordering.
      const analysis = analyzeKsvxReplayForRender(buildBattleDoc());
      assert.equal(analysis.isBattle, true);
      assert.equal(analysis.champion.label, "胖墩");
      assert.equal(analysis.champion.docIndex, 3);
      assert.equal(analysis.champion.slotIndex, 3);
      assert.deepEqual(
        analysis.renderModes.map((m) => [m.role, m.mode, m.autoFollow, m.povIndex, m.cameraMode]),
        [["primary", "chase_near", true, 0, "chase_near"], ["champion_chase", "chase_near", false, 3, "chase_near"]]
      );
      // Explicit isPlayer at doc index 1 moves to slot 0 (player-first); champion doc index 0 gets slot 1.
      const explicitPlayerDoc = buildBattleDoc();
      explicitPlayerDoc.cars[1].isPlayer = true;
      explicitPlayerDoc.cars[0].finishMs = 94000;
      explicitPlayerDoc.cars[0].rank = 1;
      explicitPlayerDoc.cars[3].finishMs = 95907;
      explicitPlayerDoc.cars[3].rank = 2;
      const explicitAnalysis = analyzeKsvxReplayForRender(explicitPlayerDoc);
      assert.equal(explicitAnalysis.champion.docIndex, 0);
      assert.equal(explicitAnalysis.champion.slotIndex, 1);
      assert.equal(explicitAnalysis.renderModes[1].povIndex, 1);
      // Rankless fallback: finished + positive progress determines champion without guessing.
      const fallbackDoc = buildBattleDoc();
      fallbackDoc.cars.forEach((c) => { delete c.rank; });
      fallbackDoc.cars[1].finishMs = 93000;
      fallbackDoc.cars[1].frames = [frame24(0, 3, 1), frame24(97124, 3, 1)];
      const fallbackAnalysis = analyzeKsvxReplayForRender(fallbackDoc);
      assert.equal(fallbackAnalysis.champion.label, "小乖");
      // TT / single-car replay keeps single chase_near render; single-car doc on battle_single MUST NOT falsely dual-render (X-122/X-123).
      const ttDoc = { ...buildBattleDoc(), mode: "tt", cars: [buildBattleDoc().cars[0]] };
      assert.equal(analyzeKsvxReplayForRender(ttDoc).renderModes.length, 1);
      assert.equal(analyzeKsvxReplayForRender(ttDoc).renderModes[0].mode, "chase_near");
      const singleCarBattleBoard = analyzeKsvxReplayForRender(ttDoc, { board: "battle_single" });
      assert.equal(singleCarBattleBoard.isBattle, false);
      assert.deepEqual(singleCarBattleBoard.renderModes.map((m) => m.mode), ["chase_near"]);
      const multiCarBattleBoard = analyzeKsvxReplayForRender(
        { ...buildBattleDoc(), mode: "tt" },
        { board: "battle_single" }
      );
      assert.equal(multiCarBattleBoard.isBattle, true);
      assert.deepEqual(
        multiCarBattleBoard.renderModes.map((m) => [m.mode, m.autoFollow]),
        [["chase_near", true], ["chase_near", false]]
      );

      const bKv = createMemoryKv();
      const bPrivR2 = createMemoryR2();
      const bMediaR2 = createMemoryR2();
      const bStdSec = "std_judge_secret_battle_123456";
      const bPubSec = "replay_pub_secret_battle_987654";
      const bEnv = {
        ARENA_STORE: bKv,
        ARENA_R2: bPrivR2,
        ARENA_MEDIA_R2: bMediaR2,
        SEASON_PHASE: "phase1_live",
        ENCLAVE_MODE: "gateway_prep",
        API_TOKEN_SIGNING_SECRET: "api_sign_battle_secret_000111222",
        JUDGE_RUNNER_SECRET: bStdSec,
        REPLAY_PUBLISHER_SECRET: bPubSec,
      };
      const bNow = Date.parse("2026-12-22T12:00:00+08:00");
      const bFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), bEnv, bNow);
      const bTok = await mintTeamApiToken({
        team: "battle-lab",
        secret: bEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: Math.floor(bNow / 1000) + 7200,
      });
      const bSub = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
        board: "battle_single",
        team: "battle-lab",
        kartId: "whiteknightxun",
        token: bTok,
        standardPrivacyAcknowledged: true,
        fetchImpl: bFetch,
      });
      assert.equal(bSub.status, 201);
      const bClaim = await (
        await bFetch("https://api.arena.rekart.racing/v1/judge/claim", {
          method: "POST",
          headers: { Authorization: `Bearer ${bStdSec}`, "Content-Type": "application/json" },
          body: JSON.stringify({ runnerId: "std-battle-1" }),
        })
      ).json();
      assert.ok(bClaim.job);
      assert.equal(bClaim.job.board, "battle_single");

      // X-122: Single-car battle qualification submission MUST NOT enqueue battle replay videos.
      const qualResultRes = await bFetch(`https://api.arena.rekart.racing${bClaim.job.resultUrl}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bStdSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 95907,
          tasTag: "AI",
          runnerId: "std-battle-1",
          trackResults: [{ trackId: "village_R01", finished: true, finishTimeMs: 95907, attempts: 1 }],
          replayArtifacts: [{ replayId: "rpl_ignored_qual_village_R01", trackId: "village_R01", finishTimeMs: 95907 }],
        }),
      });
      assert.equal(qualResultRes.status, 200);
      const qualResultDoc = await qualResultRes.json();
      assert.equal(qualResultDoc.queuedReplays, undefined, "battle qualification submission must NOT enqueue replay videos");

      // X-122: Out-of-band multi-car battle replay staging via /v1/judge/battle-replays/:board
      const battleDoc = buildBattleDoc();
      const battleJson = Buffer.from(JSON.stringify(battleDoc), "utf8");
      const battleGz = zlib.gzipSync(battleJson);
      const ksvxSha = crypto.createHash("sha256").update(battleJson).digest("hex");
      const ksvxGzSha = crypto.createHash("sha256").update(battleGz).digest("hex");
      const battleBatchId = "2026-12-22T12:00:00Z-r4";

      // Fail-closed: single-car racerCount < 2 is rejected
      const badBattleUpload = await bFetch("https://api.arena.rekart.racing/v1/judge/battle-replays/battle_single", {
        method: "POST",
        headers: { Authorization: `Bearer ${bStdSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          batchId: battleBatchId,
          matchId: "r1_m1",
          trackId: "village_R01",
          racerCount: 1,
          ksvxGzipBase64: battleGz.toString("base64"),
        }),
      });
      assert.equal(badBattleUpload.status, 400);
      assert.equal((await badBattleUpload.json()).code, "INVALID_BATTLE_RACER_COUNT");

      const stageBattle = await bFetch("https://api.arena.rekart.racing/v1/judge/battle-replays/battle_single", {
        method: "POST",
        headers: { Authorization: `Bearer ${bStdSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          batchId: battleBatchId,
          matchId: "r1_m1",
          roundNumber: 1,
          trackId: "village_R01",
          racerCount: 5,
          championTeam: "nova-racing",
          participants: ["apex-zero", "tas-lab", "speed-lab", "nova-racing", "delta-ai"],
          engineId: "rekart_phys",
          engineSha256: "b".repeat(64),
          kartId: "whiteknightxun",
          laps: 2,
          stepDtMs: 16,
          durationMs: 97124,
          finishTimeMs: 95907,
          frameCount: 2,
          ksvxSha256: ksvxSha,
          ksvxGzipSha256: ksvxGzSha,
          ksvxBytes: battleJson.byteLength,
          ksvxGzipBytes: battleGz.byteLength,
          ksvxGzipBase64: battleGz.toString("base64"),
        }),
      });
      assert.equal(stageBattle.status, 200);
      const stageBattleDoc = await stageBattle.json();
      assert.equal(stageBattleDoc.racerCount, 5);
      const battleReplayId = stageBattleDoc.replayId;
      assert.ok(battleReplayId.startsWith("rpl_btl_battle_single_"));

      // Publish battle-results with replayArtifacts -> auto-enqueues in < 50 KV ops
      const bKvOps = { ops: 0 };
      const bCountedKv = {
        async get(k, type) { bKvOps.ops += 1; return bKv.get(k, type); },
        async put(k, v, opts) { bKvOps.ops += 1; return bKv.put(k, v, opts); },
        async delete(k) { bKvOps.ops += 1; return bKv.delete(k); },
        async list(opts) { bKvOps.ops += 1; return bKv.list(opts); },
      };
      const battleResultPayload = {
        batchId: battleBatchId,
        rounds: 4,
        runnerId: "std-battle-1",
        entries: [
          { team: "nova-racing", rating: 1528.4, ratingBefore: 1500, matchesDelta: 4, winsDelta: 3, kartId: "whiteknightxun" },
          { team: "tas-lab", rating: 1471.6, ratingBefore: 1500, matchesDelta: 4, winsDelta: 1, kartId: "whiteknightxun" },
        ],
        replayArtifacts: [
          {
            replayId: battleReplayId,
            matchId: "r1_m1",
            trackId: "village_R01",
            racerCount: 5,
            team: "nova-racing",
            kartId: "whiteknightxun",
            finishTimeMs: 95907,
            ksvxSha256: ksvxSha,
          },
        ],
      };
      const battleResultRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/judge/battle-results/battle_single", {
          method: "POST",
          headers: { Authorization: `Bearer ${bStdSec}`, "Content-Type": "application/json" },
          body: JSON.stringify(battleResultPayload),
        }),
        { ...bEnv, ARENA_STORE: bCountedKv },
        bNow
      );
      assert.equal(battleResultRes.status, 200);
      const battleResultDoc = await battleResultRes.json();
      assert.deepEqual(battleResultDoc.queuedReplays, [battleReplayId], "battle-results must auto-enqueue multi-car battle replays");
      assert.ok(bKvOps.ops < 50, `battle-results + replay staging must stay < 50 KV ops (got ${bKvOps.ops})`);

      // Idempotent batchId retry must NOT re-enqueue
      const dupBattleRes = await bFetch("https://api.arena.rekart.racing/v1/judge/battle-results/battle_single", {
        method: "POST",
        headers: { Authorization: `Bearer ${bStdSec}`, "Content-Type": "application/json" },
        body: JSON.stringify(battleResultPayload),
      });
      assert.equal(dupBattleRes.status, 200);
      assert.equal((await dupBattleRes.json()).idempotent, true);

      // X-124: Queue status shows pending battle batch before claim
      const preStatus = await fetchReplayQueueStatus({
        endpoint: "https://api.arena.rekart.racing",
        secret: bPubSec,
        fetchImpl: bFetch,
      });
      assert.equal(preStatus.ok, true);
      assert.equal(preStatus.mediaR2Connected, true);
      assert.equal(preStatus.pendingBatchCount, 1);

      const fakePrimaryMp4 = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(2048, 0x6a)]);
      const fakeChaseMp4 = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(2048, 0x7b)]);
      const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
      const fakeWebp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ");
      const renderCalls = [];
      const battleCycle = await runReplayRenderWorkerCycle({
        endpoint: "https://api.arena.rekart.racing",
        secret: bPubSec,
        workerId: "mac-battle-render-01",
        fetchImpl: bFetch,
        renderImpl: async (opts) => {
          renderCalls.push({
            mode: opts.mode,
            autoFollow: opts.autoFollow,
            povIndex: opts.povIndex,
            width: opts.width,
            height: opts.height,
            fps: opts.fps,
            out: opts.out,
            noPoster: opts.noPoster,
          });
          const isChase = Boolean(opts.noPoster);
          fs.writeFileSync(opts.out, isChase ? fakeChaseMp4 : fakePrimaryMp4);
          if (!isChase) {
            fs.writeFileSync(opts.poster, fakeJpg);
            if (opts.posterWebp) fs.writeFileSync(opts.posterWebp, fakeWebp);
          }
          return { ok: true, loadInfo: { kartId: "whiteknightxun" } };
        },
      });
      assert.equal(battleCycle.processedCount, 1);
      assert.equal(battleCycle.processed[0].status, "ready");
      assert.equal(battleCycle.processed[0].champion.slotIndex, 3);
      assert.equal(renderCalls.length, 2, "battle replay MUST invoke renderer twice (chase_near auto-follow + champion chase_near)");
      assert.deepEqual(
        renderCalls.map((c) => [c.mode, c.autoFollow, c.povIndex, c.width, c.height, c.fps]),
        [["chase_near", true, 0, 1920, 1080, 60], ["chase_near", false, 3, 1920, 1080, 60]],
        "battle dual render must be chase_near (autoFollow=true) then champion chase_near POV (autoFollow=false) at 1080p60"
      );
      assert.equal(renderCalls[0].noPoster, false);
      assert.equal(renderCalls[1].noPoster, true);
      assert.notEqual(renderCalls[0].out, renderCalls[1].out);

      const bPublicKeys = [...bMediaR2._objects.keys()];
      const bVideoKeys = bPublicKeys.filter((k) => k.endsWith(".mp4"));
      assert.equal(bVideoKeys.length, 2, "battle replay must upload TWO videos (chase_near auto-follow + champion chase_near)");
      assert.deepEqual(
        [...bPrivR2._objects.keys()],
        [`standard/${bSub.receipt.submissionId}/package.zip`],
        "private ciphertext/package bucket must hold only submission package and stay isolated from public replay media"
      );

      const bList = await (await bFetch("https://api.arena.rekart.racing/v1/replays?board=battle_single")).json();
      assert.equal(bList.total, 1);
      assert.equal(bList.items[0].replayId, battleReplayId);
      assert.equal(bList.items[0].cameraMode, "chase_near");
      assert.equal(bList.items[0].chaseCameraMode, "chase_near");
      assert.equal(bList.items[0].width, 1920);
      assert.equal(bList.items[0].height, 1080);
      assert.equal(bList.items[0].fps, 60);
      assert.equal(bList.items[0].overlayStyle, "client-replay-theater");
      assert.equal(bList.items[0].champion.slotIndex, 3);
      assert.equal(bList.items[0].videoUrl, `/v1/replays/${battleReplayId}/video`);
      assert.equal(bList.items[0].videoChaseUrl, `/v1/replays/${battleReplayId}/video_chase`);

      const chaseRangeRes = await bFetch(`https://api.arena.rekart.racing/v1/replays/${battleReplayId}/video_chase`, {
        headers: { Range: "bytes=0-127" },
      });
      assert.equal(chaseRangeRes.status, 206);
      assert.equal(chaseRangeRes.headers.get("Content-Type"), "video/mp4");
      assert.equal(chaseRangeRes.headers.get("Content-Range"), `bytes 0-127/${fakeChaseMp4.byteLength}`);
      assert.ok(Buffer.from(await chaseRangeRes.arrayBuffer()).equals(fakeChaseMp4.subarray(0, 128)));

      // X-124: Failed render tracking + batch retry-failed recovery
      const failReport = await bFetch(`https://api.arena.rekart.racing/v1/replays/queue/${battleReplayId}/fail`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bPubSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "simulated ffmpeg crash" }),
      });
      assert.equal(failReport.status, 200);
      const statusWithFail = await fetchReplayQueueStatus({
        endpoint: "https://api.arena.rekart.racing",
        secret: bPubSec,
        fetchImpl: bFetch,
      });
      assert.equal(statusWithFail.failedCount, 1);
      assert.equal(statusWithFail.failed[0].replayId, battleReplayId);
      assert.equal(statusWithFail.failed[0].reason, "simulated ffmpeg crash");

      const retryRes = await retryFailedReplays({
        endpoint: "https://api.arena.rekart.racing",
        secret: bPubSec,
        replayIds: [battleReplayId],
        fetchImpl: bFetch,
      });
      assert.equal(retryRes.requeuedCount, 1);
      assert.deepEqual(retryRes.requeuedReplays, [battleReplayId]);
      const statusAfterRetry = await fetchReplayQueueStatus({
        endpoint: "https://api.arena.rekart.racing",
        secret: bPubSec,
        fetchImpl: bFetch,
      });
      assert.equal(statusAfterRetry.failedCount, 0);
      assert.equal(statusAfterRetry.queuedCount, 1);

      // Battle publish without the champion chase_far video must fail closed.
      const noChasePublish = await bFetch("https://api.arena.rekart.racing/v1/replays/publish", {
        method: "POST",
        headers: { Authorization: `Bearer ${bPubSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          replayId: "rpl_battle_no_chase",
          board: "battle_single",
          trackId: "village_R01",
          team: "battle-lab",
          engineId: "rekart_phys",
          finishTimeMs: 95907,
          durationMs: 97124,
          videoUrl: "https://media.arena.rekart.racing/public/replays/rpl_battle_no_chase/v.mp4",
        }),
      });
      assert.equal(noChasePublish.status, 400);
      assert.equal((await noChasePublish.json()).code, "VIDEO_CHASE_ASSET_REQUIRED");

      // Legacy TT leaderboard entry (persisted before replayId field existed) must backfill replayId/ksvxUrl/ksvUrl
      // on GET /v1/leaderboard and permanently persist replayId back onto lb: on POST /v1/replays/publish.
      const legacySubId = "sub_20261221_legacytt001";
      const legacyReplayId = "rpl_20261221_legacytt001_village_R01";
      await bKv.put(
        "lb:phase1_live:single_tt:village_R01",
        JSON.stringify({
          schema: "rekart-arena-leaderboard/v1",
          phase: "phase1_live",
          board: "single_tt",
          trackId: "village_R01",
          updatedAt: "2026-12-21T12:00:00.000Z",
          entries: [
            {
              teamKey: "legacy-team",
              team: "legacy-team",
              finishTimeMs: 91500,
              tasTag: "AI",
              decisionStepDtMs: 16,
              kartId: "whiteknightxun",
              submissionId: legacySubId,
              evaluatedAt: "2026-12-21T12:00:00.000Z",
            },
          ],
        }),
      );
      await bKv.put(
        `replay_meta:${legacyReplayId}`,
        JSON.stringify({
          replayId: legacyReplayId,
          submissionId: legacySubId,
          board: "single_tt",
          trackId: "village_R01",
          team: "legacy-team",
          kartId: "whiteknightxun",
          engineId: "rekart_phys",
          finishTimeMs: 91500,
          durationMs: 91500,
          status: "staged",
          ksvxAsset: { storageBackend: "media_r2", r2Key: `public/replays/${legacyReplayId}/a.ksvx.gz` },
          ksvAsset: { storageBackend: "media_r2", r2Key: `public/replays/${legacyReplayId}/a.ksv` },
        }),
      );
      const legacyLbRes = await bFetch("https://api.arena.rekart.racing/v1/leaderboard?board=tt_single&track=village_R01");
      assert.equal(legacyLbRes.status, 200);
      const legacyLbDoc = await legacyLbRes.json();
      assert.equal(legacyLbDoc.entries.length, 1);
      assert.equal(legacyLbDoc.entries[0].replayId, legacyReplayId);
      assert.equal(legacyLbDoc.entries[0].ksvxUrl, `/v1/replays/${legacyReplayId}/ksvx`);
      assert.equal(legacyLbDoc.entries[0].ksvUrl, `/v1/replays/${legacyReplayId}/ksv`);

      const legacyPubRes = await bFetch("https://api.arena.rekart.racing/v1/replays/publish", {
        method: "POST",
        headers: { Authorization: `Bearer ${bPubSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          replayId: legacyReplayId,
          submissionId: legacySubId,
          board: "single_tt",
          trackId: "village_R01",
          team: "legacy-team",
          kartId: "whiteknightxun",
          engineId: "rekart_phys",
          finishTimeMs: 91500,
          durationMs: 91500,
          cameraMode: "chase_near",
          videoUrl: `https://media.arena.rekart.racing/public/replays/${legacyReplayId}/v.mp4`,
        }),
      });
      assert.equal(legacyPubRes.status, 200);
      const persistedLb = JSON.parse(await bKv.get("lb:phase1_live:single_tt:village_R01"));
      assert.equal(persistedLb.entries[0].replayId, legacyReplayId, "publish must permanently backfill replayId onto lb: entry");
      assert.equal(persistedLb.entries[0].hasKsv, true);

      // Local `--publish-local` pipeline must also render & publish both videos for battle .ksvx.
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-battle-local-"));
      try {
        const localKsvxPath = path.join(tmpDir, "battle.ksvx");
        fs.writeFileSync(localKsvxPath, battleJson);
        const localCalls = [];
        const localRes = await renderAndPublishLocalKsvx({
          ksvxPath: localKsvxPath,
          replayId: "rpl_battle_local_dual",
          endpoint: "https://api.arena.rekart.racing",
          secret: bPubSec,
          fetchImpl: bFetch,
          renderImpl: async (opts) => {
            localCalls.push({
              mode: opts.mode,
              autoFollow: opts.autoFollow,
              povIndex: opts.povIndex,
              width: opts.width,
              height: opts.height,
              fps: opts.fps,
            });
            const isChase = Boolean(opts.noPoster);
            fs.writeFileSync(opts.out, isChase ? fakeChaseMp4 : fakePrimaryMp4);
            if (!isChase) {
              fs.writeFileSync(opts.poster, fakeJpg);
              if (opts.posterWebp) fs.writeFileSync(opts.posterWebp, fakeWebp);
            }
            return { ok: true, loadInfo: { kartId: "whiteknightxun" } };
          },
        });
        assert.deepEqual(localCalls, [
          { mode: "chase_near", autoFollow: true, povIndex: 0, width: 1920, height: 1080, fps: 60 },
          { mode: "chase_near", autoFollow: false, povIndex: 3, width: 1920, height: 1080, fps: 60 },
        ]);
        assert.equal(localRes.ok, true);
        assert.equal(localRes.replay.board, "battle_single");
        assert.equal(localRes.replay.cameraMode, "chase_near");
        assert.equal(localRes.replay.chaseCameraMode, "chase_near");
        assert.equal(localRes.replay.width, 1920);
        assert.equal(localRes.replay.height, 1080);
        assert.equal(localRes.replay.fps, 60);
        assert.equal(localRes.replay.champion.slotIndex, 3);
        assert.equal(localRes.replay.videoChaseUrl, "/v1/replays/rpl_battle_local_dual/video_chase");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // 30. Per-interval independent Time Trial AI ranking (8ms / 16ms / 32ms + TAS coexist per team),
    //     per-interval delete rollback, and battle pool `decisionStepDtMs` persistence.
    {
      const freqKv = createMemoryKv();
      const freqSec = "freq-judge-secret-xyz";
      const freqNow = Date.parse("2026-12-22T08:00:00Z");
      const freqEnv = {
        ...env,
        SEASON_PHASE: "phase1_live",
        ALLOW_PREP_BATTLE: "1",
        ARENA_STORE: freqKv,
        JUDGE_RUNNER_SECRET: freqSec,
      };
      const freqFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), freqEnv, freqNow);
      const teamTok = await mintTeamApiToken({
        team: "multi-hz",
        secret: freqEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: Math.floor(freqNow / 1000) + 7200,
      });

      const submitAndScore = async ({ board = "single_tt", finishTimeMs, tasTag = "AI", decisionStepDtMs = 16, submissionKind = "model", tasTiming = null }) => {
        const up = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
          board,
          trackId: board === "single_tt" ? "village_R01" : undefined,
          team: "multi-hz",
          kartId: "whiteknightxun",
          submissionKind,
          token: teamTok,
          standardPrivacyAcknowledged: true,
          fetchImpl: freqFetch,
        });
        assert.equal(up.status, 201, JSON.stringify(up));
        const subId = up.receipt.submissionId;
        const res = await freqFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${subId}/result`, {
          method: "POST",
          headers: { Authorization: `Bearer ${freqSec}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            passed: true,
            finishTimeMs,
            tasTag,
            runnerId: "std-freq-1",
            metrics: {
              ...(submissionKind === "tas" ? { submissionKind: "tas" } : { decisionStepDtMs }),
              ...(tasTiming || {}),
            },
          }),
        });
        assert.equal(res.status, 200);
        return subId;
      };

      const id16Slow = await submitAndScore({ finishTimeMs: 50_200, tasTag: "AI", decisionStepDtMs: 16 });
      const id8 = await submitAndScore({ finishTimeMs: 49_500, tasTag: "AI", decisionStepDtMs: 8 });
      const id32 = await submitAndScore({ finishTimeMs: 52_100, tasTag: "AI", decisionStepDtMs: 32 });
      const idTas = await submitAndScore({
        finishTimeMs: 48_000,
        tasTag: "TAS",
        submissionKind: "tas",
        tasTiming: { timingMode: "fixed", stepDtMs: 8, sampleRateHz: 125 },
      });
      const id16Fast = await submitAndScore({ finishTimeMs: 49_900, tasTag: "AI", decisionStepDtMs: 16 });

      // All 4 distinct tracks (TAS, AI 8ms, AI 16ms, AI 32ms) coexist independently on the leaderboard!
      const lbAll = await (
        await freqFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=all")
      ).json();
      assert.equal(lbAll.count, 4, `Expected 4 independent rows (TAS + 8ms/16ms/32ms AI), got ${JSON.stringify(lbAll.entries)}`);
      assert.deepEqual(
        lbAll.entries.map((e) => [e.tasTag, e.decisionStepDtMs ?? null, e.finishTimeMs]),
        [
          ["TAS", null, 48_000],
          ["AI", 8, 49_500],
          ["AI", 16, 49_900],
          ["AI", 32, 52_100],
        ]
      );
      assert.equal(lbAll.entries[2].submissionId, id16Fast);

      // AI-only filter preserves all 3 distinct AI interval rows; TAS-only filter returns only TAS
      const lbAi = await (
        await freqFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=ai")
      ).json();
      assert.deepEqual(
        lbAi.entries.map((e) => [e.decisionStepDtMs, e.finishTimeMs]),
        [[8, 49_500], [16, 49_900], [32, 52_100]]
      );
      const lbTas = await (
        await freqFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=tas")
      ).json();
      assert.equal(lbTas.count, 1);
      assert.equal(lbTas.entries[0].submissionId, idTas);

      // Deleting the faster 16ms submission rolls back ONLY the 16ms row to id16Slow (50,200 ms),
      // leaving 8ms (id8) and 32ms (id32) untouched!
      const del16 = await freqFetch(`https://api.arena.rekart.racing/v1/submissions/${id16Fast}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${teamTok}` },
      });
      assert.equal(del16.status, 200);
      const lbAfterDel = await (
        await freqFetch("https://api.arena.rekart.racing/v1/leaderboard?board=single_tt&track=village_R01&tas=ai")
      ).json();
      assert.deepEqual(
        lbAfterDel.entries.map((e) => [e.decisionStepDtMs, e.finishTimeMs, e.submissionId]),
        [
          [8, 49_500, id8],
          [16, 50_200, id16Slow],
          [32, 52_100, id32],
        ]
      );

      // Battle pool slot stores & exposes decisionStepDtMs (single slot per team),
      // including closed-loop models auto-tagged TAS (must NOT silently coerce 8ms -> 16ms!).
      const idBattle8 = await submitAndScore({ board: "battle_single", finishTimeMs: 49_600, tasTag: "AI", decisionStepDtMs: 8 });
      const poolRes = await (
        await freqFetch("https://api.arena.rekart.racing/v1/judge/battle-pool/battle_single", {
          headers: { Authorization: `Bearer ${freqSec}` },
        })
      ).json();
      assert.equal(poolRes.count, 1);
      assert.equal(poolRes.entries[0].submissionId, idBattle8);
      assert.equal(poolRes.entries[0].decisionStepDtMs, 8);

      const idBattleTas8 = await submitAndScore({ board: "battle_single", finishTimeMs: 48_900, tasTag: "TAS", decisionStepDtMs: 8 });
      const poolAfterTas = await (
        await freqFetch("https://api.arena.rekart.racing/v1/judge/battle-pool/battle_single", {
          headers: { Authorization: `Bearer ${freqSec}` },
        })
      ).json();
      assert.equal(poolAfterTas.count, 1);
      assert.equal(poolAfterTas.entries[0].submissionId, idBattleTas8);
      assert.equal(poolAfterTas.entries[0].decisionStepDtMs, 8, "TAS-tagged closed-loop 8ms model must preserve 8ms in battle_pool");

      const slotsView = await (
        await freqFetch("https://api.arena.rekart.racing/v1/teams/multi-hz/battle-slots", {
          headers: { Authorization: `Bearer ${teamTok}` },
        })
      ).json();
      assert.equal(slotsView.slots.battle_single.decisionStepDtMs, 8);
      assert.equal(slotsView.eligibleByBoard.battle_single.length, 2);
      assert.ok(
        slotsView.eligibleByBoard.battle_single.every((e) => e.decisionStepDtMs === 8),
        `eligibleByBoard must expose decisionStepDtMs=8, got ${JSON.stringify(slotsView.eligibleByBoard.battle_single)}`
      );

      // Explicitly invalid decisionStepDtMs (e.g. 12ms) fails closed with 400 INVALID_DECISION_STEP_DT
      const upBadDt = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
        board: "single_tt",
        trackId: "village_R01",
        team: "multi-hz",
        kartId: "whiteknightxun",
        token: teamTok,
        standardPrivacyAcknowledged: true,
        fetchImpl: freqFetch,
      });
      const badDtRes = await freqFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${upBadDt.receipt.submissionId}/result`, {
        method: "POST",
        headers: { Authorization: `Bearer ${freqSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 49_000,
          tasTag: "AI",
          runnerId: "std-freq-1",
          metrics: { decisionStepDtMs: 12 },
        }),
      });
      assert.equal(badDtRes.status, 400);
      assert.equal((await badDtRes.json()).code, "INVALID_DECISION_STEP_DT");
    }

    // 26. Portal session auth for "My Submissions" (GET /v1/teams/:team/submissions, GET/DELETE /v1/submissions/:id)
    {
      const sessKv = createMemoryKv();
      const sessNow = Date.parse("2026-12-14T15:00:00+08:00");
      const sessEnv = {
        ...makeMockEnv(sessKv),
        SEASON_PHASE: "phase0_prep",
        ALLOW_PREP_CONFIDENTIAL: "0",
        ALLOW_PREP_BATTLE: "0",
      };
      const sessFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), sessEnv, sessNow);
      const sessExp = Math.floor(sessNow / 1000) + 7200;
      const ownerASess = await mintSessionToken({
        ownerHash: "a".repeat(32),
        secret: sessEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: sessExp,
      });
      const ownerBSess = await mintSessionToken({
        ownerHash: "b".repeat(32),
        secret: sessEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: sessExp,
      });
      const expiredSess = await mintSessionToken({
        ownerHash: "a".repeat(32),
        secret: sessEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: Math.floor(sessNow / 1000) - 60,
      });

      const regA = await (
        await sessFetch("https://api.arena.rekart.racing/v1/teams/register", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerASess}` },
          body: JSON.stringify({ team: "PortalOwnerA", entryType: "model", bio: "A", rulesAccepted: true }),
        })
      ).json();
      assert.equal(regA.ok, true);
      assert.ok(regA.apiToken);

      const regB = await (
        await sessFetch("https://api.arena.rekart.racing/v1/teams/register", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerBSess}` },
          body: JSON.stringify({ team: "PortalOwnerB", entryType: "model", bio: "B", rulesAccepted: true }),
        })
      ).json();
      assert.equal(regB.ok, true);

      const up1 = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
        board: "single_tt",
        trackId: "village_R01",
        team: "PortalOwnerA",
        kartId: "whiteknightxun",
        token: regA.apiToken,
        standardPrivacyAcknowledged: true,
        fetchImpl: sessFetch,
      });
      assert.ok(up1.receipt && up1.receipt.submissionId);
      const subId1 = up1.receipt.submissionId;

      const up2 = await uploadStandardPackage("https://api.arena.rekart.racing", sampleZipBuf, {
        board: "single_tt",
        trackId: "forest_R02",
        team: "PortalOwnerA",
        kartId: "whiteknightxun",
        token: regA.apiToken,
        standardPrivacyAcknowledged: true,
        fetchImpl: sessFetch,
      });
      assert.ok(up2.receipt && up2.receipt.submissionId);
      const subId2 = up2.receipt.submissionId;

      // Score submission 1 via judge runner
      const score1 = await (
        await sessFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${subId1}/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessEnv.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({
            passed: true,
            finishTimeMs: 49_812,
            tasTag: "AI",
            runnerId: "std-sess-1",
            metrics: { decisionStepDtMs: 8 },
          }),
        })
      ).json();
      assert.equal(score1.ok, true);

      // Owner A lists own submissions with portal session token (receives both + quota)
      const listOkRes = await sessFetch("https://api.arena.rekart.racing/v1/teams/PortalOwnerA/submissions", {
        headers: { Authorization: `Bearer ${ownerASess}` },
      });
      assert.equal(listOkRes.status, 200);
      assert.equal(listOkRes.headers.get("vary"), "Authorization");
      const listOk = await listOkRes.json();
      assert.equal(listOk.ok, true);
      assert.equal(listOk.count, 2);
      assert.equal(listOk.submissions[0].submissionId, subId2);
      assert.equal(listOk.submissions[1].submissionId, subId1);
      assert.equal(listOk.submissions[1].evaluation.finishTimeMs, 49_812);
      assert.equal(listOk.quota.limit, 100);
      assert.equal(listOk.quota.used, 2);
      assert.equal(listOk.quota.remaining, 98);

      // Owner B cannot list, inspect, or delete Owner A's submissions (403 TEAM_FORBIDDEN)
      const listDeny = await sessFetch("https://api.arena.rekart.racing/v1/teams/PortalOwnerA/submissions", {
        headers: { Authorization: `Bearer ${ownerBSess}` },
      });
      assert.equal(listDeny.status, 403);
      assert.equal((await listDeny.json()).code, "TEAM_FORBIDDEN");

      const getDeny = await sessFetch(`https://api.arena.rekart.racing/v1/submissions/${subId1}`, {
        headers: { Authorization: `Bearer ${ownerBSess}` },
      });
      assert.equal(getDeny.status, 403);

      const delDeny = await sessFetch(`https://api.arena.rekart.racing/v1/submissions/${subId2}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerBSess}` },
      });
      assert.equal(delDeny.status, 403);

      // Expired session fails closed with 401 SESSION_EXPIRED
      const expRes = await sessFetch("https://api.arena.rekart.racing/v1/teams/PortalOwnerA/submissions", {
        headers: { Authorization: `Bearer ${expiredSess}` },
      });
      assert.equal(expRes.status, 401);
      assert.equal((await expRes.json()).code, "SESSION_EXPIRED");

      // Owner A can inspect and delete own submission with portal session token
      const getOk = await sessFetch(`https://api.arena.rekart.racing/v1/submissions/${subId1}`, {
        headers: { Authorization: `Bearer ${ownerASess}` },
      });
      assert.equal(getOk.status, 200);
      assert.equal((await getOk.json()).submission.submissionId, subId1);

      const delOk = await sessFetch(`https://api.arena.rekart.racing/v1/submissions/${subId2}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ownerASess}` },
      });
      assert.equal(delOk.status, 200);
      assert.equal((await delOk.json()).purged, true);

      const listAfterDel = await (
        await sessFetch("https://api.arena.rekart.racing/v1/teams/PortalOwnerA/submissions", {
          headers: { Authorization: `Bearer ${ownerASess}` },
        })
      ).json();
      assert.equal(listAfterDel.count, 1);
      assert.equal(listAfterDel.submissions[0].submissionId, subId1);
    }

    // ── Public Battle Model Pool (GET /v1/battle-pool/:board) ──
    {
      const bpStore = new Map();
      const bpKv = {
        async get(k) { return bpStore.has(k) ? bpStore.get(k) : null; },
        async put(k, v) { bpStore.set(k, v); },
        async delete(k) { bpStore.delete(k); },
      };
      const seedPool = (phase) => ({
        schema: "rekart-arena-battle-pool/v1",
        phase,
        board: "battle_single",
        updatedAt: "2026-12-18T10:05:00.000Z",
        slots: {
          alpha: {
            teamKey: "alpha",
            team: "AlphaBot",
            submissionId: "sub_bp_alpha_1",
            blobId: "secret_blob_alpha",
            kartId: "k01",
            privacyMode: "standard",
            qualifierTimeMs: 92400,
            tasTag: "AI",
            decisionStepDtMs: 16,
            activatedAt: "2026-12-18T09:00:00.000Z",
          },
          beta: {
            teamKey: "beta",
            team: "BetaPriv",
            submissionId: "sub_bp_beta_1",
            blobId: "secret_blob_beta",
            kartId: "k02",
            privacyMode: "confidential",
            qualifierTimeMs: 88120,
            tasTag: "AI",
            decisionStepDtMs: 8,
            activatedAt: "2026-12-18T10:00:00.000Z",
          },
        },
      });
      bpStore.set("battle_pool:phase0_prep:battle_single", JSON.stringify(seedPool("phase0_prep")));
      bpStore.set("battle_pool:phase1_live:battle_single", JSON.stringify(seedPool("phase1_live")));

      const stage0Env = { SEASON_PHASE: "phase0_prep", ARENA_STORE: bpKv };
      const bpOrigin = "http://localhost";
      const healthBp = await (await handleArenaApiRequest(new Request(`${bpOrigin}/v1/health`), stage0Env)).json();
      assert.equal(healthBp.endpoints.battlePool, "/v1/battle-pool/:board");

      const badBoardRes = await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/single_tt`), stage0Env);
      assert.equal(badBoardRes.status, 400);
      assert.equal((await badBoardRes.json()).code, "INVALID_BOARD");

      // Stage 0: strips qualifierTimeMs, submissionId, blobId, packageUrl; sorts by activatedAt ascending
      const s0Res = await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_single`), stage0Env);
      assert.equal(s0Res.status, 200);
      const s0 = await s0Res.json();
      assert.equal(s0.ok, true);
      assert.equal(s0.qualifierTimesHidden, true);
      assert.equal(s0.maxSlots, 32);
      assert.equal(s0.count, 2);
      assert.equal(s0.entries[0].team, "AlphaBot");
      assert.equal(s0.entries[1].team, "BetaPriv");
      for (const e of s0.entries) {
        assert.equal("qualifierTimeMs" in e, false);
        assert.equal("submissionId" in e, false);
        assert.equal("tasTag" in e, false);
        assert.equal("blobId" in e, false);
        assert.equal("packageUrl" in e, false);
      }

      // Portal alias board IDs normalize cleanly (battle_classic_12 -> battle_classic)
      const aliasRes = await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_classic_12`), stage0Env);
      assert.equal(aliasRes.status, 200);
      const aliasDoc = await aliasRes.json();
      assert.equal(aliasDoc.ok, true);
      assert.equal(aliasDoc.board, "battle_classic");
      assert.equal(aliasDoc.count, 0);

      // Stage 1: exposes submissionId & qualifierTimeMs, sorts by qualifierTimeMs ascending, still strips tasTag/blobId/packageUrl
      const stage1Env = { SEASON_PHASE: "phase1_live", ARENA_STORE: bpKv };
      const s1Res = await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_single`), stage1Env);
      assert.equal(s1Res.status, 200);
      const s1 = await s1Res.json();
      assert.equal(s1.ok, true);
      assert.equal(s1.qualifierTimesHidden, false);
      assert.equal(s1.totalActiveSlots, 2);
      assert.equal(s1.count, 2);
      assert.equal(s1.entries[0].team, "BetaPriv");
      assert.equal(s1.entries[0].submissionId, "sub_bp_beta_1");
      assert.equal(s1.entries[0].qualifierTimeMs, 88120);
      assert.equal(s1.entries[1].team, "AlphaBot");
      assert.equal(s1.entries[1].submissionId, "sub_bp_alpha_1");
      assert.equal(s1.entries[1].qualifierTimeMs, 92400);
      for (const e of s1.entries) {
        assert.equal("tasTag" in e, false);
        assert.equal("blobId" in e, false);
        assert.equal("packageUrl" in e, false);
      }

      // Exclude models that ALREADY raced onto lb:phase1_live:battle_single, while including:
      //   1. Un-raced pool slots (BetaPriv),
      //   2. Pending queued battle submissions (GammaQueued in judge_queue:confidential),
      //   3. Replacement models when a leaderboard team updates their slot to a newer submissionId!
      bpStore.set(
        "lb:phase1_live:battle_single",
        JSON.stringify({
          schema: "rekart-arena-leaderboard/v1",
          phase: "phase1_live",
          board: "battle_single",
          updatedAt: "2026-12-18T12:00:00.000Z",
          entries: [
            {
              teamKey: "alpha",
              team: "AlphaBot",
              submissionId: "sub_bp_alpha_1",
              rating: 1524,
              evaluatedAt: "2026-12-18T12:00:00.000Z",
            },
          ],
        })
      );
      bpStore.set(
        "judge_queue:confidential",
        JSON.stringify([
          {
            submissionId: "sub_bp_gamma_q1",
            board: "battle_single",
            team: "gamma-q",
            phase: "phase1_live",
            enqueuedAt: "2026-12-18T12:30:00.000Z",
            status: "queued",
          },
        ])
      );
      bpStore.set(
        "meta:sub_bp_gamma_q1",
        JSON.stringify({
          submissionId: "sub_bp_gamma_q1",
          board: "battle_single",
          phase: "phase1_live",
          team: "gamma-q",
          teamDisplay: "GammaQueued",
          kartId: "whiteknightxun",
          privacyMode: "confidential",
          status: "queued_qualifier_tt",
          receivedAt: "2026-12-18T12:30:00.000Z",
        })
      );

      const afterRace = await (
        await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_single`), stage1Env)
      ).json();
      assert.equal(afterRace.totalActiveSlots, 2);
      assert.equal(afterRace.count, 2);
      assert.deepEqual(
        afterRace.entries.map((e) => [e.team, e.submissionId, e.decisionStepDtMs]),
        [
          ["BetaPriv", "sub_bp_beta_1", 8],
          ["GammaQueued", "sub_bp_gamma_q1", null],
        ]
      );

      // AlphaBot updates active battle slot to sub_bp_alpha_2 -> re-appears in upcoming battle models!
      const updatedPool = seedPool("phase1_live");
      updatedPool.slots.alpha.submissionId = "sub_bp_alpha_2";
      updatedPool.slots.alpha.qualifierTimeMs = 89500;
      updatedPool.slots.alpha.activatedAt = "2026-12-18T13:00:00.000Z";
      bpStore.set("battle_pool:phase1_live:battle_single", JSON.stringify(updatedPool));

      const afterReplacement = await (
        await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_single`), stage1Env)
      ).json();
      assert.equal(afterReplacement.count, 3);
      assert.deepEqual(
        afterReplacement.entries.map((e) => [e.team, e.submissionId]),
        [
          ["BetaPriv", "sub_bp_beta_1"],
          ["AlphaBot", "sub_bp_alpha_2"],
          ["GammaQueued", "sub_bp_gamma_q1"],
        ]
      );

      // 1-entrant battle pool: allowed for 8-car self-play (`shouldRunBattle: true`), while 0-entrant stays skipped
      const emptyHardRes = await (
        await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_hard`), stage1Env)
      ).json();
      assert.equal(emptyHardRes.totalActiveSlots, 0);
      assert.equal(emptyHardRes.shouldRunBattle, false);
      assert.equal(emptyHardRes.skipReason, "INSUFFICIENT_PARTICIPANTS");

      bpStore.set(
        "battle_pool:phase1_live:battle_popular",
        JSON.stringify({
          schema: "rekart-arena-battle-pool/v1",
          phase: "phase1_live",
          board: "battle_popular",
          updatedAt: "2026-12-18T14:00:00.000Z",
          slots: {
            "solo-bot": {
              team: "SoloBot",
              submissionId: "sub_bp_solo_1",
              kartId: "whiteknightxun",
              privacyMode: "standard",
              decisionStepDtMs: 16,
              activatedAt: "2026-12-18T14:00:00.000Z",
            },
          },
        })
      );
      const soloPoolBefore = await (
        await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_popular`), stage1Env)
      ).json();
      assert.equal(soloPoolBefore.totalActiveSlots, 1);
      assert.equal(soloPoolBefore.pendingNewModelsCount, 1);
      assert.equal(soloPoolBefore.shouldRunBattle, true);
      assert.equal(soloPoolBefore.skipReason, null);

      const soloSecret = "solo-battle-std-secret-0123456789";
      const soloPubRes = await handleArenaApiRequest(
        new Request(`${bpOrigin}/v1/judge/battle-results/battle_popular`, {
          method: "POST",
          headers: { Authorization: `Bearer ${soloSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            batchId: "2026-12-18T12:05:00Z-r4-solo",
            rounds: 4,
            entries: [
              {
                team: "SoloBot",
                submissionId: "sub_bp_solo_1",
                kartId: "whiteknightxun",
                rating: 1500,
                ratingBefore: 1500,
                ratingDelta: 0,
                matchesDelta: 4,
                winsDelta: 4,
              },
            ],
          }),
        }),
        { ...stage1Env, JUDGE_RUNNER_SECRET: soloSecret }
      );
      assert.equal(soloPubRes.status, 200);
      const soloPubDoc = await soloPubRes.json();
      assert.equal(soloPubDoc.ok, true);
      assert.equal(soloPubDoc.count, 1);

      const soloPoolAfter = await (
        await handleArenaApiRequest(new Request(`${bpOrigin}/v1/battle-pool/battle_popular`), stage1Env)
      ).json();
      assert.equal(soloPoolAfter.totalActiveSlots, 1);
      assert.equal(soloPoolAfter.pendingNewModelsCount, 0);
      assert.equal(soloPoolAfter.shouldRunBattle, false);
      assert.equal(soloPoolAfter.skipReason, "NO_NEW_MODELS_SINCE_LAST_BATCH");
    }

    // 25. 8-Car Battle Rating Publish API (`POST /v1/judge/[confidential/]battle-results/:board`,
    //     `GET /v1/judge/confidential/battle-pool/:board`, and `GET /v1/leaderboard?board=battle_*`)
    {
      const brOrigin = "https://api.arena.rekart.test";
      const brKv = createMemoryKv();
      const stdSecret = "battle-std-runner-secret-0123456789abcdef";
      const confSecret = "battle-conf-runner-secret-fedcba9876543210";
      const baseBrEnv = {
        ARENA_STORE: brKv,
        SEASON_PHASE: "phase1_live",
        ENCLAVE_MODE: "sev_snp_live",
        JUDGE_RUNNER_SECRET: stdSecret,
        CONFIDENTIAL_JUDGE_SECRET: confSecret,
      };
      const prepBrEnv = { ...baseBrEnv, SEASON_PHASE: "phase0_prep" };

      // Health advertises new battle endpoints
      const brHealth = await (
        await handleArenaApiRequest(new Request(`${brOrigin}/v1/health`), baseBrEnv)
      ).json();
      assert.equal(brHealth.endpoints.judgeBattleResults, "/v1/judge/battle-results/:board");
      assert.equal(brHealth.confidentialEndpoints.battlePool, "/v1/judge/confidential/battle-pool/:board");
      assert.equal(brHealth.confidentialEndpoints.battleResults, "/v1/judge/confidential/battle-results/:board");

      // Seed active battle pool (1 standard + 1 confidential)
      await brKv.put(
        "battle_pool:phase1_live:battle_single",
        JSON.stringify({
          schema: "rekart-arena-battle-pool/v1",
          phase: "phase1_live",
          board: "battle_single",
          updatedAt: "2026-12-21T10:00:00.000Z",
          slots: {
            alpha: {
              teamKey: "alpha",
              team: "AlphaBot",
              submissionId: "sub_br_alpha_1",
              blobId: "sub_br_alpha_1",
              kartId: "whiteknightxun",
              privacyMode: "standard",
              qualifierTimeMs: 91200,
              tasTag: "AI",
              decisionStepDtMs: 16,
              activatedAt: "2026-12-21T09:00:00.000Z",
            },
            beta: {
              teamKey: "beta",
              team: "BetaTEE",
              submissionId: "sub_br_beta_1",
              blobId: "sub_br_beta_1",
              kartId: "goldenstormbladev1",
              privacyMode: "confidential",
              qualifierTimeMs: 90800,
              tasTag: "AI",
              decisionStepDtMs: 8,
              activatedAt: "2026-12-21T09:05:00.000Z",
            },
          },
        })
      );

      // Strict auth isolation on confidential battle-pool & battle-results
      const wrongPoolAuth = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-pool/battle_single`, {
          headers: { Authorization: `Bearer ${stdSecret}` },
        }),
        baseBrEnv
      );
      assert.equal(wrongPoolAuth.status, 401);

      const confPoolResp = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-pool/battle_single`, {
          headers: { Authorization: `Bearer ${confSecret}` },
        }),
        baseBrEnv
      );
      assert.equal(confPoolResp.status, 200);
      const confPoolDoc = await confPoolResp.json();
      assert.equal(confPoolDoc.count, 2);
      assert.equal(
        confPoolDoc.entries.find((e) => e.teamKey === "beta").envelopeUrl,
        "/v1/judge/confidential/submissions/sub_br_beta_1/envelope"
      );
      assert.equal(
        confPoolDoc.entries.find((e) => e.teamKey === "alpha").packageUrl,
        "/v1/judge/submissions/sub_br_alpha_1/package"
      );

      // Stage 0 phase gate fails closed with 503 BATTLE_BOARD_NOT_OPEN_YET
      const prepPost = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/battle-results/battle_single`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${stdSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            entries: [
              { team: "alpha", rating: 1520 },
              { team: "beta", rating: 1480 },
            ],
          }),
        }),
        prepBrEnv
      );
      assert.equal(prepPost.status, 503);
      assert.equal((await prepPost.json()).code, "BATTLE_BOARD_NOT_OPEN_YET");

      // Auth separation: confidential secret rejected on standard route and vice versa
      const crossStd = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${confSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({ entries: [{ team: "alpha", rating: 1510 }, { team: "beta", rating: 1490 }] }),
        }),
        baseBrEnv
      );
      assert.equal(crossStd.status, 401);
      const crossConf = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${stdSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({ entries: [{ team: "alpha", rating: 1510 }, { team: "beta", rating: 1490 }] }),
        }),
        baseBrEnv
      );
      assert.equal(crossConf.status, 401);

      // Reject invalid board / <2 entries / duplicate team / wins > matches
      const badBoard = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/battle-results/single_tt`, {
          method: "POST",
          headers: { Authorization: `Bearer ${stdSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({ entries: [{ team: "alpha", rating: 1510 }, { team: "beta", rating: 1490 }] }),
        }),
        baseBrEnv
      );
      assert.equal(badBoard.status, 400);
      assert.equal((await badBoard.json()).code, "INVALID_BOARD");

      const dupTeam = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${confSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({ entries: [{ team: "Alpha", rating: 1510 }, { team: "alpha", rating: 1490 }] }),
        }),
        baseBrEnv
      );
      assert.equal(dupTeam.status, 400);
      assert.equal((await dupTeam.json()).code, "DUPLICATE_TEAM");

      const badWins = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${confSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            entries: [
              { team: "alpha", rating: 1520, matches: 2, wins: 3 },
              { team: "beta", rating: 1480, matches: 2, wins: 0 },
            ],
          }),
        }),
        baseBrEnv
      );
      assert.equal(badWins.status, 400);
      assert.equal((await badWins.json()).code, "INVALID_WINS");

      // Publish daily batch #1 via confidential channel (auto-enriches submissionId/kartId/decisionStepDtMs from battle pool)
      const batch1Payload = {
        batchId: "2026-12-21T12:00:00Z-r4",
        rounds: 4,
        runnerId: "sev-snp-cvm-01",
        evaluatedAt: "2026-12-21T12:04:00.000Z",
        entries: [
          { team: "alpha", rating: 1476.4, ratingBefore: 1500, matchesDelta: 4, winsDelta: 1 },
          { team: "beta", rating: 1523.6, ratingBefore: 1500, matchesDelta: 4, winsDelta: 3 },
        ],
      };
      const postBatch1 = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${confSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify(batch1Payload),
        }),
        baseBrEnv
      );
      assert.equal(postBatch1.status, 200);
      const batch1Doc = await postBatch1.json();
      assert.equal(batch1Doc.ok, true);
      assert.equal(batch1Doc.idempotent, false);
      assert.equal(batch1Doc.count, 2);
      assert.deepEqual(
        batch1Doc.entries.map((e) => [e.rank, e.team, e.rating, e.ratingDelta, e.matches, e.wins, e.submissionId, e.decisionStepDtMs, e.kartId]),
        [
          [1, "BetaTEE", 1524, 23.6, 4, 3, "sub_br_beta_1", 8, "goldenstormbladev1"],
          [2, "AlphaBot", 1476, -23.6, 4, 1, "sub_br_alpha_1", 16, "whiteknightxun"],
        ]
      );

      // Re-posting identical batchId is idempotent (no double-counted matches/wins)
      const dupBatch1 = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${confSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify(batch1Payload),
        }),
        baseBrEnv
      );
      assert.equal(dupBatch1.status, 200);
      const dupBatch1Doc = await dupBatch1.json();
      assert.equal(dupBatch1Doc.idempotent, true);
      assert.equal(dupBatch1Doc.entries[0].matches, 4);

      // Public GET /v1/leaderboard?board=battle_single serves ratings DESC & filters TAS out cleanly
      const pubBattleLb = await (
        await handleArenaApiRequest(new Request(`${brOrigin}/v1/leaderboard?board=battle_single`), baseBrEnv)
      ).json();
      assert.equal(pubBattleLb.ok, true);
      assert.equal(pubBattleLb.count, 2);
      assert.equal(pubBattleLb.lastBatchId, "2026-12-21T12:00:00Z-r4");
      assert.equal(pubBattleLb.entries[0].ksvxUrl, undefined, "battle leaderboard must never expose ksvxUrl");
      assert.equal(pubBattleLb.entries[0].ksvUrl, undefined, "battle leaderboard must never expose ksvUrl");
      assert.deepEqual(
        pubBattleLb.entries.map((e) => [e.rank, e.tier, e.team, e.rating, e.tasTag, e.decisionStepDtMs]),
        [
          [1, "challenger", "BetaTEE", 1524, "AI", 8],
          [2, "challenger", "AlphaBot", 1476, "AI", 16],
        ]
      );
      const pubBattleTasOnly = await (
        await handleArenaApiRequest(new Request(`${brOrigin}/v1/leaderboard?board=battle_single&tas=tas`), baseBrEnv)
      ).json();
      assert.equal(pubBattleTasOnly.count, 0);

      // Upcoming battle pool automatically hides both raced slots once they land on the battle leaderboard
      // AND signals `shouldRunBattle: false` because no new/updated model entered since Batch #1!
      const pubPoolAfter = await (
        await handleArenaApiRequest(new Request(`${brOrigin}/v1/battle-pool/battle_single`), baseBrEnv)
      ).json();
      assert.equal(pubPoolAfter.totalActiveSlots, 2);
      assert.equal(pubPoolAfter.count, 0);
      assert.equal(pubPoolAfter.pendingNewModelsCount, 0);
      assert.equal(pubPoolAfter.confidentialModelsCount, 1);
      assert.equal(pubPoolAfter.hasConfidentialModels, true);
      assert.equal(pubPoolAfter.requiresConfidentialTee, true);
      assert.equal(pubPoolAfter.requiredChannel, "confidential");
      assert.equal(pubPoolAfter.shouldRunBattle, false);
      assert.equal(pubPoolAfter.skipReason, "NO_NEW_MODELS_SINCE_LAST_BATCH");

      const confPoolAfter = await (
        await handleArenaApiRequest(
          new Request(`${brOrigin}/v1/judge/confidential/battle-pool/battle_single`, {
            headers: { Authorization: `Bearer ${confSecret}` },
          }),
          baseBrEnv
        )
      ).json();
      assert.equal(confPoolAfter.shouldRunBattle, false);
      assert.equal(confPoolAfter.skipReason, "NO_NEW_MODELS_SINCE_LAST_BATCH");
      assert.equal(confPoolAfter.pendingNewModelsCount, 0);
      assert.ok(confPoolAfter.rosterDigest && confPoolAfter.rosterDigest === confPoolAfter.lastRacedRosterDigest);

      // Attempting a redundant rerun batch with NO new/updated models fails closed with 409 NO_NEW_BATTLE_MODELS!
      const redundantBatch = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/confidential/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${confSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            batchId: "2026-12-22T12:00:00Z-redundant",
            rounds: 4,
            entries: [
              { team: "alpha", rating: 1480, matchesDelta: 4, winsDelta: 2 },
              { team: "beta", rating: 1520, matchesDelta: 4, winsDelta: 2 },
            ],
          }),
        }),
        baseBrEnv
      );
      assert.equal(redundantBatch.status, 409);
      assert.equal((await redundantBatch.json()).code, "NO_NEW_BATTLE_MODELS");

      // New team `gamma` passes battle_single qualifier -> emits `battle_entry` highlight (no finishTimeMs leak!)
      // and flips `shouldRunBattle` back to `true`!
      await brKv.put(
        "meta:sub_br_gamma_1",
        JSON.stringify({
          submissionId: "sub_br_gamma_1",
          blobId: "sub_br_gamma_1",
          board: "battle_single",
          phase: "phase1_live",
          team: "gamma",
          teamDisplay: "GammaNew",
          kartId: "whiteknightxun",
          privacyMode: "standard",
          payloadKind: "standard_zip",
          status: "running",
          runnerId: "std-r1",
          receivedAt: "2026-12-22T01:00:00.000Z",
        })
      );
      const gammaQual = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/submissions/sub_br_gamma_1/result`, {
          method: "POST",
          headers: { Authorization: `Bearer ${stdSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            passed: true,
            finishTimeMs: 89123,
            tasTag: "AI",
            decisionStepDtMs: 8,
            runnerId: "std-r1",
          }),
        }),
        baseBrEnv
      );
      assert.equal(gammaQual.status, 200);
      const gammaQualDoc = await gammaQual.json();
      assert.equal(gammaQualDoc.battleSlot.activeCount, 3);
      assert.equal(gammaQualDoc.battleSlot.isNewEntrant, true);
      assert.equal(gammaQualDoc.highlight.kind, "battle_entry");
      assert.equal(gammaQualDoc.highlight.board, "battle_single");
      assert.equal(gammaQualDoc.highlight.totalEntries, 3);
      assert.equal(gammaQualDoc.highlight.finishTimeMs, undefined, "battle_entry must never leak qualifier finishTimeMs");

      // Pool now reports `shouldRunBattle: true` with 1 pending new model (`gamma`),
      // AND public `/v1/battle-pool/battle_single` STILL reports `requiresConfidentialTee: true`
      // even though `entries[]` only lists the unraced standard challenger `gamma`!
      const pubPoolWithStdChallenger = await (
        await handleArenaApiRequest(new Request(`${brOrigin}/v1/battle-pool/battle_single`), baseBrEnv)
      ).json();
      assert.equal(pubPoolWithStdChallenger.count, 1);
      assert.equal(pubPoolWithStdChallenger.entries[0].privacyMode, "standard");
      assert.equal(pubPoolWithStdChallenger.requiresConfidentialTee, true);
      assert.equal(pubPoolWithStdChallenger.hasConfidentialModels, true);
      assert.equal(pubPoolWithStdChallenger.requiredChannel, "confidential");

      const confPoolReady = await (
        await handleArenaApiRequest(
          new Request(`${brOrigin}/v1/judge/confidential/battle-pool/battle_single`, {
            headers: { Authorization: `Bearer ${confSecret}` },
          }),
          baseBrEnv
        )
      ).json();
      assert.equal(confPoolReady.shouldRunBattle, true);
      assert.equal(confPoolReady.pendingNewModelsCount, 1);
      assert.equal(confPoolReady.requiresConfidentialTee, true);
      assert.equal(confPoolReady.skipReason, null);
      assert.ok(
        confPoolReady.entries.every((e) => e.coordinateFrame === "native" || e.coordinateFrame === "web-mirrored"),
        "confidential battle-pool entries must include resolved coordinateFrame fallback"
      );

      // Subsequent batch #2 via standard judge route succeeds, promotes gamma to #1, and emits battle `crown_change` highlight!
      const postBatch2 = await handleArenaApiRequest(
        new Request(`${brOrigin}/v1/judge/battle-results/battle_single`, {
          method: "POST",
          headers: { Authorization: `Bearer ${stdSecret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            batchId: "2026-12-22T12:00:00Z-r4",
            rounds: 4,
            entries: [
              { team: "gamma", rating: 1560.2, ratingDelta: 60.2, matches: 4, wins: 3, kartId: "whiteknightxun", decisionStepDtMs: 8 },
              { team: "alpha", rating: 1502.0, ratingDelta: 25.6, matchesDelta: 4, winsDelta: 2 },
            ],
          }),
        }),
        baseBrEnv
      );
      assert.equal(postBatch2.status, 200);
      const batch2Doc = await postBatch2.json();
      assert.equal(batch2Doc.count, 3);
      assert.equal(batch2Doc.highlight.kind, "crown_change");
      assert.equal(batch2Doc.highlight.team, "gamma");
      assert.equal(batch2Doc.highlight.previousLeaderTeam, "BetaTEE");
      assert.equal(batch2Doc.highlight.rating, 1560);
      assert.equal(batch2Doc.highlight.ratingDelta, 60.2);
      assert.deepEqual(
        batch2Doc.entries.map((e) => [e.rank, e.team, e.rating, e.matches, e.wins]),
        [
          [1, "gamma", 1560, 4, 3],
          [2, "BetaTEE", 1524, 4, 3],
          [3, "AlphaBot", 1502, 8, 3],
        ]
      );

      // Verify all 3 highlights landed in GET /v1/highlights (crown_change -> battle_entry -> first_benchmark)
      // and format cleanly for Discord trilingual embeds (rating field on battle crown, pool field on battle_entry)
      const brHighlights = await (
        await handleArenaApiRequest(new Request(`${brOrigin}/v1/highlights`), baseBrEnv)
      ).json();
      assert.deepEqual(
        brHighlights.items.map((it) => [it.kind, it.board, it.team, it.rating ?? null]),
        [
          ["crown_change", "battle_single", "gamma", 1560],
          ["battle_entry", "battle_single", "gamma", null],
          ["first_benchmark", "battle_single", "BetaTEE", 1524],
        ]
      );
      const { buildDiscordHighlightPayload } = await import("./record-events.mjs");
      const entryEmbed = buildDiscordHighlightPayload(brHighlights.items[1]).embeds[0];
      assert.ok(entryEmbed.title.includes("对抗模型入池"));
      assert.ok(entryEmbed.description.includes("待战池"));
      assert.ok(entryEmbed.fields.some((f) => f.name.includes("待战池") && f.value.includes("3 队")));
      const crownEmbed = buildDiscordHighlightPayload(brHighlights.items[0]).embeds[0];
      assert.ok(crownEmbed.description.includes("1560 分") && crownEmbed.description.includes("+60"));
      assert.ok(crownEmbed.fields.some((f) => f.name.includes("评分") && f.value.includes("1560")));
    }

    // 32. Legacy pre-2026-12-21 coordinateFrame resolution + judge/claim job.coordinateFrame propagation
    {
      assert.equal(LEGACY_WEB_MIRRORED_CUTOFF_MS, Date.parse("2026-12-21T00:00:00+08:00"));
      assert.equal(
        resolveSubmissionCoordinateFrame({ submissionKind: "model", receivedAt: "2026-12-20T15:59:59.999Z" }),
        "web-mirrored"
      );
      assert.equal(
        resolveSubmissionCoordinateFrame({ submissionKind: "model", receivedAt: "2026-12-20T16:00:00.000Z" }),
        "native"
      );
      assert.equal(
        resolveSubmissionCoordinateFrame({ submissionKind: "tas", receivedAt: "2026-12-19T09:58:58.549Z" }),
        "native"
      );
      assert.equal(
        resolveSubmissionCoordinateFrame({
          submissionKind: "model",
          receivedAt: "2026-12-19T09:58:58.549Z",
          coordinateFrame: "native",
        }),
        "native"
      );
      assert.equal(
        resolveSubmissionCoordinateFrame({
          submissionKind: "model",
          receivedAt: "2026-12-22T01:00:00.000Z",
          coordinateFrame: "web-mirrored",
        }),
        "web-mirrored"
      );

      // Verify POST /v1/judge/claim emits coordinateFrame="web-mirrored" for legacy model & "native" for Stage 1 model
      const cfKv = createMemoryKv();
      const cfSecret = "cf-std-judge-secret-0123456789abcdef";
      const cfEnv = {
        ...makeMockEnv(cfKv),
        SEASON_PHASE: "phase1_live",
        JUDGE_RUNNER_SECRET: cfSecret,
      };
      await cfKv.put(
        "meta:sub_20261219_legacy01",
        JSON.stringify({
          submissionId: "sub_20261219_legacy01",
          submissionKind: "model",
          board: "single_tt",
          trackId: "village_R01",
          team: "legacy-team",
          phase: "phase1_live",
          status: "queued",
          privacyMode: "standard",
          payloadKind: "standard_zip",
          storageBackend: "kv-binary",
          partCount: 1,
          packageBytes: 1234,
          packageSha256: "a".repeat(64),
          receivedAt: "2026-12-19T09:58:58.549Z",
        })
      );
      await cfKv.put(
        "meta:sub_20261221_native01",
        JSON.stringify({
          submissionId: "sub_20261221_native01",
          submissionKind: "model",
          board: "single_tt",
          trackId: "village_R01",
          team: "native-team",
          phase: "phase1_live",
          status: "queued",
          privacyMode: "standard",
          payloadKind: "standard_zip",
          storageBackend: "kv-binary",
          partCount: 1,
          packageBytes: 1234,
          packageSha256: "b".repeat(64),
          receivedAt: "2026-12-21T02:00:00.000Z",
        })
      );
      await cfKv.put(
        JUDGE_QUEUE_STANDARD_KEY,
        JSON.stringify([
          { submissionId: "sub_20261219_legacy01", board: "single_tt", trackId: "village_R01", team: "legacy-team", phase: "phase1_live", status: "queued", attempts: 0, leaseExpiresAt: 0 },
          { submissionId: "sub_20261221_native01", board: "single_tt", trackId: "village_R01", team: "native-team", phase: "phase1_live", status: "queued", attempts: 0, leaseExpiresAt: 0 },
        ])
      );
      const claim1 = await (
        await handleArenaApiRequest(
          new Request("https://api.arena.rekart.racing/v1/judge/claim", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfSecret}` },
            body: JSON.stringify({ runnerId: "cf-runner" }),
          }),
          cfEnv,
          Date.parse("2026-12-21T05:00:00Z")
        )
      ).json();
      assert.equal(claim1.job.submissionId, "sub_20261219_legacy01");
      assert.equal(claim1.job.coordinateFrame, "web-mirrored");

      const claim2 = await (
        await handleArenaApiRequest(
          new Request("https://api.arena.rekart.racing/v1/judge/claim", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfSecret}` },
            body: JSON.stringify({ runnerId: "cf-runner" }),
          }),
          cfEnv,
          Date.parse("2026-12-21T05:00:05Z")
        )
      ).json();
      assert.equal(claim2.job.submissionId, "sub_20261221_native01");
      assert.equal(claim2.job.coordinateFrame, "native");
    }

    // 32. Exact UTC+8 daily repository_dispatch via Cloudflare Cron (confidential 20:00, battle 20:05)
    {
      const dailyKv = createMemoryKv();
      const dailyEnv = {
        ARENA_STORE: dailyKv,
        SEASON_PHASE: "phase1_live",
        JUDGE_DISPATCH_REPO: "p5hgryktp4/rekart-arena-ops",
        GITHUB_DISPATCH_TOKEN: "ghp_test_daily_dispatch_token_123456",
      };
      const sentDispatches = [];
      let failBattleOnce = true;
      const mockDispatchFetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.event_type === "daily_battle_due" && failBattleOnce) {
          failBattleOnce = false;
          return new Response("bad gateway", { status: 502 });
        }
        sentDispatches.push({
          url,
          auth: init.headers.Authorization,
          eventType: body.event_type,
          payload: body.client_payload,
        });
        return new Response(null, { status: 204 });
      };

      // Before 20:00 UTC+8 (19:59 UTC+8 = 11:59 UTC) -> no dispatches
      const rBefore = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-21T11:59:00Z"),
        mockDispatchFetch
      );
      assert.equal(rBefore.dailyDispatches.skipped, false);
      assert.deepEqual(rBefore.dailyDispatches.dispatched, []);
      assert.equal(sentDispatches.length, 0);

      // At 20:00 UTC+8 (12:00 UTC) -> dispatches ONLY daily_confidential_due
      const r2000 = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-21T12:00:00Z"),
        mockDispatchFetch
      );
      assert.deepEqual(r2000.dailyDispatches.dispatched, ["confidential"]);
      assert.deepEqual(r2000.dailyDispatches.alreadySent, []);
      assert.deepEqual(r2000.dailyDispatches.failed, []);
      assert.equal(sentDispatches.length, 1);
      assert.equal(sentDispatches[0].eventType, "daily_confidential_due");
      assert.equal(sentDispatches[0].payload.dateUtc8, "2026-12-21");

      // At 20:01 UTC+8 -> deduped via KV (0 new POSTs)
      const r2001 = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-21T12:01:00Z"),
        mockDispatchFetch
      );
      assert.deepEqual(r2001.dailyDispatches.dispatched, []);
      assert.deepEqual(r2001.dailyDispatches.alreadySent, ["confidential"]);
      assert.equal(sentDispatches.length, 1);

      // At 20:05 UTC+8 -> battle fails transiently with 502; dedup NOT written
      const r2005 = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-21T12:05:00Z"),
        mockDispatchFetch
      );
      assert.deepEqual(r2005.dailyDispatches.dispatched, []);
      assert.deepEqual(r2005.dailyDispatches.alreadySent, ["confidential"]);
      assert.deepEqual(r2005.dailyDispatches.failed, [{ id: "battle", status: 502 }]);
      assert.equal(sentDispatches.length, 1);

      // At 20:06 UTC+8 -> battle retries inside 30-min window and succeeds
      const r2006 = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-21T12:06:00Z"),
        mockDispatchFetch
      );
      assert.deepEqual(r2006.dailyDispatches.dispatched, ["battle"]);
      assert.deepEqual(r2006.dailyDispatches.alreadySent, ["confidential"]);
      assert.deepEqual(r2006.dailyDispatches.failed, []);
      assert.equal(sentDispatches.length, 2);
      assert.equal(sentDispatches[1].eventType, "daily_battle_due");
      assert.equal(sentDispatches[1].payload.dateUtc8, "2026-12-21");

      // At 20:07 UTC+8 -> both deduped
      const r2007 = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-21T12:07:00Z"),
        mockDispatchFetch
      );
      assert.deepEqual(r2007.dailyDispatches.dispatched, []);
      assert.deepEqual(r2007.dailyDispatches.alreadySent, ["confidential", "battle"]);
      assert.equal(sentDispatches.length, 2);

      // After grace window (20:35 UTC+8 = 12:35 UTC) -> outside both windows
      const r2035 = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-21T12:35:00Z"),
        mockDispatchFetch
      );
      assert.deepEqual(r2035.dailyDispatches.dispatched, []);
      assert.deepEqual(r2035.dailyDispatches.alreadySent, []);
      assert.equal(sentDispatches.length, 2);

      // Next UTC+8 day (2026-12-22 20:05 UTC+8 = 12:05 UTC) -> dispatches both fresh
      const rNextDay = await handleArenaScheduledEvent(
        dailyEnv,
        Date.parse("2026-12-22T12:05:00Z"),
        mockDispatchFetch
      );
      assert.deepEqual(rNextDay.dailyDispatches.dispatched, ["confidential", "battle"]);
      assert.equal(sentDispatches.length, 4);
      assert.equal(sentDispatches[2].payload.dateUtc8, "2026-12-22");
      assert.equal(sentDispatches[3].payload.dateUtc8, "2026-12-22");
    }

    // 33. Replay queue empty poll must invoke KV list() 0 times (dirty-flag guard prevents 1000/day quota exhaustion)
    {
      const baseKv = createMemoryKv();
      let listCalls = 0;
      const countedKv = {
        get: (...a) => baseKv.get(...a),
        put: (...a) => baseKv.put(...a),
        delete: (...a) => baseKv.delete(...a),
        list: async (opts) => {
          listCalls += 1;
          return baseKv.list(opts);
        },
      };
      const pubSecret = "replay_pub_secret_zero_list_guard_123456";
      const listEnv = {
        ARENA_STORE: countedKv,
        SEASON_PHASE: "phase1_live",
        REPLAY_PUBLISHER_SECRET: pubSecret,
      };
      const claimReq = () =>
        handleArenaApiRequest(
          new Request("https://api.arena.rekart.racing/v1/replays/queue/claim", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubSecret}` },
            body: JSON.stringify({ workerId: "mac-mini-idle" }),
          }),
          listEnv,
          Date.parse("2026-12-21T14:00:00Z")
        );

      // 3 consecutive idle polls -> 0 KV list() calls!
      for (let i = 0; i < 3; i += 1) {
        const res = await claimReq();
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.equal(body.job, null);
      }
      assert.equal(listCalls, 0, "idle /v1/replays/queue/claim polls must never call store.list()");

      // Status endpoint when idle -> also 0 KV list() calls!
      const statusRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/replays/queue/status", {
          headers: { Authorization: `Bearer ${pubSecret}` },
        }),
        listEnv,
        Date.parse("2026-12-21T14:00:05Z")
      );
      assert.equal(statusRes.status, 200);
      assert.equal(listCalls, 0, "idle /v1/replays/queue/status must not call store.list()");

      // When dirty flag IS set (simulating stagePendingReplayRenderJobs), claim calls list() once and clears flag.
      await countedKv.put("replay_pending_dirty:v1", "1700000000000:abc");
      const drainRes = await claimReq();
      assert.equal(drainRes.status, 200);
      assert.equal(listCalls, 1, "dirty marker must trigger exactly 1 store.list() drain");

      // Subsequent idle poll -> back to 0 new store.list() calls!
      const afterRes = await claimReq();
      assert.equal(afterRes.status, 200);
      assert.equal(listCalls, 1, "cleared dirty marker must prevent further store.list() calls");
    }

    // -----------------------------------------------------------------------
    // 29. Team & Submission Preferred Character/Paint Persistence + Replay Render Forwarding
    // -----------------------------------------------------------------------
    {
      const appKv = createMemoryKv();
      const appMediaR2 = createMemoryR2();
      const tokSec = "appearance_token_secret_0123456789abcdef";
      const jSec = "appearance_judge_secret_0123456789abcdef";
      const pSec = "appearance_replay_pub_secret_0123456789";
      const baseNow = Date.parse("2026-12-22T12:00:00Z");
      const appEnv = {
        ARENA_STORE: appKv,
        ARENA_MEDIA_R2: appMediaR2,
        SEASON_PHASE: "phase1_live",
        API_TOKEN_SIGNING_SECRET: tokSec,
        JUDGE_RUNNER_SECRET: jSec,
        REPLAY_PUBLISHER_SECRET: pSec,
      };
      const appFetch = (url, init = {}) =>
        handleArenaApiRequest(new Request(String(url), init), appEnv, baseNow);

      const sessTok = await mintSessionToken({
        ownerHash: "a".repeat(32),
        secret: tokSec,
        expUnixSec: Math.floor(baseNow / 1000) + 3600,
      });

      // Invalid preferredDriverId / preferredColorId rejected with 400
      const badDrvReg = await appFetch("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessTok}` },
        body: JSON.stringify({
          team: "Style-Team",
          bio: "Custom look",
          rulesAccepted: true,
          preferredDriverId: "../bad",
        }),
      });
      assert.equal(badDrvReg.status, 400);
      assert.equal((await badDrvReg.json()).code, "INVALID_DRIVER_ID");

      const badColReg = await appFetch("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessTok}` },
        body: JSON.stringify({
          team: "Style-Team",
          bio: "Custom look",
          rulesAccepted: true,
          preferredColorId: 1000,
        }),
      });
      assert.equal(badColReg.status, 400);
      assert.equal((await badColReg.json()).code, "INVALID_OFFICIAL_COLOR_ID");

      // Register team with preferredDriverId & preferredColorId
      const okReg = await appFetch("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessTok}` },
        body: JSON.stringify({
          team: "Style-Team",
          bio: "Initial bio",
          rulesAccepted: true,
          preferredDriverId: "marid",
          preferredColorId: 19,
        }),
      });
      assert.equal(okReg.status, 201);
      const okRegDoc = await okReg.json();
      assert.equal(okRegDoc.team.preferredDriverId, "marid");
      assert.equal(okRegDoc.team.preferredColorId, 19);
      const teamApiToken = okRegDoc.apiToken;

      // Updating bio without passing preferredDriverId/preferredColorId preserves existing preferences
      const updBio = await appFetch("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessTok}` },
        body: JSON.stringify({
          team: "Style-Team",
          bio: "Updated bio",
          rulesAccepted: true,
        }),
      });
      assert.equal(updBio.status, 200);
      const updBioDoc = await updBio.json();
      assert.equal(updBioDoc.team.preferredDriverId, "marid");
      assert.equal(updBioDoc.team.preferredColorId, 19);

      // Standard battle submission inherits team preferences automatically -> judge claim -> battle pool -> replay queue
      const zipBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(24, 0xaa)]);
      const zipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");
      const subRes = await appFetch("https://api.arena.rekart.racing/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${teamApiToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "battle_single",
          team: "Style-Team",
          engineId: "rekart_phys",
          kartId: "whiteknightxun",
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      });
      assert.equal(subRes.status, 201);
      const { submissionId } = await subRes.json();

      // Claim judge job -> receives inherited driverId & officialColorId
      const claimJudge = await (
        await appFetch("https://api.arena.rekart.racing/v1/judge/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${jSec}` },
          body: JSON.stringify({ runnerId: "judge-app-01" }),
        })
      ).json();
      assert.equal(claimJudge.job.submissionId, submissionId);
      assert.equal(claimJudge.job.driverId, "marid");
      assert.equal(claimJudge.job.officialColorId, 19);

      // Score battle qualifier -> battle pool slot carries driverId & officialColorId
      const resJudge = await appFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${submissionId}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${jSec}` },
        body: JSON.stringify({
          status: "scored",
          passed: true,
          finishTimeMs: 95432,
          tasTag: "AI",
          decisionStepDtMs: 16,
        }),
      });
      assert.equal(resJudge.status, 200);

      const jPoolDoc = await (
        await appFetch("https://api.arena.rekart.racing/v1/judge/battle-pool/battle_single", {
          headers: { Authorization: `Bearer ${jSec}` },
        })
      ).json();
      assert.equal(jPoolDoc.entries.length, 1);
      assert.equal(jPoolDoc.entries[0].driverId, "marid");
      assert.equal(jPoolDoc.entries[0].officialColorId, 19);

      // Single-car TT submission with per-submission override + replay staging -> render worker receives driver="" & preferredDriver/preferredPaint
      const ttSubRes = await appFetch("https://api.arena.rekart.racing/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${teamApiToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          trackId: "village_R01",
          team: "Style-Team",
          engineId: "rekart_phys",
          kartId: "whiteknightxun",
          driverId: "tiera",
          officialColorId: 54,
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      });
      assert.equal(ttSubRes.status, 201);
      const ttSubId = (await ttSubRes.json()).submissionId;

      const ttClaim = await (
        await appFetch("https://api.arena.rekart.racing/v1/judge/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${jSec}` },
          body: JSON.stringify({ runnerId: "judge-app-01" }),
        })
      ).json();
      assert.equal(ttClaim.job.submissionId, ttSubId);
      assert.equal(ttClaim.job.driverId, "tiera");
      assert.equal(ttClaim.job.officialColorId, 54);

      const sampleKsvx = {
        schema: "ksvx/v1.0",
        replayId: "rpl_style_tt",
        mode: "tt",
        trackId: "village_R01",
        engineId: "rekart_phys",
        durationMs: 1000,
        stepDtMs: 16,
        cars: [
          {
            carIndex: 0,
            team: "Style-Team",
            label: "Style-Team",
            kartId: "whiteknightxun",
            driverId: "tiera",
            officialColorId: 54,
            finished: true,
            finishMs: 1000,
            frames: [
              [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0],
              [1000, 10, 0, 0, 1, 0, 0, 0, 10, 0, 0, 36, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1],
            ],
          },
        ],
      };
      const ksvxGz = zlib.gzipSync(Buffer.from(JSON.stringify(sampleKsvx), "utf8"));
      const ksvxSha = crypto.createHash("sha256").update(JSON.stringify(sampleKsvx)).digest("hex");
      const ksvxGzSha = crypto.createHash("sha256").update(ksvxGz).digest("hex");
      const stageRes = await appFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${ttSubId}/replays`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jSec}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          trackId: "village_R01",
          kartId: "whiteknightxun",
          engineId: "rekart_phys",
          finishTimeMs: 91000,
          durationMs: 91000,
          ksvxSha256: ksvxSha,
          ksvxGzipSha256: ksvxGzSha,
          ksvxGzipBase64: ksvxGz.toString("base64"),
        }),
      });
      assert.equal(stageRes.status, 200);
      const stagedDoc = await stageRes.json();

      const scoreTtRes = await appFetch(`https://api.arena.rekart.racing/v1/judge/submissions/${ttSubId}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${jSec}` },
        body: JSON.stringify({
          status: "scored",
          passed: true,
          finishTimeMs: 91000,
          trackTimesMs: { village_R01: 91000 },
          tasTag: "AI",
          replayArtifacts: [
            {
              trackId: "village_R01",
              replayId: stagedDoc.replayId,
              finishTimeMs: 91000,
              ksvxSha256: ksvxSha,
            },
          ],
        }),
      });
      assert.equal(scoreTtRes.status, 200);

      let capturedRenderOpts = null;
      const fakeMp4 = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(1024, 0x5a)]);
      const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
      const renderCycle = await runReplayRenderWorkerCycle({
        endpoint: "https://api.arena.rekart.racing",
        secret: pSec,
        workerId: "mac-style-worker",
        fetchImpl: appFetch,
        renderImpl: async (opts) => {
          capturedRenderOpts = opts;
          fs.writeFileSync(opts.out, fakeMp4);
          fs.writeFileSync(opts.poster, fakeJpg);
          if (opts.posterWebp) fs.writeFileSync(opts.posterWebp, Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 "));
          return { ok: true, loadInfo: { kartId: "whiteknightxun", driverId: "tiera" } };
        },
      });
      assert.equal(renderCycle.processedCount, 1);
      assert.equal(capturedRenderOpts.driver, "", "render-worker must no longer force hardcoded 'dao' driver");
      assert.equal(capturedRenderOpts.preferredDriver, "tiera");
      assert.equal(capturedRenderOpts.preferredPaint, 54);

      // Clearing preferences via null / 0 removes preferredDriverId & preferredColorId from public team doc
      const clrReg = await appFetch("https://api.arena.rekart.racing/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessTok}` },
        body: JSON.stringify({
          team: "Style-Team",
          bio: "Cleared prefs",
          rulesAccepted: true,
          preferredDriverId: null,
          preferredColorId: 0,
        }),
      });
      assert.equal(clrReg.status, 200);
      const clrDoc = await clrReg.json();
      assert.equal("preferredDriverId" in clrDoc.team, false);
      assert.equal("preferredColorId" in clrDoc.team, false);
    }

    // Automated Broadcast Outro wiring across Time Trial AND Battle (both primary autoFollow & champion_chase pipelines)
    // across BOTH `runReplayRenderWorkerCycle` (queue daemon) AND `renderAndPublishLocalKsvx` (`--publish-local`).
    {
      const outroKv = createMemoryKv();
      const outroPrivR2 = createMemoryR2();
      const outroMediaR2 = createMemoryR2();
      const outroJudgeSec = "outro_judge_secret_0123456789";
      const outroPubSec = "outro_publisher_secret_0123456789";
      const outroEnv = {
        ...env,
        SEASON_PHASE: "phase1_live",
        ALLOW_PREP_BATTLE: "1",
        ARENA_STORE: outroKv,
        ARENA_R2: outroPrivR2,
        ARENA_MEDIA_R2: outroMediaR2,
        JUDGE_RUNNER_SECRET: outroJudgeSec,
        REPLAY_PUBLISHER_SECRET: outroPubSec,
      };
      const outroNow = Date.parse("2026-12-23T15:00:00Z");
      const apiBase = "https://api.arena.rekart.racing";
      const outroApi = (pathname, init = {}) =>
        handleArenaApiRequest(new Request(new URL(pathname, apiBase), init), outroEnv, outroNow);
      const outroFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), outroEnv, outroNow);

      const rawTtBytes = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(1024, 0x31)]);
      const packagedTtBytes = Buffer.concat([rawTtBytes, Buffer.from("EVERGREEN_TT_OUTRO_5P5S")]);
      const rawBattlePrimaryBytes = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(1024, 0x41)]);
      const rawBattleChaseBytes = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.alloc(1024, 0x42)]);
      const packagedBattlePrimaryBytes = Buffer.concat([rawBattlePrimaryBytes, Buffer.from("EVERGREEN_BATTLE_PRIMARY_OUTRO")]);
      const packagedBattleChaseBytes = Buffer.concat([rawBattleChaseBytes, Buffer.from("EVERGREEN_BATTLE_CHASE_OUTRO")]);
      const sampleJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
      const sampleWebp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ");

      // 1) Time Trial via `renderAndPublishLocalKsvx` + `packageTimeTrialBroadcastImpl`
      const ttDoc = {
        schema: "ksvx/v1.0",
        replayId: "rpl_tt_outro_local",
        mode: "tt",
        trackId: "village_R01",
        engineId: "rekart_phys",
        durationMs: 51234,
        stepDtMs: 16,
        cars: [
          {
            carIndex: 0,
            team: "tt-outro-team",
            label: "tt-outro-team",
            kartId: "whiteknightxun",
            finished: true,
            finishMs: 51234,
            frames: [
              [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0],
              [51234, 10, 0, 0, 1, 0, 0, 0, 10, 0, 0, 36, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 1],
            ],
          },
        ],
      };
      const ttLocalFile = path.join(tmpDir, "tt_outro.ksvx");
      fs.writeFileSync(ttLocalFile, JSON.stringify(ttDoc), "utf8");

      const ttPackagerCalls = [];
      const ttLocalRes = await renderAndPublishLocalKsvx({
        ksvxPath: ttLocalFile,
        replayId: "rpl_tt_outro_local",
        board: "single_tt",
        team: "tt-outro-team",
        kart: "whiteknightxun",
        endpoint: apiBase,
        secret: outroPubSec,
        fetchImpl: outroFetch,
        renderImpl: async (opts) => {
          assert.equal(opts.noPoster, true, "TT raw capture delegates 16:9 poster to Arena Time Trial broadcast packager");
          assert.equal(opts.preRollSec, 0.15, "TT broadcast launch uses tight 0.15s pre-roll before native 3-2-1-GO!");
          assert.equal(opts.countdown, true, "TT broadcast launch enables native Replay Theater 3-2-1-GO! countdown");
          assert.ok(opts.out.endsWith(".raw_tt.mp4"), "TT raw capture must stage to .raw_tt.mp4 before broadcast splice");
          fs.writeFileSync(opts.out, rawTtBytes);
          return {
            ok: true,
            loadInfo: {
              kartId: "whiteknightxun",
              driverId: "uni",
              racerDriverIds: ["uni"],
              racerColorIds: [2],
            },
          };
        },
        packageTimeTrialBroadcastImpl: async (pkgOpts) => {
          ttPackagerCalls.push(pkgOpts);
          assert.ok(fs.existsSync(pkgOpts.ksvxPath), "TT packager must receive ksvxPath for cover poster");
          assert.ok(fs.existsSync(pkgOpts.raceMp4Path));
          assert.equal(pkgOpts.kartId, "whiteknightxun");
          assert.equal(pkgOpts.driverId, "uni");
          assert.equal(pkgOpts.officialColorId, 2);
          assert.equal(pkgOpts.board, "single_tt");
          assert.equal(pkgOpts.includeOpener, true);
          assert.equal(pkgOpts.includeOutro, true);
          fs.writeFileSync(pkgOpts.outMp4Path, packagedTtBytes);
          if (pkgOpts.outPosterJpg) fs.writeFileSync(pkgOpts.outPosterJpg, sampleJpg);
          if (pkgOpts.outPosterWebp) fs.writeFileSync(pkgOpts.outPosterWebp, sampleWebp);
          return { ok: true, includeOpener: true, includeOutro: true, outMp4Path: pkgOpts.outMp4Path };
        },
      });
      assert.equal(ttLocalRes.ok, true);
      assert.equal(ttPackagerCalls.length, 1);
      assert.equal(ttPackagerCalls[0].includeOpener, true);
      assert.equal(ttPackagerCalls[0].includeOutro, true);
      assert.equal(ttPackagerCalls[0].width, 1920);
      assert.equal(ttPackagerCalls[0].height, 1080);
      assert.equal(ttPackagerCalls[0].fps, 60);
      assert.equal(ttLocalRes.replay.videoBytes, packagedTtBytes.byteLength);

      // 2) Battle (BOTH primary chase_near+autoFollow AND champion_chase pipelines) via `renderAndPublishLocalKsvx`
      const battleOutroDoc = {
        schema: "ksvx/v1.0",
        replayId: "rpl_battle_outro_dual",
        mode: "battle",
        trackId: "village_R01",
        engineId: "rekart_phys",
        durationMs: 96500,
        stepDtMs: 8,
        cars: [
          {
            carIndex: 0,
            team: "AlphaBot",
            label: "AlphaBot",
            kartId: "cottonxun",
            finished: true,
            finishMs: 96500,
            rank: 2,
            frames: [[0, 0, 0, 0], [96500, 10, 0, 0]],
          },
          {
            carIndex: 1,
            team: "ChampionBot",
            label: "ChampionBot",
            kartId: "whiteknightxun",
            finished: true,
            finishMs: 94800,
            rank: 1,
            frames: [[0, 0, 0, 0], [94800, 12, 0, 0]],
          },
        ],
      };
      const battleLocalFile = path.join(tmpDir, "battle_outro.ksvx");
      fs.writeFileSync(battleLocalFile, JSON.stringify(battleOutroDoc), "utf8");

      const battlePackagerCalls = [];
      const battleLocalRes = await renderAndPublishLocalKsvx({
        ksvxPath: battleLocalFile,
        replayId: "rpl_battle_outro_dual",
        board: "battle_single",
        team: "ChampionBot",
        endpoint: apiBase,
        secret: outroPubSec,
        fetchImpl: outroFetch,
        renderImpl: async (opts) => {
          assert.equal(opts.noPoster, true, "Battle raw capture delegates 16:9 poster to Arena broadcast packager");
          const isChase = opts.out.endsWith(".raw_champion_chase.mp4");
          fs.writeFileSync(opts.out, isChase ? rawBattleChaseBytes : rawBattlePrimaryBytes);
          return { ok: true, loadInfo: { kartId: "whiteknightxun" } };
        },
        packageBattleBroadcastImpl: async (pkgOpts) => {
          battlePackagerCalls.push(pkgOpts);
          assert.equal(pkgOpts.includeOutro, true, "Battle packager must enable evergreen outro across both pipelines");
          assert.ok(fs.existsSync(pkgOpts.primaryRaceMp4), "primary pipeline raw MP4 must exist");
          assert.ok(fs.existsSync(pkgOpts.championRaceMp4), "champion_chase pipeline raw MP4 must exist");
          fs.writeFileSync(pkgOpts.outPrimaryMp4, packagedBattlePrimaryBytes);
          fs.writeFileSync(pkgOpts.outChampionMp4, packagedBattleChaseBytes);
          fs.writeFileSync(pkgOpts.outPosterJpg, sampleJpg);
          fs.writeFileSync(pkgOpts.outPosterWebp, sampleWebp);
          return { ok: true, includeOutro: true };
        },
      });
      assert.equal(battleLocalRes.ok, true);
      assert.equal(battlePackagerCalls.length, 1);
      assert.equal(battleLocalRes.replay.videoBytes, packagedBattlePrimaryBytes.byteLength);
      assert.equal(battleLocalRes.replay.videoChaseBytes, packagedBattleChaseBytes.byteLength);

      // Verify uploaded R2 objects for BOTH Battle pipelines contain the outro-packaged streams
      const primaryStreamRes = await outroApi(battleLocalRes.replay.videoUrl);
      assert.equal(primaryStreamRes.status, 200);
      assert.ok(Buffer.from(await primaryStreamRes.arrayBuffer()).equals(packagedBattlePrimaryBytes));
      const chaseStreamRes = await outroApi(battleLocalRes.replay.videoChaseUrl);
      assert.equal(chaseStreamRes.status, 200);
      assert.ok(Buffer.from(await chaseStreamRes.arrayBuffer()).equals(packagedBattleChaseBytes));

      // 3) Queue worker cycle (`runReplayRenderWorkerCycle`) wires Time Trial + Battle dual-pipeline outro identically
      const ttTeamTok = await mintTeamApiToken({
        team: "queue-tt-team",
        secret: outroEnv.API_TOKEN_SIGNING_SECRET,
        expUnixSec: Math.floor(outroNow / 1000) + 3600,
      });
      const dummyZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(60, 0x41)]);
      const subUpRes = await outroApi("/v1/submissions", {
        method: "POST",
        headers: { Authorization: `Bearer ${ttTeamTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          board: "single_tt",
          trackId: "village_R01",
          team: "queue-tt-team",
          kartId: "whiteknightxun",
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          packageBytes: dummyZip.byteLength,
          packageSha256: crypto.createHash("sha256").update(dummyZip).digest("hex"),
          packageBase64: dummyZip.toString("base64"),
        }),
      });
      assert.equal(subUpRes.status, 201);
      const subId = (await subUpRes.json()).submissionId;
      await outroApi("/v1/judge/claim", {
        method: "POST",
        headers: { Authorization: `Bearer ${outroJudgeSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({ runnerId: "outro-judge" }),
      });
      const ttDocJson = JSON.stringify(ttDoc);
      const ttGz = zlib.gzipSync(Buffer.from(ttDocJson, "utf8"));
      const ttSha = crypto.createHash("sha256").update(ttDocJson).digest("hex");
      const stageTt = await (
        await outroApi(`/v1/judge/submissions/${subId}/replays`, {
          method: "POST",
          headers: { Authorization: `Bearer ${outroJudgeSec}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            trackId: "village_R01",
            kartId: "whiteknightxun",
            engineId: "rekart_phys",
            finishTimeMs: 51234,
            durationMs: 51234,
            ksvxSha256: ttSha,
            ksvxGzipSha256: crypto.createHash("sha256").update(ttGz).digest("hex"),
            ksvxGzipBase64: ttGz.toString("base64"),
          }),
        })
      ).json();
      await outroApi(`/v1/judge/submissions/${subId}/result`, {
        method: "POST",
        headers: { Authorization: `Bearer ${outroJudgeSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          status: "scored",
          passed: true,
          finishTimeMs: 51234,
          trackTimesMs: { village_R01: 51234 },
          tasTag: "AI",
          replayArtifacts: [{ trackId: "village_R01", replayId: stageTt.replayId, finishTimeMs: 51234, ksvxSha256: ttSha }],
        }),
      });

      const battleRawBuf = Buffer.from(JSON.stringify(battleOutroDoc), "utf8");
      const battleGz = zlib.gzipSync(battleRawBuf);
      const battleSha = crypto.createHash("sha256").update(battleRawBuf).digest("hex");
      const battleGzSha = crypto.createHash("sha256").update(battleGz).digest("hex");
      const stageBatUploadRes = await outroApi("/v1/judge/battle-replays/battle_single", {
        method: "POST",
        headers: { Authorization: `Bearer ${outroJudgeSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          batchId: "batch_outro_20261223",
          matchId: "r1_m1",
          roundNumber: 1,
          trackId: "village_R01",
          racerCount: 2,
          championTeam: "ChampionBot",
          participants: ["ChampionBot", "AlphaBot"],
          engineId: "rekart_phys",
          engineSha256: "b".repeat(64),
          kartId: "whiteknightxun",
          laps: 2,
          stepDtMs: 8,
          durationMs: 96500,
          finishTimeMs: 94800,
          frameCount: 2,
          ksvxSha256: battleSha,
          ksvxGzipSha256: battleGzSha,
          ksvxBytes: battleRawBuf.byteLength,
          ksvxGzipBytes: battleGz.byteLength,
          ksvxGzipBase64: battleGz.toString("base64"),
        }),
      });
      assert.equal(stageBatUploadRes.status, 200);
      const stagedBatDoc = await stageBatUploadRes.json();

      const stageBatRes = await outroApi("/v1/judge/battle-results/battle_single", {
        method: "POST",
        headers: { Authorization: `Bearer ${outroJudgeSec}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          batchId: "batch_outro_20261223",
          rounds: 1,
          runnerId: "outro-battle-judge",
          entries: [
            { team: "ChampionBot", rating: 1518, ratingBefore: 1500, matchesDelta: 1, winsDelta: 1, kartId: "whiteknightxun" },
            { team: "AlphaBot", rating: 1482, ratingBefore: 1500, matchesDelta: 1, winsDelta: 0, kartId: "cottonxun" },
          ],
          replayArtifacts: [
            {
              replayId: stagedBatDoc.replayId,
              matchId: "r1_m1",
              trackId: "village_R01",
              racerCount: 2,
              team: "ChampionBot",
              kartId: "whiteknightxun",
              finishTimeMs: 94800,
              ksvxSha256: battleSha,
            },
          ],
        }),
      });
      assert.equal(stageBatRes.status, 200);

      let queueTtCalls = 0;
      let queueBattleCalls = 0;
      const queueCycle = await runReplayRenderWorkerCycle({
        endpoint: apiBase,
        secret: outroPubSec,
        workerId: "mac-outro-queue-worker",
        fetchImpl: outroFetch,
        renderImpl: async (opts) => {
          assert.equal(opts.noPoster, true, "Queue worker delegates both TT & Battle 16:9 posters to Arena broadcast packagers");
          if (opts.out.endsWith(".raw_tt.mp4")) {
            fs.writeFileSync(opts.out, rawTtBytes);
          } else if (opts.out.endsWith(".raw_champion_chase.mp4")) {
            fs.writeFileSync(opts.out, rawBattleChaseBytes);
          } else {
            fs.writeFileSync(opts.out, rawBattlePrimaryBytes);
          }
          return {
            ok: true,
            loadInfo: {
              kartId: "whiteknightxun",
              driverId: "uni",
              racerDriverIds: ["uni"],
              racerColorIds: [2],
            },
          };
        },
        packageTimeTrialBroadcastImpl: async (pkgOpts) => {
          queueTtCalls += 1;
          assert.equal(pkgOpts.includeOpener, true);
          assert.equal(pkgOpts.includeOutro, true);
          assert.ok(fs.existsSync(pkgOpts.ksvxPath));
          assert.equal(pkgOpts.driverId, "uni");
          assert.equal(pkgOpts.officialColorId, 2);
          fs.writeFileSync(pkgOpts.outMp4Path, packagedTtBytes);
          if (pkgOpts.outPosterJpg) fs.writeFileSync(pkgOpts.outPosterJpg, sampleJpg);
          if (pkgOpts.outPosterWebp) fs.writeFileSync(pkgOpts.outPosterWebp, sampleWebp);
          return { ok: true };
        },
        packageBattleBroadcastImpl: async (pkgOpts) => {
          queueBattleCalls += 1;
          assert.equal(pkgOpts.includeOutro, true);
          fs.writeFileSync(pkgOpts.outPrimaryMp4, packagedBattlePrimaryBytes);
          fs.writeFileSync(pkgOpts.outChampionMp4, packagedBattleChaseBytes);
          fs.writeFileSync(pkgOpts.outPosterJpg, sampleJpg);
          return { ok: true };
        },
      });
      assert.equal(queueCycle.processedCount, 2);
      assert.equal(queueTtCalls, 1, "Queue worker must package Time Trial video with evergreen Broadcast Outro");
      assert.equal(queueBattleCalls, 1, "Queue worker must package both Battle pipelines with evergreen Broadcast Outro");
      const processedTt = queueCycle.processed.find((p) => p.replayId === stageTt.replayId);
      const processedBat = queueCycle.processed.find((p) => p.replayId === stagedBatDoc.replayId);
      assert.equal(processedTt.videoBytes, packagedTtBytes.byteLength);
      assert.equal(processedBat.videoBytes, packagedBattlePrimaryBytes.byteLength);
      assert.equal(processedBat.videoChaseBytes, packagedBattleChaseBytes.byteLength);

      // Verify DELETE /v1/replays/:id auth enforcement + R2 prefix sweep + index removal
      const unauthDelRes = await outroApi(`/v1/replays/${encodeURIComponent(stagedBatDoc.replayId)}`, {
        method: "DELETE",
      });
      assert.equal(unauthDelRes.status, 401);
      outroMediaR2.putDirect(
        `public/replays/${stagedBatDoc.replayId}/orphan_old_video.mp4`,
        Buffer.from("orphan_old_mp4_bytes")
      );
      const delBatRes = await deletePublishedReplay({
        endpoint: apiBase,
        secret: outroPubSec,
        replayId: stagedBatDoc.replayId,
        fetchImpl: outroFetch,
      });
      assert.equal(delBatRes.ok, true);
      assert.equal(delBatRes.deleted, true);
      assert.ok(delBatRes.deletedR2Count >= 5, "Must sweep both primary/chase MP4s, poster, ksvx.gz & orphaned R2 objects");
      const afterDelList = await outroMediaR2.list({ prefix: `public/replays/${stagedBatDoc.replayId}/` });
      assert.equal(afterDelList.objects.length, 0);
      const afterDelGet = await outroApi(`/v1/replays/${encodeURIComponent(stagedBatDoc.replayId)}`);
      assert.equal(afterDelGet.status, 404);
      const remainingReplays = await (await outroApi("/v1/replays")).json();
      assert.equal(
        remainingReplays.items.some((it) => it.replayId === stagedBatDoc.replayId),
        false
      );
      assert.equal(
        remainingReplays.items.some((it) => it.replayId === stageTt.replayId),
        true,
        "Deleting target battle replay must preserve unrelated Time Trial replays"
      );
    }

    // 32. Static 2-tier CMAF HLS upload, D1 column isolation, fallback Range 206 streaming, batch R2 delete & backfill CLI
    {
      const { createNodeSqliteD1Database } = await import("./src/storage/node-sqlite-d1.mjs");
      const { uploadHlsBundle } = await import("../replays/render-worker-cli.mjs");
      const { runReplayHlsBackfill } = await import("../replays/backfill-hls-cli.mjs");

      const hlsDb = await createNodeSqliteD1Database();
      const hlsMediaR2 = createMemoryR2();
      const hlsPubSec = "hls_pub_secret_1234567890_abcdef";
      const hlsEnvWithCdn = {
        ARENA_DB: hlsDb,
        D1_MODE: "d1_only",
        ARENA_MEDIA_R2: hlsMediaR2,
        MEDIA_PUBLIC_BASE_URL: "https://media.arena.rekart.racing",
        REPLAY_PUBLISHER_SECRET: hlsPubSec,
        JUDGE_SECRET: "judge_sec_hls_test_1234567890",
      };
      const hlsEnvFallback = {
        ...hlsEnvWithCdn,
        MEDIA_PUBLIC_BASE_URL: "",
      };
      const hlsApi = (p, init = {}, envObj = hlsEnvWithCdn) =>
        handleArenaApiRequest(new Request(`https://api.arena.rekart.racing${p}`, init), envObj, {});
      const hlsFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), hlsEnvWithCdn, {});

      const hlsDir = fs.mkdtempSync(path.join(tmpDir, "hls-api-"));
      const writeFakeBundle = (subDir, tag) => {
        const root = path.join(hlsDir, subDir);
        for (const d of ["v1080p60", "v720p60", "v720p30", "audio"]) {
          fs.mkdirSync(path.join(root, d), { recursive: true });
        }
        const entries = [
          ["v1080p60/init.mp4", Buffer.from(`INIT1080_${tag}`), "video/mp4"],
          ["v1080p60/seg_0000.m4s", Buffer.from(`SEG1080_0_${tag}_PAYLOAD_BYTES_HD`), "video/iso.segment"],
          ["v1080p60/index.m3u8", Buffer.from("#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:4.0,\nseg_0000.m4s\n#EXT-X-ENDLIST\n"), "application/vnd.apple.mpegurl"],
          ["v720p60/init.mp4", Buffer.from(`INIT60_${tag}`), "video/mp4"],
          ["v720p60/seg_0000.m4s", Buffer.from(`SEG60_0_${tag}_PAYLOAD_BYTES`), "video/iso.segment"],
          ["v720p60/index.m3u8", Buffer.from("#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:4.0,\nseg_0000.m4s\n#EXT-X-ENDLIST\n"), "application/vnd.apple.mpegurl"],
          ["v720p30/init.mp4", Buffer.from(`INIT30_${tag}`), "video/mp4"],
          ["v720p30/seg_0000.m4s", Buffer.from(`SEG30_0_${tag}_PAYLOAD`), "video/iso.segment"],
          ["v720p30/index.m3u8", Buffer.from("#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:4.0,\nseg_0000.m4s\n#EXT-X-ENDLIST\n"), "application/vnd.apple.mpegurl"],
          ["audio/init.mp4", Buffer.from(`INITA_${tag}`), "audio/mp4"],
          ["audio/seg_0000.m4s", Buffer.from(`SEGA_0_${tag}`), "audio/mp4"],
          ["audio/index.m3u8", Buffer.from("#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:4.0,\nseg_0000.m4s\n#EXT-X-ENDLIST\n"), "application/vnd.apple.mpegurl"],
          ["master.m3u8", Buffer.from("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n"), "application/vnd.apple.mpegurl"],
        ];
        const files = entries.map(([relPath, buf, contentType]) => {
          const absPath = path.join(root, relPath);
          fs.writeFileSync(absPath, buf);
          return {
            relPath,
            absPath,
            bytes: buf.byteLength,
            sha256: crypto.createHash("sha256").update(buf).digest("hex"),
            contentType,
          };
        });
        const bundleId = crypto.createHash("sha256").update(tag).digest("hex").slice(0, 16);
        return {
          bundleId,
          totalBytes: files.reduce((s, f) => s + f.bytes, 0),
          fileCount: files.length,
          variants: [
            { id: "v1080p60", label: "1080p60", width: 1920, height: 1080, fps: 60, bandwidthBps: 9500000, averageBandwidthBps: 8800000 },
            { id: "v720p60", label: "720p60", width: 1280, height: 720, fps: 60, bandwidthBps: 4800000, averageBandwidthBps: 4200000 },
            { id: "v720p30", label: "720p30", width: 1280, height: 720, fps: 30, bandwidthBps: 2100000, averageBandwidthBps: 1900000 },
          ],
          files,
        };
      };

      const rid = "rpl_btl_hls_test_2026_village_R01";
      const authH = { Authorization: `Bearer ${hlsPubSec}` };

      // Upload primary & chase MP4s first
      const mp4Pri = Buffer.from("PRIMARY_MP4_BYTES_HLS_TEST");
      const mp4Cha = Buffer.from("CHASE_MP4_BYTES_HLS_TEST");
      const upPri = await hlsApi(`/v1/replays/${rid}/media/video`, {
        method: "POST",
        headers: { ...authH, "Content-Type": "video/mp4", "X-Content-Sha256": crypto.createHash("sha256").update(mp4Pri).digest("hex") },
        body: mp4Pri,
      });
      assert.equal(upPri.status, 200);
      const upCha = await hlsApi(`/v1/replays/${rid}/media/video_chase`, {
        method: "POST",
        headers: { ...authH, "Content-Type": "video/mp4", "X-Content-Sha256": crypto.createHash("sha256").update(mp4Cha).digest("hex") },
        body: mp4Cha,
      });
      assert.equal(upCha.status, 200);

      // Strict path whitelist & bundleId & SHA-256 rejection checks
      const badPathRes = await hlsApi(`/v1/replays/${rid}/media/hls/primary/v480p/index.m3u8`, {
        method: "POST",
        headers: { ...authH, "X-Hls-Bundle-Id": "0123456789abcdef" },
        body: Buffer.from("bad"),
      });
      assert.equal(badPathRes.status, 400);
      const travRes = await hlsApi(`/v1/replays/${rid}/media/hls/primary/..%2Fevil.m4s`, {
        method: "POST",
        headers: { ...authH, "X-Hls-Bundle-Id": "0123456789abcdef" },
        body: Buffer.from("bad"),
      });
      assert.equal(travRes.status, 400);
      const badBundleRes = await hlsApi(`/v1/replays/${rid}/media/hls/primary/master.m3u8`, {
        method: "POST",
        headers: { ...authH, "X-Hls-Bundle-Id": "not-hex!" },
        body: Buffer.from("#EXTM3U\n"),
      });
      assert.equal(badBundleRes.status, 400);
      const badShaRes = await hlsApi(`/v1/replays/${rid}/media/hls/primary/master.m3u8`, {
        method: "POST",
        headers: { ...authH, "X-Hls-Bundle-Id": "0123456789abcdef", "X-Content-Sha256": "f".repeat(64) },
        body: Buffer.from("#EXTM3U\n"),
      });
      assert.equal(badShaRes.status, 400);

      // Publish BEFORE HLS so we also verify backfill CLI end-to-end
      const origRecordedAt = "2026-12-24T12:00:00.000Z";
      const pubNoHls = await hlsApi("/v1/replays/publish", {
        method: "POST",
        headers: { ...authH, "Content-Type": "application/json" },
        body: JSON.stringify({
          replayId: rid,
          board: "battle_single",
          trackId: "village_R01",
          team: "HlsBot",
          videoBytes: mp4Pri.byteLength,
          videoChaseBytes: mp4Cha.byteLength,
          recordedAt: origRecordedAt,
        }),
      });
      assert.equal(pubNoHls.status, 200);
      const pubNoHlsDoc = await pubNoHls.json();
      assert.equal(pubNoHlsDoc.replay.hlsUrl, null);
      assert.equal(pubNoHlsDoc.replay.hlsChaseUrl, null);

      // Run backfill CLI against live Worker (downloading MP4 via fallback URL -> slicing -> uploading HLS -> republishing)
      const backfillFetch = (u, init = {}) => {
        if (String(u).startsWith("https://media.arena.rekart.racing/")) {
          const key = String(u).slice("https://media.arena.rekart.racing/".length);
          return hlsMediaR2.get(key).then((obj) => new Response(obj ? obj.body : null, { status: obj ? 200 : 404 }));
        }
        return hlsFetch(u, init);
      };
      let sliceCalls = 0;
      const bfRes = await runReplayHlsBackfill({
        endpoint: "https://api.arena.rekart.racing",
        secret: hlsPubSec,
        fetchImpl: backfillFetch,
        packageHlsImpl: async ({ inputMp4Path, outDir }) => {
          sliceCalls += 1;
          const isChase = inputMp4Path.includes("chase");
          return writeFakeBundle(path.basename(outDir) + "_" + sliceCalls, isChase ? "chase" : "primary");
        },
      });
      assert.equal(bfRes.ok, true);
      assert.equal(bfRes.processedCount, 1);
      assert.equal(sliceCalls, 2, "Battle backfill must slice both primary and champion chase MP4s");
      assert.match(bfRes.results[0].hlsUrl, /^https:\/\/media\.arena\.rekart\.racing\/public\/replays\/.+\/hls\/primary\/[0-9a-f]{16}\/master\.m3u8$/);
      assert.match(bfRes.results[0].hlsChaseUrl, /^https:\/\/media\.arena\.rekart\.racing\/public\/replays\/.+\/hls\/chase\/[0-9a-f]{16}\/master\.m3u8$/);

      // Verify recordedAt preserved & idempotent second backfill skips replay
      const detailAfterBf = await (await hlsApi(`/v1/replays/${rid}`)).json();
      assert.equal(detailAfterBf.replay.recordedAt, origRecordedAt, "Backfill must preserve original recordedAt ordering");
      assert.equal(detailAfterBf.replay.hlsVariants.length, 3);
      assert.deepEqual(detailAfterBf.replay.hlsVariants.map((v) => v.label), ["1080p60", "720p60", "720p30"]);
      const bfRes2 = await runReplayHlsBackfill({
        endpoint: "https://api.arena.rekart.racing",
        secret: hlsPubSec,
        fetchImpl: backfillFetch,
        packageHlsImpl: async () => { throw new Error("must not re-slice already backfilled replay"); },
      });
      assert.equal(bfRes2.matchedCount, 0, "Second backfill pass must skip already-backfilled replay");

      // Verify fallback streaming route when MEDIA_PUBLIC_BASE_URL is unset (m3u8 + m4s Range 206 + immutable headers)
      const fbDetail = await (await hlsApi(`/v1/replays/${rid}`, {}, hlsEnvFallback)).json();
      assert.match(fbDetail.replay.hlsUrl, /^\/v1\/replays\/.+\/hls\/primary\/[0-9a-f]{16}\/master\.m3u8$/);
      const m3u8Res = await hlsApi(fbDetail.replay.hlsUrl, {}, hlsEnvFallback);
      assert.equal(m3u8Res.status, 200);
      assert.equal(m3u8Res.headers.get("Content-Type"), "application/vnd.apple.mpegurl");
      assert.equal(m3u8Res.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      const seg1080Path = fbDetail.replay.hlsUrl.replace(/master\.m3u8$/, "v1080p60/seg_0000.m4s");
      const seg1080RangeRes = await hlsApi(seg1080Path, { headers: { Range: "bytes=0-7" } }, hlsEnvFallback);
      assert.equal(seg1080RangeRes.status, 206);
      assert.equal(seg1080RangeRes.headers.get("Content-Type"), "video/iso.segment");
      assert.equal((await seg1080RangeRes.arrayBuffer()).byteLength, 8);
      const segPath = fbDetail.replay.hlsUrl.replace(/master\.m3u8$/, "v720p60/seg_0000.m4s");
      const segRangeRes = await hlsApi(segPath, { headers: { Range: "bytes=0-7" } }, hlsEnvFallback);
      assert.equal(segRangeRes.status, 206);
      assert.equal(segRangeRes.headers.get("Content-Type"), "video/iso.segment");
      assert.equal((await segRangeRes.arrayBuffer()).byteLength, 8);
      const audioSegPath = fbDetail.replay.hlsUrl.replace(/master\.m3u8$/, "audio/seg_0000.m4s");
      const audioHeadRes = await hlsApi(audioSegPath, { method: "HEAD" }, hlsEnvFallback);
      assert.equal(audioHeadRes.status, 200);
      assert.equal(audioHeadRes.headers.get("Content-Type"), "audio/mp4");

      // Verify DELETE sweeps ALL MP4 + primary/chase HLS R2 objects in batch
      const preList = await hlsMediaR2.list({ prefix: `public/replays/${rid}/` });
      assert.ok(preList.objects.length >= 28, `Expected >=28 R2 objects (2 MP4 + 26 HLS), got ${preList.objects.length}`);
      const delRes = await hlsApi(`/v1/replays/${rid}`, { method: "DELETE", headers: authH });
      assert.equal(delRes.status, 200);
      const delDoc = await delRes.json();
      assert.equal(delDoc.deletedR2Count, preList.objects.length);
      const postList = await hlsMediaR2.list({ prefix: `public/replays/${rid}/` });
      assert.equal(postList.objects.length, 0, "DELETE must remove every HLS segment & playlist from R2");
      hlsDb.close();
    }

      // Phase 1, Phase 2 & Phase 3 Cloudflare D1/R2 suites (shadow dual-write, D1_MODE primary cutover, R2 unification, ephemeral_locks & KV cleanup)
    {
      // Battle Highlight Full Pipeline Coverage (1-team self-play -> 2-team first_benchmark,
      // #1 record_broken rating extension, #2/#3 podium_entry, crown-defended battle_entry_update,
      // and idempotent POST /v1/admin/notifications/reconcile-battle + Discord flush)
      const {
        detectBattleBoardHighlight,
        buildDiscordHighlightPayload,
        isSuppressedByCooldown,
        recordHighlightEvent,
      } = await import("./record-events.mjs");

      // A. 1-entrant neutral 1500 self-play -> 2-entrant competitive battle MUST emit `first_benchmark`
      const hlFromSelfPlay = detectBattleBoardHighlight({
        phase: "phase1_live",
        board: "battle_single",
        beforeEntries: [
          { team: "apenix", rating: 1500, ratingDelta: 0, matches: 18, wins: 18, kartId: "whiteknightxun", decisionStepDtMs: 16 },
        ],
        afterEntries: [
          { team: "apenix", rating: 1543.29, ratingDelta: 43.29, matches: 22, wins: 18, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "Rollerlau", rating: 1456.71, ratingDelta: -43.29, matches: 4, wins: 0, kartId: "whiteknightxun", decisionStepDtMs: 16 },
        ],
        evaluatedAt: "2026-12-26T13:02:02.102Z",
      });
      assert.ok(hlFromSelfPlay, "1 -> 2 team battle transition must emit first_benchmark");
      assert.equal(hlFromSelfPlay.kind, "first_benchmark");
      assert.equal(hlFromSelfPlay.team, "apenix");
      assert.equal(hlFromSelfPlay.rating, 1543);
      assert.equal(hlFromSelfPlay.ratingDelta, 43.29);
      assert.equal(hlFromSelfPlay.totalEntries, 2);
      const firstEmbed = buildDiscordHighlightPayload(hlFromSelfPlay).embeds[0];
      assert.ok(firstEmbed.title.includes("首个榜单纪录诞生"));
      assert.ok(firstEmbed.description.includes("1543 分") && firstEmbed.description.includes("+43"));

      // B. #1 defends the crown AND raises top rating -> `record_broken` (never suppressed by 30m TT cooldown)
      const hlRatingExt = detectBattleBoardHighlight({
        phase: "phase1_live",
        board: "battle_single",
        beforeEntries: [
          { team: "apenix", rating: 1543.29, ratingDelta: 43.29, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "Rollerlau", rating: 1456.71, ratingDelta: -43.29, kartId: "whiteknightxun", decisionStepDtMs: 16 },
        ],
        afterEntries: [
          { team: "apenix", rating: 1568.4, ratingDelta: 25.11, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "Rollerlau", rating: 1460.0, ratingDelta: 3.29, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "NewTeam3", rating: 1471.6, ratingDelta: -28.4, kartId: "demo_kart", decisionStepDtMs: 16 },
        ],
        evaluatedAt: "2026-12-26T13:15:00.000Z",
      });
      assert.equal(hlRatingExt.kind, "record_broken");
      assert.equal(hlRatingExt.team, "apenix");
      assert.equal(hlRatingExt.rating, 1568);
      assert.equal(
        isSuppressedByCooldown(hlRatingExt, [hlFromSelfPlay], Date.parse("2026-12-26T13:15:00.000Z")),
        false,
        "battle_* record_broken must never be suppressed by single-player TT 30m cooldown"
      );
      const recEmbed = buildDiscordHighlightPayload(hlRatingExt).embeds[0];
      assert.ok(recEmbed.description.includes("卫冕并刷新") && recEmbed.description.includes("1568 分"));

      // C. #1 stays #1 without raising rounded rating while a new contender enters Top 3 -> `podium_entry`
      const hlPodium = detectBattleBoardHighlight({
        phase: "phase1_live",
        board: "battle_single",
        beforeEntries: [
          { team: "apenix", rating: 1568.4, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "Rollerlau", rating: 1460.0, kartId: "whiteknightxun", decisionStepDtMs: 16 },
        ],
        afterEntries: [
          { team: "apenix", rating: 1560.0, ratingDelta: -8.4, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "SwiftBot", rating: 1525.0, ratingDelta: 25.0, kartId: "zenithxun", decisionStepDtMs: 8 },
          { team: "Rollerlau", rating: 1443.4, ratingDelta: -16.6, kartId: "whiteknightxun", decisionStepDtMs: 16 },
        ],
        evaluatedAt: "2026-12-26T14:00:00.000Z",
      });
      assert.equal(hlPodium.kind, "podium_entry");
      assert.equal(hlPodium.team, "SwiftBot");
      assert.equal(hlPodium.rank, 2);
      assert.equal(hlPodium.rating, 1525);
      const podiumEmbed = buildDiscordHighlightPayload(hlPodium).embeds[0];
      assert.ok(podiumEmbed.description.includes("8ms") && podiumEmbed.description.includes("1525 分"));

      // D. Rematch among existing Top-3 teams where #1 defends crown without raising rating -> `battle_entry_update`
      const hlDefended = detectBattleBoardHighlight({
        phase: "phase1_live",
        board: "battle_single",
        beforeEntries: [
          { team: "apenix", rating: 1560.0, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "SwiftBot", rating: 1525.0, kartId: "zenithxun", decisionStepDtMs: 8 },
        ],
        afterEntries: [
          { team: "apenix", rating: 1548.0, ratingDelta: -12.0, kartId: "whiteknightxun", decisionStepDtMs: 16 },
          { team: "SwiftBot", rating: 1537.0, ratingDelta: 12.0, kartId: "zenithxun", decisionStepDtMs: 8 },
        ],
        evaluatedAt: "2026-12-26T15:00:00.000Z",
      });
      assert.equal(hlDefended.kind, "battle_entry_update");
      assert.equal(hlDefended.team, "apenix");
      assert.equal(hlDefended.rank, 1);
      assert.equal(hlDefended.rating, 1548);
      const defEmbed = buildDiscordHighlightPayload(hlDefended).embeds[0];
      assert.ok(defEmbed.title.includes("榜首成功卫冕"));
      assert.ok(defEmbed.description.includes("卫冕榜首") && defEmbed.description.includes("1548 分"));

      // E. POST /v1/admin/notifications/reconcile-battle idempotently backfills missing settled battle highlight + flushes Discord
      const recKv = createMemoryKv();
      const webhookDeliveries = [];
      const recFetch = async (url, init) => {
        webhookDeliveries.push({ url, body: JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      };
      const recEnv = {
        ARENA_STORE: recKv,
        SEASON_PHASE: "phase1_live",
        JUDGE_RUNNER_SECRET: "rec_judge_secret_1234567890",
        DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1234567890/test_webhook_token_abc",
      };
      await recKv.put(
        "lb:phase1_live:battle_single",
        JSON.stringify({
          schema: "rekart-arena-leaderboard/v1",
          phase: "phase1_live",
          board: "battle_single",
          updatedAt: "2026-12-26T13:02:02.102Z",
          lastBatchId: "batch-20261226-125828-60d0c2-battle_single",
          entries: [
            {
              teamKey: "apenix",
              team: "apenix",
              rating: 1543.29,
              ratingDelta: 43.29,
              matches: 22,
              wins: 18,
              tasTag: "AI",
              decisionStepDtMs: 16,
              kartId: "whiteknightxun",
              evaluatedAt: "2026-12-26T13:02:02.102Z",
            },
            {
              teamKey: "rollerlau",
              team: "Rollerlau",
              rating: 1456.71,
              ratingDelta: -43.29,
              matches: 4,
              wins: 0,
              tasTag: "AI",
              decisionStepDtMs: 16,
              kartId: "whiteknightxun",
              evaluatedAt: "2026-12-26T13:02:02.102Z",
            },
          ],
        })
      );
      await recordHighlightEvent(
        recKv,
        "phase1_live",
        {
          id: "hl_entry_only",
          phase: "phase1_live",
          kind: "battle_entry",
          board: "battle_single",
          portalBoard: "battle_single",
          team: "Rollerlau",
          tasTag: "AI",
          decisionStepDtMs: 16,
          kartId: "whiteknightxun",
          rank: 2,
          tier: "challenger",
          totalEntries: 2,
          evaluatedAt: "2026-12-26T12:04:42.206Z",
        },
        Date.parse("2026-12-26T12:04:42.206Z")
      );
      const recNowMs = Date.parse("2026-12-26T13:20:00.000Z");
      const recRes1 = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/admin/notifications/reconcile-battle", {
          method: "POST",
          headers: {
            Authorization: "Bearer rec_judge_secret_1234567890",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ board: "battle_single" }),
        }),
        recEnv,
        recNowMs,
        recFetch
      );
      assert.equal(recRes1.status, 200);
      const recDoc1 = await recRes1.json();
      assert.equal(recDoc1.backfilledCount, 1);
      assert.equal(recDoc1.boards[0].status, "backfilled");
      assert.equal(recDoc1.boards[0].event.kind, "first_benchmark");
      assert.equal(recDoc1.boards[0].event.team, "apenix");
      assert.equal(recDoc1.boards[0].event.rating, 1543);
      assert.equal(recDoc1.flush.sent, 2, "Should drain pending battle_entry + newly backfilled first_benchmark in chronological order");
      assert.equal(webhookDeliveries.length, 2);
      assert.ok(webhookDeliveries[1].body.embeds[0].title.includes("首个榜单纪录诞生"));

      // Second call must be a strict no-op (0 backfilled, 0 extra Discord deliveries)
      const recRes2 = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/admin/notifications/reconcile-battle", {
          method: "POST",
          headers: {
            Authorization: "Bearer rec_judge_secret_1234567890",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ board: "battle_single" }),
        }),
        recEnv,
        recNowMs + 5000,
        recFetch
      );
      assert.equal(recRes2.status, 200);
      const recDoc2 = await recRes2.json();
      assert.equal(recDoc2.backfilledCount, 0);
      assert.equal(recDoc2.boards[0].status, "already_recorded");
      assert.equal(webhookDeliveries.length, 2);

      // F. 32-Slot Active Battle Pool Cap (`MAX_ACTIVE_BATTLE_POOL = 32`) & `completedBatchesCount`
      const capKv = createMemoryKv();
      const capEnv = {
        ARENA_STORE: capKv,
        SEASON_PHASE: "phase1_live",
        JUDGE_RUNNER_SECRET: "cap_judge_secret_1234567890",
      };
      const capSlots = {};
      const capLbEntries = [];
      for (let i = 1; i <= 36; i += 1) {
        const tKey = `team_${String(i).padStart(2, "0")}`;
        capSlots[tKey] = {
          teamKey: tKey,
          team: tKey,
          submissionId: `sub_20261227_cap_${String(i).padStart(2, "0")}abcdef`,
          kartId: "demo_kart",
          privacyMode: "standard",
          coordinateFrame: "native",
          // Fresh challengers 29..34 qualify faster (90,000..90,500ms) than bottom defenders 25..28 (115,000ms)
          qualifierTimeMs: i <= 28 ? 100_000 + i * 500 : 90_000 + (i - 29) * 500,
          decisionStepDtMs: 16,
          activatedAt: "2026-12-27T10:00:00.000Z",
        };
        if (i <= 28) {
          capLbEntries.push({
            teamKey: tKey,
            team: tKey,
            rating: 1700 - i * 10,
            matches: 4,
            wins: Math.max(0, 5 - i),
            submissionId: `sub_20261227_cap_${String(i).padStart(2, "0")}abcdef`,
            kartId: "demo_kart",
            decisionStepDtMs: 16,
            evaluatedAt: "2026-12-26T12:00:00.000Z",
          });
        }
      }
      await capKv.put(
        "battle_pool:phase1_live:battle_classic",
        JSON.stringify({
          schema: "rekart-arena-battle-pool/v1",
          phase: "phase1_live",
          board: "battle_classic",
          updatedAt: "2026-12-27T10:00:00.000Z",
          slots: capSlots,
        })
      );
      await capKv.put(
        "lb:phase1_live:battle_classic",
        JSON.stringify({
          schema: "rekart-arena-leaderboard/v1",
          phase: "phase1_live",
          board: "battle_classic",
          updatedAt: "2026-12-26T12:00:00.000Z",
          lastBatchId: "batch-2",
          recentBatchIds: ["batch-1", "batch-2"],
          entries: capLbEntries,
        })
      );
      const capPoolRes = await handleArenaApiRequest(
        new Request("https://api.arena.rekart.racing/v1/judge/battle-pool/battle_classic", {
          headers: { Authorization: "Bearer cap_judge_secret_1234567890" },
        }),
        capEnv,
        Date.parse("2026-12-27T12:00:00.000Z")
      );
      assert.equal(capPoolRes.status, 200);
      const capPoolDoc = await capPoolRes.json();
      assert.equal(capPoolDoc.maxSlots, 32);
      assert.equal(capPoolDoc.totalPoolSlots, 36);
      assert.equal(capPoolDoc.reserveCount, 4);
      assert.equal(capPoolDoc.completedBatchesCount, 2);
      assert.equal(capPoolDoc.count, 32);
      assert.equal(capPoolDoc.entries.length, 32);
      const activeTeamsSet = new Set(capPoolDoc.entries.map((e) => e.team));
      // Top 24 rated defenders (team_01..team_24) protected + 8 fastest qualifiers (team_29..team_36) win contested slots
      for (let i = 1; i <= 24; i += 1) {
        assert.ok(activeTeamsSet.has(`team_${String(i).padStart(2, "0")}`), `top-24 defender ${i} must stay active`);
      }
      for (let i = 29; i <= 36; i += 1) {
        assert.ok(activeTeamsSet.has(`team_${String(i).padStart(2, "0")}`), `fast challenger ${i} must enter contested top-32`);
      }
      for (let i = 25; i <= 28; i += 1) {
        assert.equal(activeTeamsSet.has(`team_${String(i).padStart(2, "0")}`), false, `slower relegation-zone defender ${i} displaced to reserve`);
      }

      // G. Per-track step telemetry & Judge Anomaly persistence on `POST /v1/judge/submissions/:id/result`
      const telSubId = "sub_20261227_telemetry_0001";
      await capKv.put(
        `meta:${telSubId}`,
        JSON.stringify({
          submissionId: telSubId,
          blobId: telSubId,
          board: "popular_tt",
          phase: "phase1_live",
          team: "rollerlau",
          teamDisplay: "Rollerlau",
          kartId: "whiteknightxun",
          privacyMode: "standard",
          payloadKind: "standard_zip",
          status: "running",
          runnerId: "mac-mini-runner",
          receivedAt: "2026-12-27T11:32:37.000Z",
        })
      );
      const telToken = await mintTeamApiToken({
        team: "rollerlau",
        secret: "tel_team_token_secret_1234567890",
        expUnixSec: Math.floor(Date.now() / 1000) + 3600,
      });
      const telEnv = {
        ...capEnv,
        API_TOKEN_SIGNING_SECRET: "tel_team_token_secret_1234567890",
      };
      const telPostRes = await handleArenaApiRequest(
        new Request(`https://api.arena.rekart.racing/v1/judge/submissions/${telSubId}/result`, {
          method: "POST",
          headers: {
            Authorization: "Bearer cap_judge_secret_1234567890",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            passed: false,
            finishTimeMs: null,
            tasTag: "AI",
            failureCode: "STEP_TIMEOUT",
            failureReason: "Did not finish on china_R11: STEP_TIMEOUT",
            runnerId: "mac-mini-runner",
            metrics: { decisionStepDtMs: 16, samplerP99Ms: 0.167, e2eP99Ms: 0.218 },
            judgeAnomaly: {
              anomalous: true,
              severity: "critical",
              code: "SUSPECTED_HOST_CONTENTION_TIMEOUT",
              summary: "Host contention STEP_TIMEOUT on sub_20261227_telemetry_0001",
              ignoredExtraField: "dropped",
            },
            trackResults: [
              {
                trackId: "castle_R01",
                finished: true,
                finishTimeMs: 132896,
                attempts: 2,
                telemetry: {
                  stepsCompleted: 8306,
                  p99StepMs: 0.612,
                  maxStepMs: 11.42,
                  workerP99StepMs: 0.489,
                  workerMaxStepMs: 10.12,
                  hostStallRecovered: 1,
                  maxHostOverrunMs: 68.45,
                },
              },
              {
                trackId: "china_R11",
                finished: false,
                finishTimeMs: null,
                attempts: 2,
                reason: "STEP_TIMEOUT",
                telemetry: {
                  stepsCompleted: 2943,
                  p99StepMs: 0.59,
                  maxStepMs: 14.2,
                  workerP99StepMs: 0.47,
                  workerMaxStepMs: 10.8,
                  timeoutStepIndex: 2943,
                  timeoutLimitMs: 60,
                  timeoutHostElapsedMs: 134.25,
                  timeoutHostOverrunMs: 74.25,
                },
              },
            ],
          }),
        }),
        telEnv,
        Date.parse("2026-12-27T11:36:14.000Z")
      );
      assert.equal(telPostRes.status, 200);
      const telGetRes = await handleArenaApiRequest(
        new Request(`https://api.arena.rekart.racing/v1/submissions/${telSubId}`, {
          headers: { Authorization: `Bearer ${telToken}` },
        }),
        telEnv,
        Date.parse("2026-12-27T11:36:15.000Z")
      );
      assert.equal(telGetRes.status, 200);
      const telSubDoc = await telGetRes.json();
      assert.deepEqual(telSubDoc.submission.evaluation.judgeAnomaly, {
        anomalous: true,
        severity: "critical",
        code: "SUSPECTED_HOST_CONTENTION_TIMEOUT",
        summary: "Host contention STEP_TIMEOUT on sub_20261227_telemetry_0001",
      });
      assert.deepEqual(telSubDoc.submission.evaluation.trackResults[0].telemetry, {
        stepsCompleted: 8306,
        p99StepMs: 0.612,
        maxStepMs: 11.42,
        workerP99StepMs: 0.489,
        workerMaxStepMs: 10.12,
        hostStallRecovered: 1,
        maxHostOverrunMs: 68.45,
      });
      assert.deepEqual(telSubDoc.submission.evaluation.trackResults[1].telemetry, {
        stepsCompleted: 2943,
        p99StepMs: 0.59,
        maxStepMs: 14.2,
        workerP99StepMs: 0.47,
        workerMaxStepMs: 10.8,
        timeoutStepIndex: 2943,
        timeoutLimitMs: 60,
        timeoutHostElapsedMs: 134.25,
        timeoutHostOverrunMs: 74.25,
      });

      // H. GET /v1/replays?submissionId=<id>&limit=160 returns all 22 multi-track replays (ready + staged rendering) sorted by trackId (both KV & D1)
      const mtKv = createMemoryKv();
      const mtEnv = { ARENA_STORE: mtKv, SEASON_PHASE: "phase1_live" };
      const { createNodeSqliteD1Database } = await import("./src/storage/node-sqlite-d1.mjs");
      const { upsertReplayMetaD1 } = await import("./src/storage/d1-repository.mjs");
      const mtDb = await createNodeSqliteD1Database();
      const mtD1Env = { ARENA_DB: mtDb, D1_MODE: "d1_only", SEASON_PHASE: "phase1_live" };
      try {
        const mtSubId = "sub_20261228_multitrack_22";
        const mtTracks = Array.from({ length: 22 }, (_, i) => `track_${String(22 - i).padStart(2, "0")}`);
        const mtReplayIds = [];
        const mtIndexItems = [];
        for (let idx = 0; idx < mtTracks.length; idx += 1) {
          const tid = mtTracks[idx];
          const rid = `rpl_20261228_multitrack_22_${tid}`;
          mtReplayIds.push(rid);
          const isReady = idx < 15;
          const rmeta = {
            replayId: rid,
            submissionId: mtSubId,
            status: isReady ? "ready" : "staged",
            board: "popular_tt",
            trackId: tid,
            team: "Rollerlau",
            kartId: "whiteknightxun",
            engineId: "rekart_phys",
            finishTimeMs: 90000 + idx * 100,
            durationMs: 90000 + idx * 100,
            tasTag: "AI",
            ksvxAsset: { storageBackend: "kv_replay", kvKey: `replay_blob:${rid}:ksvx`, gzipped: true },
            videoAsset: isReady ? { storageBackend: "kv_replay", kvKey: `replay_blob:${rid}:video` } : null,
            recordedAt: "2026-12-28T01:00:00.000Z",
          };
          await mtKv.put(`replay_meta:${rid}`, JSON.stringify(rmeta));
          await upsertReplayMetaD1(mtDb, rmeta, { renderQueueState: isReady ? "done" : "queued" });
          if (isReady) mtIndexItems.push(rmeta);
        }
        await mtKv.put(
          `meta:${mtSubId}`,
          JSON.stringify({
            submissionId: mtSubId,
            status: "scored",
            board: "popular_tt",
            team: "rollerlau",
            evaluation: { passed: true, finishTimeMs: 2555128, replayIds: mtReplayIds },
          })
        );
        await mtKv.put(
          "replays:index:v1",
          JSON.stringify({ schema: "rekart-arena-replays/v1", updatedAt: "2026-12-28T01:00:00.000Z", items: mtIndexItems })
        );

        for (const activeEnv of [mtEnv, mtD1Env]) {
          const badSubRes = await handleArenaApiRequest(
            new Request("https://api.arena.rekart.racing/v1/replays?submissionId=../evil"),
            activeEnv
          );
          assert.equal(badSubRes.status, 400);

          const defaultListDoc = await (
            await handleArenaApiRequest(new Request("https://api.arena.rekart.racing/v1/replays?limit=50"), activeEnv)
          ).json();
          assert.equal(defaultListDoc.total, 15, "default /v1/replays gallery must only list ready videos");

          const subListDoc = await (
            await handleArenaApiRequest(
              new Request(`https://api.arena.rekart.racing/v1/replays?submissionId=${mtSubId}&limit=160`),
              activeEnv
            )
          ).json();
          assert.equal(subListDoc.total, 22, "submissionId query must return all 22 tracks (15 ready + 7 staged)");
          assert.equal(subListDoc.items.length, 22);
          assert.equal(subListDoc.items[0].trackId, "track_01");
          assert.equal(subListDoc.items[21].trackId, "track_22");
          const stagedTrack01 = subListDoc.items[0];
          assert.equal(stagedTrack01.status, "rendering", "staged track must surface status=rendering");
          assert.equal(stagedTrack01.videoUrl, null);
          assert.ok(stagedTrack01.ksvxUrl.endsWith("/ksvx"));
        }
      } finally {
        await mtDb.close();
      }
    }

    // 34. Plan B — Only leaderboard PB Time Trial runs render video; non-PB stays `replay_only` (preserving .ksvx/.ksv);
    //     superseded PB automatically prunes old MP4/HLS/poster while keeping .ksvx/.ksv; explicit DELETE ?keepReplay=1 prunes video only.
    {
      const { createNodeSqliteD1Database } = await import("./src/storage/node-sqlite-d1.mjs");
      const { pruneReplayVideo } = await import("../replays/render-worker-cli.mjs");

      for (const mode of ["d1_only", "kv_only"]) {
        const pbDb = mode === "d1_only" ? await createNodeSqliteD1Database() : null;
        const pbKv = mode === "kv_only" ? createMemoryKv() : null;
        const pbMediaR2 = createMemoryR2();
        const pbJudgeSec = "judge_planb_secret_1234567890_abcdef";
        const pbPubSec = "pub_planb_secret_1234567890_abcdef";
        const pbEnv = {
          ...(pbDb ? { ARENA_DB: pbDb, D1_MODE: "d1_only" } : { ARENA_STORE: pbKv, D1_MODE: "off" }),
          ARENA_MEDIA_R2: pbMediaR2,
          JUDGE_RUNNER_SECRET: pbJudgeSec,
          REPLAY_PUBLISHER_SECRET: pbPubSec,
        };
        const pbApi = (p, init = {}) =>
          handleArenaApiRequest(new Request(`https://api.arena.rekart.racing${p}`, init), pbEnv, {});
        const pbFetch = (u, init = {}) => handleArenaApiRequest(new Request(u, init), pbEnv, {});

        try {
          const stageAndScoreTt = async (subId, finishTimeMs, ksvxTag, ksvTag) => {
            const metaDoc = {
              submissionId: subId,
              status: "running",
              privacyMode: "standard",
              payloadKind: "standard_zip",
              board: "single_tt",
              trackId: "village_R01",
              team: "planbteam",
              teamDisplay: "PlanBTeam",
              kartId: "whiteknightxun",
              engineId: "rekart_phys",
              runnerId: "planb-runner",
              phase: "phase0_prep",
              receivedAt: "2026-12-29T00:00:00.000Z",
            };
            if (pbDb) {
              const { upsertBlobAndSubmissionD1 } = await import("./src/storage/d1-repository.mjs");
              await upsertBlobAndSubmissionD1(pbDb, metaDoc, { nowMs: Date.now() });
            } else {
              await pbKv.put(`meta:${subId}`, JSON.stringify(metaDoc));
            }
            const ksvxRaw = Buffer.from(JSON.stringify({ schema: "ksvx", tag: ksvxTag }));
            const ksvxGz = zlib.gzipSync(ksvxRaw);
            const ksvRaw = Buffer.from(`KSV_${ksvTag}_BYTES`);
            const upRes = await pbApi(`/v1/judge/submissions/${subId}/replays`, {
              method: "POST",
              headers: { Authorization: `Bearer ${pbJudgeSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                trackId: "village_R01",
                ksvxGzipBase64: ksvxGz.toString("base64"),
                ksvxGzipSha256: crypto.createHash("sha256").update(ksvxGz).digest("hex"),
                ksvxSha256: crypto.createHash("sha256").update(ksvxRaw).digest("hex"),
                ksvxBytes: ksvxRaw.byteLength,
                ksvBase64: ksvRaw.toString("base64"),
                ksvSha256: crypto.createHash("sha256").update(ksvRaw).digest("hex"),
                finishTimeMs,
                durationMs: finishTimeMs,
                laps: 2,
                stepDtMs: 16,
                frameCount: 100,
              }),
            });
            assert.equal(upRes.status, 200, `[${mode}] replay upload failed for ${subId}`);
            const upDoc = await upRes.json();

            const scoreRes = await pbApi(`/v1/judge/submissions/${subId}/result`, {
              method: "POST",
              headers: { Authorization: `Bearer ${pbJudgeSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                runnerId: "planb-runner",
                passed: true,
                finishTimeMs,
                tasTag: "AI",
                replayArtifacts: [
                  {
                    replayId: upDoc.replayId,
                    trackId: "village_R01",
                    finishTimeMs,
                    ksvxSha256: upDoc.ksvxSha256,
                    ksvSha256: upDoc.ksvSha256,
                    ksvBytes: ksvRaw.byteLength,
                  },
                ],
              }),
            });
            assert.equal(scoreRes.status, 200, `[${mode}] score failed for ${subId}`);
            const scoreDoc = await scoreRes.json();
            return { replayId: upDoc.replayId, scoreDoc, ksvxGz, ksvRaw };
          };

          const publishDummyMedia = async (replayId, subId, finishTimeMs) => {
            const mp4Bytes = Buffer.from(`FAKE_MP4_${replayId}`);
            const posterBytes = Buffer.from(`FAKE_JPG_${replayId}`);
            const hlsSegBytes = Buffer.from(`FAKE_HLS_SEG_${replayId}`);
            const hlsMasterBytes = Buffer.from("#EXTM3U\n#EXT-X-VERSION:7\n");
            const bundleId = crypto.createHash("sha256").update(replayId).digest("hex").slice(0, 16);

            const vRes = await pbApi(`/v1/replays/${replayId}/media/video`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${pbPubSec}`,
                "Content-Type": "video/mp4",
                "X-Content-Sha256": crypto.createHash("sha256").update(mp4Bytes).digest("hex"),
              },
              body: mp4Bytes,
            });
            assert.equal(vRes.status, 200);
            const pRes = await pbApi(`/v1/replays/${replayId}/media/poster`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${pbPubSec}`,
                "Content-Type": "image/jpeg",
                "X-Content-Sha256": crypto.createHash("sha256").update(posterBytes).digest("hex"),
              },
              body: posterBytes,
            });
            assert.equal(pRes.status, 200);
            const sRes = await pbApi(`/v1/replays/${replayId}/media/hls/primary/v1080p60/seg_0000.m4s`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${pbPubSec}`,
                "Content-Type": "video/iso.segment",
                "X-Hls-Bundle-Id": bundleId,
                "X-Content-Sha256": crypto.createHash("sha256").update(hlsSegBytes).digest("hex"),
              },
              body: hlsSegBytes,
            });
            assert.equal(sRes.status, 200);
            const mRes = await pbApi(`/v1/replays/${replayId}/media/hls/primary/master.m3u8`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${pbPubSec}`,
                "Content-Type": "application/vnd.apple.mpegurl",
                "X-Hls-Bundle-Id": bundleId,
                "X-Hls-Total-Bytes": String(hlsSegBytes.byteLength + hlsMasterBytes.byteLength),
                "X-Content-Sha256": crypto.createHash("sha256").update(hlsMasterBytes).digest("hex"),
              },
              body: hlsMasterBytes,
            });
            assert.equal(mRes.status, 200);
            const pubRes = await pbApi("/v1/replays/publish", {
              method: "POST",
              headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                replayId,
                submissionId: subId,
                board: "single_tt",
                trackId: "village_R01",
                team: "PlanBTeam",
                kartId: "whiteknightxun",
                finishTimeMs,
                durationMs: finishTimeMs,
                tasTag: "AI",
                width: 1920,
                height: 1080,
                fps: 60,
              }),
            });
            assert.equal(pubRes.status, 200);
          };

          // 1) Initial PB run (95,000ms) -> queued for video rendering, claimed, then published
          const sub1 = "sub_20261229_1111111111111111";
          const run1 = await stageAndScoreTt(sub1, 95_000, "run1", "RUN1");
          assert.deepEqual(run1.scoreDoc.queuedReplays, [run1.replayId], `[${mode}] initial PB must enqueue video render`);
          assert.equal(run1.scoreDoc.replayOnlyReplays, undefined);
          const claimRun1 = await (
            await pbApi("/v1/replays/queue/claim", {
              method: "POST",
              headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({ workerId: "planb-worker" }),
            })
          ).json();
          assert.equal(claimRun1.job?.replayId, run1.replayId, `[${mode}] initial PB must be claimable from render queue`);
          await publishDummyMedia(run1.replayId, sub1, 95_000);

          // 2) Slower non-PB run (105,000ms) -> skipped video render, marked `replay_only`, .ksvx/.ksv downloadable
          const sub2 = "sub_20261229_2222222222222222";
          const run2 = await stageAndScoreTt(sub2, 105_000, "run2", "RUN2");
          assert.equal(run2.scoreDoc.queuedReplays, undefined, `[${mode}] slower non-PB run must NOT enqueue video`);
          assert.deepEqual(run2.scoreDoc.replayOnlyReplays, [run2.replayId], `[${mode}] slower non-PB run must be marked replay_only`);

          const claimAfterSlow = await (
            await pbApi("/v1/replays/queue/claim", {
              method: "POST",
              headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({ workerId: "planb-worker" }),
            })
          ).json();
          assert.equal(claimAfterSlow.job, null, `[${mode}] render queue must remain empty after slower non-PB run`);

          const wallAfterSlow = await (await pbApi("/v1/replays?limit=50")).json();
          assert.equal(wallAfterSlow.items.some((it) => it.replayId === run2.replayId), false, `[${mode}] replay_only must not appear in video wall`);
          assert.equal(wallAfterSlow.items.some((it) => it.replayId === run1.replayId), true);

          const detailRun2 = await (await pbApi(`/v1/replays/${run2.replayId}`)).json();
          assert.equal(detailRun2.status, "replay_only");
          assert.equal(detailRun2.replay.status, "replay_only");
          assert.equal(detailRun2.replay.videoUrl, null);
          assert.ok(detailRun2.replay.ksvxUrl.endsWith("/ksvx"));
          assert.ok(detailRun2.replay.ksvUrl.endsWith("/ksv"));

          const sub2List = await (await pbApi(`/v1/replays?submissionId=${sub2}`)).json();
          assert.equal(sub2List.total, 1);
          assert.equal(sub2List.items[0].status, "replay_only");

          const run2KsvxRes = await pbApi(`/v1/replays/${run2.replayId}/ksvx`);
          assert.equal(run2KsvxRes.status, 200);
          assert.equal(Buffer.compare(Buffer.from(await run2KsvxRes.arrayBuffer()), run2.ksvxGz), 0);
          const run2KsvRes = await pbApi(`/v1/replays/${run2.replayId}/ksv`);
          assert.equal(run2KsvRes.status, 200);
          assert.equal(Buffer.compare(Buffer.from(await run2KsvRes.arrayBuffer()), run2.ksvRaw), 0);

          // 3) Faster new PB run (90,000ms) -> enqueues run3 AND automatically prunes run1 video/HLS/poster while preserving run1 .ksvx/.ksv
          const sub3 = "sub_20261229_3333333333333333";
          const run3 = await stageAndScoreTt(sub3, 90_000, "run3", "RUN3");
          assert.deepEqual(run3.scoreDoc.queuedReplays, [run3.replayId], `[${mode}] new faster PB must enqueue video`);

          const run1DetailAfterBeat = await (await pbApi(`/v1/replays/${run1.replayId}`)).json();
          assert.equal(run1DetailAfterBeat.status, "replay_only", `[${mode}] superseded PB must transition to replay_only`);
          assert.equal(run1DetailAfterBeat.replay.videoUrl, null);
          assert.equal(run1DetailAfterBeat.replay.hlsUrl, null);
          assert.equal(run1DetailAfterBeat.replay.posterUrl, null);

          const run1R2Left = await pbMediaR2.list({ prefix: `public/replays/${run1.replayId}/` });
          const run1Keys = run1R2Left.objects.map((o) => o.key);
          assert.equal(run1Keys.length, 2, `[${mode}] superseded run1 must keep ONLY .ksvx.gz + .ksv in R2, got ${JSON.stringify(run1Keys)}`);
          assert.ok(run1Keys.some((k) => k.endsWith(".ksvx.gz")));
          assert.ok(run1Keys.some((k) => k.endsWith(".ksv")));

          const run1KsvxAfter = await pbApi(`/v1/replays/${run1.replayId}/ksvx`);
          assert.equal(run1KsvxAfter.status, 200);
          assert.equal(Buffer.compare(Buffer.from(await run1KsvxAfter.arrayBuffer()), run1.ksvxGz), 0);
          const run1KsvAfter = await pbApi(`/v1/replays/${run1.replayId}/ksv`);
          assert.equal(run1KsvAfter.status, 200);
          assert.equal(Buffer.compare(Buffer.from(await run1KsvAfter.arrayBuffer()), run1.ksvRaw), 0);
          const run1VidAfter = await pbApi(`/v1/replays/${run1.replayId}/video`);
          assert.equal(run1VidAfter.status, 404);

          // 4) Publish run3 then explicitly prune its video via DELETE ?keepReplay=1 (`pruneReplayVideo` CLI helper)
          await publishDummyMedia(run3.replayId, sub3, 90_000);
          const pruned3 = await pruneReplayVideo({
            endpoint: "https://api.arena.rekart.racing",
            secret: pbPubSec,
            replayId: run3.replayId,
            fetchImpl: pbFetch,
          });
          assert.equal(pruned3.ok, true);
          assert.equal(pruned3.prunedVideoOnly, true);
          assert.equal(pruned3.keptReplayFiles, true);
          assert.ok(pruned3.deletedR2Count >= 4, `[${mode}] expected >= 4 deleted video/HLS/poster R2 keys, got ${pruned3.deletedR2Count}`);
          assert.equal(
            pruned3.deletedR2Keys.some((k) => /\.(ksvx(\.gz)?|ksv)$/i.test(k)),
            false,
            `[${mode}] keepReplay=1 must NEVER delete .ksvx or .ksv`
          );
          const run3R2Left = await pbMediaR2.list({ prefix: `public/replays/${run3.replayId}/` });
          assert.equal(run3R2Left.objects.length, 2);
          const run3KsvxAfter = await pbApi(`/v1/replays/${run3.replayId}/ksvx`);
          assert.equal(run3KsvxAfter.status, 200);
          assert.equal(Buffer.compare(Buffer.from(await run3KsvxAfter.arrayBuffer()), run3.ksvxGz), 0);
          const wallAfterPrune3 = await (await pbApi("/v1/replays?limit=50")).json();
          assert.equal(wallAfterPrune3.total, 0);

          // 5) X-132 — `render_failed` replay (with partial unpublished web video/poster + valid .ksvx/.ksv + native client video)
          //    remains excluded from default gallery `/v1/replays`, but is readable via `/v1/replays/:id`,
          //    `/v1/replays?submissionId=...`, and `/v1/replays/:id/(ksvx|ksv|video_native)` while hiding unpublished web media!
          const subFail = "sub_20270101_73affb6fe862eacb";
          const failRun = await stageAndScoreTt(subFail, 75_000, "olympos_tas", "OLYMPOS");
          const claimFail = await (
            await pbApi("/v1/replays/queue/claim", {
              method: "POST",
              headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({ workerId: "planb-worker" }),
            })
          ).json();
          assert.equal(claimFail.job?.replayId, failRun.replayId, `[${mode}] new PB must be claimable before failing`);

          // Simulate interrupted web render (uploaded web MP4 + poster before HLS/smoothness failure) + native client MP4 upload
          const partialWebMp4 = Buffer.from("PARTIAL_UNPUBLISHED_WEB_MP4");
          const partialPoster = Buffer.from("PARTIAL_UNPUBLISHED_POSTER");
          const nativeMp4 = Buffer.from("NATIVE_CLIENT_LIVE_TA_MP4_BYTES");
          for (const [kind, buf, mime] of [
            ["video", partialWebMp4, "video/mp4"],
            ["poster", partialPoster, "image/jpeg"],
            ["video_native", nativeMp4, "video/mp4"],
          ]) {
            const upM = await pbApi(`/v1/replays/${failRun.replayId}/media/${kind}`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${pbPubSec}`,
                "Content-Type": mime,
                "X-Content-Sha256": crypto.createHash("sha256").update(buf).digest("hex"),
              },
              body: buf,
            });
            assert.equal(upM.status, 200, `[${mode}] media/${kind} upload failed`);
          }
          const nvRes = await pbApi(`/v1/replays/${failRun.replayId}/native-verify`, {
            method: "POST",
            headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              passed: true,
              summary: { mode: "ksvx_live_ta", clientFinishTimeMs: 75_000, finishDeltaMs: 0, maxCheckpointDistM: 0.00001 },
            }),
          });
          assert.equal(nvRes.status, 200);

          const markFailRes = await pbApi(`/v1/replays/queue/${failRun.replayId}/fail`, {
            method: "POST",
            headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
            body: JSON.stringify({ workerId: "planb-worker", reason: "Smoothness gate failed (duplicate frames 4.2%)" }),
          });
          assert.equal(markFailRes.status, 200);
          assert.equal((await markFailRes.json()).status, "render_failed");

          // Default video wall MUST still exclude render_failed
          const wallWithFail = await (await pbApi("/v1/replays?limit=50")).json();
          assert.equal(wallWithFail.total, 0, `[${mode}] default /v1/replays wall must exclude render_failed`);

          // GET /v1/replays/:id MUST succeed with status=render_failed, preserving team/native video while hiding unpublished web media
          const failDetailRes = await pbApi(`/v1/replays/${failRun.replayId}`);
          assert.equal(failDetailRes.status, 200, `[${mode}] GET /v1/replays/:id must allow render_failed`);
          const failDetailDoc = await failDetailRes.json();
          assert.equal(failDetailDoc.ok, true);
          assert.equal(failDetailDoc.status, "render_failed");
          assert.equal(failDetailDoc.replay.status, "render_failed");
          assert.equal(String(failDetailDoc.replay.team || "").toLowerCase(), "planbteam");
          assert.equal(failDetailDoc.replay.nativeVerified, true);
          assert.equal(failDetailDoc.replay.videoUrl, null, `[${mode}] unpublished web videoUrl must stay null on render_failed`);
          assert.equal(failDetailDoc.replay.posterUrl, null, `[${mode}] unpublished posterUrl must stay null on render_failed`);
          assert.equal(failDetailDoc.replay.hlsUrl, null, `[${mode}] unpublished hlsUrl must stay null on render_failed`);
          assert.ok(failDetailDoc.replay.videoNativeUrl && failDetailDoc.replay.videoNativeUrl.includes("video_native"));
          assert.ok(failDetailDoc.replay.ksvxUrl && failDetailDoc.replay.ksvxUrl.endsWith("/ksvx"));
          assert.ok(failDetailDoc.replay.ksvUrl && failDetailDoc.replay.ksvUrl.endsWith("/ksv"));

          // GET /v1/replays?submissionId=... MUST include render_failed tracks
          const failSubListDoc = await (await pbApi(`/v1/replays?submissionId=${subFail}&limit=50`)).json();
          assert.equal(failSubListDoc.total, 1, `[${mode}] submissionId replay query must include render_failed`);
          assert.equal(failSubListDoc.items[0].replayId, failRun.replayId);
          assert.equal(failSubListDoc.items[0].status, "render_failed");
          assert.equal(failSubListDoc.items[0].videoUrl, null);
          assert.ok(failSubListDoc.items[0].videoNativeUrl);

          // Early-readable binary routes (.ksvx, .ksv, video_native incl. Range 206 & HEAD) MUST succeed on render_failed
          const failKsvxRes = await pbApi(`/v1/replays/${failRun.replayId}/ksvx`);
          assert.equal(failKsvxRes.status, 200);
          assert.equal(Buffer.compare(Buffer.from(await failKsvxRes.arrayBuffer()), failRun.ksvxGz), 0);
          const failKsvHead = await pbApi(`/v1/replays/${failRun.replayId}/ksv`, { method: "HEAD" });
          assert.equal(failKsvHead.status, 200);
          assert.equal(Number(failKsvHead.headers.get("Content-Length")), failRun.ksvRaw.byteLength);
          const failNativeRange = await pbApi(`/v1/replays/${failRun.replayId}/video_native`, {
            headers: { Range: "bytes=0-5" },
          });
          assert.equal(failNativeRange.status, 206, `[${mode}] video_native Range GET must return 206 on render_failed`);
          assert.equal(Buffer.from(await failNativeRange.arrayBuffer()).toString("utf8"), "NATIVE");

          // Unpublished web media (/video, /poster) MUST still return 404 while status === render_failed
          assert.equal((await pbApi(`/v1/replays/${failRun.replayId}/video`)).status, 404);
          assert.equal((await pbApi(`/v1/replays/${failRun.replayId}/poster`)).status, 404);

          // 6) X-134 — Ops alert batch aggregation (multi-track render failure coalescing + native-verify batch alert + inline sub-2s Discord 429 retry)
          const dmPayloads = [];
          let injectOneShort429 = true;
          const dmMockFetch = async (input, init = {}) => {
            const u = typeof input === "string" ? input : input.url;
            if (u.endsWith("/users/@me/channels")) {
              return new Response(JSON.stringify({ id: "123456789012345678" }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (u.includes("/channels/123456789012345678/messages")) {
              if (injectOneShort429) {
                injectOneShort429 = false;
                return new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: 0.02 }), {
                  status: 429,
                  headers: { "Content-Type": "application/json", "Retry-After": "0.02" },
                });
              }
              dmPayloads.push(JSON.parse(String(init.body || "{}")));
              return new Response(JSON.stringify({ id: String(900000000000000000n + BigInt(dmPayloads.length)) }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            throw new Error(`Unexpected external fetch in X-134 test: ${u}`);
          };
          const pbDmEnv = {
            ...pbEnv,
            DISCORD_OPS_BOT_TOKEN: "x134_mock_discord_bot_token_0123456789",
            DISCORD_OPS_USER_ID: "987654321098765432",
          };
          const pbDmApi = (p, init = {}) =>
            handleArenaApiRequest(new Request(`https://api.arena.rekart.racing${p}`, init), pbDmEnv, null, dmMockFetch);

          // Stage & score a 3-track multi-track `popular_tt` submission
          const subBatch = "sub_20270102_x134batch000001";
          const batchMeta = {
            submissionId: subBatch,
            status: "running",
            privacyMode: "standard",
            payloadKind: "standard_zip",
            board: "popular_tt",
            team: "batchteam",
            teamDisplay: "BatchTeam",
            kartId: "whiteknightxun",
            engineId: "rekart_phys",
            runnerId: "planb-runner",
            phase: "phase0_prep",
            receivedAt: "2027-01-02T00:00:00.000Z",
          };
          if (pbDb) {
            const { upsertBlobAndSubmissionD1 } = await import("./src/storage/d1-repository.mjs");
            await upsertBlobAndSubmissionD1(pbDb, batchMeta, { nowMs: Date.now() });
          } else {
            await pbKv.put(`meta:${subBatch}`, JSON.stringify(batchMeta));
          }
          const batchTracks = ["abyss_R01", "beach_R04", "factory_R01"];
          const batchArtifacts = [];
          for (const tid of batchTracks) {
            const kRaw = Buffer.from(JSON.stringify({ schema: "ksvx", trackId: tid }));
            const kGz = zlib.gzipSync(kRaw);
            const sRaw = Buffer.from(`KSV_${tid}`);
            const uRes = await pbDmApi(`/v1/judge/submissions/${subBatch}/replays`, {
              method: "POST",
              headers: { Authorization: `Bearer ${pbJudgeSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                trackId: tid,
                ksvxGzipBase64: kGz.toString("base64"),
                ksvxGzipSha256: crypto.createHash("sha256").update(kGz).digest("hex"),
                ksvxSha256: crypto.createHash("sha256").update(kRaw).digest("hex"),
                ksvxBytes: kRaw.byteLength,
                ksvBase64: sRaw.toString("base64"),
                ksvSha256: crypto.createHash("sha256").update(sRaw).digest("hex"),
                finishTimeMs: 80_000,
                durationMs: 80_000,
                laps: 2,
                stepDtMs: 16,
                frameCount: 100,
              }),
            });
            assert.equal(uRes.status, 200);
            const uDoc = await uRes.json();
            batchArtifacts.push({
              replayId: uDoc.replayId,
              trackId: tid,
              finishTimeMs: 80_000,
              ksvxSha256: uDoc.ksvxSha256,
              ksvSha256: uDoc.ksvSha256,
              ksvBytes: sRaw.byteLength,
            });
          }
          const bScoreRes = await pbDmApi(`/v1/judge/submissions/${subBatch}/result`, {
            method: "POST",
            headers: { Authorization: `Bearer ${pbJudgeSec}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              runnerId: "planb-runner",
              passed: true,
              finishTimeMs: 240_000,
              tasTag: "AI",
              replayArtifacts: batchArtifacts,
            }),
          });
          assert.equal(bScoreRes.status, 200);
          const bScoreDoc = await bScoreRes.json();
          assert.equal(bScoreDoc.queuedReplays?.length, 3, `[${mode}] 3 multi-track PBs must enqueue`);

          // 6a) Fail track 1 -> sends 1 early-warning DM (surviving the injected 20ms Discord 429 inline retry!)
          const f1Res = await pbDmApi(`/v1/replays/queue/${batchArtifacts[0].replayId}/fail`, {
            method: "POST",
            headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
            body: JSON.stringify({ workerId: "planb-worker", reason: "Smoothness drop track 1" }),
          });
          assert.equal(f1Res.status, 200);
          assert.equal(dmPayloads.length, 1, `[${mode}] 1st failure must emit 1 early-warning DM after inline 429 retry`);
          assert.ok(dmPayloads[0].embeds[0].title.includes("REPLAY_RENDER_FAILED"));
          assert.ok(
            dmPayloads[0].embeds[0].fields.some((f) => f.name === "批次聚合提示" && f.value.includes("2")),
            `[${mode}] 1st failure DM must note 2 remaining tracks in queue`
          );

          // 6b) Fail track 2 while track 3 is still queued -> 0 intermediate DMs!
          const f2Res = await pbDmApi(`/v1/replays/queue/${batchArtifacts[1].replayId}/fail`, {
            method: "POST",
            headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
            body: JSON.stringify({ workerId: "planb-worker", reason: "Smoothness drop track 2" }),
          });
          assert.equal(f2Res.status, 200);
          assert.equal(dmPayloads.length, 1, `[${mode}] intermediate multi-track failure must be coalesced without sending a 2nd DM`);

          // 6c) Fail track 3 (draining subBatch queue) -> sends 1 consolidated batch summary DM!
          const f3Res = await pbDmApi(`/v1/replays/queue/${batchArtifacts[2].replayId}/fail`, {
            method: "POST",
            headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
            body: JSON.stringify({ workerId: "planb-worker", reason: "Smoothness drop track 3" }),
          });
          assert.equal(f3Res.status, 200);
          assert.equal(dmPayloads.length, 2, `[${mode}] draining multi-track queue must emit 1 final batch summary DM`);
          assert.ok(dmPayloads[1].embeds[0].title.includes("REPLAY_RENDER_BATCH_FAILED"));
          assert.ok(dmPayloads[1].embeds[0].title.includes("3/3"));

          // 6d) Batch native-client verification with `suppressAlert: true` + 1 final `/v1/replays/native-verify-batch-alert`
          for (const art of batchArtifacts) {
            const nvFailRes = await pbDmApi(`/v1/replays/${art.replayId}/native-verify`, {
              method: "POST",
              headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                passed: false,
                suppressAlert: true,
                reason: "Live trajectory diverged in native TimeAttackStage",
                summary: { mode: "ksvx_live_ta", maxCheckpointDistM: 214.5, preGoSettleMs: 3000 },
              }),
            });
            assert.equal(nvFailRes.status, 200);
            const nvFailDoc = await nvFailRes.json();
            assert.equal(nvFailDoc.alertSuppressed, true);
            assert.equal(nvFailDoc.nativeVerified, false);
          }
          assert.equal(dmPayloads.length, 2, `[${mode}] suppressAlert:true must fire 0 per-item DMs across 3 failures`);

          const batchAlertRes = await pbDmApi("/v1/replays/native-verify-batch-alert", {
            method: "POST",
            headers: { Authorization: `Bearer ${pbPubSec}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              batchId: `gha_batch_${mode}_001`,
              totalChecked: 20,
              failures: batchArtifacts.map((art) => ({
                replayId: art.replayId,
                trackId: art.trackId,
                board: "popular_tt",
                team: "BatchTeam",
                reason: "Live trajectory diverged in native TimeAttackStage",
                summary: { mode: "ksvx_live_ta", maxCheckpointDistM: 214.5 },
              })),
            }),
          });
          assert.equal(batchAlertRes.status, 200);
          assert.equal(dmPayloads.length, 3, `[${mode}] native-verify-batch-alert must emit 1 consolidated batch DM`);
          assert.ok(dmPayloads[2].embeds[0].title.includes("NATIVE_CLIENT_VERIFY_BATCH_FAILED"));
          assert.ok(dmPayloads[2].embeds[0].title.includes("3/20"));
        } finally {
          if (pbDb) await pbDb.close();
        }
      }
    }

    // Phase 1, Phase 2 & Phase 3 Cloudflare D1/R2 suites (shadow dual-write, D1_MODE primary cutover, R2 unification, ephemeral_locks & KV cleanup)
    const { runD1Phase1Tests } = await import("./test-d1-phase1.mjs");
    await runD1Phase1Tests();
    const { runD1Phase2Tests } = await import("./test-d1-phase2.mjs");
    await runD1Phase2Tests();
    const { runD1Phase3Tests } = await import("./test-d1-phase3.mjs");
    await runD1Phase3Tests();

    console.log("PASS arena/api (health + dual privacyModes & 24h batch schedule, Ed25519 attestation, 401/403 HMAC team auth, SHA-256 + SHA-384 CLI upload, dual-channel standard instant vs confidential 24h batch isolation + UTC+8 boundaries, 4 MiB JSON cap + 64 MiB binary/R2 presigned/R2 multipart/KV binary + TEE binary roundtrip, 10 boards + custom single_tt trackId + permanent battle retention, plaintext reject, 100-pt UTC+8 quota, purge, unified team slugs, Email OTP via Resend + Turnstile + anti-abuse + GitHub OAuth/Device Flow, confidential SEV-SNP judge channel & strict secret/queue/403 isolation across kv-json/kv-binary/r2 + attestation/publish + <50 KV ops + objective highlights outbox/Cron trilingual Discord & Warmup Strategy A + native unrestricted-frequency TAS rules + X-108 isolated media R2 replay queue/publish/Range 206 + per-interval 8ms/16ms/32ms AI ranking & battle pool decisionStepDtMs + portal session auth for My Submissions + public battle pool Stage 0 redaction + 8-car battle rating publish, highlights & no-new-model skip guard + legacy web-mirrored coordinateFrame compat + exact UTC+8 Cloudflare Cron daily repository_dispatch + zero-list idle replay queue polling + entrant appearance preferences + evergreen Broadcast Outro across TT & dual-pipeline Battle + Phase 1 D1 shadow dual-write & parity + Phase 2 D1_MODE primary cutover & KV fallback + Phase 3 R2 binary unification, D1 ephemeral_locks & legacy KV cleanup)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("FAIL arena/api:", err);
  process.exit(1);
});
