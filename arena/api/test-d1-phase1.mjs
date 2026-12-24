#!/usr/bin/env node
/*
 * ReKart Arena — Phase 1 Cloudflare D1 Core Schema, Shadow Dual-Write & KV Parity Test Suite
 *
 * Verifies:
 *   1. Zero-dependency `node:sqlite` D1 adapter (`D1_TYPE_ERROR` guard, `?N` bindings, atomic `batch()` rollback)
 *   2. Atomic daily 100-point quota concurrency safety (zero RMW race bypass)
 *   3. Atomic team registration slug uniqueness, seeded team takeover, and 3-team owner cap
 *   4. Atomic Judge Queue & Replay Render Queue single-SQL lease claiming, expiry reclaim & max-attempts auto-fail
 *   5. Multi-frequency AI (8ms / 16ms / 32ms) + TAS leaderboard coexistence, 1-batch 19-track upsert & relational blob GC
 *   6. Column-isolated replay media updates (`video`, `video_chase`, `poster`, `poster_webp`)
 *   7. Full gateway HTTP shadow dual-write (`0` extra KV reads on critical path, `< 50` KV ops on 19-track `hard_tt`),
 *      `GET /v1/admin/d1/parity` (`inSync === true`), and `POST /v1/admin/d1/backfill` onto a fresh D1 instance.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

import { createNodeSqliteD1Database } from "./src/storage/node-sqlite-d1.mjs";
import {
  buildBlobAndSubmissionUpsertStatements,
  buildTimeTrialLeaderboardUpsertStatement,
  claimNextJudgeJobD1,
  claimNextReplayRenderJobD1,
  deductDailyQuotaD1,
  deleteSubmissionRelationalD1,
  getDailyQuotaD1,
  registerOrUpdateTeamAtomicD1,
  updateReplayMediaColumnD1,
  upsertBlobAndSubmissionD1,
  upsertReplayMetaD1,
} from "./src/storage/d1-repository.mjs";
import {
  BINARY_UPLOAD_INIT_SCHEMA,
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
  "D1Phase1ShadowTest_01",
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

function makeGatewayTestEnv(kv, db) {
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
    D1_SHADOW_SYNC_MODE: "await",
    __d1ShadowErrors: [],
    SEASON_PHASE: "phase1_live",
    ENCLAVE_MODE: "gateway_prep",
    ALLOW_PREP_CONFIDENTIAL: "1",
    ALLOW_PREP_BATTLE: "1",
    JUDGE_RUNNER_SECRET: "d1-test-judge-runner-secret-0123456789",
    CONFIDENTIAL_JUDGE_SECRET: "d1-test-conf-judge-secret-9876543210",
    REPLAY_PUBLISHER_SECRET: "d1-test-replay-publisher-secret-112233",
    DISCORD_WEBHOOK_URL: TEST_DISCORD_WEBHOOK,
    TEE_PUBLIC_KEY_PEM: rsa.publicKey,
    TEE_MEASUREMENT_SHA256: "a".repeat(64),
    TEE_LAUNCH_MEASUREMENT_SHA384: "b".repeat(96),
    ATTESTATION_SIGNER_PKCS8_B64: Buffer.from(ed.privateKey).toString("base64"),
    ATTESTATION_ROOT_PUBKEY_PEM: ed.publicKey,
    ATTESTATION_KEY_ID: "rekart-arena-d1-test-v1",
    API_TOKEN_SIGNING_SECRET: "d1-test-signing-secret-0123456789abcdef",
    API_ADMIN_TOKEN: "d1-test-admin-secret-token-9876543210",
  };
}

export async function runD1Phase1Tests({ silent = false } = {}) {
  const db = await createNodeSqliteD1Database();
  const nowBase = Date.parse("2026-12-23T12:00:00+08:00");

  try {
    // -------------------------------------------------------------------------
    // 1. D1 Binding Contract (`D1_TYPE_ERROR`, `?1` reuse, `batch()` rollback)
    // -------------------------------------------------------------------------
    assert.throws(
      () => db.prepare("SELECT ?1;").bind(undefined),
      /D1_TYPE_ERROR/,
      "Adapter must reject undefined bind values to match Cloudflare workerd D1"
    );

    const echoVal = await db.prepare("SELECT ?1 AS col_a, ?1 AS col_b;").bind("rekart").first("col_b");
    assert.equal(echoVal, "rekart");
    const rawRows = await db.prepare("SELECT ?1 AS x, ?2 AS y;").bind(7, "ok").raw();
    assert.deepEqual(rawRows, [[7, "ok"]]);

    const batchBefore = db.stats.batchCalls;
    await assert.rejects(
      () =>
        db.batch([
          db
            .prepare(
              "INSERT INTO ephemeral_locks (lock_key, payload_json, expires_at_ms, updated_at_ms) VALUES (?1, ?2, ?3, ?4);"
            )
            .bind("lock:tx-test", "{\"token\":\"h1\"}", nowBase + 60_000, nowBase),
          // Duplicate PRIMARY KEY inside same batch MUST roll back statement #1 atomically
          db
            .prepare(
              "INSERT INTO ephemeral_locks (lock_key, payload_json, expires_at_ms, updated_at_ms) VALUES (?1, ?2, ?3, ?4);"
            )
            .bind("lock:tx-test", "{\"token\":\"h2\"}", nowBase + 60_000, nowBase),
        ]),
      /UNIQUE constraint failed/
    );
    assert.equal(db.stats.batchCalls, batchBefore + 1);
    const rolledBackLock = await db
      .prepare("SELECT * FROM ephemeral_locks WHERE lock_key = 'lock:tx-test';")
      .first();
    assert.equal(rolledBackLock, null, "Failed D1 batch() must roll back all preceding statements");

    // -------------------------------------------------------------------------
    // 2. Atomic Daily 100-Point Quota Concurrency Safety
    // -------------------------------------------------------------------------
    const concurrentDeductions = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        deductDailyQuotaD1(db, {
          teamKey: "Apex-Zero",
          utc8Day: "2026-12-23",
          costPoints: 30,
          limit: 100,
          nowMs: nowBase + idx,
        })
      )
    );
    const passedQuota = concurrentDeductions.filter((r) => r.ok);
    const rejectedQuota = concurrentDeductions.filter((r) => !r.ok);
    assert.equal(passedQuota.length, 3, "Exactly 3 x 30pt deductions must fit inside 100pt daily cap");
    assert.equal(rejectedQuota.length, 7);
    assert.equal(await getDailyQuotaD1(db, "apex-zero", "2026-12-23"), 90);

    const exactCap = await deductDailyQuotaD1(db, {
      teamKey: "apex-zero",
      utc8Day: "2026-12-23",
      costPoints: 10,
      limit: 100,
      nowMs: nowBase + 50,
    });
    assert.deepEqual(exactCap, { ok: true, usedPoints: 100, remainingPoints: 0 });

    const overCap = await deductDailyQuotaD1(db, {
      teamKey: "apex-zero",
      utc8Day: "2026-12-23",
      costPoints: 1,
      limit: 100,
      nowMs: nowBase + 60,
    });
    assert.deepEqual(overCap, { ok: false, usedPoints: 100, remainingPoints: 0 });

    // -------------------------------------------------------------------------
    // 3. Atomic Team Registration (`teams`: uniqueness, seeded takeover, 3-cap)
    // -------------------------------------------------------------------------
    await db
      .prepare(
        `INSERT INTO teams (team_key, team_slug, owner_hash, seeded, created_at, updated_at, created_at_ms, updated_at_ms)
         VALUES ('seeded-bot', 'Seeded-Bot', '00000000000000000000000000000000', 1, ?1, ?1, ?2, ?2);`
      )
      .bind(new Date(nowBase).toISOString(), nowBase)
      .run();

    const takeover = await registerOrUpdateTeamAtomicD1(
      db,
      { teamSlug: "Seeded-Bot", ownerHash: "owner_a_hash", bio: "Claimed real team" },
      { nowMs: nowBase + 100 }
    );
    assert.equal(takeover.ok, true);
    assert.equal(takeover.created, true);
    assert.equal(takeover.row && takeover.row.team_slug, "Seeded-Bot");

    const hijack = await registerOrUpdateTeamAtomicD1(
      db,
      { teamSlug: "seeded-bot", ownerHash: "owner_b_hash", bio: "Hijack attempt" },
      { nowMs: nowBase + 200 }
    );
    assert.equal(hijack.ok, false);
    assert.equal(hijack.code, "TEAM_SLUG_TAKEN");

    const r2 = await registerOrUpdateTeamAtomicD1(
      db,
      { teamSlug: "OwnerA-Team2", ownerHash: "owner_a_hash" },
      { nowMs: nowBase + 300 }
    );
    const r3 = await registerOrUpdateTeamAtomicD1(
      db,
      { teamSlug: "OwnerA-Team3", ownerHash: "owner_a_hash" },
      { nowMs: nowBase + 400 }
    );
    const r4 = await registerOrUpdateTeamAtomicD1(
      db,
      { teamSlug: "OwnerA-Team4", ownerHash: "owner_a_hash" },
      { nowMs: nowBase + 500 }
    );
    assert.equal(r2.ok && r3.ok, true);
    assert.equal(r4.ok, false);
    assert.equal(r4.code, "TEAM_LIMIT_REACHED");

    // -------------------------------------------------------------------------
    // 4. Atomic Judge Queue & Replay Render Queue Lease Claiming
    // -------------------------------------------------------------------------
    const seedSubs = [
      {
        submissionId: "sub_20261223_std01",
        team: "apex-zero",
        board: "single_tt",
        trackId: "village_R01",
        privacyMode: "standard",
        payloadKind: "standard_zip",
        status: "queued_standard_instant",
        packageBytes: 128,
        packageSha256: "1".repeat(64),
        receivedAt: new Date(nowBase + 1000).toISOString(),
      },
      {
        submissionId: "sub_20261223_std02",
        team: "apex-zero",
        board: "weekly_tt",
        privacyMode: "standard",
        payloadKind: "standard_zip",
        status: "queued_standard_instant",
        packageBytes: 256,
        packageSha256: "2".repeat(64),
        receivedAt: new Date(nowBase + 2000).toISOString(),
      },
      {
        submissionId: "sub_20261223_conf01",
        team: "apex-zero",
        board: "single_tt",
        trackId: "village_R01",
        privacyMode: "confidential",
        payloadKind: "tee_ciphertext",
        status: "queued_confidential_batch",
        ciphertextBytes: 512,
        ciphertextSha256: "3".repeat(64),
        receivedAt: new Date(nowBase + 500).toISOString(),
      },
    ];
    for (const m of seedSubs) {
      await upsertBlobAndSubmissionD1(db, m, { nowMs: nowBase });
    }

    // Board-filtered claim picks `weekly_tt` (`sub_20261223_std02`) directly
    const filteredClaim = await claimNextJudgeJobD1(db, {
      privacyMode: "standard",
      runnerId: "runner-weekly",
      leaseMs: 60_000,
      boards: ["weekly_tt"],
      nowMs: nowBase + 3000,
    });
    assert.equal(filteredClaim.submission_id, "sub_20261223_std02");
    assert.equal(filteredClaim.attempts, 1);

    // Next standard claim picks remaining `sub_20261223_std01` (never confidential, never already-leased std02!)
    const nextStdClaim = await claimNextJudgeJobD1(db, {
      privacyMode: "standard",
      runnerId: "runner-general",
      leaseMs: 60_000,
      nowMs: nowBase + 3000,
    });
    assert.equal(nextStdClaim.submission_id, "sub_20261223_std01");
    const emptyStdClaim = await claimNextJudgeJobD1(db, {
      privacyMode: "standard",
      runnerId: "runner-3",
      leaseMs: 60_000,
      nowMs: nowBase + 3000,
    });
    assert.equal(emptyStdClaim, null);

    // Expire std01 lease twice -> reclaimed at attempts=2 and attempts=3, then auto-failed after attempt 3 expires!
    const reclaim2 = await claimNextJudgeJobD1(db, {
      privacyMode: "standard",
      runnerId: "runner-reclaim-2",
      leaseMs: 60_000,
      boards: ["single_tt"],
      nowMs: nowBase + 70_000,
    });
    assert.equal(reclaim2.submission_id, "sub_20261223_std01");
    assert.equal(reclaim2.attempts, 2);

    const reclaim3 = await claimNextJudgeJobD1(db, {
      privacyMode: "standard",
      runnerId: "runner-reclaim-3",
      leaseMs: 60_000,
      boards: ["single_tt"],
      nowMs: nowBase + 140_000,
    });
    assert.equal(reclaim3.submission_id, "sub_20261223_std01");
    assert.equal(reclaim3.attempts, 3);

    const postExhaustClaim = await claimNextJudgeJobD1(db, {
      privacyMode: "standard",
      runnerId: "runner-reclaim-4",
      leaseMs: 60_000,
      boards: ["single_tt"],
      nowMs: nowBase + 210_000,
    });
    assert.equal(postExhaustClaim, null);
    const exhaustedRow = await db
      .prepare("SELECT status, queue_state, attempts FROM submissions WHERE submission_id = 'sub_20261223_std01';")
      .first();
    assert.deepEqual(exhaustedRow, { status: "failed", queue_state: "done", attempts: 3 });

    // Replay render queue atomic claiming + column-isolated media updates
    await upsertReplayMetaD1(
      db,
      {
        replayId: "rpl_unit_01_village_R01",
        submissionId: "sub_20261223_std02",
        status: "staged",
        board: "single_tt",
        trackId: "village_R01",
        team: "Apex-Zero",
        ksvxAsset: { storageBackend: "media_r2", r2Key: "public/replays/rpl_unit_01/a.ksvx.gz" },
        stagedAt: new Date(nowBase).toISOString(),
      },
      { renderQueueState: "queued", nowMs: nowBase }
    );
    const rClaim1 = await claimNextReplayRenderJobD1(db, {
      workerId: "render-mac-1",
      leaseMs: 60_000,
      nowMs: nowBase + 1000,
    });
    assert.equal(rClaim1.replay_id, "rpl_unit_01_village_R01");
    assert.equal(rClaim1.render_attempts, 1);
    assert.equal(
      await claimNextReplayRenderJobD1(db, { workerId: "render-mac-2", leaseMs: 60_000, nowMs: nowBase + 2000 }),
      null
    );

    // Parallel/independent media asset column updates must never clobber sibling columns
    await Promise.all([
      updateReplayMediaColumnD1(
        db,
        "rpl_unit_01_village_R01",
        "video",
        { storageBackend: "media_r2", r2Key: "public/replays/rpl_unit_01/main.mp4" },
        nowBase + 3000
      ),
      updateReplayMediaColumnD1(
        db,
        "rpl_unit_01_village_R01",
        "video_chase",
        { storageBackend: "media_r2", r2Key: "public/replays/rpl_unit_01/chase.mp4" },
        nowBase + 3001
      ),
      updateReplayMediaColumnD1(
        db,
        "rpl_unit_01_village_R01",
        "poster",
        { storageBackend: "media_r2", r2Key: "public/replays/rpl_unit_01/poster.jpg" },
        nowBase + 3002
      ),
      updateReplayMediaColumnD1(
        db,
        "rpl_unit_01_village_R01",
        "poster_webp",
        { storageBackend: "media_r2", r2Key: "public/replays/rpl_unit_01/poster.webp" },
        nowBase + 3003
      ),
    ]);
    const mediaRow = await db
      .prepare(
        "SELECT ksvx_asset_json, video_asset_json, video_chase_asset_json, poster_asset_json, poster_webp_asset_json FROM replays WHERE replay_id = 'rpl_unit_01_village_R01';"
      )
      .first();
    assert.ok(mediaRow.ksvx_asset_json.includes("a.ksvx.gz"));
    assert.ok(mediaRow.video_asset_json.includes("main.mp4"));
    assert.ok(mediaRow.video_chase_asset_json.includes("chase.mp4"));
    assert.ok(mediaRow.poster_asset_json.includes("poster.jpg"));
    assert.ok(mediaRow.poster_webp_asset_json.includes("poster.webp"));

    // -------------------------------------------------------------------------
    // 5. Multi-Frequency AI (8/16/32ms) + TAS Coexistence & Relational Blob GC
    // -------------------------------------------------------------------------
    const sharedBlobId = "sub_20261223_blobbase";
    const subFast16 = {
      submissionId: sharedBlobId,
      blobId: sharedBlobId,
      team: "apex-zero",
      teamDisplay: "Apex-Zero",
      phase: "phase1_live",
      board: "single_tt",
      trackId: "forest_R02",
      privacyMode: "standard",
      payloadKind: "standard_zip",
      storageBackend: "r2",
      r2Key: `standard/${sharedBlobId}/package.zip`,
      status: "scored",
      packageBytes: 1024,
      packageSha256: "4".repeat(64),
      receivedAt: new Date(nowBase + 5000).toISOString(),
      evaluation: {
        passed: true,
        finishTimeMs: 48_200,
        tasTag: "AI",
        decisionStepDtMs: 16,
        evaluatedAt: new Date(nowBase + 6000).toISOString(),
      },
    };
    const subBackup16 = {
      ...subFast16,
      submissionId: "sub_20261223_backup16",
      blobId: "sub_20261223_backup16",
      r2Key: "standard/sub_20261223_backup16/package.zip",
      evaluation: {
        passed: true,
        finishTimeMs: 49_900,
        tasTag: "AI",
        decisionStepDtMs: 16,
        evaluatedAt: new Date(nowBase + 5500).toISOString(),
      },
    };
    const subReusedEnter = {
      ...subFast16,
      submissionId: "sub_20261223_reused_enter",
      sourceSubmissionId: sharedBlobId,
      blobId: sharedBlobId,
      board: "classic_tt",
      trackId: null,
      status: "queued_standard_instant",
      evaluation: null,
    };

    await db.batch([
      ...buildBlobAndSubmissionUpsertStatements(db, subFast16, null, nowBase),
      ...buildBlobAndSubmissionUpsertStatements(db, subBackup16, null, nowBase),
      ...buildBlobAndSubmissionUpsertStatements(db, subReusedEnter, null, nowBase),
      buildTimeTrialLeaderboardUpsertStatement(db, {
        phase: "phase1_live",
        board: "single_tt",
        trackId: "forest_R02",
        row: { teamKey: "apex-zero", team: "Apex-Zero", finishTimeMs: 47_500, tasTag: "AI", decisionStepDtMs: 8, submissionId: "sub_dt8" },
        nowMs: nowBase,
      }),
      buildTimeTrialLeaderboardUpsertStatement(db, {
        phase: "phase1_live",
        board: "single_tt",
        trackId: "forest_R02",
        row: { teamKey: "apex-zero", team: "Apex-Zero", finishTimeMs: 48_200, tasTag: "AI", decisionStepDtMs: 16, submissionId: sharedBlobId },
        nowMs: nowBase,
      }),
      buildTimeTrialLeaderboardUpsertStatement(db, {
        phase: "phase1_live",
        board: "single_tt",
        trackId: "forest_R02",
        row: { teamKey: "apex-zero", team: "Apex-Zero", finishTimeMs: 50_100, tasTag: "AI", decisionStepDtMs: 32, submissionId: "sub_dt32" },
        nowMs: nowBase,
      }),
      buildTimeTrialLeaderboardUpsertStatement(db, {
        phase: "phase1_live",
        board: "single_tt",
        trackId: "forest_R02",
        row: { teamKey: "apex-zero", team: "Apex-Zero", finishTimeMs: 45_000, tasTag: "TAS", submissionId: "sub_tas" },
        nowMs: nowBase,
      }),
    ]);

    const forestEntries = await db
      .prepare(
        "SELECT entry_key, finish_time_ms, submission_id FROM leaderboard_entries WHERE phase = 'phase1_live' AND board = 'single_tt' AND track_id = 'forest_R02' ORDER BY finish_time_ms ASC;"
      )
      .all();
    assert.deepEqual(
      forestEntries.results.map((r) => `${r.entry_key}:${r.finish_time_ms}`),
      [
        "apex-zero:TAS:45000",
        "apex-zero:AI:8:47500",
        "apex-zero:AI:16:48200",
        "apex-zero:AI:32:50100",
      ],
      "8ms, 16ms, 32ms AI and TAS records for the same team must coexist in D1 without overwriting each other"
    );

    // Deleting subFast16 MUST:
    //   (a) keep shared blob alive (`canDeleteBackingBlob === false`) because subReusedEnter still references `sharedBlobId`
    //   (b) automatically re-promote `sub_20261223_backup16` (49,900 ms) onto `apex-zero:AI:16` without touching 8ms/32ms/TAS!
    const delFirst = await deleteSubmissionRelationalD1(db, sharedBlobId, nowBase + 9000);
    assert.equal(delFirst.deleted, true);
    assert.equal(delFirst.canDeleteBackingBlob, false);

    const ai16AfterRollback = await db
      .prepare(
        "SELECT finish_time_ms, submission_id FROM leaderboard_entries WHERE phase = 'phase1_live' AND board = 'single_tt' AND track_id = 'forest_R02' AND entry_key = 'apex-zero:AI:16';"
      )
      .first();
    assert.deepEqual(ai16AfterRollback, {
      finish_time_ms: 49_900,
      submission_id: "sub_20261223_backup16",
    });

    // Deleting the last submission referencing `sharedBlobId` frees the blob row and returns its `r2Key`
    const delLast = await deleteSubmissionRelationalD1(db, "sub_20261223_reused_enter", nowBase + 10_000);
    assert.equal(delLast.deleted, true);
    assert.equal(delLast.canDeleteBackingBlob, true);
    assert.equal(delLast.r2Key, `standard/${sharedBlobId}/package.zip`);
  } finally {
    await db.close();
  }

  // ---------------------------------------------------------------------------
  // 6. Full End-to-End HTTP Shadow Dual-Write + Parity Audit + Fresh Backfill
  // ---------------------------------------------------------------------------
  const shadowKv = createCountingMemoryKv();
  const shadowDb = await createNodeSqliteD1Database();
  const env = makeGatewayTestEnv(shadowKv, shadowDb);
  let clockMs = Date.parse("2026-12-23T14:00:00+08:00");
  const discordDeliveries = [];

  const mockUpstreamFetch = async (url, init = {}) => {
    if (String(url) === TEST_DISCORD_WEBHOOK) {
      discordDeliveries.push(JSON.parse(String(init.body || "{}")));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected outbound fetch in D1 test: ${url}`);
  };
  const api = (pathname, init = {}) =>
    handleArenaApiRequest(new Request(`${TEST_API_ORIGIN}${pathname}`, init), env, clockMs, mockUpstreamFetch);

  try {
    // 6a. /v1/health observability
    const health = await (await api("/v1/health")).json();
    assert.equal(health.ok, true);
    assert.equal(health.d1Connected, true);
    assert.equal(health.d1Mode, "shadow_dual_write");

    // 6b. Seed teams + replaceSeeded + real user team registration
    assert.equal(
      (
        await api("/v1/admin/teams/seed", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
          body: JSON.stringify({ teams: ["OldSeed1", "OldSeed2"] }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await api("/v1/admin/teams/seed", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
          body: JSON.stringify({ replaceSeeded: true, teams: ["Drift-Tensor", "Veloce-RL"] }),
        })
      ).status,
      200
    );

    const ownerSession = await mintSessionToken({
      ownerHash: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(clockMs / 1000) + 7200,
    });
    const regRes = await api("/v1/teams/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerSession}` },
      body: JSON.stringify({
        team: "Apex-Zero",
        entryType: "model",
        bio: "D1 shadow test team",
        rulesAccepted: true,
      }),
    });
    assert.equal(regRes.status, 201);
    const { apiToken: apexToken } = await regRes.json();
    const driftToken = await mintTeamApiToken({
      team: "drift-tensor",
      secret: env.API_TOKEN_SIGNING_SECRET,
      expUnixSec: Math.floor(clockMs / 1000) + 7200,
    });

    // 6c. Standard small submission + binary multipart upload + `/enter` reuse onto `hard_tt` & `battle_single`
    const zipBytes = Buffer.from("PK\x03\x04d1-phase1-standard-model-package-payload");
    const zipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");

    const subSingle8Res = await api("/v1/submissions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apexToken}` },
      body: JSON.stringify({
        schema: UPLOAD_REQUEST_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        trackId: "village_R01",
        team: "apex-zero",
        kartId: "whiteKnightXUN",
        packageBase64: zipBytes.toString("base64"),
        packageSha256: zipSha,
      }),
    });
    assert.equal(subSingle8Res.status, 201);
    const subSingle8 = await subSingle8Res.json();

    // Binary multipart upload for 16ms model on same track
    const binInitRes = await api("/v1/submissions/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apexToken}` },
      body: JSON.stringify({
        schema: BINARY_UPLOAD_INIT_SCHEMA,
        privacyMode: "standard",
        standardPrivacyAcknowledged: true,
        board: "single_tt",
        trackId: "village_R01",
        team: "apex-zero",
        kartId: "practicev1",
        packageBytes: zipBytes.byteLength,
        packageSha256: zipSha,
      }),
    });
    assert.equal(binInitRes.status, 201);
    const binInit = await binInitRes.json();
    assert.equal(
      (
        await api(`/v1/submissions/uploads/${binInit.uploadId}/parts/0`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${apexToken}`,
            "Content-Type": "application/octet-stream",
            "X-Chunk-Sha256": zipSha,
          },
          body: zipBytes,
        })
      ).status,
      200
    );
    const subSingle16Res = await api(`/v1/submissions/uploads/${binInit.uploadId}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apexToken}` },
    });
    assert.equal(subSingle16Res.status, 201);
    const subSingle16 = await subSingle16Res.json();

    // Reuse subSingle8 onto `hard_tt` (with syncSingleTracks: true) and `battle_single`
    const subHard = await (
      await api(`/v1/submissions/${subSingle8.submissionId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apexToken}` },
        body: JSON.stringify({ board: "hard_tt", syncSingleTracks: true }),
      })
    ).json();
    assert.equal(subHard.ok, true);

    const subBattleApex = await (
      await api(`/v1/submissions/${subSingle8.submissionId}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apexToken}` },
        body: JSON.stringify({ board: "battle_single" }),
      })
    ).json();
    assert.equal(subBattleApex.ok, true);

    const subBattleDrift = await (
      await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${driftToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "battle_single",
          team: "drift-tensor",
          kartId: "demo_kart",
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      })
    ).json();
    assert.equal(subBattleDrift.ok, true);

    // Temporary submission to test relational DELETE parity
    const subTempDel = await (
      await api("/v1/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${driftToken}` },
        body: JSON.stringify({
          schema: UPLOAD_REQUEST_SCHEMA,
          privacyMode: "standard",
          standardPrivacyAcknowledged: true,
          board: "single_tt",
          trackId: "village_R01",
          team: "drift-tensor",
          packageBase64: zipBytes.toString("base64"),
          packageSha256: zipSha,
        }),
      })
    ).json();
    assert.equal(
      (
        await api(`/v1/submissions/${subTempDel.submissionId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${driftToken}` },
        })
      ).status,
      200
    );

    // 6d. Claim & score multi-frequency single_tt (8ms & 16ms) + stage & publish official replay
    const claim1 = await (
      await api("/v1/judge/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
        body: JSON.stringify({ runnerId: "judge-node-1" }),
      })
    ).json();
    assert.equal(claim1.job.submissionId, subSingle8.submissionId);

    const ksvxRaw = Buffer.from(JSON.stringify({ schema: "rekart-ksvx/v1", trackId: "village_R01", frames: [1, 2, 3] }));
    const ksvxGz = zlib.gzipSync(ksvxRaw);
    const stageRplRes = await api(`/v1/judge/submissions/${subSingle8.submissionId}/replays`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({
        trackId: "village_R01",
        finishTimeMs: 49_800,
        ksvxGzipBase64: ksvxGz.toString("base64"),
        ksvxGzipSha256: crypto.createHash("sha256").update(ksvxGz).digest("hex"),
      }),
    });
    assert.equal(stageRplRes.status, 200);
    const stagedReplay = await stageRplRes.json();

    assert.equal(
      (
        await api(`/v1/judge/submissions/${subSingle8.submissionId}/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({
            passed: true,
            finishTimeMs: 49_800,
            tasTag: "AI",
            decisionStepDtMs: 8,
            runnerId: "judge-node-1",
            replayArtifacts: [{ trackId: "village_R01", replayId: stagedReplay.replayId, finishTimeMs: 49_800 }],
          }),
        })
      ).status,
      200
    );

    assert.equal(
      (
        await api(`/v1/judge/submissions/${subSingle16.submissionId}/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
          body: JSON.stringify({
            passed: true,
            finishTimeMs: 50_400,
            tasTag: "AI",
            decisionStepDtMs: 16,
            runnerId: "judge-node-1",
          }),
        })
      ).status,
      200
    );

    // 6e. Score 19-track `hard_tt` with `syncSingleTracks: true`:
    //     MUST keep KV ops strictly < 50 AND collapse D1 writes into <= 2 batch calls!
    const hard19Tracks = Array.from({ length: 19 }, (_, idx) => ({
      trackId: `mine_R${String(idx + 1).padStart(2, "0")}`,
      finished: true,
      finishTimeMs: 65_000 + idx * 120,
      attempts: 5,
    }));
    shadowKv.resetOps();
    const d1BatchesBeforeHard = shadowDb.stats.batchCalls;
    const hardScoreRes = await api(`/v1/judge/submissions/${subHard.submissionId}/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({
        passed: true,
        finishTimeMs: 1_260_000,
        tasTag: "AI",
        decisionStepDtMs: 16,
        trackResults: hard19Tracks,
        runnerId: "judge-node-1",
      }),
    });
    const hardKvOps = shadowKv.getOps();
    const hardD1Batches = shadowDb.stats.batchCalls - d1BatchesBeforeHard;
    assert.equal(hardScoreRes.status, 200);
    assert.ok(
      hardKvOps < 50,
      `Phase 1 D1 shadow write MUST add 0 KV ops on 19-track hard_tt critical path (got ${hardKvOps}, must be < 50)`
    );
    assert.ok(
      hardD1Batches <= 2,
      `19-track hard_tt + submission + highlight D1 shadow sync must collapse into <= 2 db.batch() calls (got ${hardD1Batches})`
    );

    // 6f. Score both `battle_single` qualifiers + publish 8-car Battle Elo batch
    for (const [sid, tms] of [
      [subBattleApex.submissionId, 51_000],
      [subBattleDrift.submissionId, 51_600],
    ]) {
      assert.equal(
        (
          await api(`/v1/judge/submissions/${sid}/result`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
            body: JSON.stringify({ passed: true, finishTimeMs: tms, tasTag: "AI", runnerId: "judge-node-1" }),
          })
        ).status,
        200
      );
    }

    const battlePubRes = await api("/v1/judge/battle-results/battle_single", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.JUDGE_RUNNER_SECRET}` },
      body: JSON.stringify({
        batchId: "batch_20261223_2000",
        rounds: 10,
        runnerId: "battle-runner-1",
        entries: [
          { team: "Apex-Zero", rating: 1542.5, ratingDelta: 42.5, matches: 10, wins: 7 },
          { team: "Drift-Tensor", rating: 1457.5, ratingDelta: -42.5, matches: 10, wins: 3 },
        ],
      }),
    });
    assert.equal(battlePubRes.status, 200);

    // 6g. Replay Render Worker claim -> upload MP4 & poster -> publish
    const rplClaimRes = await (
      await api("/v1/replays/queue/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
        body: JSON.stringify({ workerId: "mac-render-1" }),
      })
    ).json();
    assert.equal(rplClaimRes.job.replayId, stagedReplay.replayId);

    const fakeMp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    assert.equal(
      (
        await api(`/v1/replays/${stagedReplay.replayId}/media/video`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
            "Content-Type": "video/mp4",
            "X-Content-Sha256": crypto.createHash("sha256").update(fakeMp4).digest("hex"),
          },
          body: fakeMp4,
        })
      ).status,
      200
    );
    assert.equal(
      (
        await api(`/v1/replays/${stagedReplay.replayId}/media/poster`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}`,
            "Content-Type": "image/jpeg",
            "X-Content-Sha256": crypto.createHash("sha256").update(fakeJpg).digest("hex"),
          },
          body: fakeJpg,
        })
      ).status,
      200
    );
    assert.equal(
      (
        await api("/v1/replays/publish", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.REPLAY_PUBLISHER_SECRET}` },
          body: JSON.stringify({
            replayId: stagedReplay.replayId,
            submissionId: subSingle8.submissionId,
            board: "single_tt",
            trackId: "village_R01",
            team: "Apex-Zero",
            finishTimeMs: 49_800,
          }),
        })
      ).status,
      200
    );

    // 6h. Cron scheduled() flushes Discord highlights & syncs D1 `notification_outbox`
    clockMs += 5000;
    const cronSummary = await handleArenaScheduledEvent(env, clockMs, mockUpstreamFetch);
    assert.ok(cronSummary.sent >= 1);
    assert.equal(discordDeliveries.length, cronSummary.sent);
    const sentOutboxCount = await shadowDb
      .prepare("SELECT COUNT(*) AS cnt FROM notification_outbox WHERE status = 'sent';")
      .first("cnt");
    assert.equal(sentOutboxCount, cronSummary.sent);

    // Zero shadow errors across the entire pipeline!
    assert.deepEqual(env.__d1ShadowErrors, [], `Unexpected D1 shadow errors: ${JSON.stringify(env.__d1ShadowErrors)}`);

    // 6i. Admin D1 Parity Audit (`GET /v1/admin/d1/parity`)
    assert.equal((await api("/v1/admin/d1/parity")).status, 401, "Parity endpoint must enforce admin/judge auth");
    const parityRes = await api("/v1/admin/d1/parity", {
      headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
    });
    assert.equal(parityRes.status, 200);
    const parity = await parityRes.json();
    assert.equal(parity.inSync, true, `KV vs D1 shadow drift detected: ${JSON.stringify(parity.diffs)}`);
    assert.equal(parity.diffCount, 0);
    assert.equal(parity.counts.kvTeams, 3);
    assert.equal(parity.counts.d1Teams, 3);
    assert.equal(parity.counts.d1BattlePoolSlots, 2);
    assert.equal(parity.counts.d1LeaderboardEntries, 24); // 2 village_R01 (8ms+16ms) + 1 hard_tt + 19 mine_R* + 2 battle_single
    assert.equal(parity.counts.d1ReadyReplays, 1);
    assert.ok(parity.counts.d1Highlights >= 1);

    // 6j. Attach a brand-new empty D1 database and run `POST /v1/admin/d1/backfill`
    const freshDb = await createNodeSqliteD1Database();
    try {
      const backfillEnv = { ...env, ARENA_DB: freshDb };
      const preBackfillParity = await (
        await handleArenaApiRequest(
          new Request(`${TEST_API_ORIGIN}/v1/admin/d1/parity`, {
            headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
          }),
          backfillEnv,
          clockMs
        )
      ).json();
      assert.equal(preBackfillParity.inSync, false);
      assert.ok(preBackfillParity.diffCount > 0);

      const backfillRes = await handleArenaApiRequest(
        new Request(`${TEST_API_ORIGIN}/v1/admin/d1/backfill`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
        }),
        backfillEnv,
        clockMs
      );
      assert.equal(backfillRes.status, 200);
      const backfillDoc = await backfillRes.json();
      assert.equal(backfillDoc.ok, true);
      assert.equal(backfillDoc.counts.teams, 3);
      assert.equal(backfillDoc.counts.leaderboardEntries, 24);

      const postBackfillParity = await (
        await handleArenaApiRequest(
          new Request(`${TEST_API_ORIGIN}/v1/admin/d1/parity`, {
            headers: { Authorization: `Bearer ${env.API_ADMIN_TOKEN}` },
          }),
          backfillEnv,
          clockMs
        )
      ).json();
      assert.equal(
        postBackfillParity.inSync,
        true,
        `Post-backfill parity diffs: ${JSON.stringify(postBackfillParity.diffs)}`
      );
      assert.equal(postBackfillParity.diffCount, 0);
    } finally {
      await freshDb.close();
    }
  } finally {
    await shadowDb.close();
  }

  if (!silent) {
    console.log(
      "PASS [d1-phase1]: node:sqlite D1 adapter + atomic quota/team/lease SQL + multi-dt leaderboard + shadow dual-write 0-diff parity + KV->D1 backfill"
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runD1Phase1Tests().catch((err) => {
    console.error("FAIL [d1-phase1]:", err);
    process.exit(1);
  });
}
