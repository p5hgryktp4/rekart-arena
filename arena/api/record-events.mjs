/*
 * ReKart Arena — Objective Leaderboard Record Events, Outbox & Trilingual Discord Formatter.
 *
 * Single source of truth for:
 *   1. Objective leaderboard milestone detection (NO "personal best / self" concept —
 *      strictly objective board dynamics: first benchmark, crown change, #1 record extension,
 *      pure-AI #1 breakthroughs when TAS leads overall, podium Top-3 entry, Challenger promotion).
 *   2. Multi-track -> single_tt synced breakthrough folding (1 submission -> at most 1 event).
 *   3. Fail-closed Warmup Strategy A redaction (`phase !== "phase1_live"` strips all exact
 *      finishTimeMs / previousTimeMs / improvementMs from storage, public API, RSS & Discord).
 *   4. Unified KV Outbox delivery (`highlights:<phase>:v1`) with exponential backoff,
 *      HTTP 429 Retry-After handling, and pluggable channel adapters (Discord active now;
 *      QQ bridge or others register into the same outbox schema without migration).
 *   5. Trilingual (中文 / English / 한국어) Discord Rich Embed formatting for a single channel.
 *
 * Zero external npm dependencies; runs identically on Cloudflare Workers and Node.js 22+.
 */

import trackPoolsData from "../byoa/track-pools.json" with { type: "json" };
import { ARENA_TIERS, TIER_BY_ID, assignLeaderboardTiers } from "../judge/tiers.mjs";

export const HIGHLIGHTS_SCHEMA = "rekart-arena-highlights/v1";
export const MAX_PUBLIC_HIGHLIGHTS = 50;
export const MAX_DELIVERY_ATTEMPTS = 6;
export const MAX_PENDING_EVENT_AGE_MS = 24 * 60 * 60 * 1000; // 24h cap so newly added webhooks never flood stale history
export const SAME_BOARD_COOLDOWN_MS = 30 * 60 * 1000; // 30m anti-spam cooldown for repeated #1 extensions only
export const MIN_ENTRANTS_FOR_PODIUM_OR_TIER = 4; // Matches tiers.mjs: N <= 3 activates Challenger for everyone
export const FEATURED_SINGLE_TRACK_ID = "village_R01";
export const DISCORD_RECORDS_CHANNEL_URL =
  "https://discord.com/channels/1580129799123370006/1581525307037450251";

export const MAIN_BENCHMARK_BOARDS = new Set([
  "weekly_tt",
  "classic_tt",
  "hard_tt",
  "popular_tt",
  "all_tt",
]);

export const API_TO_PORTAL_BOARD = Object.freeze({
  single_tt: "tt_single",
  weekly_tt: "tt_weekly_3",
  classic_tt: "tt_classic_12",
  hard_tt: "tt_hard_19",
  popular_tt: "tt_popular",
  all_tt: "tt_all_141",
  battle_single: "battle_single",
  battle_classic: "battle_classic_12",
  battle_hard: "battle_hard_19",
  battle_popular: "battle_popular",
});

export const LEADER_RECORD_MIN_IMPROVEMENT_MS = Object.freeze({
  single_tt: 100,
  weekly_tt: 300,
  classic_tt: 500,
  hard_tt: 500,
  popular_tt: 500,
  all_tt: 1000,
});

const BACKOFF_DELAYS_MS = Object.freeze([
  60 * 1000,
  3 * 60 * 1000,
  10 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
]);

const BOARD_LABELS = Object.freeze({
  single_tt: Object.freeze({ zh: "单图计时赛", en: "Single-Track TT", ko: "단일 트랙 타임어택" }),
  weekly_tt: Object.freeze({ zh: "每周随机 3 图", en: "Weekly 3-Track TT", ko: "주간 랜덤 3트랙" }),
  classic_tt: Object.freeze({ zh: "经典 12 图计时赛", en: "Classic 12-Track TT", ko: "클래식 12트랙 타임어택" }),
  hard_tt: Object.freeze({ zh: "困难 19 图计时赛", en: "Hard 19-Track TT", ko: "하드 19트랙 타임어택" }),
  popular_tt: Object.freeze({ zh: "热门赛道计时赛", en: "Popular Tracks TT", ko: "인기 트랙 타임어택" }),
  all_tt: Object.freeze({ zh: "全赛道 141 图", en: "All 141 Tracks TT", ko: "전체 141트랙 타임어택" }),
  battle_single: Object.freeze({ zh: "单图 8 车对抗赛", en: "Single-Track 8-Car Battle", ko: "단일 트랙 8인 대결" }),
  battle_classic: Object.freeze({ zh: "经典 12 图对抗赛", en: "Classic 12-Track Battle", ko: "클래식 12트랙 대결" }),
  battle_hard: Object.freeze({ zh: "困难 19 图对抗赛", en: "Hard 19-Track Battle", ko: "하드 19트랙 대결" }),
  battle_popular: Object.freeze({ zh: "热门赛道对抗赛", en: "Popular Tracks Battle", ko: "인기 트랙 대결" }),
});

const RECORD_PRIORITY = Object.freeze({
  crown_change: 6,
  ai_crown_change: 5,
  first_benchmark: 4,
  record_broken: 3,
  ai_record_broken: 2,
  podium_entry: 1,
  tier_challenger: 0,
});

const COOLDOWN_MATCH_KINDS = new Set([
  "first_benchmark",
  "crown_change",
  "ai_crown_change",
  "record_broken",
  "ai_record_broken",
]);

const ALLOWED_DISCORD_WEBHOOK_HOSTS = new Set([
  "discord.com",
  "discordapp.com",
  "canary.discord.com",
  "ptb.discord.com",
]);

const DISCORD_WEBHOOK_PATH_RX = /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9._-]+$/;
const SAFE_HIGHLIGHT_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,119}$/;

export function sanitizeHighlightReplayId(raw) {
  const s = String(raw || "").trim();
  if (!s || s.includes("..") || !SAFE_HIGHLIGHT_REPLAY_ID_RX.test(s)) return null;
  return s;
}

// Build trackId -> { zh, en, ko } lookup once from official track-pools.json single source of truth.
const TRACK_NAMES_BY_ID = (() => {
  const map = new Map();
  const addEntry = (item) => {
    if (!item || typeof item.id !== "string") return;
    const names = item.names || {};
    map.set(item.id, Object.freeze({
      zh: String(names.zh || item.display || item.id),
      en: String(names.en || item.id),
      ko: String(names.ko || names.en || item.id),
    }));
  };
  if (trackPoolsData && trackPoolsData.singleTrack) addEntry(trackPoolsData.singleTrack);
  for (const poolKey of ["classicRandomPool", "hardRandomPool", "popularPool", "allNormalRaceTracks"]) {
    const details = trackPoolsData && trackPoolsData[poolKey] && trackPoolsData[poolKey].details;
    if (Array.isArray(details)) {
      for (const item of details) addEntry(item);
    }
  }
  return map;
})();

export function highlightsStorageKey(phase) {
  return `highlights:${String(phase || "phase0_prep").trim()}:v1`;
}

export function isWarmupPhase(phase) {
  return String(phase || "phase0_prep").trim() !== "phase1_live";
}

function normalizeTag(raw) {
  return String(raw || "AI").trim().toUpperCase() === "TAS" ? "TAS" : "AI";
}

export function getLocalizedTrackNames(trackId) {
  const clean = String(trackId || "").trim();
  if (!clean) return null;
  return (
    TRACK_NAMES_BY_ID.get(clean) ||
    Object.freeze({ zh: clean, en: clean, ko: clean })
  );
}

export function getLocalizedBoardNames(board) {
  const clean = String(board || "").trim();
  return (
    BOARD_LABELS[clean] ||
    Object.freeze({ zh: clean, en: clean, ko: clean })
  );
}

export function getLocalizedTierNames(tierId) {
  const rec = TIER_BY_ID[String(tierId || "").trim()] || ARENA_TIERS[ARENA_TIERS.length - 1];
  return rec ? rec.labels : Object.freeze({ zh: "", en: "", ko: "" });
}

export function formatRaceTimeMs(ms) {
  const n = Math.round(Number(ms));
  if (!Number.isFinite(n) || n <= 0) return "—";
  const mins = Math.floor(n / 60000);
  const secs = Math.floor((n % 60000) / 1000);
  const millis = n % 1000;
  return `${mins}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

export function formatDeltaMs(ms) {
  const n = Math.round(Number(ms));
  if (!Number.isFinite(n) || n <= 0) return "";
  return `-${(n / 1000).toFixed(3)}s`;
}

export function normalizeDecisionStepDtMs(raw, fallback = 16) {
  let n = NaN;
  if (typeof raw === "number") {
    n = Number.isInteger(raw) ? raw : NaN;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      n = Number.isSafeInteger(parsed) ? parsed : NaN;
    }
  }
  if (Number.isInteger(n) && n >= 8 && n <= 496 && n % 8 === 0) {
    return n;
  }
  return fallback;
}

export function leaderboardEntryKey(teamKey, tasTag, decisionStepDtMs = null) {
  const tk = String(teamKey || "").trim().toLowerCase();
  if (!tk) return "";
  const tag = normalizeTag(tasTag);
  if (tag === "TAS") return `${tk}:TAS`;
  const dt = normalizeDecisionStepDtMs(decisionStepDtMs, 16);
  return `${tk}:AI:${dt}`;
}

/**
 * Compute ranked leaderboard view keyed independently by `(teamKey, "AI", decisionStepDtMs)`
 * and `(teamKey, "TAS")` so the same team's AI entries at different decision intervals
 * (8ms / 16ms / 32ms ...) and its TAS entry never overwrite or hide each other
 * (matching `buildPublicLeaderboardPayload` in `arena/api/worker.mjs` identically).
 */
export function buildRankedView(rawEntries, tagFilter = "all") {
  const entries = Array.isArray(rawEntries) ? rawEntries : [];
  const filtered = entries
    .filter((e) => {
      if (!e || !Number.isFinite(Number(e.finishTimeMs)) || Number(e.finishTimeMs) <= 0) return false;
      const tag = normalizeTag(e.tasTag);
      if (tagFilter === "ai") return tag === "AI";
      if (tagFilter === "tas") return tag === "TAS";
      return true;
    })
    .slice()
    .sort((a, b) => {
      const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
      if (dt !== 0) return dt;
      const tagDiff = (normalizeTag(a.tasTag) === "AI" ? 0 : 1) - (normalizeTag(b.tasTag) === "AI" ? 0 : 1);
      if (tagDiff !== 0) return tagDiff;
      return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
    });

  const bestPerEntry = [];
  const seen = new Set();
  for (const row of filtered) {
    const tk = String(row.teamKey || row.team || "").trim().toLowerCase();
    const tag = normalizeTag(row.tasTag);
    const dt = tag === "AI" ? normalizeDecisionStepDtMs(row.decisionStepDtMs, 16) : null;
    const key = leaderboardEntryKey(tk, tag, dt);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const cleanRid = sanitizeHighlightReplayId(row.replayId);
    const rCount = Number(row.replayCount);
    bestPerEntry.push({
      teamKey: tk,
      team: String(row.team || tk),
      finishTimeMs: Math.round(Number(row.finishTimeMs)),
      tasTag: tag,
      ...(dt !== null ? { decisionStepDtMs: dt } : {}),
      kartId: row.kartId || null,
      ...(cleanRid ? { replayId: cleanRid } : {}),
      ...(row.hasKsv !== undefined ? { hasKsv: row.hasKsv !== false } : {}),
      ...(Number.isFinite(rCount) && rCount >= 1 ? { replayCount: Math.trunc(rCount) } : {}),
      evaluatedAt: row.evaluatedAt || null,
    });
  }
  return assignLeaderboardTiers(bestPerEntry).entries;
}

function makeHighlightId(nowMs) {
  const ts = Math.max(0, Math.trunc(Number(nowMs) || Date.now())).toString(36);
  const bytes = new Uint8Array(4);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `hl_${ts}_${hex}`;
}

/**
 * Strictly redact an event for public consumption (fail-closed Warmup Strategy A):
 * - Strips internal `delivery` state.
 * - When `phase !== "phase1_live"`, strips ALL timing numbers (`finishTimeMs`,
 *   `previousTimeMs`, `improvementMs`) at top-level and inside `syncedTrackRecords`.
 */
export function sanitizePublicHighlightEvent(ev, effectivePhase = null) {
  if (!ev || typeof ev !== "object") return null;
  const phase = String(effectivePhase || ev.phase || "phase0_prep").trim();
  const warmup = isWarmupPhase(phase);
  const syncedRaw = Array.isArray(ev.syncedTrackRecords) ? ev.syncedTrackRecords : [];
  const syncedTrackRecords = syncedRaw.slice(0, 19).map((item) => {
    const base = {
      trackId: String((item && item.trackId) || ""),
      kind: String((item && item.kind) || "record_broken"),
      tasTag: normalizeTag(item && item.tasTag),
      ...(item && item.previousLeaderTeam ? { previousLeaderTeam: String(item.previousLeaderTeam) } : {}),
    };
    if (!warmup) {
      if (Number.isFinite(Number(item && item.finishTimeMs)) && Number(item.finishTimeMs) > 0) {
        base.finishTimeMs = Math.round(Number(item.finishTimeMs));
      }
      if (Number.isFinite(Number(item && item.improvementMs)) && Number(item.improvementMs) > 0) {
        base.improvementMs = Math.round(Number(item.improvementMs));
      }
      const itemRid = sanitizeHighlightReplayId(item && item.replayId);
      if (itemRid) {
        base.replayId = itemRid;
        if (item && item.hasKsv === false) base.hasKsv = false;
      }
    }
    return base;
  });

  const rawDt = ev.decisionStepDtMs !== undefined && ev.decisionStepDtMs !== null
    ? normalizeDecisionStepDtMs(ev.decisionStepDtMs, null)
    : null;

  const out = {
    id: String(ev.id || ""),
    phase,
    warmupRankOnly: warmup,
    kind: String(ev.kind || ""),
    board: String(ev.board || ""),
    portalBoard: String(ev.portalBoard || API_TO_PORTAL_BOARD[ev.board] || ev.board || ""),
    trackId: ev.board === "single_tt" ? String(ev.trackId || FEATURED_SINGLE_TRACK_ID) : null,
    team: String(ev.team || ""),
    ...(ev.previousLeaderTeam ? { previousLeaderTeam: String(ev.previousLeaderTeam) } : {}),
    tasTag: normalizeTag(ev.tasTag),
    ...(rawDt !== null ? { decisionStepDtMs: rawDt } : {}),
    ...(ev.battleUpdate === true ? { battleUpdate: true } : {}),
    kartId: ev.kartId ? String(ev.kartId) : null,
    rank: Number.isFinite(Number(ev.rank)) ? Math.max(1, Math.trunc(Number(ev.rank))) : 1,
    ...(Number.isFinite(Number(ev.previousRank)) && Number(ev.previousRank) >= 1
      ? { previousRank: Math.trunc(Number(ev.previousRank)) }
      : {}),
    tier: String(ev.tier || "challenger"),
    totalEntries: Number.isFinite(Number(ev.totalEntries)) ? Math.max(1, Math.trunc(Number(ev.totalEntries))) : 1,
    evaluatedAt: String(ev.evaluatedAt || ""),
    ...(syncedTrackRecords.length > 0 ? { syncedTrackRecords } : {}),
  };

  if (!warmup) {
    if (Number.isFinite(Number(ev.finishTimeMs)) && Number(ev.finishTimeMs) > 0) {
      out.finishTimeMs = Math.round(Number(ev.finishTimeMs));
    }
    if (Number.isFinite(Number(ev.previousTimeMs)) && Number(ev.previousTimeMs) > 0) {
      out.previousTimeMs = Math.round(Number(ev.previousTimeMs));
    }
    if (Number.isFinite(Number(ev.improvementMs)) && Number(ev.improvementMs) > 0) {
      out.improvementMs = Math.round(Number(ev.improvementMs));
    }
    if (ev.rating !== undefined && ev.rating !== null && Number.isFinite(Number(ev.rating))) {
      out.rating = Math.round(Number(ev.rating));
    }
    if (ev.ratingDelta !== undefined && ev.ratingDelta !== null && Number.isFinite(Number(ev.ratingDelta))) {
      out.ratingDelta = Math.round(Number(ev.ratingDelta) * 100) / 100;
    }
    const cleanReplayId = sanitizeHighlightReplayId(ev.replayId);
    if (cleanReplayId) {
      out.replayId = cleanReplayId;
      out.hasKsv =
        ev.hasKsv !== undefined
          ? ev.hasKsv !== false
          : !String(ev.board || "").startsWith("battle_");
      if (Number.isFinite(Number(ev.replayCount)) && Number(ev.replayCount) > 1) {
        out.replayCount = Math.trunc(Number(ev.replayCount));
      }
    }
  }
  return out;
}

/**
 * Pure objective leaderboard milestone detector.
 * Evaluates ONLY objective board state transitions — never personal-best notifications.
 */
export function detectBoardHighlight({
  phase,
  board,
  trackId = null,
  beforeEntries = [],
  afterEntries = [],
  candidate,
  updated = true,
  isSyncedSingleTrack = false,
  nowMs = Date.now(),
}) {
  if (!updated || !candidate || !board) return null;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const warmup = isWarmupPhase(cleanPhase);
  const normTeam = String(candidate.teamKey || candidate.team || "").trim().toLowerCase();
  const displayTeam = String(candidate.team || normTeam);
  const candidateTag = normalizeTag(candidate.tasTag);
  const finishTimeMs = Math.round(Number(candidate.finishTimeMs));
  if (!normTeam || !Number.isFinite(finishTimeMs) || finishTimeMs <= 0) return null;

  const effectiveTrackId = board === "single_tt" ? String(trackId || FEATURED_SINGLE_TRACK_ID) : null;
  const isFirstBenchmarkEligible =
    MAIN_BENCHMARK_BOARDS.has(board) ||
    (board === "single_tt" && (!isSyncedSingleTrack || effectiveTrackId === FEATURED_SINGLE_TRACK_ID));
  const minStepMs = LEADER_RECORD_MIN_IMPROVEMENT_MS[board] ?? 100;

  const beforeAll = buildRankedView(beforeEntries, "all");
  const afterAll = buildRankedView(afterEntries, "all");
  const candidateDecisionDt = candidateTag === "AI" ? normalizeDecisionStepDtMs(candidate.decisionStepDtMs, 16) : null;
  const candidateKey = leaderboardEntryKey(normTeam, candidateTag, candidateDecisionDt);
  const beforeRow =
    beforeAll.find((r) => leaderboardEntryKey(r.teamKey, r.tasTag, r.decisionStepDtMs) === candidateKey) || null;
  const afterRow =
    afterAll.find((r) => leaderboardEntryKey(r.teamKey, r.tasTag, r.decisionStepDtMs) === candidateKey) || null;
  if (!afterRow) return null;

  const beforeLeader = beforeAll[0] || null;
  const afterLeader = afterAll[0] || null;

  let kind = null;
  let previousLeaderTeam = null;
  let previousTimeMs = null;
  let improvementMs = null;
  let eventRank = afterRow.rank;
  let eventPreviousRank = beforeRow ? beforeRow.rank : null;
  let eventTier = afterRow.tier;
  let eventTotalEntries = afterAll.length;

  // 1. First benchmark on main boards or featured single track
  if (beforeAll.length === 0 && afterAll.length === 1 && isFirstBenchmarkEligible) {
    kind = "first_benchmark";
  }
  // 2. Overall #1 crown change (different team takes #1)
  else if (
    beforeLeader &&
    afterLeader &&
    afterLeader.teamKey === normTeam &&
    afterLeader.tasTag === candidateTag &&
    beforeLeader.teamKey !== normTeam
  ) {
    kind = "crown_change";
    previousLeaderTeam = beforeLeader.team;
    previousTimeMs = beforeLeader.finishTimeMs;
    improvementMs = Math.max(0, beforeLeader.finishTimeMs - afterLeader.finishTimeMs);
  }
  // 3. Overall #1 benchmark pushed forward by >= minStepMs (objective board record extended)
  else if (
    beforeLeader &&
    afterLeader &&
    beforeLeader.teamKey === normTeam &&
    afterLeader.teamKey === normTeam &&
    afterLeader.tasTag === candidateTag &&
    beforeLeader.finishTimeMs - afterLeader.finishTimeMs >= minStepMs
  ) {
    kind = "record_broken";
    previousTimeMs = beforeLeader.finishTimeMs;
    improvementMs = beforeLeader.finishTimeMs - afterLeader.finishTimeMs;
  }
  // 4 & 5. Pure-AI #1 breakthrough when a TAS holds overall #1
  else if (candidateTag === "AI" && afterLeader && afterLeader.tasTag === "TAS") {
    const beforeAi = buildRankedView(beforeEntries, "ai");
    const afterAi = buildRankedView(afterEntries, "ai");
    const beforeAiLeader = beforeAi[0] || null;
    const afterAiLeader = afterAi[0] || null;
    if (afterAiLeader && afterAiLeader.teamKey === normTeam) {
      if (beforeAi.length === 0 && isFirstBenchmarkEligible) {
        kind = "ai_crown_change";
        eventRank = 1;
      } else if (beforeAiLeader && beforeAiLeader.teamKey !== normTeam) {
        kind = "ai_crown_change";
        previousLeaderTeam = beforeAiLeader.team;
        previousTimeMs = beforeAiLeader.finishTimeMs;
        improvementMs = Math.max(0, beforeAiLeader.finishTimeMs - afterAiLeader.finishTimeMs);
        eventRank = 1;
      } else if (
        beforeAiLeader &&
        beforeAiLeader.teamKey === normTeam &&
        beforeAiLeader.finishTimeMs - afterAiLeader.finishTimeMs >= minStepMs
      ) {
        kind = "ai_record_broken";
        previousTimeMs = beforeAiLeader.finishTimeMs;
        improvementMs = beforeAiLeader.finishTimeMs - afterAiLeader.finishTimeMs;
        eventRank = 1;
      }
    }
  }

  // 6. Objective Top-3 podium entry (only when N >= 4 so small-sample cold starts never spam)
  if (
    !kind &&
    afterAll.length >= MIN_ENTRANTS_FOR_PODIUM_OR_TIER &&
    afterRow.rank >= 2 &&
    afterRow.rank <= 3 &&
    (!beforeRow || beforeRow.rank > 3)
  ) {
    kind = "podium_entry";
  }

  // 7. Objective Challenger tier promotion (only when N >= 4 and not already covered above)
  if (
    !kind &&
    afterAll.length >= MIN_ENTRANTS_FOR_PODIUM_OR_TIER &&
    afterRow.tier === "challenger" &&
    (!beforeRow || beforeRow.tier !== "challenger")
  ) {
    kind = "tier_challenger";
  }

  if (!kind) return null;

  return sanitizePublicHighlightEvent(
    {
      id: makeHighlightId(nowMs),
      phase: cleanPhase,
      warmupRankOnly: warmup,
      kind,
      board,
      portalBoard: API_TO_PORTAL_BOARD[board] || board,
      trackId: effectiveTrackId,
      team: displayTeam,
      previousLeaderTeam,
      tasTag: candidateTag,
      kartId: candidate.kartId || null,
      rank: eventRank,
      previousRank: eventPreviousRank,
      tier: eventTier,
      totalEntries: eventTotalEntries,
      evaluatedAt: candidate.evaluatedAt || new Date(nowMs).toISOString(),
      finishTimeMs,
      previousTimeMs,
      improvementMs,
      replayId: candidate.replayId || afterRow.replayId || null,
      hasKsv:
        candidate.hasKsv !== undefined
          ? candidate.hasKsv !== false
          : (afterRow.hasKsv !== undefined ? afterRow.hasKsv !== false : true),
      ...(Number.isFinite(Number(candidate.replayCount || afterRow.replayCount)) &&
      Number(candidate.replayCount || afterRow.replayCount) > 1
        ? { replayCount: Math.trunc(Number(candidate.replayCount || afterRow.replayCount)) }
        : {}),
    },
    cleanPhase
  );
}

/**
 * Build a public highlight event when a team enters or updates its active 8-car battle model.
 * Never leaks qualifier finishTimeMs; first-time entries bypass anti-spam cooldown while
 * repeat updates by the same team on the same battle board are cooldown-gated.
 */
export function buildBattleEntryHighlight({
  phase,
  board,
  team,
  kartId = null,
  decisionStepDtMs = 16,
  activeCount = 1,
  isUpdate = false,
  evaluatedAt = null,
  nowMs = Date.now(),
}) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const displayTeam = String(team || "").trim();
  if (!board || !displayTeam) return null;
  const cleanDt = normalizeDecisionStepDtMs(decisionStepDtMs, 16);
  return sanitizePublicHighlightEvent(
    {
      id: makeHighlightId(nowMs),
      phase: cleanPhase,
      kind: "battle_entry",
      board,
      portalBoard: API_TO_PORTAL_BOARD[board] || board,
      trackId: null,
      team: displayTeam,
      tasTag: "AI",
      decisionStepDtMs: cleanDt,
      battleUpdate: Boolean(isUpdate),
      kartId: kartId || null,
      rank: Math.max(1, Math.trunc(Number(activeCount) || 1)),
      tier: "challenger",
      totalEntries: Math.max(1, Math.trunc(Number(activeCount) || 1)),
      evaluatedAt: evaluatedAt || new Date(nowMs).toISOString(),
    },
    cleanPhase
  );
}

function buildBattleRankedView(rawEntries) {
  const list = Array.isArray(rawEntries) ? rawEntries : [];
  const valid = list
    .filter((e) => e && Number.isFinite(Number(e.rating)))
    .slice()
    .sort((a, b) => {
      const dr = Number(b.rating) - Number(a.rating);
      if (dr !== 0) return dr;
      const dw = (Number(b.wins) || 0) - (Number(a.wins) || 0);
      if (dw !== 0) return dw;
      const dt = String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
      if (dt !== 0) return dt;
      return String(a.teamKey || a.team || "").localeCompare(String(b.teamKey || b.team || ""));
    });
  const deduped = [];
  const seen = new Set();
  for (const row of valid) {
    const tk = String(row.teamKey || row.team || "").trim().toLowerCase();
    if (!tk || seen.has(tk)) continue;
    seen.add(tk);
    deduped.push({
      teamKey: tk,
      team: String(row.team || tk),
      rating: Number(row.rating),
      ratingDelta: Number.isFinite(Number(row.ratingDelta)) ? Number(row.ratingDelta) : null,
      decisionStepDtMs: normalizeDecisionStepDtMs(row.decisionStepDtMs, 16),
      kartId: row.kartId || null,
      evaluatedAt: row.evaluatedAt || null,
    });
  }
  return assignLeaderboardTiers(deduped).entries;
}

/**
 * Pure objective 8-car battle leaderboard milestone detector.
 * Covers every valid multi-team (`>= 2` entrants) competitive battle batch:
 *   1. `first_benchmark`: board completes its first competitive `>= 2` team battle
 *      (including transitioning out of 1-team neutral `1500` self-play).
 *   2. `crown_change`: `#1` changes hands.
 *   3. `record_broken`: `#1` defends the crown and pushes the board's `#1` rating higher.
 *   4. `podium_entry`: a contender newly enters Top 3 (`#2` or `#3`).
 *   5. `tier_challenger`: a contender newly promotes to `challenger` tier (`N >= 4`).
 *   6. `battle_entry_update`: `#1` defends the crown in a rematch without raising `#1` rating
 *      (maps to localized Portal `battle_entry_update` badge + `showRating` metric & Discord crown-defended card).
 */
export function detectBattleBoardHighlight({
  phase,
  board,
  beforeEntries = [],
  afterEntries = [],
  replayId = null,
  hasKsv = false,
  replayCount = null,
  evaluatedAt = null,
  nowMs = Date.now(),
}) {
  if (!board) return null;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const beforeRanked = buildBattleRankedView(beforeEntries);
  const afterRanked = buildBattleRankedView(afterEntries);
  const beforeLeader = beforeRanked[0] || null;
  const afterLeader = afterRanked[0] || null;
  if (!afterLeader || afterRanked.length < 2) return null;

  const beforeByKey = new Map(beforeRanked.map((r) => [r.teamKey, r]));

  let kind = null;
  let subject = afterLeader;
  let previousLeaderTeam = null;
  let previousRank = null;

  if (beforeRanked.length < 2) {
    kind = "first_benchmark";
  } else if (beforeLeader && beforeLeader.teamKey !== afterLeader.teamKey) {
    kind = "crown_change";
    previousLeaderTeam = beforeLeader.team;
  } else if (beforeLeader && Math.round(afterLeader.rating) > Math.round(beforeLeader.rating)) {
    kind = "record_broken";
  } else {
    const newPodium = afterRanked.find((r) => {
      if (r.rank < 2 || r.rank > 3) return false;
      const prev = beforeByKey.get(r.teamKey);
      return !prev || prev.rank > 3;
    });
    if (newPodium) {
      kind = "podium_entry";
      subject = newPodium;
      const prev = beforeByKey.get(newPodium.teamKey);
      previousRank = prev ? prev.rank : null;
    } else if (afterRanked.length >= MIN_ENTRANTS_FOR_PODIUM_OR_TIER) {
      const newChal = afterRanked.find((r) => {
        if (r.rank < 2 || r.tier !== "challenger") return false;
        const prev = beforeByKey.get(r.teamKey);
        return !prev || prev.tier !== "challenger";
      });
      if (newChal) {
        kind = "tier_challenger";
        subject = newChal;
        const prev = beforeByKey.get(newChal.teamKey);
        previousRank = prev ? prev.rank : null;
      }
    }
    if (!kind) {
      kind = "battle_entry_update";
    }
  }

  return sanitizePublicHighlightEvent(
    {
      id: makeHighlightId(nowMs),
      phase: cleanPhase,
      kind,
      board,
      portalBoard: API_TO_PORTAL_BOARD[board] || board,
      trackId: null,
      team: subject.team,
      previousLeaderTeam,
      ...(previousRank !== null ? { previousRank } : {}),
      tasTag: "AI",
      decisionStepDtMs: subject.decisionStepDtMs,
      kartId: subject.kartId || null,
      rank: subject.rank || 1,
      tier: subject.tier || "challenger",
      totalEntries: afterRanked.length,
      rating: Math.round(subject.rating),
      ...(subject.ratingDelta !== null ? { ratingDelta: subject.ratingDelta } : {}),
      ...(replayId ? { replayId, hasKsv: Boolean(hasKsv) } : {}),
      ...(Number.isFinite(Number(replayCount)) && Number(replayCount) > 1
        ? { replayCount: Math.trunc(Number(replayCount)) }
        : {}),
      evaluatedAt: evaluatedAt || subject.evaluatedAt || new Date(nowMs).toISOString(),
    },
    cleanPhase
  );
}

/**
 * Fold a primary board highlight + any synced single-track #1 breakthroughs into AT MOST 1 event
 * so a multi-track submission (e.g. 19-track hard_tt) never spams multiple notifications.
 */
export function mergeSubmissionHighlights(primaryEvent, syncedTrackEvents, phase) {
  const eligibleSynced = (Array.isArray(syncedTrackEvents) ? syncedTrackEvents : []).filter(
    (ev) =>
      ev &&
      ev.board === "single_tt" &&
      (ev.kind === "crown_change" ||
        ev.kind === "ai_crown_change" ||
        ev.kind === "first_benchmark" ||
        ev.kind === "record_broken" ||
        ev.kind === "ai_record_broken")
  );

  const sortSynced = (list) =>
    list.slice().sort((a, b) => {
      const pDiff = (RECORD_PRIORITY[b.kind] || 0) - (RECORD_PRIORITY[a.kind] || 0);
      if (pDiff !== 0) return pDiff;
      const featDiff = (b.trackId === FEATURED_SINGLE_TRACK_ID ? 1 : 0) - (a.trackId === FEATURED_SINGLE_TRACK_ID ? 1 : 0);
      if (featDiff !== 0) return featDiff;
      return String(a.trackId || "").localeCompare(String(b.trackId || ""));
    });

  const toSyncedSummary = (ev) => ({
    trackId: ev.trackId,
    kind: ev.kind,
    tasTag: ev.tasTag,
    ...(ev.previousLeaderTeam ? { previousLeaderTeam: ev.previousLeaderTeam } : {}),
    ...(ev.finishTimeMs ? { finishTimeMs: ev.finishTimeMs } : {}),
    ...(ev.improvementMs ? { improvementMs: ev.improvementMs } : {}),
    ...(ev.replayId ? { replayId: ev.replayId } : {}),
    ...(ev.hasKsv === false ? { hasKsv: false } : {}),
  });

  if (primaryEvent) {
    const merged = {
      ...primaryEvent,
      ...(eligibleSynced.length > 0
        ? { syncedTrackRecords: sortSynced(eligibleSynced).map(toSyncedSummary) }
        : {}),
    };
    return sanitizePublicHighlightEvent(merged, phase);
  }

  if (eligibleSynced.length === 0) return null;
  const ordered = sortSynced(eligibleSynced);
  const promoted = ordered[0];
  const rest = ordered.slice(1).map(toSyncedSummary);
  return sanitizePublicHighlightEvent(
    {
      ...promoted,
      ...(rest.length > 0 ? { syncedTrackRecords: rest } : {}),
    },
    phase
  );
}

/**
 * Anti-spam cooldown: suppresses repeated `record_broken` / `ai_record_broken` alerts on the
 * exact same `(board, trackId, tasTag, team)` within `SAME_BOARD_COOLDOWN_MS`.
 * Never suppresses `crown_change`, `ai_crown_change`, `first_benchmark`, `podium_entry`, or `tier_challenger`.
 */
export function isSuppressedByCooldown(candidateEvent, existingItems, nowMs) {
  if (!candidateEvent) return true;
  const isBattleBoard = String(candidateEvent.board || "").startsWith("battle_");
  const isBattleUpdate = candidateEvent.kind === "battle_entry" && candidateEvent.battleUpdate === true;
  if (isBattleBoard && !isBattleUpdate) {
    return false;
  }
  if (
    candidateEvent.kind !== "record_broken" &&
    candidateEvent.kind !== "ai_record_broken" &&
    !isBattleUpdate
  ) {
    return false;
  }
  if (Array.isArray(candidateEvent.syncedTrackRecords) && candidateEvent.syncedTrackRecords.length > 0) {
    return false;
  }
  const teamLower = String(candidateEvent.team || "").toLowerCase();
  const list = Array.isArray(existingItems) ? existingItems : [];
  for (const prev of list) {
    if (!prev) continue;
    if (isBattleUpdate) {
      if (prev.kind !== "battle_entry") continue;
      if (prev.board === candidateEvent.board && String(prev.team || "").toLowerCase() === teamLower) {
        const prevTs = Date.parse(prev.evaluatedAt || "");
        if (Number.isFinite(prevTs) && nowMs - prevTs >= 0 && nowMs - prevTs < SAME_BOARD_COOLDOWN_MS) {
          return true;
        }
      }
      continue;
    }
    if (!COOLDOWN_MATCH_KINDS.has(prev.kind)) continue;
    if (
      prev.board === candidateEvent.board &&
      (prev.trackId || null) === (candidateEvent.trackId || null) &&
      normalizeTag(prev.tasTag) === normalizeTag(candidateEvent.tasTag) &&
      String(prev.team || "").toLowerCase() === teamLower
    ) {
      const prevTs = Date.parse(prev.evaluatedAt || "");
      if (Number.isFinite(prevTs) && nowMs - prevTs >= 0 && nowMs - prevTs < SAME_BOARD_COOLDOWN_MS) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Append a highlight event into the unified phase-scoped KV store (`highlights:<phase>:v1`)
 * with embedded Outbox delivery state (`<= 2` KV ops total: 1 get + 1 put).
 */
export async function recordHighlightEvent(store, phase, event, nowMs = Date.now()) {
  if (!store || !event) return { recorded: false, suppressed: false, event: null };
  const cleanPhase = String(phase || "phase0_prep").trim();
  const key = highlightsStorageKey(cleanPhase);
  let doc = null;
  try {
    const raw = await store.get(key);
    if (raw) doc = JSON.parse(raw);
  } catch {
    doc = null;
  }
  const existingItems = doc && Array.isArray(doc.items) ? doc.items : [];
  if (isSuppressedByCooldown(event, existingItems, nowMs)) {
    return { recorded: false, suppressed: true, event: null };
  }

  const sanitized = sanitizePublicHighlightEvent(event, cleanPhase);
  const storedItem = {
    ...sanitized,
    delivery: {
      discord: {
        status: "pending",
        attempts: 0,
        nextAttemptAtMs: 0,
        sentAt: null,
        lastError: null,
      },
    },
  };

  const nextItems = [storedItem, ...existingItems].slice(0, MAX_PUBLIC_HIGHLIGHTS);
  const nextDoc = {
    schema: HIGHLIGHTS_SCHEMA,
    phase: cleanPhase,
    updatedAt: sanitized.evaluatedAt || new Date(nowMs).toISOString(),
    items: nextItems,
  };
  await store.put(key, JSON.stringify(nextDoc));
  return { recorded: true, suppressed: false, event: sanitized };
}

export async function loadPublicHighlights(store, phase, limit = 20) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  const cappedLimit = Math.max(1, Math.min(MAX_PUBLIC_HIGHLIGHTS, Math.trunc(Number(limit) || 20)));
  let doc = null;
  if (store) {
    try {
      const raw = await store.get(highlightsStorageKey(cleanPhase));
      if (raw) doc = JSON.parse(raw);
    } catch {
      doc = null;
    }
  }
  const rawItems = doc && Array.isArray(doc.items) ? doc.items : [];
  const items = rawItems
    .slice(0, cappedLimit)
    .map((item) => sanitizePublicHighlightEvent(item, cleanPhase))
    .filter(Boolean);
  return {
    ok: true,
    schema: HIGHLIGHTS_SCHEMA,
    phase: cleanPhase,
    warmupRankOnly: isWarmupPhase(cleanPhase),
    updatedAt: (doc && doc.updatedAt) || (items[0] && items[0].evaluatedAt) || null,
    count: items.length,
    items,
  };
}

export function isValidDiscordWebhookUrl(raw) {
  const cleaned = String(raw || "").trim();
  if (!cleaned) return false;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "https:") return false;
    if (!ALLOWED_DISCORD_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    return DISCORD_WEBHOOK_PATH_RX.test(parsed.pathname);
  } catch {
    return false;
  }
}

function escapeDiscordMd(text) {
  return String(text || "").replace(/([\\*_`~|>[\]()])/g, "\\$1");
}

function escapeDiscordCode(text) {
  return String(text || "").replace(/`/g, "'");
}

export function buildHighlightPortalUrl(event, portalBaseUrl = "https://arena.rekart.racing") {
  const base = String(portalBaseUrl || "https://arena.rekart.racing").trim().replace(/\/+$/, "");
  const portalBoard = String((event && event.portalBoard) || API_TO_PORTAL_BOARD[event && event.board] || "tt_single");
  const params = new URLSearchParams({ board: portalBoard });
  if (portalBoard === "tt_single" && event && event.trackId) {
    params.set("track", String(event.trackId));
  }
  return `${base}/#/leaderboard?${params.toString()}`;
}

export function buildHighlightReplayWatchUrl(event, portalBaseUrl = "https://arena.rekart.racing") {
  if (!event || event.warmupRankOnly) return null;
  const cleanRid = sanitizeHighlightReplayId(event.replayId);
  if (!cleanRid) return null;
  const base = String(portalBaseUrl || "https://arena.rekart.racing").trim().replace(/\/+$/, "");
  const portalBoard = String(event.portalBoard || API_TO_PORTAL_BOARD[event.board] || "");
  const params = new URLSearchParams({ id: cleanRid });
  if (portalBoard) {
    params.set("board", portalBoard);
  }
  if (portalBoard === "tt_single" && event.trackId) {
    params.set("track", String(event.trackId));
  }
  return `${base}/#/replays?${params.toString()}`;
}

export function buildHighlightReplayDownloadUrls(event, apiBaseUrl = "https://api.arena.rekart.racing") {
  if (!event || event.warmupRankOnly) return null;
  const cleanRid = sanitizeHighlightReplayId(event.replayId);
  if (!cleanRid) return null;
  const apiBase = String(apiBaseUrl || "https://api.arena.rekart.racing").trim().replace(/\/+$/, "");
  const encRid = encodeURIComponent(cleanRid);
  const allowKsv =
    event.hasKsv !== undefined
      ? event.hasKsv !== false
      : !String(event.board || "").startsWith("battle_");
  return {
    ksvxUrl: `${apiBase}/v1/replays/${encRid}/ksvx`,
    ksvUrl: allowKsv ? `${apiBase}/v1/replays/${encRid}/ksv` : null,
  };
}

function formatBoardTitleForLocale(event, locale) {
  const boardName = getLocalizedBoardNames(event.board)[locale];
  if (event.board === "single_tt" && event.trackId) {
    const trName = getLocalizedTrackNames(event.trackId)[locale];
    return `${boardName} (${trName})`;
  }
  return boardName;
}

function buildTrilingualEventHeading(kind) {
  switch (kind) {
    case "crown_change":
      return { color: 0xf59e0b, title: "👑 榜首易主 · New #1 · 1위 교체" };
    case "ai_crown_change":
      return { color: 0x0044ff, title: "🤖 纯 AI 榜首易主 · New Pure-AI #1 · 순수 AI 1위 교체" };
    case "first_benchmark":
      return { color: 0x0044ff, title: "🏁 首个榜单纪录诞生 · First Record Set · 첫 공식 기록 달성" };
    case "record_broken":
      return { color: 0xf59e0b, title: "⚡ 榜首纪录刷新 · #1 Record Broken · 1위 기록 경신" };
    case "ai_record_broken":
      return { color: 0x0044ff, title: "⚡ 纯 AI 纪录刷新 · Pure-AI Record Broken · 순수 AI 기록 경신" };
    case "podium_entry":
      return { color: 0x00c47a, title: "🥉 闯入榜单三甲 · Top 3 Podium Entry · TOP 3 진입" };
    case "battle_entry":
      return { color: 0x0044ff, title: "⚔️ 对抗模型入池 · Battle Contender Ready · 대결 모델 출전 등록" };
    case "battle_entry_update":
      return { color: 0x0044ff, title: "🛡️ 榜首成功卫冕 · #1 Crown Defended · 1위 타이틀 방어" };
    case "tier_challenger":
      return { color: 0x00c47a, title: "🏆 晋升王者段位 · Challenger Promoted · 챌린저 승급" };
    default:
      return { color: 0x0044ff, title: "🏁 榜单新动态 · Leaderboard Update · 순위표 소식" };
  }
}

function buildTrilingualLines(ev) {
  const team = escapeDiscordMd(ev.team);
  const prevLeader = ev.previousLeaderTeam ? escapeDiscordMd(ev.previousLeaderTeam) : "";
  const tag = ev.tasTag;
  const bZh = escapeDiscordMd(formatBoardTitleForLocale(ev, "zh"));
  const bEn = escapeDiscordMd(formatBoardTitleForLocale(ev, "en"));
  const bKo = escapeDiscordMd(formatBoardTitleForLocale(ev, "ko"));
  const tierLabels = getLocalizedTierNames(ev.tier);
  const hasTime = !ev.warmupRankOnly && Number.isFinite(Number(ev.finishTimeMs)) && Number(ev.finishTimeMs) > 0;
  const hasRating = !ev.warmupRankOnly && ev.rating !== undefined && ev.rating !== null && Number.isFinite(Number(ev.rating));
  const timeStr = hasTime ? formatRaceTimeMs(ev.finishTimeMs) : "";
  const deltaStr = !ev.warmupRankOnly && Number.isFinite(Number(ev.improvementMs)) && Number(ev.improvementMs) > 0
    ? formatDeltaMs(ev.improvementMs)
    : "";
  const ratingStr = hasRating ? String(Math.round(Number(ev.rating))) : "";
  const ratingDeltaNum = hasRating && ev.ratingDelta !== undefined && ev.ratingDelta !== null && Number.isFinite(Number(ev.ratingDelta))
    ? Math.round(Number(ev.ratingDelta))
    : 0;
  const ratingDeltaStr = ratingDeltaNum !== 0 ? `${ratingDeltaNum > 0 ? "+" : ""}${ratingDeltaNum}` : "";
  const dtTag = ev.decisionStepDtMs ? `${ev.decisionStepDtMs}ms` : tag;

  const timeSuffixZh = hasTime
    ? `：**${timeStr}**${deltaStr ? `（\`${deltaStr}\`）` : ""}`
    : hasRating
      ? `：**${ratingStr} 分**${ratingDeltaStr ? `（\`${ratingDeltaStr}\`）` : ""}`
      : "";
  const timeSuffixEn = hasTime
    ? ` — **${timeStr}**${deltaStr ? ` (\`${deltaStr}\`)` : ""}`
    : hasRating
      ? ` — **${ratingStr} pts**${ratingDeltaStr ? ` (\`${ratingDeltaStr}\`)` : ""}`
      : "";
  const timeSuffixKo = hasTime
    ? ` — **${timeStr}**${deltaStr ? ` (\`${deltaStr}\`)` : ""}`
    : hasRating
      ? ` — **${ratingStr}점**${ratingDeltaStr ? ` (\`${ratingDeltaStr}\`)` : ""}`
      : "";

  switch (ev.kind) {
    case "battle_entry":
      if (ev.battleUpdate === true) {
        return [
          `**中文** · **${team}** 更新了 **${bZh}** 出战模型（\`${dtTag}\` · 当前 ${ev.totalEntries} 队备战，待 20:00 开赛）`,
          `**EN** · **${team}** updated its active **${bEn}** battle model (\`${dtTag}\` · ${ev.totalEntries} contender${ev.totalEntries === 1 ? "" : "s"} ready for 20:00 UTC+8)`,
          `**한국어** · **${team}** 팀이 **${bKo}** 출전 모델을 갱신했습니다 (\`${dtTag}\` · 현재 ${ev.totalEntries}팀 대기, 20:00 UTC+8 반영)`,
        ];
      }
      return [
        `**中文** · **${team}** 的新模型已加入 **${bZh}** 待战池（\`${dtTag}\` · 当前 ${ev.totalEntries} 队备战，待 20:00 开赛）`,
        `**EN** · **${team}** entered the **${bEn}** battle pool (\`${dtTag}\` · ${ev.totalEntries} contender${ev.totalEntries === 1 ? "" : "s"} ready for 20:00 UTC+8)`,
        `**한국어** · **${team}** 팀의 새 모델이 **${bKo}** 대결 풀에 합류했습니다 (\`${dtTag}\` · 현재 ${ev.totalEntries}팀 대기, 20:00 UTC+8 경기 예정)`,
      ];
    case "first_benchmark":
      if (hasRating) {
        return [
          `**中文** · **${team}** 夺得 **${bZh}** 首个对抗赛榜首（#1 · ${dtTag}）${timeSuffixZh}`,
          `**EN** · **${team}** claims the first **#1** in **${bEn}** (${dtTag})${timeSuffixEn}`,
          `**한국어** · **${team}** 팀이 **${bKo}** 첫 1위(${dtTag})에 올랐습니다${timeSuffixKo}`,
        ];
      }
      return [
        `**中文** · **${team}** 创下 **${bZh}** 首个完赛纪录（#1 · ${tag}）${timeSuffixZh}`,
        `**EN** · **${team}** sets the first benchmark on **${bEn}** (#1 · ${tag})${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** 첫 공식 기록(#1 · ${tag})을 세웠습니다${timeSuffixKo}`,
      ];
    case "crown_change":
      if (hasRating) {
        return [
          `**中文** · **${team}** 登上 **${bZh}** 榜首（#1 · ${dtTag}）${prevLeader ? `，超越原榜首 **${prevLeader}**` : ""}${timeSuffixZh}`,
          `**EN** · **${team}** claims **#1** on **${bEn}** (${dtTag})${prevLeader ? `, surpassing **${prevLeader}**` : ""}${timeSuffixEn}`,
          `**한국어** · **${team}** 팀이 **${bKo}** 1위(${dtTag})에 올랐습니다${prevLeader ? ` (이전 1위: **${prevLeader}**)` : ""}${timeSuffixKo}`,
        ];
      }
      return [
        `**中文** · **${team}** 登上 **${bZh}** 榜首（#1 · ${tag}）${prevLeader ? `，超越原榜首 **${prevLeader}**` : ""}${timeSuffixZh}`,
        `**EN** · **${team}** claims **#1** on **${bEn}** (${tag})${prevLeader ? `, surpassing **${prevLeader}**` : ""}${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** 1위(${tag})에 올랐습니다${prevLeader ? ` (이전 1위: **${prevLeader}**)` : ""}${timeSuffixKo}`,
      ];
    case "ai_crown_change":
      return [
        `**中文** · **${team}** 登上 **${bZh}** 纯 AI 榜首（AI）${prevLeader ? `，超越原纯 AI 榜首 **${prevLeader}**` : ""}${timeSuffixZh}`,
        `**EN** · **${team}** takes **Pure-AI #1** on **${bEn}**${prevLeader ? `, surpassing **${prevLeader}**` : ""}${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** 순수 AI 1위에 올랐습니다${prevLeader ? ` (이전 1위: **${prevLeader}**)` : ""}${timeSuffixKo}`,
      ];
    case "record_broken":
      if (hasRating) {
        return [
          `**中文** · **${team}** 卫冕并刷新 **${bZh}** 榜首积分（#1 · ${dtTag}）${timeSuffixZh}`,
          `**EN** · **${team}** defends **#1** and extends the top rating on **${bEn}** (${dtTag})${timeSuffixEn}`,
          `**한국어** · **${team}** 팀이 **${bKo}** 1위(${dtTag})를 지키며 최고 레이팅을 경신했습니다${timeSuffixKo}`,
        ];
      }
      return [
        `**中文** · **${team}** 刷新 **${bZh}** 榜首纪录（#1 · ${tag}）${timeSuffixZh}`,
        `**EN** · **${team}** extends the **#1** record on **${bEn}** (${tag})${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** 1위 기록(${tag})을 경신했습니다${timeSuffixKo}`,
      ];
    case "ai_record_broken":
      return [
        `**中文** · **${team}** 刷新 **${bZh}** 纯 AI 榜首纪录${timeSuffixZh}`,
        `**EN** · **${team}** extends the **Pure-AI #1** record on **${bEn}**${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** 순수 AI 1위 기록을 경신했습니다${timeSuffixKo}`,
      ];
    case "podium_entry":
      if (hasRating) {
        return [
          `**中文** · **${team}** 闯入 **${bZh}** 第 **#${ev.rank}** 名（${tierLabels.zh} · ${dtTag}）${timeSuffixZh}`,
          `**EN** · **${team}** enters the podium at **#${ev.rank}** on **${bEn}** (${tierLabels.en} · ${dtTag})${timeSuffixEn}`,
          `**한국어** · **${team}** 팀이 **${bKo}** **#${ev.rank}**위(${tierLabels.ko} · ${dtTag})에 진입했습니다${timeSuffixKo}`,
        ];
      }
      return [
        `**中文** · **${team}** 闯入 **${bZh}** 第 **#${ev.rank}** 名（${tierLabels.zh} · ${tag}）${timeSuffixZh}`,
        `**EN** · **${team}** enters the podium at **#${ev.rank}** on **${bEn}** (${tierLabels.en} · ${tag})${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** **#${ev.rank}**위(${tierLabels.ko} · ${tag})에 진입했습니다${timeSuffixKo}`,
      ];
    case "battle_entry_update":
      return [
        `**中文** · **${team}** 在 **${bZh}** 新一轮对抗中卫冕榜首（#1 · ${dtTag}）${timeSuffixZh}`,
        `**EN** · **${team}** defends **#1** in the latest **${bEn}** battle batch (${dtTag})${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** 최신 대결에서 1위(${dtTag})를 수성했습니다${timeSuffixKo}`,
      ];
    case "tier_challenger":
    default:
      if (hasRating) {
        return [
          `**中文** · **${team}** 晋升 **${bZh}** 王者段位（#${ev.rank} · ${dtTag}）${timeSuffixZh}`,
          `**EN** · **${team}** promoted to **Challenger** on **${bEn}** (#${ev.rank} · ${dtTag})${timeSuffixEn}`,
          `**한국어** · **${team}** 팀이 **${bKo}** **챌린저** 티어로 승급했습니다 (#${ev.rank} · ${dtTag})${timeSuffixKo}`,
        ];
      }
      return [
        `**中文** · **${team}** 晋升 **${bZh}** 王者段位（#${ev.rank} · ${tag}）${timeSuffixZh}`,
        `**EN** · **${team}** promoted to **Challenger** on **${bEn}** (#${ev.rank} · ${tag})${timeSuffixEn}`,
        `**한국어** · **${team}** 팀이 **${bKo}** **챌린저** 티어로 승급했습니다 (#${ev.rank} · ${tag})${timeSuffixKo}`,
      ];
  }
}

/**
 * Format a single sanitized highlight event into a trilingual Discord Webhook JSON payload.
 * Strictly respects Warmup Strategy A (never emits finishTimeMs / deltaMs in warmup).
 */
export function buildDiscordHighlightPayload(
  rawEvent,
  {
    portalBaseUrl = "https://arena.rekart.racing",
    apiBaseUrl = "https://api.arena.rekart.racing",
  } = {}
) {
  const ev = sanitizePublicHighlightEvent(rawEvent, rawEvent && rawEvent.phase);
  if (!ev) return null;

  const cleanPortalBase = String(portalBaseUrl || "https://arena.rekart.racing").trim().replace(/\/+$/, "");
  const { color, title } = buildTrilingualEventHeading(ev.kind);
  const tierLabels = getLocalizedTierNames(ev.tier);
  const lines = buildTrilingualLines(ev);
  const boardUrl = buildHighlightPortalUrl(ev, cleanPortalBase);
  const watchUrl = buildHighlightReplayWatchUrl(ev, cleanPortalBase);
  const downloadUrls = buildHighlightReplayDownloadUrls(ev, apiBaseUrl);

  const fields =
    ev.kind === "battle_entry"
      ? [
          {
            name: "待战池 · Pool · 대기 풀",
            value: `${ev.totalEntries} 队 / ${ev.totalEntries} teams / ${ev.totalEntries}팀${ev.decisionStepDtMs ? ` · \`${ev.decisionStepDtMs}ms\`` : ""}`,
            inline: true,
          },
        ]
      : [
          {
            name: "排名 · Rank · 순위",
            value: `#${ev.rank} / ${ev.totalEntries} · \`${ev.decisionStepDtMs && ev.rating !== undefined ? `${ev.decisionStepDtMs}ms` : ev.tasTag}\` · ${tierLabels.zh} / ${tierLabels.en} / ${tierLabels.ko}`,
            inline: true,
          },
        ];

  if (!ev.warmupRankOnly && ev.finishTimeMs) {
    const delta = ev.improvementMs ? ` (${formatDeltaMs(ev.improvementMs)})` : "";
    fields.push({
      name: "用时 · Time · 기록",
      value: `**${formatRaceTimeMs(ev.finishTimeMs)}**${delta}`,
      inline: true,
    });
  } else if (!ev.warmupRankOnly && ev.rating !== undefined && ev.rating !== null && Number.isFinite(Number(ev.rating))) {
    const rd = ev.ratingDelta !== undefined && ev.ratingDelta !== null && Number.isFinite(Number(ev.ratingDelta))
      ? Math.round(Number(ev.ratingDelta))
      : 0;
    const rdStr = rd !== 0 ? ` (${rd > 0 ? "+" : ""}${rd})` : "";
    fields.push({
      name: "评分 · Rating · 레이팅",
      value: `**${Math.round(Number(ev.rating))}**${rdStr}`,
      inline: true,
    });
  }

  if (ev.kartId) {
    fields.push({
      name: "车辆 · Kart · 카트",
      value: `\`${escapeDiscordCode(ev.kartId)}\``,
      inline: true,
    });
  }

  if (watchUrl && downloadUrls) {
    const countSuffix = ev.replayCount && ev.replayCount > 1 ? ` (${ev.replayCount})` : "";
    const replayLinks = [
      `[▶ 网页观看 / Watch / 보기${countSuffix}](${watchUrl})`,
      `[\`.ksvx\`](${downloadUrls.ksvxUrl})`,
    ];
    if (downloadUrls.ksvUrl) {
      replayLinks.push(`[\`.ksv\`](${downloadUrls.ksvUrl})`);
    }
    fields.push({
      name: "🎬 回放 · Replay · 리플레이",
      value: replayLinks.join(" · "),
      inline: false,
    });
  }

  if (Array.isArray(ev.syncedTrackRecords) && ev.syncedTrackRecords.length > 0) {
    const previewLines = [];
    let totalChars = 0;
    for (const s of ev.syncedTrackRecords.slice(0, 5)) {
      const names = getLocalizedTrackNames(s.trackId);
      const timePart = !ev.warmupRankOnly && s.finishTimeMs ? ` · ${formatRaceTimeMs(s.finishTimeMs)}` : "";
      const sRid = !ev.warmupRankOnly ? sanitizeHighlightReplayId(s.replayId) : null;
      const labelMd = `${escapeDiscordMd(names.zh)} / ${escapeDiscordMd(names.en)}`;
      const linkedLabel = sRid
        ? `[${labelMd}](${cleanPortalBase}/#/replays?id=${encodeURIComponent(sRid)})`
        : labelMd;
      const line = `• ${linkedLabel} (\`${escapeDiscordCode(s.trackId)}\`${timePart})`;
      // Keep well below Discord's 1024-char per-field hard cap (leaving headroom for `… +N`).
      if (previewLines.length > 0 && totalChars + line.length + 1 > 960) {
        break;
      }
      previewLines.push(line);
      totalChars += line.length + 1;
    }
    const remaining = ev.syncedTrackRecords.length - previewLines.length;
    const more = remaining > 0 ? `\n… +${remaining}` : "";
    fields.push({
      name: `同步刷新单图纪录 · Bonus Single-Track #1 · 추가 단일 트랙 1위 (+${ev.syncedTrackRecords.length})`,
      value: `${previewLines.join("\n")}${more}`,
      inline: false,
    });
  }

  const authorName = ev.warmupRankOnly
    ? "睿卡公开赛 · REKART ARENA · 热身榜动态 / Warmup Feed / 워밍업 소식"
    : "睿卡公开赛 · REKART ARENA · 榜单动态 / Leaderboard Feed / 순위표 소식";

  const footerText = ev.warmupRankOnly
    ? "热身期隐藏精确用时，阶段 1 开赛揭晓 · Warmup hides exact times until Stage 1 · 워밍업 기간 기록 비공개"
    : "ReKart Arena · arena.rekart.racing";

  return {
    username: "ReKart Arena",
    allowed_mentions: { parse: [] },
    embeds: [
      {
        color,
        author: { name: authorName, url: boardUrl },
        title,
        url: boardUrl,
        description: lines.join("\n"),
        fields,
        footer: { text: footerText },
        timestamp: ev.evaluatedAt || new Date().toISOString(),
      },
    ],
  };
}

export function buildDiscordTestPayload({
  phase = "phase0_prep",
  portalBaseUrl = "https://arena.rekart.racing",
  nowMs = Date.now(),
} = {}) {
  const base = String(portalBaseUrl || "https://arena.rekart.racing").trim().replace(/\/+$/, "");
  const warmup = isWarmupPhase(phase);
  return {
    username: "ReKart Arena",
    allowed_mentions: { parse: [] },
    embeds: [
      {
        color: 0x0044ff,
        author: {
          name: "睿卡公开赛 · REKART ARENA · 播报通道验证 / Feed Check / 알림 연동 테스트",
          url: `${base}/#/leaderboard`,
        },
        title: "🔔 榜单播报通道已就绪 · Record Feed Connected · 순위표 알림 연결 완료",
        url: `${base}/#/leaderboard`,
        description: [
          `**中文** · 本频道将自动同步睿卡公开赛（ReKart Arena）的客观榜单动态（榜首诞生、榜首易主、纪录刷新、三甲与王者变动）${warmup ? "；当前为热身期，仅播报排名动态并隐藏精确秒数" : ""}。`,
          `**EN** · This channel now receives automatic objective ReKart Arena leaderboard updates (first benchmarks, #1 crown changes, record breaks, podium & Challenger entries)${warmup ? "; exact times stay hidden during Warmup" : ""}.`,
          `**한국어** · 이 채널에 ReKart Arena 객관적 순위표 소식(첫 기록, 1위 교체, 기록 경신, TOP 3 및 챌린저 진입)이 자동 게시됩니다${warmup ? " (워밍업 기간에는 정확한 기록 비공개)" : ""}.`,
        ].join("\n"),
        footer: { text: `ReKart Arena · phase=${phase}` },
        timestamp: new Date(nowMs).toISOString(),
      },
    ],
  };
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Render an RSS 2.0 feed from sanitized public highlights (strictly respecting Warmup Strategy A).
 */
export function buildHighlightsRssXml(payload, { portalBaseUrl = "https://arena.rekart.racing" } = {}) {
  const base = String(portalBaseUrl || "https://arena.rekart.racing").trim().replace(/\/+$/, "");
  const items = payload && Array.isArray(payload.items) ? payload.items : [];
  const lastBuild = payload && payload.updatedAt ? new Date(payload.updatedAt).toUTCString() : new Date().toUTCString();
  const itemsXml = items
    .map((ev) => {
      const link = buildHighlightReplayWatchUrl(ev, base) || buildHighlightPortalUrl(ev, base);
      const { title } = buildTrilingualEventHeading(ev.kind);
      const boardEn = formatBoardTitleForLocale(ev, "en");
      const lines = buildTrilingualLines(ev)
        .map((line) => line.replace(/\*\*/g, "").replace(/`/g, ""))
        .join(" | ");
      const pubDate = ev.evaluatedAt ? new Date(ev.evaluatedAt).toUTCString() : lastBuild;
      return [
        "    <item>",
        `      <guid isPermaLink="false">${escapeXml(ev.id)}</guid>`,
        `      <title>${escapeXml(`${title} — ${ev.team} (${boardEn})`)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <description>${escapeXml(lines)}</description>`,
        `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    "  <channel>",
    "    <title>ReKart Arena — Leaderboard Highlights</title>",
    `    <link>${escapeXml(`${base}/#/leaderboard`)}</link>`,
    "    <description>Objective ReKart Arena leaderboard records, crown changes, and podium highlights.</description>",
    `    <lastBuildDate>${escapeXml(lastBuild)}</lastBuildDate>`,
    itemsXml,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}

export function resolveBackoffMs(attemptCount) {
  const idx = Math.max(0, Math.min(BACKOFF_DELAYS_MS.length - 1, attemptCount - 1));
  return BACKOFF_DELAYS_MS[idx];
}

// Pluggable channel adapters (currently Discord; future QQ bridge registers cleanly here)
const CHANNEL_ADAPTERS = Object.freeze([
  Object.freeze({
    id: "discord",
    isConfigured(env) {
      return isValidDiscordWebhookUrl(env && env.DISCORD_WEBHOOK_URL);
    },
    async deliver(event, env, fetchImpl) {
      const webhookUrl = String(env.DISCORD_WEBHOOK_URL).trim();
      const payload = buildDiscordHighlightPayload(event, {
        portalBaseUrl: env.PORTAL_BASE_URL || "https://arena.rekart.racing",
        apiBaseUrl: env.API_PUBLIC_BASE_URL || "https://api.arena.rekart.racing",
      });
      if (!payload) {
        return { ok: false, fatal: true, error: "Empty highlight payload" };
      }
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        return { ok: true };
      }
      const errText = await res.text().catch(() => "");
      if (res.status === 429) {
        const retryAfterRaw = Number(res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : 0);
        const retryAfterMs =
          Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
            ? Math.min(10 * 60 * 1000, Math.ceil(retryAfterRaw * 1000))
            : 60 * 1000;
        return {
          ok: false,
          retryAfterMs,
          error: `HTTP 429 rate limited${errText ? `: ${errText.slice(0, 120)}` : ""}`,
        };
      }
      return {
        ok: false,
        error: `HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`,
      };
    },
  }),
]);

export function listConfiguredNotificationChannels(env = {}) {
  return CHANNEL_ADAPTERS.filter((ch) => ch.isConfigured(env)).map((ch) => ch.id);
}

export async function deliverHighlightNotification(channelId, event, env = {}, fetchImpl = fetch) {
  const adapter = CHANNEL_ADAPTERS.find((ch) => ch.id === channelId && ch.isConfigured(env));
  if (!adapter) {
    return { ok: false, fatal: true, error: `Channel "${channelId}" is not configured` };
  }
  return adapter.deliver(event, env, fetchImpl);
}

/**
 * Drain pending highlight notifications from `highlights:<phase>:v1` via configured adapters.
 * Designed for Cloudflare Worker `scheduled()` Cron (1-minute interval) and admin `/flush`.
 * Zero KV writes when no channel is configured or nothing is due.
 */
export async function flushHighlightNotifications({
  store,
  env = {},
  fetchImpl = fetch,
  nowMs = Date.now(),
  phase = null,
  maxPerRun = 5,
}) {
  const cleanPhase = String(phase || (env && env.SEASON_PHASE) || "phase0_prep").trim();
  const activeAdapters = CHANNEL_ADAPTERS.filter((ch) => ch.isConfigured(env));
  const configuredChannels = activeAdapters.map((ch) => ch.id);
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
  if (!store || activeAdapters.length === 0) {
    return summary;
  }

  const key = highlightsStorageKey(cleanPhase);
  let doc = null;
  try {
    const raw = await store.get(key);
    if (raw) doc = JSON.parse(raw);
  } catch {
    doc = null;
  }
  if (!doc || !Array.isArray(doc.items) || doc.items.length === 0) {
    return summary;
  }

  let dirty = false;
  let budget = Math.max(1, Math.min(20, Math.trunc(Number(maxPerRun) || 5)));

  // Deliver oldest-first so community channels receive milestones in chronological order
  for (let i = doc.items.length - 1; i >= 0 && budget > 0; i -= 1) {
    const item = doc.items[i];
    if (!item || typeof item !== "object") continue;
    if (!item.delivery || typeof item.delivery !== "object") {
      item.delivery = {};
    }
    const itemTs = Date.parse(item.evaluatedAt || "");

    for (const adapter of activeAdapters) {
      if (budget <= 0) break;
      const state = item.delivery[adapter.id] || {
        status: "pending",
        attempts: 0,
        nextAttemptAtMs: 0,
        sentAt: null,
        lastError: null,
      };
      if (state.status !== "pending") continue;
      if (Number(state.nextAttemptAtMs || 0) > nowMs) continue;

      // Never flood ancient backlog (>24h old with 0 attempts) when a webhook is first attached
      if (
        Number(state.attempts || 0) === 0 &&
        Number.isFinite(itemTs) &&
        nowMs - itemTs > MAX_PENDING_EVENT_AGE_MS
      ) {
        item.delivery[adapter.id] = {
          ...state,
          status: "skipped_expired",
          lastError: "Event older than 24h before first delivery attempt",
        };
        summary.skipped += 1;
        dirty = true;
        continue;
      }

      budget -= 1;
      summary.processed += 1;
      const attempts = Number(state.attempts || 0) + 1;

      let outcome;
      try {
        outcome = await adapter.deliver(item, env, fetchImpl);
      } catch (err) {
        outcome = { ok: false, error: (err && err.message) || "Network error" };
      }

      if (outcome && outcome.ok) {
        item.delivery[adapter.id] = {
          status: "sent",
          attempts,
          nextAttemptAtMs: 0,
          sentAt: new Date(nowMs).toISOString(),
          lastError: null,
        };
        summary.sent += 1;
      } else if ((outcome && outcome.fatal) || attempts >= MAX_DELIVERY_ATTEMPTS) {
        item.delivery[adapter.id] = {
          status: "failed",
          attempts,
          nextAttemptAtMs: 0,
          sentAt: null,
          lastError: String((outcome && outcome.error) || "Delivery failed").slice(0, 200),
        };
        summary.failed += 1;
      } else {
        const delayMs =
          outcome && Number.isFinite(Number(outcome.retryAfterMs)) && Number(outcome.retryAfterMs) > 0
            ? Math.trunc(Number(outcome.retryAfterMs))
            : resolveBackoffMs(attempts);
        item.delivery[adapter.id] = {
          status: "pending",
          attempts,
          nextAttemptAtMs: nowMs + delayMs,
          sentAt: null,
          lastError: String((outcome && outcome.error) || "Retry scheduled").slice(0, 200),
        };
        summary.retried += 1;
      }
      dirty = true;
    }
  }

  if (dirty) {
    await store.put(key, JSON.stringify(doc));
  }
  return summary;
}
