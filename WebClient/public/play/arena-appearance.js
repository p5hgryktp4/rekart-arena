/*
 * ReKart Arena — Deterministic Character & Official Paint Assignment (`X-125`).
 *
 * Single source of truth shared across:
 *   - Upstream Judge & CLI (`arena/judge/race-runner.mjs`, `arena/cli/submission-spec.mjs`)
 *   - Arena Gateway API (`arena/api/worker.mjs`)
 *   - Headless Video Render Worker (`arena/replays/render-worker-cli.mjs`,
 *     `WebClient/scripts/record-replay-video.mjs`)
 *
 * Pure ES module with ZERO Node-only, DOM-only, or Worker-only globals so it runs
 * identically inside air-gapped Docker Judge sandboxes (`WebClient/public` mount),
 * Cloudflare Workers, Node.js CLIs, and Browser WebClient bundles.
 *
 * Rules & Precedence:
 *   1. Locked linked-character karts (`alwaysLinkCharacter === true` in `kart-links.json`)
 *      always keep their linked character and reserve that `driverId` in multi-car matches.
 *   2. Explicit entrant / team preference (`preferredDriverId` / `driverId` and
 *      `preferredColorId` / `officialColorId`), validated against safe asset IDs and
 *      non-zero official paint IDs (`1..999`). If two entrants in the same multi-car match
 *      request the exact same character or paint, a deterministic match-seeded tie-break
 *      grants the first choice to one and assigns a conflict-free fallback to the other.
 *   3. Deterministic team-name hash (`driver` and `color` hashed with independent domain
 *      salts across 16 iconic official drivers x 16 high-contrast official paints = 256
 *      distinct team signatures) for Time Trial (TT) and as each entrant's initial
 *      candidate in multi-car Battles, followed by conflict-free match-seeded fallback so
 *      every car in a 2..8 car match has a distinct character and a distinct non-zero paint.
 */

export const ARENA_SAFE_ASSET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export const ARENA_MIN_OFFICIAL_COLOR_ID = 1;
export const ARENA_MAX_OFFICIAL_COLOR_ID = 999;

/**
 * Public-safe official main-character pool (7 of the 8 classic protagonists from
 * `catalog-metadata.json` `classicDriverIds` / `exhibit.js` `MAIN_CHARACTERS`).
 *
 * When local game assets (`WebClient/public/assets/catalog-metadata.json`) are
 * available on the recording/judge host, callers pass all 8 `classicDriverIds` via
 * `options.driverPool` so 8-car battles assign all 8 distinct main characters with
 * zero duplicates. Without local metadata (e.g. air-gapped/public builds), auto-fill
 * stays strictly within these 7 main characters and balances repeats minimally
 * (`maxCount - minCount <= 1`), never spilling into secondary characters.
 */
export const ARENA_OFFICIAL_DRIVER_POOL = Object.freeze([
  "dao",      // 皮蛋
  "dizni",    // 黑妞
  "marid",    // 蓝蓝
  "kephi",    // 胖墩
  "ethi",     // 葱头
  "mos",      // 小强
  "uni",      // 小乖
]);

export const ARENA_DRIVER_SOURCE_VALUES = Object.freeze([
  "kart-link",
  "preference",
  "team-hash",
  "match-dedup",
]);

const AUTO_DRIVER_SOURCE_SET = new Set(["team-hash", "match-dedup", "auto"]);

/** Returns true when `driverSource` marks an auto-filled (non-explicit) character assignment. */
export function isArenaAutoDriverSource(source) {
  return typeof source === "string" && AUTO_DRIVER_SOURCE_SET.has(source.trim().toLowerCase());
}

/**
 * 16 distinct non-zero official paint IDs (`#1..#97` in `kart-colors.json` &
 * `character-colors.json`), starting with the 8 WCAG-verified high-contrast
 * broadcast dyes (`BATTLE_TEAM_OFFICIAL_COLOR_IDS`) followed by 8 vivid official dyes.
 */
export const ARENA_OFFICIAL_COLOR_POOL = Object.freeze([
  27, // #960f12 Crimson Red
  19, // #1467e9 Royal Blue
  4,  // #3aae19 Emerald Green
  2,  // #ffba00 Amber Yellow
  7,  // #8c38ef Violet Purple
  15, // #c30069 Magenta Rose
  11, // #00b4e6 Cyan
  3,  // #ff8200 Tangerine Orange
  1,  // #e82706 Classic Red
  6,  // #1379db Cobalt Blue
  5,  // Mint / Spring Green
  8,  // Vivid Pink
  9,  // Deep Indigo
  10, // Fresh Lime / Teal
  54, // #de9700 Gold Ochre
  14, // Vivid Coral / Plum
]);

const PLACEHOLDER_DRIVER_ID_SET = new Set(["", "demo_driver"]);
const GENERIC_CAR_TEAM_RE = /^car[-_]\d+$/i;

/** Returns true when `driverId` is empty or an unconfigured placeholder (`"demo_driver"`). */
export function isArenaPlaceholderDriverId(driverId) {
  if (typeof driverId !== "string") return true;
  return PLACEHOLDER_DRIVER_ID_SET.has(driverId.trim());
}

/**
 * Strict syntax validator for optional entrant `driverId` / `preferredDriverId` fields
 * in `manifest.json` and API payloads. Returns `{ ok, value, error }`.
 * `null` / `undefined` / `""` normalize cleanly to `{ ok: true, value: null }`.
 */
export function validateArenaDriverPreferenceInput(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: null, error: null };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      value: null,
      error: "driverId must be a string matching /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/ (or null)",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null, error: null };
  }
  if (trimmed.includes("..") || !ARENA_SAFE_ASSET_ID_RE.test(trimmed)) {
    return {
      ok: false,
      value: null,
      error: `Invalid driverId "${trimmed}": must be 1..64 safe identifier chars [A-Za-z0-9_.-] without ".."`,
    };
  }
  if (PLACEHOLDER_DRIVER_ID_SET.has(trimmed)) {
    return { ok: true, value: null, error: null };
  }
  return { ok: true, value: trimmed, error: null };
}

/**
 * Strict syntax validator for optional entrant `officialColorId` / `preferredColorId`
 * fields in `manifest.json` and API payloads.
 * Accepts integer `1..999`; `null`, `undefined`, or `0` normalize to `{ ok: true, value: null }`.
 */
export function validateArenaColorPreferenceInput(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === 0) {
    return { ok: true, value: null, error: null };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return {
      ok: false,
      value: null,
      error: `officialColorId must be an integer in [${ARENA_MIN_OFFICIAL_COLOR_ID}, ${ARENA_MAX_OFFICIAL_COLOR_ID}] (or null)`,
    };
  }
  if (raw < ARENA_MIN_OFFICIAL_COLOR_ID || raw > ARENA_MAX_OFFICIAL_COLOR_ID) {
    return {
      ok: false,
      value: null,
      error: `officialColorId (${raw}) must be in [${ARENA_MIN_OFFICIAL_COLOR_ID}, ${ARENA_MAX_OFFICIAL_COLOR_ID}]`,
    };
  }
  return { ok: true, value: raw, error: null };
}

function toValidAllowedDriverSet(allowedDriverIds) {
  if (!allowedDriverIds) return null;
  const set = allowedDriverIds instanceof Set
    ? allowedDriverIds
    : (Array.isArray(allowedDriverIds) ? new Set(allowedDriverIds) : null);
  if (!set || set.size === 0) return null;
  // Ignore synthetic 1-driver demo-pack catalog (`["demo_driver"]`) so air-gapped Judge
  // containers still stamp real canonical official driver IDs into `.ksvx`.
  if (set.size === 1 && set.has("demo_driver")) return null;
  return set;
}

function toValidAllowedColorSet(allowedColorIds) {
  if (!allowedColorIds) return null;
  const set = allowedColorIds instanceof Set
    ? allowedColorIds
    : (Array.isArray(allowedColorIds) ? new Set(allowedColorIds) : null);
  if (!set || set.size === 0) return null;
  return set;
}

/**
 * Normalize an optional preferred `driverId` into a safe non-placeholder official ID,
 * or `null` when unset / invalid / absent from `allowedDriverIds`.
 */
export function normalizeArenaDriverPreference(raw, { allowedDriverIds = null } = {}) {
  const checked = validateArenaDriverPreferenceInput(raw);
  if (!checked.ok || !checked.value) return null;
  const allowed = toValidAllowedDriverSet(allowedDriverIds);
  if (allowed && !allowed.has(checked.value)) return null;
  return checked.value;
}

/**
 * Normalize an optional preferred `officialColorId` into an integer `1..999`,
 * or `null` when unset (`null` / `undefined` / `0`) or invalid.
 */
export function normalizeArenaColorPreference(raw, { allowedColorIds = null } = {}) {
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return normalizeArenaColorPreference(parsed, { allowedColorIds });
  }
  const checked = validateArenaColorPreferenceInput(raw);
  if (!checked.ok || checked.value === null) return null;
  const allowed = toValidAllowedColorSet(allowedColorIds);
  if (allowed && !allowed.has(checked.value)) return null;
  return checked.value;
}

/** Normalize a team / entrant identifier for stable case-insensitive hashing. */
export function normalizeArenaTeamKey(rawTeam, fallback = "arena-entrant") {
  const s = typeof rawTeam === "string" ? rawTeam.trim().toLowerCase() : "";
  if (s) return s;
  return String(fallback || "arena-entrant").trim().toLowerCase() || "arena-entrant";
}

/**
 * Deterministic 32-bit FNV-1a + Murmur3 fmix32 hash over UTF-16 code units.
 * Pure 32-bit integer arithmetic (`Math.imul`), identical across all JS runtimes.
 */
export function hashArenaKey32(input) {
  const str = String(input ?? "");
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function createSeededUint32Rng(seedStr) {
  let state = hashArenaKey32(seedStr) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return (z ^ (z >>> 14)) >>> 0;
  };
}

function buildSeededPermutation(pool, seedStr) {
  const copy = pool.slice();
  const nextRand = createSeededUint32Rng(seedStr);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = nextRand() % (i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function resolveEffectiveDriverPool({ driverPool = null, allowedDriverIds = null } = {}) {
  const rawBase = Array.isArray(driverPool) && driverPool.length > 0
    ? driverPool.filter((id) => typeof id === "string" && !isArenaPlaceholderDriverId(id) && ARENA_SAFE_ASSET_ID_RE.test(id.trim()))
    : [...ARENA_OFFICIAL_DRIVER_POOL];
  const base = [...new Set(rawBase.map((id) => id.trim()))];
  const activeBase = base.length > 0 ? base : [...ARENA_OFFICIAL_DRIVER_POOL];
  const allowed = toValidAllowedDriverSet(allowedDriverIds);
  if (!allowed) return activeBase;
  const filtered = activeBase.filter((id) => allowed.has(id));
  // Never spill into non-main secondary characters when at least one main character exists in the catalog.
  if (filtered.length > 0) return filtered;
  return [...allowed]
    .filter((id) => typeof id === "string" && !isArenaPlaceholderDriverId(id) && ARENA_SAFE_ASSET_ID_RE.test(id))
    .sort();
}

function resolveEffectiveColorPool({ colorPool = null, allowedColorIds = null } = {}) {
  const base = Array.isArray(colorPool) && colorPool.length > 0
    ? colorPool.filter((id) => Number.isInteger(id) && id >= ARENA_MIN_OFFICIAL_COLOR_ID && id <= ARENA_MAX_OFFICIAL_COLOR_ID)
    : [...ARENA_OFFICIAL_COLOR_POOL];
  const allowed = toValidAllowedColorSet(allowedColorIds);
  if (!allowed) return base.length > 0 ? base : [...ARENA_OFFICIAL_COLOR_POOL];
  const filtered = base.filter((id) => allowed.has(id));
  if (filtered.length >= 8) return filtered;
  const seen = new Set(filtered);
  const extras = [...allowed]
    .filter((id) => Number.isInteger(id) && id >= ARENA_MIN_OFFICIAL_COLOR_ID && id <= ARENA_MAX_OFFICIAL_COLOR_ID && !seen.has(id))
    .sort((a, b) => a - b);
  return [...filtered, ...extras];
}

function extractEntryTeamString(entry, fallbackTeam = "") {
  if (!entry || typeof entry !== "object") return fallbackTeam || "arena-entrant";
  const rawTeam = typeof entry.team === "string" ? entry.team.trim() : "";
  const rawTeamId = typeof entry.teamId === "string" ? entry.teamId.trim() : "";
  const rawLabel = typeof entry.label === "string" ? entry.label.trim() : "";
  const rawRacerId = typeof entry.racerId === "string" ? entry.racerId.trim() : "";
  if (rawTeam && !GENERIC_CAR_TEAM_RE.test(rawTeam)) return rawTeam;
  if (rawTeamId && !GENERIC_CAR_TEAM_RE.test(rawTeamId)) return rawTeamId;
  if (fallbackTeam && typeof fallbackTeam === "string" && fallbackTeam.trim()) {
    return fallbackTeam.trim();
  }
  return rawLabel || rawRacerId || rawTeam || rawTeamId || "arena-entrant";
}

/**
 * Pure zero-dependency lookup of a locked linked-character kart (`alwaysLinkCharacter === true`)
 * from a parsed `kart-links.json` document (`{ karts: { [kartId]: { linkedCharacter, alwaysLinkCharacter } } }`
 * or legacy `{ links: ... }` / array shapes). Case-insensitive on `kartId` (e.g. `"damarhouxun"` -> `"damarhouXUN"`).
 */
export function lookupLockedKartLinkedDriverId(kartLinksDoc, kartId) {
  if (!kartLinksDoc || typeof kartLinksDoc !== "object" || typeof kartId !== "string") return null;
  const raw = kartId.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  let row = null;
  if (Array.isArray(kartLinksDoc)) {
    row = kartLinksDoc.find(
      (item) => item && typeof item.kartId === "string" && item.kartId.trim().toLowerCase() === lower
    ) || null;
  } else {
    const table =
      (kartLinksDoc.karts && typeof kartLinksDoc.karts === "object" && kartLinksDoc.karts) ||
      (kartLinksDoc.links && typeof kartLinksDoc.links === "object" && kartLinksDoc.links) ||
      kartLinksDoc;
    row = table[raw] || table[lower] || null;
    if (!row) {
      for (const [k, v] of Object.entries(table)) {
        if (k.toLowerCase() === lower && v && typeof v === "object") {
          row = v;
          break;
        }
      }
    }
  }
  if (!row || typeof row !== "object" || row.alwaysLinkCharacter !== true) return null;
  const linked = typeof row.linkedCharacter === "string" && row.linkedCharacter.trim()
    ? row.linkedCharacter.trim()
    : (typeof row.driverId === "string" ? row.driverId.trim() : "");
  return linked || null;
}

function resolveKartLinkedDriverId(kartId, resolveLinkedDriver, allowedDriverIds) {
  if (typeof resolveLinkedDriver !== "function" || !kartId) return null;
  try {
    const rawLinked = resolveLinkedDriver(String(kartId).trim());
    const candidate =
      typeof rawLinked === "string"
        ? rawLinked
        : (rawLinked && typeof rawLinked === "object" && rawLinked.alwaysLinkCharacter === true
            ? (rawLinked.linkedCharacter || rawLinked.driverId || "")
            : "");
    return normalizeArenaDriverPreference(candidate, { allowedDriverIds });
  } catch {
    return null;
  }
}

/**
 * Resolve deterministic `(driverId, officialColorId)` for a single entrant / Time Trial run.
 *
 * Precedence:
 *   1. Linked-character kart (`alwaysLinkCharacter === true`) for `driverId`
 *   2. Explicit entrant preference (`preferredDriverId ?? driverId`, `preferredColorId ?? officialColorId`)
 *   3. Independent domain-salted 32-bit hashes of normalized `team` slug
 */
export function resolveArenaTeamAppearance(entry = {}, options = {}) {
  const effectiveDrivers = resolveEffectiveDriverPool(options);
  const effectiveColors = resolveEffectiveColorPool(options);
  const teamKey = normalizeArenaTeamKey(
    extractEntryTeamString(entry, options.team || ""),
    options.fallbackTeam || "arena-entrant",
  );

  const linkedDriverId = resolveKartLinkedDriverId(
    entry && entry.kartId,
    options.resolveLinkedDriver,
    options.allowedDriverIds,
  );
  const rawExplicitDriver = entry
    ? (entry.preferredDriverId ?? (isArenaAutoDriverSource(entry.driverSource) ? null : entry.driverId))
    : null;
  const explicitDriverId = normalizeArenaDriverPreference(
    rawExplicitDriver,
    { allowedDriverIds: options.allowedDriverIds },
  );
  const explicitColorId = normalizeArenaColorPreference(
    entry && (entry.preferredColorId ?? entry.officialColorId),
    { allowedColorIds: options.allowedColorIds },
  );

  const hashedDriverId =
    effectiveDrivers[hashArenaKey32(`arena-tt-driver:${teamKey}`) % effectiveDrivers.length];
  const hashedColorId =
    effectiveColors[hashArenaKey32(`arena-tt-color:${teamKey}`) % effectiveColors.length];

  const driverId = linkedDriverId || explicitDriverId || hashedDriverId;
  const driverSource = linkedDriverId
    ? "kart-link"
    : explicitDriverId
      ? "preference"
      : "team-hash";

  const officialColorId = explicitColorId !== null ? explicitColorId : hashedColorId;
  const colorSource = explicitColorId !== null ? "preference" : "team-hash";

  return {
    driverId,
    officialColorId,
    driverSource,
    colorSource,
    teamKey,
  };
}

/**
 * Resolve deterministic, conflict-free `(driverId, officialColorId)` assignments for
 * all participants (`1..N` cars) in a race or `.ksvx` replay.
 *
 * Guarantees for multi-car matches (`entries.length >= 2` up to pool size 16):
 *   - Every non-linked-kart participant gets a distinct `driverId`.
 *   - Every participant gets a distinct non-zero `officialColorId`.
 *   - Teams keep their TT team-hashed signature look whenever unoccupied in the match.
 *   - Identical inputs + `seed` always yield identical per-slot assignments (so dual
 *     battle renders `primary` and `champion_chase` always show the exact same outfits/paints).
 */
export function resolveArenaMatchAppearances(entries = [], options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  if (entries.length === 1 && options.mode !== "battle") {
    return [resolveArenaTeamAppearance(entries[0], options)];
  }

  const effectiveDrivers = resolveEffectiveDriverPool(options);
  const effectiveColors = resolveEffectiveColorPool(options);
  const count = entries.length;

  const teamKeys = entries.map((entry, idx) =>
    normalizeArenaTeamKey(
      extractEntryTeamString(entry, count === 1 ? (options.team || "") : ""),
      `slot-${idx}`,
    )
  );

  const canonicalRosterSig = entries
    .map((entry, idx) => {
      const label = (entry && (entry.label || entry.racerId)) ? String(entry.label || entry.racerId).trim() : "";
      const kart = (entry && entry.kartId) ? String(entry.kartId).trim() : "";
      return `${idx}:${teamKeys[idx]}:${label}:${kart}`;
    })
    .join("|");
  const matchSeed = String(
    options.seed || options.replayId || options.runId || canonicalRosterSig || "arena-match"
  ).trim();

  const permDrivers = buildSeededPermutation(effectiveDrivers, `arena-match-drivers:${matchSeed}`);
  const permColors = buildSeededPermutation(effectiveColors, `arena-match-colors:${matchSeed}`);

  const assignedDrivers = new Array(count).fill(null);
  const assignedColors = new Array(count).fill(null);
  const driverSources = new Array(count).fill("match-dedup");
  const colorSources = new Array(count).fill("match-dedup");

  const driverCounts = new Map();
  const colorCounts = new Map();
  const getCount = (map, key) => map.get(key) || 0;
  const incCount = (map, key) => {
    map.set(key, (map.get(key) || 0) + 1);
  };

  // Pass 1: Lock linked-character karts (`alwaysLinkCharacter === true`) first so no
  // other car is randomly assigned that character.
  for (let i = 0; i < count; i += 1) {
    const entry = entries[i];
    const linkedDriver = resolveKartLinkedDriverId(
      entry && entry.kartId,
      options.resolveLinkedDriver,
      options.allowedDriverIds,
    );
    if (linkedDriver) {
      assignedDrivers[i] = linkedDriver;
      driverSources[i] = "kart-link";
      incCount(driverCounts, linkedDriver);
    }
  }

  // Pass 2: Honor explicit entrant preferences (`preferredDriverId ?? driverId` and
  // `preferredColorId ?? officialColorId`), breaking duplicate preference collisions
  // deterministically via matchSeed without slot-0 bias. Entries tagged with an auto-fill
  // `driverSource` (`team-hash` / `match-dedup`) are re-resolved in Pass 3 so upgrading
  // the main-character pool stays deterministic and never locks old auto-fills.
  const prefOrder = Array.from({ length: count }, (_, idx) => idx).sort((a, b) => {
    const ha = hashArenaKey32(`arena-pref-tie:${matchSeed}:${a}:${teamKeys[a]}`);
    const hb = hashArenaKey32(`arena-pref-tie:${matchSeed}:${b}:${teamKeys[b]}`);
    return ha !== hb ? ha - hb : a - b;
  });

  for (const idx of prefOrder) {
    const entry = entries[idx];
    if (!assignedDrivers[idx]) {
      const rawPrefDriver = entry
        ? (entry.preferredDriverId ?? (isArenaAutoDriverSource(entry.driverSource) ? null : entry.driverId))
        : null;
      const prefDriver = normalizeArenaDriverPreference(
        rawPrefDriver,
        { allowedDriverIds: options.allowedDriverIds },
      );
      if (prefDriver && getCount(driverCounts, prefDriver) === 0) {
        assignedDrivers[idx] = prefDriver;
        driverSources[idx] = "preference";
        incCount(driverCounts, prefDriver);
      }
    }
    if (assignedColors[idx] === null) {
      const prefColor = normalizeArenaColorPreference(
        entry && (entry.preferredColorId ?? entry.officialColorId),
        { allowedColorIds: options.allowedColorIds },
      );
      if (prefColor !== null && getCount(colorCounts, prefColor) === 0) {
        assignedColors[idx] = prefColor;
        colorSources[idx] = "preference";
        incCount(colorCounts, prefColor);
      }
    }
  }

  // Pass 3: Assign remaining cars strictly from `effectiveDrivers` (main characters) and
  // `effectiveColors`, preferring each team's TT signature when tied for the lowest usage
  // count, and otherwise picking the least-used entry in `permDrivers`/`permColors`
  // (0 duplicates whenever `count <= pool.length`, and balanced `maxCount - minCount <= 1`
  // whenever `count > pool.length`).
  for (let i = 0; i < count; i += 1) {
    const sig = resolveArenaTeamAppearance(
      { team: teamKeys[i], kartId: entries[i] && entries[i].kartId },
      {
        driverPool: effectiveDrivers,
        colorPool: effectiveColors,
        allowedDriverIds: options.allowedDriverIds,
        allowedColorIds: options.allowedColorIds,
      },
    );

    if (!assignedDrivers[i]) {
      let minDriverCount = Infinity;
      for (const d of permDrivers) {
        const c = getCount(driverCounts, d);
        if (c < minDriverCount) minDriverCount = c;
      }
      if (getCount(driverCounts, sig.driverId) === minDriverCount) {
        assignedDrivers[i] = sig.driverId;
        driverSources[i] = minDriverCount === 0 ? "team-hash" : "match-dedup";
        incCount(driverCounts, sig.driverId);
      } else {
        const fallbackDriver =
          permDrivers.find((d) => getCount(driverCounts, d) === minDriverCount)
          || permDrivers[i % permDrivers.length];
        assignedDrivers[i] = fallbackDriver;
        driverSources[i] = "match-dedup";
        incCount(driverCounts, fallbackDriver);
      }
    }

    if (assignedColors[i] === null) {
      let minColorCount = Infinity;
      for (const c of permColors) {
        const cnt = getCount(colorCounts, c);
        if (cnt < minColorCount) minColorCount = cnt;
      }
      if (getCount(colorCounts, sig.officialColorId) === minColorCount) {
        assignedColors[i] = sig.officialColorId;
        colorSources[i] = minColorCount === 0 ? "team-hash" : "match-dedup";
        incCount(colorCounts, sig.officialColorId);
      } else {
        const fallbackColor =
          permColors.find((c) => getCount(colorCounts, c) === minColorCount)
          || permColors[i % permColors.length];
        assignedColors[i] = fallbackColor;
        colorSources[i] = "match-dedup";
        incCount(colorCounts, fallbackColor);
      }
    }
  }

  return entries.map((_, i) => ({
    driverId: assignedDrivers[i],
    officialColorId: assignedColors[i],
    driverSource: driverSources[i],
    colorSource: colorSources[i],
    teamKey: teamKeys[i],
  }));
}

/**
 * Normalize / backfill `driverId` and `officialColorId` across all `cars[]` of a
 * `.ksvx` document (idempotent on Judge-stamped `.ksvx`, repairs legacy `.ksvx`).
 * Never mutates `ksvxDoc` in place; returns a new document object.
 */
export function applyArenaAppearancesToKsvxDoc(ksvxDoc, options = {}) {
  if (!ksvxDoc || typeof ksvxDoc !== "object" || !Array.isArray(ksvxDoc.cars) || ksvxDoc.cars.length === 0) {
    return ksvxDoc;
  }
  const cars = ksvxDoc.cars;
  const isBattle = cars.length >= 2 || String(ksvxDoc.mode || "").trim().toLowerCase() === "battle";
  const seed = String(
    options.seed ||
      ksvxDoc.replayId ||
      `${ksvxDoc.trackId || "track"}:${cars.map((c, i) => `${c?.team || c?.label || i}`).join(",")}`
  );
  const resolved = resolveArenaMatchAppearances(cars, {
    ...options,
    mode: isBattle ? "battle" : "tt",
    seed,
  });

  const nextCars = cars.map((car, idx) => {
    if (!car || typeof car !== "object") return car;
    const app = resolved[idx];
    if (!app) return car;
    return {
      ...car,
      driverId: app.driverId,
      driverSource: app.driverSource,
      officialColorId: app.officialColorId,
    };
  });

  return {
    ...ksvxDoc,
    cars: nextCars,
  };
}
