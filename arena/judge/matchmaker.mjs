/*
 * ReKart Arena — 8-AI Battle Matchmaker, Symmetric Grid Rotation & Plackett-Luce Rating.
 *
 * Implements `D-REKART-ARENA-V2` + `D-REKART-ARENA-KARTSIM-ENGINE`:
 *   - Symmetric 1..8 grid-slot rotation (balanced Latin-square schedule so every
 *     competitor starts equally in every grid slot across a rotation cycle).
 *   - Daily 4-round full-pool 8-car battle cadence (`DAILY_BATTLE_ROUNDS = 4`,
 *     `planDailyBattleSchedule`), run consecutively inside the daily 20:00 UTC+8 batch,
 *     where teams may update their active battle model anytime before the next daily batch.
 *   - Staggered Z-up start-grid pose generation for up to 8 simultaneous cars.
 *   - Multi-player Plackett-Luce / Elo rating update (zero-sum, rank-monotonic,
 *     upset-aware, DNF tie-safe).
 *   - Strict engine leaderboard isolation via `assertSameEngineLeaderboard`.
 *
 * Zero external dependencies; uses read-only `arena-engine-adapter.js` contracts.
 */

import {
  assertSameEngineLeaderboard,
  assertSupportedArenaEngineId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { assignLeaderboardTiers } from "./tiers.mjs";

export const MAX_BATTLE_SLOTS = 8;
export const MAX_ACTIVE_BATTLE_POOL = 32;
export const RELEGATION_ZONE_SIZE = 8;
export const MAX_DAILY_CHALLENGERS = 8;
export const DAILY_BATTLE_ROUNDS = 4;
export const DAILY_BATTLE_BATCH_HOUR_UTC8 = 20;
export const DAILY_BATTLE_BATCH_UTC_HOUR = (DAILY_BATTLE_BATCH_HOUR_UTC8 - 8 + 24) % 24; // 12:00 UTC === 20:00 UTC+8
export const DAILY_BATTLE_SCHEDULE_SCHEMA = "rekart-arena-daily-battle-schedule/v1";
export const ELIMINATION_TOURNAMENT_SCHEMA = "rekart-arena-elimination-tournament/v1";
export const PROMOTION_GAUNTLET_SCHEMA = "rekart-arena-promotion-gauntlet/v1";
export const DEFAULT_INITIAL_RATING = 1500;
export const DEFAULT_INITIAL_SIGMA = 160;
export const DEFAULT_PLACKETT_LUCE_K = 24;
export const DEFAULT_ELO_SCALE = 400 / Math.LN10;

/**
 * Generate symmetric grid-slot rotations for `2..8` racers.
 *
 * When `roundCount === racers.length` (default, e.g. 8 rounds for 8 racers),
 * every racer occupies every grid slot `0..N-1` (grid positions `1..N`)
 * **exactly once** (perfectly balanced Latin-square schedule).
 */
export function buildSymmetricGridRotations(racers, { roundCount = null } = {}) {
  if (!Array.isArray(racers) || racers.length < 2 || racers.length > MAX_BATTLE_SLOTS) {
    throw new Error(`matchmaker: expected 2..${MAX_BATTLE_SLOTS} racers (got ${Array.isArray(racers) ? racers.length : 0})`);
  }
  const n = racers.length;
  const rounds = Number.isInteger(roundCount) && roundCount > 0 ? roundCount : n;
  const schedule = [];

  for (let r = 0; r < rounds; r += 1) {
    const slots = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const slotIndex = (i + r) % n;
      slots[slotIndex] = {
        slotIndex,
        gridNumber: slotIndex + 1,
        racer: racers[i],
      };
    }
    schedule.push({
      roundIndex: r,
      slots,
    });
  }
  return schedule;
}

function roundMixOffset(rowIdx, roundIdx, matchCount) {
  if (roundIdx === 0) return 0;
  if (roundIdx === 1) return rowIdx;
  if (roundIdx === 2) return Math.floor(rowIdx / 2);
  if (roundIdx === 3) return Math.floor(rowIdx / 4);
  if (roundIdx === 4) return rowIdx + Math.floor(rowIdx / 2);
  if (roundIdx === 5) return rowIdx + Math.floor(rowIdx / 4);
  const stride = (roundIdx % Math.max(1, matchCount - 1)) + 1;
  return rowIdx * stride + Math.floor(rowIdx / (1 << (roundIdx % 4)));
}

/**
 * Interleave front-row (`0..3`) and back-row (`4..k-1`, `-4.2 m`) plus left/right
 * start lanes across consecutive rounds when a table has `5..8` cars so a 4-round
 * batch balances front/back starts (`2 front + 2 back` for all 8 cars when `k = 8`).
 */
function rotationStrideOffset(effectiveRound, k) {
  if (k <= 4) return effectiveRound % k;
  if (k === 8) {
    const pattern8 = [0, 5, 2, 7, 4, 1, 6, 3];
    return pattern8[effectiveRound % 8];
  }
  const step = Math.max(2, Math.ceil(k / 2));
  return (effectiveRound * step + Math.floor(effectiveRound / 2)) % k;
}

/**
 * Resolve the effective number of battle rounds to execute in a single daily batch:
 *   1. Never run the same track more than once per batch (`effectiveRounds <= trackCount`):
 *      single-track boards (`battle_single`, `trackCount = 1`) strictly run `1` round per batch;
 *      multi-track boards (`12 / 19 / 22` tracks) run up to `requestedRounds` (`4`) distinct tracks.
 *   2. For small rosters (`entrantCount = 2` or `3`), cap rounds at `entrantCount` so 2 players
 *      never over-play 4 rounds (`<= 2` symmetric rounds) and 3 players play `<= 3` symmetric
 *      Latin-square rounds (`[1, 1, 1]` grid balance without `[2, 1, 1]` bias).
 */
export function resolveEffectiveBattleRounds({
  entrantCount,
  trackCount,
  requestedRounds = DAILY_BATTLE_ROUNDS,
} = {}) {
  const n = Math.max(1, Math.trunc(Number(entrantCount) || 1));
  const t = Math.max(1, Math.trunc(Number(trackCount) || 1));
  const req = Math.max(1, Math.min(64, Math.trunc(Number(requestedRounds) || DAILY_BATTLE_ROUNDS)));
  const trackCapped = Math.min(req, t);
  if (n === 2 || n === 3) {
    return Math.min(trackCapped, n);
  }
  return trackCapped;
}

/**
 * Compute deterministic cross-batch grid-rotation (`startRoundOffset`) and track-pool
 * advancement (`trackOffset`) offsets from the number of completed batches on a board,
 * ensuring single-round boards rotate grid slots across days and multi-track boards
 * cycle through every track in `12 / 19 / 22`-track pools instead of repeating `0..3`.
 */
export function resolveBattleBatchRotationOffsets({
  completedBatchesCount = 0,
  trackCount = 1,
  effectiveRounds = 1,
} = {}) {
  const batches = Math.max(0, Math.trunc(Number(completedBatchesCount) || 0));
  const tCount = Math.max(1, Math.trunc(Number(trackCount) || 1));
  const rounds = Math.max(1, Math.trunc(Number(effectiveRounds) || 1));
  const cumulativeRounds = batches * rounds;
  return {
    startRoundOffset: cumulativeRounds,
    trackOffset: tCount > 1 ? cumulativeRounds % tCount : 0,
  };
}

/**
 * Plan the daily full-pool 8-car battle schedule (default: `DAILY_BATTLE_ROUNDS = 4`
 * rounds per day, run consecutively inside the daily 24-hour batch window at 20:00 UTC+8)
 * with balanced match partitioning, opponent mixing, and symmetric 1..8 start grid-slot
 * rotation across all currently active battle models.
 *
 * Teams may update their single active battle model anytime (costing 5 compute points);
 * re-planning from the updated active pool includes the new submission starting from
 * the next scheduled 20:00 UTC+8 daily batch (or next round if re-planned mid-batch).
 */
export function planDailyBattleSchedule(
  activeTeamEntries,
  {
    roundsPerDay = DAILY_BATTLE_ROUNDS,
    slotsPerMatch = MAX_BATTLE_SLOTS,
    dayKey = null,
    startRoundOffset = 0,
    batchHourUtc8 = DAILY_BATTLE_BATCH_HOUR_UTC8,
  } = {}
) {
  if (!Array.isArray(activeTeamEntries) || activeTeamEntries.length < 2) {
    throw new Error(
      `matchmaker: planDailyBattleSchedule requires at least 2 active team entries (got ${Array.isArray(activeTeamEntries) ? activeTeamEntries.length : 0})`
    );
  }
  const cleanRounds = Math.trunc(Number(roundsPerDay));
  if (!Number.isFinite(cleanRounds) || cleanRounds < 1) {
    throw new Error("matchmaker: roundsPerDay must be a positive integer");
  }
  const cleanSlots = Math.trunc(Number(slotsPerMatch));
  if (!Number.isFinite(cleanSlots) || cleanSlots < 2 || cleanSlots > MAX_BATTLE_SLOTS) {
    throw new Error(`matchmaker: slotsPerMatch must be an integer in 2..${MAX_BATTLE_SLOTS}`);
  }
  const cleanOffset = Math.trunc(Number(startRoundOffset));
  if (!Number.isFinite(cleanOffset) || cleanOffset < 0) {
    throw new Error("matchmaker: startRoundOffset must be a non-negative integer");
  }
  if (
    typeof batchHourUtc8 !== "number" ||
    !Number.isInteger(batchHourUtc8) ||
    batchHourUtc8 < 0 ||
    batchHourUtc8 > 23
  ) {
    throw new Error("matchmaker: batchHourUtc8 must be an integer in 0..23");
  }
  const cleanBatchHourUtc8 = batchHourUtc8 === 0 ? 0 : batchHourUtc8;
  const scheduledUtcHour = (cleanBatchHourUtc8 - 8 + 24) % 24;
  const batchTimeUtc8 = `${String(cleanBatchHourUtc8).padStart(2, "0")}:00`;

  let resolvedEngineId = null;
  const seenTeams = new Set();
  const normalizedEntries = activeTeamEntries.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || typeof raw.teamId !== "string" || !raw.teamId.trim()) {
      throw new Error(`matchmaker: activeTeamEntries[${idx}] missing valid teamId`);
    }
    const teamId = raw.teamId.trim();
    if (seenTeams.has(teamId)) {
      const err = new Error(
        `matchmaker: duplicate active battle entry for team "${teamId}" (strictly 1 active model per team)`
      );
      err.code = "DUPLICATE_ACTIVE_TEAM";
      throw err;
    }
    seenTeams.add(teamId);

    if (raw.engineId !== undefined && raw.engineId !== null) {
      if (!resolvedEngineId) {
        assertSupportedArenaEngineId(raw.engineId);
        resolvedEngineId = raw.engineId;
      } else {
        assertSameEngineLeaderboard({ engineId: resolvedEngineId }, { engineId: raw.engineId });
      }
    }

    return {
      ...raw,
      teamId,
      submissionId:
        raw.submissionId !== undefined && raw.submissionId !== null
          ? String(raw.submissionId)
          : null,
    };
  });

  const n = normalizedEntries.length;
  const matchCount = Math.ceil(n / cleanSlots);
  const baseSize = Math.floor(n / matchCount);
  const remainder = n % matchCount;
  if (baseSize < 2) {
    throw new Error(
      `matchmaker: cannot form balanced >=2-car matches for ${n} active teams with slotsPerMatch=${cleanSlots}`
    );
  }
  const maxMatchSize = remainder > 0 ? baseSize + 1 : baseSize;

  const teamSlotCounts = new Map(
    normalizedEntries.map((e) => [e.teamId, new Array(maxMatchSize).fill(0)])
  );
  const teamBackRowCounts = new Map(normalizedEntries.map((e) => [e.teamId, 0]));
  const teamRightHalfCounts = new Map(normalizedEntries.map((e) => [e.teamId, 0]));
  const teamAppearances = new Map(normalizedEntries.map((e) => [e.teamId, 0]));
  const cleanDayKey = dayKey !== null && dayKey !== undefined ? String(dayKey).trim() || null : null;

  const rounds = [];
  for (let r = 0; r < cleanRounds; r += 1) {
    const effectiveRound = cleanOffset + r;
    let buckets;
    if (matchCount === 1) {
      buckets = [normalizedEntries.slice()];
    } else {
      buckets = Array.from({ length: matchCount }, () => []);
      for (let q = 0; q < baseSize; q += 1) {
        const offset = roundMixOffset(q, effectiveRound, matchCount);
        for (let rem = 0; rem < matchCount; rem += 1) {
          const bucketIdx = (rem + offset) % matchCount;
          buckets[bucketIdx].push(normalizedEntries[q * matchCount + rem]);
        }
      }
      for (let rem = 0; rem < remainder; rem += 1) {
        const bucketIdx = (rem + effectiveRound) % remainder;
        buckets[bucketIdx].push(normalizedEntries[baseSize * matchCount + rem]);
      }
    }

    const matches = buckets.map((bucket, matchIdx) => {
      const k = bucket.length;
      const baseShift = rotationStrideOffset(effectiveRound, k);
      let bestShift = baseShift;
      let bestCost = [Infinity, Infinity, Infinity, Infinity, Infinity];

      for (let delta = 0; delta < k; delta += 1) {
        const shift = (baseShift + delta) % k;
        let maxAfter = 0;
        let sqSum = 0;
        let maxBackAfter = 0;
        let backSqSum = 0;
        let rightSqSum = 0;
        for (let pos = 0; pos < k; pos += 1) {
          const slotIdx = (pos + shift) % k;
          const tid = bucket[pos].teamId;
          const after = teamSlotCounts.get(tid)[slotIdx] + 1;
          if (after > maxAfter) maxAfter = after;
          sqSum += after * after;
          const backAfter = teamBackRowCounts.get(tid) + (slotIdx >= 4 ? 1 : 0);
          if (backAfter > maxBackAfter) maxBackAfter = backAfter;
          backSqSum += backAfter * backAfter;
          const rightAfter = teamRightHalfCounts.get(tid) + ((slotIdx % 4) >= 2 ? 1 : 0);
          rightSqSum += rightAfter * rightAfter;
        }
        const candidateCost = [maxAfter, sqSum, maxBackAfter, backSqSum, rightSqSum];
        for (let cIdx = 0; cIdx < candidateCost.length; cIdx += 1) {
          if (candidateCost[cIdx] < bestCost[cIdx]) {
            bestCost = candidateCost;
            bestShift = shift;
            break;
          }
          if (candidateCost[cIdx] > bestCost[cIdx]) {
            break;
          }
        }
      }

      const slots = new Array(k);
      for (let pos = 0; pos < k; pos += 1) {
        const slotIndex = (pos + bestShift) % k;
        const entry = bucket[pos];
        teamSlotCounts.get(entry.teamId)[slotIndex] += 1;
        if (slotIndex >= 4) {
          teamBackRowCounts.set(entry.teamId, teamBackRowCounts.get(entry.teamId) + 1);
        }
        if ((slotIndex % 4) >= 2) {
          teamRightHalfCounts.set(entry.teamId, teamRightHalfCounts.get(entry.teamId) + 1);
        }
        teamAppearances.set(entry.teamId, teamAppearances.get(entry.teamId) + 1);
        slots[slotIndex] = {
          slotIndex,
          gridNumber: slotIndex + 1,
          teamId: entry.teamId,
          submissionId: entry.submissionId,
          entry: { ...entry },
        };
      }

      return {
        matchIndex: matchIdx,
        matchId: cleanDayKey
          ? `${cleanDayKey}_r${r + 1}_m${matchIdx + 1}`
          : `r${r + 1}_m${matchIdx + 1}`,
        slots,
      };
    });

    rounds.push({
      roundIndex: r,
      roundNumber: r + 1,
      scheduledUtcHour,
      scheduledUtc8Hour: cleanBatchHourUtc8,
      batchTimeUtc8,
      matches,
    });
  }

  const slotBalanceByTeam = {};
  for (const entry of normalizedEntries) {
    const counts = teamSlotCounts.get(entry.teamId).slice();
    const appearances = teamAppearances.get(entry.teamId);
    const backRowStarts = teamBackRowCounts.get(entry.teamId);
    slotBalanceByTeam[entry.teamId] = {
      appearances,
      slotCounts: counts,
      distinctSlotsUsed: counts.filter((c) => c > 0).length,
      frontRowStarts: appearances - backRowStarts,
      backRowStarts,
      submissionId: entry.submissionId,
    };
  }

  return {
    schema: DAILY_BATTLE_SCHEDULE_SCHEMA,
    dayKey: cleanDayKey,
    batchTimeUtc8,
    engineId: resolvedEngineId,
    roundsPerDay: cleanRounds,
    slotsPerMatch: cleanSlots,
    activeTeamCount: n,
    matchesPerRound: matchCount,
    totalMatches: cleanRounds * matchCount,
    rounds,
    slotBalanceByTeam,
  };
}

/**
 * Compute staggered Z-up start-grid poses for `slotCount` (1..8) racers
 * anchored at `baseStartPose`. Rows of 4 across (matching standard 2x4 grid)
 * or configurable `columnsPerRow`.
 */
export function generateBattleStartGrid(
  baseStartPose,
  slotCount = MAX_BATTLE_SLOTS,
  { columnsPerRow = 4, lateralSpacing = 2.6, longitudinalSpacing = 4.2 } = {}
) {
  if (!baseStartPose || !Array.isArray(baseStartPose.position)) {
    throw new Error("matchmaker: baseStartPose with valid position is required");
  }
  const count = Math.max(1, Math.min(MAX_BATTLE_SLOTS, Math.trunc(Number(slotCount) || 1)));
  const cols = Math.max(1, Math.min(count, Math.trunc(Number(columnsPerRow) || 4)));
  const basePos = baseStartPose.position;
  const right = Array.isArray(baseStartPose.right) ? baseStartPose.right : [1, 0, 0];
  const forward = Array.isArray(baseStartPose.forward) ? baseStartPose.forward : [0, -1, 0];
  const up = Array.isArray(baseStartPose.up) ? baseStartPose.up : [0, 0, 1];
  const orientation = Array.isArray(baseStartPose.orientation) ? baseStartPose.orientation.slice() : [1, 0, 0, 0];

  const poses = [];
  for (let slot = 0; slot < count; slot += 1) {
    const row = Math.floor(slot / cols);
    const col = slot % cols;
    const colsInRow = Math.min(cols, count - row * cols);
    const latOffset = (col - (colsInRow - 1) * 0.5) * lateralSpacing;
    const backOffset = row * longitudinalSpacing;
    const position = [
      Number((basePos[0] + right[0] * latOffset - forward[0] * backOffset).toFixed(6)),
      Number((basePos[1] + right[1] * latOffset - forward[1] * backOffset).toFixed(6)),
      Number((basePos[2] + right[2] * latOffset - forward[2] * backOffset).toFixed(6)),
    ];
    poses.push({
      ...baseStartPose,
      slotIndex: slot,
      position,
      orientation: orientation.slice(),
      right: right.slice(),
      forward: forward.slice(),
      up: up.slice(),
      velocity: [0, 0, 0],
      ...(Array.isArray(baseStartPose.bodyToWorld) ? { bodyToWorld: baseStartPose.bodyToWorld.slice() } : {}),
    });
  }
  return poses;
}

/**
 * Multi-player Plackett-Luce rating update (generalized multi-player Elo).
 *
 * Properties:
 *   - Enforces strict engine isolation (`assertSameEngineLeaderboard`) when entries
 *     carry `engineId`.
 *   - Zero-sum across all participants (`sum(delta) === 0`).
 *   - Strictly rank-monotonic for equal initial ratings.
 *   - Upset-aware (beating higher-rated opponents yields larger positive delta).
 *   - DNF tie handling: cars sharing the same rank split the tied rank gradient
 *     symmetrically.
 *
 * Input `entries`: array of `{ teamId, rank, rating?, engineId?, dnf? }` sorted or unsorted.
 */
export function updatePlackettLuceRatings(
  entries,
  {
    engineId = null,
    kFactor = DEFAULT_PLACKETT_LUCE_K,
    scale = DEFAULT_ELO_SCALE,
  } = {}
) {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw new Error("matchmaker: Plackett-Luce update requires at least 2 participants");
  }

  let resolvedEngineId = engineId;
  if (resolvedEngineId) {
    assertSupportedArenaEngineId(resolvedEngineId);
  }
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!e || typeof e.teamId !== "string" || !e.teamId.trim()) {
      throw new Error(`matchmaker: entry[${i}] missing valid teamId`);
    }
    if (e.engineId !== undefined) {
      if (!resolvedEngineId) {
        assertSupportedArenaEngineId(e.engineId);
        resolvedEngineId = e.engineId;
      } else {
        assertSameEngineLeaderboard({ engineId: resolvedEngineId }, { engineId: e.engineId });
      }
    }
  }

  // Sort by ascending rank (1 = winner), keeping deterministic tie order.
  const ordered = entries
    .map((e, idx) => ({
      teamId: e.teamId.trim(),
      rank: e.rank !== null && e.rank !== undefined && Number.isFinite(Number(e.rank)) ? Number(e.rank) : idx + 1,
      dnf: Boolean(e.dnf),
      rating:
        e.rating !== null && e.rating !== undefined && Number.isFinite(Number(e.rating))
          ? Number(e.rating)
          : DEFAULT_INITIAL_RATING,
      sigma:
        e.sigma !== null && e.sigma !== undefined && Number.isFinite(Number(e.sigma))
          ? Number(e.sigma)
          : null,
      origIdx: idx,
    }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.origIdx - b.origIdx));

  const n = ordered.length;
  const maxRating = Math.max(...ordered.map((e) => e.rating));
  const strengths = ordered.map((e) => Math.exp((e.rating - maxRating) / scale));
  const gradients = new Float64Array(n);

  // Group tied ranks together so simultaneous DNFs or exact ties are treated symmetrically.
  let pos = 0;
  while (pos < n) {
    let end = pos + 1;
    while (end < n && ordered[end].rank === ordered[pos].rank) {
      end += 1;
    }
    // If all remaining players are tied for last place, no more ordering information remains.
    if (end >= n) break;

    const tieCount = end - pos;
    let suffixSum = 0;
    for (let j = pos; j < n; j += 1) {
      suffixSum += strengths[j];
    }

    // For a tied group of size `tieCount` occupying positions `pos..end-1` ahead of `end..n-1`,
    // distribute `tieCount` wins across the tied group against the remaining suffix set.
    for (let k = pos; k < end; k += 1) {
      gradients[k] += 1;
    }
    for (let j = pos; j < n; j += 1) {
      gradients[j] -= (tieCount * strengths[j]) / suffixSum;
    }

    pos = end;
  }

  // Scale step size cleanly for multi-player fields so 8-car battles stay well-calibrated.
  const stepScale = kFactor / Math.sqrt(n - 1);

  return ordered.map((e, i) => {
    const delta = gradients[i] * stepScale;
    const ratingAfter = e.rating + delta;
    const row = {
      teamId: e.teamId,
      ratingBefore: Number(e.rating.toFixed(4)),
      ratingAfter: Number(ratingAfter.toFixed(4)),
      delta: Number(delta.toFixed(4)),
    };
    if (e.sigma !== null) {
      row.sigmaBefore = Number(e.sigma.toFixed(4));
      row.sigmaAfter = Number(Math.max(40, e.sigma * 0.96).toFixed(4));
    }
    return row;
  });
}

/**
 * Partition `entries` into balanced `<= maxCarsPerHeat` (8-car) heats for one
 * elimination round using snake seeding (balances seeds across groups) plus
 * deterministic rotation offset.
 */
export function planEliminationHeats(
  entries,
  { maxCarsPerHeat = MAX_BATTLE_SLOTS, seedOffset = 0 } = {}
) {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw new Error(`matchmaker: elimination round requires >= 2 entries (got ${Array.isArray(entries) ? entries.length : 0})`);
  }
  const cap = Math.trunc(Number(maxCarsPerHeat));
  if (!Number.isFinite(cap) || cap < 2 || cap > MAX_BATTLE_SLOTS) {
    throw new Error(`matchmaker: maxCarsPerHeat must be in 2..${MAX_BATTLE_SLOTS}`);
  }
  const n = entries.length;
  const heatCount = Math.ceil(n / cap);
  const heats = Array.from({ length: heatCount }, (_, heatIndex) => ({
    heatIndex,
    entries: [],
  }));

  const shift = ((Math.trunc(Number(seedOffset) || 0) % n) + n) % n;
  const ordered = entries.map((_, i) => entries[(i + shift) % n]);

  // Snake-draft entries across heats so heat sizes differ by at most 1 and seeds stay balanced.
  for (let i = 0; i < n; i += 1) {
    const band = Math.floor(i / heatCount);
    const posInBand = i % heatCount;
    const heatIdx = band % 2 === 0 ? posInBand : heatCount - 1 - posInBand;
    heats[heatIdx].entries.push(ordered[i]);
  }

  // Compute how many cars advance per heat when this is not yet the final heat.
  let advanceTarget = n;
  if (heatCount > 1) {
    // Advance roughly half the field (at least 1 per heat, at least 2 total, and strictly fewer than n).
    const halfTarget = Math.max(heatCount, Math.min(n - 1, Math.ceil(n / 2)));
    advanceTarget = heatCount <= cap ? Math.max(heatCount, Math.min(cap, halfTarget)) : halfTarget;
  }

  const baseAdvance = heatCount > 1 ? Math.floor(advanceTarget / heatCount) : 0;
  const extraAdvance = heatCount > 1 ? advanceTarget % heatCount : 0;

  return heats.map((h, idx) => ({
    heatIndex: h.heatIndex,
    entries: h.entries,
    advanceCount:
      heatCount === 1
        ? h.entries.length
        : Math.min(h.entries.length - 1, baseAdvance + (idx < extraAdvance ? 1 : 0)),
  }));
}

/**
 * Execute a grouped multi-round elimination tournament whenever `entries.length > 8`
 * (single final heat when `entries.length <= 8`), honoring the 8-car per-track limit
 * and returning complete, duplicate-free standings for every participating model.
 *
 * `runHeatFn({ roundIndex, heatIndex, isFinal, entries })` must return an array of
 * `{ teamId, rank, dnf?, finishTimeMs? }` sorted by finish order (or rank-labeled).
 */
export async function runEliminationTournament(
  entries,
  runHeatFn,
  { maxCarsPerHeat = MAX_BATTLE_SLOTS, seedOffset = 0 } = {}
) {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw new Error("matchmaker: runEliminationTournament requires at least 2 entries");
  }
  if (typeof runHeatFn !== "function") {
    throw new Error("matchmaker: runEliminationTournament requires a runHeatFn callback");
  }

  const seen = new Set();
  let resolvedEngineId = null;
  let active = entries.map((e, idx) => {
    if (!e || typeof e !== "object" || typeof e.teamId !== "string" || !e.teamId.trim()) {
      throw new Error(`matchmaker: tournament entry[${idx}] missing valid teamId`);
    }
    const teamId = e.teamId.trim();
    if (seen.has(teamId)) {
      const err = new Error(`matchmaker: duplicate tournament teamId "${teamId}"`);
      err.code = "DUPLICATE_ACTIVE_TEAM";
      throw err;
    }
    seen.add(teamId);
    if (e.engineId !== undefined && e.engineId !== null) {
      if (!resolvedEngineId) {
        assertSupportedArenaEngineId(e.engineId);
        resolvedEngineId = e.engineId;
      } else {
        assertSameEngineLeaderboard({ engineId: resolvedEngineId }, { engineId: e.engineId });
      }
    }
    return { ...e, teamId };
  });

  const rounds = [];
  const eliminatedByRound = [];
  let roundIndex = 0;

  while (active.length > 0) {
    const plannedHeats = planEliminationHeats(active, {
      maxCarsPerHeat,
      seedOffset: seedOffset + roundIndex,
    });
    const isFinal = plannedHeats.length === 1;
    const roundRecord = {
      roundIndex,
      isFinal,
      entryCount: active.length,
      heatCount: plannedHeats.length,
      heats: [],
    };
    const nextRoundEntries = [];
    const roundEliminated = [];

    for (const heat of plannedHeats) {
      const rawResults = await runHeatFn({
        roundIndex,
        heatIndex: heat.heatIndex,
        isFinal,
        entries: heat.entries,
      });
      if (!Array.isArray(rawResults) || rawResults.length !== heat.entries.length) {
        throw new Error(
          `matchmaker: heat (${roundIndex},${heat.heatIndex}) expected ${heat.entries.length} results, got ${Array.isArray(rawResults) ? rawResults.length : 0}`
        );
      }
      const entryByTeam = new Map(heat.entries.map((e) => [e.teamId, e]));
      const orderedHeat = rawResults
        .map((r, i) => ({
          teamId: String(r.teamId || "").trim(),
          heatRank: Number.isFinite(Number(r.rank)) ? Number(r.rank) : i + 1,
          dnf: Boolean(r.dnf),
          finishTimeMs: Number.isFinite(Number(r.finishTimeMs)) ? Number(r.finishTimeMs) : null,
          origIdx: i,
        }))
        .sort((a, b) =>
          a.heatRank !== b.heatRank
            ? a.heatRank - b.heatRank
            : (a.finishTimeMs ?? Infinity) - (b.finishTimeMs ?? Infinity) || a.origIdx - b.origIdx
        );

      for (const row of orderedHeat) {
        if (!entryByTeam.has(row.teamId)) {
          throw new Error(`matchmaker: heat result contained unknown teamId "${row.teamId}"`);
        }
      }

      roundRecord.heats.push({
        heatIndex: heat.heatIndex,
        size: heat.entries.length,
        advanceCount: heat.advanceCount,
        results: orderedHeat.map(({ teamId, heatRank, dnf, finishTimeMs }) => ({
          teamId,
          heatRank,
          dnf,
          finishTimeMs,
        })),
      });

      if (isFinal) {
        roundEliminated.push(
          ...orderedHeat.map((r) => ({ ...r, heatIndex: heat.heatIndex, eliminatedInRound: roundIndex }))
        );
      } else {
        const advancing = orderedHeat.slice(0, heat.advanceCount);
        const dropped = orderedHeat.slice(heat.advanceCount);
        for (const a of advancing) {
          nextRoundEntries.push(entryByTeam.get(a.teamId));
        }
        for (const d of dropped) {
          roundEliminated.push({ ...d, heatIndex: heat.heatIndex, eliminatedInRound: roundIndex });
        }
      }
    }

    rounds.push(roundRecord);
    eliminatedByRound.push(roundEliminated);
    if (isFinal) break;
    active = nextRoundEntries;
    roundIndex += 1;
  }

  // Assemble full rankings: finalists first, then later-eliminated rounds ahead of earlier-eliminated rounds.
  const standings = [];
  for (let r = eliminatedByRound.length - 1; r >= 0; r -= 1) {
    const tier = [...eliminatedByRound[r]].sort((a, b) =>
      a.heatRank !== b.heatRank
        ? a.heatRank - b.heatRank
        : (a.finishTimeMs ?? Infinity) - (b.finishTimeMs ?? Infinity) || a.teamId.localeCompare(b.teamId)
    );
    for (const row of tier) {
      standings.push({
        rank: standings.length + 1,
        teamId: row.teamId,
        eliminatedInRound: row.eliminatedInRound,
        reachedFinal: row.eliminatedInRound === rounds.length - 1,
        heatRank: row.heatRank,
        dnf: row.dnf,
        finishTimeMs: row.finishTimeMs,
      });
    }
  }

  return {
    schema: ELIMINATION_TOURNAMENT_SCHEMA,
    maxCarsPerHeat,
    totalEntrants: entries.length,
    totalRounds: rounds.length,
    engineId: resolvedEngineId,
    rounds,
    standings,
  };
}

// ---------------------------------------------------------------------------
// 32-Slot Active Battle Pool · Free TT Qualifier · Promotion/Relegation Gauntlet
// ---------------------------------------------------------------------------

/**
 * Validate a newly submitted battle model's free Time Trial qualification run
 * on the target board's track pool (`village_R01` / 12-track classic / 19-track hard).
 * Every required track must finish with a finite positive `finishTimeMs` to qualify
 * as an active battle pool challenger (`qualified: true`); DNF rejects cleanly without
 * wasting 8-car battle compute.
 */
export function evaluateBattleQualifier({
  teamId,
  submissionId = null,
  ttRuns = [],
  requiredTracks = [],
} = {}) {
  const cleanTeamId = String(teamId || "").trim();
  if (!cleanTeamId) {
    throw new Error("matchmaker: evaluateBattleQualifier requires teamId");
  }
  const reqList = Array.isArray(requiredTracks) ? requiredTracks.map((t) => String(t).trim()).filter(Boolean) : [];
  const runByTrack = new Map();
  for (const r of Array.isArray(ttRuns) ? ttRuns : []) {
    if (!r || typeof r !== "object") continue;
    const tid = String(r.trackId || "").trim();
    if (!tid) continue;
    const prev = runByTrack.get(tid);
    const finished = Boolean(r.finished) && Number.isFinite(Number(r.finishTimeMs)) && Number(r.finishTimeMs) > 0;
    if (!prev || (finished && (!prev.finished || Number(r.finishTimeMs) < Number(prev.finishTimeMs)))) {
      runByTrack.set(tid, {
        trackId: tid,
        finished,
        finishTimeMs: finished ? Number(r.finishTimeMs) : null,
      });
    }
  }

  const checkTracks = reqList.length > 0 ? reqList : Array.from(runByTrack.keys());
  if (checkTracks.length === 0) {
    return {
      qualified: false,
      teamId: cleanTeamId,
      submissionId: submissionId ? String(submissionId) : null,
      totalTimeMs: null,
      finishedCount: 0,
      requiredCount: 0,
      failedTracks: [],
      reason: "no_tt_runs",
    };
  }

  let totalTimeMs = 0;
  let finishedCount = 0;
  const failedTracks = [];
  for (const tid of checkTracks) {
    const rec = runByTrack.get(tid);
    if (rec && rec.finished && Number.isFinite(rec.finishTimeMs) && rec.finishTimeMs > 0) {
      totalTimeMs += rec.finishTimeMs;
      finishedCount += 1;
    } else {
      failedTracks.push(tid);
    }
  }

  const qualified = failedTracks.length === 0 && finishedCount === checkTracks.length;
  return {
    qualified,
    teamId: cleanTeamId,
    submissionId: submissionId ? String(submissionId) : null,
    totalTimeMs: qualified ? Number(totalTimeMs.toFixed(3)) : null,
    finishedCount,
    requiredCount: checkTracks.length,
    failedTracks,
    reason: qualified ? "qualified" : "dnf_on_required_tracks",
  };
}

/**
 * Cap daily qualified challengers entering the promotion/relegation gauntlet by
 * their free Time Trial qualifier `totalTimeMs` (fastest first, at most `maxChallengers = 8`).
 */
export function selectDailyChallengers(
  qualifiedChallengers,
  { maxChallengers = MAX_DAILY_CHALLENGERS } = {}
) {
  const cap = Math.max(1, Math.min(MAX_BATTLE_SLOTS, Math.trunc(Number(maxChallengers) || MAX_DAILY_CHALLENGERS)));
  const seen = new Set();
  const valid = [];
  for (const raw of Array.isArray(qualifiedChallengers) ? qualifiedChallengers : []) {
    if (!raw || typeof raw !== "object" || raw.qualified === false) continue;
    const teamId = String(raw.teamId || "").trim();
    const ttMs = Number(raw.totalTimeMs ?? raw.qualifierTimeMs);
    if (!teamId || seen.has(teamId) || !Number.isFinite(ttMs) || ttMs <= 0) continue;
    seen.add(teamId);
    valid.push({ ...raw, teamId, qualifierTimeMs: ttMs });
  }
  valid.sort((a, b) =>
    a.qualifierTimeMs !== b.qualifierTimeMs
      ? a.qualifierTimeMs - b.qualifierTimeMs
      : a.teamId.localeCompare(b.teamId)
  );
  return {
    selected: valid.slice(0, cap),
    deferred: valid.slice(cap),
  };
}

/**
 * Replace an already-active team's battle model in-place inside the 32-slot pool
 * without stealing a challenger slot, widening Plackett-Luce uncertainty `sigma`
 * so the updated model re-rates rapidly over the next daily 4-round cycle.
 */
export function applyInPlaceModelUpdate(
  activePool,
  updatedEntry,
  { resetSigma = DEFAULT_INITIAL_SIGMA } = {}
) {
  if (!Array.isArray(activePool)) {
    throw new Error("matchmaker: applyInPlaceModelUpdate requires activePool array");
  }
  if (!updatedEntry || typeof updatedEntry.teamId !== "string" || !updatedEntry.teamId.trim()) {
    throw new Error("matchmaker: applyInPlaceModelUpdate requires updatedEntry.teamId");
  }
  const targetTeamId = updatedEntry.teamId.trim();
  const minSigma = Number.isFinite(Number(resetSigma)) && Number(resetSigma) > 0
    ? Number(resetSigma)
    : DEFAULT_INITIAL_SIGMA;

  let replaced = false;
  let previousSubmissionId = null;
  const nextPool = activePool.map((entry) => {
    if (entry && entry.teamId === targetTeamId) {
      replaced = true;
      previousSubmissionId = entry.submissionId || null;
      const prevSigma = Number.isFinite(Number(entry.sigma)) ? Number(entry.sigma) : 0;
      return {
        ...entry,
        ...updatedEntry,
        teamId: targetTeamId,
        rating: Number.isFinite(Number(entry.rating)) ? Number(entry.rating) : DEFAULT_INITIAL_RATING,
        sigma: Math.max(prevSigma, minSigma),
        status: "active",
      };
    }
    return { ...entry };
  });

  return {
    replaced,
    teamId: targetTeamId,
    previousSubmissionId,
    activePool: nextPool,
  };
}

function normalizeRatedPoolEntry(raw, idx) {
  if (!raw || typeof raw !== "object" || typeof raw.teamId !== "string" || !raw.teamId.trim()) {
    throw new Error(`matchmaker: entry[${idx}] missing valid teamId`);
  }
  return {
    ...raw,
    teamId: raw.teamId.trim(),
    rating: Number.isFinite(Number(raw.rating)) ? Number(raw.rating) : DEFAULT_INITIAL_RATING,
    sigma: Number.isFinite(Number(raw.sigma)) ? Number(raw.sigma) : DEFAULT_INITIAL_SIGMA,
  };
}

function scoreHeatOrder(entries, rawResults, roundIndex, heatIndex) {
  if (!Array.isArray(rawResults) || rawResults.length !== entries.length) {
    throw new Error(
      `matchmaker: gauntlet heat (${roundIndex},${heatIndex}) expected ${entries.length} results, got ${Array.isArray(rawResults) ? rawResults.length : 0}`
    );
  }
  const byTeam = new Map(entries.map((e) => [e.teamId, e]));
  const ordered = rawResults
    .map((r, i) => ({
      teamId: String(r.teamId || "").trim(),
      rank: Number.isFinite(Number(r.rank)) ? Number(r.rank) : i + 1,
      dnf: Boolean(r.dnf),
      finishTimeMs: Number.isFinite(Number(r.finishTimeMs)) ? Number(r.finishTimeMs) : null,
      origIdx: i,
    }))
    .sort((a, b) =>
      a.rank !== b.rank
        ? a.rank - b.rank
        : (a.finishTimeMs ?? Infinity) - (b.finishTimeMs ?? Infinity) || a.origIdx - b.origIdx
    );
  for (const row of ordered) {
    if (!byTeam.has(row.teamId)) {
      throw new Error(`matchmaker: gauntlet heat result contained unknown teamId "${row.teamId}"`);
    }
  }
  return ordered;
}

/**
 * Execute the 32-Slot Active Battle Pool Promotion / Relegation Gauntlet:
 *   - Enforces `<= 8` cars per match and single-engine isolation.
 *   - While `activePool.length < maxPoolSize` (32), admits qualified challengers directly
 *     (up to `maxPoolSize`) before running any relegation play-in on overflow.
 *   - When `activePool` is full (`32` cars):
 *       * Caps daily challengers at `MAX_DAILY_CHALLENGERS` (8) sorted by free TT qualifier time.
 *       * If `K <= 4`: single 8-car table (`8 - K` bottom defenders + `K` challengers),
 *         4 symmetric grid-rotated heats -> top `8 - K` win the contested pool slots.
 *       * If `5 <= K <= 8`: 2-table 3-round Swiss gauntlet (`relegationSize = 8` bottom defenders
 *         + `K` challengers = `13..16` entrants, balanced `<= 8`-car tables) -> top `8` win slots 25..32.
 *   - Displaced defenders and unsuccessful challengers are moved to `reserve` (ciphertext retained
 *     long-term; never deleted) rather than occupying daily 4-round compute.
 *   - Assigns adaptive 6-tier divisions (`challenger`..`bronze`) to the resulting active pool.
 */
export async function runPromotionRelegationGauntlet({
  activePool = [],
  challengers = [],
  runHeatFn,
  maxPoolSize = MAX_ACTIVE_BATTLE_POOL,
  relegationSize = RELEGATION_ZONE_SIZE,
  maxDailyChallengers = MAX_DAILY_CHALLENGERS,
  seedOffset = 0,
} = {}) {
  const poolCap = Math.max(MAX_BATTLE_SLOTS, Math.trunc(Number(maxPoolSize) || MAX_ACTIVE_BATTLE_POOL));
  const relSize = Math.max(2, Math.min(MAX_BATTLE_SLOTS, Math.trunc(Number(relegationSize) || RELEGATION_ZONE_SIZE)));

  let resolvedEngineId = null;
  const checkEngine = (e) => {
    if (e.engineId !== undefined && e.engineId !== null) {
      if (!resolvedEngineId) {
        assertSupportedArenaEngineId(e.engineId);
        resolvedEngineId = e.engineId;
      } else {
        assertSameEngineLeaderboard({ engineId: resolvedEngineId }, { engineId: e.engineId });
      }
    }
  };

  const activeSet = new Set();
  let pool = activePool.map((raw, i) => {
    const e = normalizeRatedPoolEntry(raw, i);
    checkEngine(e);
    if (activeSet.has(e.teamId)) {
      const err = new Error(`matchmaker: duplicate active pool team "${e.teamId}"`);
      err.code = "DUPLICATE_ACTIVE_TEAM";
      throw err;
    }
    activeSet.add(e.teamId);
    return { ...e, status: "active" };
  });

  // Sort active pool strongest -> weakest by Plackett-Luce rating (deterministic tie-break)
  pool.sort((a, b) => (b.rating !== a.rating ? b.rating - a.rating : a.teamId.localeCompare(b.teamId)));

  // Filter out teams already inside the active pool (they use in-place update instead)
  const freshChallengers = [];
  for (const raw of Array.isArray(challengers) ? challengers : []) {
    if (!raw || typeof raw !== "object" || raw.qualified === false) continue;
    const teamId = String(raw.teamId || "").trim();
    if (!teamId || activeSet.has(teamId)) continue;
    checkEngine(raw);
    freshChallengers.push(raw);
  }

  // Step 1: Direct admission while open slots exist (< 32)
  const directlyAdmitted = [];
  let remainingChallengers = freshChallengers;
  if (pool.length < poolCap && remainingChallengers.length > 0) {
    const sortedFresh = [...remainingChallengers].sort((a, b) => {
      const ta = Number.isFinite(Number(a.totalTimeMs ?? a.qualifierTimeMs)) ? Number(a.totalTimeMs ?? a.qualifierTimeMs) : Infinity;
      const tb = Number.isFinite(Number(b.totalTimeMs ?? b.qualifierTimeMs)) ? Number(b.totalTimeMs ?? b.qualifierTimeMs) : Infinity;
      return ta !== tb ? ta - tb : String(a.teamId).localeCompare(String(b.teamId));
    });
    const openSlots = poolCap - pool.length;
    const admitNow = sortedFresh.slice(0, openSlots);
    remainingChallengers = sortedFresh.slice(openSlots);
    for (const c of admitNow) {
      const admitted = {
        ...c,
        teamId: String(c.teamId).trim(),
        rating: Number.isFinite(Number(c.rating)) ? Number(c.rating) : DEFAULT_INITIAL_RATING,
        sigma: DEFAULT_INITIAL_SIGMA,
        status: "active",
      };
      pool.push(admitted);
      activeSet.add(admitted.teamId);
      directlyAdmitted.push(admitted.teamId);
    }
    pool.sort((a, b) => (b.rating !== a.rating ? b.rating - a.rating : a.teamId.localeCompare(b.teamId)));
  }

  if (remainingChallengers.length === 0) {
    const tiered = assignLeaderboardTiers(pool);
    return {
      schema: PROMOTION_GAUNTLET_SCHEMA,
      mode: directlyAdmitted.length > 0 ? "direct_admission" : "noop",
      maxPoolSize: poolCap,
      engineId: resolvedEngineId,
      directlyAdmitted,
      promoted: [...directlyAdmitted],
      relegated: [],
      deferredChallengers: [],
      heats: [],
      activePool: tiered.entries,
      reservePool: [],
      tierSummary: tiered.quotas,
    };
  }

  if (typeof runHeatFn !== "function") {
    throw new Error("matchmaker: runPromotionRelegationGauntlet requires runHeatFn when active pool is full");
  }

  const { selected, deferred } = selectDailyChallengers(remainingChallengers, {
    maxChallengers: maxDailyChallengers,
  });

  if (selected.length === 0) {
    const tiered = assignLeaderboardTiers(pool);
    return {
      schema: PROMOTION_GAUNTLET_SCHEMA,
      mode: "noop",
      maxPoolSize: poolCap,
      engineId: resolvedEngineId,
      directlyAdmitted,
      promoted: [...directlyAdmitted],
      relegated: [],
      deferredChallengers: deferred.map((d) => d.teamId),
      heats: [],
      activePool: tiered.entries,
      reservePool: [],
      tierSummary: tiered.quotas,
    };
  }

  const k = selected.length;
  const singleTableMode = k <= 4;
  const defenderCount = singleTableMode ? MAX_BATTLE_SLOTS - k : relSize;
  const safeCount = Math.max(0, pool.length - defenderCount);
  const safePool = pool.slice(0, safeCount);
  const defenders = pool.slice(safeCount);
  const defenderIds = new Set(defenders.map((d) => d.teamId));

  const entrants = [
    ...defenders.map((d) => ({ ...d, role: "defender" })),
    ...selected.map((c) => ({
      ...c,
      rating: Number.isFinite(Number(c.rating)) ? Number(c.rating) : DEFAULT_INITIAL_RATING,
      sigma: DEFAULT_INITIAL_SIGMA,
      role: "challenger",
    })),
  ];

  const stats = new Map(
    entrants.map((e) => [
      e.teamId,
      {
        entry: e,
        points: 0,
        wins: 0,
        bestRank: Infinity,
        totalTimeMs: 0,
        finishedHeats: 0,
      },
    ])
  );

  const heats = [];
  const totalRounds = singleTableMode ? 4 : 3;

  const sortStandings = (list) =>
    [...list].sort((a, b) => {
      const sa = stats.get(a.teamId);
      const sb = stats.get(b.teamId);
      if (sb.points !== sa.points) return sb.points - sa.points;
      if (sb.wins !== sa.wins) return sb.wins - sa.wins;
      if (sa.bestRank !== sb.bestRank) return sa.bestRank - sb.bestRank;
      if (sb.finishedHeats !== sa.finishedHeats) return sb.finishedHeats - sa.finishedHeats;
      if (sa.totalTimeMs !== sb.totalTimeMs) return sa.totalTimeMs - sb.totalTimeMs;
      return a.teamId.localeCompare(b.teamId);
    });

  for (let r = 0; r < totalRounds; r += 1) {
    let tables;
    if (singleTableMode) {
      const shift = (seedOffset + r * 2) % entrants.length;
      tables = [entrants.map((_, i) => entrants[(i + shift) % entrants.length])];
    } else {
      // Swiss cross-seeding into 2 balanced <= 8-car tables based on live cumulative standings
      const rankedNow = sortStandings(entrants);
      const t0 = [];
      const t1 = [];
      for (let i = 0; i < rankedNow.length; i += 1) {
        const band = Math.floor(i / 2);
        const pickFirst = band % 2 === 0 ? i % 2 === 0 : i % 2 === 1;
        if (pickFirst) t0.push(rankedNow[i]);
        else t1.push(rankedNow[i]);
      }
      const rot = (arr, off) => arr.map((_, i) => arr[(i + (off % arr.length)) % arr.length]);
      tables = [rot(t0, seedOffset + r), rot(t1, seedOffset + r + 1)];
    }

    for (let ti = 0; ti < tables.length; ti += 1) {
      const tableEntries = tables[ti];
      const rawRes = await runHeatFn({
        roundIndex: r,
        heatIndex: ti,
        mode: singleTableMode ? "single_table_4heat" : "swiss_2table_3round",
        entries: tableEntries,
      });
      const ordered = scoreHeatOrder(tableEntries, rawRes, r, ti);
      const n = ordered.length;
      for (let pos = 0; pos < n; pos += 1) {
        const row = ordered[pos];
        const st = stats.get(row.teamId);
        const pts = row.dnf ? 0 : n - pos;
        st.points += pts;
        if (!row.dnf && pos === 0) st.wins += 1;
        if (pos + 1 < st.bestRank) st.bestRank = pos + 1;
        if (!row.dnf && Number.isFinite(row.finishTimeMs)) {
          st.totalTimeMs += row.finishTimeMs;
          st.finishedHeats += 1;
        }
      }
      heats.push({
        roundIndex: r,
        heatIndex: ti,
        size: n,
        results: ordered,
      });
    }
  }

  const finalOrder = sortStandings(entrants);
  const winners = finalOrder.slice(0, defenderCount);
  const losers = finalOrder.slice(defenderCount);

  const promoted = [...directlyAdmitted];
  const relegated = [];
  const nextActive = [
    ...safePool.map((e) => ({ ...e, status: "active" })),
    ...winners.map((w) => {
      if (!defenderIds.has(w.teamId)) promoted.push(w.teamId);
      const { role: _r, ...clean } = w;
      return {
        ...clean,
        // Give newly promoted challengers high initial uncertainty so daily 4-round play rates them rapidly
        sigma: !defenderIds.has(w.teamId) ? DEFAULT_INITIAL_SIGMA : clean.sigma,
        status: "active",
      };
    }),
  ];
  nextActive.sort((a, b) => (b.rating !== a.rating ? b.rating - a.rating : a.teamId.localeCompare(b.teamId)));

  const reservePool = losers.map((l) => {
    if (defenderIds.has(l.teamId)) relegated.push(l.teamId);
    const { role: _r, ...clean } = l;
    return {
      ...clean,
      status: "reserve",
      retentionPolicy: "permanent_until_purge",
    };
  });

  const tiered = assignLeaderboardTiers(nextActive);
  return {
    schema: PROMOTION_GAUNTLET_SCHEMA,
    mode: singleTableMode ? "single_table_4heat" : "swiss_2table_3round",
    maxPoolSize: poolCap,
    relegationZoneSize: defenderCount,
    engineId: resolvedEngineId,
    directlyAdmitted,
    promoted,
    relegated,
    deferredChallengers: deferred.map((d) => d.teamId),
    gauntletStandings: finalOrder.map((e, i) => ({
      gauntletRank: i + 1,
      teamId: e.teamId,
      role: e.role,
      points: stats.get(e.teamId).points,
      wins: stats.get(e.teamId).wins,
      retainedActiveSlot: i < defenderCount,
    })),
    heats,
    activePool: tiered.entries,
    reservePool,
    tierSummary: tiered.quotas,
  };
}
