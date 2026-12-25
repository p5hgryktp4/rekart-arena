#!/usr/bin/env node
/*
 * ReKart Arena — Phase 2 D1 Primary Read/Write Cutover & Instant KV Fallback Test Suite
 *
 * Verifies:
 *   1. `D1_MODE` environment switch across all 4 states (`disabled`, `shadow_dual_write`, `d1_primary`, `d1_only`)
 *   2. HTTP-level concurrent daily 100-point quota enforcement in `d1_primary` (10 parallel 20pt `all_tt` uploads -> 5 x 201, 5 x 429)
 *   3. HTTP-level concurrent team registration in `d1_primary` (parallel slug race -> 201 vs 409; 5-team owner burst -> 3 x 201, 2 x 403;
 *      D1 primary reads across `/v1/teams`, `/v1/auth/me`, `/v1/teams/:team/token`, and `/v1/admin/teams/seed` `replaceSeeded`)
 *   4. Concurrent HTTP Judge Queue & Replay Render Queue single-winner lease claiming, lease expiry reclaim,
 *      `JUDGE_MAX_RETRIES_EXCEEDED` auto-fail, parallel `/media/video` + `/media/poster` column-isolated upload,
 *      `/v1/replays/publish`, SQL-filtered `GET /v1/replays`, Battle pool/rating publish, and Cron Discord Outbox flush
 *   5. Breaking the 50-KV-subrequest ceiling in `d1_only`: scoring a 60-track `all_tt` submission with `syncSingleTracks: true`
 *      using ZERO relational KV operations, plus atomic 60-track relational rollback on `DELETE /v1/submissions/:id`
 *   6. Zero-downtime KV Fallback:
 *      (a) Instant rollback from `d1_primary` -> `D1_MODE="disabled"` (KV serves full mirrored live state immediately)
 *      (b) Demand-driven `POST /v1/admin/d1/sync-kv` from `d1_only` -> `GET /v1/admin/d1/parity` (`inSync: true`, `diffCount: 0`)
 *          -> `D1_MODE="disabled"` emergency KV rollback serving all 60 synced tracks cleanly.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

import { createNodeSqliteD1Database } from "./src/storage/node-sqlite-d1.mjs";
import { resolveD1Mode } from "./src/storage/d1-repository.mjs";
import {
  UPLOAD_REQUEST_SCHEMA,
  handleArenaApiRequest,
  handleArenaScheduledEvent,
  mintSessionToken,
  mintTeamApiToken,
} from "./worker.mjs";

const TEST_API_ORIGIN = ["https:", "", "api.arena.rekart.racing"].join("/");
const TEST_DISCORD_WEBHOOK = [
  "https:",
  "",
  "discord.com",
  "api",
  "webhooks",
  "1581525307037450251",
  "D1Phase2PrimaryTest_01",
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
    async list({ prefix = "", limit = 1000 } = {}) {
      ops += 1;
      const pfx = String(prefix || "");
      const cap = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 1000)));
      const matched = [];
      for (const key of map.keys()) {
        if (!pfx || key.startsWith(pfx)) matched.push({ name: key });
      }
      matched.sort((a, b) => a.name.localeCompare(b.name));
      return { keys: matched.slice(0, cap), list_complete: matched.length <= cap };
    },
  };
}

function createMemoryR2() {
  const objects = new Map();
  function makeStream(bytes) {
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }
  return {
    _objects: objects,
    async put(key, data, opts = {}) {
      let arr;
      if (data && typeof data.getReader === "function") {
        const reader = data.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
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
      objects.set(key, { bytes: copy, httpMetadata: opts?.httpMetadata || null });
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
  };
}

function makePhase2Env({ kv, db, r2 = null, mediaR2 = null, d1Mode = "d1_primary" }) {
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
    ENCLAVE_MODE: "gateway_prep",
    ALLOW_PREP_CONFIDENTIAL: "1",
    ALLOW_PREP_BATTLE: "1",
    JUDGE_RUNNER_SECRET: "d1p2-judge-runner-secret-0123456789",
    CONFIDENTIAL_JUDGE_SECRET: "d1p2-conf-judge-secret-9876543210",
    REPLAY_PUBLISHER_SECRET: "d1p2-replay-publisher-secret-112233",
    DISCORD_WEBHOOK_URL: TEST_DISCORD_WEBHOOK,
    TEE_PUBLIC_KEY_PEM: rsa.publicKey,
    TEE_MEASUREMENT_SHA256: "a".repeat(64),
    TEE_LAUNCH_MEASUREMENT_SHA384: "b".repeat(96),
    ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(ed.privateKey).toString("base64"),
    ATTESTATION_ROOT_PUBKEY_PEM: ed.publicKey,
    ATTESTATION_KEY_ID: "rekart-arena-d1-phase2-test-v1",
    API_TOKEN_SIGNING_SECRET: "d1p2-signing-secret-0123456789abcdef",
    API_ADMIN_TOKEN: "d1p2-admin-secret-token-9876543210",
  };
}

export async function runD1Phase2Tests({ silent = false } = {}) {
  // ---------------------------------------------------------------------------
  // 1. `resolveD1Mode` & `/v1/health` Observability Across All 4 `D1_MODE` States
  // ---------------------------------------------------------------------------
  const modeKv = createCountingMemoryKv();
  const modeDb = await createNodeSqliteD1Database();
  try {
    assert.equal(resolveD1Mode({}), "disabled");
    assert.equal(resolveD1Mode({ ARENA_DB: modeDb }), "shadow_dual_write");
    assert.equal(resolveD1Mode({ ARENA_DB: modeDb, D1_MODE: "disabled" }), "disabled");
    assert.equal(resolveD1Mode({ ARENA_DB: modeDb, D1_MODE: "kv_only" }), "disabled");
    assert.equal(resolveD1Mode({ ARENA_DB: modeDb, D1_MODE: "primary" }), "d1_primary");
    assert.equal(resolveD1Mode({ ARENA_DB: modeDb, D1_MODE: "d1_primary" }), "d1_primary");
    assert.equal(resolveD1Mode({ ARENA_DB: modeDb, D1_MODE: "d1_only" }), "d1_only");

    const unboundHealth = await (
      await handleArenaApiRequest(
        new Request(`${TEST_API_ORIGIN}/v1/health`),
        makePhase2Env({ kv: modeKv, db: null, d1Mode: "d1_primary" })
      )
    ).json();
    assert.equal(unboundHealth.d1Connected, false);
    assert.equal(unboundHealth.d1Mode, "disabled");

    for (const [rawMode, expectedMode] of [
      ["disabled", "disabled"],
      ["shadow_dual_write", "shadow_dual_write"],
      ["d1_primary", "d1_primary"],
      ["d1_only", "d1_only"],
    ]) {
      const hEnv = makePhase2Env({ kv: modeKv, db: modeDb, d1Mode: rawMode });
      const hRes = await handleArenaApiRequest(new Request(`${TEST_API_ORIGIN}/v1/health`), hEnv);
      assert.equal(hRes.status, 200);
      const hDoc = await hRes.json();
      assert.equal(hDoc.d1Connected, true);
      assert.equal(hDoc.d1Mode, expectedMode);
    }
  } finally {
    await modeDb.close();
  }

  // ---------------------------------------------------------------------------
  // 2. `d1_primary` Mode: Concurrent HTTP Quota, Team Registration, Atomic Queue
  //    Claiming, Parallel Replay Media Uploads & Instant KV Rollback
  // ---------------------------------------------------------------------------
  const kv = createCountingMemoryKv();
  const db = await createNodeSqliteD1Database();
  const r2 = createMemoryR2();
  const mediaR2 = createMemoryR2();
  const env = makePhase2Env({ kv, db, r2, mediaR2, d1Mode: "d1_primary" });
  let clockMs = Date.parse("2026-12-23T15:00:00+08:00");
  const discordDeliveries = [];

  const mockFetch = async (url, init = {}) => {
    if (String(url) === TEST_DISCORD_WEBHOOK) {
      discordDeliveries.push(JSON.parse(String(init.body || "{}")));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected outbound fetch in D1 Phase 2 test: ${url}`);
  };
  const api = (pathname, init = {}) =>
    handleArenaApiRequest(new Request(`${TEST_API_ORIGIN}${pathname}`, init), env, clockMs, mockFetch);

  try {
    // 2a. Concurrent Team Registration via HTTP (`POST /v1/teams/register`)
    const ownerASess = await mintSessionToken({
      ownerHash: "11112222333344445555666677778888",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(clockMs / 1000) + 7200,
    });
    const ownerBSess = await mintSessionToken({
      ownerHash: "aaaabbbbccccddddeeeeffff00001111",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(clockMs / 1000) + 7200,
    });

    // Race #1: Owner A and Owner B simultaneously attempt to claim `"Apex-D1"` (case-insensitive)
    const [raceA, raceB] = await Promise.all([
      api("/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerASess}` },
        body: JSON.stringify({ team: "Apex-D1", bio: "Owner A", rulesAccepted: true }),
      }),
      api("/v1/teams/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerBSess}` },
        body: JSON.stringify({ team: "apex-d1", bio: "Owner B", rulesAccepted: true }),
      }),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [201, 409], "Concurrent duplicate slug race must yield exact [201, 409]");

    // Race #2: Fresh Owner C sends 5 parallel team registrations -> exact 3 succeed (201), 2 fail (403 OWNER_TEAM_LIMIT_EXCEEDED)
    const ownerCSess = await mintSessionToken({
      ownerHash: "99998888777766665555444433332222",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(clockMs / 1000) + 7200,
    });
    const burstRegs = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        api("/v1/teams/register", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerCSess}` },
          body: JSON.stringify({ team: `Burst-Team-0${idx + 1}`, bio: "Parallel burst", rulesAccepted: true }),
        })
      )
    );
    assert.equal(burstRegs.filter((r) => r.status === 201).length, 3, "Exactly 3 teams allowed per owner");
    const burst403 = burstRegs.filter((r) => r.status === 403);
    assert.equal(burst403.length, 2);
    assert.equal((await burst403[0].json()).code, "OWNER_TEAM_LIMIT_EXCEEDED");

    // Verify `/v1/auth/me`, `/v1/teams`, `/v1/teams/:team/token`, and `/v1/admin/teams/seed` serve directly from D1
    // (even if we delete KV `registry:teams:v1`, `d1_primary` reads exclusively from D1!)
    kv._map.delete("registry:teams:v1");
    const meC = await (
      await api("/v1/auth/me", { headers: { Authorization: `Bearer ${ownerCSess}` } })
    ).json();
    assert.equal(meC.teams.length, 3);

    const ownedSlugC = meC.teams[0].teamSlug;
    const tokCRes = await api(`/v1/teams/${encodeURIComponent(ownedSlugC)}/token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerCSess}` },
    });
    assert.equal(tokCRes.status, 200);
    const { apiToken: burstTeamToken } = await tokCRes.json();

    assert.equal(
      (
        await api("/v1/admin/teams/seed", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
          body: JSON.stringify({ replaceSeeded: true, teams: ["Drift-D1", "Veloce-D1"] }),
        })
      ).status,
      200
    );
    const teamsListD1 = await (await api("/v1/teams")).json();
    assert.equal(teamsListD1.count, 6); // 1 Apex-D1 + 3 Burst-Team + 2 seeded

    // 2b. Concurrent HTTP Quota Enforcement (`10` parallel `all_tt` = 20pt uploads -> exact `5` x 201 = 100pt, `5` x 429)
    const zipBytes = Buffer.from("PK\x03\x04d1-phase2-primary-standard-package-payload");
    const zipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");

    const quotaBurstRes = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        api("/v1/submissions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${burstTeamToken}` },
          body: JSON.stringify({
            schema: UPLOAD_REQUEST_SCHEMA,
            privacyMode: "standard",
            standardPrivacyAcknowledged: true,
            board: "all_tt",
            team: ownedSlugC,
            kartId: "demo_kart",
            packageBase64: zipBytes.toString("base64"),
            packageSha256: zipSha,
            clientNonce: `qburst_${idx}`,
          }),
        })
      )
    );
    assert.equal(quotaBurstRes.filter((r) => r.status === 201).length, 5, "Exactly 5 x 20pt all_tt fit in 100pt daily cap");
    assert.equal(quotaBurstRes.filter((r) => r.status === 429).length, 5);

    // Delete KV quota key to prove `GET /v1/quota/:team` reads directly from D1 `daily_quotas`
    for (const k of [...kv._map.keys()]) {
      if (k.startsWith("quota:")) kv._map.delete(k);
    }
    const quotaCheckD1 = await (await api(`/v1/quota/${encodeURIComponent(ownedSlugC)}`)).json();
    assert.equal(quotaCheckD1.used, 100);
    assert.equal(quotaCheckD1.remaining, 0);

    // Clean up burst team submissions via D1-backed `/purge` so judge queue is clean for targeted queue tests
    const purgeBurst = await (
      await api(`/v1/teams/${encodeURIComponent(ownedSlugC)}/purge`, {
        method: "POST",
        headers: { Authorization: `Bearer ${burstTeamToken}` },
      })
    ).json();
    assert.equal(purgeBurst.purgedCount, 5);
    assert.equal(purgeBurst.hasMore, false);

    // 2c. Concurrent Judge Queue Atomic Lease Claiming, Lease Reclaim & Max-Retries Auto-Fail
    const driftToken = await mintTeamApiToken({
      team: "drift-d1",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(clockMs / 1000) + 7200,
    });
    const veloceToken = await mintTeamApiToken({
      team: "veloce-d1",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(clockMs / 1000) + 7200,
    });

    const subDriftSingle = await (
      await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${driftToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          trackId: "village_R01",
          team: "drift-d1",
          kartId: "whiteKnightXUN",
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      })
    ).json();
    assert.equal(subDriftSingle.ok, true);

    // 4 judge runners simultaneously call `POST /v1/judge/claim` for the single queued job -> exact 1 winner!
    const parallelJudgeClaims = await Promise.all(
      Array.from({ length: 4 }, (_, idx) =>
        api("/v1/judge/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({ runnerId: `judge-worker-${idx + 1}`, leaseMs: 60_000 }),
        }).then((r) => r.json())
      )
    );
    const judgeWinners = parallelJudgeClaims.filter((c) => c.job !== null);
    assert.equal(judgeWinners.length, 1, "Single-SQL D1 claim must yield exact 1 winning judge worker");
    assert.equal(judgeWinners[0].job.submissionId, subDriftSingle.submissionId);
    const winningJudgeRunner = parallelJudgeClaims.findIndex((c) => c.job !== null) + 1;

    // Stage replay & score Drift-D1 on `village_R01` (48,900 ms, 8ms AI)
    const ksvxGz = zlib.gzipSync(
      Buffer.from(JSON.stringify({ schema: "rekart-ksvx/v1", trackId: "village_R01", frames: [1, 2, 3, 4] }))
    );
    const stagedRpl = await (
      await api(`/v1/judge/submissions/${subDriftSingle.submissionId}/replays`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({
          trackId: "village_R01",
          finishTimeMs: 48_900,
          ksvxGzipBase64: ksvxGz.toString("base64"),
          ksvxGzipSha256: crypto.createHash("sha256").update(ksvxGz).digest("hex"),
        }),
      })
    ).json();
    assert.equal(stagedRpl.ok, true);

    const scoreDriftRes = await (
      await api(`/v1/judge/submissions/${subDriftSingle.submissionId}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({
          passed: true,
          finishTimeMs: 48_900,
          tasTag: "AI",
          decisionStepDtMs: 8,
          runnerId: `judge-worker-${winningJudgeRunner}`,
          replayArtifacts: [{ trackId: "village_R01", replayId: stagedRpl.replayId, finishTimeMs: 48_900 }],
        }),
      })
    ).json();
    assert.equal(scoreDriftRes.ok, true);
    assert.equal(scoreDriftRes.leaderboard.rank, 1);

    // Enqueue a doomed submission, let its lease expire 3 times, and confirm auto-fail (`JUDGE_MAX_RETRIES_EXCEEDED`)
    const subDoomed = await (
      await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${veloceToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          trackId: "forest_R02",
          team: "veloce-d1",
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      })
    ).json();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const c = await (
        await api("/v1/judge/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({ runnerId: `crash-runner-${attempt}`, leaseMs: 60_000 }),
        })
      ).json();
      assert.equal(c.job.submissionId, subDoomed.submissionId);
      assert.equal(c.job.attempts, attempt);
      clockMs += 65_000;
    }
    const afterMaxRetries = await (
      await api("/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "healthy-runner", leaseMs: 60_000 }),
      })
    ).json();
    assert.equal(afterMaxRetries.job, null);
    const doomedStatus = await (
      await api(`/v1/submissions/${subDoomed.submissionId}`, {
        headers: { Authorization: `Bearer ${veloceToken}` },
      })
    ).json();
    assert.equal(doomedStatus.submission.status, "failed");
    assert.equal(doomedStatus.submission.evaluation.failureCode, "JUDGE_MAX_RETRIES_EXCEEDED");

    // 2d. Concurrent Replay Render Queue Claiming, Column-Isolated Parallel Media Uploads & Publish
    const qStatusBefore = await (
      await api("/v1/replays/queue/status", {
        headers: { Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
      })
    ).json();
    assert.equal(qStatusBefore.queuedCount, 1);

    const parallelReplayClaims = await Promise.all(
      Array.from({ length: 4 }, (_, idx) =>
        api("/v1/replays/queue/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
          body: JSON.stringify({ workerId: `render-mac-${idx + 1}`, leaseMs: 60_000 }),
        }).then((r) => r.json())
      )
    );
    const replayWinners = parallelReplayClaims.filter((c) => c.job !== null);
    assert.equal(replayWinners.length, 1, "Single-SQL D1 replay claim must yield exact 1 winning render worker");
    assert.equal(replayWinners[0].job.replayId, stagedRpl.replayId);

    // Verify source download reads from D1 primary metadata
    const srcDlRes = await api(`/v1/replays/queue/${stagedRpl.replayId}/source`, {
      headers: { Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
    });
    assert.equal(srcDlRes.status, 200);
    assert.equal((await srcDlRes.arrayBuffer()).byteLength, ksvxGz.byteLength);

    // Parallel uploads of `/media/video`, `/media/poster`, `/media/poster_webp` MUST NOT clobber each other!
    const fakeMp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const fakeWebp = Buffer.from("52494646100000005745425056503820", "hex");
    const mediaUploads = await Promise.all([
      api(`/v1/replays/${stagedRpl.replayId}/media/video`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
          "Content-Type": "video/mp4",
          "X-Content-Sha256": crypto.createHash("sha256").update(fakeMp4).digest("hex"),
        },
        body: fakeMp4,
      }),
      api(`/v1/replays/${stagedRpl.replayId}/media/poster`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
          "Content-Type": "image/jpeg",
          "X-Content-Sha256": crypto.createHash("sha256").update(fakeJpg).digest("hex"),
        },
        body: fakeJpg,
      }),
      api(`/v1/replays/${stagedRpl.replayId}/media/poster_webp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
          "Content-Type": "image/webp",
          "X-Content-Sha256": crypto.createHash("sha256").update(fakeWebp).digest("hex"),
        },
        body: fakeWebp,
      }),
    ]);
    for (const mu of mediaUploads) assert.equal(mu.status, 200);

    const pubRplRes = await (
      await api("/v1/replays/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
        body: JSON.stringify({
          replayId: stagedRpl.replayId,
          submissionId: subDriftSingle.submissionId,
          board: "single_tt",
          trackId: "village_R01",
          team: "Drift-D1",
          finishTimeMs: 48_900,
        }),
      })
    ).json();
    assert.equal(pubRplRes.ok, true);
    assert.equal(pubRplRes.replay.videoBytes, fakeMp4.byteLength);
    assert.ok(pubRplRes.replay.posterUrl && pubRplRes.replay.posterWebpUrl);

    // SQL-filtered `GET /v1/replays` + binary asset `GET`
    const listRpl = await (await api("/v1/replays?board=single_tt&track=village_R01&sort=fastest")).json();
    assert.equal(listRpl.total, 1);
    assert.equal(listRpl.items[0].replayId, stagedRpl.replayId);
    assert.equal((await api(`/v1/replays/${stagedRpl.replayId}/poster`)).status, 200);
    assert.equal((await api(`/v1/replays/${stagedRpl.replayId}/poster.webp`)).status, 200);

    // 2e. Battle Pool Qualification + Battle Elo Publish + Cron Discord Outbox Flush in `d1_primary`
    const subBatDrift = await (
      await api(`/v1/submissions/${subDriftSingle.submissionId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${driftToken}` },
        body: JSON.stringify({ board: "battle_single" }),
      })
    ).json();
    const subBatVeloce = await (
      await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${veloceToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "battle_single",
          team: "veloce-d1",
          kartId: "practicev1",
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      })
    ).json();
    for (const [sid, tms] of [
      [subBatDrift.submissionId, 50_100],
      [subBatVeloce.submissionId, 50_700],
    ]) {
      assert.equal(
        (
          await api(`/v1/judge/submissions/${sid}/result`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
            body: JSON.stringify({ passed: true, finishTimeMs: tms, tasTag: "AI", runnerId: "battle-qual" }),
          })
        ).status,
        200
      );
    }

    const batPubRes = await (
      await api("/v1/judge/battle-results/battle_single", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({
          batchId: "batch_d1p2_01",
          rounds: 10,
          runnerId: "battle-judge-1",
          entries: [
            { team: "Drift-D1", rating: 1538, ratingDelta: 38, matches: 10, wins: 6 },
            { team: "Veloce-D1", rating: 1462, ratingDelta: -38, matches: 10, wins: 4 },
          ],
        }),
      })
    ).json();
    assert.equal(batPubRes.ok, true);

    // Cron scheduled() flushes D1 `notification_outbox` directly to Discord
    clockMs += 5000;
    const cronRes = await handleArenaScheduledEvent(env, clockMs, mockFetch);
    assert.ok(cronRes.sent >= 1);
    assert.equal(discordDeliveries.length, cronRes.sent);
    assert.deepEqual(env.__kvMirrorErrors, [], `Unexpected KV mirror errors: ${JSON.stringify(env.__kvMirrorErrors)}`);

    // 2f. Instant Emergency KV Fallback from `d1_primary` -> `D1_MODE = "disabled"`
    env.D1_MODE = "disabled";
    const fallbackHealth = await (await api("/v1/health")).json();
    assert.equal(fallbackHealth.d1Mode, "disabled");
    assert.equal(fallbackHealth.d1Connected, true);

    const fbLb = await (await api("/v1/leaderboard?board=single_tt&track=village_R01")).json();
    assert.equal(fbLb.count, 1);
    assert.equal(fbLb.entries[0].team, "Drift-D1");
    assert.equal(fbLb.entries[0].finishTimeMs, 48_900);
    assert.equal(fbLb.entries[0].replayId, stagedRpl.replayId);

    const fbBatLb = await (await api("/v1/leaderboard?board=battle_single")).json();
    assert.equal(fbBatLb.count, 2);
    assert.equal(fbBatLb.entries[0].team, "Drift-D1");
    assert.equal(fbBatLb.entries[0].rating, 1538);

    const fbPool = await (await api("/v1/battle-pool/battle_single")).json();
    assert.equal(fbPool.totalActiveSlots, 2);

    const fbReplays = await (await api("/v1/replays?board=single_tt")).json();
    assert.equal(fbReplays.total, 1);
    assert.equal(fbReplays.items[0].replayId, stagedRpl.replayId);

    const fbHighlights = await (await api("/v1/highlights")).json();
    assert.ok(fbHighlights.count >= 1);

    // -------------------------------------------------------------------------
    // 3. `d1_only` Mode: Breaking the 50-KV-Subrequest Limit (60-Track `all_tt`
    //    Sync with ZERO KV Ops + Atomic 60-Track DELETE Rollback + `sync-kv`)
    // -------------------------------------------------------------------------
    env.D1_MODE = "d1_only";
    assert.equal((await (await api("/v1/health")).json()).d1Mode, "d1_only");

    // Seed baseline slower record on `mine_R01` (75,000 ms) for Drift-D1 (16ms AI) so rollback restores it!
    const subMineBaseline = await (
      await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${driftToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          trackId: "mine_R01",
          team: "drift-d1",
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      })
    ).json();
    assert.equal(
      (
        await api(`/v1/judge/submissions/${subMineBaseline.submissionId}/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({ passed: true, finishTimeMs: 75_000, tasTag: "AI", decisionStepDtMs: 16 }),
        })
      ).status,
      200
    );

    // Submit 60-track `all_tt` with `syncSingleTracks: true` (backed by R2 so zero KV blob ops too!)
    const subAll60 = await (
      await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${driftToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "all_tt",
          team: "drift-d1",
          syncSingleTracks: true,
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      })
    ).json();
    assert.equal(subAll60.ok, true);

    const tracks60 = Array.from({ length: 60 }, (_, idx) => ({
      trackId: idx < 20 ? `mine_R${String(idx + 1).padStart(2, "0")}` : `forest_R${String(idx - 19).padStart(2, "0")}`,
      finished: true,
      finishTimeMs: 60_000 + idx * 100,
      attempts: 1,
    }));

    kv.resetOps();
    const d1BatchesBefore60 = db.stats.batchCalls;
    const score60Res = await api(`/v1/judge/submissions/${subAll60.submissionId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({
        passed: true,
        finishTimeMs: 3_777_000,
        tasTag: "AI",
        decisionStepDtMs: 16,
        trackResults: tracks60,
        runnerId: "all-tt-judge",
      }),
    });
    const kvOpsOn60TrackScore = kv.getOps();
    const d1BatchesOn60TrackScore = db.stats.batchCalls - d1BatchesBefore60;
    assert.equal(score60Res.status, 200);
    const score60Doc = await score60Res.json();
    assert.equal(score60Doc.syncedSingleTracks.length, 60, "All 60 tracks must sync without KV 18-track truncation!");
    assert.equal(kvOpsOn60TrackScore, 0, "d1_only 60-track all_tt scoring must perform ZERO KV operations!");
    assert.equal(d1BatchesOn60TrackScore, 2, "60-track scoring must complete in exact 2 D1 batch() roundtrips");

    // Verify track #1 (`mine_R01` = 60,000 ms) and track #60 (`forest_R40` = 65,900 ms) on `GET /v1/leaderboard` with 0 KV ops
    kv.resetOps();
    const lbMineFast = await (await api("/v1/leaderboard?board=single_tt&track=mine_R01")).json();
    const lbForest60 = await (await api("/v1/leaderboard?board=single_tt&track=forest_R40")).json();
    assert.equal(kv.getOps(), 0, "d1_only GET /v1/leaderboard must perform ZERO KV operations");
    assert.equal(lbMineFast.entries[0].finishTimeMs, 60_000);
    assert.equal(lbForest60.entries[0].finishTimeMs, 65_900);

    // Export D1 state to KV via `POST /v1/admin/d1/sync-kv` & verify 0-diff parity (`GET /v1/admin/d1/parity`)
    const syncKvRes = await api("/v1/admin/d1/sync-kv", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
    });
    assert.equal(syncKvRes.status, 200);
    const syncKvDoc = await syncKvRes.json();
    assert.equal(syncKvDoc.ok, true);
    assert.ok(syncKvDoc.counts.leaderboardEntries >= 64);

    const parityAfterSync = await (
      await api("/v1/admin/d1/parity", {
        headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
      })
    ).json();
    assert.equal(
      parityAfterSync.inSync,
      true,
      `Expected 0 parity diffs after /v1/admin/d1/sync-kv, got: ${JSON.stringify(parityAfterSync.diffs)}`
    );
    assert.equal(parityAfterSync.diffCount, 0);

    // Emergency flip to `D1_MODE = "disabled"` serves the synced 60th track (`forest_R40`) from KV!
    env.D1_MODE = "disabled";
    const kvForest60 = await (await api("/v1/leaderboard?board=single_tt&track=forest_R40")).json();
    assert.equal(kvForest60.count, 1);
    assert.equal(kvForest60.entries[0].finishTimeMs, 65_900);

    // Flip back to `d1_only` and test atomic 60-track relational DELETE rollback (`mine_R01` rolls back 60,000 -> 75,000 ms, `forest_R40` empties)
    env.D1_MODE = "d1_only";
    kv.resetOps();
    const del60Res = await api(`/v1/submissions/${subAll60.submissionId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${driftToken}` },
    });
    assert.equal(del60Res.status, 200);
    assert.equal(
      kv.getOps(),
      0,
      "d1_only + ARENA_R2 60-track submission DELETE must perform ZERO KV ops (vs >125 KV ops in KV mode)"
    );

    const lbMineRolledBack = await (await api("/v1/leaderboard?board=single_tt&track=mine_R01")).json();
    assert.equal(lbMineRolledBack.count, 1);
    assert.equal(lbMineRolledBack.entries[0].submissionId, subMineBaseline.submissionId);
    assert.equal(lbMineRolledBack.entries[0].finishTimeMs, 75_000, "mine_R01 must roll back atomically to baseline 75,000ms");

    const lbForestCleared = await (await api("/v1/leaderboard?board=single_tt&track=forest_R40")).json();
    assert.equal(lbForestCleared.count, 0, "forest_R40 must be cleared cleanly after 60-track submission delete");
  } finally {
    await db.close();
  }

  if (!silent) {
    console.log(
      "PASS [d1-phase2]: D1_MODE 4-state switch + concurrent HTTP quota/team/queue/media safety + 60-track 0-KV-op scoring & rollback + instant KV fallback & sync-kv 0-diff parity"
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runD1Phase2Tests().catch((err) => {
    console.error("FAIL [d1-phase2]:", err);
    process.exit(1);
  });
}
