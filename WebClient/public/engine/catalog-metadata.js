/*
 * Shared data-driven catalog metadata & grouping logic.
 *
 * All pack-specific display names, kart classification tuples, series labels,
 * track theme labels/aliases, and driver display names are loaded dynamically
 * from the active Asset Pack's `catalog-metadata.json` via
 * `registerCatalogMetadata(doc)` (called by `engine/assets.js` in the browser
 * and auto-hydrated synchronously from the active pack or built-in Demo Pack
 * when imported in Node).
 *
 * View-independent pure module: never touches DOM or `window`.
 */

// ---------------------------------------------------------------------------
// 0. Live pack-hydrated registries (populated via registerCatalogMetadata)
// ---------------------------------------------------------------------------

export const OFFICIAL_COLOR_NAMES_ITEM_KML = {};
export const OFFICIAL_COLOR_NAMES_KR_TRANSLATED = {};
export const OFFICIAL_COLOR_NAMES_CN = {};
export const KART_CATALOG_TUPLES = {};
export const KART_CATALOG_SOURCE = {
  matched: 0,
  total: 0,
  namedMatched: 0,
  namedTotal: 0,
};
export const KART_SERIES_LABELS_CN = {};
export const KART_SERIES_PRIORITY = [];
export const MAINSTREAM_KART_SERIES = [];
export const FEATURED_TRACK_ORDER = [];
export const EXHIBIT_PLAYABLE_TRACK_ORDER = [];
export const TRACK_THEME_LABELS = {};
export const TRACK_THEME_ALIASES = {};
export const TRACK_THEME_PRIORITY = [];
export const OFFICIAL_DRIVER_NAMES_CN = {};
export const CLASSIC_DRIVER_IDS = [];

const DRIVER_NAMES_CN_LOWER = {};
let activeCatalogPackId = null;

function replaceObjectInPlace(target, source) {
  for (const k of Object.keys(target)) delete target[k];
  if (source && typeof source === "object") {
    for (const [k, v] of Object.entries(source)) target[k] = v;
  }
}

function replaceArrayInPlace(target, source) {
  target.length = 0;
  if (Array.isArray(source)) {
    for (const item of source) target.push(item);
  }
}

/**
 * Hydrate all catalog lookup tables in place from an Asset Pack's
 * `catalog-metadata.json` document (`schema: "rekart-catalog-metadata/v1"`).
 */
export function registerCatalogMetadata(doc) {
  if (!doc || typeof doc !== "object") return false;
  activeCatalogPackId = typeof doc.packId === "string" ? doc.packId : "custom";

  replaceObjectInPlace(OFFICIAL_COLOR_NAMES_ITEM_KML, doc.colorNamesPrimary);
  replaceObjectInPlace(OFFICIAL_COLOR_NAMES_KR_TRANSLATED, doc.colorNamesExtended);
  replaceObjectInPlace(OFFICIAL_COLOR_NAMES_CN, {
    ...(doc.colorNamesExtended || {}),
    ...(doc.colorNamesPrimary || {}),
  });

  replaceObjectInPlace(KART_CATALOG_TUPLES, doc.kartCatalogTuples);
  replaceObjectInPlace(KART_CATALOG_SOURCE, doc.kartCatalogSource || {
    matched: Object.keys(KART_CATALOG_TUPLES).length,
    total: Object.keys(KART_CATALOG_TUPLES).length,
    namedMatched: Object.keys(KART_CATALOG_TUPLES).length,
    namedTotal: Object.keys(KART_CATALOG_TUPLES).length,
  });

  replaceObjectInPlace(KART_SERIES_LABELS_CN, doc.kartSeriesLabelsCn);
  replaceArrayInPlace(KART_SERIES_PRIORITY, doc.kartSeriesPriority);
  replaceArrayInPlace(MAINSTREAM_KART_SERIES, doc.mainstreamKartSeries);
  replaceArrayInPlace(FEATURED_TRACK_ORDER, doc.featuredTrackOrder);
  replaceArrayInPlace(EXHIBIT_PLAYABLE_TRACK_ORDER, doc.exhibitPlayableTrackOrder);
  replaceObjectInPlace(TRACK_THEME_LABELS, doc.trackThemeLabels);
  replaceObjectInPlace(TRACK_THEME_ALIASES, doc.trackThemeAliases);
  replaceArrayInPlace(TRACK_THEME_PRIORITY, doc.trackThemePriority);

  replaceObjectInPlace(OFFICIAL_DRIVER_NAMES_CN, doc.driverNamesCn);
  replaceArrayInPlace(CLASSIC_DRIVER_IDS, doc.classicDriverIds);
  replaceObjectInPlace(
    DRIVER_NAMES_CN_LOWER,
    Object.fromEntries(
      Object.entries(OFFICIAL_DRIVER_NAMES_CN).map(([id, cn]) => [id.toLowerCase(), cn]),
    ),
  );
  return true;
}

export function getActiveCatalogPackId() {
  return activeCatalogPackId;
}

// Synchronous auto-hydration in Node.js (tests / CLI) without any static `node:*` imports.
(function autoHydrateInNode() {
  if (typeof process === "undefined" || !process.versions || !process.versions.node) return;
  try {
    const getBuiltin = typeof process.getBuiltinModule === "function"
      ? (m) => process.getBuiltinModule(m)
      : null;
    if (!getBuiltin) return;
    const fs = getBuiltin("node:fs");
    const url = getBuiltin("node:url");
    const path = getBuiltin("node:path");
    const engineDir = path.dirname(url.fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(engineDir, "..", "assets", "catalog-metadata.json"),
      path.resolve(engineDir, "..", "assets", "demo-pack", "catalog-metadata.json"),
    ];
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        registerCatalogMetadata(JSON.parse(fs.readFileSync(file, "utf8")));
        return;
      }
    }
  } catch {
    /* ignore in restricted runtimes */
  }
})();

// ---------------------------------------------------------------------------
// 1. Paint / dye display names
// ---------------------------------------------------------------------------

export function getOfficialColorNameCn(colorId) {
  const id = Number(colorId);
  if (!Number.isInteger(id) || id <= 0) return "";
  return OFFICIAL_COLOR_NAMES_CN[id] || "";
}

export function getOfficialColorNameSource(colorId) {
  const id = Number(colorId);
  if (!Number.isInteger(id) || id <= 0) return "";
  if (Object.prototype.hasOwnProperty.call(OFFICIAL_COLOR_NAMES_ITEM_KML, id)) {
    return "catalog-cn";
  }
  if (Object.prototype.hasOwnProperty.call(OFFICIAL_COLOR_NAMES_KR_TRANSLATED, id)) {
    return "catalog-kr-translated";
  }
  return "";
}

export function getOfficialColorDisplayName(colorOrId, fallbackName = "") {
  if (colorOrId && typeof colorOrId === "object") {
    const id = colorOrId.colorId ?? colorOrId.id;
    const cn = colorOrId.nameCn || getOfficialColorNameCn(id);
    return cn || colorOrId.name || colorOrId.colorName || fallbackName ||
      (Number.isInteger(Number(id)) ? `#${id}` : "");
  }
  const cn = getOfficialColorNameCn(colorOrId);
  return cn || fallbackName || (colorOrId != null ? `#${colorOrId}` : "");
}

export function formatOfficialColorLabel(color) {
  if (!color) return "";
  const id = color.colorId ?? color.id;
  const label = getOfficialColorDisplayName(color);
  return `#${id} · ${label}`;
}

// ---------------------------------------------------------------------------
// 2. Kart classification & series labels
// ---------------------------------------------------------------------------

export const KART_GROUP_MODES = Object.freeze([
  Object.freeze({ id: "series", label: "按车系" }),
  Object.freeze({ id: "generation", label: "按世代" }),
  Object.freeze({ id: "type", label: "按竞速 / 道具" }),
  Object.freeze({ id: "body", label: "按车型" }),
]);

export const KART_TYPE_FILTERS = Object.freeze([
  Object.freeze({ id: "all", label: "全部类型" }),
  Object.freeze({ id: "speed", label: "竞速车" }),
  Object.freeze({ id: "item", label: "道具车" }),
  Object.freeze({ id: "motorcycle", label: "摩托车" }),
]);

export const KART_MODE_FILTERS = Object.freeze([
  Object.freeze({ id: "all", label: "全部类型" }),
  Object.freeze({ id: "speed", label: "竞速车" }),
  Object.freeze({ id: "item", label: "道具车" }),
]);

export const KART_BODY_FILTERS = Object.freeze([
  Object.freeze({ id: "all", label: "全部车型" }),
  Object.freeze({ id: "fourwheel", label: "四轮车" }),
  Object.freeze({ id: "motorcycle", label: "摩托车" }),
]);

export const KART_GENERATION_FILTERS = Object.freeze([
  Object.freeze({ id: "all", label: "全部世代" }),
  Object.freeze({ id: "迅", label: "迅" }),
  Object.freeze({ id: "V1", label: "V1" }),
  Object.freeze({ id: "X", label: "X" }),
  Object.freeze({ id: "9代", label: "9代" }),
  Object.freeze({ id: "HT+ / New", label: "HT+ / New" }),
  Object.freeze({ id: "HT / Z7+", label: "HT / Z7+" }),
  Object.freeze({ id: "Z7", label: "Z7" }),
  Object.freeze({ id: "SR", label: "SR" }),
  Object.freeze({ id: "PRO", label: "PRO" }),
  Object.freeze({ id: "R4", label: "R4" }),
  Object.freeze({ id: "G3", label: "G3" }),
  Object.freeze({ id: "E2", label: "E2" }),
  Object.freeze({ id: "C1", label: "C1" }),
]);

export const KART_GENERATION_ORDER = Object.freeze([
  "迅",
  "V1",
  "X",
  "9代",
  "HT+ / New",
  "HT / Z7+",
  "Z7",
  "SR",
  "PRO",
  "R4",
  "G3",
  "E2",
  "C1",
  "其他世代",
  "未分类",
]);

export const KART_TYPE_GROUP_ORDER = Object.freeze([
  "竞速车",
  "道具车",
  "未分类",
]);

export const KART_BODY_GROUP_ORDER = Object.freeze([
  "四轮车",
  "摩托车",
]);

export function naturalCompare(a, b) {
  return String(a || "").localeCompare(String(b || ""), undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

export function kartSeriesToken(id, def, params) {
  const raw = (params && params.originalName) || (def && def.originalName) ||
    (def && def.name) || (params && params.name) || id || "";
  const spaced = String(raw)
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return (spaced.match(/[A-Za-z]+/) || ["other"])[0].toLowerCase();
}

export function kartSeriesLabel(id, def, params) {
  const token = kartSeriesToken(id, def, params);
  return KART_SERIES_LABELS_CN[token] ||
    (token ? token.charAt(0).toUpperCase() + token.slice(1) : "其他");
}

export function kartGenerationFromTuple(tuple) {
  if (!Array.isArray(tuple) || tuple.length < 3) return "未分类";
  const engineGrade = tuple[1];
  const grade = tuple[2];
  if (engineGrade === 9) return "迅";
  if (engineGrade === 8) return "V1";
  if (engineGrade === 7) return "X";
  if (engineGrade === 6) return "9代";
  if (engineGrade === 5) return "HT+ / New";
  if (engineGrade === 4) return "HT / Z7+";
  if (engineGrade === 3) return "Z7";
  if (engineGrade === 2) return "SR";
  if (engineGrade === 1) {
    if (grade === 5) return "PRO";
    if (grade === 4) return "R4";
    if (grade === 3) return "G3";
    if (grade === 2) return "E2";
    if (grade === 1) return "C1";
    return "其他世代";
  }
  return "未分类";
}

export function getKartCatalogInfo(id, def = null, params = null) {
  const tuple = KART_CATALOG_TUPLES[id] ||
    (def && def.originalName ? KART_CATALOG_TUPLES[String(def.originalName).toLowerCase()] : null) ||
    null;
  const kartTypeCode = tuple ? tuple[0] : 0;
  const kartType = kartTypeCode === 2 ? "speed" : (kartTypeCode === 1 ? "item" : "other");
  const typeLabel = kartType === "speed" ? "竞速车" : (kartType === "item" ? "道具车" : "未分类");
  const generation = kartGenerationFromTuple(tuple);
  const motorcycleType = (params && params.runtime && params.runtime.motorcycleType) ??
    (params && params.motorcycleType) ??
    (def && def.runtime && def.runtime.motorcycleType) ??
    (def && def.motorcycleType) ?? 0;
  const isMotorcycle = Number(motorcycleType) === 1;
  const bodyLabel = isMotorcycle ? "摩托车" : "四轮车";
  const nameCn = (params && params.nameCn) || (def && def.nameCn) || "";
  const hasNameCn = Boolean(String(nameCn).trim());
  const seriesLabel = kartSeriesLabel(id, def, params);
  const hasBodySpec = Boolean(
    (params && params.transformSpec) || (def && def.transformSpec),
  );
  const engineGrade = tuple ? (Number(tuple[1]) || 0) : 0;
  const grade = tuple ? (Number(tuple[2]) || 0) : 0;
  const itemId = tuple ? (Number(tuple[4]) || 0) : 0;
  return {
    id,
    kartTypeCode,
    kartType,
    typeLabel,
    engineGrade,
    grade,
    itemId,
    generation,
    isMotorcycle,
    bodyLabel,
    hasNameCn,
    nameCn,
    seriesLabel,
    hasBodySpec,
  };
}

/**
 * Sort karts newest-first using catalog classification metadata:
 *   1) engineGrade DESC
 *   2) grade DESC
 *   3) itemId DESC
 *   4) naturalCompare(id) ASC as deterministic tie-breaker
 */
export function compareKartsNewestFirst(a, b) {
  const ia = (a && a.info) || getKartCatalogInfo(a && a.id, a && a.def, a && a.params);
  const ib = (b && b.info) || getKartCatalogInfo(b && b.id, b && b.def, b && b.params);
  const egA = Number(ia && ia.engineGrade) || 0;
  const egB = Number(ib && ib.engineGrade) || 0;
  if (egA !== egB) return egB - egA;
  const grA = Number(ia && ia.grade) || 0;
  const grB = Number(ib && ib.grade) || 0;
  if (grA !== grB) return grB - grA;
  const idA = Number(ia && ia.itemId) || 0;
  const idB = Number(ib && ib.itemId) || 0;
  if (idA !== idB) return idB - idA;
  return naturalCompare((a && a.id) || "", (b && b.id) || "");
}

export function normalizeKartGroupBy(value) {
  return KART_GROUP_MODES.some((mode) => mode.id === value) ? value : "series";
}

export function normalizeKartTypeFilter(value) {
  return KART_TYPE_FILTERS.some((filter) => filter.id === value) ? value : "all";
}

export function normalizeKartModeFilter(value) {
  return KART_MODE_FILTERS.some((filter) => filter.id === value) ? value : "all";
}

export function normalizeKartBodyFilter(value) {
  return KART_BODY_FILTERS.some((filter) => filter.id === value) ? value : "all";
}

export function normalizeKartGenerationFilter(value) {
  return KART_GENERATION_FILTERS.some((filter) => filter.id === value) ? value : "all";
}

export function kartMatchesTypeFilter(info, typeFilter) {
  if (!typeFilter || typeFilter === "all") return true;
  if (typeFilter === "speed") return info.kartType === "speed";
  if (typeFilter === "item") return info.kartType === "item";
  if (typeFilter === "motorcycle") return info.isMotorcycle === true;
  return true;
}

export function kartMatchesFilters(info, {
  modeFilter = "all",
  generationFilter = "all",
  bodyFilter = "all",
  typeFilter = "all",
} = {}) {
  if (!kartMatchesTypeFilter(info, typeFilter)) return false;
  if (modeFilter === "speed" && info.kartType !== "speed") return false;
  if (modeFilter === "item" && info.kartType !== "item") return false;
  if (generationFilter && generationFilter !== "all" && info.generation !== generationFilter) {
    return false;
  }
  if (bodyFilter === "motorcycle" && !info.isMotorcycle) return false;
  if (bodyFilter === "fourwheel" && info.isMotorcycle) return false;
  return true;
}

/**
 * Fallback empirical performance bounds used when scoring a single kart
 * outside a catalog batch. Synced to the Gen-12 `V2Specs` karts-index
 * regeneration; `test-catalog-metadata.js` asserts equality with
 * `computeNormalKartPerfBounds()` so the fallback cannot silently drift.
 */
export const KART_PERF_POOL_BOUNDS = Object.freeze({
  forward: Object.freeze([2160, 2310]),
  boostFactor: Object.freeze([1.494, 1.8655]),
  driftEscape: Object.freeze([2600, 4928]),
  driftMaxGauge: Object.freeze([2300, 5650]),
});

const PERF_PLACEHOLDER_ID_RE = /^dummybox/i;

function extractRawKartPerf(params = null) {
  const core = params && params.core;
  const rt = params && params.runtime;
  const perf = !core && !rt && params && params.perf ? params.perf : null;
  if (!core && !rt && !perf) return null;
  const forward = Number(core ? core.forward : perf.forward);
  const driftEscape = Number(core ? core.driftEscape : perf.driftEscape);
  const useTransform = Boolean(rt ? rt.useTransformBooster : perf.useTransformBooster);
  const transAccel = Number(rt ? rt.transAccelFactor : perf.transAccelFactor);
  const boostAccel = Number(rt ? rt.boostAccelFactor : perf.boostAccelFactor);
  const boostFactor = useTransform && Number.isFinite(transAccel) && transAccel > 0
    ? transAccel
    : (Number.isFinite(boostAccel) && boostAccel > 0 ? boostAccel : transAccel);
  const driftMaxGauge = Number(rt ? rt.driftMaxGauge : perf.driftMaxGauge);
  return { forward, boostFactor, driftEscape, driftMaxGauge };
}

export function isNormalPerfPoolKart(id, def = null, params = null) {
  if (!id || PERF_PLACEHOLDER_ID_RE.test(String(id))) return false;
  const info = getKartCatalogInfo(id, def, params);
  return Boolean(info && info.hasNameCn);
}

export function computeNormalKartPerfBounds(kartsManifest = {}, kartsData = {}) {
  const acc = {
    forward: { min: Infinity, max: -Infinity, count: 0 },
    boostFactor: { min: Infinity, max: -Infinity, count: 0 },
    driftEscape: { min: Infinity, max: -Infinity, count: 0 },
    driftMaxGauge: { min: Infinity, max: -Infinity, count: 0 },
  };
  const dataMap = kartsData || {};
  for (const [id, def] of Object.entries(kartsManifest || {})) {
    const params = dataMap[id] || null;
    if (!isNormalPerfPoolKart(id, def, params)) continue;
    const raw = extractRawKartPerf(params || def);
    if (!raw) continue;
    for (const key of ["forward", "boostFactor", "driftEscape", "driftMaxGauge"]) {
      const v = raw[key];
      if (!Number.isFinite(v) || v <= 0) continue;
      if (v < acc[key].min) acc[key].min = v;
      if (v > acc[key].max) acc[key].max = v;
      acc[key].count += 1;
    }
  }
  const resolveRange = (key) => {
    const b = acc[key];
    if (b.count >= 2 && Number.isFinite(b.min) && Number.isFinite(b.max) && b.max > b.min) {
      return [b.min, b.max];
    }
    return [...KART_PERF_POOL_BOUNDS[key]];
  };
  return {
    forward: resolveRange("forward"),
    boostFactor: resolveRange("boostFactor"),
    driftEscape: resolveRange("driftEscape"),
    driftMaxGauge: resolveRange("driftMaxGauge"),
  };
}

function mapPerfPct(value, min, max, invert = false) {
  if (!Number.isFinite(value)) return 0;
  const span = max - min;
  const raw = span > 0
    ? (invert ? (max - value) / span : (value - min) / span)
    : 0.5;
  const clamped = Math.max(0, Math.min(1, raw));
  return Math.round(5 + 90 * clamped);
}

export function getKartPerfSummary(params = null, bounds = KART_PERF_POOL_BOUNDS) {
  const raw = extractRawKartPerf(params);
  if (!raw) return null;
  const { forward, boostFactor, driftEscape, driftMaxGauge } = raw;
  if (!Number.isFinite(forward) && !Number.isFinite(driftEscape) && !Number.isFinite(boostFactor)) {
    return null;
  }
  const b = bounds || KART_PERF_POOL_BOUNDS;
  const fwdRange = Array.isArray(b.forward) ? b.forward : KART_PERF_POOL_BOUNDS.forward;
  const boostRange = Array.isArray(b.boostFactor) ? b.boostFactor : KART_PERF_POOL_BOUNDS.boostFactor;
  const driftRange = Array.isArray(b.driftEscape) ? b.driftEscape : KART_PERF_POOL_BOUNDS.driftEscape;
  const gaugeRange = Array.isArray(b.driftMaxGauge) ? b.driftMaxGauge : KART_PERF_POOL_BOUNDS.driftMaxGauge;

  const metrics = [];
  if (Number.isFinite(forward) && forward > 0) {
    metrics.push({
      id: "accel",
      label: "加速",
      pct: mapPerfPct(forward, fwdRange[0], fwdRange[1]),
      valueText: "",
      title: "加速表现",
    });
  }
  if (Number.isFinite(boostFactor) && boostFactor > 0) {
    metrics.push({
      id: "boost",
      label: "氮气",
      pct: mapPerfPct(boostFactor, boostRange[0], boostRange[1]),
      valueText: "",
      title: "氮气加速表现",
    });
  }
  if (Number.isFinite(driftEscape) && driftEscape > 0) {
    metrics.push({
      id: "drift",
      label: "漂移",
      pct: mapPerfPct(driftEscape, driftRange[0], driftRange[1]),
      valueText: "",
      title: "漂移脱出表现",
    });
  }
  if (Number.isFinite(driftMaxGauge) && driftMaxGauge > 0) {
    metrics.push({
      id: "gauge",
      label: "集气",
      pct: mapPerfPct(driftMaxGauge, gaugeRange[0], gaugeRange[1], true),
      valueText: "",
      title: "集气效率表现",
    });
  }
  return {
    metrics,
    shortText: "",
  };
}

export function kartSearchKey(id, def, params, info = null) {
  const meta = info || getKartCatalogInfo(id, def, params);
  return [
    id,
    def && def.name,
    def && def.nameCn,
    def && def.originalName,
    params && params.name,
    params && params.nameCn,
    params && params.originalName,
    meta.seriesLabel,
    meta.typeLabel,
    meta.generation,
    meta.bodyLabel,
    meta.isMotorcycle ? "摩托 bike motorcycle" : "",
  ].filter(Boolean).join(" ").toLowerCase();
}

export function collectKartGroups(karts = {}, options = {}) {
  const kartsData = options.kartsData || {};
  const groupBy = normalizeKartGroupBy(options.groupBy);
  const typeFilter = normalizeKartTypeFilter(options.typeFilter);
  const modeFilter = normalizeKartModeFilter(options.modeFilter);
  const generationFilter = normalizeKartGenerationFilter(options.generationFilter);
  const bodyFilter = normalizeKartBodyFilter(options.bodyFilter);
  const showUnnamed = options.showUnnamed === true;
  const onlyTransform = options.onlyTransform === true;
  const needle = String(options.query || "").trim().toLowerCase();
  const queryActive = needle.length > 0;
  const includeUnnamed = showUnnamed || queryActive;
  const selectedId = options.selectedId || null;

  const entries = Object.entries(karts || {});
  const total = entries.length;
  let hiddenUnnamed = 0;
  const matchedItems = [];
  let selectedFallback = null;

  for (const [id, def] of entries) {
    const params = kartsData[id] || null;
    const info = getKartCatalogInfo(id, def, params);
    const key = kartSearchKey(id, def, params, info);
    const item = { id, def, params, info, key };

    if (!includeUnnamed && !info.hasNameCn) {
      hiddenUnnamed += 1;
      if (selectedId && id === selectedId) selectedFallback = item;
      continue;
    }
    if (!kartMatchesFilters(info, {
      modeFilter,
      generationFilter,
      bodyFilter,
      typeFilter,
    })) continue;
    if (onlyTransform && !info.hasBodySpec) continue;
    if (queryActive && !key.includes(needle)) continue;
    matchedItems.push(item);
  }

  const groupMap = new Map();
  for (const item of matchedItems) {
    let label;
    if (groupBy === "generation") label = item.info.generation;
    else if (groupBy === "type") label = item.info.typeLabel;
    else if (groupBy === "body") label = item.info.bodyLabel;
    else label = item.info.seriesLabel;
    if (!groupMap.has(label)) groupMap.set(label, []);
    groupMap.get(label).push(item);
  }

  const priorityOrder = groupBy === "generation"
    ? KART_GENERATION_ORDER
    : (groupBy === "type"
      ? KART_TYPE_GROUP_ORDER
      : (groupBy === "body" ? KART_BODY_GROUP_ORDER : KART_SERIES_PRIORITY));

  const sorted = [...groupMap.entries()].sort((a, b) => {
    const ia = priorityOrder.indexOf(a[0]);
    const ib = priorityOrder.indexOf(b[0]);
    if (ia !== ib) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return b[1].length - a[1].length || a[0].localeCompare(b[0], "zh-CN");
  });

  const groups = [];
  if (groupBy === "series") {
    const other = [];
    for (const [label, items] of sorted) {
      if (items.length >= 2) groups.push({ label, items });
      else other.push(...items);
    }
    if (other.length) groups.push({ label: "其他", items: other });
  } else {
    for (const [label, items] of sorted) {
      groups.push({ label, items });
    }
  }

  for (const group of groups) {
    group.items.sort(compareKartsNewestFirst);
  }

  const noExtraFilter = !queryActive && typeFilter === "all" &&
    modeFilter === "all" && generationFilter === "all" &&
    bodyFilter === "all" && !onlyTransform;
  if (selectedFallback && noExtraFilter &&
      !groups.some((group) => group.items.some((item) => item.id === selectedFallback.id))) {
    groups.unshift({ label: "当前选择", items: [selectedFallback] });
  }

  const matched = groups.reduce((sum, group) => sum + group.items.length, 0);
  return { groups, total, matched, hiddenUnnamed };
}

// ---------------------------------------------------------------------------
// 3. Track themes, aliases & grouping
// ---------------------------------------------------------------------------

export const TRACK_GROUP_MODES = Object.freeze([
  Object.freeze({ id: "theme", label: "按主题" }),
  Object.freeze({ id: "mode", label: "按模式" }),
]);

export const TRACK_MODE_FILTERS = Object.freeze([
  Object.freeze({ id: "all", label: "全部模式" }),
  Object.freeze({ id: "竞速", label: "竞速" }),
  Object.freeze({ id: "道具", label: "道具" }),
  Object.freeze({ id: "赛道", label: "赛道" }),
  Object.freeze({ id: "挑战", label: "挑战" }),
  Object.freeze({ id: "特殊", label: "特殊" }),
  Object.freeze({ id: "Boss", label: "Boss" }),
]);

export const ALL_TRACKS_URL_PARAM = "allTracks";

export function isAllTracksParamEnabled(search = "") {
  const params = new URLSearchParams(String(search || ""));
  if (!params.has(ALL_TRACKS_URL_PARAM)) return false;
  const raw = String(params.get(ALL_TRACKS_URL_PARAM) ?? "").trim().toLowerCase();
  return raw === "" || raw === "1" || raw === "true" || raw === "yes" || raw === "all";
}

export function mergeAllTracksManifest(mainManifest = null, allManifest = null) {
  const mainTracks = (mainManifest && mainManifest.tracks) || {};
  const allTracks = (allManifest && allManifest.tracks) || {};
  const merged = { ...mainTracks };
  for (const [id, meta] of Object.entries(allTracks)) {
    if (Object.prototype.hasOwnProperty.call(merged, id)) continue;
    const boundsMin = meta && meta.bounds && Array.isArray(meta.bounds.min)
      ? meta.bounds.min.slice(0, 3) : null;
    const boundsMax = meta && meta.bounds && Array.isArray(meta.bounds.max)
      ? meta.bounds.max.slice(0, 3) : null;
    merged[id] = {
      ...meta,
      cMin: Array.isArray(meta && meta.cMin) ? meta.cMin.slice(0, 3) : boundsMin,
      cMax: Array.isArray(meta && meta.cMax) ? meta.cMax.slice(0, 3) : boundsMax,
      cGroundZ: Number.isFinite(meta && meta.cGroundZ)
        ? meta.cGroundZ
        : (boundsMin && Number.isFinite(boundsMin[2]) ? boundsMin[2] : 0),
      courseGraph: false,
      exhibitOnly: true,
    };
  }
  return {
    ...(mainManifest && typeof mainManifest === "object" ? mainManifest : {}),
    tracks: merged,
    allTracksMerged: true,
  };
}

export function listTrackThemeFilters(tracks = null, options = {}) {
  const allTracks = options && options.allTracks === true;
  const present = tracks ? new Set(Object.keys(tracks).map(trackThemePrefix)) : null;
  const items = [{ id: "all", label: allTracks ? "全部分类" : "全部主题" }];
  if (allTracks) {
    const entries = tracks ? Object.entries(tracks) : [];
    const hasLicense = !tracks || entries.some(([id]) => isLicenseTrack(id));
    const hasHidden = !tracks || entries.some(([id, meta]) =>
      !isLicenseTrack(id) && !hasOfficialTrackName(meta, id));
    const hasExhibitOnly = !tracks || entries.some(([, meta]) => Boolean(meta && meta.exhibitOnly));
    if (hasLicense) items.push({ id: "license", label: EXHIBIT_TRACK_CATEGORY_LABELS.license });
    if (hasHidden) items.push({ id: "hidden", label: EXHIBIT_TRACK_CATEGORY_LABELS.hidden });
    if (hasExhibitOnly) items.push({ id: "exhibitonly", label: "展览扩展 · 自由驾驶" });
  }
  for (const prefix of TRACK_THEME_PRIORITY) {
    if (present && !present.has(prefix)) continue;
    items.push({ id: prefix, label: TRACK_THEME_LABELS[prefix] || prefix });
  }
  if (present) {
    for (const prefix of [...present].sort()) {
      if (TRACK_THEME_PRIORITY.includes(prefix)) continue;
      items.push({ id: prefix, label: TRACK_THEME_LABELS[prefix] || prefix });
    }
  }
  return items;
}

export function normalizeTrackThemeFilter(value) {
  if (!value || value === "all") return "all";
  return String(value).toLowerCase();
}

export function trackMatchesThemeFilter(id, themeFilter, meta = null) {
  if (!themeFilter || themeFilter === "all") return true;
  if (themeFilter === "license") return isLicenseTrack(id);
  if (themeFilter === "hidden") return !isLicenseTrack(id) && !hasOfficialTrackName(meta, id);
  if (themeFilter === "exhibitonly") return Boolean(meta && meta.exhibitOnly === true);
  return trackThemePrefix(id) === themeFilter;
}

export const TRACK_MODE_ORDER = Object.freeze([
  "竞速",
  "道具",
  "赛道",
  "挑战",
  "特殊",
  "Boss",
  "其他",
]);

export function trackThemePrefix(id) {
  return String(id || "").split("_")[0].toLowerCase();
}

export function hasOfficialTrackName(meta, id = "") {
  const display = String(meta?.display || "");
  return display !== "" && display !== id && /[\u3400-\u9fff]/.test(display);
}

export function isLicenseTrack(id) {
  return /_L\d+(?:_|$)/i.test(String(id || ""));
}

export const EXHIBIT_TRACK_CATEGORY_LABELS = Object.freeze({
  playable: "可比赛赛道",
  license: "驾照考试",
  hidden: "隐藏 / 未命名地图",
});

export function exhibitTrackCategory(id, meta = null) {
  if (meta && meta.playable) return "playable";
  if (isLicenseTrack(id)) return "license";
  if (!hasOfficialTrackName(meta, id)) return "hidden";
  return "theme";
}

export function listExhibitTrackThemeFilters(tracks = null) {
  const base = listTrackThemeFilters(tracks);
  const entries = tracks ? Object.entries(tracks) : [];
  const hasLicense = !tracks || entries.some(([id, meta]) => exhibitTrackCategory(id, meta) === "license");
  const hasHidden = !tracks || entries.some(([id, meta]) => exhibitTrackCategory(id, meta) === "hidden");
  const items = [{ id: "all", label: "全部分类" }];
  if (hasLicense) items.push({ id: "license", label: EXHIBIT_TRACK_CATEGORY_LABELS.license });
  if (hasHidden) items.push({ id: "hidden", label: EXHIBIT_TRACK_CATEGORY_LABELS.hidden });
  for (const item of base) {
    if (item.id === "all") continue;
    items.push(item);
  }
  return items;
}

export function exhibitTrackMatchesThemeFilter(id, meta, themeFilter) {
  if (!themeFilter || themeFilter === "all") return true;
  if (themeFilter === "license") return exhibitTrackCategory(id, meta) === "license";
  if (themeFilter === "hidden") return exhibitTrackCategory(id, meta) === "hidden";
  return trackMatchesThemeFilter(id, themeFilter);
}

export function trackThemeLabel(id, meta = null) {
  const prefix = trackThemePrefix(id);
  if (TRACK_THEME_LABELS[prefix]) return TRACK_THEME_LABELS[prefix];
  const display = meta && meta.display ? String(meta.display) : "";
  const firstToken = display.split(/\s+/)[0];
  if (firstToken && /[\u4e00-\u9fff]/.test(firstToken)) return firstToken;
  return prefix || "其他";
}

export function formatIdPrefixedLabel(id, label) {
  const value = String(id || "").trim();
  const text = String(label || "");
  if (!value || !text || text === value || text.startsWith(`${value} `)) return text;
  return `${value} ${text}`;
}

export function trackSearchKey(id, meta = null) {
  const prefix = trackThemePrefix(id);
  const category = exhibitTrackCategory(id, meta);
  const aliases = TRACK_THEME_ALIASES[prefix];
  const aliasText = Array.isArray(aliases) ? aliases.join(" ") : (aliases || "");
  return [
    id,
    meta && meta.display,
    meta && meta.displayOriginal,
    meta && meta.mode,
    TRACK_THEME_LABELS[prefix] || "",
    aliasText,
    category === "license" ? "驾照 驾照考试 license" : "",
    category === "hidden" ? "隐藏 未命名 hidden unnamed" : "",
    meta && meta.exhibitOnly ? "展览 展览扩展 自由驾驶 exhibit" : "",
  ].filter(Boolean).join(" ").toLowerCase();
}

export function normalizeTrackGroupBy(value) {
  return TRACK_GROUP_MODES.some((mode) => mode.id === value) ? value : "theme";
}

export function normalizeTrackModeFilter(value) {
  return TRACK_MODE_FILTERS.some((filter) => filter.id === value) ? value : "all";
}

export function trackMatchesModeFilter(meta, modeFilter) {
  if (!modeFilter || modeFilter === "all") return true;
  const mode = (meta && meta.mode) || "赛道";
  if (modeFilter === "other") return mode !== "竞速" && mode !== "道具";
  return mode === modeFilter;
}

export function collectTrackGroups(tracks = {}, options = {}) {
  const groupBy = normalizeTrackGroupBy(options.groupBy);
  const allTracks = options && options.allTracks === true;
  const entries = Object.entries(tracks || {}).sort((a, b) => {
    const ia = FEATURED_TRACK_ORDER.indexOf(a[0]);
    const ib = FEATURED_TRACK_ORDER.indexOf(b[0]);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return naturalCompare(a[0], b[0]);
  });

  const groupMap = new Map();
  for (const [id, meta] of entries) {
    const prefix = trackThemePrefix(id);
    const mode = (meta && meta.mode) || "赛道";
    let groupKey = groupBy === "mode" ? mode : prefix;
    let label = groupBy === "mode" ? mode : trackThemeLabel(id, meta);
    if (allTracks && groupBy === "theme") {
      if (isLicenseTrack(id)) {
        groupKey = "license";
        label = EXHIBIT_TRACK_CATEGORY_LABELS.license;
      } else if (!hasOfficialTrackName(meta, id)) {
        groupKey = "hidden";
        label = EXHIBIT_TRACK_CATEGORY_LABELS.hidden;
      }
    }
    if (!groupMap.has(groupKey)) {
      groupMap.set(groupKey, { key: groupKey, label, items: [] });
    }
    groupMap.get(groupKey).items.push({
      id,
      meta,
      prefix,
      mode,
      themeLabel: trackThemeLabel(id, meta),
      searchKey: trackSearchKey(id, meta),
    });
  }

  const themeOrder = allTracks
    ? [...TRACK_THEME_PRIORITY, "license", "hidden"]
    : TRACK_THEME_PRIORITY;
  const order = groupBy === "mode" ? TRACK_MODE_ORDER : themeOrder;
  const groups = [...groupMap.values()].sort((a, b) => {
    const ia = order.indexOf(a.key);
    const ib = order.indexOf(b.key);
    if (ia !== ib) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return a.label.localeCompare(b.label, "zh-CN");
  });

  return { groups, total: entries.length };
}

export function collectExhibitTrackGroups(tracks = {}, options = {}) {
  const themeFilter = normalizeTrackThemeFilter(options.themeFilter);
  const modeFilter = normalizeTrackModeFilter(options.modeFilter);
  const needle = String(options.query || "").trim().toLowerCase();
  const selectedId = options.selectedId || null;

  const rawEntries = Object.entries(tracks || {});
  const total = rawEntries.length;

  const makeItem = (id, meta) => {
    const prefix = trackThemePrefix(id);
    const category = exhibitTrackCategory(id, meta);
    const display = (meta && meta.display) || id;
    return {
      id,
      meta,
      prefix,
      category,
      display,
      themeLabel: trackThemeLabel(id, meta),
      searchKey: trackSearchKey(id, meta),
    };
  };

  const matchedItems = [];
  let selectedItem = null;
  let selectedMatched = false;

  for (const [id, meta] of rawEntries) {
    const item = makeItem(id, meta);
    if (selectedId && id === selectedId) selectedItem = item;
    if (needle && !item.searchKey.includes(needle)) continue;
    if (!exhibitTrackMatchesThemeFilter(id, meta, themeFilter)) continue;
    if (!trackMatchesModeFilter(meta, modeFilter)) continue;
    matchedItems.push(item);
    if (selectedId && id === selectedId) selectedMatched = true;
  }

  const playable = [];
  const themeMap = new Map();
  const license = [];
  const hidden = [];

  for (const item of matchedItems) {
    if (item.category === "playable") {
      playable.push(item);
    } else if (item.category === "license") {
      license.push(item);
    } else if (item.category === "hidden") {
      hidden.push(item);
    } else {
      const key = item.prefix || "other";
      if (!themeMap.has(key)) {
        themeMap.set(key, {
          key: `theme:${key}`,
          themePrefix: key,
          label: `展览 · ${item.themeLabel}`,
          items: [],
        });
      }
      themeMap.get(key).items.push(item);
    }
  }

  playable.sort((a, b) => {
    const ia = EXHIBIT_PLAYABLE_TRACK_ORDER.indexOf(a.id);
    const ib = EXHIBIT_PLAYABLE_TRACK_ORDER.indexOf(b.id);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return a.display.localeCompare(b.display, "zh-CN") || naturalCompare(a.id, b.id);
  });

  const themeGroups = [...themeMap.values()].sort((a, b) => {
    const ia = TRACK_THEME_PRIORITY.indexOf(a.themePrefix);
    const ib = TRACK_THEME_PRIORITY.indexOf(b.themePrefix);
    if (ia !== ib) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return a.label.localeCompare(b.label, "zh-CN");
  });
  for (const group of themeGroups) {
    group.items.sort((a, b) =>
      a.display.localeCompare(b.display, "zh-CN") || naturalCompare(a.id, b.id));
  }

  license.sort((a, b) => naturalCompare(a.id, b.id));
  hidden.sort((a, b) => naturalCompare(a.id, b.id));

  const groups = [];
  if (selectedItem && !selectedMatched) {
    groups.push({
      key: "current",
      label: "当前选择",
      sticky: true,
      items: [selectedItem],
    });
  }
  if (playable.length) {
    groups.push({
      key: "playable",
      label: EXHIBIT_TRACK_CATEGORY_LABELS.playable,
      items: playable,
    });
  }
  for (const group of themeGroups) {
    groups.push({
      key: group.key,
      label: group.label,
      items: group.items,
    });
  }
  if (license.length) {
    groups.push({
      key: "license",
      label: EXHIBIT_TRACK_CATEGORY_LABELS.license,
      items: license,
    });
  }
  if (hidden.length) {
    groups.push({
      key: "hidden",
      label: EXHIBIT_TRACK_CATEGORY_LABELS.hidden,
      items: hidden,
    });
  }

  return { groups, total, matched: matchedItems.length };
}

// ---------------------------------------------------------------------------
// 4. Driver display names
// ---------------------------------------------------------------------------

function lookupDriverCnByKey(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return OFFICIAL_DRIVER_NAMES_CN[trimmed] ||
    DRIVER_NAMES_CN_LOWER[trimmed.toLowerCase()] ||
    "";
}

export function getDriverDisplayNameCn(driverId, fallback = "") {
  if (driverId && typeof driverId === "object") {
    const ownCn = typeof driverId.nameCn === "string" ? driverId.nameCn.trim() : "";
    if (ownCn) return ownCn;
    const fromId = lookupDriverCnByKey(driverId.id) || lookupDriverCnByKey(driverId.name);
    if (fromId) return fromId;
  } else {
    const direct = lookupDriverCnByKey(driverId);
    if (direct) return direct;
  }

  if (fallback && typeof fallback === "object") {
    const fbCn = typeof fallback.nameCn === "string" ? fallback.nameCn.trim() : "";
    if (fbCn) return fbCn;
    const fromFb = lookupDriverCnByKey(fallback.id) || lookupDriverCnByKey(fallback.name);
    if (fromFb) return fromFb;
    const fbName = typeof fallback.name === "string" ? fallback.name.trim() : "";
    if (fbName) return fbName;
  } else if (typeof fallback === "string") {
    const fbTrim = fallback.trim();
    if (fbTrim) {
      const fromFb = lookupDriverCnByKey(fbTrim);
      if (fromFb) return fromFb;
      return fbTrim;
    }
  }

  if (driverId && typeof driverId === "object") {
    const ownName = typeof driverId.name === "string" ? driverId.name.trim() : "";
    if (ownName) return ownName;
    const ownId = typeof driverId.id === "string" ? driverId.id.trim() : "";
    if (ownId) return ownId;
  } else if (typeof driverId === "string" && driverId.trim()) {
    return driverId.trim();
  }

  return "车手";
}
