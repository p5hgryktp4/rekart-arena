#!/usr/bin/env node
/**
 * ReKart Arena — Weekly Random 3-Track Selector & Archive (`rekart-arena-weekly-tracks/v1`).
 *
 * Deterministically selects 3 normal speed tracks per UTC+8 calendar week
 * (Monday 00:00:00+08:00 -> Sunday 23:59:59+08:00) without replacement across
 * all normal speed tracks (excluding featured `village_R01`). Once fewer than
 * 3 unused tracks remain in the current rotation cycle, starts a fresh cycle.
 *
 * Designed to run unattended inside `.github/workflows/weekly-tracks.yml` every
 * Monday at 00:00 UTC+8 (`0 16 * * 0` UTC), updating `arena/registry/weekly-tracks.json`
 * as the single source of truth for both the static portal and API gateway.
 *
 * Zero external npm dependencies (pure Node.js built-ins).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WEEKLY_TRACKS_SCHEMA = "rekart-arena-weekly-tracks/v1";
export const WEEKLY_TRACK_COUNT = 3;
export const WEEKLY_COMPUTE_POINTS = 2;

const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TRACK_POOLS_PATH = path.resolve(__dirname, "..", "byoa", "track-pools.json");
export const DEFAULT_WEEKLY_TRACKS_PATH = path.join(__dirname, "weekly-tracks.json");

function formatUtc8Iso(epochMs) {
  const d = new Date(Number(epochMs) + UTC8_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${y}-${m}-${day}T${hh}:${mm}:${ss}+08:00`;
}

/**
 * Compute ISO-8601 week ID (`YYYY-Www`) and exact `[startsAt, endsAt)` boundaries
 * in UTC+8 (Monday 00:00+08:00 -> next Monday 00:00+08:00).
 */
export function resolveUtc8WeekWindow(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const shifted = new Date(ts + UTC8_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const day = shifted.getUTCDate();

  // Midnight UTC+8 of the current calendar day (expressed in UTC epoch ms)
  const dayStartUtc8AsUtc = Date.UTC(y, m, day);
  const dowSun0 = new Date(dayStartUtc8AsUtc).getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMonday = (dowSun0 + 6) % 7;
  const mondayUtc8AsUtc = dayStartUtc8AsUtc - daysSinceMonday * DAY_MS;
  const nextMondayUtc8AsUtc = mondayUtc8AsUtc + 7 * DAY_MS;

  // ISO week number: Thursday of the week determines ISO year
  const thursdayAsUtc = mondayUtc8AsUtc + 3 * DAY_MS;
  const thursdayDate = new Date(thursdayAsUtc);
  const isoYear = thursdayDate.getUTCFullYear();
  const jan4AsUtc = Date.UTC(isoYear, 0, 4);
  const jan4Dow = (new Date(jan4AsUtc).getUTCDay() + 6) % 7;
  const week1MondayAsUtc = jan4AsUtc - jan4Dow * DAY_MS;
  const weekNum = Math.floor((mondayUtc8AsUtc - week1MondayAsUtc) / (7 * DAY_MS)) + 1;

  const startsAtMs = mondayUtc8AsUtc - UTC8_OFFSET_MS;
  const endsAtMs = nextMondayUtc8AsUtc - UTC8_OFFSET_MS;
  const weekId = `${isoYear}-W${String(weekNum).padStart(2, "0")}`;

  return {
    weekId,
    startsAtMs,
    endsAtMs,
    startsAt: formatUtc8Iso(startsAtMs),
    endsAt: formatUtc8Iso(endsAtMs),
  };
}

/**
 * Deterministically score and pick `count` distinct tracks from `candidates`
 * using `sha256("rekart-arena-weekly-tracks/v1:" + weekId + ":" + cycle + ":" + trackId)`.
 */
export function pickDeterministicWeeklyTracks(
  candidates,
  { weekId, cycle = 1, count = WEEKLY_TRACK_COUNT } = {}
) {
  if (!Array.isArray(candidates) || candidates.length < count) {
    throw new Error(
      `weekly-tracks: need at least ${count} candidate tracks (got ${Array.isArray(candidates) ? candidates.length : 0})`
    );
  }
  const scored = candidates.map((trackId) => {
    const id = String(trackId);
    const digest = crypto
      .createHash("sha256")
      .update(`${WEEKLY_TRACKS_SCHEMA}:${weekId}:cycle-${cycle}:${id}`, "utf8")
      .digest("hex");
    return { id, digest };
  });
  scored.sort((a, b) => (a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : a.id.localeCompare(b.id)));
  return scored.slice(0, count).map((s) => s.id);
}

/**
 * Advance (or initialize) the weekly random 3-track document for `nowMs`.
 * Idempotent: if `existingDoc.currentWeek.weekId` already equals the current UTC+8 week,
 * returns `{ changed: false, doc: existingDoc }`.
 */
export function advanceWeeklyTracksDoc({
  existingDoc = null,
  trackPoolsDoc,
  nowMs = Date.now(),
  count = WEEKLY_TRACK_COUNT,
  excludeFeaturedSingle = true,
} = {}) {
  if (!trackPoolsDoc || !trackPoolsDoc.allNormalRaceTracks || !Array.isArray(trackPoolsDoc.allNormalRaceTracks.tracks)) {
    throw new Error("weekly-tracks: valid track-pools.json with allNormalRaceTracks.tracks is required");
  }
  const win = resolveUtc8WeekWindow(nowMs);
  const featuredId = trackPoolsDoc.singleTrack && trackPoolsDoc.singleTrack.id ? trackPoolsDoc.singleTrack.id : "village_R01";
  const detailById = new Map(
    (trackPoolsDoc.allNormalRaceTracks.details || []).map((d) => [d.id, d])
  );
  const fullPool = trackPoolsDoc.allNormalRaceTracks.tracks.filter(
    (id) => !excludeFeaturedSingle || id !== featuredId
  );
  const fullPoolSet = new Set(fullPool);

  if (existingDoc && existingDoc.currentWeek && existingDoc.currentWeek.weekId === win.weekId) {
    return { changed: false, doc: existingDoc };
  }

  const prevHistory = existingDoc && Array.isArray(existingDoc.history) ? existingDoc.history.slice() : [];
  if (existingDoc && existingDoc.currentWeek && existingDoc.currentWeek.weekId) {
    const alreadyArchived = prevHistory.some((h) => h && h.weekId === existingDoc.currentWeek.weekId);
    if (!alreadyArchived) {
      prevHistory.unshift({
        weekId: existingDoc.currentWeek.weekId,
        cycle: existingDoc.currentWeek.cycle || 1,
        startsAt: existingDoc.currentWeek.startsAt,
        endsAt: existingDoc.currentWeek.endsAt,
        tracks: existingDoc.currentWeek.tracks,
      });
    }
  }

  let cycle = Number.isInteger(existingDoc && existingDoc.cycle) && existingDoc.cycle >= 1 ? existingDoc.cycle : 1;
  let usedSet = new Set(
    (existingDoc && Array.isArray(existingDoc.usedTrackIds) ? existingDoc.usedTrackIds : []).filter((id) =>
      fullPoolSet.has(id)
    )
  );

  let remaining = fullPool.filter((id) => !usedSet.has(id));
  if (remaining.length < count) {
    cycle += 1;
    usedSet = new Set();
    remaining = fullPool.slice();
  }

  const chosenIds = pickDeterministicWeeklyTracks(remaining, {
    weekId: win.weekId,
    cycle,
    count,
  });
  for (const id of chosenIds) usedSet.add(id);

  const chosenDetails = chosenIds.map((id) => {
    const d = detailById.get(id);
    if (!d) return { id, theme: id.split("_")[0].toLowerCase(), difficulty: 3, laps: 2, names: { zh: id, ko: id, en: id } };
    return {
      id: d.id,
      theme: d.theme,
      difficulty: d.difficulty,
      laps: d.laps,
      names: { ...d.names },
      sha256: d.sha256,
    };
  });

  const doc = {
    schema: WEEKLY_TRACKS_SCHEMA,
    timezone: "UTC+8",
    scheduleCronUtc: "0 16 * * 0",
    tracksPerWeek: count,
    computePoints: WEEKLY_COMPUTE_POINTS,
    poolSize: fullPool.length,
    excludedFeaturedTrack: excludeFeaturedSingle ? featuredId : null,
    cycle,
    updatedAt: formatUtc8Iso(nowMs),
    currentWeek: {
      weekId: win.weekId,
      cycle,
      startsAt: win.startsAt,
      endsAt: win.endsAt,
      tracks: chosenIds,
      details: chosenDetails,
    },
    remainingInCycle: fullPool.length - usedSet.size,
    usedTrackIds: Array.from(usedSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    history: prevHistory.slice(0, 52),
  };

  return { changed: true, doc };
}

function parseArgs(argv) {
  const out = {
    advance: false,
    now: null,
    outPath: DEFAULT_WEEKLY_TRACKS_PATH,
    trackPoolsPath: DEFAULT_TRACK_POOLS_PATH,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--advance") out.advance = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--now" && argv[i + 1]) out.now = argv[++i];
    else if (arg === "--out" && argv[i + 1]) out.outPath = path.resolve(argv[++i]);
    else if (arg === "--track-pools" && argv[i + 1]) out.trackPoolsPath = path.resolve(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node arena/registry/weekly-tracks.mjs [--advance] [--now <ISO-8601>] [--out <file>] [--json]"
      );
      process.exit(0);
    }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const nowMs = args.now ? Date.parse(args.now) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid --now timestamp: "${args.now}"`);
  }
  const trackPoolsDoc = JSON.parse(fs.readFileSync(args.trackPoolsPath, "utf8"));
  const existingDoc = fs.existsSync(args.outPath)
    ? JSON.parse(fs.readFileSync(args.outPath, "utf8"))
    : null;
  const res = advanceWeeklyTracksDoc({ existingDoc, trackPoolsDoc, nowMs });

  if (args.advance || !existingDoc) {
    fs.mkdirSync(path.dirname(args.outPath), { recursive: true });
    fs.writeFileSync(args.outPath, JSON.stringify(res.doc, null, 2) + "\n", "utf8");
  }

  if (args.json) {
    console.log(JSON.stringify({ ok: true, changed: res.changed, outPath: args.outPath, currentWeek: res.doc.currentWeek }, null, 2));
  } else {
    console.log(
      `weekly-tracks ${res.changed ? "UPDATED" : "UNCHANGED"} week=${res.doc.currentWeek.weekId} tracks=${res.doc.currentWeek.tracks.join(",")} remaining=${res.doc.remainingInCycle}/${res.doc.poolSize}`
    );
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main();
}
