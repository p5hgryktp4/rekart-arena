/**
 * ReKart Arena Portal — Single Source of Truth Data.
 *
 * Pure ES module (no DOM dependencies, runs in Browser and Node tests).
 * Delegates localized strings to `./i18n.js` (`zh` / `en` / `ko`) so every view
 * and test reads from one canonical source with zero copy drift.
 */

import { getLocaleBundle } from "./i18n.js";
import { SITE_CONFIG } from "./site-config.js";

const ZH = getLocaleBundle("zh");

export const PORTAL_ROUTES = Object.freeze(ZH.routes);
export const TECH_HUB_ROUTES = Object.freeze(ZH.techTabs);

export const LEGACY_ROUTE_REDIRECTS = Object.freeze({
  "#/register": "leaderboard",
  "#/teams": "leaderboard",
  "#/train": "quickstart",
  "#/submission": "quickstart",
  "#/guide": "quickstart",
  "#/tech": "rules",
  "#/lab": "engine",
  "#/play": "engine",
  "#/sandbox": "engine",
});

export const HIGHEST_VERIFIED_CLIENT_DATE = "2026-11-26";
export const MAX_ACTIVE_BATTLE_POOL = 32;
export const STAR_INVITATIONAL_DELAY_DAYS = 60;
/**
 * Official competition timing (portal mirror of `ARENA_LIMITS` in `arena/cli/submission-spec.mjs`).
 * - Time Trials and 8-Car Battles share one unified 8 ms physics step (125 Hz).
 * - A closed-loop model picks its own decision interval `stepDtMs`: any positive whole multiple of 8 ms
 *   (8 / 16 / 24 / 32 ... 496 ms). The model runs only on its own decision steps and keeps its previous
 *   keys on the physics steps in between; 16 ms stays the default for backward compatibility.
 * - Human-made AI reaction caps were removed on 2026-12-14; do not reintroduce them.
 */
export const ARENA_PHYSICS_STEP_MS = 8;
export const ARENA_PHYSICS_STEP_HZ = 125;
export const MODEL_DECISION_STEP_MS = Object.freeze({ min: 8, default: 16, max: 496 });
export const ENTRY_TYPES = Object.freeze(["model", "human"]);
export const HUMAN_SKILL_LEVELS = Object.freeze(["pro", "veteran", "enthusiast"]);

/**
 * Single-source reversible hide list for portal UI simplification.
 * Backend API/CLI keys (`weekly_tt`, `classic_tt`, `battle_classic`, `hard_tt`, `battle_hard`) stay compatible;
 * removing IDs from this set re-enables the corresponding tabs, event rows, and track panels.
 */
export const HIDDEN_PORTAL_BOARD_IDS = new Set([
  "tt_weekly_3",
  "tt_classic_12",
  "battle_classic_12",
  "tt_hard_19",
  "battle_hard_19",
]);

export function isPortalBoardHidden(boardId, hiddenSet = HIDDEN_PORTAL_BOARD_IDS) {
  if (!boardId || !hiddenSet || typeof hiddenSet.has !== "function") return false;
  return hiddenSet.has(String(boardId));
}

export function filterVisiblePortalBoards(items, hiddenSet = HIDDEN_PORTAL_BOARD_IDS) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => !item || !item.id || !isPortalBoardHidden(item.id, hiddenSet));
}

export const SEASON_STATUS = Object.freeze({
  currentPhaseId: "phase0",
  // Keep leaderboard on standalone `#/leaderboard` page until Stage 1 (常驻开放赛季) starts.
  showLeaderboardOnHome: false,
});

/**
 * Single source of truth for season stage start/end timestamps (ISO-8601, UTC+8).
 * Stage 0 is the 10-day public discussion period; Stage 1 launches both Offline Time Trials
 * and Online 8-Car Battles simultaneously as a permanent ongoing season (`endAt: null`)
 * with monthly leaderboard snapshots at month-end 24:00 UTC+8.
 */
export const SEASON_SCHEDULE_TIMELINE = Object.freeze({
  phase0: Object.freeze({
    startAt: "2026-12-11T00:00:00+08:00",
    endAt: "2026-12-21T00:00:00+08:00",
  }),
  phase1: Object.freeze({
    startAt: "2026-12-21T00:00:00+08:00",
    endAt: null,
  }),
});

const MS_PER_HOUR = 60 * 60 * 1000;
export const UTC_PLUS_8_OFFSET_MS = 8 * MS_PER_HOUR;

/**
 * Format an epoch timestamp as `MM/DD` strictly in UTC+8 (immune to browser local timezone).
 */
export function formatUtc8MonthDay(epochMs) {
  if (!Number.isFinite(Number(epochMs))) return "";
  const shifted = new Date(Number(epochMs) + UTC_PLUS_8_OFFSET_MS);
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${m}/${d}`;
}

/**
 * Format a `[startMs, endMs]` window as `MM/DD – MM/DD` strictly in UTC+8.
 */
export function formatUtc8DateRange(startMs, endMs) {
  const a = formatUtc8MonthDay(startMs);
  const b = formatUtc8MonthDay(endMs);
  return a && b ? `${a} – ${b}` : "";
}

/**
 * Format an ISO timestamp or epoch ms as `YYYY-MM-DD` strictly in UTC+8.
 */
export function formatUtc8IsoDate(raw) {
  const ms = typeof raw === "number" ? raw : Date.parse(String(raw || ""));
  if (!Number.isFinite(ms)) return "";
  const shifted = new Date(ms + UTC_PLUS_8_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function splitRemainingDaysHours(deltaMs) {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
    return { totalHours: 0, days: 0, hours: 0 };
  }
  const totalHours = Math.floor(deltaMs / MS_PER_HOUR);
  return {
    totalHours,
    days: Math.floor(totalHours / 24),
    hours: totalHours % 24,
  };
}

export function computeScheduleSnapshot(phases, nowMs = Date.now(), timeline = SEASON_SCHEDULE_TIMELINE) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const computedPhases = (Array.isArray(phases) ? phases : SEASON_PHASES).map((p) => {
    const win = timeline && timeline[p.id] ? timeline[p.id] : null;
    const startMs = win && win.startAt ? Date.parse(win.startAt) : NaN;
    const hasEnd = Boolean(win && win.endAt);
    const endMs = hasEnd ? Date.parse(win.endAt) : NaN;
    const ongoing = Boolean(p.ongoing || (Number.isFinite(startMs) && !hasEnd));
    let state = p.active ? "active" : "upcoming";
    let remaining = { totalHours: 0, days: 0, hours: 0 };
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      if (now < startMs) {
        state = "upcoming";
        remaining = splitRemainingDaysHours(startMs - now);
      } else if (now < endMs) {
        state = "active";
        remaining = splitRemainingDaysHours(endMs - now);
      } else {
        state = "ended";
      }
    } else if (Number.isFinite(startMs) && !hasEnd) {
      if (now < startMs) {
        state = "upcoming";
        remaining = splitRemainingDaysHours(startMs - now);
      } else {
        state = "active";
      }
    }
    return {
      ...p,
      startMs,
      endMs,
      ongoing,
      state,
      remaining,
    };
  });

  const activePhase = computedPhases.find((p) => p.state === "active") || null;
  const firstPhase = computedPhases[0] || null;
  const allEnded = computedPhases.length > 0 && computedPhases.every((p) => p.state === "ended");
  const beforeAll = !activePhase && !allEnded && firstPhase && firstPhase.state === "upcoming";

  return {
    nowMs: now,
    phases: computedPhases,
    activePhase,
    beforeAll: Boolean(beforeAll),
    allEnded,
  };
}

export function computeStarInvitationalSnapshot(
  nowMs = Date.now(),
  timeline = SEASON_SCHEDULE_TIMELINE,
  delayDays = STAR_INVITATIONAL_DELAY_DAYS
) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const phase1StartMs =
    timeline && timeline.phase1 && timeline.phase1.startAt
      ? Date.parse(timeline.phase1.startAt)
      : NaN;
  const days = Number.isFinite(Number(delayDays)) ? Math.max(0, Math.round(Number(delayDays))) : 60;
  const startAtMs = Number.isFinite(phase1StartMs) ? phase1StartMs + days * 24 * MS_PER_HOUR : NaN;
  const reached = Number.isFinite(startAtMs) ? now >= startAtMs : false;
  const remaining =
    Number.isFinite(startAtMs) && !reached
      ? splitRemainingDaysHours(startAtMs - now)
      : { totalHours: 0, days: 0, hours: 0 };
  return {
    daysFromStart: days,
    startAtMs,
    dateMmDd: Number.isFinite(startAtMs) ? formatUtc8MonthDay(startAtMs) : "",
    isoDate: Number.isFinite(startAtMs) ? formatUtc8IsoDate(startAtMs) : "",
    reached,
    remaining,
  };
}

export const REGISTRATION_RULES_SUMMARY = Object.freeze(ZH.leaderboard.registrationRules);
export const SEASON_PHASES = Object.freeze(ZH.seasonPhases);
export const TAS_FILTERS = Object.freeze(ZH.tasFilters);
export const ALL_TIME_TRIAL_BOARDS = Object.freeze(ZH.timeTrialBoards);
export const ALL_BATTLE_BOARDS = Object.freeze(ZH.battleBoards);
export const TIME_TRIAL_BOARDS = Object.freeze(filterVisiblePortalBoards(ZH.timeTrialBoards));
export const BATTLE_BOARDS = Object.freeze(filterVisiblePortalBoards(ZH.battleBoards));
export const TIER_LADDER = Object.freeze(ZH.tiers);
export const HOME_HIGHLIGHTS = Object.freeze(ZH.home.highlights);
export const CORE_RULES_GROUPS = Object.freeze(ZH.rules.coreRules);
export const ALL_RULES_EVENTS = Object.freeze(ZH.rules.events);
export const RULES_EVENTS = Object.freeze(filterVisiblePortalBoards(ZH.rules.events));
export const CLASSIC_SPEED_TRACKS = Object.freeze(ZH.rules.classicTracks);
export const HARD_SPEED_TRACKS = Object.freeze(ZH.rules.hardTracks);
export const POPULAR_SPEED_TRACKS = Object.freeze(ZH.rules.popularTracks);

export function buildQuickstartAiPrompt(siteConfig = SITE_CONFIG, locale = "zh") {
  const cfg = siteConfig || SITE_CONFIG;
  const bundle = getLocaleBundle(locale);
  return bundle.quickstart.buildAiPrompt(cfg);
}

export const QUICKSTART_ENGINE_SPEED_CALLOUT = Object.freeze(ZH.quickstart.engineSpeedCallout);
export const KARTSIM_MIGRATION_NOTE = Object.freeze(ZH.quickstart.migration);
export const MODEL_LIMIT_ROWS = Object.freeze(ZH.quickstart.modelLimitRows);
export const STARTER_TEMPLATES = Object.freeze(ZH.quickstart.starterTemplates);
export const SECURITY_GUARANTEES = Object.freeze(ZH.security.guarantees);
export const SECURITY_VERIFY_STEPS = Object.freeze(ZH.security.verifySteps);
export const SECURITY_ASYNC_BATTLE_NOTE = Object.freeze(ZH.security.asyncNote);
export const ENGINE_CARDS = Object.freeze(ZH.engine.cards);
export const ENGINE_KSVX_HERO = Object.freeze(ZH.engine.ksvxHero);
