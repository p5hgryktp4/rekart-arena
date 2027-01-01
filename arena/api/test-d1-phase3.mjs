#!/usr/bin/env node
/*
 * ReKart Arena — Phase 3 R2 Binary Unification, D1 Ephemeral Locks & Legacy KV Cleanup Test Suite
 *
 * Verifies:
 *   1. Small JSON submission unification onto `ARENA_R2` (`POST /v1/submissions`, <= 4 MiB):
 *      - Both `standard` ZIPs (`standard/<id>/package.zip`) and `confidential` ciphertexts (`cipher/<id>/payload.bin`)
 *        write directly to `ARENA_R2` (`storageBackend: "r2"`) with ZERO `pkg_bin:*` / `cipher:*` KV writes
 *      - Bit-exact Judge `/package` & Confidential `/envelope` (+ `X-Envelope-Header-Base64` from D1 `blobs`)
 *      - Refcounted model reuse (`POST /v1/submissions/:id/enter`) & `DELETE` R2 cleanup + automatic KV fallback when R2 unbound
 *   2. Zero-KV (`ARENA_STORE = null`) Multipart Uploads (`upload_sessions`, `upload_parts`, `replay_mpu:*`):
 *      - Multi-part submission upload (`init -> concurrent PUT parts -> complete`) & abort with `ARENA_STORE = null`
 *      - Multi-part Replay 1080p60 MP4 upload (`init -> PUT parts -> complete -> publish -> HTTP 206 Range`) with `ARENA_STORE = null`
 *   3. Zero-KV (`ARENA_STORE = null`) Ephemeral Auth, Live Attestation, Distributed Cron Lock & GC (`ephemeral_locks`):
 *      - Email OTP: Resend 502 rollback, 60s cooldown `429`, wrong-attempt counter & 5-attempt lockout,
 *        and concurrent `/v1/auth/email/verify` single-use `DELETE ... RETURNING` race (`1 x 200`, `3 x 401`)
 *      - GitHub OAuth: single-use `oauth_state:*` & concurrent `/v1/auth/session` exchange race (`1 x 200`, `3 x 401`)
 *      - Live SEV-SNP hardware attestation publish & read from D1 `ephemeral_locks` with `ARENA_STORE = null`
 *      - Cron `daily_dispatch:*` distributed D1 lock: HTTP 502 release + 4-way concurrent Cron race (`1` dispatch, `3` `alreadySent`)
 *      - Automatic Cron `purgeExpiredEphemeralStateD1` GC of expired locks & upload sessions while preserving live attestation
 *   4. Legacy KV -> R2 Binary Migration (`POST /v1/admin/r2/migrate-kv-blobs`) & Fail-Safe KV Cleanup (`POST /v1/admin/kv/cleanup` + CLI):
 *      - Migrates `kv-binary` (`pkg_bin:*`, multi-chunk `cipher_bin:*` + `cipher_hdr:*`), `kv-json` (`cipher:*`), and `kv_replay` (`replay_blob:*`)
 *      - Enforces `dryRun: true` default, `confirm === "PURGE_LEGACY_KV"`, `D1_MODE === "d1_only"`, unknown-key preservation,
 *        and fail-safe protection of any unmigrated binary/replay/attestation keys before zero-KV (`ARENA_STORE = null`) cutover.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

import { createNodeSqliteD1Database } from "./src/storage/node-sqlite-d1.mjs";
import { runKvCleanupCli } from "./scripts/kv-cleanup-cli.mjs";
import {
  BINARY_UPLOAD_INIT_SCHEMA,
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  KV_CLEANUP_CONFIRM_PHRASE,
  R2_MULTIPART_CHUNK_BYTES,
  REPLAY_INDEX_KV_KEY,
  REPLAYS_SCHEMA,
  UPLOAD_REQUEST_SCHEMA,
  classifyLegacyKvKey,
  handleArenaApiRequest,
  handleArenaScheduledEvent,
  mintTeamApiToken,
} from "./worker.mjs";

const TEST_API_ORIGIN = ["https:", "", "api.arena.rekart.racing"].join("/");
const TEST_PORTAL_ORIGIN = ["https:", "", "arena.rekart.racing"].join("/");
const TEST_RESEND_URL = ["https:", "", "api.resend.com", "emails"].join("/");
const TEST_GH_TOKEN_URL = ["https:", "", "github.com", "login", "oauth", "access_token"].join("/");
const TEST_GH_USER_URL = ["https:", "", "api.github.com", "user"].join("/");
const TEST_GH_DISPATCH_REPO = "rekart-test/arena-ops";
const TEST_GH_DISPATCH_URL = [
  "https:",
  "",
  "api.github.com",
  "repos",
  TEST_GH_DISPATCH_REPO,
  "dispatches",
].join("/");

function createCountingMemoryKv() {
  const map = new Map();
  const putOpts = new Map();
  let ops = 0;
  return {
    _map: map,
    _putOpts: putOpts,
    resetOps() {
      ops = 0;
    },
    getOps() {
      return ops;
    },
    async get(k, type = "text") {
      ops += 1;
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
      ops += 1;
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
      ops += 1;
      map.delete(k);
      putOpts.delete(k);
    },
    async list({ prefix = "", limit = 1000, cursor = "" } = {}) {
      ops += 1;
      const pfx = String(prefix || "");
      const cap = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 1000)));
      const startIdx = cursor ? Math.max(0, Number(cursor) || 0) : 0;
      const matched = [];
      for (const key of map.keys()) {
        if (!pfx || key.startsWith(pfx)) matched.push({ name: key });
      }
      matched.sort((a, b) => a.name.localeCompare(b.name));
      const slice = matched.slice(startIdx, startIdx + cap);
      const nextIdx = startIdx + slice.length;
      const complete = nextIdx >= matched.length;
      return {
        keys: slice,
        list_complete: complete,
        ...(complete ? {} : { cursor: String(nextIdx) }),
      };
    },
  };
}

function createMultipartMemoryR2() {
  const objects = new Map();
  const multiparts = new Map();
  let seq = 0;

  function makeStream(bytes) {
    return new ReadableStream({
      start(controller) {
        const step = 512 * 1024;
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
      const copy = new Uint8Array(arr.byteLength);
      copy.set(arr);
      objects.set(key, {
        bytes: copy,
        httpMetadata: opts?.httpMetadata || null,
        customMetadata: opts?.customMetadata || null,
      });
      return { key, size: copy.byteLength };
    },
    async head(key) {
      const rec = objects.get(key);
      if (!rec) return null;
      return { key, size: rec.bytes.byteLength, checksums: {} };
    },
    async get(key, opts = {}) {
      const rec = objects.get(key);
      if (!rec) return null;
      let slice = rec.bytes;
      if (opts && opts.range && typeof opts.range === "object") {
        const off = Math.max(0, Number(opts.range.offset) || 0);
        const len =
          opts.range.length !== undefined
            ? Math.max(0, Number(opts.range.length) || 0)
            : rec.bytes.byteLength - off;
        slice = rec.bytes.subarray(off, Math.min(rec.bytes.byteLength, off + len));
      }
      return {
        key,
        size: slice.byteLength,
        httpMetadata: rec.httpMetadata || {},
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
    async createMultipartUpload(key, opts = {}) {
      const uploadId = `r2p3_mpu_${++seq}`;
      multiparts.set(uploadId, { key, parts: new Map(), httpMetadata: opts?.httpMetadata || null });
      return { key, uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      return {
        async uploadPart(partNumber, data) {
          const mp = multiparts.get(uploadId);
          if (!mp || mp.key !== key) throw new Error("R2 multipart session not found");
          const arr =
            data instanceof Uint8Array
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : ArrayBuffer.isView(data)
                  ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                  : new Uint8Array(0);
          const copy = new Uint8Array(arr.byteLength);
          copy.set(arr);
          const etag = `"${crypto.createHash("md5").update(copy).digest("hex")}"`;
          mp.parts.set(Number(partNumber), { bytes: copy, etag });
          return { partNumber: Number(partNumber), etag };
        },
        async complete(uploadedParts) {
          const mp = multiparts.get(uploadId);
          if (!mp || mp.key !== key) throw new Error("R2 multipart session not found");
          const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
          let total = 0;
          for (const p of sorted) {
            const stored = mp.parts.get(Number(p.partNumber));
            if (!stored || stored.etag !== p.etag) {
              throw new Error(`Missing or mismatched R2 part ${p.partNumber}`);
            }
            total += stored.bytes.byteLength;
          }
          const combined = new Uint8Array(total);
          let off = 0;
          for (const p of sorted) {
            const stored = mp.parts.get(Number(p.partNumber));
            combined.set(stored.bytes, off);
            off += stored.bytes.byteLength;
          }
          objects.set(key, { bytes: combined, httpMetadata: mp.httpMetadata || null });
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

function makeMockSnpReportBase64(launchMeasHex) {
  const buf = Buffer.alloc(1184, 0);
  const policyLo = 1 << 16; // smtAllowed=1, migrateDisabled=1, debugDisabled=1
  buf.writeUInt32LE(policyLo >>> 0, 8);
  Buffer.from(launchMeasHex, "hex").copy(buf, 144);
  return buf.toString("base64");
}

function makePhase3Env({
  kv = null,
  db = null,
  r2 = null,
  mediaR2 = null,
  d1Mode = "d1_only",
  enclaveMode = "gateway_prep",
}) {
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
    ARENA_DB: db,
    ARENA_R2: r2,
    ARENA_MEDIA_R2: mediaR2,
    D1_MODE: d1Mode,
    D1_SHADOW_SYNC_MODE: "await",
    __d1ShadowErrors: [],
    __kvMirrorErrors: [],
    SEASON_PHASE: "phase1_live",
    ENCLAVE_MODE: enclaveMode,
    ALLOW_PREP_CONFIDENTIAL: "1",
    ALLOW_PREP_BATTLE: "1",
    JUDGE_RUNNER_SECRET: "d1p3-judge-runner-secret-0123456789",
    CONFIDENTIAL_JUDGE_SECRET: "d1p3-conf-judge-secret-9876543210",
    REPLAY_PUBLISHER_SECRET: "d1p3-replay-publisher-secret-112233",
    TEE_PUBLIC_KEY_PEM: rsa.publicKey,
    TEE_MEASUREMENT_SHA256: "a".repeat(64),
    TEE_LAUNCH_MEASUREMENT_SHA384: "b".repeat(96),
    ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(ed.privateKey).toString("base64"),
    ATTESTATION_ROOT_PUBKEY_PEM: ed.publicKey,
    ATTESTATION_KEY_ID: "rekart-arena-d1-phase3-test-v1",
    API_TOKEN_SIGNING_SECRET: "d1p3-signing-secret-0123456789abcdef",
    API_ADMIN_TOKEN: "d1p3-admin-secret-token-9876543210",
    RESEND_API_KEY: "re_d1p3_test_key",
    EMAIL_FROM: "ReKart Arena <noreply@rekart.racing>",
    GITHUB_OAUTH_CLIENT_ID: "Ov23liPhase3Client",
    GITHUB_OAUTH_CLIENT_SECRET: "d1p3-gh-oauth-secret-0123456789",
    PORTAL_BASE_URL: TEST_PORTAL_ORIGIN,
    JUDGE_DISPATCH_REPO: TEST_GH_DISPATCH_REPO,
    GITHUB_DISPATCH_TOKEN: "ghp_d1p3_dispatch_token_123456",
  };
}

export async function runD1Phase3Tests({ silent = false } = {}) {
  // ---------------------------------------------------------------------------
  // 1. Direct R2 Small JSON Unification (`POST /v1/submissions`, <= 4 MiB)
  //    + Refcounted Model Reuse & Automatic KV Fallback When R2 Is Unbound
  // ---------------------------------------------------------------------------
  {
    const kv = createCountingMemoryKv();
    const db = await createNodeSqliteD1Database();
    const r2 = createMultipartMemoryR2();
    const env = makePhase3Env({ kv, db, r2, d1Mode: "d1_only" });
    const nowMs = Date.parse("2026-12-23T14:00:00+08:00");
    const teamToken = await mintTeamApiToken({
      team: "r2-unified-team",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(nowMs / 1000) + 7200,
    });
    const api = (pathname, init = {}) =>
      handleArenaApiRequest(new Request(`${TEST_API_ORIGIN}${pathname}`, init), env, nowMs);

    try {
      // 1a. Standard small ZIP -> direct `ARENA_R2` (`standard/<id>/package.zip`), 0 KV ops!
      const stdZip = Buffer.from("PK\x03\x04phase3-direct-r2-small-standard-package-payload");
      const stdSha = crypto.createHash("sha256").update(stdZip).digest("hex");

      kv.resetOps();
      const stdRes = await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${teamToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          trackId: "village_R01",
          team: "r2-unified-team",
          kartId: "demo_kart",
          packageBase64: stdZip.toString("base64"),
          packageSha256: stdSha,
        }),
      });
      assert.equal(stdRes.status, 201);
      const stdDoc = await stdRes.json();
      assert.equal(stdDoc.storageBackend, "r2");
      assert.equal(stdDoc.r2Key, `standard/${stdDoc.submissionId}/package.zip`);
      assert.equal(kv.getOps(), 0, "d1_only + ARENA_R2 standard small JSON upload must perform 0 KV ops");
      assert.equal(r2._objects.has(stdDoc.r2Key), true);

      // Judge `/package` streams exact bytes from R2
      const judgePkgRes = await api(`/v1/judge/submissions/${stdDoc.submissionId}/package`, {
        headers: { Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
      });
      assert.equal(judgePkgRes.status, 200);
      assert.equal(judgePkgRes.headers.get("x-storage-backend"), "r2");
      assert.equal(Buffer.compare(Buffer.from(await judgePkgRes.arrayBuffer()), stdZip), 0);

      // 1b. Confidential small TEE envelope -> direct `ARENA_R2` (`cipher/<id>/payload.bin`) + D1 `blobs.envelope_header_json`, 0 KV ops!
      const cipherBytes = crypto.randomBytes(2048);
      cipherBytes[0] = 0xde;
      cipherBytes[1] = 0xad;
      const cipherSha = crypto.createHash("sha256").update(cipherBytes).digest("hex");

      kv.resetOps();
      const confRes = await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${teamToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "confidential",
          board: "single_tt",
          trackId: "village_R01",
          team: "r2-unified-team",
          envelope: {
            schema: "rekart-tee-envelope/v1",
            measurementSha256: env.TEE_MEASUREMENT_SHA256,
            launchMeasurementSha384: env.TEE_LAUNCH_MEASUREMENT_SHA384,
            wrappedKeyBase64: Buffer.from("k".repeat(32)).toString("base64"),
            ivBase64: Buffer.alloc(12, 0x11).toString("base64"),
            authTagBase64: Buffer.alloc(16, 0x22).toString("base64"),
            ciphertextBase64: cipherBytes.toString("base64"),
            ciphertextSha256: cipherSha,
          },
        }),
      });
      assert.equal(confRes.status, 201);
      const confDoc = await confRes.json();
      assert.equal(confDoc.storageBackend, "r2");
      assert.equal(confDoc.r2Key, `cipher/${confDoc.submissionId}/payload.bin`);
      assert.equal(kv.getOps(), 0, "d1_only + ARENA_R2 confidential small JSON upload must perform 0 KV ops");
      assert.equal(kv._map.size, 0, "Zero cipher:* or cipher_hdr:* keys may be written to KV");
      assert.equal(r2._objects.has(confDoc.r2Key), true);

      // Confidential Judge `/envelope` streams raw binary from R2 + canonical header from D1 `blobs.envelope_header_json`
      const confDlRes = await api(`/v1/judge/confidential/submissions/${confDoc.submissionId}/envelope`, {
        headers: { Authorization: `Bearer ${env.CONFIDENTIAL_JUDGE_SECRET}` },
      });
      assert.equal(confDlRes.status, 200);
      assert.equal(confDlRes.headers.get("content-type"), "application/octet-stream");
      assert.equal(confDlRes.headers.get("x-storage-backend"), "r2");
      assert.equal(confDlRes.headers.get("x-ciphertext-sha256"), cipherSha);
      const hdrB64 = confDlRes.headers.get("x-envelope-header-base64");
      assert.ok(hdrB64, "X-Envelope-Header-Base64 must be served directly from D1 blobs.envelope_header_json");
      const decodedHdr = JSON.parse(Buffer.from(hdrB64, "base64").toString("utf8"));
      assert.equal(decodedHdr.schema, "rekart-tee-envelope/v1");
      assert.equal(decodedHdr.ciphertextSha256, cipherSha);
      assert.equal(Buffer.compare(Buffer.from(await confDlRes.arrayBuffer()), cipherBytes), 0);

      // 1c. Refcounted model reuse (`POST /v1/submissions/:id/enter`) & R2 deletion safety
      const reuseRes = await api(`/v1/submissions/${confDoc.submissionId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${teamToken}` },
        body: JSON.stringify({ board: "battle_single" }),
      });
      assert.equal(reuseRes.status, 201);
      const reuseDoc = await reuseRes.json();
      assert.equal(reuseDoc.blobId, confDoc.submissionId);

      // Deleting original keeps R2 object alive for `reuseDoc`
      const delOrig = await (
        await api(`/v1/submissions/${confDoc.submissionId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${teamToken}` },
        })
      ).json();
      assert.equal(delOrig.blobDeleted, false);
      assert.equal(r2._objects.has(confDoc.r2Key), true);
      assert.equal(
        (
          await api(`/v1/judge/confidential/submissions/${reuseDoc.submissionId}/envelope`, {
            headers: { Authorization: `Bearer ${env.CONFIDENTIAL_JUDGE_SECRET}` },
          })
        ).status,
        200
      );

      // Deleting last referencing submission deletes R2 object
      const delLast = await (
        await api(`/v1/submissions/${reuseDoc.submissionId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${teamToken}` },
        })
      ).json();
      assert.equal(delLast.blobDeleted, true);
      assert.equal(r2._objects.has(confDoc.r2Key), false);

      // 1d. Automatic fallback when `ARENA_R2` is unbound (`null`): uses `kv-binary` / `kv-json` seamlessly
      const noR2Env = { ...env, ARENA_R2: null };
      const fbStd = await (
        await handleArenaApiRequest(
          new Request(`${TEST_API_ORIGIN}/v1/submissions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${teamToken}` },
            body: JSON.stringify({
              schema: UPLOAD_REQUEST_SCHEMA,
              privacyMode: "standard",
              standardPrivacyAcknowledged: true,
              board: "single_tt",
              team: "r2-unified-team",
              packageBase64: stdZip.toString("base64"),
              packageSha256: stdSha,
            }),
          }),
          noR2Env,
          nowMs
        )
      ).json();
      assert.equal(fbStd.storageBackend, "kv-binary");
      assert.equal(kv._map.has(`pkg_bin:${fbStd.submissionId}:0`), true);
    } finally {
      await db.close();
    }
  }

  // ---------------------------------------------------------------------------
  // 2 & 3. Pure Zero-KV Runtime (`ARENA_STORE = null`, `D1_MODE = "d1_only"`):
  //        Multipart Submissions & Replays, Email OTP, GitHub OAuth,
  //        Live SEV-SNP Attestation, Distributed Cron Lock & Ephemeral GC
  // ---------------------------------------------------------------------------
  {
    const db = await createNodeSqliteD1Database();
    const r2 = createMultipartMemoryR2();
    const mediaR2 = createMultipartMemoryR2();
    const env = makePhase3Env({
      kv: null, // ZERO KV BINDING!
      db,
      r2,
      mediaR2,
      d1Mode: "d1_only",
      enclaveMode: "sev_snp_live",
    });
    let clockMs = Date.parse("2026-12-23T19:30:00+08:00");

    const sentEmails = [];
    let failResendOnce = false;
    let failGithubDispatchOnce = false;
    const githubDispatches = [];

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u === TEST_RESEND_URL) {
        if (failResendOnce) {
          failResendOnce = false;
          return new Response("Resend upstream error", { status: 502 });
        }
        const payload = JSON.parse(String(init.body || "{}"));
        sentEmails.push(payload);
        return new Response(JSON.stringify({ id: `re_msg_${sentEmails.length}` }), { status: 200 });
      }
      if (u === TEST_GH_TOKEN_URL) {
        const payload = JSON.parse(String(init.body || "{}"));
        if (payload.code === "gh_p3_code_01") {
          return new Response(JSON.stringify({ access_token: "gho_p3_token_01" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 400 });
      }
      if (u === TEST_GH_USER_URL) {
        return new Response(JSON.stringify({ id: 99887766, login: "zero-kv-pilot" }), { status: 200 });
      }
      if (u === TEST_GH_DISPATCH_URL) {
        if (failGithubDispatchOnce) {
          failGithubDispatchOnce = false;
          return new Response("GitHub 502", { status: 502 });
        }
        githubDispatches.push(JSON.parse(String(init.body || "{}")));
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected outbound fetch in Zero-KV Phase 3 test: ${u}`);
    };

    const api = (pathname, init = {}) =>
      handleArenaApiRequest(new Request(`${TEST_API_ORIGIN}${pathname}`, init), env, clockMs, mockFetch);

    try {
      // 3a. Health check in Zero-KV `sev_snp_live` before attestation publish
      const hBefore = await (await api("/v1/health")).json();
      assert.equal(hBefore.storageConnected, true);
      assert.equal(hBefore.kvConnected, false);
      assert.equal(hBefore.ephemeralBackend, "d1");
      assert.equal(hBefore.d1Mode, "d1_only");
      assert.equal(hBefore.r2Connected, true);
      assert.equal(hBefore.mediaR2Connected, true);
      assert.equal(hBefore.liveHardwareAttestationPublished, false);
      assert.equal(hBefore.confidentialChannelReady, false);

      const attBefore = await api("/v1/attestation?nonce=zero_kv_pre_pub");
      assert.equal(attBefore.status, 503);
      assert.equal((await attBefore.json()).code, "LIVE_ATTESTATION_NOT_PUBLISHED");

      // Publish live SEV-SNP hardware attestation directly to D1 `ephemeral_locks` (`ARENA_STORE = null`!)
      const liveMeas256 = env.TEE_MEASUREMENT_SHA256;
      const liveMeas384 = env.TEE_LAUNCH_MEASUREMENT_SHA384;
      const pubAttRes = await api("/v1/judge/confidential/attestation/publish", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.CONFIDENTIAL_JUDGE_SECRET}`,
        },
        body: JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: liveMeas256,
          launchMeasurementSha384: liveMeas384,
          publicKeyPem: env.TEE_PUBLIC_KEY_PEM,
          snpReportBase64: makeMockSnpReportBase64(liveMeas384),
          publishedAt: new Date(clockMs).toISOString(),
        }),
      });
      assert.equal(pubAttRes.status, 200);

      const hAfter = await (await api("/v1/health")).json();
      assert.equal(hAfter.liveHardwareAttestationPublished, true);
      assert.equal(hAfter.confidentialChannelReady, true);

      const attLiveRes = await api("/v1/attestation?nonce=zero_kv_live_nonce_01");
      assert.equal(attLiveRes.status, 200);
      const attLiveDoc = await attLiveRes.json();
      assert.equal(attLiveDoc.nonce, "zero_kv_live_nonce_01");
      assert.equal(attLiveDoc.measurementSha256, liveMeas256);
      assert.equal(attLiveDoc.launchMeasurementSha384, liveMeas384);

      // 3b. Email OTP in Zero-KV mode: Resend 502 rollback -> cooldown -> attempt counter -> concurrent single-use race!
      failResendOnce = true;
      const failedOtpStart = await api("/v1/auth/email/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.42" },
        body: JSON.stringify({ email: "Zero.Kv+test@gmail.com", locale: "zh" }),
      });
      assert.equal(failedOtpStart.status, 502);
      assert.equal((await failedOtpStart.json()).code, "EMAIL_SEND_FAILED");

      // Immediate retry MUST succeed (proving `otp_cd:*`, `otp_eh:*`, `otp_ip:*` rolled back on 502!)
      const okOtpStart = await api("/v1/auth/email/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.42" },
        body: JSON.stringify({ email: "Zero.Kv+test@gmail.com", locale: "zh" }),
      });
      assert.equal(okOtpStart.status, 200);
      assert.equal(sentEmails.length, 1);
      const otpCode = String(sentEmails[0].text || "").match(/\b(\d{6})\b/)[1];

      // Zero PII or plaintext OTP in D1 `ephemeral_locks`
      const lockRows = (await db.prepare("SELECT lock_key, payload_json FROM ephemeral_locks;").all()).results;
      for (const r of lockRows) {
        assert.equal(String(r.lock_key).toLowerCase().includes("zero"), false);
        assert.equal(String(r.payload_json).toLowerCase().includes("zero"), false);
        assert.equal(String(r.payload_json).includes(otpCode), false);
      }

      // Cooldown enforced within 60s
      const cdOtpRes = await api("/v1/auth/email/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.42" },
        body: JSON.stringify({ email: "zerokv@googlemail.com" }),
      });
      assert.equal(cdOtpRes.status, 429);
      assert.equal((await cdOtpRes.json()).code, "OTP_COOLDOWN");

      // 1 wrong attempt -> 401 OTP_INVALID (attemptsRemaining: 4)
      const wrongCode = otpCode === "123456" ? "654321" : "123456";
      const wrongOtpRes = await api("/v1/auth/email/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "zerokv@gmail.com", code: wrongCode }),
      });
      assert.equal(wrongOtpRes.status, 401);
      assert.equal((await wrongOtpRes.json()).attemptsRemaining, 4);

      // 4 concurrent `POST /v1/auth/email/verify` requests with the valid OTP -> strictly 1 x 200, 3 x 401!
      const parallelOtpVerify = await Promise.all(
        Array.from({ length: 4 }, () =>
          api("/v1/auth/email/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "zerokv@gmail.com", code: otpCode }),
          })
        )
      );
      const otpStatuses = parallelOtpVerify.map((r) => r.status).sort((a, b) => a - b);
      assert.deepEqual(
        otpStatuses,
        [200, 401, 401, 401],
        "Atomic D1 DELETE ... RETURNING must allow exact 1 OTP verification winner"
      );

      // 5 wrong attempts on a second email lock out with 429 OTP_TOO_MANY_ATTEMPTS
      await api("/v1/auth/email/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.43" },
        body: JSON.stringify({ email: "lockout-p3@example.org" }),
      });
      const otpCode2 = String(sentEmails[1].text || "").match(/\b(\d{6})\b/)[1];
      const bad2 = otpCode2 === "000000" ? "999999" : "000000";
      for (let i = 0; i < 4; i += 1) {
        assert.equal(
          (
            await api("/v1/auth/email/verify", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ email: "lockout-p3@example.org", code: bad2 }),
            })
          ).status,
          401
        );
      }
      const lock5 = await api("/v1/auth/email/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "lockout-p3@example.org", code: bad2 }),
      });
      assert.equal(lock5.status, 429);
      assert.equal((await lock5.json()).code, "OTP_TOO_MANY_ATTEMPTS");

      // 3c. GitHub OAuth Web Flow in Zero-KV mode: single-use `state` & concurrent `/v1/auth/session` race!
      const ghStartRes = await api(`/v1/auth/github/start?return_to=${encodeURIComponent(TEST_PORTAL_ORIGIN)}`);
      assert.equal(ghStartRes.status, 302);
      const ghState = new URL(ghStartRes.headers.get("Location")).searchParams.get("state");
      assert.ok(ghState);

      const ghCb1 = await api(`/v1/auth/github/callback?code=gh_p3_code_01&state=${encodeURIComponent(ghState)}`);
      assert.equal(ghCb1.status, 302);
      const cbUrl1 = new URL(ghCb1.headers.get("Location"));
      const authCode = cbUrl1.searchParams.get("auth_code");
      assert.ok(authCode);

      // Replaying the same OAuth `state` fails closed with `invalid_state`
      const ghCbReplay = await api(`/v1/auth/github/callback?code=gh_p3_code_01&state=${encodeURIComponent(ghState)}`);
      assert.equal(ghCbReplay.status, 302);
      assert.equal(new URL(ghCbReplay.headers.get("Location")).searchParams.get("auth_error"), "invalid_state");

      // 4 concurrent `POST /v1/auth/session` exchanges -> strictly 1 x 200, 3 x 401!
      const parallelOauthEx = await Promise.all(
        Array.from({ length: 4 }, () =>
          api("/v1/auth/session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: authCode }),
          })
        )
      );
      assert.deepEqual(
        parallelOauthEx.map((r) => r.status).sort((a, b) => a - b),
        [200, 401, 401, 401],
        "Atomic D1 DELETE ... RETURNING must allow exact 1 OAuth exchange winner"
      );
      const winningSess = await parallelOauthEx.find((r) => r.status === 200).json();

      // Register a team using the OAuth session in Zero-KV mode (`ARENA_STORE = null`)
      const regRes = await api("/v1/teams/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${winningSess.sessionToken}`,
        },
        body: JSON.stringify({ team: "ZeroKV-Racer", bio: "Pure D1+R2", rulesAccepted: true }),
      });
      assert.equal(regRes.status, 201);
      const { apiToken: zeroKvTeamToken } = await regRes.json();

      // 2a. Zero-KV Multi-Part Submission Upload (`10 MiB`, 2 parts via D1 `upload_sessions` + `upload_parts`) & Abort
      const bigZip = Buffer.alloc(R2_MULTIPART_CHUNK_BYTES + 256 * 1024, 0x52);
      bigZip[0] = 0x50;
      bigZip[1] = 0x4b;
      bigZip[2] = 0x03;
      bigZip[3] = 0x04;
      const bigZipSha = crypto.createHash("sha256").update(bigZip).digest("hex");

      const mpuInitRes = await api("/v1/submissions/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${zeroKvTeamToken}` },
        body: JSON.stringify({
          schema: BINARY_UPLOAD_INIT_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          trackId: "village_R01",
          team: "zerokv-racer",
          packageBytes: bigZip.byteLength,
          packageSha256: bigZipSha,
        }),
      });
      assert.equal(mpuInitRes.status, 201);
      const mpuInit = await mpuInitRes.json();
      assert.equal(mpuInit.uploadMode, "r2_multipart");
      assert.equal(mpuInit.partCount, 2);

      const part0 = bigZip.subarray(0, R2_MULTIPART_CHUNK_BYTES);
      const part1 = bigZip.subarray(R2_MULTIPART_CHUNK_BYTES);
      const [putP0, putP1] = await Promise.all([
        api(`/v1/submissions/uploads/${mpuInit.uploadId}/parts/0`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${zeroKvTeamToken}`,
            "Content-Type": "application/octet-stream",
            "X-Chunk-Sha256": crypto.createHash("sha256").update(part0).digest("hex"),
          },
          body: part0,
        }),
        api(`/v1/submissions/uploads/${mpuInit.uploadId}/parts/1`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${zeroKvTeamToken}`,
            "Content-Type": "application/octet-stream",
            "X-Chunk-Sha256": crypto.createHash("sha256").update(part1).digest("hex"),
          },
          body: part1,
        }),
      ]);
      assert.equal(putP0.status, 200);
      assert.equal(putP1.status, 200);

      const mpuCompRes = await api(`/v1/submissions/uploads/${mpuInit.uploadId}/complete`, {
        method: "POST",
        headers: { Authorization: `Bearer ${zeroKvTeamToken}` },
      });
      assert.equal(mpuCompRes.status, 201);
      const mpuComp = await mpuCompRes.json();
      assert.equal(mpuComp.storageBackend, "r2");
      assert.equal(
        Number(await db.prepare("SELECT COUNT(*) AS cnt FROM upload_sessions;").first("cnt")),
        0,
        "Completed D1 upload_session must be cleaned up"
      );
      assert.equal(
        Number(await db.prepare("SELECT COUNT(*) AS cnt FROM upload_parts;").first("cnt")),
        0,
        "Completed D1 upload_parts must be cleaned up"
      );

      // Test abort cleanup on a second multipart session
      const abortInit = await (
        await api("/v1/submissions/uploads", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${zeroKvTeamToken}` },
          body: JSON.stringify({
            schema: BINARY_UPLOAD_INIT_SCHEMA,
            privacyMode: "standard",
            standardPrivacyAcknowledged: true,
            board: "single_tt",
            team: "zerokv-racer",
            packageBytes: bigZip.byteLength,
            packageSha256: bigZipSha,
          }),
        })
      ).json();
      const abortDel = await api(`/v1/submissions/uploads/${abortInit.uploadId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${zeroKvTeamToken}` },
      });
      assert.equal(abortDel.status, 200);
      assert.equal(r2._multiparts.size, 0);

      // 2b. Zero-KV Replay Video Multipart Upload (`replay_mpu:*` in D1 `ephemeral_locks`) + HTTP 206 Range
      const ksvxGz = zlib.gzipSync(Buffer.from(JSON.stringify({ schema: "rekart-ksvx/v1", trackId: "village_R01" })));
      const stagedRpl = await (
        await api(`/v1/judge/submissions/${mpuComp.submissionId}/replays`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({
            trackId: "village_R01",
            finishTimeMs: 47_500,
            ksvxGzipBase64: ksvxGz.toString("base64"),
            ksvxGzipSha256: crypto.createHash("sha256").update(ksvxGz).digest("hex"),
          }),
        })
      ).json();
      assert.equal(stagedRpl.ok, true);

      const minPartBytes = 5 * 1024 * 1024;
      const mp4Part1 = Buffer.alloc(minPartBytes, 0x11);
      Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex").copy(mp4Part1, 0);
      const mp4Part2 = Buffer.alloc(512, 0x22);
      const fullMp4 = Buffer.concat([mp4Part1, mp4Part2]);
      const fullMp4Sha = crypto.createHash("sha256").update(fullMp4).digest("hex");

      const vidMpuInit = await (
        await api(`/v1/replays/${stagedRpl.replayId}/media/video/multipart/init`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
          },
          body: JSON.stringify({
            totalBytes: fullMp4.byteLength,
            sha256: fullMp4Sha,
            partSize: minPartBytes,
          }),
        })
      ).json();
      assert.equal(vidMpuInit.ok, true);
      assert.equal(vidMpuInit.partCount, 2);

      const vp1 = await (
        await api(
          `/v1/replays/${stagedRpl.replayId}/media/video/multipart/${encodeURIComponent(vidMpuInit.uploadId)}/part/1`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
              "Content-Type": "application/octet-stream",
            },
            body: mp4Part1,
          }
        )
      ).json();
      const vp2 = await (
        await api(
          `/v1/replays/${stagedRpl.replayId}/media/video/multipart/${encodeURIComponent(vidMpuInit.uploadId)}/part/2`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
              "Content-Type": "application/octet-stream",
            },
            body: mp4Part2,
          }
        )
      ).json();
      assert.equal(vp1.ok, true);
      assert.equal(vp2.ok, true);

      const vidMpuComp = await (
        await api(
          `/v1/replays/${stagedRpl.replayId}/media/video/multipart/${encodeURIComponent(vidMpuInit.uploadId)}/complete`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
            },
            body: JSON.stringify({
              parts: [
                { partNumber: 1, etag: vp1.etag },
                { partNumber: 2, etag: vp2.etag },
              ],
            }),
          }
        )
      ).json();
      assert.equal(vidMpuComp.ok, true);

      const pubRpl = await api("/v1/replays/publish", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
        },
        body: JSON.stringify({
          replayId: stagedRpl.replayId,
          submissionId: mpuComp.submissionId,
          board: "single_tt",
          trackId: "village_R01",
          team: "ZeroKV-Racer",
          finishTimeMs: 47_500,
        }),
      });
      assert.equal(pubRpl.status, 200);

      const rangeVideoRes = await api(`/v1/replays/${stagedRpl.replayId}/video`, {
        headers: { Range: "bytes=0-23" },
      });
      assert.equal(rangeVideoRes.status, 206);
      assert.equal((await rangeVideoRes.arrayBuffer()).byteLength, 24);

      // 3d. Cron Distributed Lock (`daily_dispatch:confidential:2026-12-23` at 20:00 UTC+8) & Ephemeral GC
      clockMs = Date.parse("2026-12-23T20:00:05+08:00");
      githubDispatches.length = 0;

      // First simulate HTTP 502 from GitHub dispatch -> lock MUST be released so next Cron tick succeeds!
      failGithubDispatchOnce = true;
      const cronFailedDispatch = await handleArenaScheduledEvent(env, clockMs, mockFetch);
      assert.deepEqual(cronFailedDispatch.dailyDispatches.dispatched, []);
      assert.deepEqual(cronFailedDispatch.dailyDispatches.failed, [{ id: "confidential", status: 502 }]);
      assert.equal(githubDispatches.length, 0);

      // Seed an expired ephemeral lock + an expired upload_session/upload_part to test Cron GC simultaneously
      await db
        .prepare(
          "INSERT INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms) VALUES ('otp:expired_gc_test', '{}', 0, ?1, ?1);"
        )
        .bind(clockMs - 10_000)
        .run();
      await db
        .prepare(
          `INSERT INTO upload_sessions (
             upload_id, submission_id, team_key, board, privacy_mode, upload_mode,
             part_count, chunk_size_bytes, payload_bytes, payload_sha256, cost_points,
             session_json, expires_at_ms, created_at_ms
           ) VALUES ('up_expired_gc', 'sub_expired_gc', 'zerokv-racer', 'single_tt', 'standard', 'r2_multipart', 1, 1024, 1024, 'aa', 1, '{}', ?1, ?1);`
        )
        .bind(clockMs - 10_000)
        .run();
      await db
        .prepare(
          "INSERT INTO upload_parts (upload_id, part_index, byte_length, sha256, uploaded_at_ms) VALUES ('up_expired_gc', 0, 1024, 'aa', ?1);"
        )
        .bind(clockMs - 10_000)
        .run();

      // Fire 4 concurrent Cron Workers at 20:00:05 UTC+8 -> strictly 1 GitHub dispatch!
      const parallelCrons = await Promise.all(
        Array.from({ length: 4 }, () => handleArenaScheduledEvent(env, clockMs, mockFetch))
      );
      assert.equal(
        githubDispatches.length,
        1,
        "Distributed D1 Cron lock must fire GitHub repository_dispatch strictly ONCE across 4 concurrent Cron workers"
      );
      assert.equal(githubDispatches[0].event_type, "daily_confidential_due");
      const dispatchedCount = parallelCrons.filter((c) =>
        c.dailyDispatches.dispatched.includes("confidential")
      ).length;
      const alreadySentCount = parallelCrons.filter((c) =>
        c.dailyDispatches.alreadySent.includes("confidential")
      ).length;
      assert.equal(dispatchedCount, 1);
      assert.equal(alreadySentCount, 3);

      // Confirm expired lock + upload_session + upload_parts were garbage-collected while live attestation survived!
      assert.equal(
        await db.prepare("SELECT lock_key FROM ephemeral_locks WHERE lock_key = 'otp:expired_gc_test';").first(),
        null
      );
      assert.equal(
        await db.prepare("SELECT upload_id FROM upload_sessions WHERE upload_id = 'up_expired_gc';").first(),
        null
      );
      assert.equal(
        await db.prepare("SELECT upload_id FROM upload_parts WHERE upload_id = 'up_expired_gc';").first(),
        null
      );
      const survivingAtt = await db
        .prepare("SELECT lock_key FROM ephemeral_locks WHERE lock_key = ?1;")
        .bind(CONFIDENTIAL_ACTIVE_ATTESTATION_KEY)
        .first();
      assert.ok(survivingAtt, "Non-expiring live hardware attestation snapshot must survive Cron ephemeral GC");
    } finally {
      await db.close();
    }
  }

  // ---------------------------------------------------------------------------
  // 4 & 5. Legacy KV -> R2 Binary Migration (`POST /v1/admin/r2/migrate-kv-blobs`)
  //        & Fail-Safe KV Legacy Cleanup (`POST /v1/admin/kv/cleanup` + CLI)
  //        -> Final Zero-KV (`ARENA_STORE = null`) Cutover Verification
  // ---------------------------------------------------------------------------
  {
    assert.equal(classifyLegacyKvKey("otp:abc").category, "ephemeral");
    assert.equal(classifyLegacyKvKey("daily_dispatch:battle:2026-12-23").category, "ephemeral");
    assert.equal(classifyLegacyKvKey("registry:teams:v1").category, "relational");
    assert.equal(classifyLegacyKvKey("lb:phase1_live:single_tt:village_R01").category, "relational");
    assert.deepEqual(classifyLegacyKvKey("pkg_bin:sub_20261220_std01:0"), {
      category: "binary_blobs",
      blobId: "sub_20261220_std01",
      replayId: null,
    });
    assert.deepEqual(classifyLegacyKvKey("cipher_hdr:sub_20261220_cbin01"), {
      category: "binary_blobs",
      blobId: "sub_20261220_cbin01",
      replayId: null,
    });
    assert.deepEqual(classifyLegacyKvKey("replay_blob:rpl_20261220_01:poster"), {
      category: "binary_blobs",
      blobId: null,
      replayId: "rpl_20261220_01",
      kvKey: "replay_blob:rpl_20261220_01:poster",
    });
    assert.equal(classifyLegacyKvKey(CONFIDENTIAL_ACTIVE_ATTESTATION_KEY).category, "attestation");
    assert.equal(classifyLegacyKvKey("custom:operator_note:v1").category, "unknown");

    const kv = createCountingMemoryKv();
    const db = await createNodeSqliteD1Database();
    const r2 = createMultipartMemoryR2();
    const mediaR2 = createMultipartMemoryR2();
    const env = makePhase3Env({ kv, db, r2, mediaR2, d1Mode: "d1_primary" });
    const nowMs = Date.parse("2026-12-23T21:00:00+08:00");
    const api = (pathname, init = {}) =>
      handleArenaApiRequest(new Request(`${TEST_API_ORIGIN}${pathname}`, init), env, nowMs);

    try {
      // Seed legacy pre-Phase-3 KV dataset:
      //  (A) Legacy `kv-binary` standard submission
      const legStdId = "sub_20261220_legstd01";
      const legStdBytes = Buffer.from("PK\x03\x04legacy-kv-binary-standard-zip-payload-001");
      const legStdSha = crypto.createHash("sha256").update(legStdBytes).digest("hex");
      await kv.put(`pkg_bin:${legStdId}:0`, legStdBytes);
      await kv.put(
        `meta:${legStdId}`,
        JSON.stringify({
          submissionId: legStdId,
          blobId: legStdId,
          team: "legacy-team",
          board: "single_tt",
          trackId: "village_R01",
          phase: "phase1_live",
          status: "scored",
          privacyMode: "standard",
          payloadKind: "standard_zip",
          storageBackend: "kv-binary",
          partCount: 1,
          packageBytes: legStdBytes.byteLength,
          packageSha256: legStdSha,
          receivedAt: "2026-12-20T10:00:00.000Z",
          evaluation: { passed: true, finishTimeMs: 51_200, tasTag: "AI", evaluatedAt: "2026-12-20T10:01:00.000Z" },
        })
      );

      //  (B) Legacy 2-chunk `kv-binary` confidential submission
      const legCbinId = "sub_20261220_legcbin1";
      const cbinPart0 = Buffer.from("legacy-confidential-binary-part-0-bytes-");
      const cbinPart1 = Buffer.from("legacy-confidential-binary-part-1-bytes!");
      const legCbinFull = Buffer.concat([cbinPart0, cbinPart1]);
      const legCbinSha = crypto.createHash("sha256").update(legCbinFull).digest("hex");
      const legCbinHdr = {
        schema: "rekart-tee-envelope/v1",
        measurementSha256: env.TEE_MEASUREMENT_SHA256,
        launchMeasurementSha384: env.TEE_LAUNCH_MEASUREMENT_SHA384,
        wrappedKeyBase64: Buffer.from("w".repeat(32)).toString("base64"),
        ivBase64: Buffer.alloc(12, 0x33).toString("base64"),
        authTagBase64: Buffer.alloc(16, 0x44).toString("base64"),
        ciphertextBytes: legCbinFull.byteLength,
        ciphertextSha256: legCbinSha,
      };
      await kv.put(`cipher_bin:${legCbinId}:0`, cbinPart0);
      await kv.put(`cipher_bin:${legCbinId}:1`, cbinPart1);
      await kv.put(`cipher_hdr:${legCbinId}`, JSON.stringify(legCbinHdr));
      await kv.put(
        `meta:${legCbinId}`,
        JSON.stringify({
          submissionId: legCbinId,
          blobId: legCbinId,
          team: "legacy-team",
          board: "battle_single",
          phase: "phase1_live",
          status: "scored",
          retentionPolicy: "permanent_until_purge",
          privacyMode: "confidential",
          payloadKind: "tee_ciphertext",
          storageBackend: "kv-binary",
          partCount: 2,
          ciphertextBytes: legCbinFull.byteLength,
          ciphertextSha256: legCbinSha,
          measurementSha256: env.TEE_MEASUREMENT_SHA256,
          launchMeasurementSha384: env.TEE_LAUNCH_MEASUREMENT_SHA384,
          envelopeSchema: "rekart-tee-envelope/v1",
          receivedAt: "2026-12-20T11:00:00.000Z",
          evaluation: { passed: true, finishTimeMs: 50_800, tasTag: "AI", evaluatedAt: "2026-12-20T11:05:00.000Z" },
        })
      );

      //  (C) Legacy `kv-json` confidential submission (`cipher:<id>:0`)
      const legCjsonId = "sub_20261220_legcjsn1";
      const legCjsonBytes = Buffer.from("legacy-confidential-json-envelope-ciphertext");
      const legCjsonSha = crypto.createHash("sha256").update(legCjsonBytes).digest("hex");
      const legCjsonEnvelope = {
        schema: "rekart-tee-envelope/v1",
        measurementSha256: env.TEE_MEASUREMENT_SHA256,
        launchMeasurementSha384: env.TEE_LAUNCH_MEASUREMENT_SHA384,
        wrappedKeyBase64: Buffer.from("j".repeat(32)).toString("base64"),
        ivBase64: Buffer.alloc(12, 0x55).toString("base64"),
        authTagBase64: Buffer.alloc(16, 0x66).toString("base64"),
        ciphertextBase64: legCjsonBytes.toString("base64"),
        ciphertextBytes: legCjsonBytes.byteLength,
        ciphertextSha256: legCjsonSha,
      };
      await kv.put(`cipher:${legCjsonId}:0`, JSON.stringify(legCjsonEnvelope));
      await kv.put(
        `meta:${legCjsonId}`,
        JSON.stringify({
          submissionId: legCjsonId,
          blobId: legCjsonId,
          team: "legacy-team",
          board: "classic_tt",
          phase: "phase1_live",
          status: "scored",
          privacyMode: "confidential",
          payloadKind: "tee_ciphertext",
          storageBackend: "kv-json",
          cipherChunks: 1,
          ciphertextBytes: legCjsonBytes.byteLength,
          ciphertextSha256: legCjsonSha,
          measurementSha256: env.TEE_MEASUREMENT_SHA256,
          launchMeasurementSha384: env.TEE_LAUNCH_MEASUREMENT_SHA384,
          envelopeSchema: "rekart-tee-envelope/v1",
          receivedAt: "2026-12-20T12:00:00.000Z",
          evaluation: { passed: true, finishTimeMs: 245_000, tasTag: "AI", evaluatedAt: "2026-12-20T12:05:00.000Z" },
        })
      );
      await kv.put("team_subs:legacy-team", JSON.stringify([legStdId, legCbinId, legCjsonId]));

      //  (D) Legacy `kv_replay` replay assets (`replay_blob:*`)
      const legRplId = "rpl_20261220_legacy01";
      const legKsvxGz = zlib.gzipSync(Buffer.from(JSON.stringify({ schema: "rekart-ksvx/v1", trackId: "village_R01" })));
      const legPosterJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);
      const ksvxKvKey = `replay_blob:${legRplId}:ksvx`;
      const posterKvKey = `replay_blob:${legRplId}:poster`;
      await kv.put(ksvxKvKey, legKsvxGz);
      await kv.put(posterKvKey, legPosterJpg);
      const legReplayMeta = {
        replayId: legRplId,
        submissionId: legStdId,
        board: "single_tt",
        trackId: "village_R01",
        team: "legacy-team",
        kartId: "demo_kart",
        engineId: "rekart_phys",
        tasTag: "AI",
        finishTimeMs: 51_200,
        status: "ready",
        recordedAt: "2026-12-20T10:02:00.000Z",
        ksvxAsset: {
          storageBackend: "kv_replay",
          kvKey: ksvxKvKey,
          r2Key: null,
          bytes: legKsvxGz.byteLength,
          sha256: crypto.createHash("sha256").update(legKsvxGz).digest("hex"),
          gzipped: true,
        },
        posterAsset: {
          storageBackend: "kv_replay",
          kvKey: posterKvKey,
          r2Key: null,
          bytes: legPosterJpg.byteLength,
          sha256: crypto.createHash("sha256").update(legPosterJpg).digest("hex"),
        },
      };
      await kv.put(`replay_meta:${legRplId}`, JSON.stringify(legReplayMeta));
      await kv.put(
        REPLAY_INDEX_KV_KEY,
        JSON.stringify({
          schema: REPLAYS_SCHEMA,
          updatedAt: "2026-12-20T10:02:00.000Z",
          items: [legReplayMeta],
        })
      );

      //  (E) Legacy ephemeral keys, attestation snapshot, and a custom unknown operator key
      await kv.put("otp:legacy_hash", JSON.stringify({ codeHash: "00", expiresAt: 1 }));
      await kv.put("oauth_state:legacy_state", JSON.stringify({ returnTo: TEST_PORTAL_ORIGIN }));
      await kv.put("daily_dispatch:confidential:2026-12-22", JSON.stringify({ ok: true }));
      await kv.put(
        CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
        JSON.stringify({
          platform: "amd-sev-snp",
          measurementSha256: env.TEE_MEASUREMENT_SHA256,
          launchMeasurementSha384: env.TEE_LAUNCH_MEASUREMENT_SHA384,
          publicKeyPem: env.TEE_PUBLIC_KEY_PEM,
          snpReportBase64: makeMockSnpReportBase64(env.TEE_LAUNCH_MEASUREMENT_SHA384),
          publishedAt: "2026-12-20T09:00:00.000Z",
        })
      );
      await kv.put("custom:operator_note:v1", "keep-me-untouched");

      // Backfill KV -> D1 (including `CONFIDENTIAL_ACTIVE_ATTESTATION_KEY` -> D1 `ephemeral_locks`)
      const bfRes = await api("/v1/admin/d1/backfill", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
      });
      assert.equal(bfRes.status, 200);
      const bfDoc = await bfRes.json();
      assert.equal(bfDoc.counts.submissions, 3);
      assert.equal(bfDoc.counts.attestation, 1);

      // 5a. Dry-run KV audit (`POST /v1/admin/kv/cleanup` defaults to `dryRun: true`)
      const totalKeysBefore = kv._map.size;
      const auditRes = await api("/v1/admin/kv/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
        body: JSON.stringify({}),
      });
      assert.equal(auditRes.status, 200);
      const auditDoc = await auditRes.json();
      assert.equal(auditDoc.dryRun, true);
      assert.equal(auditDoc.deletedCount, 0);
      assert.equal(kv._map.size, totalKeysBefore, "dryRun audit must never delete any KV keys");
      assert.equal(auditDoc.byCategory.ephemeral, 3);
      assert.equal(auditDoc.byCategory.binary_blobs, 7); // 1 pkg_bin + 2 cipher_bin + 1 cipher_hdr + 1 cipher + 2 replay_blob
      assert.equal(auditDoc.byCategory.attestation, 1);
      assert.equal(auditDoc.byCategory.unknown, 1);
      assert.equal(
        auditDoc.protectedCount,
        7,
        "All 7 unmigrated binary/replay KV keys MUST be fail-safe protected prior to R2 migration!"
      );

      // 5b. Fail-safe guard checks on destructive `dryRun: false`
      const noConfirmRes = await api("/v1/admin/kv/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
        body: JSON.stringify({ dryRun: false }),
      });
      assert.equal(noConfirmRes.status, 400);
      assert.equal((await noConfirmRes.json()).code, "CONFIRMATION_REQUIRED");

      // Refuses destructive cleanup while `D1_MODE === "d1_primary"` (without `force: true`)
      const notD1OnlyRes = await api("/v1/admin/kv/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
        body: JSON.stringify({ dryRun: false, confirm: KV_CLEANUP_CONFIRM_PHRASE }),
      });
      assert.equal(notD1OnlyRes.status, 409);
      assert.equal((await notD1OnlyRes.json()).code, "D1_ONLY_MODE_REQUIRED");
      assert.equal(kv._map.size, totalKeysBefore);

      // Switch to `D1_MODE = "d1_only"` and attempt cleanup BEFORE R2 migration:
      // ephemeral/relational/attestation keys are purged, while ALL 7 unmigrated binary_blobs + 1 unknown key survive!
      env.D1_MODE = "d1_only";
      const partialCleanDoc = await (
        await api("/v1/admin/kv/cleanup", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
          body: JSON.stringify({ dryRun: false, confirm: KV_CLEANUP_CONFIRM_PHRASE }),
        })
      ).json();
      assert.equal(partialCleanDoc.ok, true);
      assert.equal(partialCleanDoc.protectedCount, 7, "Unmigrated KV binary blobs must NEVER be deleted!");
      assert.equal(kv._map.size, 8); // 7 protected binary blobs + 1 unknown key
      assert.equal(kv._map.has(`pkg_bin:${legStdId}:0`), true);
      assert.equal(kv._map.has(`cipher_bin:${legCbinId}:0`), true);
      assert.equal(kv._map.has(`cipher:${legCjsonId}:0`), true);
      assert.equal(kv._map.has(ksvxKvKey), true);
      assert.equal(kv._map.has("custom:operator_note:v1"), true);

      // 5c. Run Operator CLI (`scripts/kv-cleanup-cli.mjs`) with `--migrate-r2 --apply --confirm PURGE_LEGACY_KV`!
      const cliOut = [];
      const cliErr = [];
      const cliFetch = (url, init = {}) => handleArenaApiRequest(new Request(url, init), env, nowMs);

      // CLI safety check: `--apply` without `--confirm` exits with code 2
      const badCli = await runKvCleanupCli(["--endpoint", TEST_API_ORIGIN, "--admin-token", env.API_ADMIN_TOKEN, "--apply"], {
        fetchImpl: cliFetch,
        stdout: (l) => cliOut.push(l),
        stderr: (l) => cliErr.push(l),
      });
      assert.equal(badCli.exitCode, 2);

      cliOut.length = 0;
      cliErr.length = 0;
      const okCli = await runKvCleanupCli(
        [
          "--endpoint",
          TEST_API_ORIGIN,
          "--admin-token",
          env.API_ADMIN_TOKEN,
          "--migrate-r2",
          "--apply",
          "--confirm",
          KV_CLEANUP_CONFIRM_PHRASE,
          "--batch-size",
          "4",
          "--json",
        ],
        {
          fetchImpl: cliFetch,
          stdout: (l) => cliOut.push(l),
          stderr: (l) => cliErr.push(l),
        }
      );
      assert.equal(okCli.exitCode, 0, `CLI failed: ${cliErr.join("\n")}`);
      assert.equal(okCli.result.migratedSubmissionBlobs, 3);
      assert.equal(okCli.result.migratedReplayAssets, 2);
      assert.equal(okCli.result.totalDeletedKvKeys, 7);
      assert.equal(kv._map.size, 1, "Only the 1 unknown key may remain in KV after full migration & cleanup");
      assert.equal(kv._map.get("custom:operator_note:v1"), "keep-me-untouched");

      // 5d. Decommission KV completely (`env.ARENA_STORE = null`) and verify bit-exact downloads from pure D1 + R2!
      env.ARENA_STORE = null;

      // Migrated standard ZIP
      const migStdRes = await api(`/v1/judge/submissions/${legStdId}/package`, {
        headers: { Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
      });
      assert.equal(migStdRes.status, 200);
      assert.equal(migStdRes.headers.get("x-storage-backend"), "r2");
      assert.equal(Buffer.compare(Buffer.from(await migStdRes.arrayBuffer()), legStdBytes), 0);

      // Migrated 2-part `kv-binary` confidential ciphertext + header
      const migCbinRes = await api(`/v1/judge/confidential/submissions/${legCbinId}/envelope`, {
        headers: { Authorization: `Bearer ${env.CONFIDENTIAL_JUDGE_SECRET}` },
      });
      assert.equal(migCbinRes.status, 200);
      assert.equal(migCbinRes.headers.get("x-storage-backend"), "r2");
      assert.equal(Buffer.compare(Buffer.from(await migCbinRes.arrayBuffer()), legCbinFull), 0);
      const migCbinHdr = JSON.parse(
        Buffer.from(migCbinRes.headers.get("x-envelope-header-base64"), "base64").toString("utf8")
      );
      assert.equal(migCbinHdr.ciphertextSha256, legCbinSha);

      // Migrated `kv-json` confidential envelope -> converted cleanly to binary R2 object + canonical D1 header!
      const migCjsonRes = await api(`/v1/judge/confidential/submissions/${legCjsonId}/envelope`, {
        headers: { Authorization: `Bearer ${env.CONFIDENTIAL_JUDGE_SECRET}` },
      });
      assert.equal(migCjsonRes.status, 200);
      assert.equal(migCjsonRes.headers.get("content-type"), "application/octet-stream");
      assert.equal(migCjsonRes.headers.get("x-storage-backend"), "r2");
      assert.equal(Buffer.compare(Buffer.from(await migCjsonRes.arrayBuffer()), legCjsonBytes), 0);
      const migCjsonHdr = JSON.parse(
        Buffer.from(migCjsonRes.headers.get("x-envelope-header-base64"), "base64").toString("utf8")
      );
      assert.equal(migCjsonHdr.ciphertextSha256, legCjsonSha);

      // Migrated public replay `.ksvx` & `.jpg` poster served directly from `ARENA_MEDIA_R2` with `ARENA_STORE = null`!
      const migPosterRes = await api(`/v1/replays/${legRplId}/poster`);
      assert.equal(migPosterRes.status, 200);
      assert.equal(Buffer.compare(Buffer.from(await migPosterRes.arrayBuffer()), legPosterJpg), 0);

      const migKsvxRes = await api(`/v1/replays/queue/${legRplId}/source`, {
        headers: { Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
      });
      assert.equal(migKsvxRes.status, 200);
      assert.equal(Buffer.compare(Buffer.from(await migKsvxRes.arrayBuffer()), legKsvxGz), 0);

      // Zero-KV D1 `includeBattleStorage=1` audit + `DELETE /v1/replays/:id` R2 & D1 cleanup
      const batStatRes = await api("/v1/replays/queue/status?includeBattleStorage=1", {
        headers: { Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
      });
      assert.equal(batStatRes.status, 200);
      const batStatDoc = await batStatRes.json();
      assert.ok(batStatDoc.battleStorage && Array.isArray(batStatDoc.battleStorage.d1BattleReplays));
      assert.ok(Array.isArray(batStatDoc.battleStorage.r2BattleObjects));

      const delZeroKvRes = await api(`/v1/replays/${encodeURIComponent(legRplId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
      });
      assert.equal(delZeroKvRes.status, 200);
      const delZeroKvDoc = await delZeroKvRes.json();
      assert.equal(delZeroKvDoc.ok, true);
      assert.equal(delZeroKvDoc.deletedD1, true);
      assert.ok(delZeroKvDoc.deletedR2Count >= 2);
      const getAfterDel = await api(`/v1/replays/${encodeURIComponent(legRplId)}`);
      assert.equal(getAfterDel.status, 404);

      // 5e. Fail-safe Admin Submission Re-Queue (`POST /v1/admin/submissions/:id/requeue`) in pure D1 + R2 (`ARENA_STORE = null`):
      //   - Rejects unauthenticated requests (401)
      //   - Rejects scored submissions without `allowRescore: true` (409 `SUBMISSION_ALREADY_SCORED`)
      //   - Allows `allowRescore: true` on scored standard R2 submission, resets attempts/eval, re-claims & re-scores cleanly
      //   - Rejects missing R2 package blobs fail-closed (`409 PACKAGE_BLOB_MISSING`) without corrupting submission row
      //   - Rejects confidential submissions pinned to retired TEE digest (`409 CONFIDENTIAL_MEASUREMENT_PINNED`)
      const unauthRq = await api(`/v1/admin/submissions/${legStdId}/requeue`, { method: "POST" });
      assert.equal(unauthRq.status, 401);

      const scoredNoFlagRq = await api(`/v1/admin/submissions/${legStdId}/requeue`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(scoredNoFlagRq.status, 409);
      assert.equal((await scoredNoFlagRq.json()).code, "SUBMISSION_ALREADY_SCORED");

      const okRqRes = await api(`/v1/admin/submissions/${legStdId}/requeue`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ allowRescore: true, dispatchJudge: false, reason: "warp_config_pack_fix" }),
      });
      assert.equal(okRqRes.status, 200);
      const okRqDoc = await okRqRes.json();
      assert.equal(okRqDoc.ok, true);
      assert.equal(okRqDoc.previousStatus, "scored");
      assert.equal(okRqDoc.status, "queued_standard_instant");
      assert.equal(okRqDoc.requeueCount, 1);

      const claimRqRes = await api("/v1/judge/claim", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}`, "Content-Type": "application/json" },
        body: JSON.stringify({ runnerId: "requeue-verify-runner" }),
      });
      assert.equal(claimRqRes.status, 200);
      const claimRqDoc = await claimRqRes.json();
      assert.equal(claimRqDoc.job && claimRqDoc.job.submissionId, legStdId);
      assert.equal(claimRqDoc.job.attempts, 1);

      const rescoreRes = await api(`/v1/judge/submissions/${legStdId}/result`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 78368,
          tasTag: "TAS",
          runnerId: "requeue-verify-runner",
          trackResults: [{ trackId: "village_R01", finished: true, finishTimeMs: 78368 }],
        }),
      });
      assert.equal(rescoreRes.status, 200);

      // Confidential submission pinned to retired measurement must fail-closed with 409 CONFIDENTIAL_MEASUREMENT_PINNED
      await db
        .prepare(
          `INSERT OR REPLACE INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms)
           VALUES ('confidential:active_attestation', ?1, 1, 9999999999999, ?2);`
        )
        .bind(JSON.stringify({ measurementSha256: "f".repeat(64) }), Date.now())
        .run();
      await db
        .prepare("UPDATE blobs SET envelope_header_json = ?1 WHERE blob_id = ?2;")
        .bind(
          JSON.stringify({ ciphertextSha256: legCbinSha, allowedMeasurementSha256: "a".repeat(64) }),
          legCbinId
        )
        .run();
      const pinnedConfRq = await api(`/v1/admin/submissions/${legCbinId}/requeue`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ allowRescore: true }),
      });
      assert.equal(pinnedConfRq.status, 409);
      assert.equal((await pinnedConfRq.json()).code, "CONFIDENTIAL_MEASUREMENT_PINNED");

      // Missing R2 blob must fail-closed with 409 PACKAGE_BLOB_MISSING
      const stdBlobRow = await db.prepare("SELECT r2_key FROM blobs WHERE blob_id = ?1;").bind(legStdId).first();
      assert.ok(stdBlobRow && stdBlobRow.r2_key);
      await r2.delete(stdBlobRow.r2_key);
      const missingBlobRq = await api(`/v1/admin/submissions/${legStdId}/requeue`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ allowRescore: true }),
      });
      assert.equal(missingBlobRq.status, 409);
      assert.equal((await missingBlobRq.json()).code, "PACKAGE_BLOB_MISSING");

      // 5f. Idempotent Single-Track Highlight Reconciliation (`POST /v1/admin/notifications/reconcile-single-tt`):
      //     Backfills missing `first_benchmark` highlights in chronological order & delivers to Discord once.
      await db
        .prepare(
          `INSERT INTO leaderboard_entries (
             phase, board, track_id, entry_key, team_key, team_display,
             tas_tag, decision_step_dt_ms, submission_id, kart_id,
             finish_time_ms, replay_id, has_ksv, replay_count, evaluated_at, updated_at_ms, entry_json
           ) VALUES
             ('phase1_live', 'single_tt', 'maple_R03', 'blacklotuslab:TAS', 'blacklotuslab', 'BlackLotusLab', 'TAS', NULL, 'sub_20270101_f6927a20fe9b0164', 'plasmav1', 99712, 'rpl_20270101_f6927a20fe9b0164_maple_R03', 1, 1, '2027-01-01T01:37:11.392Z', 1798767431392, '{"teamKey":"blacklotuslab","team":"BlackLotusLab","finishTimeMs":99712,"tasTag":"TAS","kartId":"plasmav1","replayId":"rpl_20270101_f6927a20fe9b0164_maple_R03","hasKsv":true,"replayCount":1,"evaluatedAt":"2027-01-01T01:37:11.392Z"}'),
             ('phase1_live', 'single_tt', 'abyss_R01', 'blacklotuslab:TAS', 'blacklotuslab', 'BlackLotusLab', 'TAS', NULL, 'sub_20270101_3a7dd4535a63f7f0', 'plasmav1', 78368, 'rpl_20270101_3a7dd4535a63f7f0_abyss_R01', 1, 1, '2027-01-01T04:04:09.371Z', 1798776249371, '{"teamKey":"blacklotuslab","team":"BlackLotusLab","finishTimeMs":78368,"tasTag":"TAS","kartId":"plasmav1","replayId":"rpl_20270101_3a7dd4535a63f7f0_abyss_R01","hasKsv":true,"replayCount":1,"evaluatedAt":"2027-01-01T04:04:09.371Z"}');`
        )
        .run();
      // Also seed 1 legacy highlight row WITHOUT replayId to verify silent hydration (0 extra Discord pushes)
      await db
        .prepare(
          `INSERT INTO highlights (
             event_id, phase, board, track_id, kind, team_key, team_display, tas_tag, evaluated_at, evaluated_at_ms, payload_json
           ) VALUES (
             'hl_legacy_no_rid', 'phase1_live', 'single_tt', 'maple_R03', 'first_benchmark', 'blacklotuslab', 'BlackLotusLab', 'TAS',
             '2027-01-01T01:37:11.392Z', 1798767431392,
             '{"id":"hl_legacy_no_rid","phase":"phase1_live","kind":"first_benchmark","board":"single_tt","portalBoard":"tt_single","trackId":"maple_R03","team":"BlackLotusLab","tasTag":"TAS","kartId":"plasmav1","rank":1,"tier":"challenger","totalEntries":1,"evaluatedAt":"2027-01-01T01:37:11.392Z","finishTimeMs":99712}'
           );`
        )
        .run();
      const discordReconcileDeliveries = [];
      env.SEASON_PHASE = "phase1_live";
      env.DISCORD_WEBHOOK_URL = "https://discord.com/api/webhooks/1234567890/test_single_tt_reconcile_token";
      const recSingle1 = await handleArenaApiRequest(
        new Request(`${TEST_API_ORIGIN}/v1/admin/notifications/reconcile-single-tt`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ trackIds: ["abyss_R01", "maple_R03"], flush: true }),
        }),
        env,
        Date.parse("2027-01-01T04:30:00.000Z"),
        async (url, init) => {
          discordReconcileDeliveries.push({ url, payload: JSON.parse(init.body) });
          return new Response(null, { status: 204 });
        }
      );
      assert.equal(recSingle1.status, 200);
      const recSingleDoc1 = await recSingle1.json();
      assert.equal(recSingleDoc1.backfilledCount, 1, "Only abyss_R01 was missing; maple_R03 was silently hydrated");
      assert.equal(recSingleDoc1.hydratedReplayCount, 1, "Legacy maple_R03 highlight hydrated with replayId silently");
      assert.equal(recSingleDoc1.flush.sent, 1, "Hydrated legacy row must NEVER re-trigger Discord push");
      assert.equal(discordReconcileDeliveries.length, 1);
      const abyssEmbed = discordReconcileDeliveries[0].payload.embeds[0];
      assert.ok(abyssEmbed.url.includes("track=abyss_R01"));
      const abyssReplayField = abyssEmbed.fields.find((f) => f.name.includes("回放"));
      assert.ok(
        abyssReplayField &&
          abyssReplayField.value.includes("id=rpl_20270101_3a7dd4535a63f7f0_abyss_R01") &&
          abyssReplayField.value.includes("/rpl_20270101_3a7dd4535a63f7f0_abyss_R01/ksvx") &&
          abyssReplayField.value.includes("/rpl_20270101_3a7dd4535a63f7f0_abyss_R01/ksv")
      );
      const hlListAfterHydrate = await (await api("/v1/highlights?limit=10")).json();
      const hydratedMaple = hlListAfterHydrate.items.find((it) => it.trackId === "maple_R03");
      assert.equal(hydratedMaple && hydratedMaple.replayId, "rpl_20270101_f6927a20fe9b0164_maple_R03");

      // Second call is strictly idempotent (0 backfilled, 0 re-sent)
      const recSingle2 = await handleArenaApiRequest(
        new Request(`${TEST_API_ORIGIN}/v1/admin/notifications/reconcile-single-tt`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ trackIds: ["abyss_R01", "maple_R03"], flush: true }),
        }),
        env,
        Date.parse("2027-01-01T04:31:00.000Z"),
        async () => new Response(null, { status: 204 })
      );
      const recSingleDoc2 = await recSingle2.json();
      assert.equal(recSingleDoc2.backfilledCount, 0);
      assert.equal(recSingleDoc2.flush.sent, 0);

      // 8. Pinned `pendingEntries`, live `replayStatus`, Discord DM Ops Alerts & `video_native` Real-Client Verification
      // 8a. Insert pending submissions (`running` + 2x `queued` for same slot + `queued_ciphertext` battle) & staged replay
      await db.batch([
        db
          .prepare(
            `INSERT INTO blobs (blob_id, privacy_mode, payload_kind, storage_backend, byte_length, sha256, created_at_ms)
             VALUES ('blob_pend_1', 'standard', 'standard_zip', 'r2', 512, 'aa11', 1798800000000),
                    ('blob_pend_2', 'confidential', 'tee_ciphertext_v1', 'r2', 512, 'bb22', 1798800001000);`
          ),
        db
          .prepare(
            `INSERT INTO submissions (
               submission_id, team_key, team_display, blob_id, phase, board, track_id,
               privacy_mode, queue_tier, payload_kind, submission_kind, kart_id,
               status, queue_state, utc8_day, received_at, received_at_ms, meta_json
             ) VALUES
               ('sub_20270101_pendrun111111111', 'blacklotuslab', 'BlackLotusLab', 'blob_pend_1', 'phase1_live', 'single_tt', 'abyss_R01',
                'standard', 'standard_instant', 'standard_zip', 'tas', 'plasmav1',
                'running', 'running', '2027-01-01', '2027-01-01T05:00:00.000Z', 1798800000000, '{"submissionKind":"tas","payloadKind":"standard_zip"}'),
               ('sub_20270101_pendq11111111111', 'rollerlau', 'Rollerlau', 'blob_pend_1', 'phase1_live', 'single_tt', 'abyss_R01',
                'standard', 'standard_instant', 'standard_zip', 'model', 'whiteknightxun',
                'queued', 'queued', '2027-01-01', '2027-01-01T05:01:00.000Z', 1798800060000, '{"submissionKind":"model","payloadKind":"standard_zip"}'),
               ('sub_20270101_pendq22222222222', 'rollerlau', 'Rollerlau', 'blob_pend_1', 'phase1_live', 'single_tt', 'abyss_R01',
                'standard', 'standard_instant', 'standard_zip', 'model', 'whiteknightxun',
                'queued', 'queued', '2027-01-01', '2027-01-01T05:02:00.000Z', 1798800120000, '{"submissionKind":"model","payloadKind":"standard_zip"}'),
               ('sub_20270101_pendbtl333333333', 'rollerlau', 'Rollerlau', 'blob_pend_2', 'phase1_live', 'battle_popular', NULL,
                'confidential', 'confidential_24h_batch', 'tee_ciphertext_v1', 'model', NULL,
                'queued_ciphertext', 'queued', '2027-01-01', '2027-01-01T05:03:00.000Z', 1798800180000, '{"nextBatchAtUtc8":"2027-01-01T20:00:00+08:00"}'),
               ('sub_20270101_pendnewtrk444444', 'blacklotuslab', 'BlackLotusLab', 'blob_pend_1', 'phase1_live', 'single_tt', 'fairy_R03',
                'standard', 'standard_instant', 'standard_zip', 'tas', 'plasmav1',
                'queued', 'queued', '2027-01-01', '2027-01-01T05:04:00.000Z', 1798800240000, '{"submissionKind":"tas","payloadKind":"standard_zip"}');`
          ),
        db
          .prepare(
            `INSERT INTO replays (
               replay_id, submission_id, board, track_id, team, kart_id, engine_id, engine_sha256,
               tas_tag, finish_time_ms, duration_ms, laps, step_dt_ms, status, render_queue_state,
               enqueued_at_ms, updated_at_ms, ksvx_asset_json, ksv_asset_json, meta_json
             ) VALUES (
               'rpl_20270101_3a7dd4535a63f7f0_abyss_R01', 'sub_20270101_3a7dd4535a63f7f0', 'single_tt', 'abyss_R01',
               'BlackLotusLab', 'plasmav1', 'rekart_phys', '', 'TAS', 78368, 78368, 2, 16, 'staged', 'rendering',
               1798800000000, 1798800000000, '{"storageBackend":"media_r2","r2Key":"ksvx/1"}', '{"storageBackend":"media_r2","r2Key":"ksv/1"}',
               '{"replayId":"rpl_20270101_3a7dd4535a63f7f0_abyss_R01","status":"staged"}'
             );`
          ),
      ]);

      const lbAbyssDoc = await (await api("/v1/leaderboard?board=tt_single&track=abyss_R01&tas=all")).json();
      assert.equal(lbAbyssDoc.ok, true);
      assert.equal(lbAbyssDoc.pendingEntries.length, 2, "Duplicate queued models for same team+tag must collapse with pendingCount");
      assert.equal(lbAbyssDoc.pendingEntries[0].status, "running", "Running submissions sort ahead of queued");
      assert.equal(lbAbyssDoc.pendingEntries[0].team, "BlackLotusLab");
      assert.equal(lbAbyssDoc.pendingEntries[1].team, "Rollerlau");
      assert.equal(lbAbyssDoc.pendingEntries[1].pendingCount, 2);
      assert.ok(lbAbyssDoc.scoredSingleTrackIds.includes("fairy_R03"), "Brand-new track with pending submission appears in track selector");
      assert.equal(lbAbyssDoc.entries[0].replayStatus, "rendering", "Staged replay surfaces replayStatus=rendering inline");

      const lbBattleDoc = await (await api("/v1/leaderboard?board=battle_popular")).json();
      assert.equal(lbBattleDoc.pendingEntries.length, 1);
      assert.equal(lbBattleDoc.pendingEntries[0].status, "queued_ciphertext");

      // 8b. Discord Bot DM proactive alerts: TAS DNF -> opens DM channel once, caches channel ID, sends DM!
      env.DISCORD_OPS_BOT_TOKEN = "mock_bot_token_for_ops_dm_1234567890";
      env.DISCORD_OPS_USER_ID = "158012979912337000";
      const dmCalls = [];
      const mockDiscordDmFetch = async (url, init) => {
        dmCalls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith("/users/@me/channels")) {
          return new Response(JSON.stringify({ id: "999888777666555444" }), { status: 200 });
        }
        if (url.includes("/channels/999888777666555444/messages")) {
          return new Response(JSON.stringify({ id: `msg_${dmCalls.length}` }), { status: 200 });
        }
        return new Response(null, { status: 204 });
      };

      const testDmRes = await handleArenaApiRequest(
        new Request(`${TEST_API_ORIGIN}/v1/admin/notifications/test-ops-dm`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
        }),
        env,
        Date.parse("2027-01-01T05:10:00.000Z"),
        mockDiscordDmFetch
      );
      assert.equal(testDmRes.status, 200);
      assert.equal(dmCalls.length, 2, "First DM opens channel + posts message");

      // Report TAS DNF on `sub_20270101_pendrun111111111` -> reuses cached DM channel (only 1 fetch!) & flags TAS DNF
      const tasFailRes = await handleArenaApiRequest(
        new Request(`${TEST_API_ORIGIN}/v1/judge/submissions/sub_20270101_pendrun111111111/result`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            passed: false,
            tasTag: "TAS",
            failureCode: "TRACK_DNF",
            failureReason: "Did not finish abyss_R01",
            runnerId: "mac-mini-runner",
            trackResults: [{ trackId: "abyss_R01", finished: false, reason: "Portal timeout DNF" }],
          }),
        }),
        env,
        Date.parse("2027-01-01T05:11:00.000Z"),
        mockDiscordDmFetch
      );
      assert.equal(tasFailRes.status, 200);
      assert.equal(dmCalls.length, 3, "Cached DM channel must avoid redundant /users/@me/channels call");
      assert.ok(dmCalls[2].body.embeds[0].title.includes("TAS 提交异常/未完赛"));

      // 8c. Native candidates discovery (`single_tt_pb` => shouldRecordVideo: true), `video_native` upload + Range 206 + failed native-verify DM
      const candRes = await api("/v1/replays/native-candidates", {
        headers: { Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
      });
      const candDoc = await candRes.json();
      assert.equal(candDoc.ok, true);
      const abyssCand = candDoc.candidates.find((c) => c.replayId === "rpl_20270101_3a7dd4535a63f7f0_abyss_R01");
      assert.ok(abyssCand, "Unverified abyss_R01 replay must appear in native-candidates");
      assert.equal(abyssCand.shouldRecordVideo, true);
      assert.equal(abyssCand.videoPolicyReason, "single_tt_pb");
      assert.equal(abyssCand.ksvxUrl, "/v1/replays/rpl_20270101_3a7dd4535a63f7f0_abyss_R01/ksvx");

      const fakeMp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
      const fakeMp4Sha = crypto.createHash("sha256").update(fakeMp4).digest("hex");
      const upNativeRes = await api("/v1/replays/rpl_20270101_3a7dd4535a63f7f0_abyss_R01/media/video_native", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
          "Content-Type": "video/mp4",
          "X-Content-Sha256": fakeMp4Sha,
        },
        body: fakeMp4,
      });
      assert.equal(upNativeRes.status, 200);

      // Streamable via Range 206 even while Web theater video is still `staged` (`rendering`)!
      const rangeNativeRes = await api("/v1/replays/rpl_20270101_3a7dd4535a63f7f0_abyss_R01/video_native", {
        headers: { Range: "bytes=0-7" },
      });
      assert.equal(rangeNativeRes.status, 206);
      assert.equal((await rangeNativeRes.arrayBuffer()).byteLength, 8);

      const rplDetailDoc = await (await api("/v1/replays/rpl_20270101_3a7dd4535a63f7f0_abyss_R01")).json();
      assert.equal(rplDetailDoc.replay.nativeVerified, true);
      assert.ok(
        rplDetailDoc.replay.videoNativeUrl.includes("video_native") ||
          rplDetailDoc.replay.videoNativeUrl.includes("native_")
      );

      const lbAfterNative = await (await api("/v1/leaderboard?board=tt_single&track=abyss_R01&tas=all")).json();
      assert.equal(lbAfterNative.entries[0].nativeVerified, true);
      assert.equal(lbAfterNative.entries[0].hasNativeVideo, true);

      // Failed native verification triggers instant Discord DM alert!
      const failVerRes = await handleArenaApiRequest(
        new Request(`${TEST_API_ORIGIN}/v1/replays/rpl_20270101_3a7dd4535a63f7f0_abyss_R01/native-verify`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`, "Content-Type": "application/json" },
          body: JSON.stringify({ passed: false, reason: "Finish tick diverged by 32ms" }),
        }),
        env,
        Date.parse("2027-01-01T05:15:00.000Z"),
        mockDiscordDmFetch
      );
      assert.equal(failVerRes.status, 200);
      assert.equal(dmCalls.length, 4);
      assert.ok(dmCalls[3].body.embeds[0].title.includes("原版实机回放校验未通过"));
    } finally {
      await db.close();
    }
  }

  if (!silent) {
    console.log(
      "PASS [d1-phase3]: R2 small/multipart binary unification + Zero-KV D1 ephemeral_locks (OTP/OAuth single-use, live attestation, Cron distributed lock & GC) + KV->R2 migrator & fail-safe KV cleanup CLI"
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runD1Phase3Tests().catch((err) => {
    console.error("FAIL [d1-phase3]:", err);
    process.exit(1);
  });
}
