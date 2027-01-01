/*
 * ReKart Arena — Cloudflare D1 Transactional Repository, Shadow Dual-Write & KV Parity Engine
 *
 * Pure Web-standard ESM (ZERO `node:*` imports) so it runs identically inside:
 *   - Cloudflare Workers (`workerd`) against live `env.ARENA_DB`
 *   - Node.js 22+ tests against `createNodeSqliteD1Database()` (`node:sqlite`)
 */

import {
  BATTLE_BOARD_IDS,
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  DAILY_COMPUTE_POINTS_LIMIT,
  DEFAULT_JUDGE_LEASE_MS,
  DEFAULT_REPLAY_LEASE_MS,
  DEFAULT_SINGLE_TT_TRACK,
  MAX_JUDGE_ATTEMPTS,
  MAX_REPLAY_RENDER_ATTEMPTS,
  MAX_TEAMS_PER_OWNER,
  PRIVACY_MODE_STANDARD,
  REPLAY_INDEX_KV_KEY,
  RETENTION_TTL_SECONDS,
  TIME_TRIAL_BOARD_IDS,
} from "../config/constants.mjs";

// Year 3000 UTC in milliseconds — used for non-expiring config/attestation rows in `ephemeral_locks`.
export const NON_EXPIRING_LOCK_MS = 32_503_680_000_000;
import {
  highlightsStorageKey,
  leaderboardEntryKey,
  listConfiguredNotificationChannels,
  normalizeDecisionStepDtMs,
} from "../../record-events.mjs";
import { kvReadJson } from "../lib/http.mjs";
import { getUtc8DateKey } from "../lib/time-utc8.mjs";

export function resolveD1Database(env) {
  const db = env && env.ARENA_DB ? env.ARENA_DB : null;
  return db && typeof db.prepare === "function" && typeof db.batch === "function" ? db : null;
}

/**
 * Resolve active D1 operating mode from `env.D1_MODE` + `env.ARENA_DB`:
 *   - `"disabled"`:          pure KV mode (`ARENA_DB` unbound, or `D1_MODE` = `"disabled"`/`"kv_only"`/`"off"`/`"0"`)
 *   - `"shadow_dual_write"`: Phase 1 default when `ARENA_DB` is bound (KV primary + async D1 shadow dual-write)
 *   - `"d1_primary"`:        Phase 2 cutover (`D1_MODE` = `"primary"`/`"d1_primary"`) — D1 primary read/write + async KV fallback mirror
 *   - `"d1_only"`:           Phase 2 pure D1 (`D1_MODE` = `"d1_only"`) — D1 primary read/write, zero KV relational mirror writes
 */
export function resolveD1Mode(env) {
  const db = resolveD1Database(env);
  if (!db) return "disabled";
  const raw = String((env && env.D1_MODE) || "").trim().toLowerCase();
  if (raw === "disabled" || raw === "kv_only" || raw === "off" || raw === "0") {
    return "disabled";
  }
  if (raw === "d1_only" || raw === "primary_only") {
    return "d1_only";
  }
  if (raw === "primary" || raw === "d1_primary" || raw === "primary_kv_mirror") {
    return "d1_primary";
  }
  return "shadow_dual_write";
}

export function isD1PrimaryEnabled(env) {
  const mode = resolveD1Mode(env);
  return mode === "d1_primary" || mode === "d1_only";
}

export function isD1KvMirrorEnabled(env) {
  if (resolveD1Mode(env) !== "d1_primary") return false;
  const rawMirror = String((env && env.D1_KV_FALLBACK_MIRROR) || "").trim().toLowerCase();
  return rawMirror !== "0" && rawMirror !== "false" && rawMirror !== "off";
}

export function getPrimaryD1(env) {
  return isD1PrimaryEnabled(env) ? resolveD1Database(env) : null;
}

/**
 * Schedule a non-blocking Phase-1 shadow write to D1 when running in `shadow_dual_write` mode.
 * Automatically becomes a no-op when `D1_MODE` is `d1_primary`, `d1_only`, or `disabled`.
 */
export async function scheduleD1ShadowSync(env, ctx, taskFn) {
  if (resolveD1Mode(env) !== "shadow_dual_write") return false;
  const db = resolveD1Database(env);
  if (!db || typeof taskFn !== "function") return false;

  const run = async () => {
    try {
      await taskFn(db);
    } catch (err) {
      if (env && Array.isArray(env.__d1ShadowErrors)) {
        env.__d1ShadowErrors.push(err && err.message ? err.message : String(err));
      }
    }
  };

  if (env && String(env.D1_SHADOW_SYNC_MODE || "").trim() === "await") {
    await run();
    return true;
  }
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(run());
    return true;
  }
  await run();
  return true;
}

/**
 * Schedule a non-blocking Phase-2 fallback mirror write from D1 primary -> KV (`ARENA_STORE`)
 * so flipping `D1_MODE` back to `disabled` / `shadow_dual_write` rolls back instantaneously.
 */
export async function scheduleKvFallbackMirror(env, ctx, taskFn) {
  if (!isD1KvMirrorEnabled(env)) return false;
  const store = env && env.ARENA_STORE ? env.ARENA_STORE : null;
  if (!store || typeof taskFn !== "function") return false;

  const run = async () => {
    try {
      await taskFn(store);
    } catch (err) {
      if (env && Array.isArray(env.__kvMirrorErrors)) {
        env.__kvMirrorErrors.push(err && err.message ? err.message : String(err));
      }
    }
  };

  if (env && String(env.D1_SHADOW_SYNC_MODE || "").trim() === "await") {
    await run();
    return true;
  }
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(run());
    return true;
  }
  await run();
  return true;
}

function parseIsoToMs(iso, fallbackMs) {
  if (typeof iso === "string" && iso.trim()) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return Math.trunc(Number(fallbackMs) || Date.now());
}

function normalizeTas(raw) {
  return String(raw || "AI").trim().toUpperCase() === "TAS" ? "TAS" : "AI";
}

// ============================================================================
// 1. Atomic Daily Quota (eliminates KV `quota:<team>:<day>` RMW bypass)
// ============================================================================

export async function deductDailyQuotaD1(
  db,
  {
    teamKey,
    utc8Day,
    costPoints,
    limit = DAILY_COMPUTE_POINTS_LIMIT,
    nowMs = Date.now(),
  }
) {
  const normTeam = String(teamKey || "").trim().toLowerCase();
  const pts = Math.max(0, Math.trunc(Number(costPoints) || 0));
  const cap = Math.max(1, Math.trunc(Number(limit) || DAILY_COMPUTE_POINTS_LIMIT));
  if (pts > cap) {
    const cur = await getDailyQuotaD1(db, normTeam, utc8Day);
    return { ok: false, usedPoints: cur, remainingPoints: Math.max(0, cap - cur) };
  }

  const row = await db
    .prepare(
      `INSERT INTO daily_quotas (team_key, utc8_day, used_points, updated_at_ms)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(team_key, utc8_day) DO UPDATE
         SET used_points = daily_quotas.used_points + excluded.used_points,
             updated_at_ms = excluded.updated_at_ms
       WHERE daily_quotas.used_points + excluded.used_points <= ?5
       RETURNING used_points;`
    )
    .bind(normTeam, utc8Day, pts, Math.trunc(nowMs), cap)
    .first();

  if (!row) {
    const cur = await getDailyQuotaD1(db, normTeam, utc8Day);
    return {
      ok: false,
      usedPoints: cur,
      remainingPoints: Math.max(0, cap - cur),
    };
  }
  const nextUsed = Number(row.used_points) || 0;
  return {
    ok: true,
    usedPoints: nextUsed,
    remainingPoints: Math.max(0, cap - nextUsed),
  };
}

export async function syncDailyQuotaSnapshotD1(db, { teamKey, utc8Day, usedPoints, nowMs = Date.now() }) {
  const normTeam = String(teamKey || "").trim().toLowerCase();
  const used = Math.max(0, Math.trunc(Number(usedPoints) || 0));
  await db
    .prepare(
      `INSERT INTO daily_quotas (team_key, utc8_day, used_points, updated_at_ms)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(team_key, utc8_day) DO UPDATE
         SET used_points = MAX(daily_quotas.used_points, excluded.used_points),
             updated_at_ms = excluded.updated_at_ms;`
    )
    .bind(normTeam, utc8Day, used, Math.trunc(nowMs))
    .run();
}

export async function getDailyQuotaD1(db, teamKey, utc8Day) {
  const row = await db
    .prepare("SELECT used_points FROM daily_quotas WHERE team_key = ?1 AND utc8_day = ?2;")
    .bind(String(teamKey || "").trim().toLowerCase(), utc8Day)
    .first();
  return row ? Number(row.used_points) || 0 : 0;
}

// ============================================================================
// 2. Teams Registry (eliminates single-key `registry:teams:v1` lost updates)
// ============================================================================

export function buildUpsertTeamStatement(db, rec, nowMs = Date.now()) {
  const teamSlug = String(rec.teamSlug || rec.slug || "").trim();
  const teamKey = teamSlug.toLowerCase();
  const createdAt = rec.createdAt || rec.registeredAt || new Date(nowMs).toISOString();
  const updatedAt = rec.updatedAt || createdAt;
  const createdAtMs = parseIsoToMs(createdAt, nowMs);
  const updatedAtMs = parseIsoToMs(updatedAt, nowMs);
  return db
    .prepare(
      `INSERT INTO teams (
         team_key, team_slug, owner_hash, entry_type, skill_level, bio,
         repo_url, model_arch, preferred_driver_id, preferred_color_id,
         seeded, created_at, updated_at, created_at_ms, updated_at_ms
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
       ON CONFLICT(team_key) DO UPDATE SET
         team_slug = excluded.team_slug,
         owner_hash = CASE
           WHEN teams.seeded = 1 OR teams.owner_hash = excluded.owner_hash THEN excluded.owner_hash
           ELSE teams.owner_hash
         END,
         entry_type = excluded.entry_type,
         skill_level = excluded.skill_level,
         bio = excluded.bio,
         repo_url = excluded.repo_url,
         model_arch = excluded.model_arch,
         preferred_driver_id = excluded.preferred_driver_id,
         preferred_color_id = excluded.preferred_color_id,
         seeded = CASE WHEN teams.seeded = 0 THEN 0 ELSE excluded.seeded END,
         updated_at = excluded.updated_at,
         updated_at_ms = excluded.updated_at_ms;`
    )
    .bind(
      teamKey,
      teamSlug,
      String(rec.ownerHash || "0".repeat(32)),
      String(rec.entryType || "model"),
      rec.skillLevel ? String(rec.skillLevel) : null,
      String(rec.bio || ""),
      rec.repoUrl ? String(rec.repoUrl) : null,
      rec.modelArch ? String(rec.modelArch) : null,
      rec.preferredDriverId ? String(rec.preferredDriverId) : null,
      Number.isInteger(rec.preferredColorId) ? rec.preferredColorId : null,
      rec.seeded === true ? 1 : 0,
      createdAt,
      updatedAt,
      createdAtMs,
      updatedAtMs
    );
}

export async function registerOrUpdateTeamAtomicD1(
  db,
  rec,
  {
    maxTeamsPerOwner = MAX_TEAMS_PER_OWNER,
    allowSeededTakeover = true,
    limitErrorCode = "TEAM_LIMIT_REACHED",
    limitStatus = 409,
    nowMs = Date.now(),
  } = {}
) {
  const teamSlug = String(rec.teamSlug || "").trim();
  const teamKey = teamSlug.toLowerCase();
  const ownerHash = String(rec.ownerHash || "");

  const existing = await db
    .prepare("SELECT * FROM teams WHERE team_key = ?1;")
    .bind(teamKey)
    .first();

  if (existing && (existing.seeded === 0 || !allowSeededTakeover) && existing.owner_hash !== ownerHash) {
    return { ok: false, code: "TEAM_SLUG_TAKEN", status: 409 };
  }

  const createdAt = existing ? existing.created_at : rec.createdAt || rec.registeredAt || new Date(nowMs).toISOString();
  const updatedAt = rec.updatedAt || new Date(nowMs).toISOString();
  const createdAtMs = existing ? Number(existing.created_at_ms) || parseIsoToMs(createdAt, nowMs) : parseIsoToMs(createdAt, nowMs);
  const updatedAtMs = parseIsoToMs(updatedAt, nowMs);
  const effectiveSlug = existing && existing.seeded === 0 ? String(existing.team_slug || teamSlug) : teamSlug;

  if (!existing) {
    // Single-SQL atomic insert guarded by BOTH slug uniqueness and per-owner cap (< maxTeamsPerOwner)
    const inserted = await db
      .prepare(
        `INSERT INTO teams (
           team_key, team_slug, owner_hash, entry_type, skill_level, bio,
           repo_url, model_arch, preferred_driver_id, preferred_color_id,
           seeded, created_at, updated_at, created_at_ms, updated_at_ms
         )
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12, ?13, ?14
         WHERE NOT EXISTS (SELECT 1 FROM teams WHERE team_key = ?1)
           AND (SELECT COUNT(*) FROM teams WHERE owner_hash = ?3 AND seeded = 0) < ?15
         RETURNING *;
        `
      )
      .bind(
        teamKey,
        effectiveSlug,
        ownerHash,
        String(rec.entryType || "model"),
        rec.skillLevel ? String(rec.skillLevel) : null,
        String(rec.bio || ""),
        rec.repoUrl ? String(rec.repoUrl) : null,
        rec.modelArch ? String(rec.modelArch) : null,
        rec.preferredDriverId ? String(rec.preferredDriverId) : null,
        Number.isInteger(rec.preferredColorId) ? rec.preferredColorId : null,
        createdAt,
        updatedAt,
        createdAtMs,
        updatedAtMs,
        maxTeamsPerOwner
      )
      .first();

    if (!inserted) {
      const raceExisting = await db.prepare("SELECT owner_hash, seeded FROM teams WHERE team_key = ?1;").bind(teamKey).first();
      if (raceExisting && raceExisting.owner_hash !== ownerHash) {
        return { ok: false, code: "TEAM_SLUG_TAKEN", status: 409 };
      }
      const cntRow = await db
        .prepare("SELECT COUNT(*) AS cnt FROM teams WHERE owner_hash = ?1 AND seeded = 0;")
        .bind(ownerHash)
        .first();
      return {
        ok: false,
        code: limitErrorCode,
        status: limitStatus,
        ownedCount: Number(cntRow && cntRow.cnt) || maxTeamsPerOwner,
      };
    }
    return { ok: true, created: true, row: inserted, previousRow: null };
  }

  if (existing.seeded === 1) {
    const countRow = await db
      .prepare("SELECT COUNT(*) AS cnt FROM teams WHERE owner_hash = ?1 AND seeded = 0 AND team_key != ?2;")
      .bind(ownerHash, teamKey)
      .first();
    const ownedCount = Number(countRow && countRow.cnt) || 0;
    if (ownedCount >= maxTeamsPerOwner) {
      return { ok: false, code: limitErrorCode, status: limitStatus, ownedCount };
    }
  }

  await buildUpsertTeamStatement(
    db,
    {
      ...rec,
      teamSlug: effectiveSlug,
      seeded: false,
      createdAt,
      updatedAt,
    },
    nowMs
  ).run();

  const updatedRow = await db.prepare("SELECT * FROM teams WHERE team_key = ?1;").bind(teamKey).first();
  return {
    ok: true,
    created: existing.seeded === 1,
    row: updatedRow,
    previousRow: existing,
  };
}

export async function syncTeamsListD1(db, teams, nowMs = Date.now()) {
  const list = (Array.isArray(teams) ? teams : []).filter((t) => t && t.teamSlug);
  if (list.length === 0) return 0;
  const stmts = list.map((t) => buildUpsertTeamStatement(db, t, nowMs));
  await db.batch(stmts);
  return stmts.length;
}

// ============================================================================
// 3. Blobs, Submissions & Atomic Judge Queue Lease Claiming
// ============================================================================

function resolveSubmissionQueueState(meta) {
  const st = String((meta && meta.status) || "");
  if (st === "scored" || st === "failed" || st === "deleted") return "done";
  if (st === "running") return "running";
  if (st.startsWith("queued")) return "queued";
  return "none";
}

export function buildBlobAndSubmissionUpsertStatements(db, meta, envelopeHeaderJson = null, nowMs = Date.now()) {
  const blobId = String(meta.blobId || meta.submissionId);
  const isStandard = meta.privacyMode === PRIVACY_MODE_STANDARD;
  const byteLength = Number(isStandard ? meta.packageBytes : meta.ciphertextBytes) || 0;
  const sha256 = String((isStandard ? meta.packageSha256 : meta.ciphertextSha256) || "");
  const isPermanent = meta.retentionPolicy === "permanent_until_purge" ? 1 : 0;
  const receivedAt = meta.receivedAt || new Date(nowMs).toISOString();
  const receivedAtMs = parseIsoToMs(receivedAt, nowMs);
  const expiresAtMs = isPermanent ? null : receivedAtMs + RETENTION_TTL_SECONDS * 1000;

  const blobStmt = db
    .prepare(
      `INSERT INTO blobs (
         blob_id, privacy_mode, payload_kind, storage_backend, r2_key,
         part_count, cipher_chunks, byte_length, sha256, envelope_header_json,
         is_permanent, expires_at_ms, created_at_ms
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
       ON CONFLICT(blob_id) DO UPDATE SET
         storage_backend = CASE
           WHEN blobs.storage_backend = 'r2' THEN 'r2'
           ELSE excluded.storage_backend
         END,
         r2_key = COALESCE(excluded.r2_key, blobs.r2_key),
         envelope_header_json = COALESCE(excluded.envelope_header_json, blobs.envelope_header_json),
         is_permanent = MAX(blobs.is_permanent, excluded.is_permanent),
         expires_at_ms = CASE
           WHEN MAX(blobs.is_permanent, excluded.is_permanent) = 1 THEN NULL
           ELSE MAX(COALESCE(blobs.expires_at_ms, 0), COALESCE(excluded.expires_at_ms, 0))
         END;`
    )
    .bind(
      blobId,
      String(meta.privacyMode || PRIVACY_MODE_STANDARD),
      String(meta.payloadKind || (isStandard ? "standard_zip" : "tee_ciphertext")),
      String(meta.storageBackend || "kv-binary"),
      meta.r2Key ? String(meta.r2Key) : null,
      Math.max(1, Number(meta.partCount) || 1),
      Math.max(1, Number(meta.cipherChunks) || 1),
      byteLength,
      sha256,
      envelopeHeaderJson ? String(envelopeHeaderJson) : null,
      isPermanent,
      expiresAtMs,
      receivedAtMs
    );

  const evalObj = meta.evaluation && typeof meta.evaluation === "object" ? meta.evaluation : null;
  const passed = evalObj && typeof evalObj.passed === "boolean" ? (evalObj.passed ? 1 : 0) : null;
  const finishTimeMs =
    evalObj && Number.isFinite(Number(evalObj.finishTimeMs)) && Number(evalObj.finishTimeMs) > 0
      ? Math.round(Number(evalObj.finishTimeMs))
      : null;
  const tasTag = evalObj && evalObj.tasTag ? normalizeTas(evalObj.tasTag) : null;
  const decisionDt =
    evalObj && tasTag === "AI"
      ? normalizeDecisionStepDtMs(
          evalObj.decisionStepDtMs ?? (evalObj.metrics && evalObj.metrics.decisionStepDtMs),
          16
        )
      : null;
  const evaluatedAt = evalObj && evalObj.evaluatedAt ? String(evalObj.evaluatedAt) : null;
  const evaluatedAtMs = evaluatedAt ? parseIsoToMs(evaluatedAt, nowMs) : null;
  const queueState = resolveSubmissionQueueState(meta);
  const normTeam = String(meta.team || "").trim().toLowerCase();

  const subStmt = db
    .prepare(
      `INSERT INTO submissions (
         submission_id, source_submission_id, team_key, team_display, blob_id,
         phase, board, track_id, privacy_mode, queue_tier, payload_kind,
         submission_kind, sync_single_tracks, engine_id, kart_id, driver_id,
         official_color_id, status, queue_state, claimed_by, claimed_at_ms,
         lease_expires_at_ms, attempts, passed, finish_time_ms, tas_tag,
         decision_step_dt_ms, cost_points, retention_policy, utc8_day,
         received_at, received_at_ms, evaluated_at, evaluated_at_ms,
         meta_json, eval_json
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
         ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30,
         ?31, ?32, ?33, ?34, ?35, ?36
       )
       ON CONFLICT(submission_id) DO UPDATE SET
         status = excluded.status,
         queue_state = excluded.queue_state,
         claimed_by = excluded.claimed_by,
         claimed_at_ms = excluded.claimed_at_ms,
         lease_expires_at_ms = excluded.lease_expires_at_ms,
         attempts = MAX(submissions.attempts, excluded.attempts),
         passed = COALESCE(excluded.passed, submissions.passed),
         finish_time_ms = COALESCE(excluded.finish_time_ms, submissions.finish_time_ms),
         tas_tag = COALESCE(excluded.tas_tag, submissions.tas_tag),
         decision_step_dt_ms = COALESCE(excluded.decision_step_dt_ms, submissions.decision_step_dt_ms),
         evaluated_at = COALESCE(excluded.evaluated_at, submissions.evaluated_at),
         evaluated_at_ms = COALESCE(excluded.evaluated_at_ms, submissions.evaluated_at_ms),
         meta_json = excluded.meta_json,
         eval_json = COALESCE(excluded.eval_json, submissions.eval_json);`
    )
    .bind(
      String(meta.submissionId),
      meta.sourceSubmissionId ? String(meta.sourceSubmissionId) : null,
      normTeam,
      String(meta.teamDisplay || meta.team || normTeam),
      blobId,
      String(meta.phase || "phase0_prep"),
      String(meta.board),
      meta.trackId ? String(meta.trackId) : null,
      String(meta.privacyMode || PRIVACY_MODE_STANDARD),
      String(meta.queueTier || "standard_instant"),
      String(meta.payloadKind || (isStandard ? "standard_zip" : "tee_ciphertext")),
      meta.submissionKind === "tas" ? "tas" : "model",
      meta.syncSingleTracks === true ? 1 : 0,
      String(meta.engineId || "rekart_phys"),
      meta.kartId ? String(meta.kartId) : null,
      meta.driverId ? String(meta.driverId) : null,
      Number.isInteger(meta.officialColorId) ? meta.officialColorId : null,
      String(meta.status || "queued_standard_instant"),
      queueState,
      meta.claimedBy ? String(meta.claimedBy) : null,
      meta.claimedAt ? parseIsoToMs(meta.claimedAt, nowMs) : null,
      Number(meta.leaseExpiresAtMs || meta.leaseExpiresAt || 0) || 0,
      Math.max(0, Math.trunc(Number(meta.attempts) || 0)),
      passed,
      finishTimeMs,
      tasTag,
      decisionDt,
      Math.max(0, Math.trunc(Number(meta.costPoints) || 0)),
      String(meta.retentionPolicy || "ttl_45d"),
      String(meta.utc8Day || getUtc8DateKey(receivedAtMs)),
      receivedAt,
      receivedAtMs,
      evaluatedAt,
      evaluatedAtMs,
      JSON.stringify(meta),
      evalObj ? JSON.stringify(evalObj) : null
    );

  return [blobStmt, subStmt];
}

export async function upsertBlobAndSubmissionD1(db, meta, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const stmts = buildBlobAndSubmissionUpsertStatements(db, meta, opts.envelopeHeaderJson || null, nowMs);
  if (opts.quotaUsedPoints !== undefined && opts.utc8Day) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO daily_quotas (team_key, utc8_day, used_points, updated_at_ms)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(team_key, utc8_day) DO UPDATE
             SET used_points = MAX(daily_quotas.used_points, excluded.used_points),
                 updated_at_ms = excluded.updated_at_ms;`
        )
        .bind(
          String(meta.team || "").trim().toLowerCase(),
          String(opts.utc8Day),
          Math.max(0, Math.trunc(Number(opts.quotaUsedPoints) || 0)),
          Math.trunc(nowMs)
        )
    );
  }
  await db.batch(stmts);
}

/**
 * Atomically reset an existing non-deleted submission back to `queue_state = 'queued'`
 * (`attempts = 0`, `passed = NULL`, `eval_json = NULL`) for post-infra-fix re-evaluation
 * without deducting any daily team quota or disturbing existing leaderboard entries.
 */
export async function requeueSubmissionD1(db, submissionId, nextMeta, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const blobId = String((nextMeta && nextMeta.blobId) || submissionId);
  const nextStatus = String(
    (nextMeta && nextMeta.status) ||
      (nextMeta && nextMeta.privacyMode === PRIVACY_MODE_CONFIDENTIAL
        ? "queued_confidential_batch"
        : "queued_standard_instant")
  );
  const nextExpMs = Math.trunc(nowMs + RETENTION_TTL_SECONDS * 1000);
  await db.batch([
    db
      .prepare(
        `UPDATE blobs
         SET expires_at_ms = CASE
           WHEN is_permanent = 1 THEN NULL
           ELSE MAX(COALESCE(expires_at_ms, 0), ?1)
         END
         WHERE blob_id = ?2;`
      )
      .bind(nextExpMs, blobId),
    db
      .prepare(
        `UPDATE submissions
         SET status = ?1,
             queue_state = 'queued',
             claimed_by = NULL,
             claimed_at_ms = NULL,
             lease_expires_at_ms = 0,
             attempts = 0,
             passed = NULL,
             finish_time_ms = NULL,
             tas_tag = NULL,
             decision_step_dt_ms = NULL,
             evaluated_at = NULL,
             evaluated_at_ms = NULL,
             meta_json = ?2,
             eval_json = NULL
         WHERE submission_id = ?3 AND status != 'deleted';`
      )
      .bind(nextStatus, JSON.stringify(nextMeta), String(submissionId)),
  ]);
}

/**
 * Single-statement atomic Judge Queue lease claim (zero double-claim, zero lost queue pushes,
 * zero 20-item head-of-line scan cap).
 */
export async function claimNextJudgeJobD1(
  db,
  {
    privacyMode,
    expectedPayloadKind = null,
    runnerId,
    leaseMs = DEFAULT_JUDGE_LEASE_MS,
    boards = null,
    maxAttempts = MAX_JUDGE_ATTEMPTS,
    nowMs = Date.now(),
  }
) {
  const leaseExpiresAtMs = Math.trunc(nowMs + leaseMs);
  const boardList = Array.isArray(boards) && boards.length > 0 ? boards.map(String) : null;
  const nowIso = new Date(nowMs).toISOString();

  // Auto-fail any expired running leases that already exhausted maxAttempts before claiming
  const expiredExhausted = await db
    .prepare(
      `SELECT submission_id, meta_json, attempts
       FROM submissions
       WHERE privacy_mode = ?1
         AND queue_state = 'running'
         AND lease_expires_at_ms <= ?2
         AND attempts >= ?3;`
    )
    .bind(privacyMode, Math.trunc(nowMs), maxAttempts)
    .all();
  if (expiredExhausted.results.length > 0) {
    const failEval = {
      passed: false,
      failureCode: "JUDGE_MAX_RETRIES_EXCEEDED",
      failureReason: "Judge worker lease expired after maximum retry attempts",
      evaluatedAt: nowIso,
    };
    const failStmts = expiredExhausted.results.map((expRow) => {
      let parsedMeta = {};
      try {
        parsedMeta = JSON.parse(expRow.meta_json || "{}");
      } catch {
        parsedMeta = { submissionId: expRow.submission_id };
      }
      const nextMeta = { ...parsedMeta, status: "failed", evaluation: failEval };
      return db
        .prepare(
          `UPDATE submissions
           SET status = 'failed',
               queue_state = 'done',
               passed = 0,
               evaluated_at = ?1,
               evaluated_at_ms = ?2,
               meta_json = ?3,
               eval_json = ?4
           WHERE submission_id = ?5;`
        )
        .bind(nowIso, Math.trunc(nowMs), JSON.stringify(nextMeta), JSON.stringify(failEval), expRow.submission_id);
    });
    await db.batch(failStmts);
  }

  let extraClauses = "";
  const extraBinds = [];
  let nextParamIdx = 6;
  if (expectedPayloadKind) {
    extraClauses += ` AND payload_kind = ?${nextParamIdx}`;
    extraBinds.push(String(expectedPayloadKind));
    nextParamIdx += 1;
  }
  if (boardList) {
    const placeholders = boardList.map((_, idx) => `?${nextParamIdx + idx}`).join(", ");
    extraClauses += ` AND board IN (${placeholders})`;
    extraBinds.push(...boardList);
  }

  const row = await db
    .prepare(
      `UPDATE submissions
       SET status = 'running',
           queue_state = 'running',
           claimed_by = ?1,
           claimed_at_ms = ?2,
           lease_expires_at_ms = ?3,
           attempts = attempts + 1
       WHERE submission_id = (
         SELECT submission_id
         FROM submissions
         WHERE privacy_mode = ?4
           AND attempts < ?5
           AND (
             queue_state = 'queued'
             OR (queue_state = 'running' AND lease_expires_at_ms <= ?2)
           )
           ${extraClauses}
         ORDER BY received_at_ms ASC, submission_id ASC
         LIMIT 1
       )
       RETURNING *;`
    )
    .bind(String(runnerId), Math.trunc(nowMs), leaseExpiresAtMs, String(privacyMode), maxAttempts, ...extraBinds)
    .first();

  if (!row) return null;

  let parsedMeta = {};
  try {
    parsedMeta = JSON.parse(row.meta_json || "{}");
  } catch {
    parsedMeta = { submissionId: row.submission_id };
  }
  const updatedMeta = {
    ...parsedMeta,
    status: "running",
    runnerId: String(runnerId),
    claimedBy: String(runnerId),
    claimedAt: nowIso,
    leaseExpiresAt: leaseExpiresAtMs,
    attempts: Number(row.attempts) || 1,
  };
  const updatedMetaJson = JSON.stringify(updatedMeta);
  await db
    .prepare("UPDATE submissions SET meta_json = ?1 WHERE submission_id = ?2;")
    .bind(updatedMetaJson, row.submission_id)
    .run();

  return { ...row, meta_json: updatedMetaJson };
}

// ============================================================================
// 4. Leaderboards & Battle Pools (1 `db.batch()` call for 1 + 19 tracks!)
// ============================================================================

export function buildTimeTrialLeaderboardUpsertStatement(
  db,
  {
    phase,
    board,
    trackId = null,
    row,
    nowMs = Date.now(),
  }
) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const cleanTrack = board === "single_tt" ? String(trackId || DEFAULT_SINGLE_TT_TRACK).trim() : "";
  const teamKey = String(row.teamKey || row.team || "").trim().toLowerCase();
  const teamDisplay = String(row.team || teamKey);
  const tasTag = normalizeTas(row.tasTag);
  const decisionDt = tasTag === "AI" ? normalizeDecisionStepDtMs(row.decisionStepDtMs, 16) : null;
  const entryKey = leaderboardEntryKey(teamKey, tasTag, decisionDt);
  const finishTimeMs = Math.round(Number(row.finishTimeMs));
  const evaluatedAt = String(row.evaluatedAt || new Date(nowMs).toISOString());

  return db
    .prepare(
      `INSERT INTO leaderboard_entries (
         phase, board, track_id, entry_key, team_key, team_display,
         tas_tag, decision_step_dt_ms, submission_id, kart_id,
         finish_time_ms, rating, rating_delta, matches, wins,
         replay_id, has_ksv, replay_count, tas_timing_json,
         evaluated_at, updated_at_ms, entry_json
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5, ?6,
         ?7, ?8, ?9, ?10,
         ?11, NULL, NULL, NULL, NULL,
         ?12, ?13, ?14, ?15,
         ?16, ?17, ?18
       )
       ON CONFLICT(phase, board, track_id, entry_key) DO UPDATE SET
         team_display = excluded.team_display,
         submission_id = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.submission_id
           ELSE leaderboard_entries.submission_id
         END,
         kart_id = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.kart_id
           ELSE leaderboard_entries.kart_id
         END,
         finish_time_ms = MIN(leaderboard_entries.finish_time_ms, excluded.finish_time_ms),
         replay_id = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.replay_id
           ELSE leaderboard_entries.replay_id
         END,
         has_ksv = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.has_ksv
           ELSE leaderboard_entries.has_ksv
         END,
         replay_count = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.replay_count
           ELSE leaderboard_entries.replay_count
         END,
         tas_timing_json = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.tas_timing_json
           ELSE leaderboard_entries.tas_timing_json
         END,
         evaluated_at = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.evaluated_at
           ELSE leaderboard_entries.evaluated_at
         END,
         updated_at_ms = excluded.updated_at_ms,
         entry_json = CASE
           WHEN excluded.finish_time_ms < leaderboard_entries.finish_time_ms THEN excluded.entry_json
           ELSE leaderboard_entries.entry_json
         END;`
    )
    .bind(
      cleanPhase,
      String(board),
      cleanTrack,
      entryKey,
      teamKey,
      teamDisplay,
      tasTag,
      decisionDt,
      row.submissionId ? String(row.submissionId) : null,
      row.kartId ? String(row.kartId) : null,
      finishTimeMs,
      row.replayId ? String(row.replayId) : null,
      row.hasKsv === false ? 0 : 1,
      Math.max(1, Math.trunc(Number(row.replayCount) || 1)),
      row.tasTiming ? JSON.stringify(row.tasTiming) : null,
      evaluatedAt,
      Math.trunc(nowMs),
      JSON.stringify(row)
    );
}

export async function syncLeaderboardDocToD1(db, { phase, board, trackId = null, doc, nowMs = Date.now() }) {
  if (!doc || typeof doc !== "object") return 0;
  const cleanPhase = String(phase || doc.phase || "phase0_prep").trim();
  const cleanTrack = board === "single_tt" ? String(trackId || doc.trackId || DEFAULT_SINGLE_TT_TRACK).trim() : "";
  const isBattle = BATTLE_BOARD_IDS.has(board);
  const entries = Array.isArray(doc.entries) ? doc.entries : [];

  const stmts = [
    db
      .prepare("DELETE FROM leaderboard_entries WHERE phase = ?1 AND board = ?2 AND track_id = ?3;")
      .bind(cleanPhase, String(board), cleanTrack),
  ];

  if (isBattle) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO battle_board_meta (
             phase, board, updated_at, last_battle_at, last_roster_digest,
             last_batch_id, last_rounds, last_runner_id, recent_batch_ids_json, updated_at_ms
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
           ON CONFLICT(phase, board) DO UPDATE SET
             updated_at = excluded.updated_at,
             last_battle_at = excluded.last_battle_at,
             last_roster_digest = excluded.last_roster_digest,
             last_batch_id = excluded.last_batch_id,
             last_rounds = excluded.last_rounds,
             last_runner_id = excluded.last_runner_id,
             recent_batch_ids_json = excluded.recent_batch_ids_json,
             updated_at_ms = excluded.updated_at_ms;`
        )
        .bind(
          cleanPhase,
          String(board),
          doc.updatedAt || null,
          doc.lastBattleAt || null,
          doc.lastRosterDigest || null,
          doc.lastBatchId || null,
          Number.isInteger(doc.lastRounds) ? doc.lastRounds : null,
          doc.lastRunnerId || null,
          JSON.stringify(Array.isArray(doc.recentBatchIds) ? doc.recentBatchIds : []),
          Math.trunc(nowMs)
        )
    );

    for (const row of entries) {
      if (!row || !Number.isFinite(Number(row.rating))) continue;
      const teamKey = String(row.teamKey || row.team || "").trim().toLowerCase();
      if (!teamKey) continue;
      stmts.push(
        db
          .prepare(
            `INSERT INTO leaderboard_entries (
               phase, board, track_id, entry_key, team_key, team_display,
               tas_tag, decision_step_dt_ms, submission_id, kart_id,
               finish_time_ms, rating, rating_delta, matches, wins,
               replay_id, has_ksv, replay_count, tas_timing_json,
               evaluated_at, updated_at_ms, entry_json
             ) VALUES (
               ?1, ?2, '', ?3, ?3, ?4,
               'AI', ?5, ?6, ?7,
               NULL, ?8, ?9, ?10, ?11,
               NULL, 1, 1, NULL,
               ?12, ?13, ?14
             );`
          )
          .bind(
            cleanPhase,
            String(board),
            teamKey,
            String(row.team || teamKey),
            normalizeDecisionStepDtMs(row.decisionStepDtMs, 16),
            row.submissionId ? String(row.submissionId) : null,
            row.kartId ? String(row.kartId) : null,
            Number(row.rating),
            Number.isFinite(Number(row.ratingDelta)) ? Number(row.ratingDelta) : null,
            Number.isInteger(row.matches) ? row.matches : null,
            Number.isInteger(row.wins) ? row.wins : null,
            String(row.evaluatedAt || doc.updatedAt || new Date(nowMs).toISOString()),
            Math.trunc(nowMs),
            JSON.stringify(row)
          )
      );
    }
  } else {
    for (const row of entries) {
      if (!row || !Number.isFinite(Number(row.finishTimeMs)) || Number(row.finishTimeMs) <= 0) continue;
      stmts.push(
        buildTimeTrialLeaderboardUpsertStatement(db, {
          phase: cleanPhase,
          board,
          trackId: cleanTrack,
          row,
          nowMs,
        })
      );
    }
  }

  await db.batch(stmts);
  return entries.length;
}

export async function upsertBattlePoolSlotD1(db, { phase, board, slot }, nowMs = Date.now()) {
  if (!slot || !slot.submissionId) return;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const teamKey = String(slot.teamKey || slot.team || "").trim().toLowerCase();
  const activatedAt = slot.activatedAt || new Date(nowMs).toISOString();
  await db
    .prepare(
      `INSERT INTO battle_pool_slots (
         phase, board, team_key, team_display, submission_id, blob_id,
         kart_id, driver_id, official_color_id, privacy_mode,
         qualifier_time_ms, tas_tag, decision_step_dt_ms,
         activated_at, activated_at_ms, slot_json
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
       ON CONFLICT(phase, board, team_key) DO UPDATE SET
         team_display = excluded.team_display,
         submission_id = excluded.submission_id,
         blob_id = excluded.blob_id,
         kart_id = excluded.kart_id,
         driver_id = excluded.driver_id,
         official_color_id = excluded.official_color_id,
         privacy_mode = excluded.privacy_mode,
         qualifier_time_ms = excluded.qualifier_time_ms,
         tas_tag = excluded.tas_tag,
         decision_step_dt_ms = excluded.decision_step_dt_ms,
         activated_at = excluded.activated_at,
         activated_at_ms = excluded.activated_at_ms,
         slot_json = excluded.slot_json;`
    )
    .bind(
      cleanPhase,
      String(board),
      teamKey,
      String(slot.team || teamKey),
      String(slot.submissionId),
      String(slot.blobId || slot.submissionId),
      slot.kartId ? String(slot.kartId) : null,
      slot.driverId ? String(slot.driverId) : null,
      Number.isInteger(slot.officialColorId) ? slot.officialColorId : null,
      String(slot.privacyMode || PRIVACY_MODE_STANDARD),
      Number.isFinite(Number(slot.qualifierTimeMs)) ? Math.round(Number(slot.qualifierTimeMs)) : null,
      normalizeTas(slot.tasTag),
      normalizeDecisionStepDtMs(slot.decisionStepDtMs, 16),
      activatedAt,
      parseIsoToMs(activatedAt, nowMs),
      JSON.stringify(slot)
    )
    .run();
}

export async function removeBattlePoolSlotD1(db, { phase, board, teamKey, expectedSubmissionId = null }) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const normTeam = String(teamKey || "").trim().toLowerCase();
  if (expectedSubmissionId) {
    await db
      .prepare(
        "DELETE FROM battle_pool_slots WHERE phase = ?1 AND board = ?2 AND team_key = ?3 AND submission_id = ?4;"
      )
      .bind(cleanPhase, String(board), normTeam, String(expectedSubmissionId))
      .run();
  } else {
    await db
      .prepare("DELETE FROM battle_pool_slots WHERE phase = ?1 AND board = ?2 AND team_key = ?3;")
      .bind(cleanPhase, String(board), normTeam)
      .run();
  }
}

// ============================================================================
// 5. Relational Deletion & Blob Ref Integrity (replaces `blob_refs:<blobId>`)
// ============================================================================

export async function deleteSubmissionRelationalD1(db, submissionId, nowMs = Date.now(), opts = {}) {
  const skipLeaderboardRollback = opts.skipLeaderboardRollback === true;
  const row = await db
    .prepare("SELECT * FROM submissions WHERE submission_id = ?1;")
    .bind(String(submissionId))
    .first();

  if (!row || row.status === "deleted") {
    return {
      deleted: false,
      blobId: row ? row.blob_id : null,
      canDeleteBackingBlob: false,
      r2Key: null,
      blobMeta: null,
      row: null,
    };
  }

  const blobMeta = await db
    .prepare("SELECT * FROM blobs WHERE blob_id = ?1;")
    .bind(row.blob_id)
    .first();

  // Capture all TT leaderboard rows (both primary board AND synced single_tt tracks!) before deleting
  const affectedLbRes = !skipLeaderboardRollback
    ? await db
        .prepare(
          "SELECT phase, board, track_id, entry_key, tas_tag, decision_step_dt_ms FROM leaderboard_entries WHERE submission_id = ?1;"
        )
        .bind(String(submissionId))
        .all()
    : { results: [] };
  const affectedTargets = [...affectedLbRes.results];
  if (
    !skipLeaderboardRollback &&
    affectedTargets.length === 0 &&
    TIME_TRIAL_BOARD_IDS.has(row.board) &&
    row.tas_tag
  ) {
    const tKey = row.board === "single_tt" ? String(row.track_id || DEFAULT_SINGLE_TT_TRACK) : "";
    affectedTargets.push({
      phase: row.phase,
      board: row.board,
      track_id: tKey,
      entry_key: leaderboardEntryKey(row.team_key, row.tas_tag, row.decision_step_dt_ms),
      tas_tag: row.tas_tag,
      decision_step_dt_ms: row.decision_step_dt_ms,
    });
  }

  await db.batch([
    db
      .prepare("DELETE FROM submissions WHERE submission_id = ?1;")
      .bind(String(submissionId)),
    db
      .prepare("DELETE FROM battle_pool_slots WHERE submission_id = ?1;")
      .bind(String(submissionId)),
    db
      .prepare("DELETE FROM leaderboard_entries WHERE submission_id = ?1;")
      .bind(String(submissionId)),
  ]);

  // Relational refcount check: backing blob is deletable IFF zero remaining submissions reference it!
  const activeRef = await db
    .prepare("SELECT 1 AS alive FROM submissions WHERE blob_id = ?1 LIMIT 1;")
    .bind(row.blob_id)
    .first();

  let r2Key = blobMeta && blobMeta.r2_key ? String(blobMeta.r2_key) : null;
  const canDeleteBackingBlob = !activeRef;
  if (canDeleteBackingBlob) {
    const blobRow = await db
      .prepare("DELETE FROM blobs WHERE blob_id = ?1 RETURNING r2_key;")
      .bind(row.blob_id)
      .first();
    r2Key = (blobRow && blobRow.r2_key ? String(blobRow.r2_key) : null) || r2Key;
  }

  // Re-promote next-best scored submission across ALL affected TT boards (including synced single_tt tracks!)
  if (!skipLeaderboardRollback && affectedTargets.length > 0) {
    const remainingScored = await db
      .prepare(
        `SELECT submission_id, team_key, team_display, board, track_id, kart_id,
                finish_time_ms, tas_tag, decision_step_dt_ms, received_at, evaluated_at, eval_json
         FROM submissions
         WHERE team_key = ?1 AND phase = ?2 AND status = 'scored' AND passed = 1
         ORDER BY evaluated_at_ms ASC;`
      )
      .bind(row.team_key, row.phase)
      .all();

    const parsedRemaining = remainingScored.results.map((r) => {
      let ev = null;
      if (r.eval_json) {
        try {
          ev = JSON.parse(r.eval_json);
        } catch {
          ev = null;
        }
      }
      return { ...r, ev };
    });

    const rollbackStmts = [];
    for (const target of affectedTargets) {
      if (!TIME_TRIAL_BOARD_IDS.has(target.board)) continue;
      const targetTag = normalizeTas(target.tas_tag);
      const targetDt = targetTag === "AI" ? normalizeDecisionStepDtMs(target.decision_step_dt_ms, 16) : null;
      const targetEntryKey = leaderboardEntryKey(row.team_key, targetTag, targetDt);
      const targetTrack = target.board === "single_tt" ? String(target.track_id || DEFAULT_SINGLE_TT_TRACK) : "";

      let bestCand = null;
      for (const cand of parsedRemaining) {
        const candTag = normalizeTas(cand.tas_tag || (cand.ev && cand.ev.tasTag));
        const candDt = candTag === "AI" ? normalizeDecisionStepDtMs(cand.decision_step_dt_ms, 16) : null;
        if (leaderboardEntryKey(row.team_key, candTag, candDt) !== targetEntryKey) continue;

        let candTimeMs = null;
        if (
          cand.board === target.board &&
          (target.board !== "single_tt" || String(cand.track_id || DEFAULT_SINGLE_TT_TRACK) === targetTrack)
        ) {
          if (Number.isFinite(Number(cand.finish_time_ms)) && Number(cand.finish_time_ms) > 0) {
            candTimeMs = Math.round(Number(cand.finish_time_ms));
          }
        } else if (
          target.board === "single_tt" &&
          cand.ev &&
          Array.isArray(cand.ev.syncedSingleTracks) &&
          cand.ev.syncedSingleTracks.includes(targetTrack) &&
          Array.isArray(cand.ev.trackResults)
        ) {
          const trHit = cand.ev.trackResults.find(
            (tr) => tr && tr.trackId === targetTrack && tr.finished && Number(tr.finishTimeMs) > 0
          );
          if (trHit) candTimeMs = Math.round(Number(trHit.finishTimeMs));
        }

        if (candTimeMs !== null) {
          const candEvalAt = String(cand.evaluated_at || cand.received_at || "");
          if (
            !bestCand ||
            candTimeMs < bestCand.finishTimeMs ||
            (candTimeMs === bestCand.finishTimeMs && candEvalAt < String(bestCand.evaluatedAt || ""))
          ) {
            bestCand = {
              teamKey: cand.team_key,
              team: cand.team_display,
              finishTimeMs: candTimeMs,
              tasTag: targetTag,
              ...(candDt !== null ? { decisionStepDtMs: candDt } : {}),
              submissionId: cand.submission_id,
              kartId: cand.kart_id || null,
              evaluatedAt: cand.evaluated_at || cand.received_at,
            };
          }
        }
      }

      if (bestCand) {
        rollbackStmts.push(
          buildTimeTrialLeaderboardUpsertStatement(db, {
            phase: target.phase,
            board: target.board,
            trackId: targetTrack || null,
            row: bestCand,
            nowMs,
          })
        );
      }
    }

    if (rollbackStmts.length > 0) {
      await db.batch(rollbackStmts);
    }
  }

  return {
    deleted: true,
    blobId: row.blob_id,
    canDeleteBackingBlob,
    blobMeta,
    row,
    r2Key,
  };
}

// ============================================================================
// 6. Replays & Column-Isolated Media Updates + Render Queue Claiming
// ============================================================================

const REPLAY_MEDIA_COLUMN_BY_KIND = Object.freeze({
  ksvx: "ksvx_asset_json",
  ksv: "ksv_asset_json",
  video: "video_asset_json",
  video_chase: "video_chase_asset_json",
  hls: "hls_asset_json",
  hls_chase: "hls_chase_asset_json",
  poster: "poster_asset_json",
  poster_webp: "poster_webp_asset_json",
});

export async function upsertReplayMetaD1(db, rmeta, { renderQueueState = null, nowMs = Date.now() } = {}) {
  if (!rmeta || !rmeta.replayId) return;
  const status = String(rmeta.status || "staged");
  const effectiveQueueState =
    renderQueueState ||
    (status === "ready"
      ? "done"
      : status === "replay_only"
        ? "none"
        : status === "render_failed"
          ? "failed"
          : "queued");
  const publishedAtMs = status === "ready" ? parseIsoToMs(rmeta.recordedAt || rmeta.updatedAt, nowMs) : null;

  await db
    .prepare(
      `INSERT INTO replays (
         replay_id, submission_id, board, track_id, team, kart_id,
         driver_id, official_color_id, engine_id, engine_sha256, tas_tag,
         finish_time_ms, duration_ms, laps, step_dt_ms, status,
         render_queue_state, render_error, enqueued_at_ms, recorded_at,
         published_at_ms, updated_at_ms,
         ksvx_asset_json, ksv_asset_json, video_asset_json,
         video_chase_asset_json, hls_asset_json, hls_chase_asset_json,
         poster_asset_json, poster_webp_asset_json,
         meta_json
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5, ?6,
         ?7, ?8, ?9, ?10, ?11,
         ?12, ?13, ?14, ?15, ?16,
         ?17, ?18, ?19, ?20,
         ?21, ?22,
         ?23, ?24, ?25,
         ?26, ?27, ?28,
         ?29, ?30,
         ?31
       )
       ON CONFLICT(replay_id) DO UPDATE SET
         submission_id = COALESCE(excluded.submission_id, replays.submission_id),
         board = excluded.board,
         track_id = excluded.track_id,
         team = excluded.team,
         kart_id = excluded.kart_id,
         driver_id = COALESCE(excluded.driver_id, replays.driver_id),
         official_color_id = COALESCE(excluded.official_color_id, replays.official_color_id),
         engine_id = excluded.engine_id,
         engine_sha256 = CASE WHEN excluded.engine_sha256 != '' THEN excluded.engine_sha256 ELSE replays.engine_sha256 END,
         tas_tag = excluded.tas_tag,
         finish_time_ms = COALESCE(excluded.finish_time_ms, replays.finish_time_ms),
         duration_ms = COALESCE(excluded.duration_ms, replays.duration_ms),
         laps = excluded.laps,
         step_dt_ms = excluded.step_dt_ms,
         status = excluded.status,
         render_queue_state = excluded.render_queue_state,
         render_error = excluded.render_error,
         recorded_at = COALESCE(excluded.recorded_at, replays.recorded_at),
         published_at_ms = COALESCE(excluded.published_at_ms, replays.published_at_ms),
         updated_at_ms = excluded.updated_at_ms,
         ksvx_asset_json = COALESCE(excluded.ksvx_asset_json, replays.ksvx_asset_json),
         ksv_asset_json = COALESCE(excluded.ksv_asset_json, replays.ksv_asset_json),
         video_asset_json = COALESCE(excluded.video_asset_json, replays.video_asset_json),
         video_chase_asset_json = COALESCE(excluded.video_chase_asset_json, replays.video_chase_asset_json),
         hls_asset_json = COALESCE(excluded.hls_asset_json, replays.hls_asset_json),
         hls_chase_asset_json = COALESCE(excluded.hls_chase_asset_json, replays.hls_chase_asset_json),
         poster_asset_json = COALESCE(excluded.poster_asset_json, replays.poster_asset_json),
         poster_webp_asset_json = COALESCE(excluded.poster_webp_asset_json, replays.poster_webp_asset_json),
         meta_json = excluded.meta_json;`
    )
    .bind(
      String(rmeta.replayId),
      rmeta.submissionId ? String(rmeta.submissionId) : null,
      String(rmeta.board || "single_tt"),
      String(rmeta.trackId || DEFAULT_SINGLE_TT_TRACK),
      String(rmeta.team || "unknown"),
      String(rmeta.kartId || "demo_kart"),
      rmeta.driverId ? String(rmeta.driverId) : null,
      Number.isInteger(rmeta.officialColorId) ? rmeta.officialColorId : null,
      String(rmeta.engineId || "rekart_phys"),
      String(rmeta.engineSha256 || ""),
      normalizeTas(rmeta.tasTag),
      Number.isFinite(Number(rmeta.finishTimeMs)) ? Math.round(Number(rmeta.finishTimeMs)) : null,
      Number.isFinite(Number(rmeta.durationMs)) ? Math.round(Number(rmeta.durationMs)) : null,
      Math.max(1, Math.trunc(Number(rmeta.laps) || 1)),
      Number.isFinite(Number(rmeta.stepDtMs)) ? Math.trunc(Number(rmeta.stepDtMs)) : 16,
      status,
      effectiveQueueState,
      rmeta.renderError ? String(rmeta.renderError) : null,
      parseIsoToMs(rmeta.stagedAt || rmeta.updatedAt, nowMs),
      rmeta.recordedAt ? String(rmeta.recordedAt) : null,
      publishedAtMs,
      Math.trunc(nowMs),
      rmeta.ksvxAsset ? JSON.stringify(rmeta.ksvxAsset) : null,
      rmeta.ksvAsset ? JSON.stringify(rmeta.ksvAsset) : null,
      rmeta.videoAsset ? JSON.stringify(rmeta.videoAsset) : null,
      rmeta.videoChaseAsset ? JSON.stringify(rmeta.videoChaseAsset) : null,
      rmeta.hlsAsset ? JSON.stringify(rmeta.hlsAsset) : null,
      rmeta.hlsChaseAsset ? JSON.stringify(rmeta.hlsChaseAsset) : null,
      rmeta.posterAsset ? JSON.stringify(rmeta.posterAsset) : null,
      rmeta.posterWebpAsset ? JSON.stringify(rmeta.posterWebpAsset) : null,
      JSON.stringify(rmeta)
    )
    .run();
}

/**
 * Column-isolated media asset update: parallel uploads of `video`, `video_chase`,
 * `poster`, and `poster_webp` update ONLY their own dedicated column without clobbering siblings!
 */
export async function updateReplayMediaColumnD1(db, replayId, kind, assetObj, nowMs = Date.now()) {
  if (kind === "video_native") {
    const iso = new Date(nowMs).toISOString();
    await db
      .prepare(
        `UPDATE replays
         SET meta_json = json_set(
               COALESCE(NULLIF(meta_json, ''), '{}'),
               '$.videoNativeAsset', json(?1),
               '$.videoNativeSha256', ?2,
               '$.videoNativeBytes', ?3,
               '$.nativeVerified', json('true'),
               '$.nativeVerifiedAt', ?4,
               '$.nativeVerifyError', NULL
             ),
             updated_at_ms = ?5
         WHERE replay_id = ?6;`
      )
      .bind(
        JSON.stringify(assetObj),
        assetObj && assetObj.sha256 ? String(assetObj.sha256) : null,
        Number(assetObj && assetObj.bytes) || 0,
        iso,
        Math.trunc(nowMs),
        String(replayId)
      )
      .run();
    return;
  }
  const col = REPLAY_MEDIA_COLUMN_BY_KIND[kind];
  if (!col) throw new Error(`Unsupported replay media kind: ${kind}`);
  await db
    .prepare(
      `UPDATE replays
       SET ${col} = ?1,
           updated_at_ms = ?2
       WHERE replay_id = ?3;`
    )
    .bind(JSON.stringify(assetObj), Math.trunc(nowMs), String(replayId))
    .run();
}

export async function recordReplayNativeVerificationD1(
  db,
  replayId,
  { passed, verifiedAt = null, summary = null, error = null } = {},
  nowMs = Date.now()
) {
  if (!db || !replayId) return null;
  const iso = verifiedAt || new Date(nowMs).toISOString();
  const boolJson = passed === true ? "true" : "false";
  const summaryJson = summary && typeof summary === "object" ? JSON.stringify(summary) : "null";
  await db
    .prepare(
      `UPDATE replays
       SET meta_json = json_set(
             COALESCE(NULLIF(meta_json, ''), '{}'),
             '$.nativeVerified', json(?1),
             '$.nativeVerifiedAt', ?2,
             '$.nativeVerifySummary', json(?3),
             '$.nativeVerifyError', ?4
           ),
           updated_at_ms = ?5
       WHERE replay_id = ?6;`
    )
    .bind(
      boolJson,
      iso,
      summaryJson,
      passed === true ? null : String(error || "Native verification failed").slice(0, 300),
      Math.trunc(nowMs),
      String(replayId)
    )
    .run();
  return iso;
}

export async function claimNextReplayRenderJobD1(
  db,
  {
    workerId,
    leaseMs = DEFAULT_REPLAY_LEASE_MS,
    boards = null,
    maxAttempts = MAX_REPLAY_RENDER_ATTEMPTS,
    nowMs = Date.now(),
  }
) {
  const leaseExpiresAtMs = Math.trunc(nowMs + leaseMs);
  const boardList = Array.isArray(boards) && boards.length > 0 ? boards.map(String) : null;
  await db
    .prepare(
      `UPDATE replays
       SET status = 'render_failed',
           render_queue_state = 'failed',
           render_error = COALESCE(render_error, 'Exceeded max render attempts')
       WHERE render_queue_state = 'rendering'
         AND lease_expires_at_ms <= ?1
         AND render_attempts >= ?2;`
    )
    .bind(Math.trunc(nowMs), maxAttempts)
    .run();

  let boardClause = "";
  const extraBinds = [];
  if (boardList) {
    const placeholders = boardList.map((_, idx) => `?${idx + 5}`).join(", ");
    boardClause = `AND board IN (${placeholders})`;
    extraBinds.push(...boardList);
  }

  const row = await db
    .prepare(
      `UPDATE replays
       SET render_queue_state = 'rendering',
           worker_id = ?1,
           lease_expires_at_ms = ?2,
           render_attempts = render_attempts + 1,
           updated_at_ms = ?3
       WHERE replay_id = (
         SELECT replay_id
         FROM replays
         WHERE ksvx_asset_json IS NOT NULL
           AND render_attempts < ?4
           AND (
             render_queue_state = 'queued'
             OR (render_queue_state = 'rendering' AND lease_expires_at_ms <= ?3)
           )
           ${boardClause}
         ORDER BY enqueued_at_ms ASC, replay_id ASC
         LIMIT 1
       )
       RETURNING *;`
    )
    .bind(String(workerId), leaseExpiresAtMs, Math.trunc(nowMs), maxAttempts, ...extraBinds)
    .first();

  return row || null;
}

// ============================================================================
// 7. Decoupled Highlights & Outbox (prevents Discord RTT clobbering new records)
// ============================================================================

export async function recordHighlightAndOutboxD1(
  db,
  {
    phase,
    event,
    channels = ["discord"],
    deliveryMap = null,
    nowMs = Date.now(),
  }
) {
  if (!event || !event.id) return;
  const cleanPhase = String(phase || event.phase || "phase0_prep").trim();
  const teamDisplay = String(event.team || "");
  const teamKey = teamDisplay.toLowerCase();
  const evaluatedAt = String(event.evaluatedAt || new Date(nowMs).toISOString());
  const evaluatedAtMs = parseIsoToMs(evaluatedAt, nowMs);

  const stmts = [
    db
      .prepare(
        `INSERT INTO highlights (
           event_id, phase, board, track_id, kind, team_key,
           team_display, tas_tag, evaluated_at, evaluated_at_ms, payload_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(event_id) DO UPDATE SET
           payload_json = excluded.payload_json;`
      )
      .bind(
        String(event.id),
        cleanPhase,
        String(event.board || "single_tt"),
        event.trackId ? String(event.trackId) : null,
        String(event.kind || "record_broken"),
        teamKey,
        teamDisplay,
        normalizeTas(event.tasTag),
        evaluatedAt,
        evaluatedAtMs,
        JSON.stringify(event)
      ),
  ];

  const chList = Array.isArray(channels) && channels.length > 0 ? channels : ["discord"];
  for (const ch of chList) {
    const d = deliveryMap && deliveryMap[ch] ? deliveryMap[ch] : null;
    stmts.push(
      db
        .prepare(
          `INSERT INTO notification_outbox (
             event_id, channel, phase, status, attempts,
             next_attempt_at_ms, sent_at, last_error, updated_at_ms
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
           ON CONFLICT(event_id, channel) DO UPDATE SET
             status = excluded.status,
             attempts = MAX(notification_outbox.attempts, excluded.attempts),
             next_attempt_at_ms = excluded.next_attempt_at_ms,
             sent_at = COALESCE(excluded.sent_at, notification_outbox.sent_at),
             last_error = excluded.last_error,
             updated_at_ms = excluded.updated_at_ms;`
        )
        .bind(
          String(event.id),
          String(ch),
          cleanPhase,
          String((d && d.status) || "pending"),
          Math.max(0, Math.trunc(Number(d && d.attempts) || 0)),
          Math.max(0, Math.trunc(Number(d && d.nextAttemptAtMs) || 0)),
          d && d.sentAt ? String(d.sentAt) : null,
          d && d.lastError ? String(d.lastError) : null,
          Math.trunc(nowMs)
        )
    );
  }

  await db.batch(stmts);
}

export async function syncHighlightsDocOutboxD1(db, store, phase, env = {}, nowMs = Date.now()) {
  if (!store) return 0;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const doc = await kvReadJson(store, highlightsStorageKey(cleanPhase));
  const items = doc && Array.isArray(doc.items) ? doc.items : [];
  const configured = listConfiguredNotificationChannels(env);
  const channels = configured.length > 0 ? configured : ["discord"];
  for (const item of items) {
    if (!item || !item.id) continue;
    const { delivery, ...publicEv } = item;
    await recordHighlightAndOutboxD1(db, {
      phase: cleanPhase,
      event: publicEv,
      channels,
      deliveryMap: delivery || null,
      nowMs,
    });
  }
  return items.length;
}

// ============================================================================
// 8. Idempotent KV -> D1 Backfill & Live Structural Parity Auditor (Phase 1)
// ============================================================================

export async function backfillKvToD1(store, db, { env = {}, seasonPhase = "phase0_prep", nowMs = Date.now() } = {}) {
  const counts = {
    teams: 0,
    quotas: 0,
    submissions: 0,
    leaderboards: 0,
    leaderboardEntries: 0,
    battlePoolSlots: 0,
    replays: 0,
    highlights: 0,
  };
  if (!store || !db) return counts;

  const cleanPhase = String(seasonPhase || "phase0_prep").trim();
  const utc8Day = getUtc8DateKey(nowMs);

  // 1. Teams registry + per-team recent submissions & today's quotas
  const regDoc = await kvReadJson(store, "registry:teams:v1");
  const teams = regDoc && Array.isArray(regDoc.teams) ? regDoc.teams : [];
  counts.teams = await syncTeamsListD1(db, teams, nowMs);

  const teamKeys = new Set(
    teams.map((t) => String((t && t.teamSlug) || "").trim().toLowerCase()).filter(Boolean)
  );
  if (typeof store.list === "function") {
    const subIdxKeys = await store.list({ prefix: "team_subs:", limit: 500 });
    for (const k of (subIdxKeys && subIdxKeys.keys) || []) {
      if (k && typeof k.name === "string" && k.name.startsWith("team_subs:")) {
        teamKeys.add(k.name.slice("team_subs:".length).toLowerCase());
      }
    }
  }

  const seenSubmissionIds = new Set();
  for (const tk of teamKeys) {
    const quotaRec = await kvReadJson(store, `quota:${tk}:${utc8Day}`);
    if (quotaRec && Number(quotaRec.used) > 0) {
      await syncDailyQuotaSnapshotD1(db, {
        teamKey: tk,
        utc8Day,
        usedPoints: Number(quotaRec.used),
        nowMs,
      });
      counts.quotas += 1;
    }
    const subIds = await kvReadJson(store, `team_subs:${tk}`);
    if (Array.isArray(subIds)) {
      for (const sid of subIds) {
        if (typeof sid === "string" && sid) seenSubmissionIds.add(sid);
      }
    }
  }

  // Also include any active battle pool submissionIds so permanent battle models are always backfilled
  for (const b of BATTLE_BOARD_IDS) {
    const poolDoc = await kvReadJson(store, `battle_pool:${cleanPhase}:${b}`);
    const slots = (poolDoc && poolDoc.slots && typeof poolDoc.slots === "object") ? Object.values(poolDoc.slots) : [];
    for (const slot of slots) {
      if (!slot || !slot.submissionId) continue;
      seenSubmissionIds.add(String(slot.submissionId));
      await upsertBattlePoolSlotD1(db, { phase: cleanPhase, board: b, slot }, nowMs);
      counts.battlePoolSlots += 1;
    }
  }

  for (const sid of seenSubmissionIds) {
    const meta = await kvReadJson(store, `meta:${sid}`);
    if (!meta || !meta.submissionId) continue;
    const blobId = meta.blobId || meta.submissionId;
    const hdrRaw = meta.privacyMode !== PRIVACY_MODE_STANDARD ? await store.get(`cipher_hdr:${blobId}`) : null;
    await upsertBlobAndSubmissionD1(db, meta, { envelopeHeaderJson: hdrRaw, nowMs });
    counts.submissions += 1;
  }

  // 2. Main TT + Battle leaderboards + scored single_tt tracks
  const multiTrackBoards = [
    "weekly_tt",
    "classic_tt",
    "hard_tt",
    "popular_tt",
    "all_tt",
    ...BATTLE_BOARD_IDS,
  ];
  for (const b of multiTrackBoards) {
    const doc = await kvReadJson(store, `lb:${cleanPhase}:${b}`);
    if (doc) {
      counts.leaderboards += 1;
      counts.leaderboardEntries += await syncLeaderboardDocToD1(db, {
        phase: cleanPhase,
        board: b,
        trackId: null,
        doc,
        nowMs,
      });
    }
  }

  const scoredTracks = (await kvReadJson(store, `lb_scored_tracks:${cleanPhase}`)) || [];
  const singleTracks = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(scoredTracks) ? scoredTracks : [])]);
  for (const tid of singleTracks) {
    const doc = await kvReadJson(store, `lb:${cleanPhase}:single_tt:${tid}`);
    if (doc) {
      counts.leaderboards += 1;
      counts.leaderboardEntries += await syncLeaderboardDocToD1(db, {
        phase: cleanPhase,
        board: "single_tt",
        trackId: tid,
        doc,
        nowMs,
      });
    }
  }

  // 3. Replays index + staged/published replay_meta
  const rIndex = await kvReadJson(store, REPLAY_INDEX_KV_KEY);
  const rItems = rIndex && Array.isArray(rIndex.items) ? rIndex.items : [];
  const seenReplayIds = new Set();
  for (const item of rItems) {
    if (item && item.replayId) seenReplayIds.add(String(item.replayId));
  }
  const rQueue = await kvReadJson(store, "replay_render_queue:v1");
  if (Array.isArray(rQueue)) {
    for (const q of rQueue) {
      if (q && q.replayId) seenReplayIds.add(String(q.replayId));
    }
  }
  for (const rid of seenReplayIds) {
    const rmeta = await kvReadJson(store, `replay_meta:${rid}`);
    if (rmeta && rmeta.replayId) {
      await upsertReplayMetaD1(db, rmeta, { nowMs });
      counts.replays += 1;
    }
  }

  // 4. Highlights & notification outbox
  counts.highlights = await syncHighlightsDocOutboxD1(db, store, cleanPhase, env, nowMs);

  // 5. Active confidential hardware attestation snapshot (`ephemeral_locks`)
  const activeAttestation = await kvReadJson(store, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY);
  if (activeAttestation && typeof activeAttestation === "object") {
    await db
      .prepare(
        `INSERT INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms)
         VALUES (?1, ?2, 0, ?3, ?4)
         ON CONFLICT(lock_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           expires_at_ms = excluded.expires_at_ms,
           updated_at_ms = excluded.updated_at_ms;`
      )
      .bind(
        CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
        JSON.stringify(activeAttestation),
        NON_EXPIRING_LOCK_MS,
        Math.trunc(nowMs)
      )
      .run();
    counts.attestation = 1;
  }

  return counts;
}

export async function auditKvToD1Parity(store, db, { seasonPhase = "phase0_prep" } = {}) {
  const cleanPhase = String(seasonPhase || "phase0_prep").trim();
  const diffs = [];

  // 1. Teams parity
  const regDoc = await kvReadJson(store, "registry:teams:v1");
  const kvTeams = (regDoc && Array.isArray(regDoc.teams) ? regDoc.teams : []).filter((t) => t && t.teamSlug);
  const d1TeamsRes = await db.prepare("SELECT team_key, team_slug, owner_hash FROM teams;").all();
  const d1TeamsByKey = new Map(d1TeamsRes.results.map((r) => [r.team_key, r]));
  for (const kt of kvTeams) {
    const tk = String(kt.teamSlug).toLowerCase();
    const dt = d1TeamsByKey.get(tk);
    if (!dt) {
      diffs.push(`teams:missing_in_d1:${tk}`);
    } else if (dt.owner_hash !== kt.ownerHash) {
      diffs.push(`teams:owner_mismatch:${tk}`);
    }
  }

  // 2. Battle pools parity
  let kvBattleSlotCount = 0;
  for (const b of BATTLE_BOARD_IDS) {
    const poolDoc = await kvReadJson(store, `battle_pool:${cleanPhase}:${b}`);
    const slots = (poolDoc && poolDoc.slots && typeof poolDoc.slots === "object") ? Object.values(poolDoc.slots) : [];
    const d1SlotsRes = await db
      .prepare("SELECT team_key, submission_id FROM battle_pool_slots WHERE phase = ?1 AND board = ?2;")
      .bind(cleanPhase, b)
      .all();
    const d1Map = new Map(d1SlotsRes.results.map((r) => [r.team_key, r.submission_id]));
    for (const s of slots) {
      if (!s || !s.submissionId) continue;
      kvBattleSlotCount += 1;
      const tk = String(s.teamKey || s.team || "").toLowerCase();
      if (d1Map.get(tk) !== s.submissionId) {
        diffs.push(`battle_pool:${b}:${tk}:kv=${s.submissionId},d1=${d1Map.get(tk) || "null"}`);
      }
    }
  }
  const d1TotalBattleSlots = await db
    .prepare("SELECT COUNT(*) AS cnt FROM battle_pool_slots WHERE phase = ?1;")
    .bind(cleanPhase)
    .first("cnt");

  // 3. Leaderboards parity
  let kvLbEntryCount = 0;
  const checkBoardLb = async (board, trackId) => {
    const kvKey = board === "single_tt"
      ? `lb:${cleanPhase}:single_tt:${trackId}`
      : `lb:${cleanPhase}:${board}`;
    const doc = await kvReadJson(store, kvKey);
    const kvEntries = (doc && Array.isArray(doc.entries) ? doc.entries : []);
    kvLbEntryCount += kvEntries.length;
    const d1Track = board === "single_tt" ? trackId : "";
    const d1Rows = await db
      .prepare(
        "SELECT entry_key, finish_time_ms, rating, submission_id FROM leaderboard_entries WHERE phase = ?1 AND board = ?2 AND track_id = ?3;"
      )
      .bind(cleanPhase, board, d1Track)
      .all();
    const d1ByEntryKey = new Map(d1Rows.results.map((r) => [r.entry_key, r]));
    const isBattle = BATTLE_BOARD_IDS.has(board);
    for (const e of kvEntries) {
      const tk = String(e.teamKey || e.team || "").toLowerCase();
      const ek = isBattle
        ? tk
        : leaderboardEntryKey(tk, e.tasTag, e.decisionStepDtMs);
      const dr = d1ByEntryKey.get(ek);
      if (!dr) {
        diffs.push(`lb:${board}${trackId ? `:${trackId}` : ""}:missing_in_d1:${ek}`);
      } else if (!isBattle && Number(dr.finish_time_ms) !== Math.round(Number(e.finishTimeMs))) {
        diffs.push(`lb:${board}${trackId ? `:${trackId}` : ""}:time_mismatch:${ek}`);
      } else if (isBattle && Math.abs(Number(dr.rating) - Number(e.rating)) > 0.01) {
        diffs.push(`lb:${board}:rating_mismatch:${ek}`);
      }
    }
  };

  for (const b of ["weekly_tt", "classic_tt", "hard_tt", "popular_tt", "all_tt", ...BATTLE_BOARD_IDS]) {
    await checkBoardLb(b, null);
  }
  const scoredTracks = (await kvReadJson(store, `lb_scored_tracks:${cleanPhase}`)) || [];
  const singleTracks = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(scoredTracks) ? scoredTracks : [])]);
  for (const tid of singleTracks) {
    await checkBoardLb("single_tt", tid);
  }

  const d1TotalLbEntries = await db
    .prepare("SELECT COUNT(*) AS cnt FROM leaderboard_entries WHERE phase = ?1;")
    .bind(cleanPhase)
    .first("cnt");

  // 4. Published replays parity
  const rIndex = await kvReadJson(store, REPLAY_INDEX_KV_KEY);
  const kvPublishedReplays = (rIndex && Array.isArray(rIndex.items) ? rIndex.items : []).filter((r) => r && r.replayId);
  const d1ReadyReplays = await db
    .prepare("SELECT replay_id FROM replays WHERE status = 'ready';")
    .all();
  const d1ReadySet = new Set(d1ReadyReplays.results.map((r) => r.replay_id));
  for (const kr of kvPublishedReplays) {
    if (!d1ReadySet.has(kr.replayId)) {
      diffs.push(`replays:missing_ready_in_d1:${kr.replayId}`);
    }
  }

  // 5. Highlights parity
  const hlDoc = await kvReadJson(store, highlightsStorageKey(cleanPhase));
  const kvHighlights = (hlDoc && Array.isArray(hlDoc.items) ? hlDoc.items : []).filter((h) => h && h.id);
  const d1Highlights = await db
    .prepare("SELECT event_id FROM highlights WHERE phase = ?1;")
    .bind(cleanPhase)
    .all();
  const d1HlSet = new Set(d1Highlights.results.map((r) => r.event_id));
  for (const kh of kvHighlights) {
    if (!d1HlSet.has(kh.id)) {
      diffs.push(`highlights:missing_in_d1:${kh.id}`);
    }
  }

  const d1ActiveSubmissions = await db
    .prepare("SELECT COUNT(*) AS cnt FROM submissions WHERE status != 'deleted';")
    .first("cnt");

  return {
    ok: true,
    phase: cleanPhase,
    inSync: diffs.length === 0,
    diffCount: diffs.length,
    diffs: diffs.slice(0, 50),
    counts: {
      kvTeams: kvTeams.length,
      d1Teams: d1TeamsRes.results.length,
      d1ActiveSubmissions: Number(d1ActiveSubmissions) || 0,
      kvBattlePoolSlots: kvBattleSlotCount,
      d1BattlePoolSlots: Number(d1TotalBattleSlots) || 0,
      kvLeaderboardEntries: kvLbEntryCount,
      d1LeaderboardEntries: Number(d1TotalLbEntries) || 0,
      kvPublishedReplays: kvPublishedReplays.length,
      d1ReadyReplays: d1ReadySet.size,
      kvHighlights: kvHighlights.length,
      d1Highlights: d1HlSet.size,
    },
  };
}
