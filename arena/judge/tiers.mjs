/*
 * ReKart Arena — 6-Tier Adaptive Leaderboard Division System & Monthly Snapshot Builder.
 *
 * Pure zero-dependency ES module shared across Judge, API Gateway, and Static Portal
 * (works identically in Node.js and Browsers).
 *
 * Division ladder (highest -> lowest, 6 tiers — Master intentionally omitted):
 *   1. challenger  (王者 / Challenger / 챌린저)
 *   2. diamond     (钻石 / Diamond / 다이아몬드)
 *   3. platinum    (铂金 / Platinum / 플래티넘)
 *   4. gold        (黄金 / Gold / 골드)
 *   5. silver      (白银 / Silver / 실버)
 *   6. bronze      (青铜 / Bronze / 브론즈)
 *
 * Adaptive small-sample rule ("top-down activation"):
 *   When a leaderboard has few entrants, lower tiers are omitted rather than
 *   assigning early competitors to Bronze/Silver:
 *     N <= 3   -> 1 tier  (Challenger)
 *     4..8     -> 2 tiers (Challenger, Diamond)
 *     9..14    -> 3 tiers (Challenger, Diamond, Platinum)
 *     15..22   -> 4 tiers (Challenger, Diamond, Platinum, Gold)
 *     23..28   -> 5 tiers (Challenger, Diamond, Platinum, Gold, Silver)
 *     N >= 29  -> 6 tiers (All 6; at N = 32: 2 / 4 / 6 / 8 / 6 / 6)
 */

export const TIER_LADDER_SCHEMA = "rekart-arena-tiers/v1";
export const MONTHLY_SNAPSHOT_SCHEMA = "rekart-arena-monthly-snapshot/v1";

export const ARENA_TIERS = Object.freeze([
  Object.freeze({
    id: "challenger",
    order: 0,
    weight: 2 / 32,
    color: "#f59e0b",
    labels: Object.freeze({ zh: "王者", en: "Challenger", ko: "챌린저" }),
  }),
  Object.freeze({
    id: "diamond",
    order: 1,
    weight: 4 / 32,
    color: "#38bdf8",
    labels: Object.freeze({ zh: "钻石", en: "Diamond", ko: "다이아몬드" }),
  }),
  Object.freeze({
    id: "platinum",
    order: 2,
    weight: 6 / 32,
    color: "#2dd4bf",
    labels: Object.freeze({ zh: "铂金", en: "Platinum", ko: "플래티넘" }),
  }),
  Object.freeze({
    id: "gold",
    order: 3,
    weight: 8 / 32,
    color: "#eab308",
    labels: Object.freeze({ zh: "黄金", en: "Gold", ko: "골드" }),
  }),
  Object.freeze({
    id: "silver",
    order: 4,
    weight: 6 / 32,
    color: "#94a3b8",
    labels: Object.freeze({ zh: "白银", en: "Silver", ko: "실버" }),
  }),
  Object.freeze({
    id: "bronze",
    order: 5,
    weight: 6 / 32,
    color: "#b45309",
    labels: Object.freeze({ zh: "青铜", en: "Bronze", ko: "브론즈" }),
  }),
]);

export const TIER_BY_ID = Object.freeze(
  Object.fromEntries(ARENA_TIERS.map((t) => [t.id, t]))
);

export const ADAPTIVE_TIER_THRESHOLDS = Object.freeze([
  Object.freeze({ minEntries: 1, maxEntries: 3, activeTiers: 1 }),
  Object.freeze({ minEntries: 4, maxEntries: 8, activeTiers: 2 }),
  Object.freeze({ minEntries: 9, maxEntries: 14, activeTiers: 3 }),
  Object.freeze({ minEntries: 15, maxEntries: 22, activeTiers: 4 }),
  Object.freeze({ minEntries: 23, maxEntries: 28, activeTiers: 5 }),
  Object.freeze({ minEntries: 29, maxEntries: Infinity, activeTiers: 6 }),
]);

/**
 * Return how many top tiers (1..6) should be activated for `sampleSize` entrants.
 */
export function activeTierCountForSampleSize(sampleSize) {
  const n = Math.trunc(Number(sampleSize) || 0);
  if (n <= 0) return 0;
  for (const band of ADAPTIVE_TIER_THRESHOLDS) {
    if (n >= band.minEntries && n <= band.maxEntries) {
      return band.activeTiers;
    }
  }
  return ARENA_TIERS.length;
}

/**
 * Compute deterministic slot counts per active tier for `sampleSize` ranked entries.
 * Guarantees:
 *   - Only the highest `k = activeTierCountForSampleSize(n)` tiers are used.
 *   - Every active tier receives at least 1 slot (no empty gaps).
 *   - Sum of counts equals `n`.
 *   - At `n = 32` (full battle pool), yields exact `[2, 4, 6, 8, 6, 6]`.
 */
export function computeTierQuotas(sampleSize) {
  const n = Math.trunc(Number(sampleSize) || 0);
  if (n <= 0) return [];
  const k = activeTierCountForSampleSize(n);
  const active = ARENA_TIERS.slice(0, k);
  if (k === 1) {
    return [{ tier: active[0], count: n }];
  }

  const totalWeight = active.reduce((acc, t) => acc + t.weight, 0);
  // Start with 1 guaranteed slot per active tier, then distribute remaining (n - k) by largest remainder.
  const remaining = n - k;
  const rawTargets = active.map((t) => (n * t.weight) / totalWeight);
  const counts = active.map((_, idx) => Math.max(1, Math.floor(rawTargets[idx])));

  let assigned = counts.reduce((acc, c) => acc + c, 0);
  while (assigned > n) {
    // Trim from the tier with the largest excess over its ideal quota (keeping >= 1)
    let trimIdx = -1;
    let worstExcess = -Infinity;
    for (let i = k - 1; i >= 0; i -= 1) {
      if (counts[i] <= 1) continue;
      const excess = counts[i] - rawTargets[i];
      if (excess > worstExcess) {
        worstExcess = excess;
        trimIdx = i;
      }
    }
    if (trimIdx < 0) break;
    counts[trimIdx] -= 1;
    assigned -= 1;
  }

  if (assigned < n) {
    const remainders = active
      .map((t, idx) => ({ idx, frac: rawTargets[idx] - counts[idx], order: t.order }))
      .sort((a, b) => (b.frac !== a.frac ? b.frac - a.frac : b.order - a.order));
    let cursor = 0;
    while (assigned < n && remainders.length > 0) {
      const target = remainders[cursor % remainders.length];
      counts[target.idx] += 1;
      assigned += 1;
      cursor += 1;
    }
  }

  return active.map((tier, idx) => ({
    tier,
    count: counts[idx],
  }));
}

/**
 * Assign 6-tier adaptive divisions to an already-ranked array of leaderboard rows
 * (best entry at index 0). Returns shallow-cloned rows with `rank` (1-based) and
 * `tier` (`"challenger" | "diamond" | "platinum" | "gold" | "silver" | "bronze"`).
 */
export function assignLeaderboardTiers(rankedEntries) {
  if (!Array.isArray(rankedEntries) || rankedEntries.length === 0) {
    return {
      schema: TIER_LADDER_SCHEMA,
      totalEntries: 0,
      activeTiers: [],
      quotas: [],
      entries: [],
    };
  }
  const quotas = computeTierQuotas(rankedEntries.length);
  const entries = [];
  let cursor = 0;
  for (const q of quotas) {
    for (let i = 0; i < q.count && cursor < rankedEntries.length; i += 1) {
      const src = rankedEntries[cursor];
      entries.push({
        ...(src && typeof src === "object" ? src : { value: src }),
        rank: cursor + 1,
        tier: q.tier.id,
      });
      cursor += 1;
    }
  }
  return {
    schema: TIER_LADDER_SCHEMA,
    totalEntries: entries.length,
    activeTiers: quotas.map((q) => q.tier.id),
    quotas: quotas.map((q) => ({ tier: q.tier.id, count: q.count })),
    entries,
  };
}

/**
 * Compute UTC+8 monthly snapshot key (`YYYY-MM`) and freeze boundary timestamp
 * (end of that calendar month at 24:00 UTC+8 = 1st of next month 00:00+08:00).
 */
export function resolveMonthlySnapshotWindow(nowMs = Date.now()) {
  const UTC8_MS = 8 * 60 * 60 * 1000;
  const shifted = new Date(Number(nowMs) + UTC8_MS);
  const year = shifted.getUTCFullYear();
  const monthIdx = shifted.getUTCMonth(); // 0..11
  const monthKey = `${year}-${String(monthIdx + 1).padStart(2, "0")}`;
  const nextYear = monthIdx === 11 ? year + 1 : year;
  const nextMonth = monthIdx === 11 ? 1 : monthIdx + 2;
  const freezeAtIso = `${nextYear}-${String(nextMonth).padStart(2, "0")}-01T00:00:00+08:00`;
  return {
    monthKey,
    freezeAtIso,
    freezeAtMs: Date.parse(freezeAtIso),
  };
}

/**
 * Build a deterministic monthly leaderboard archive snapshot (`rekart-arena-monthly-snapshot/v1`),
 * applying adaptive 6-tier divisions to every included board.
 */
export function buildMonthlyLeaderboardSnapshot({
  monthKey = null,
  frozenAt = null,
  boards = {},
} = {}) {
  const win = resolveMonthlySnapshotWindow(frozenAt ? Date.parse(frozenAt) : Date.now());
  const cleanMonth = monthKey || win.monthKey;
  const boardSnapshots = {};
  for (const [boardId, rows] of Object.entries(boards || {})) {
    const tiered = assignLeaderboardTiers(Array.isArray(rows) ? rows : []);
    boardSnapshots[boardId] = {
      totalEntries: tiered.totalEntries,
      activeTiers: tiered.activeTiers,
      quotas: tiered.quotas,
      champion: tiered.entries.length > 0 ? tiered.entries[0] : null,
      standings: tiered.entries,
    };
  }
  return {
    schema: MONTHLY_SNAPSHOT_SCHEMA,
    monthKey: cleanMonth,
    frozenAt: frozenAt || new Date().toISOString(),
    timezone: "UTC+8",
    boards: boardSnapshots,
  };
}
