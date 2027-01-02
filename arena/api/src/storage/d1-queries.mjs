/*
 * ReKart Arena — Phase 2 Cloudflare D1 Primary Read/Write Queries & D1 -> KV Fallback Sync
 *
 * Pure Web-standard ESM (ZERO `node:*` imports) so it bundles cleanly in Cloudflare `workerd`
 * without `nodejs_compat` and runs identically against `node:sqlite` in local tests.
 */

import {
  validateArenaColorPreferenceInput,
  validateArenaDriverPreferenceInput,
} from "../../../../WebClient/public/play/arena-appearance.js";
import { assignLeaderboardTiers } from "../../../judge/tiers.mjs";
import {
  HIGHLIGHTS_SCHEMA,
  MAX_DELIVERY_ATTEMPTS,
  MAX_PENDING_EVENT_AGE_MS,
  MAX_PUBLIC_HIGHLIGHTS,
  deliverHighlightNotification,
  detectBoardHighlight,
  highlightsStorageKey,
  isSuppressedByCooldown,
  isWarmupPhase,
  leaderboardEntryKey,
  listConfiguredNotificationChannels,
  mergeSubmissionHighlights,
  normalizeDecisionStepDtMs,
  resolveBackoffMs,
  sanitizePublicHighlightEvent,
} from "../../record-events.mjs";
import {
  BATTLE_BOARD_IDS,
  BATTLE_POOL_SCHEMA,
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  DEFAULT_SINGLE_TT_TRACK,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  LEADERBOARD_SCHEMA,
  MAX_ACTIVE_BATTLE_POOL,
  MAX_REPLAY_FAILED_LOG,
  MAX_REPLAY_INDEX_ENTRIES,
  MAX_TEAMS_PER_OWNER,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
  REPLAYS_SCHEMA,
  REPLAY_FAILED_KV_KEY,
  REPLAY_INDEX_KV_KEY,
  REPLAY_RENDER_QUEUE_KV_KEY,
  RETENTION_TTL_SECONDS,
  TEAMS_REGISTRY_KV_KEY,
  TEAMS_REGISTRY_SCHEMA,
  TIME_TRIAL_BOARD_IDS,
  VALID_HUMAN_SKILL_SET,
  resolveSubmissionCoordinateFrame,
} from "../config/constants.mjs";
import { getUtc8DateKey } from "../lib/time-utc8.mjs";
import {
  NON_EXPIRING_LOCK_MS,
  buildBlobAndSubmissionUpsertStatements,
  buildTimeTrialLeaderboardUpsertStatement,
  buildUpsertTeamStatement,
  recordHighlightAndOutboxD1,
  upsertReplayMetaD1,
} from "./d1-repository.mjs";

export { NON_EXPIRING_LOCK_MS };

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

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

// ============================================================================
// 1. Teams Primary Read / Seed Helpers
// ============================================================================

export function mapD1TeamRowToRecord(row) {
  if (!row) return null;
  const entryType = row.entry_type === "human" ? "human" : "model";
  const rec = {
    teamSlug: String(row.team_slug || row.team_key || ""),
    ownerHash: String(row.owner_hash || "0".repeat(32)),
    entryType,
    bio: String(row.bio || ""),
    status: "registered",
    registeredAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || row.created_at || ""),
  };
  if (entryType === "human" && row.skill_level && VALID_HUMAN_SKILL_SET.has(row.skill_level)) {
    rec.skillLevel = String(row.skill_level);
  }
  if (typeof row.preferred_driver_id === "string" && row.preferred_driver_id) {
    rec.preferredDriverId = row.preferred_driver_id;
  }
  if (Number.isInteger(row.preferred_color_id) && row.preferred_color_id >= 1) {
    rec.preferredColorId = row.preferred_color_id;
  }
  if (Number(row.seeded) === 1 || rec.ownerHash === "0".repeat(32)) {
    rec.seeded = true;
  }
  return rec;
}

export async function loadTeamsRegistryD1(db, nowMs = Date.now()) {
  const rowsRes = await db
    .prepare("SELECT * FROM teams ORDER BY created_at ASC, team_key ASC;")
    .all();
  const teams = rowsRes.results.map(mapD1TeamRowToRecord).filter(Boolean);
  let maxUpdated = "";
  for (const t of teams) {
    if (t.updatedAt && t.updatedAt > maxUpdated) maxUpdated = t.updatedAt;
  }
  return {
    schema: TEAMS_REGISTRY_SCHEMA,
    updatedAt: maxUpdated || new Date(nowMs).toISOString(),
    rules: {
      uniqueTeamSlug: true,
      maxTeamsPerOwner: MAX_TEAMS_PER_OWNER,
    },
    teams,
  };
}

export async function listOwnedTeamsD1(db, ownerHash) {
  const cleanHash = String(ownerHash || "").trim().toLowerCase();
  if (!cleanHash || cleanHash === "0".repeat(32)) return [];
  const res = await db
    .prepare(
      "SELECT * FROM teams WHERE owner_hash = ?1 AND seeded = 0 ORDER BY created_at ASC, team_key ASC;"
    )
    .bind(cleanHash)
    .all();
  return res.results.map(mapD1TeamRowToRecord).filter(Boolean);
}

export async function getTeamBySlugD1(db, teamSlug) {
  const key = String(teamSlug || "").trim().toLowerCase();
  if (!key) return null;
  const row = await db
    .prepare("SELECT * FROM teams WHERE team_key = ?1;")
    .bind(key)
    .first();
  return mapD1TeamRowToRecord(row);
}

export async function resolveTeamProfileSnapshotD1(db, teamLower) {
  const out = {
    teamDisplay: String(teamLower || "").toLowerCase(),
    preferredDriverId: null,
    preferredColorId: null,
  };
  if (!db || !out.teamDisplay) return out;
  const row = await db
    .prepare(
      "SELECT team_slug, preferred_driver_id, preferred_color_id FROM teams WHERE team_key = ?1;"
    )
    .bind(out.teamDisplay)
    .first();
  if (row) {
    if (row.team_slug) out.teamDisplay = String(row.team_slug);
    const drv = validateArenaDriverPreferenceInput(row.preferred_driver_id);
    if (drv.ok && drv.value) out.preferredDriverId = drv.value;
    const col = validateArenaColorPreferenceInput(row.preferred_color_id);
    if (col.ok && col.value !== null) out.preferredColorId = col.value;
  }
  return out;
}

export async function seedTeamsAtomicD1(
  db,
  normalizedEntries,
  { replaceSeeded = false, nowMs = Date.now() } = {}
) {
  const removed = [];
  if (replaceSeeded) {
    const seededRows = await db
      .prepare(
        "SELECT team_key, team_slug FROM teams WHERE seeded = 1 OR owner_hash = '00000000000000000000000000000000';"
      )
      .all();
    for (const r of seededRows.results) {
      if (r && r.team_slug) removed.push(String(r.team_slug));
    }
    if (seededRows.results.length > 0) {
      await db
        .prepare(
          "DELETE FROM teams WHERE seeded = 1 OR owner_hash = '00000000000000000000000000000000';"
        )
        .run();
    }
  }

  const existingRes = await db.prepare("SELECT team_key FROM teams;").all();
  const existingSet = new Set(existingRes.results.map((r) => String(r.team_key)));

  const added = [];
  const skipped = [];
  const insertStmts = [];
  for (const entry of normalizedEntries) {
    if (existingSet.has(entry.lower)) {
      skipped.push(entry.slug);
      continue;
    }
    existingSet.add(entry.lower);
    added.push(entry.slug);
    insertStmts.push(
      buildUpsertTeamStatement(
        db,
        {
          teamSlug: entry.slug,
          bio: entry.bio,
          ownerHash: "0".repeat(32),
          seeded: true,
          createdAt: entry.regAt,
          updatedAt: entry.regAt,
        },
        nowMs
      )
    );
  }
  if (insertStmts.length > 0) {
    await db.batch(insertStmts);
  }
  const totalCount = Number(await db.prepare("SELECT COUNT(*) AS cnt FROM teams;").first("cnt")) || 0;
  return {
    replaceSeeded,
    addedCount: added.length,
    skippedCount: skipped.length,
    removedCount: removed.length,
    totalCount,
    added,
    skipped,
    removed,
  };
}

// ============================================================================
// 2. Submissions, Blobs & Judge Queue Primary Queries
// ============================================================================

export function hydrateSubmissionMetaRowD1(row) {
  if (!row) return null;
  const base = safeJsonParse(row.meta_json, {}) || {};
  const evalObj = safeJsonParse(row.eval_json, null);
  const out = {
    ...base,
    submissionId: String(row.submission_id || base.submissionId || ""),
    status: String(row.status || base.status || ""),
    team: String(base.team || row.team_key || ""),
    teamDisplay: String(base.teamDisplay || row.team_display || base.team || row.team_key || ""),
    board: String(base.board || row.board || ""),
    ...(base.trackId || row.track_id ? { trackId: String(base.trackId || row.track_id) } : {}),
    privacyMode: String(base.privacyMode || row.privacy_mode || PRIVACY_MODE_STANDARD),
    payloadKind: String(base.payloadKind || row.payload_kind || ""),
    submissionKind: String(base.submissionKind || row.submission_kind || "model"),
    kartId: base.kartId !== undefined ? base.kartId : (row.kart_id || null),
    receivedAt: String(base.receivedAt || row.received_at || ""),
  };
  if (row.claimed_by) {
    out.runnerId = String(row.claimed_by);
    out.claimedBy = String(row.claimed_by);
  }
  if (Number(row.claimed_at_ms) > 0 && !out.claimedAt) {
    out.claimedAt = new Date(Number(row.claimed_at_ms)).toISOString();
  }
  if (Number(row.lease_expires_at_ms) > 0) {
    out.leaseExpiresAt = Number(row.lease_expires_at_ms);
  }
  if (Number(row.attempts) > 0) {
    out.attempts = Number(row.attempts);
  }
  if (evalObj) {
    out.evaluation = base.evaluation ? { ...evalObj, ...base.evaluation, ...evalObj } : evalObj;
  }
  return out;
}

export async function loadSubmissionMetaD1(db, submissionId) {
  if (!db || !submissionId) return null;
  const row = await db
    .prepare("SELECT * FROM submissions WHERE submission_id = ?1;")
    .bind(String(submissionId))
    .first();
  if (!row || row.status === "deleted") return null;
  return hydrateSubmissionMetaRowD1(row);
}

export async function getBlobRefSummaryD1(db, blobId) {
  if (!db || !blobId) return null;
  const [blobRow, refRow] = await Promise.all([
    db.prepare("SELECT * FROM blobs WHERE blob_id = ?1;").bind(String(blobId)).first(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                MAX(CASE WHEN retention_policy = 'permanent_until_purge' THEN 1 ELSE 0 END) AS has_perm
         FROM submissions
         WHERE blob_id = ?1 AND status != 'deleted';`
      )
      .bind(String(blobId))
      .first(),
  ]);
  return {
    blobRow: blobRow || null,
    refCount: Number(refRow && refRow.cnt) || 0,
    isPermanent: Boolean((blobRow && Number(blobRow.is_permanent) === 1) || (refRow && Number(refRow.has_perm) === 1)),
    envelopeHeaderJson: blobRow && blobRow.envelope_header_json ? String(blobRow.envelope_header_json) : null,
  };
}

export async function promoteBlobPermanenceD1(db, blobId, { makePermanent = false, nowMs = Date.now() } = {}) {
  if (!db || !blobId) return;
  if (makePermanent) {
    await db
      .prepare("UPDATE blobs SET is_permanent = 1, expires_at_ms = NULL WHERE blob_id = ?1;")
      .bind(String(blobId))
      .run();
  } else {
    const nextExp = Math.trunc(nowMs + RETENTION_TTL_SECONDS * 1000);
    await db
      .prepare(
        `UPDATE blobs
         SET expires_at_ms = CASE
           WHEN is_permanent = 1 THEN NULL
           ELSE MAX(COALESCE(expires_at_ms, 0), ?1)
         END
         WHERE blob_id = ?2;`
      )
      .bind(nextExp, String(blobId))
      .run();
  }
}

export async function listTeamSubmissionsD1(
  db,
  { teamKey, board = null, status = null, limit = 25 }
) {
  const normTeam = String(teamKey || "").trim().toLowerCase();
  const cap = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 25)));
  const clauses = ["team_key = ?1", "status != 'deleted'"];
  const binds = [normTeam];
  if (board) {
    binds.push(String(board));
    clauses.push(`board = ?${binds.length}`);
  }
  if (status) {
    binds.push(String(status));
    clauses.push(`status = ?${binds.length}`);
  }
  binds.push(cap);
  const rowsRes = await db
    .prepare(
      `SELECT * FROM submissions
       WHERE ${clauses.join(" AND ")}
       ORDER BY received_at_ms DESC, rowid DESC
       LIMIT ?${binds.length};`
    )
    .bind(...binds)
    .all();
  return rowsRes.results.map(hydrateSubmissionMetaRowD1).filter(Boolean);
}

export async function listTeamEligibleBattleSubmissionsD1(db, { teamKey, phase, limit = 40 }) {
  const normTeam = String(teamKey || "").trim().toLowerCase();
  const cleanPhase = String(phase || "phase0_prep").trim();
  const cap = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 40)));
  const battleBoards = [...BATTLE_BOARD_IDS];
  const placeholders = battleBoards.map((_, idx) => `?${idx + 3}`).join(", ");
  const rowsRes = await db
    .prepare(
      `SELECT * FROM submissions
       WHERE team_key = ?1
         AND phase = ?2
         AND board IN (${placeholders})
         AND status = 'scored'
         AND passed = 1
       ORDER BY received_at_ms DESC, rowid DESC
       LIMIT ?${battleBoards.length + 3};`
    )
    .bind(normTeam, cleanPhase, ...battleBoards, cap)
    .all();
  return rowsRes.results.map(hydrateSubmissionMetaRowD1).filter(Boolean);
}

export async function listTeamSubmissionIdsD1(db, teamKey) {
  const normTeam = String(teamKey || "").trim().toLowerCase();
  const rowsRes = await db
    .prepare(
      "SELECT submission_id FROM submissions WHERE team_key = ?1 AND status != 'deleted' ORDER BY received_at_ms ASC, rowid ASC;"
    )
    .bind(normTeam)
    .all();
  return rowsRes.results.map((r) => String(r.submission_id));
}

export async function listQueuedBattleSubmissionsD1(db, phase, board, limit = MAX_ACTIVE_BATTLE_POOL) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const rowsRes = await db
    .prepare(
      `SELECT * FROM submissions
       WHERE phase = ?1
         AND board = ?2
         AND queue_state IN ('queued', 'running')
       ORDER BY received_at_ms ASC, rowid ASC
       LIMIT ?3;`
    )
    .bind(cleanPhase, String(board), Math.max(1, Math.trunc(Number(limit) || MAX_ACTIVE_BATTLE_POOL) * 4))
    .all();
  return rowsRes.results.map(hydrateSubmissionMetaRowD1).filter(Boolean);
}

export async function countJudgeQueueRemainingD1(db, privacyMode) {
  const cnt = await db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM submissions WHERE privacy_mode = ?1 AND queue_state IN ('queued', 'running');"
    )
    .bind(String(privacyMode))
    .first("cnt");
  return Number(cnt) || 0;
}

// ============================================================================
// 3. Leaderboards, Battle Pools & Multi-Track Atomic Scoring
// ============================================================================

export function mapD1LeaderboardRowToEntry(row, isBattle = false) {
  if (!row) return null;
  const parsed = safeJsonParse(row.entry_json, {}) || {};
  if (isBattle) {
    return {
      ...parsed,
      teamKey: String(row.team_key || parsed.teamKey || "").toLowerCase(),
      team: String(row.team_display || parsed.team || row.team_key || ""),
      rating: Number(row.rating),
      ...(row.rating_delta !== null && row.rating_delta !== undefined
        ? { ratingDelta: Number(row.rating_delta) }
        : {}),
      ...(row.matches !== null && row.matches !== undefined ? { matches: Number(row.matches) } : {}),
      ...(row.wins !== null && row.wins !== undefined ? { wins: Number(row.wins) } : {}),
      tasTag: "AI",
      decisionStepDtMs: normalizeDecisionStepDtMs(row.decision_step_dt_ms, 16),
      kartId: row.kart_id || parsed.kartId || null,
      submissionId: row.submission_id || parsed.submissionId || null,
      evaluatedAt: row.evaluated_at || parsed.evaluatedAt || null,
    };
  }
  const tasTag = normalizeTas(row.tas_tag || parsed.tasTag);
  const dt = tasTag === "AI" ? normalizeDecisionStepDtMs(row.decision_step_dt_ms ?? parsed.decisionStepDtMs, 16) : null;
  const tasTiming = row.tas_timing_json ? safeJsonParse(row.tas_timing_json, null) : parsed.tasTiming || null;
  const out = {
    ...parsed,
    teamKey: String(row.team_key || parsed.teamKey || "").toLowerCase(),
    team: String(row.team_display || parsed.team || row.team_key || ""),
    finishTimeMs: Math.round(Number(row.finish_time_ms)),
    tasTag,
    ...(dt !== null ? { decisionStepDtMs: dt } : {}),
    ...(tasTiming ? { tasTiming } : {}),
    submissionId: row.submission_id || parsed.submissionId || null,
    kartId: row.kart_id || parsed.kartId || null,
    evaluatedAt: row.evaluated_at || parsed.evaluatedAt || null,
  };
  if (row.replay_id) {
    out.replayId = String(row.replay_id);
    out.hasKsv = Number(row.has_ksv) !== 0;
    if (Number(row.replay_count) > 1) {
      out.replayCount = Number(row.replay_count);
    }
  }
  return out;
}

export async function loadLeaderboardDocD1(db, phase, board, trackId = null) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const cleanTrack = board === "single_tt" ? String(trackId || DEFAULT_SINGLE_TT_TRACK).trim() : "";
  const isBattle = BATTLE_BOARD_IDS.has(board);

  if (isBattle) {
    const [metaRow, rowsRes] = await Promise.all([
      db
        .prepare("SELECT * FROM battle_board_meta WHERE phase = ?1 AND board = ?2;")
        .bind(cleanPhase, String(board))
        .first(),
      db
        .prepare(
          `SELECT * FROM leaderboard_entries
           WHERE phase = ?1 AND board = ?2 AND track_id = ''
           ORDER BY rating DESC, COALESCE(wins, 0) DESC, evaluated_at ASC, team_key ASC;`
        )
        .bind(cleanPhase, String(board))
        .all(),
    ]);
    if (!metaRow && rowsRes.results.length === 0) return null;
    const entries = rowsRes.results.map((r) => mapD1LeaderboardRowToEntry(r, true)).filter(Boolean);
    const recentBatches = metaRow ? safeJsonParse(metaRow.recent_batch_ids_json, []) : [];
    return {
      schema: LEADERBOARD_SCHEMA,
      phase: cleanPhase,
      board: String(board),
      updatedAt: (metaRow && metaRow.updated_at) || (entries[0] && entries[0].evaluatedAt) || null,
      ...(metaRow && metaRow.last_battle_at ? { lastBattleAt: metaRow.last_battle_at } : {}),
      ...(metaRow && metaRow.last_roster_digest ? { lastRosterDigest: metaRow.last_roster_digest } : {}),
      ...(metaRow && metaRow.last_batch_id ? { lastBatchId: metaRow.last_batch_id } : {}),
      ...(metaRow && Number.isInteger(metaRow.last_rounds) ? { lastRounds: metaRow.last_rounds } : {}),
      ...(metaRow && metaRow.last_runner_id ? { lastRunnerId: metaRow.last_runner_id } : {}),
      ...(Array.isArray(recentBatches) && recentBatches.length > 0 ? { recentBatchIds: recentBatches } : {}),
      entries,
    };
  }

  const rowsRes = await db
    .prepare(
      `SELECT * FROM leaderboard_entries
       WHERE phase = ?1 AND board = ?2 AND track_id = ?3
       ORDER BY finish_time_ms ASC, evaluated_at ASC;`
    )
    .bind(cleanPhase, String(board), cleanTrack)
    .all();
  if (rowsRes.results.length === 0) return null;
  const entries = rowsRes.results.map((r) => mapD1LeaderboardRowToEntry(r, false)).filter(Boolean);
  let maxEvalAt = "";
  for (const e of entries) {
    if (e.evaluatedAt && e.evaluatedAt > maxEvalAt) maxEvalAt = e.evaluatedAt;
  }
  return {
    schema: LEADERBOARD_SCHEMA,
    phase: cleanPhase,
    board: String(board),
    ...(board === "single_tt" ? { trackId: cleanTrack } : {}),
    updatedAt: maxEvalAt || null,
    entries,
  };
}

export async function loadScoredSingleTracksD1(db, phase) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const [lbRes, pendingRes] = await db.batch([
    db
      .prepare(
        "SELECT DISTINCT track_id FROM leaderboard_entries WHERE phase = ?1 AND board = 'single_tt' AND track_id != '' ORDER BY track_id ASC;"
      )
      .bind(cleanPhase),
    db
      .prepare(
        "SELECT DISTINCT track_id FROM submissions WHERE phase = ?1 AND board = 'single_tt' AND track_id IS NOT NULL AND track_id != '' AND queue_state IN ('queued', 'running') ORDER BY track_id ASC;"
      )
      .bind(cleanPhase),
  ]);
  const set = new Set([DEFAULT_SINGLE_TT_TRACK]);
  for (const r of (lbRes && lbRes.results) || []) {
    if (r && r.track_id) set.add(String(r.track_id));
  }
  for (const r of (pendingRes && pendingRes.results) || []) {
    if (r && r.track_id) set.add(String(r.track_id));
  }
  return [...set];
}

export async function listPendingLeaderboardSubmissionsD1(db, phase, board, trackId = null, limit = 48) {
  if (!db) return [];
  const cleanPhase = String(phase || "phase0_prep").trim();
  const cleanLimit = Math.max(1, Math.min(128, Math.trunc(Number(limit) || 48)));
  if (board === "single_tt") {
    const cleanTrack = String(trackId || DEFAULT_SINGLE_TT_TRACK).trim();
    const res = await db
      .prepare(
        `SELECT * FROM submissions
         WHERE phase = ?1
           AND board = 'single_tt'
           AND COALESCE(NULLIF(track_id, ''), ?2) = ?3
           AND queue_state IN ('queued', 'running')
           AND status IN ('queued', 'queued_ciphertext', 'queued_qualifier_tt', 'running')
         ORDER BY received_at_ms DESC, rowid DESC
         LIMIT ?4;`
      )
      .bind(cleanPhase, DEFAULT_SINGLE_TT_TRACK, cleanTrack, cleanLimit)
      .all();
    return ((res && res.results) || []).map(hydrateSubmissionMetaRowD1).filter(Boolean);
  }
  const res = await db
    .prepare(
      `SELECT * FROM submissions
       WHERE phase = ?1
         AND board = ?2
         AND queue_state IN ('queued', 'running')
         AND status IN ('queued', 'queued_ciphertext', 'queued_qualifier_tt', 'running')
       ORDER BY received_at_ms DESC, rowid DESC
       LIMIT ?3;`
    )
    .bind(cleanPhase, String(board), cleanLimit)
    .all();
  return ((res && res.results) || []).map(hydrateSubmissionMetaRowD1).filter(Boolean);
}

export async function loadLeaderboardReplayRuntimeStateD1(db, { replayIds = [], submissionIds = [] } = {}) {
  const byReplayId = new Map();
  const bySubmissionId = new Map();
  if (!db) return { byReplayId, bySubmissionId };

  const cleanRids = [...new Set((Array.isArray(replayIds) ? replayIds : []).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 64);
  const cleanSids = [...new Set((Array.isArray(submissionIds) ? submissionIds : []).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 64);
  if (cleanRids.length === 0 && cleanSids.length === 0) {
    return { byReplayId, bySubmissionId };
  }

  const stmts = [];
  let ridSlot = -1;
  let sidSlot = -1;
  if (cleanRids.length > 0) {
    ridSlot = stmts.length;
    const ph = cleanRids.map((_, i) => `?${i + 1}`).join(", ");
    stmts.push(
      db
        .prepare(
          `SELECT replay_id, status, render_queue_state, video_asset_json, hls_asset_json, meta_json
           FROM replays
           WHERE replay_id IN (${ph});`
        )
        .bind(...cleanRids)
    );
  }
  if (cleanSids.length > 0) {
    sidSlot = stmts.length;
    const ph = cleanSids.map((_, i) => `?${i + 1}`).join(", ");
    stmts.push(
      db
        .prepare(
          `SELECT submission_id,
                  COUNT(*) AS total_cnt,
                  SUM(CASE WHEN status = 'ready' OR video_asset_json IS NOT NULL OR hls_asset_json IS NOT NULL THEN 1 ELSE 0 END) AS ready_cnt,
                  SUM(CASE WHEN status = 'render_failed' OR render_queue_state = 'failed' THEN 1 ELSE 0 END) AS failed_cnt,
                  SUM(CASE WHEN status = 'replay_only' THEN 1 ELSE 0 END) AS replay_only_cnt
           FROM replays
           WHERE submission_id IN (${ph})
           GROUP BY submission_id;`
        )
        .bind(...cleanSids)
    );
  }

  const batchRes = await db.batch(stmts);
  if (ridSlot >= 0 && batchRes[ridSlot] && Array.isArray(batchRes[ridSlot].results)) {
    for (const r of batchRes[ridSlot].results) {
      if (!r || !r.replay_id) continue;
      const meta = safeJsonParse(r.meta_json, {}) || {};
      const hasWebVideo = Boolean(r.video_asset_json || r.hls_asset_json || meta.externalVideoUrl || meta.externalHlsUrl);
      const hasNativeVideo = Boolean(meta.videoNativeAsset || meta.externalVideoNativeUrl);
      const nativeVerified = Boolean(meta.nativeVerified === true || hasNativeVideo);
      let replayStatus = "rendering";
      if (r.status === "ready" || hasWebVideo) {
        replayStatus = "ready";
      } else if (r.status === "replay_only") {
        replayStatus = "replay_only";
      } else if (r.status === "render_failed" || r.render_queue_state === "failed") {
        replayStatus = "render_failed";
      }
      byReplayId.set(String(r.replay_id), {
        replayStatus,
        hasNativeVideo,
        nativeVerified,
      });
    }
  }
  if (sidSlot >= 0 && batchRes[sidSlot] && Array.isArray(batchRes[sidSlot].results)) {
    for (const r of batchRes[sidSlot].results) {
      if (!r || !r.submission_id) continue;
      bySubmissionId.set(String(r.submission_id), {
        totalCount: Number(r.total_cnt) || 0,
        readyCount: Number(r.ready_cnt) || 0,
        failedCount: Number(r.failed_cnt) || 0,
        replayOnlyCount: Number(r.replay_only_cnt) || 0,
      });
    }
  }
  return { byReplayId, bySubmissionId };
}

export async function loadBattlePoolDocD1(db, phase, board) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  if (!db || !BATTLE_BOARD_IDS.has(board)) {
    return { schema: BATTLE_POOL_SCHEMA, phase: cleanPhase, board, updatedAt: null, slots: {} };
  }
  const rowsRes = await db
    .prepare(
      `SELECT bps.*,
              s.received_at AS sub_received_at,
              s.submission_kind AS sub_kind,
              s.meta_json AS sub_meta_json
       FROM battle_pool_slots bps
       LEFT JOIN submissions s ON s.submission_id = bps.submission_id
       WHERE bps.phase = ?1 AND bps.board = ?2;`
    )
    .bind(cleanPhase, String(board))
    .all();
  const slots = {};
  let maxActivated = "";
  for (const row of rowsRes.results) {
    const parsed = safeJsonParse(row.slot_json, {}) || {};
    const tk = String(row.team_key || "").toLowerCase();
    if (!tk) continue;
    let resolvedCoord =
      parsed.coordinateFrame === "web-mirrored" || parsed.coordinateFrame === "native"
        ? parsed.coordinateFrame
        : null;
    if (!resolvedCoord) {
      const subMeta = row.sub_meta_json ? safeJsonParse(row.sub_meta_json, null) : null;
      resolvedCoord = resolveSubmissionCoordinateFrame(
        subMeta || {
          submissionKind: row.sub_kind || "model",
          receivedAt: row.sub_received_at || row.activated_at || "",
        }
      );
    }
    slots[tk] = {
      ...parsed,
      teamKey: tk,
      team: String(row.team_display || parsed.team || tk),
      submissionId: String(row.submission_id),
      blobId: String(row.blob_id || row.submission_id),
      kartId: row.kart_id || null,
      ...(row.driver_id ? { driverId: row.driver_id } : {}),
      ...(Number.isInteger(row.official_color_id) ? { officialColorId: row.official_color_id } : {}),
      privacyMode: String(row.privacy_mode || PRIVACY_MODE_STANDARD),
      coordinateFrame: resolvedCoord,
      qualifierTimeMs: row.qualifier_time_ms !== null && row.qualifier_time_ms !== undefined ? Number(row.qualifier_time_ms) : null,
      tasTag: normalizeTas(row.tas_tag),
      decisionStepDtMs: normalizeDecisionStepDtMs(row.decision_step_dt_ms, 16),
      activatedAt: String(row.activated_at || ""),
    };
    if (row.activated_at && String(row.activated_at) > maxActivated) {
      maxActivated = String(row.activated_at);
    }
  }
  return {
    schema: BATTLE_POOL_SCHEMA,
    phase: cleanPhase,
    board: String(board),
    updatedAt: maxActivated || null,
    slots,
  };
}

/**
 * Evaluate and compute in-memory ranking + highlight transition for a single TT board,
 * identical to `upsertTimeTrialLeaderboardEntry` in `domain/leaderboards.mjs`.
 */
function evaluateTimeTrialBoardCandidate({
  phase,
  board,
  trackId,
  beforeEntries,
  candidate,
  isSyncedSingleTrack = false,
  nowMs,
}) {
  const entries = beforeEntries.slice();
  const candidateEntryKey = leaderboardEntryKey(candidate.teamKey, candidate.tasTag, candidate.decisionStepDtMs);
  const idx = entries.findIndex(
    (e) => leaderboardEntryKey(e && (e.teamKey || e.team), e && e.tasTag, e && e.decisionStepDtMs) === candidateEntryKey
  );

  let updated = false;
  let pbImproved = false;
  let supersededReplayId = null;
  let supersededSubmissionId = null;
  if (idx === -1) {
    entries.push(candidate);
    updated = true;
    pbImproved = true;
  } else {
    const prev = entries[idx];
    const prevMs = Number(prev.finishTimeMs);
    if (!Number.isFinite(prevMs) || candidate.finishTimeMs < prevMs) {
      entries[idx] = candidate;
      updated = true;
      pbImproved = true;
      if (prev.replayId && prev.replayId !== candidate.replayId) {
        supersededReplayId = String(prev.replayId);
      }
      if (prev.submissionId && prev.submissionId !== candidate.submissionId) {
        supersededSubmissionId = String(prev.submissionId);
      }
    } else if (prev.team !== candidate.team) {
      entries[idx] = { ...prev, team: candidate.team };
      updated = true;
    }
  }

  entries.sort((a, b) => {
    const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
    if (dt !== 0) return dt;
    const tagDiff = (normalizeTas(a.tasTag) === "AI" ? 0 : 1) - (normalizeTas(b.tasTag) === "AI" ? 0 : 1);
    if (tagDiff !== 0) return tagDiff;
    return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
  });

  const bestPerEntry = [];
  const seenKeys = new Set();
  for (const row of entries) {
    const ek = leaderboardEntryKey(row.teamKey || row.team, row.tasTag, row.decisionStepDtMs);
    if (!ek || seenKeys.has(ek)) continue;
    seenKeys.add(ek);
    bestPerEntry.push(row);
  }
  const ranked = assignLeaderboardTiers(bestPerEntry).entries;
  const myRow =
    ranked.find(
      (r) => leaderboardEntryKey(r.teamKey || r.team, r.tasTag, r.decisionStepDtMs) === candidateEntryKey
    ) || null;
  const highlightEvent = detectBoardHighlight({
    phase,
    board,
    trackId: board === "single_tt" ? trackId || DEFAULT_SINGLE_TT_TRACK : null,
    beforeEntries,
    afterEntries: entries,
    candidate,
    updated,
    isSyncedSingleTrack,
    nowMs,
  });

  return {
    updated,
    pbImproved,
    supersededReplayId,
    supersededSubmissionId,
    tasTag: candidate.tasTag,
    rank: myRow ? myRow.rank : null,
    tier: myRow ? myRow.tier : null,
    totalEntries: ranked.length,
    highlightEvent,
    afterEntries: entries,
  };
}

/**
 * Atomic 2-batch Time Trial submission scoring in D1:
 *   Batch #1 (READ):  Fetches existing rows for primary board + all synced `single_tt` tracks
 *                     (+ recent phase highlights for 30m anti-spam cooldown check) in ONE `db.batch()`!
 *   Batch #2 (WRITE): Atomically writes `blobs`, `submissions`, `1 + N` `leaderboard_entries`,
 *                     replay render queue transitions, and `highlights` + `notification_outbox` in ONE `db.batch()`!
 * Scales cleanly to 19-track `hard_tt` and 141-track `all_tt` with ZERO KV subrequests!
 */
export async function scoreTimeTrialSubmissionD1(
  db,
  {
    phase,
    updatedMeta,
    primaryBoard,
    primaryTrackId,
    primaryRow,
    syncedRows = [], // [{ trackId, row }]
    replayJobsToEnqueue = [],
    env = {},
    nowMs = Date.now(),
  }
) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const primaryD1Track = primaryBoard === "single_tt" ? String(primaryTrackId || DEFAULT_SINGLE_TT_TRACK) : "";

  const readStmts = [
    db
      .prepare(
        "SELECT * FROM leaderboard_entries WHERE phase = ?1 AND board = ?2 AND track_id = ?3 ORDER BY finish_time_ms ASC, evaluated_at ASC;"
      )
      .bind(cleanPhase, String(primaryBoard), primaryD1Track),
    ...syncedRows.map((sr) =>
      db
        .prepare(
          "SELECT * FROM leaderboard_entries WHERE phase = ?1 AND board = 'single_tt' AND track_id = ?2 ORDER BY finish_time_ms ASC, evaluated_at ASC;"
        )
        .bind(cleanPhase, String(sr.trackId))
    ),
    db
      .prepare("SELECT payload_json FROM highlights WHERE phase = ?1 ORDER BY evaluated_at_ms DESC LIMIT ?2;")
      .bind(cleanPhase, MAX_PUBLIC_HIGHLIGHTS),
  ];

  const readResults = await db.batch(readStmts);
  const primaryBefore = readResults[0].results.map((r) => mapD1LeaderboardRowToEntry(r, false)).filter(Boolean);
  const recentHighlights = readResults[readResults.length - 1].results
    .map((r) => safeJsonParse(r.payload_json, null))
    .filter(Boolean);

  const primaryEval = evaluateTimeTrialBoardCandidate({
    phase: cleanPhase,
    board: primaryBoard,
    trackId: primaryTrackId,
    beforeEntries: primaryBefore,
    candidate: primaryRow,
    nowMs,
  });

  const syncedHighlights = [];
  const syncedAfterDocs = [];
  const improvedSingleTrackSet = new Set();
  const supersededSingleReplayIds = new Set();
  for (let i = 0; i < syncedRows.length; i += 1) {
    const sr = syncedRows[i];
    const beforeTrack = readResults[i + 1].results.map((r) => mapD1LeaderboardRowToEntry(r, false)).filter(Boolean);
    const syncEval = evaluateTimeTrialBoardCandidate({
      phase: cleanPhase,
      board: "single_tt",
      trackId: sr.trackId,
      beforeEntries: beforeTrack,
      candidate: sr.row,
      isSyncedSingleTrack: true,
      nowMs,
    });
    if (syncEval.highlightEvent) {
      syncedHighlights.push(syncEval.highlightEvent);
    }
    if (syncEval.pbImproved) {
      improvedSingleTrackSet.add(String(sr.trackId));
      if (syncEval.supersededReplayId) {
        supersededSingleReplayIds.add(String(syncEval.supersededReplayId));
      }
    }
    syncedAfterDocs.push({
      trackId: sr.trackId,
      entries: syncEval.afterEntries,
      updated: syncEval.updated,
      pbImproved: syncEval.pbImproved,
      supersededReplayId: syncEval.supersededReplayId,
    });
  }

  let highlightPublished = null;
  const mergedHighlight = mergeSubmissionHighlights(primaryEval.highlightEvent, syncedHighlights, cleanPhase);
  if (mergedHighlight && !isSuppressedByCooldown(mergedHighlight, recentHighlights, nowMs)) {
    highlightPublished = sanitizePublicHighlightEvent(mergedHighlight, cleanPhase);
  }

  // Only render video for replays that entered or improved a leaderboard PB
  // (primary board PB or synced single_tt track PB). Non-PB runs stay archived
  // as `replay_only` so their `.ksvx` / `.ksv` files remain downloadable without
  // consuming render compute or R2 MP4/HLS storage.
  const jobsToRender = [];
  const jobsReplayOnly = [];
  for (const job of Array.isArray(replayJobsToEnqueue) ? replayJobsToEnqueue : []) {
    if (!job || !job.replayId) continue;
    const trackImproved = primaryEval.pbImproved || improvedSingleTrackSet.has(String(job.trackId || ""));
    if (trackImproved) jobsToRender.push(job);
    else jobsReplayOnly.push(job);
  }

  if (replayJobsToEnqueue.length > 0) {
    updatedMeta.evaluation.replayIds = replayJobsToEnqueue.map((j) => j.replayId);
    updatedMeta.evaluation.replayEntries = replayJobsToEnqueue.map((j) => ({
      replayId: j.replayId,
      trackId: j.trackId,
      finishTimeMs: j.finishTimeMs,
    }));
  }

  const replayOnlyStmts = jobsReplayOnly.map((j) => {
    const finishMs =
      Number.isFinite(Number(j.finishTimeMs)) && Number(j.finishTimeMs) > 0
        ? Math.round(Number(j.finishTimeMs))
        : null;
    return db
      .prepare(
        `UPDATE replays
         SET status = CASE WHEN status = 'ready' THEN status ELSE 'replay_only' END,
             render_queue_state = CASE WHEN status = 'ready' THEN render_queue_state ELSE 'none' END,
             worker_id = NULL,
             lease_expires_at_ms = 0,
             render_error = NULL,
             team = COALESCE(?1, team),
             tas_tag = COALESCE(?2, tas_tag),
             finish_time_ms = COALESCE(?3, finish_time_ms),
             updated_at_ms = ?4
         WHERE replay_id = ?5;`
      )
      .bind(
        j.team ? String(j.team) : null,
        j.tasTag ? normalizeTas(j.tasTag) : null,
        finishMs,
        Math.trunc(nowMs),
        String(j.replayId)
      );
  });

  const writeStmts = [
    ...buildBlobAndSubmissionUpsertStatements(db, updatedMeta, null, nowMs),
    buildTimeTrialLeaderboardUpsertStatement(db, {
      phase: cleanPhase,
      board: primaryBoard,
      trackId: primaryTrackId,
      row: primaryRow,
      nowMs,
    }),
    ...syncedRows.map((sr) =>
      buildTimeTrialLeaderboardUpsertStatement(db, {
        phase: cleanPhase,
        board: "single_tt",
        trackId: sr.trackId,
        row: sr.row,
        nowMs,
      })
    ),
    ...buildEnqueueReplayRenderJobStatementsD1(db, jobsToRender, nowMs),
    ...replayOnlyStmts,
  ];

  if (highlightPublished) {
    const configured = listConfiguredNotificationChannels(env);
    const channels = configured.length > 0 ? configured : ["discord"];
    const evalAt = String(highlightPublished.evaluatedAt || new Date(nowMs).toISOString());
    writeStmts.push(
      db
        .prepare(
          `INSERT INTO highlights (
             event_id, phase, board, track_id, kind, team_key,
             team_display, tas_tag, evaluated_at, evaluated_at_ms, payload_json
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
           ON CONFLICT(event_id) DO UPDATE SET payload_json = excluded.payload_json;`
        )
        .bind(
          String(highlightPublished.id),
          cleanPhase,
          String(highlightPublished.board),
          highlightPublished.trackId ? String(highlightPublished.trackId) : null,
          String(highlightPublished.kind),
          String(highlightPublished.team || "").toLowerCase(),
          String(highlightPublished.team || ""),
          normalizeTas(highlightPublished.tasTag),
          evalAt,
          parseIsoToMs(evalAt, nowMs),
          JSON.stringify(highlightPublished)
        )
    );
    for (const ch of channels) {
      writeStmts.push(
        db
          .prepare(
            `INSERT INTO notification_outbox (
               event_id, channel, phase, status, attempts,
               next_attempt_at_ms, sent_at, last_error, updated_at_ms
             ) VALUES (?1, ?2, ?3, 'pending', 0, 0, NULL, NULL, ?4)
             ON CONFLICT(event_id, channel) DO NOTHING;`
          )
          .bind(String(highlightPublished.id), String(ch), cleanPhase, Math.trunc(nowMs))
      );
    }
  }

  await db.batch(writeStmts);

  // Identify superseded old replayIds that are no longer referenced by ANY
  // active leaderboard entry (across single_tt and multi-track boards) so their
  // large MP4/HLS/poster blobs can be pruned while keeping `.ksvx`/`.ksv`.
  const candidateSupersededIds = new Set(supersededSingleReplayIds);
  if (primaryEval.pbImproved) {
    if (primaryEval.supersededReplayId) {
      candidateSupersededIds.add(String(primaryEval.supersededReplayId));
    }
    if (primaryEval.supersededSubmissionId && primaryBoard !== "single_tt") {
      try {
        const oldMultiRows = await db
          .prepare("SELECT replay_id FROM replays WHERE board = ?1 AND submission_id = ?2;")
          .bind(String(primaryBoard), String(primaryEval.supersededSubmissionId))
          .all();
        for (const r of (oldMultiRows && oldMultiRows.results) || []) {
          if (r && r.replay_id) candidateSupersededIds.add(String(r.replay_id));
        }
      } catch {
        // best-effort discovery
      }
    }
  }
  const newReplayIdSet = new Set(replayJobsToEnqueue.map((j) => String(j.replayId)));
  for (const rid of newReplayIdSet) candidateSupersededIds.delete(rid);

  let supersededReplayIdsToPrune = [];
  if (candidateSupersededIds.size > 0) {
    try {
      const candList = [...candidateSupersededIds];
      const placeholders = candList.map((_, idx) => `?${idx + 1}`).join(", ");
      const [stillByReplayRes, multiLbSubRes] = await Promise.all([
        db
          .prepare(`SELECT DISTINCT replay_id FROM leaderboard_entries WHERE replay_id IN (${placeholders});`)
          .bind(...candList)
          .all(),
        db
          .prepare(
            `SELECT DISTINCT r.replay_id
             FROM replays r
             JOIN leaderboard_entries lb
               ON lb.board = r.board AND lb.submission_id = r.submission_id
             WHERE r.replay_id IN (${placeholders});`
          )
          .bind(...candList)
          .all(),
      ]);
      const stillReferenced = new Set();
      for (const r of (stillByReplayRes && stillByReplayRes.results) || []) {
        if (r && r.replay_id) stillReferenced.add(String(r.replay_id));
      }
      for (const r of (multiLbSubRes && multiLbSubRes.results) || []) {
        if (r && r.replay_id) stillReferenced.add(String(r.replay_id));
      }
      supersededReplayIdsToPrune = candList.filter((rid) => !stillReferenced.has(rid));
    } catch {
      supersededReplayIdsToPrune = [];
    }
  }

  return {
    leaderboardUpdate: primaryEval,
    highlightPublished,
    primaryAfterEntries: primaryEval.afterEntries,
    syncedAfterDocs,
    enqueuedReplayIds: jobsToRender.map((j) => String(j.replayId)),
    replayOnlyIds: jobsReplayOnly.map((j) => String(j.replayId)),
    supersededReplayIdsToPrune,
  };
}

// ============================================================================
// 4. Replays, Column-Isolated Media & Replay Render Queue Primary Operations
// ============================================================================

export function hydrateReplayMetaRowD1(row) {
  if (!row) return null;
  const base = safeJsonParse(row.meta_json, {}) || {};
  const out = {
    ...base,
    replayId: String(row.replay_id || base.replayId || ""),
    submissionId: row.submission_id || base.submissionId || null,
    board: String(row.board || base.board || "single_tt"),
    trackId: String(row.track_id || base.trackId || DEFAULT_SINGLE_TT_TRACK),
    team: String(row.team || base.team || ""),
    kartId: String(row.kart_id || base.kartId || "demo_kart"),
    ...(row.driver_id ? { driverId: String(row.driver_id) } : {}),
    ...(Number.isInteger(row.official_color_id) ? { officialColorId: row.official_color_id } : {}),
    engineId: String(row.engine_id || base.engineId || "rekart_phys"),
    engineSha256: String(row.engine_sha256 || base.engineSha256 || ""),
    tasTag: normalizeTas(row.tas_tag || base.tasTag),
    finishTimeMs:
      row.finish_time_ms !== null && row.finish_time_ms !== undefined
        ? Number(row.finish_time_ms)
        : base.finishTimeMs ?? null,
    durationMs:
      row.duration_ms !== null && row.duration_ms !== undefined
        ? Number(row.duration_ms)
        : base.durationMs ?? null,
    laps: Number(row.laps) || base.laps || 1,
    stepDtMs: Number(row.step_dt_ms) || base.stepDtMs || 16,
    status: String(row.status || base.status || "staged"),
    renderError: row.render_error || base.renderError || null,
    ...(row.recorded_at ? { recordedAt: String(row.recorded_at) } : {}),
  };
  // Overlay column-isolated media assets so concurrent /media/* uploads never clobber siblings!
  if (row.ksvx_asset_json) out.ksvxAsset = safeJsonParse(row.ksvx_asset_json, out.ksvxAsset || null);
  if (row.ksv_asset_json) out.ksvAsset = safeJsonParse(row.ksv_asset_json, out.ksvAsset || null);
  if (row.video_asset_json) out.videoAsset = safeJsonParse(row.video_asset_json, out.videoAsset || null);
  if (row.video_chase_asset_json) out.videoChaseAsset = safeJsonParse(row.video_chase_asset_json, out.videoChaseAsset || null);
  if (row.hls_asset_json) out.hlsAsset = safeJsonParse(row.hls_asset_json, out.hlsAsset || null);
  if (row.hls_chase_asset_json) out.hlsChaseAsset = safeJsonParse(row.hls_chase_asset_json, out.hlsChaseAsset || null);
  if (row.poster_asset_json) out.posterAsset = safeJsonParse(row.poster_asset_json, out.posterAsset || null);
  if (row.poster_webp_asset_json) out.posterWebpAsset = safeJsonParse(row.poster_webp_asset_json, out.posterWebpAsset || null);
  if (out.hlsAsset && typeof out.hlsAsset === "object") {
    if (Number(out.hlsAsset.bytes) > 0) out.hlsBytes = Number(out.hlsAsset.bytes);
  }
  if (out.hlsChaseAsset && typeof out.hlsChaseAsset === "object") {
    if (Number(out.hlsChaseAsset.bytes) > 0) {
      out.hlsChaseBytes = Number(out.hlsChaseAsset.bytes);
    }
  }
  if (out.videoAsset && typeof out.videoAsset === "object") {
    if (out.videoAsset.sha256 && !out.videoSha256) out.videoSha256 = String(out.videoAsset.sha256);
    if (Number(out.videoAsset.bytes) > 0 && !out.videoBytes) out.videoBytes = Number(out.videoAsset.bytes);
  }
  if (out.videoChaseAsset && typeof out.videoChaseAsset === "object") {
    if (out.videoChaseAsset.sha256 && !out.videoChaseSha256) {
      out.videoChaseSha256 = String(out.videoChaseAsset.sha256);
    }
    if (Number(out.videoChaseAsset.bytes) > 0 && !out.videoChaseBytes) {
      out.videoChaseBytes = Number(out.videoChaseAsset.bytes);
    }
  }
  if (out.videoNativeAsset && typeof out.videoNativeAsset === "object") {
    if (out.videoNativeAsset.sha256 && !out.videoNativeSha256) {
      out.videoNativeSha256 = String(out.videoNativeAsset.sha256);
    }
    if (Number(out.videoNativeAsset.bytes) > 0 && !out.videoNativeBytes) {
      out.videoNativeBytes = Number(out.videoNativeAsset.bytes);
    }
  }
  if (out.ksvxAsset && typeof out.ksvxAsset === "object") {
    if (out.ksvxAsset.sha256 && !out.ksvxSha256) out.ksvxSha256 = String(out.ksvxAsset.sha256);
    if (Number(out.ksvxAsset.bytes) > 0 && !out.ksvxBytes) out.ksvxBytes = Number(out.ksvxAsset.bytes);
  }
  if (out.ksvAsset && typeof out.ksvAsset === "object") {
    if (out.ksvAsset.sha256 && !out.ksvSha256) out.ksvSha256 = String(out.ksvAsset.sha256);
    if (Number(out.ksvAsset.bytes) > 0 && !out.ksvBytes) out.ksvBytes = Number(out.ksvAsset.bytes);
  }
  return out;
}

export async function ensureReplaySkeletonRowD1(db, replayId, nowMs = Date.now()) {
  if (!db || !replayId) return;
  const stagedAt = new Date(nowMs).toISOString();
  await db
    .prepare(
      `INSERT INTO replays (
         replay_id, board, track_id, team, kart_id, engine_id, engine_sha256,
         tas_tag, laps, step_dt_ms, status, render_queue_state,
         enqueued_at_ms, updated_at_ms, meta_json
       ) VALUES (
         ?1, 'single_tt', ?2, 'unknown', 'demo_kart', 'rekart_phys', '',
         'AI', 1, 16, 'staged', 'none', ?3, ?3, ?4
       )
       ON CONFLICT(replay_id) DO NOTHING;`
    )
    .bind(
      String(replayId),
      DEFAULT_SINGLE_TT_TRACK,
      Math.trunc(nowMs),
      JSON.stringify({ replayId: String(replayId), status: "staged", stagedAt })
    )
    .run();
}

export async function loadReplayMetaD1(db, replayId) {
  if (!db || !replayId) return null;
  const row = await db
    .prepare("SELECT * FROM replays WHERE replay_id = ?1;")
    .bind(String(replayId))
    .first();
  return hydrateReplayMetaRowD1(row);
}

export async function listNativeVerificationCandidatesD1(
  db,
  phase,
  { maxItems = 24, maxRecordVideos = 6 } = {}
) {
  if (!db) return [];
  const cleanPhase = String(phase || "phase1_live").trim();
  const cleanMax = Math.max(1, Math.min(100, Math.trunc(Number(maxItems) || 24)));
  const cleanMaxVideo = Math.max(0, Math.min(cleanMax, Math.trunc(Number(maxRecordVideos) ?? 6)));

  const [rplRes, singleLbRes] = await db.batch([
    db.prepare(
      `SELECT replay_id, submission_id, board, track_id, team, kart_id, tas_tag,
              finish_time_ms, duration_ms, status, enqueued_at_ms,
              (ksv_asset_json IS NOT NULL) AS has_ksv, meta_json
       FROM replays
       WHERE ksvx_asset_json IS NOT NULL
         AND board NOT LIKE 'battle_%'
         AND COALESCE(json_extract(meta_json, '$.nativeVerified'), 0) != 1
         AND json_extract(meta_json, '$.nativeVerifyError') IS NULL
       ORDER BY enqueued_at_ms DESC
       LIMIT 200;`
    ),
    db
      .prepare(
        `SELECT track_id, replay_id, finish_time_ms
         FROM leaderboard_entries
         WHERE phase = ?1
           AND board = 'single_tt'
           AND replay_id IS NOT NULL
           AND replay_id != ''
         ORDER BY track_id ASC, finish_time_ms ASC, evaluated_at ASC;`
      )
      .bind(cleanPhase),
  ]);

  const singlePbReplayIds = new Set();
  const singleRank1ReplayIds = new Set();
  const seenTrackForRank1 = new Set();
  for (const row of (singleLbRes && singleLbRes.results) || []) {
    if (!row || !row.replay_id) continue;
    const rid = String(row.replay_id);
    const tid = String(row.track_id || "");
    singlePbReplayIds.add(rid);
    if (tid && !seenTrackForRank1.has(tid)) {
      seenTrackForRank1.add(tid);
      singleRank1ReplayIds.add(rid);
    }
  }

  const videoBucket = [];
  const fastBucket = [];
  for (const r of (rplRes && rplRes.results) || []) {
    if (!r || !r.replay_id) continue;
    const rid = String(r.replay_id);
    const meta = safeJsonParse(r.meta_json, {}) || {};
    if (meta.nativeVerified === true || meta.videoNativeAsset || meta.nativeVerifyError) continue;
    const isDirectSinglePb = r.board === "single_tt" && singlePbReplayIds.has(rid);
    const isSyncedSingleRank1 = r.board !== "single_tt" && singleRank1ReplayIds.has(rid);
    const eligibleForVideo = isDirectSinglePb || isSyncedSingleRank1;
    const item = {
      replayId: rid,
      submissionId: r.submission_id || null,
      board: String(r.board || "single_tt"),
      trackId: String(r.track_id || ""),
      team: String(r.team || ""),
      kartId: String(r.kart_id || ""),
      tasTag: normalizeTas(r.tas_tag),
      finishTimeMs: Number.isFinite(Number(r.finish_time_ms)) ? Number(r.finish_time_ms) : null,
      durationMs: Number.isFinite(Number(r.duration_ms)) ? Number(r.duration_ms) : null,
      ksvxUrl: `/v1/replays/${encodeURIComponent(rid)}/ksvx`,
      ...(Number(r.has_ksv) ? { ksvUrl: `/v1/replays/${encodeURIComponent(rid)}/ksv` } : {}),
      shouldRecordVideo: false,
      videoPolicyReason: isDirectSinglePb
        ? "single_tt_pb"
        : isSyncedSingleRank1
          ? "synced_single_track_rank1"
          : "fast_verify_only",
    };
    if (eligibleForVideo) {
      videoBucket.push(item);
    } else {
      fastBucket.push(item);
    }
  }

  const selected = [];
  let videoAssigned = 0;
  for (const it of videoBucket) {
    if (selected.length >= cleanMax) break;
    if (videoAssigned < cleanMaxVideo) {
      it.shouldRecordVideo = true;
      videoAssigned += 1;
    }
    selected.push(it);
  }
  for (const it of fastBucket) {
    if (selected.length >= cleanMax) break;
    selected.push(it);
  }
  return selected;
}

export function buildEnqueueReplayRenderJobStatementsD1(db, jobs = [], nowMs = Date.now()) {
  const stmts = [];
  for (const j of jobs) {
    if (!j || !j.replayId) continue;
    const finishMs = Number.isFinite(Number(j.finishTimeMs)) ? Math.round(Number(j.finishTimeMs)) : null;
    stmts.push(
      db
        .prepare(
          `UPDATE replays
           SET status = CASE WHEN status = 'render_failed' THEN 'staged' ELSE status END,
               render_queue_state = CASE WHEN status = 'ready' AND ?1 = 0 THEN 'done' ELSE 'queued' END,
               render_attempts = 0,
               worker_id = NULL,
               lease_expires_at_ms = 0,
               render_error = NULL,
               team = COALESCE(?2, team),
               tas_tag = COALESCE(?3, tas_tag),
               finish_time_ms = COALESCE(?4, finish_time_ms),
               enqueued_at_ms = ?5,
               updated_at_ms = ?5
           WHERE replay_id = ?6;`
        )
        .bind(
          j.forceRerender === true ? 1 : 0,
          j.team ? String(j.team) : null,
          j.tasTag ? normalizeTas(j.tasTag) : null,
          finishMs,
          Math.trunc(nowMs),
          String(j.replayId)
        )
    );
  }
  return stmts;
}

export async function enqueueReplayRenderJobsD1(db, jobs = [], nowMs = Date.now(), { forceRerender = true } = {}) {
  const enriched = (Array.isArray(jobs) ? jobs : [])
    .filter((j) => j && j.replayId)
    .map((j) => ({ ...j, forceRerender }));
  if (enriched.length === 0) return [];
  const stmts = buildEnqueueReplayRenderJobStatementsD1(db, enriched, nowMs);
  if (stmts.length > 0) {
    await db.batch(stmts);
  }
  return enriched.map((j) => String(j.replayId));
}

export async function countReplayRenderQueueRemainingD1(db) {
  const cnt = await db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM replays WHERE render_queue_state IN ('queued', 'rendering') AND ksvx_asset_json IS NOT NULL;"
    )
    .first("cnt");
  return Number(cnt) || 0;
}

export async function getReplayQueueStatusD1(db, nowMs = Date.now()) {
  const [queueRes, failedRes, publishedCnt] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM replays
         WHERE render_queue_state IN ('queued', 'rendering') AND ksvx_asset_json IS NOT NULL
         ORDER BY enqueued_at_ms ASC, replay_id ASC;`
      )
      .all(),
    db
      .prepare(
        `SELECT * FROM replays
         WHERE status = 'render_failed' OR render_queue_state = 'failed'
         ORDER BY updated_at_ms DESC
         LIMIT ?1;`
      )
      .bind(MAX_REPLAY_FAILED_LOG)
      .all(),
    db.prepare("SELECT COUNT(*) AS cnt FROM replays WHERE status = 'ready';").first("cnt"),
  ]);

  let queuedCount = 0;
  let renderingCount = 0;
  let expiredLeaseCount = 0;
  for (const r of queueRes.results) {
    if (r.render_queue_state === "rendering") {
      if (Number(r.lease_expires_at_ms || 0) <= nowMs) expiredLeaseCount += 1;
      else renderingCount += 1;
    } else {
      queuedCount += 1;
    }
  }

  return {
    queueDepth: queueRes.results.length,
    queuedCount,
    renderingCount,
    expiredLeaseCount,
    pendingBatchCount: 0,
    failedCount: failedRes.results.length,
    publishedCount: Number(publishedCnt) || 0,
    queue: queueRes.results.slice(0, 50).map((q) => ({
      replayId: q.replay_id,
      board: q.board,
      trackId: q.track_id,
      team: q.team,
      status: q.render_queue_state,
      attempts: Number(q.render_attempts) || 0,
      workerId: q.worker_id || null,
      enqueuedAt: q.enqueued_at_ms ? new Date(Number(q.enqueued_at_ms)).toISOString() : null,
      leaseExpiresAt: q.lease_expires_at_ms ? new Date(Number(q.lease_expires_at_ms)).toISOString() : null,
    })),
    failed: failedRes.results.slice(0, 50).map((f) => ({
      replayId: f.replay_id,
      board: f.board || null,
      trackId: f.track_id || null,
      team: f.team || null,
      reason: String(f.render_error || "Render failed"),
      failedAt: new Date(Number(f.updated_at_ms) || nowMs).toISOString(),
    })),
  };
}

export async function retryFailedReplaysD1(db, { replayIds = null, limit = 20, nowMs = Date.now() } = {}) {
  const cap = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));
  let rows;
  if (Array.isArray(replayIds) && replayIds.length > 0) {
    const placeholders = replayIds.map((_, idx) => `?${idx + 1}`).join(", ");
    const res = await db
      .prepare(
        `SELECT replay_id FROM replays
         WHERE (status = 'render_failed' OR render_queue_state = 'failed')
           AND ksvx_asset_json IS NOT NULL
           AND replay_id IN (${placeholders})
         ORDER BY updated_at_ms DESC
         LIMIT ?${replayIds.length + 1};`
      )
      .bind(...replayIds, cap)
      .all();
    rows = res.results;
  } else {
    const res = await db
      .prepare(
        `SELECT replay_id FROM replays
         WHERE (status = 'render_failed' OR render_queue_state = 'failed')
           AND ksvx_asset_json IS NOT NULL
         ORDER BY updated_at_ms DESC
         LIMIT ?1;`
      )
      .bind(cap)
      .all();
    rows = res.results;
  }
  const ids = rows.map((r) => String(r.replay_id));
  if (ids.length > 0) {
    await enqueueReplayRenderJobsD1(
      db,
      ids.map((id) => ({ replayId: id })),
      nowMs,
      { forceRerender: true }
    );
  }
  return ids;
}

export async function markReplayRenderFailedD1(db, replayId, reason, nowMs = Date.now()) {
  const rmeta = await loadReplayMetaD1(db, replayId);
  if (!rmeta) return null;
  const failedAt = new Date(nowMs).toISOString();
  const nextMeta = {
    ...rmeta,
    status: "render_failed",
    renderError: String(reason || "Render failed").slice(0, 300),
    updatedAt: failedAt,
  };
  await upsertReplayMetaD1(db, nextMeta, { renderQueueState: "failed", nowMs });
  return nextMeta;
}

export async function publishReplayD1(
  db,
  publishedMeta,
  { seasonPhase = "phase0_prep", nowMs = Date.now() } = {}
) {
  await upsertReplayMetaD1(db, publishedMeta, { renderQueueState: "done", nowMs });
  await db
    .prepare(
      "UPDATE replays SET worker_id = NULL, lease_expires_at_ms = 0, render_error = NULL WHERE replay_id = ?1;"
    )
    .bind(String(publishedMeta.replayId))
    .run();

  if (TIME_TRIAL_BOARD_IDS.has(publishedMeta.board) && publishedMeta.submissionId) {
    const hasKsvVal = Boolean(publishedMeta.ksvAsset || publishedMeta.externalKsvUrl);
    const d1Track =
      publishedMeta.board === "single_tt"
        ? String(publishedMeta.trackId || DEFAULT_SINGLE_TT_TRACK)
        : "";
    await db
      .prepare(
        `UPDATE leaderboard_entries
         SET replay_id = ?1,
             has_ksv = ?2,
             updated_at_ms = ?3
         WHERE phase = ?4
           AND board = ?5
           AND track_id = ?6
           AND submission_id = ?7
           AND (replay_id IS NULL OR replay_id = '');`
      )
      .bind(
        String(publishedMeta.replayId),
        hasKsvVal ? 1 : 0,
        Math.trunc(nowMs),
        String(seasonPhase),
        String(publishedMeta.board),
        d1Track,
        String(publishedMeta.submissionId)
      )
      .run();
  }

  const totalPublished =
    Number(await db.prepare("SELECT COUNT(*) AS cnt FROM replays WHERE status = 'ready';").first("cnt")) || 0;
  return { totalPublished };
}

export async function pruneReplayVideoD1(
  db,
  replayId,
  prunedMeta,
  { nowMs = Date.now() } = {}
) {
  if (!db || !replayId) {
    return { updated: false, replay: null, totalPublished: 0 };
  }
  const cleanId = String(replayId);
  const existing = await loadReplayMetaD1(db, cleanId);
  if (!existing) {
    const totalPublished =
      Number(await db.prepare("SELECT COUNT(*) AS cnt FROM replays WHERE status = 'ready';").first("cnt")) || 0;
    return { updated: false, replay: null, totalPublished };
  }
  const nextMeta = prunedMeta || {
    ...existing,
    status: "replay_only",
    videoAsset: null,
    videoChaseAsset: null,
    hlsAsset: null,
    hlsChaseAsset: null,
    posterAsset: null,
    posterWebpAsset: null,
    videoBytes: 0,
    videoSha256: null,
    videoChaseBytes: 0,
    videoChaseSha256: null,
    hlsBytes: 0,
    hlsChaseBytes: 0,
    hlsVariants: null,
    updatedAt: new Date(nowMs).toISOString(),
  };
  await db
    .prepare(
      `UPDATE replays
       SET status = 'replay_only',
           render_queue_state = 'none',
           worker_id = NULL,
           lease_expires_at_ms = 0,
           render_error = NULL,
           published_at_ms = NULL,
           video_asset_json = NULL,
           video_chase_asset_json = NULL,
           hls_asset_json = NULL,
           hls_chase_asset_json = NULL,
           poster_asset_json = NULL,
           poster_webp_asset_json = NULL,
           updated_at_ms = ?1,
           meta_json = ?2
       WHERE replay_id = ?3;`
    )
    .bind(Math.trunc(nowMs), JSON.stringify(nextMeta), cleanId)
    .run();
  const totalPublished =
    Number(await db.prepare("SELECT COUNT(*) AS cnt FROM replays WHERE status = 'ready';").first("cnt")) || 0;
  return {
    updated: true,
    replay: nextMeta,
    totalPublished,
  };
}

export async function deleteReplayD1(
  db,
  replayId,
  { nowMs = Date.now() } = {}
) {
  if (!db || !replayId) {
    return { deleted: false, replay: null, totalPublished: 0 };
  }
  const cleanId = String(replayId);
  const existing = await loadReplayMetaD1(db, cleanId);
  if (existing) {
    await db.batch([
      db
        .prepare(
          `UPDATE leaderboard_entries
           SET replay_id = NULL,
               has_ksv = 0,
               updated_at_ms = ?1
           WHERE replay_id = ?2;`
        )
        .bind(Math.trunc(nowMs), cleanId),
      db.prepare("DELETE FROM replays WHERE replay_id = ?1;").bind(cleanId),
    ]);
  }
  const totalPublished =
    Number(await db.prepare("SELECT COUNT(*) AS cnt FROM replays WHERE status = 'ready';").first("cnt")) || 0;
  return {
    deleted: Boolean(existing),
    replay: existing || null,
    totalPublished,
  };
}

export async function queryPublicReplaysD1(
  db,
  {
    board = null,
    track = "",
    engine = "",
    tag = "",
    team = "",
    submissionId = "",
    sort = "newest",
    limit = 24,
    offset = 0,
  } = {}
) {
  const cleanSubId = String(submissionId || "").trim();
  const clauses = [
    cleanSubId ? "status IN ('ready', 'staged', 'replay_only', 'render_failed')" : "status = 'ready'",
  ];
  const binds = [];
  if (cleanSubId) {
    binds.push(cleanSubId);
    clauses.push(`submission_id = ?${binds.length}`);
  }
  if (board) {
    binds.push(String(board));
    clauses.push(`board = ?${binds.length}`);
  }
  if (track) {
    binds.push(String(track));
    clauses.push(`track_id = ?${binds.length}`);
  }
  if (engine) {
    binds.push(String(engine));
    clauses.push(`engine_id = ?${binds.length}`);
  }
  if (tag === "AI" || tag === "TAS") {
    binds.push(tag);
    clauses.push(`tas_tag = ?${binds.length}`);
  }
  if (team) {
    binds.push(String(team).toLowerCase());
    clauses.push(`LOWER(team) = ?${binds.length}`);
  }

  const whereSql = clauses.join(" AND ");
  const orderSql =
    sort === "track"
      ? "track_id ASC, published_at_ms DESC, updated_at_ms DESC"
      : sort === "fastest"
        ? "CASE WHEN finish_time_ms IS NULL THEN 1 ELSE 0 END ASC, finish_time_ms ASC, published_at_ms DESC"
        : "published_at_ms DESC, updated_at_ms DESC";

  const [countRow, itemsRes, boardsRes, tracksRes, enginesRes, latestRow] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS cnt FROM replays WHERE ${whereSql};`).bind(...binds).first(),
    db
      .prepare(
        `SELECT * FROM replays WHERE ${whereSql} ORDER BY ${orderSql} LIMIT ?${binds.length + 1} OFFSET ?${binds.length + 2};`
      )
      .bind(...binds, Math.max(1, Math.min(200, Math.trunc(Number(limit) || 24))), Math.max(0, Math.trunc(Number(offset) || 0)))
      .all(),
    db.prepare("SELECT DISTINCT board FROM replays WHERE status = 'ready' ORDER BY board ASC;").all(),
    db.prepare("SELECT DISTINCT track_id FROM replays WHERE status = 'ready' ORDER BY track_id ASC;").all(),
    db.prepare("SELECT DISTINCT engine_id FROM replays WHERE status = 'ready' ORDER BY engine_id ASC;").all(),
    db.prepare("SELECT recorded_at, updated_at_ms FROM replays WHERE status = 'ready' ORDER BY published_at_ms DESC LIMIT 1;").first(),
  ]);

  const updatedAt = latestRow
    ? latestRow.recorded_at || (latestRow.updated_at_ms ? new Date(Number(latestRow.updated_at_ms)).toISOString() : null)
    : null;

  return {
    total: Number(countRow && countRow.cnt) || 0,
    updatedAt,
    items: itemsRes.results.map(hydrateReplayMetaRowD1).filter(Boolean),
    facets: {
      boards: boardsRes.results.map((r) => r.board).filter(Boolean),
      tracks: tracksRes.results.map((r) => r.track_id).filter(Boolean),
      engines: enginesRes.results.map((r) => r.engine_id).filter(Boolean),
    },
  };
}

export async function findReplaysForLeaderboardBackfillD1(db, { board, trackId = null, submissionIds = [] }) {
  const ids = [...new Set((Array.isArray(submissionIds) ? submissionIds : []).filter(Boolean).map(String))];
  if (!db || ids.length === 0) return new Map();
  const placeholders = ids.map((_, idx) => `?${idx + 2}`).join(", ");
  let sql = `SELECT * FROM replays WHERE board = ?1 AND submission_id IN (${placeholders})`;
  const binds = [String(board), ...ids];
  if (board === "single_tt" && trackId) {
    binds.push(String(trackId));
    sql += ` AND track_id = ?${binds.length}`;
  }
  sql += " ORDER BY CASE WHEN status = 'ready' THEN 0 ELSE 1 END ASC, updated_at_ms DESC;";
  const res = await db.prepare(sql).bind(...binds).all();
  const map = new Map();
  for (const r of res.results) {
    const hydrated = hydrateReplayMetaRowD1(r);
    if (!hydrated || !hydrated.submissionId || map.has(hydrated.submissionId)) continue;
    if (
      hydrated.videoAsset ||
      hydrated.externalVideoUrl ||
      hydrated.ksvxAsset ||
      hydrated.externalKsvxUrl
    ) {
      map.set(hydrated.submissionId, {
        replayId: hydrated.replayId,
        hasKsv: Boolean(hydrated.ksvAsset || hydrated.externalKsvUrl),
      });
    }
  }
  return map;
}

// ============================================================================
// 5. Decoupled Highlights & Outbox Primary Read / Write / Cron Flush
// ============================================================================

export async function recordHighlightEventD1(db, phase, event, env = {}, nowMs = Date.now()) {
  if (!db || !event) return { recorded: false, suppressed: false, event: null };
  const cleanPhase = String(phase || "phase0_prep").trim();
  const recentRes = await db
    .prepare("SELECT payload_json FROM highlights WHERE phase = ?1 ORDER BY evaluated_at_ms DESC LIMIT ?2;")
    .bind(cleanPhase, MAX_PUBLIC_HIGHLIGHTS)
    .all();
  const existingItems = recentRes.results.map((r) => safeJsonParse(r.payload_json, null)).filter(Boolean);
  if (isSuppressedByCooldown(event, existingItems, nowMs)) {
    return { recorded: false, suppressed: true, event: null };
  }
  const sanitized = sanitizePublicHighlightEvent(event, cleanPhase);
  const configured = listConfiguredNotificationChannels(env);
  const channels = configured.length > 0 ? configured : ["discord"];
  await recordHighlightAndOutboxD1(db, {
    phase: cleanPhase,
    event: sanitized,
    channels,
    nowMs,
  });
  return { recorded: true, suppressed: false, event: sanitized };
}

export async function loadPublicHighlightsD1(db, phase, limit = 20) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const cappedLimit = Math.max(1, Math.min(MAX_PUBLIC_HIGHLIGHTS, Math.trunc(Number(limit) || 20)));
  const rowsRes = await db
    .prepare(
      "SELECT payload_json, evaluated_at FROM highlights WHERE phase = ?1 ORDER BY evaluated_at_ms DESC, rowid DESC LIMIT ?2;"
    )
    .bind(cleanPhase, cappedLimit)
    .all();
  const items = rowsRes.results
    .map((r) => sanitizePublicHighlightEvent(safeJsonParse(r.payload_json, null), cleanPhase))
    .filter(Boolean);
  return {
    ok: true,
    schema: HIGHLIGHTS_SCHEMA,
    phase: cleanPhase,
    warmupRankOnly: isWarmupPhase(cleanPhase),
    updatedAt: (items[0] && items[0].evaluatedAt) || null,
    count: items.length,
    items,
  };
}

export async function listScoredSingleTrackIdsD1(db, phase) {
  if (!db) return [];
  const cleanPhase = String(phase || "phase0_prep").trim();
  const res = await db
    .prepare(
      "SELECT DISTINCT track_id FROM leaderboard_entries WHERE phase = ?1 AND board = 'single_tt' AND track_id != '' ORDER BY track_id ASC;"
    )
    .bind(cleanPhase)
    .all();
  return ((res && res.results) || []).map((r) => String((r && r.track_id) || "").trim()).filter(Boolean);
}

export async function listHighlightedSingleTrackIdsD1(db, phase) {
  if (!db) return [];
  const cleanPhase = String(phase || "phase0_prep").trim();
  const res = await db
    .prepare(
      "SELECT DISTINCT track_id FROM highlights WHERE phase = ?1 AND board = 'single_tt' AND track_id IS NOT NULL AND track_id != '';"
    )
    .bind(cleanPhase)
    .all();
  return ((res && res.results) || []).map((r) => String((r && r.track_id) || "").trim()).filter(Boolean);
}

/**
 * Silently enrich existing D1 `highlights` rows in `phase1_live` that predate `replayId`
 * propagation by matching against `leaderboard_entries` and `replays` (touching `highlights`
 * ONLY and NEVER inserting into `notification_outbox` so zero duplicate Discord pushes fire).
 */
export async function hydrateExistingHighlightReplayIdsD1(db, phase) {
  if (!db) return 0;
  const cleanPhase = String(phase || "phase0_prep").trim();
  if (isWarmupPhase(cleanPhase)) return 0;

  const hlRes = await db
    .prepare(
      "SELECT event_id, board, track_id, kind, team_key, tas_tag, evaluated_at_ms, payload_json FROM highlights WHERE phase = ?1;"
    )
    .bind(cleanPhase)
    .all();
  const hlRows = (hlRes && hlRes.results) || [];
  const candidates = [];
  for (const row of hlRows) {
    if (!row || row.kind === "battle_entry") continue;
    const payload = safeJsonParse(row.payload_json, null);
    if (!payload || payload.replayId) continue;
    candidates.push({ row, payload });
  }
  if (candidates.length === 0) return 0;

  const [lbRes, rplRes] = await db.batch([
    db
      .prepare(
        "SELECT board, track_id, team_key, tas_tag, finish_time_ms, replay_id, has_ksv, replay_count FROM leaderboard_entries WHERE phase = ?1 AND replay_id IS NOT NULL AND replay_id != '';"
      )
      .bind(cleanPhase),
    db.prepare(
      "SELECT replay_id, submission_id, board, track_id, LOWER(team) AS team_key, tas_tag, finish_time_ms, enqueued_at_ms, ksv_asset_json FROM replays WHERE ksvx_asset_json IS NOT NULL;"
    ),
  ]);

  const lbRows = (lbRes && lbRes.results) || [];
  const rplRows = (rplRes && rplRes.results) || [];
  const rplCountBySub = new Map();
  for (const r of rplRows) {
    if (r && r.submission_id) {
      rplCountBySub.set(r.submission_id, (rplCountBySub.get(r.submission_id) || 0) + 1);
    }
  }

  const updateStmts = [];
  for (const { row, payload } of candidates) {
    const board = String(row.board || payload.board || "");
    const trackId = board === "single_tt" ? String(row.track_id || payload.trackId || DEFAULT_SINGLE_TT_TRACK) : "";
    const teamKey = String(row.team_key || payload.team || "").toLowerCase();
    const tasTag = normalizeTas(row.tas_tag || payload.tasTag);
    const finishMs = Number(payload.finishTimeMs) || 0;
    const evalMs = Number(row.evaluated_at_ms) || Date.parse(payload.evaluatedAt || "") || 0;

    let matchedRid = null;
    let matchedHasKsv = !board.startsWith("battle_");
    let matchedCount = 1;

    if (!board.startsWith("battle_")) {
      const lbHit = lbRows.find(
        (l) =>
          l.board === board &&
          String(l.track_id || "") === trackId &&
          String(l.team_key || "") === teamKey &&
          normalizeTas(l.tas_tag) === tasTag &&
          (finishMs <= 0 || Number(l.finish_time_ms) === finishMs)
      );
      if (lbHit && lbHit.replay_id) {
        matchedRid = String(lbHit.replay_id);
        matchedHasKsv = Number(lbHit.has_ksv) !== 0;
        matchedCount = Math.max(1, Number(lbHit.replay_count) || 1);
      } else {
        const rplMatches = rplRows.filter(
          (r) =>
            r.board === board &&
            (board !== "single_tt" || String(r.track_id || "") === trackId) &&
            String(r.team_key || "") === teamKey &&
            normalizeTas(r.tas_tag) === tasTag &&
            (board !== "single_tt" || finishMs <= 0 || Number(r.finish_time_ms) === finishMs)
        );
        if (rplMatches.length > 0) {
          rplMatches.sort(
            (a, b) =>
              Math.abs((Number(a.enqueued_at_ms) || 0) - evalMs) -
                Math.abs((Number(b.enqueued_at_ms) || 0) - evalMs) ||
              String(a.track_id || "").localeCompare(String(b.track_id || ""))
          );
          const best = rplMatches[0];
          matchedRid = String(best.replay_id);
          matchedHasKsv = Boolean(best.ksv_asset_json);
          matchedCount = best.submission_id ? rplCountBySub.get(best.submission_id) || 1 : 1;
        }
      }
    } else {
      const btlMatches = rplRows.filter(
        (r) =>
          r.board === board &&
          evalMs > 0 &&
          Number(r.enqueued_at_ms) > 0 &&
          Math.abs(Number(r.enqueued_at_ms) - evalMs) <= 15 * 60 * 1000
      );
      if (btlMatches.length > 0) {
        btlMatches.sort(
          (a, b) =>
            Math.abs(Number(a.enqueued_at_ms) - evalMs) - Math.abs(Number(b.enqueued_at_ms) - evalMs) ||
            String(a.replay_id).localeCompare(String(b.replay_id))
        );
        const best = btlMatches[0];
        matchedRid = String(best.replay_id);
        matchedHasKsv = Boolean(best.ksv_asset_json);
        matchedCount = btlMatches.length;
      }
    }

    if (!matchedRid) continue;
    let nextSynced = payload.syncedTrackRecords;
    if (Array.isArray(payload.syncedTrackRecords) && payload.syncedTrackRecords.length > 0) {
      nextSynced = payload.syncedTrackRecords.map((s) => {
        if (!s || s.replayId || !s.trackId) return s;
        const stid = String(s.trackId);
        const sFinish = Number(s.finishTimeMs) || 0;
        const sLb = lbRows.find(
          (l) =>
            l.board === "single_tt" &&
            String(l.track_id || "") === stid &&
            String(l.team_key || "") === teamKey &&
            normalizeTas(l.tas_tag) === tasTag &&
            (sFinish <= 0 || Number(l.finish_time_ms) === sFinish)
        );
        if (sLb && sLb.replay_id) {
          return { ...s, replayId: String(sLb.replay_id), hasKsv: Number(sLb.has_ksv) !== 0 };
        }
        const sRpl =
          rplRows.find(
            (r) =>
              r.board === board &&
              String(r.track_id || "") === stid &&
              String(r.team_key || "") === teamKey &&
              normalizeTas(r.tas_tag) === tasTag &&
              (sFinish <= 0 || Number(r.finish_time_ms) === sFinish)
          ) ||
          rplRows.find(
            (r) =>
              r.board === "single_tt" &&
              String(r.track_id || "") === stid &&
              String(r.team_key || "") === teamKey &&
              normalizeTas(r.tas_tag) === tasTag &&
              (sFinish <= 0 || Number(r.finish_time_ms) === sFinish)
          );
        if (sRpl && sRpl.replay_id) {
          return { ...s, replayId: String(sRpl.replay_id), hasKsv: Boolean(sRpl.ksv_asset_json) };
        }
        return s;
      });
    }
    const nextPayload = sanitizePublicHighlightEvent(
      {
        ...payload,
        ...(nextSynced ? { syncedTrackRecords: nextSynced } : {}),
        replayId: matchedRid,
        hasKsv: matchedHasKsv,
        ...(matchedCount > 1 ? { replayCount: matchedCount } : {}),
      },
      cleanPhase
    );
    if (!nextPayload || !nextPayload.replayId) continue;
    updateStmts.push(
      db
        .prepare("UPDATE highlights SET payload_json = ?1 WHERE event_id = ?2;")
        .bind(JSON.stringify(nextPayload), String(row.event_id))
    );
  }

  if (updateStmts.length > 0) {
    await db.batch(updateStmts);
  }
  return updateStmts.length;
}

export async function flushHighlightNotificationsD1({
  db,
  env = {},
  fetchImpl = fetch,
  nowMs = Date.now(),
  phase = null,
  maxPerRun = 5,
}) {
  const cleanPhase = String(phase || (env && env.SEASON_PHASE) || "phase0_prep").trim();
  const configuredChannels = listConfiguredNotificationChannels(env);
  const summary = {
    ok: true,
    phase: cleanPhase,
    configuredChannels,
    processed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    skipped: 0,
  };
  if (!db || configuredChannels.length === 0) {
    return summary;
  }

  let budget = Math.max(1, Math.min(20, Math.trunc(Number(maxPerRun) || 5)));
  const chPlaceholders = configuredChannels.map((_, idx) => `?${idx + 3}`).join(", ");
  const dueRes = await db
    .prepare(
      `SELECT o.event_id, o.channel, o.attempts, o.next_attempt_at_ms,
              h.evaluated_at, h.evaluated_at_ms, h.payload_json
       FROM notification_outbox o
       JOIN highlights h ON h.event_id = o.event_id
       WHERE o.phase = ?1
         AND o.status = 'pending'
         AND o.next_attempt_at_ms <= ?2
         AND o.channel IN (${chPlaceholders})
       ORDER BY h.evaluated_at_ms ASC, h.rowid ASC
       LIMIT ?${configuredChannels.length + 3};`
    )
    .bind(cleanPhase, Math.trunc(nowMs), ...configuredChannels, budget * 2)
    .all();

  for (const row of dueRes.results) {
    if (budget <= 0) break;
    const item = safeJsonParse(row.payload_json, null);
    if (!item) continue;
    const itemTs = Number(row.evaluated_at_ms) || Date.parse(row.evaluated_at || "");
    const prevAttempts = Number(row.attempts) || 0;

    if (prevAttempts === 0 && Number.isFinite(itemTs) && nowMs - itemTs > MAX_PENDING_EVENT_AGE_MS) {
      await db
        .prepare(
          `UPDATE notification_outbox
           SET status = 'skipped_expired',
               last_error = 'Event older than 24h before first delivery attempt',
               updated_at_ms = ?1
           WHERE event_id = ?2 AND channel = ?3;`
        )
        .bind(Math.trunc(nowMs), row.event_id, row.channel)
        .run();
      summary.skipped += 1;
      continue;
    }

    budget -= 1;
    summary.processed += 1;
    const attempts = prevAttempts + 1;

    let outcome;
    try {
      outcome = await deliverHighlightNotification(row.channel, item, env, fetchImpl);
    } catch (err) {
      outcome = { ok: false, error: (err && err.message) || "Network error" };
    }

    if (outcome && outcome.ok) {
      await db
        .prepare(
          `UPDATE notification_outbox
           SET status = 'sent',
               attempts = ?1,
               next_attempt_at_ms = 0,
               sent_at = ?2,
               last_error = NULL,
               updated_at_ms = ?3
           WHERE event_id = ?4 AND channel = ?5;`
        )
        .bind(attempts, new Date(nowMs).toISOString(), Math.trunc(nowMs), row.event_id, row.channel)
        .run();
      summary.sent += 1;
    } else if ((outcome && outcome.fatal) || attempts >= MAX_DELIVERY_ATTEMPTS) {
      await db
        .prepare(
          `UPDATE notification_outbox
           SET status = 'failed',
               attempts = ?1,
               next_attempt_at_ms = 0,
               sent_at = NULL,
               last_error = ?2,
               updated_at_ms = ?3
           WHERE event_id = ?4 AND channel = ?5;`
        )
        .bind(
          attempts,
          String((outcome && outcome.error) || "Delivery failed").slice(0, 200),
          Math.trunc(nowMs),
          row.event_id,
          row.channel
        )
        .run();
      summary.failed += 1;
    } else {
      const delayMs =
        outcome && Number.isFinite(Number(outcome.retryAfterMs)) && Number(outcome.retryAfterMs) > 0
          ? Math.trunc(Number(outcome.retryAfterMs))
          : resolveBackoffMs(attempts);
      await db
        .prepare(
          `UPDATE notification_outbox
           SET status = 'pending',
               attempts = ?1,
               next_attempt_at_ms = ?2,
               sent_at = NULL,
               last_error = ?3,
               updated_at_ms = ?4
           WHERE event_id = ?5 AND channel = ?6;`
        )
        .bind(
          attempts,
          Math.trunc(nowMs + delayMs),
          String((outcome && outcome.error) || "Retry scheduled").slice(0, 200),
          Math.trunc(nowMs),
          row.event_id,
          row.channel
        )
        .run();
      summary.retried += 1;
    }
  }

  return summary;
}

// ============================================================================
// 6. D1 -> KV Emergency Fallback Snapshot Exporter (`POST /v1/admin/d1/sync-kv`)
// ============================================================================

export async function syncD1ToKvFallback(
  db,
  store,
  { seasonPhase = "phase0_prep", nowMs = Date.now() } = {}
) {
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
  if (!db || !store) return counts;
  const cleanPhase = String(seasonPhase || "phase0_prep").trim();
  const utc8Day = getUtc8DateKey(nowMs);

  // 1. Teams registry
  const regDoc = await loadTeamsRegistryD1(db, nowMs);
  await store.put(TEAMS_REGISTRY_KV_KEY, JSON.stringify(regDoc));
  counts.teams = regDoc.teams.length;

  // 2. Today's daily quotas
  const quotasRes = await db
    .prepare("SELECT team_key, used_points, updated_at_ms FROM daily_quotas WHERE utc8_day = ?1;")
    .bind(utc8Day)
    .all();
  for (const q of quotasRes.results) {
    await store.put(
      `quota:${q.team_key}:${utc8Day}`,
      JSON.stringify({
        used: Number(q.used_points) || 0,
        updatedAt: new Date(Number(q.updated_at_ms) || nowMs).toISOString(),
      }),
      { expirationTtl: 48 * 3600 }
    );
    counts.quotas += 1;
  }

  // 3. Submissions (`meta:*`, `team_subs:*`, `judge_queue:standard`, `judge_queue:confidential`)
  const subsRes = await db
    .prepare("SELECT * FROM submissions WHERE status != 'deleted' ORDER BY received_at_ms ASC, rowid ASC;")
    .all();
  const byTeam = new Map();
  const stdQueue = [];
  const confQueue = [];
  for (const row of subsRes.results) {
    const meta = hydrateSubmissionMetaRowD1(row);
    if (!meta) continue;
    const isBattle = BATTLE_BOARD_IDS.has(meta.board);
    await store.put(
      `meta:${meta.submissionId}`,
      JSON.stringify(meta),
      isBattle ? undefined : { expirationTtl: RETENTION_TTL_SECONDS }
    );
    counts.submissions += 1;
    const tk = String(row.team_key || meta.team || "").toLowerCase();
    if (tk) {
      if (!byTeam.has(tk)) byTeam.set(tk, []);
      byTeam.get(tk).push(meta.submissionId);
    }
    if (row.queue_state === "queued" || row.queue_state === "running") {
      const qEntry = {
        submissionId: meta.submissionId,
        board: meta.board,
        trackId: meta.trackId || null,
        team: meta.team,
        phase: meta.phase || cleanPhase,
        status: row.queue_state === "running" ? "running" : "queued",
        attempts: Number(row.attempts) || 0,
        enqueuedAt: meta.receivedAt,
        ...(row.claimed_by ? { claimedBy: row.claimed_by } : {}),
        ...(Number(row.lease_expires_at_ms) > 0 ? { leaseExpiresAt: Number(row.lease_expires_at_ms) } : {}),
      };
      if (row.privacy_mode === PRIVACY_MODE_CONFIDENTIAL) confQueue.push(qEntry);
      else stdQueue.push(qEntry);
    }
  }
  for (const [tk, subIds] of byTeam.entries()) {
    await store.put(`team_subs:${tk}`, JSON.stringify(subIds.slice(-200)));
  }
  await store.put(JUDGE_QUEUE_STANDARD_KEY, JSON.stringify(stdQueue));
  await store.put(JUDGE_QUEUE_CONFIDENTIAL_KEY, JSON.stringify(confQueue));

  // 4. Battle pools
  for (const b of BATTLE_BOARD_IDS) {
    const poolDoc = await loadBattlePoolDocD1(db, cleanPhase, b);
    const slotCount = Object.keys(poolDoc.slots).length;
    if (slotCount > 0) {
      await store.put(`battle_pool:${cleanPhase}:${b}`, JSON.stringify(poolDoc));
      counts.battlePoolSlots += slotCount;
    } else {
      await store.delete(`battle_pool:${cleanPhase}:${b}`);
    }
  }

  // 5. Multi-track & single-track leaderboards
  for (const b of ["weekly_tt", "classic_tt", "hard_tt", "popular_tt", "all_tt", ...BATTLE_BOARD_IDS]) {
    const doc = await loadLeaderboardDocD1(db, cleanPhase, b, null);
    if (doc) {
      await store.put(`lb:${cleanPhase}:${b}`, JSON.stringify(doc));
      counts.leaderboards += 1;
      counts.leaderboardEntries += doc.entries.length;
    } else {
      await store.delete(`lb:${cleanPhase}:${b}`);
    }
  }
  const scoredSingle = await loadScoredSingleTracksD1(db, cleanPhase);
  await store.put(`lb_scored_tracks:${cleanPhase}`, JSON.stringify(scoredSingle));
  for (const tid of scoredSingle) {
    const doc = await loadLeaderboardDocD1(db, cleanPhase, "single_tt", tid);
    if (doc) {
      await store.put(`lb:${cleanPhase}:single_tt:${tid}`, JSON.stringify(doc));
      counts.leaderboards += 1;
      counts.leaderboardEntries += doc.entries.length;
    } else {
      await store.delete(`lb:${cleanPhase}:single_tt:${tid}`);
    }
  }

  // 6. Replays (`replay_meta:*`, `replays:index:v1`, `replay_render_queue:v1`)
  const allReplaysRes = await db
    .prepare("SELECT * FROM replays ORDER BY COALESCE(published_at_ms, updated_at_ms) DESC;")
    .all();
  const publishedIndexItems = [];
  const renderQueueItems = [];
  for (const row of allReplaysRes.results) {
    const rmeta = hydrateReplayMetaRowD1(row);
    if (!rmeta) continue;
    await store.put(`replay_meta:${rmeta.replayId}`, JSON.stringify(rmeta));
    counts.replays += 1;
    if (rmeta.status === "ready" && publishedIndexItems.length < MAX_REPLAY_INDEX_ENTRIES) {
      publishedIndexItems.push(rmeta);
    }
    if ((row.render_queue_state === "queued" || row.render_queue_state === "rendering") && rmeta.ksvxAsset) {
      renderQueueItems.push({
        replayId: rmeta.replayId,
        submissionId: rmeta.submissionId || null,
        board: rmeta.board,
        trackId: rmeta.trackId,
        team: rmeta.team,
        kartId: rmeta.kartId || "demo_kart",
        engineId: rmeta.engineId || "rekart_phys",
        tasTag: rmeta.tasTag,
        finishTimeMs: rmeta.finishTimeMs,
        status: row.render_queue_state === "rendering" ? "rendering" : "queued",
        attempts: Number(row.render_attempts) || 0,
        enqueuedAt: row.enqueued_at_ms ? new Date(Number(row.enqueued_at_ms)).toISOString() : new Date(nowMs).toISOString(),
        enqueuedAtMs: Number(row.enqueued_at_ms) || nowMs,
        leaseExpiresAtMs: Number(row.lease_expires_at_ms) || 0,
        workerId: row.worker_id || null,
      });
    }
  }
  await store.put(
    REPLAY_INDEX_KV_KEY,
    JSON.stringify({
      schema: REPLAYS_SCHEMA,
      updatedAt: (publishedIndexItems[0] && publishedIndexItems[0].recordedAt) || new Date(nowMs).toISOString(),
      items: publishedIndexItems,
    })
  );
  await store.put(REPLAY_RENDER_QUEUE_KV_KEY, JSON.stringify(renderQueueItems));

  // 7. Highlights + Outbox delivery states
  const hlRes = await db
    .prepare(
      "SELECT event_id, payload_json, evaluated_at FROM highlights WHERE phase = ?1 ORDER BY evaluated_at_ms DESC LIMIT ?2;"
    )
    .bind(cleanPhase, MAX_PUBLIC_HIGHLIGHTS)
    .all();
  const outboxRes = await db
    .prepare("SELECT * FROM notification_outbox WHERE phase = ?1;")
    .bind(cleanPhase)
    .all();
  const deliveryByEvent = new Map();
  for (const o of outboxRes.results) {
    if (!deliveryByEvent.has(o.event_id)) deliveryByEvent.set(o.event_id, {});
    deliveryByEvent.get(o.event_id)[o.channel] = {
      status: o.status,
      attempts: Number(o.attempts) || 0,
      nextAttemptAtMs: Number(o.next_attempt_at_ms) || 0,
      sentAt: o.sent_at || null,
      lastError: o.last_error || null,
    };
  }
  const hlItems = hlRes.results
    .map((r) => {
      const ev = safeJsonParse(r.payload_json, null);
      if (!ev) return null;
      return {
        ...ev,
        delivery: deliveryByEvent.get(r.event_id) || {
          discord: { status: "pending", attempts: 0, nextAttemptAtMs: 0, sentAt: null, lastError: null },
        },
      };
    })
    .filter(Boolean);
  if (hlItems.length > 0) {
    await store.put(
      highlightsStorageKey(cleanPhase),
      JSON.stringify({
        schema: HIGHLIGHTS_SCHEMA,
        phase: cleanPhase,
        updatedAt: (hlItems[0] && hlItems[0].evaluatedAt) || new Date(nowMs).toISOString(),
        items: hlItems,
      })
    );
    counts.highlights = hlItems.length;
  }

  // 8. Active confidential hardware attestation snapshot (`ephemeral_locks` -> KV)
  const attRec = await getEphemeralLockD1(db, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, 0);
  if (attRec && attRec.payload && typeof attRec.payload === "object") {
    await store.put(CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, JSON.stringify(attRec.payload));
    counts.attestation = 1;
  }

  return counts;
}

// ============================================================================
// 7. Phase 3 Ephemeral Auth State, Rate Limits & Distributed Locks (`ephemeral_locks`)
// ============================================================================

export async function putEphemeralLockD1(
  db,
  { lockKey, payload, attempts = 0, expiresAtMs, nowMs = Date.now() }
) {
  if (!db || !lockKey) return;
  const payloadStr = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
  await db
    .prepare(
      `INSERT INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(lock_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         attempts = excluded.attempts,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms;`
    )
    .bind(
      String(lockKey),
      payloadStr,
      Math.max(0, Math.trunc(Number(attempts) || 0)),
      Math.trunc(Number(expiresAtMs) || nowMs),
      Math.trunc(nowMs)
    )
    .run();
}

export async function getEphemeralLockD1(db, lockKey, nowMs = Date.now()) {
  if (!db || !lockKey) return null;
  const row = await db
    .prepare(
      "SELECT lock_key, payload_json, attempts, expires_at_ms, updated_at_ms FROM ephemeral_locks WHERE lock_key = ?1;"
    )
    .bind(String(lockKey))
    .first();
  if (!row) return null;
  if (Number(row.expires_at_ms) <= nowMs) {
    await db
      .prepare("DELETE FROM ephemeral_locks WHERE lock_key = ?1 AND expires_at_ms <= ?2;")
      .bind(String(lockKey), Math.trunc(nowMs))
      .run();
    return null;
  }
  return {
    lockKey: String(row.lock_key),
    payload: safeJsonParse(row.payload_json, null),
    payloadJson: String(row.payload_json || ""),
    attempts: Number(row.attempts) || 0,
    expiresAtMs: Number(row.expires_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
  };
}

export async function deleteEphemeralLockD1(db, lockKey) {
  if (!db || !lockKey) return;
  await db
    .prepare("DELETE FROM ephemeral_locks WHERE lock_key = ?1;")
    .bind(String(lockKey))
    .run();
}

/**
 * Single-statement atomic single-use token / state consumption (`DELETE ... RETURNING`).
 * Eliminates KV eventual-consistency replay windows on Email OTP, GitHub OAuth `state`, and `oauth_exchange` codes.
 */
export async function consumeEphemeralLockD1(
  db,
  lockKey,
  nowMs = Date.now(),
  { maxAttempts = null } = {}
) {
  if (!db || !lockKey) return null;
  let row;
  if (Number.isInteger(maxAttempts)) {
    row = await db
      .prepare(
        `DELETE FROM ephemeral_locks
         WHERE lock_key = ?1 AND expires_at_ms > ?2 AND attempts < ?3
         RETURNING lock_key, payload_json, attempts, expires_at_ms, updated_at_ms;`
      )
      .bind(String(lockKey), Math.trunc(nowMs), maxAttempts)
      .first();
  } else {
    row = await db
      .prepare(
        `DELETE FROM ephemeral_locks
         WHERE lock_key = ?1 AND expires_at_ms > ?2
         RETURNING lock_key, payload_json, attempts, expires_at_ms, updated_at_ms;`
      )
      .bind(String(lockKey), Math.trunc(nowMs))
      .first();
  }
  if (!row) return null;
  return {
    lockKey: String(row.lock_key),
    payload: safeJsonParse(row.payload_json, null),
    payloadJson: String(row.payload_json || ""),
    attempts: Number(row.attempts) || 0,
    expiresAtMs: Number(row.expires_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
  };
}

/**
 * Atomic distributed lock acquisition (`INSERT ... ON CONFLICT DO UPDATE WHERE expires_at_ms <= now RETURNING`).
 * Used for Cron daily batch deduplication (`daily_dispatch:*`) and OTP cooldown reservation (`otp_cd:*`).
 */
export async function acquireDistributedLockD1(
  db,
  { lockKey, payload = {}, ttlMs, nowMs = Date.now() }
) {
  if (!db || !lockKey) return { acquired: false, existing: null };
  const expiresAtMs = Math.trunc(nowMs + Math.max(1, Number(ttlMs) || 1000));
  const payloadStr = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
  const row = await db
    .prepare(
      `INSERT INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms)
       VALUES (?1, ?2, 1, ?3, ?4)
       ON CONFLICT(lock_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         attempts = ephemeral_locks.attempts + 1,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms
       WHERE ephemeral_locks.expires_at_ms <= ?4
       RETURNING lock_key, expires_at_ms;`
    )
    .bind(String(lockKey), payloadStr, expiresAtMs, Math.trunc(nowMs))
    .first();

  if (row) {
    return { acquired: true, expiresAtMs: Number(row.expires_at_ms) || expiresAtMs, existing: null };
  }
  const existing = await getEphemeralLockD1(db, lockKey, nowMs);
  return { acquired: false, expiresAtMs: existing ? existing.expiresAtMs : 0, existing };
}

/**
 * Atomic sliding/bucketed rate-limit counter (`otp_eh:*`, `otp_ip:*`).
 */
export async function incrementBoundedCounterD1(
  db,
  { lockKey, maxCount, windowExpiresAtMs, nowMs = Date.now() }
) {
  if (!db || !lockKey || maxCount <= 0) return { ok: false, count: 0 };
  const cap = Math.trunc(Number(maxCount));
  const expMs = Math.trunc(Number(windowExpiresAtMs) || nowMs + 3600_000);
  const row = await db
    .prepare(
      `INSERT INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms)
       VALUES (?1, '{}', 1, ?2, ?3)
       ON CONFLICT(lock_key) DO UPDATE SET
         attempts = CASE
           WHEN ephemeral_locks.expires_at_ms <= ?3 THEN 1
           ELSE ephemeral_locks.attempts + 1
         END,
         expires_at_ms = CASE
           WHEN ephemeral_locks.expires_at_ms <= ?3 THEN excluded.expires_at_ms
           ELSE ephemeral_locks.expires_at_ms
         END,
         updated_at_ms = excluded.updated_at_ms
       WHERE ephemeral_locks.expires_at_ms <= ?3 OR ephemeral_locks.attempts < ?4
       RETURNING attempts, expires_at_ms;`
    )
    .bind(String(lockKey), expMs, Math.trunc(nowMs), cap)
    .first();

  if (!row) {
    const cur = await getEphemeralLockD1(db, lockKey, nowMs);
    return { ok: false, count: cur ? cur.attempts : cap };
  }
  return { ok: true, count: Number(row.attempts) || 1, expiresAtMs: Number(row.expires_at_ms) || expMs };
}

export async function decrementEphemeralCounterD1(db, lockKey, nowMs = Date.now()) {
  if (!db || !lockKey) return;
  await db
    .prepare(
      "UPDATE ephemeral_locks SET attempts = MAX(0, attempts - 1), updated_at_ms = ?2 WHERE lock_key = ?1;"
    )
    .bind(String(lockKey), Math.trunc(nowMs))
    .run();
}

export async function incrementOtpAttemptD1(db, lockKey, nowMs = Date.now()) {
  if (!db || !lockKey) return null;
  const row = await db
    .prepare(
      `UPDATE ephemeral_locks
       SET attempts = attempts + 1,
           updated_at_ms = ?2
       WHERE lock_key = ?1 AND expires_at_ms > ?2
       RETURNING attempts, expires_at_ms;`
    )
    .bind(String(lockKey), Math.trunc(nowMs))
    .first();
  if (!row) return null;
  return {
    attempts: Number(row.attempts) || 0,
    expiresAtMs: Number(row.expires_at_ms) || 0,
  };
}

// ============================================================================
// 8. Phase 3 D1 Upload Sessions (`upload_sessions`, `upload_parts`) & Ephemeral GC
// ============================================================================

export async function createUploadSessionD1(db, session, nowMs = Date.now()) {
  if (!db || !session || !session.uploadId) return;
  await db
    .prepare(
      `INSERT INTO upload_sessions (
         upload_id, submission_id, team_key, board, track_id, privacy_mode,
         upload_mode, r2_key, r2_upload_id, part_count, chunk_size_bytes,
         payload_bytes, payload_sha256, cost_points, session_json,
         expires_at_ms, created_at_ms
       ) VALUES (
         ?1, ?2, ?3, ?4, ?5, ?6,
         ?7, ?8, ?9, ?10, ?11,
         ?12, ?13, ?14, ?15,
         ?16, ?17
       )
       ON CONFLICT(upload_id) DO UPDATE SET
         session_json = excluded.session_json,
         expires_at_ms = excluded.expires_at_ms;`
    )
    .bind(
      String(session.uploadId),
      String(session.submissionId),
      String(session.team || "").toLowerCase(),
      String(session.board),
      session.trackId ? String(session.trackId) : null,
      String(session.privacyMode || PRIVACY_MODE_STANDARD),
      String(session.uploadMode || "r2_multipart"),
      session.r2Key ? String(session.r2Key) : null,
      session.r2UploadId ? String(session.r2UploadId) : null,
      Math.max(1, Math.trunc(Number(session.partCount) || 1)),
      Math.max(0, Math.trunc(Number(session.chunkSizeBytes) || 0)),
      Math.max(0, Math.trunc(Number(session.payloadBytes) || 0)),
      String(session.payloadSha256 || ""),
      Math.max(0, Math.trunc(Number(session.costPoints) || 0)),
      JSON.stringify(session),
      Math.trunc(Number(session.expiresAtMs) || nowMs + 3600_000),
      Math.trunc(nowMs)
    )
    .run();
}

export async function getUploadSessionD1(db, uploadId) {
  if (!db || !uploadId) return null;
  const row = await db
    .prepare("SELECT session_json FROM upload_sessions WHERE upload_id = ?1;")
    .bind(String(uploadId))
    .first();
  if (!row) return null;
  return safeJsonParse(row.session_json, null);
}

export async function deleteUploadSessionD1(db, uploadId) {
  if (!db || !uploadId) return;
  await db.batch([
    db.prepare("DELETE FROM upload_parts WHERE upload_id = ?1;").bind(String(uploadId)),
    db.prepare("DELETE FROM upload_sessions WHERE upload_id = ?1;").bind(String(uploadId)),
  ]);
}

export async function upsertUploadPartD1(
  db,
  { uploadId, partIndex, bytes, sha256, etag = null, nowMs = Date.now() }
) {
  if (!db || !uploadId) return;
  await db
    .prepare(
      `INSERT INTO upload_parts (upload_id, part_index, byte_length, sha256, etag, uploaded_at_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(upload_id, part_index) DO UPDATE SET
         byte_length = excluded.byte_length,
         sha256 = excluded.sha256,
         etag = excluded.etag,
         uploaded_at_ms = excluded.uploaded_at_ms;`
    )
    .bind(
      String(uploadId),
      Math.trunc(Number(partIndex)),
      Math.max(0, Math.trunc(Number(bytes) || 0)),
      String(sha256 || ""),
      etag ? String(etag) : null,
      Math.trunc(nowMs)
    )
    .run();
}

export async function listUploadPartsD1(db, uploadId) {
  if (!db || !uploadId) return [];
  const res = await db
    .prepare(
      "SELECT part_index, byte_length, sha256, etag FROM upload_parts WHERE upload_id = ?1 ORDER BY part_index ASC;"
    )
    .bind(String(uploadId))
    .all();
  return res.results.map((r) => ({
    partIndex: Number(r.part_index),
    bytes: Number(r.byte_length) || 0,
    sha256: String(r.sha256 || ""),
    ...(r.etag ? { etag: String(r.etag) } : {}),
  }));
}

export async function purgeExpiredEphemeralStateD1(db, nowMs = Date.now()) {
  if (!db) return { expiredLocksPurged: 0, expiredUploadsPurged: 0 };
  const ts = Math.trunc(nowMs);
  const [locksCnt, uploadsCnt] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS cnt FROM ephemeral_locks WHERE expires_at_ms <= ?1;").bind(ts).first("cnt"),
    db.prepare("SELECT COUNT(*) AS cnt FROM upload_sessions WHERE expires_at_ms <= ?1;").bind(ts).first("cnt"),
  ]);
  const expiredLocksPurged = Number(locksCnt) || 0;
  const expiredUploadsPurged = Number(uploadsCnt) || 0;
  const stmts = [];
  if (expiredLocksPurged > 0) {
    stmts.push(db.prepare("DELETE FROM ephemeral_locks WHERE expires_at_ms <= ?1;").bind(ts));
  }
  if (expiredUploadsPurged > 0) {
    stmts.push(
      db
        .prepare(
          "DELETE FROM upload_parts WHERE upload_id IN (SELECT upload_id FROM upload_sessions WHERE expires_at_ms <= ?1);"
        )
        .bind(ts),
      db.prepare("DELETE FROM upload_sessions WHERE expires_at_ms <= ?1;").bind(ts)
    );
  }
  if (stmts.length > 0) {
    await db.batch(stmts);
  }
  return { expiredLocksPurged, expiredUploadsPurged };
}
