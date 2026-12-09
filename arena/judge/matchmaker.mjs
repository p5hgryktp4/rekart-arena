/*
 * ReKart Arena — 8-AI Battle Matchmaker, Symmetric Grid Rotation & Plackett-Luce Rating.
 *
 * Implements `D-REKART-ARENA-V2` + `D-REKART-ARENA-KARTSIM-ENGINE`:
 *   - Symmetric 1..8 grid-slot rotation (balanced Latin-square schedule so every
 *     competitor starts equally in every grid slot across a rotation cycle).
 *   - Daily 6-round full-pool 8-car battle cadence (`DAILY_BATTLE_ROUNDS = 6`,
 *     `planDailyBattleSchedule`), where teams may update their active battle model
 *     anytime before the next scheduled round.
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

export const MAX_BATTLE_SLOTS = 8;
export const DAILY_BATTLE_ROUNDS = 6;
export const DAILY_BATTLE_SCHEDULE_SCHEMA = "rekart-arena-daily-battle-schedule/v1";
export const ELIMINATION_TOURNAMENT_SCHEMA = "rekart-arena-elimination-tournament/v1";
export const DEFAULT_INITIAL_RATING = 1500;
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
 * Plan the daily full-pool 8-car battle schedule (default: `DAILY_BATTLE_ROUNDS = 6`
 * rounds per day, every 4 hours UTC) with balanced match partitioning, opponent mixing,
 * and symmetric 1..8 start grid-slot rotation across all currently active battle models.
 *
 * Teams may update their single active battle model anytime (costing 5 compute points);
 * re-planning from the updated active pool immediately includes the new submission on
 * the very next round without waiting for a new day.
 */
export function planDailyBattleSchedule(
  activeTeamEntries,
  {
    roundsPerDay = DAILY_BATTLE_ROUNDS,
    slotsPerMatch = MAX_BATTLE_SLOTS,
    dayKey = null,
    startRoundOffset = 0,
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
      const baseShift = effectiveRound % k;
      let bestShift = baseShift;
      let bestMaxAfter = Infinity;
      let bestSqSum = Infinity;

      for (let delta = 0; delta < k; delta += 1) {
        const shift = (baseShift + delta) % k;
        let maxAfter = 0;
        let sqSum = 0;
        for (let pos = 0; pos < k; pos += 1) {
          const slotIdx = (pos + shift) % k;
          const after = teamSlotCounts.get(bucket[pos].teamId)[slotIdx] + 1;
          if (after > maxAfter) maxAfter = after;
          sqSum += after * after;
        }
        if (
          maxAfter < bestMaxAfter ||
          (maxAfter === bestMaxAfter && sqSum < bestSqSum)
        ) {
          bestMaxAfter = maxAfter;
          bestSqSum = sqSum;
          bestShift = shift;
        }
      }

      const slots = new Array(k);
      for (let pos = 0; pos < k; pos += 1) {
        const slotIndex = (pos + bestShift) % k;
        const entry = bucket[pos];
        teamSlotCounts.get(entry.teamId)[slotIndex] += 1;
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
      scheduledUtcHour: Number(((r * 24) / cleanRounds).toFixed(2)),
      matches,
    });
  }

  const slotBalanceByTeam = {};
  for (const entry of normalizedEntries) {
    const counts = teamSlotCounts.get(entry.teamId).slice();
    slotBalanceByTeam[entry.teamId] = {
      appearances: teamAppearances.get(entry.teamId),
      slotCounts: counts,
      distinctSlotsUsed: counts.filter((c) => c > 0).length,
      submissionId: entry.submissionId,
    };
  }

  return {
    schema: DAILY_BATTLE_SCHEDULE_SCHEMA,
    dayKey: cleanDayKey,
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
