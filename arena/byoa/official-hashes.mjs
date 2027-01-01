#!/usr/bin/env node
/**
 * ReKart Arena official physics hash manifest generator & BYOA verifier.
 *
 * Schema: `rekart-arena-official-hashes/v1`
 * Zero external dependencies (pure Node.js built-ins).
 *
 * Privacy & compliance invariants:
 * - Legal kart IDs are NEVER stored in plaintext in `official-hashes.json`:
 *   `kartsByIdHash` maps `sha256(lowercase(kartId)) -> sha256(canonicalPhysicsOnlyKart)`.
 * - Zero commercial asset bytes, decryption keys, or raw kart parameter values
 *   are stored in the generated manifest.
 *
 * CLI usage:
 *   node arena/byoa/official-hashes.mjs generate --assets-dir <dir> --out <file> [--demo-dir <dir>]
 *   node arena/byoa/official-hashes.mjs verify --pack <dir> [--hashes <file>] [--blacklist <file>] [--json]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANONICAL_HASH_SCHEMA,
  KART_PHYSICS_SCHEMA,
  TRACK_PHYSICS_SCHEMA,
  countGraphWarpnextElements,
  extractPhysicsTrackWarpConfig,
  hashKartId,
  hashKartPhysics,
  hashTrackPhysicsDetailed,
  sha256File,
} from "./canonical-hash.mjs";

export const OFFICIAL_HASHES_SCHEMA = "rekart-arena-official-hashes/v1";
export const BANNED_KARTS_SCHEMA = "rekart-arena-banned-karts/v1";
export const SERVER_COLLISION_BOUNDS_SOURCE = "server:collision-bounds";

const f32 = Math.fround;
const MAX_COLLISION_HALF_WIDTH_F32 = f32(0.98);
const HEX64_RX = /^[0-9a-f]{64}$/;
const PHYSICS_SENTINEL_ITEM_IDS = new Set([0, 1096, 1097, 1106]);

let cachedDefaultCollisionBounds = null;
let cachedDefaultEngineMeta = null;
let cachedDefaultKsvItemIds = null;

function normalizeZeroNum(n) {
  return Object.is(n, -0) ? 0 : n;
}

/**
 * Validate and normalize a collision half-extent pair `{ halfWidth, halfLength }`
 * using strict IEEE-754 float32 math and the official 0.98 m half-width cap.
 */
export function normalizeCollisionBounds(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawW = Number(raw.halfWidth);
  const rawL = Number(raw.halfLength);
  if (!Number.isFinite(rawW) || !Number.isFinite(rawL) || rawW <= 0 || rawL <= 0) {
    return null;
  }
  const wF32 = f32(rawW);
  const clampedW = wF32 < MAX_COLLISION_HALF_WIDTH_F32 ? wF32 : MAX_COLLISION_HALF_WIDTH_F32;
  const lF32 = f32(rawL);
  if (!Number.isFinite(clampedW) || !Number.isFinite(lF32) || clampedW <= 0 || lF32 <= 0) {
    return null;
  }
  return Object.freeze({
    halfWidth: normalizeZeroNum(clampedW),
    halfLength: normalizeZeroNum(lF32),
  });
}

function getDefaultCollisionBoundsMap() {
  if (!fs.existsSync(DEFAULT_HASHES_PATH)) return null;
  const st = fs.statSync(DEFAULT_HASHES_PATH);
  if (
    cachedDefaultCollisionBounds &&
    cachedDefaultCollisionBounds.mtimeMs === st.mtimeMs &&
    cachedDefaultCollisionBounds.size === st.size
  ) {
    return cachedDefaultCollisionBounds.map;
  }
  const manifest = JSON.parse(fs.readFileSync(DEFAULT_HASHES_PATH, "utf8"));
  const rawTable =
    manifest && manifest.kartCollisionBoundsByIdHash && typeof manifest.kartCollisionBoundsByIdHash === "object"
      ? manifest.kartCollisionBoundsByIdHash
      : null;
  const map = new Map();
  if (rawTable) {
    for (const [idHash, val] of Object.entries(rawTable)) {
      const norm = normalizeCollisionBounds(val);
      if (norm && HEX64_RX.test(idHash)) {
        map.set(idHash, norm);
      }
    }
  }
  cachedDefaultCollisionBounds = { mtimeMs: st.mtimeMs, size: st.size, map };
  return map;
}

/**
 * Look up server-calibrated collision half-extents `{ halfWidth, halfLength }`
 * for a kart by its hashed ID (`sha256(lowercase(kartId))`).
 * Returns `null` for karts that use client `model.1s` bounds or `"demo_kart"`.
 */
export function lookupOfficialKartCollisionBounds(
  kartId,
  { hashManifest = null, kartIdSha256 = null } = {}
) {
  const cleanId = typeof kartId === "string" ? kartId.trim() : "";
  if (cleanId.toLowerCase() === "demo_kart") return null;

  let idHash = null;
  if (typeof kartIdSha256 === "string" && HEX64_RX.test(kartIdSha256.trim().toLowerCase())) {
    idHash = kartIdSha256.trim().toLowerCase();
  } else if (cleanId) {
    idHash = hashKartId(cleanId);
  }
  if (!idHash) return null;

  if (hashManifest && typeof hashManifest === "object") {
    const rawTable = hashManifest.kartCollisionBoundsByIdHash;
    if (!rawTable || typeof rawTable !== "object") return null;
    return Object.prototype.hasOwnProperty.call(rawTable, idHash)
      ? normalizeCollisionBounds(rawTable[idHash])
      : null;
  }

  const map = getDefaultCollisionBoundsMap();
  return map ? map.get(idHash) || null : null;
}

/**
 * Validate and normalize privacy-preserving kart engine metadata
 * `{ engineGrade, itemId }` (only physics-relevant sentinel itemIds are retained).
 */
export function normalizeKartEngineMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const grade = Number(raw.engineGrade);
  if (!Number.isInteger(grade) || grade < 0 || grade > 99) return null;
  const rawItemId = raw.itemId;
  const itemId =
    Number.isInteger(rawItemId) && PHYSICS_SENTINEL_ITEM_IDS.has(rawItemId)
      ? rawItemId
      : null;
  return Object.freeze({ engineGrade: grade, itemId });
}

function getDefaultEngineMetaMap() {
  if (!fs.existsSync(DEFAULT_HASHES_PATH)) return null;
  const st = fs.statSync(DEFAULT_HASHES_PATH);
  if (
    cachedDefaultEngineMeta &&
    cachedDefaultEngineMeta.mtimeMs === st.mtimeMs &&
    cachedDefaultEngineMeta.size === st.size
  ) {
    return cachedDefaultEngineMeta.map;
  }
  const manifest = JSON.parse(fs.readFileSync(DEFAULT_HASHES_PATH, "utf8"));
  const rawTable =
    manifest && manifest.kartEngineMetaByIdHash && typeof manifest.kartEngineMetaByIdHash === "object"
      ? manifest.kartEngineMetaByIdHash
      : null;
  const map = new Map();
  if (rawTable) {
    for (const [idHash, val] of Object.entries(rawTable)) {
      const norm = normalizeKartEngineMeta(val);
      if (norm && HEX64_RX.test(idHash)) {
        map.set(idHash, norm);
      }
    }
  }
  cachedDefaultEngineMeta = { mtimeMs: st.mtimeMs, size: st.size, map };
  return map;
}

/**
 * Look up official kart engine metadata `{ engineGrade, itemId }` by hashed ID
 * (`sha256(lowercase(kartId))`). Zero plaintext kart IDs are stored in the manifest.
 */
export function lookupOfficialKartEngineMeta(
  kartId,
  { hashManifest = null, kartIdSha256 = null } = {}
) {
  const cleanId = typeof kartId === "string" ? kartId.trim() : "";
  if (cleanId.toLowerCase() === "demo_kart") return null;

  let idHash = null;
  if (typeof kartIdSha256 === "string" && HEX64_RX.test(kartIdSha256.trim().toLowerCase())) {
    idHash = kartIdSha256.trim().toLowerCase();
  } else if (cleanId) {
    idHash = hashKartId(cleanId);
  }
  if (!idHash) return null;

  if (hashManifest && typeof hashManifest === "object") {
    const rawTable = hashManifest.kartEngineMetaByIdHash;
    if (!rawTable || typeof rawTable !== "object") return null;
    return Object.prototype.hasOwnProperty.call(rawTable, idHash)
      ? normalizeKartEngineMeta(rawTable[idHash])
      : null;
  }

  const map = getDefaultEngineMetaMap();
  return map ? map.get(idHash) || null : null;
}

function getDefaultKsvItemIdMaps() {
  if (!fs.existsSync(DEFAULT_HASHES_PATH)) return null;
  const st = fs.statSync(DEFAULT_HASHES_PATH);
  if (
    cachedDefaultKsvItemIds &&
    cachedDefaultKsvItemIds.mtimeMs === st.mtimeMs &&
    cachedDefaultKsvItemIds.size === st.size
  ) {
    return cachedDefaultKsvItemIds;
  }
  const manifest = JSON.parse(fs.readFileSync(DEFAULT_HASHES_PATH, "utf8"));
  const kartMap = new Map();
  const rawKarts =
    manifest && manifest.kartItemIdByIdHash && typeof manifest.kartItemIdByIdHash === "object"
      ? manifest.kartItemIdByIdHash
      : null;
  if (rawKarts) {
    for (const [idHash, val] of Object.entries(rawKarts)) {
      if (HEX64_RX.test(idHash) && Number.isInteger(val) && val > 0 && val <= 0xffff) {
        kartMap.set(idHash, val);
      }
    }
  }
  const charMap = new Map();
  const rawChars =
    manifest && manifest.characterItemIdByIdHash && typeof manifest.characterItemIdByIdHash === "object"
      ? manifest.characterItemIdByIdHash
      : null;
  if (rawChars) {
    for (const [idHash, val] of Object.entries(rawChars)) {
      if (HEX64_RX.test(idHash) && Number.isInteger(val) && val > 0 && val <= 0xffff) {
        charMap.set(idHash, val);
      }
    }
  }
  cachedDefaultKsvItemIds = { mtimeMs: st.mtimeMs, size: st.size, kartMap, charMap };
  return cachedDefaultKsvItemIds;
}

/**
 * Look up privacy-preserving numeric official kart `itemId` (`1..65535`) by hashed ID
 * (`sha256(lowercase(kartId))`) for `.ksv` replay export inside air-gapped Judge containers.
 * Returns `0` when unknown.
 */
export function lookupOfficialKartItemId(
  kartId,
  { hashManifest = null, kartIdSha256 = null } = {}
) {
  const cleanId = typeof kartId === "string" ? kartId.trim() : "";
  if (cleanId.toLowerCase() === "demo_kart") return 0;

  let idHash = null;
  if (typeof kartIdSha256 === "string" && HEX64_RX.test(kartIdSha256.trim().toLowerCase())) {
    idHash = kartIdSha256.trim().toLowerCase();
  } else if (cleanId) {
    idHash = hashKartId(cleanId);
  }
  if (!idHash) return 0;

  if (hashManifest && typeof hashManifest === "object") {
    const rawTable = hashManifest.kartItemIdByIdHash;
    if (!rawTable || typeof rawTable !== "object") return 0;
    const v = Object.prototype.hasOwnProperty.call(rawTable, idHash) ? rawTable[idHash] : 0;
    return Number.isInteger(v) && v > 0 && v <= 0xffff ? v : 0;
  }

  const maps = getDefaultKsvItemIdMaps();
  return maps ? maps.kartMap.get(idHash) || 0 : 0;
}

/**
 * Look up privacy-preserving numeric official character `itemId` (`1..65535`) by hashed ID
 * (`sha256(lowercase(driverId))`) for `.ksv` replay export inside air-gapped Judge containers.
 * Returns `0` when unknown.
 */
export function lookupOfficialCharacterItemId(
  driverId,
  { hashManifest = null } = {}
) {
  const cleanId = typeof driverId === "string" ? driverId.trim() : "";
  if (!cleanId || cleanId.toLowerCase() === "demo_driver") return 0;
  const idHash = hashKartId(cleanId);

  if (hashManifest && typeof hashManifest === "object") {
    const rawTable = hashManifest.characterItemIdByIdHash;
    if (!rawTable || typeof rawTable !== "object") return 0;
    const v = Object.prototype.hasOwnProperty.call(rawTable, idHash) ? rawTable[idHash] : 0;
    return Number.isInteger(v) && v > 0 && v <= 0xffff ? v : 0;
  }

  const maps = getDefaultKsvItemIdMaps();
  return maps ? maps.charMap.get(idHash) || 0 : 0;
}

/**
 * Apply official server-calibrated collision half-extents to a kart physics
 * specification when the kart has an entry in `kartCollisionBoundsByIdHash`.
 * Strictly pure (zero global state mutation); used by BYOA converters, pack
 * initialization, and canonical physics hashing.
 */
export function applyOfficialKartCollisionBounds(
  kartId,
  kartJson,
  { hashManifest = null, kartIdSha256 = null } = {}
) {
  if (!kartJson || typeof kartJson !== "object" || Array.isArray(kartJson)) {
    return { kart: kartJson, overridden: false, changed: false, bounds: null };
  }
  const bounds = lookupOfficialKartCollisionBounds(kartId, { hashManifest, kartIdSha256 });
  if (!bounds) {
    return { kart: kartJson, overridden: false, changed: false, bounds: null };
  }
  const prevGeom =
    kartJson.geometry && typeof kartJson.geometry === "object" && !Array.isArray(kartJson.geometry)
      ? kartJson.geometry
      : {};
  const changed =
    prevGeom.halfWidth !== bounds.halfWidth || prevGeom.halfLength !== bounds.halfLength;
  const nextKart = {
    ...kartJson,
    geometry: {
      ...prevGeom,
      halfWidth: bounds.halfWidth,
      halfLength: bounds.halfLength,
    },
  };
  return { kart: nextKart, overridden: true, changed, bounds };
}

/**
 * Pure runtime kart specification resolver shared across all Arena physics
 * loaders (`verify`, `train`, `replay`, `verify-physics`, Standard Judge, and
 * Confidential Judge).
 *
 * Composes:
 *   1. Official collision half-extents (`kartCollisionBoundsByIdHash`), AND
 *   2. Explicit physics engine generation (`engineGrade`) and physics-sentinel
 *      `itemId` (`0 | 1096 | 1097 | 1106`) from `kartEngineMetaByIdHash`.
 *
 * Zero global mutable state (`KART_CATALOG_TUPLES` is never mutated); passes
 * explicit fields directly to `rekart-phys-backend.js`.
 */
export function resolveOfficialKartRuntimeSpec(
  kartId,
  kartJson,
  { hashManifest = null, kartIdSha256 = null } = {}
) {
  if (!kartJson || typeof kartJson !== "object" || Array.isArray(kartJson)) {
    return {
      kart: kartJson,
      boundsOverridden: false,
      engineMetaApplied: false,
      bounds: null,
      engineMeta: null,
    };
  }
  const boundsRes = applyOfficialKartCollisionBounds(kartId, kartJson, {
    hashManifest,
    kartIdSha256,
  });
  const engineMeta = lookupOfficialKartEngineMeta(kartId, {
    hashManifest,
    kartIdSha256,
  });
  let nextKart = boundsRes.kart;
  let engineMetaApplied = false;
  if (engineMeta) {
    const needGrade = !Number.isInteger(nextKart.engineGrade);
    const needItemId = !Number.isInteger(nextKart.itemId) && engineMeta.itemId !== null;
    if (needGrade || needItemId) {
      nextKart = {
        ...nextKart,
        ...(needGrade ? { engineGrade: engineMeta.engineGrade } : {}),
        ...(needItemId ? { itemId: engineMeta.itemId } : {}),
      };
      engineMetaApplied = true;
    }
  }
  return {
    kart: nextKart,
    boundsOverridden: boundsRes.overridden,
    engineMetaApplied,
    bounds: boundsRes.bounds,
    engineMeta,
  };
}

/**
 * Licensed third-party crossover theme prefixes excluded completely from
 * `official-hashes.json` and all competition track pools.
 */
export const EXCLUDED_CROSSOVER_THEMES = Object.freeze([
  "transformer",
]);

export function isExcludedCrossoverTrack(trackId) {
  const raw = String(trackId || "").trim();
  if (!raw) return false;
  const theme = raw.split("_")[0].toLowerCase();
  return EXCLUDED_CROSSOVER_THEMES.includes(theme);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HASHES_PATH = path.join(__dirname, "official-hashes.json");
export const DEFAULT_BLACKLIST_PATH = path.join(__dirname, "banned-karts.json");

const MODE_NORMALIZATION = Object.freeze({
  "\u7ade\u901f": "speed",
  "\u9053\u5177": "item",
  "\u7279\u6b8a": "special",
  "\u6311\u6218": "challenge",
  "\u8d5b\u9053": "course",
  Boss: "boss",
  boss: "boss",
  speed: "speed",
  item: "item",
  special: "special",
  challenge: "challenge",
  course: "course",
});

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function normalizeTrackMode(rawMode) {
  if (typeof rawMode !== "string" || !rawMode.trim()) return "unknown";
  const key = rawMode.trim();
  return MODE_NORMALIZATION[key] || MODE_NORMALIZATION[key.toLowerCase()] || "other";
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function resolveFileInPack(packDir, relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) return null;
  const clean = relPath.replace(/^\/+/, "");
  const full = path.resolve(packDir, clean);
  const root = path.resolve(packDir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return full;
}

/**
 * Load optional shared physics metadata tables from a pack directory.
 */
export function loadPackPhysicsTables(packDir) {
  return {
    tracksManifest: readJsonIfExists(path.join(packDir, "tracks.json")),
    trackStart: readJsonIfExists(path.join(packDir, "track-start.json")),
    trackProperties: readJsonIfExists(path.join(packDir, "track-properties.json")),
    trackSurfaces: readJsonIfExists(path.join(packDir, "track-surfaces.json")),
    railPolyline: readJsonIfExists(path.join(packDir, "rail-polyline.json")),
    railSurfaces: readJsonIfExists(path.join(packDir, "rail-surfaces.json")),
    warpConfig: readJsonIfExists(path.join(packDir, "warp-config.json")),
    warpCameras: readJsonIfExists(path.join(packDir, "warpnext-cameras.json")),
    packManifest: readJsonIfExists(path.join(packDir, "pack.manifest.json")),
    arenaPack: readJsonIfExists(path.join(packDir, "arena-pack.json")),
  };
}

/**
 * Resolve canonical per-track `<warp>` physics metadata from loaded pack tables
 * (`warp-config.json.tracks[trackId]`, with read-only fallback to
 * `warpnext-cameras.json.warpConfig[trackId]`).
 * Returns `null` when absent.
 */
export function resolvePackTrackWarpConfig(trackId, tables) {
  if (!trackId || !tables || typeof tables !== "object") return null;
  const fromWarpDoc =
    tables.warpConfig &&
    tables.warpConfig.tracks &&
    typeof tables.warpConfig.tracks === "object" &&
    Object.prototype.hasOwnProperty.call(tables.warpConfig.tracks, trackId)
      ? tables.warpConfig.tracks[trackId]
      : null;
  const fromCamsDoc =
    fromWarpDoc === null &&
    tables.warpCameras &&
    tables.warpCameras.warpConfig &&
    typeof tables.warpCameras.warpConfig === "object" &&
    Object.prototype.hasOwnProperty.call(tables.warpCameras.warpConfig, trackId)
      ? tables.warpCameras.warpConfig[trackId]
      : null;
  const raw = fromWarpDoc !== null ? fromWarpDoc : fromCamsDoc;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return extractPhysicsTrackWarpConfig(raw);
}

/**
 * Count `warpnext` portal edges present in a track's physics components
 * (`graph_<id>.json` or `rail-polyline.json.elementGraphs[id]`).
 */
export function getTrackComponentsWarpEdgeCount(components) {
  if (!components || typeof components !== "object") return 0;
  return Math.max(
    countGraphWarpnextElements(components.graph),
    countGraphWarpnextElements(components.railGraph)
  );
}

/**
 * Collect physics-only components for a single track from a pack directory.
 * Visual/audio files (`tracktex_*.json`, `audio_*.json`, textures, skydomes)
 * are deliberately ignored.
 */
export function collectTrackPhysicsComponents(packDir, trackId, trackEntry, tables) {
  const components = {};
  if (trackEntry && typeof trackEntry === "object") {
    components.manifest = trackEntry;
  }

  if (trackEntry && typeof trackEntry.ktkz === "string" && trackEntry.ktkz.length > 0) {
    const ktkzPath = resolveFileInPack(packDir, trackEntry.ktkz);
    if (!ktkzPath || !fs.existsSync(ktkzPath)) {
      throw new Error(`Track "${trackId}" missing geometry file: ${trackEntry.ktkz}`);
    }
    components.ktkz = { filePath: ktkzPath };
  }

  const graphPath = path.join(packDir, "tracks", `graph_${trackId}.json`);
  if (fs.existsSync(graphPath)) {
    components.graph = JSON.parse(fs.readFileSync(graphPath, "utf8"));
  }

  const obsPath = path.join(packDir, "tracks", `obs_${trackId}.obsz`);
  if (fs.existsSync(obsPath)) {
    components.obs = { filePath: obsPath };
  }

  const startRec = tables.trackStart && tables.trackStart.tracks && tables.trackStart.tracks[trackId];
  if (startRec && typeof startRec === "object") {
    components.startPose = startRec;
  }

  const propRec = tables.trackProperties && tables.trackProperties.tracks && tables.trackProperties.tracks[trackId];
  if (propRec && typeof propRec === "object") {
    components.properties = propRec;
  }

  const surfRec = tables.trackSurfaces && tables.trackSurfaces.tracks && tables.trackSurfaces.tracks[trackId];
  if (surfRec && typeof surfRec === "object") {
    components.surfaces = surfRec;
  }

  const railPoly = tables.railPolyline && tables.railPolyline.tracks && tables.railPolyline.tracks[trackId];
  if (railPoly && typeof railPoly === "object") {
    components.railPolyline = railPoly;
  }

  const railGraph = tables.railPolyline && tables.railPolyline.elementGraphs && tables.railPolyline.elementGraphs[trackId];
  if (railGraph && typeof railGraph === "object") {
    components.railGraph = railGraph;
  }

  const railSurf = tables.railSurfaces && tables.railSurfaces.tracks && tables.railSurfaces.tracks[trackId];
  if (railSurf && typeof railSurf === "object") {
    components.railSurfaces = railSurf;
  }

  return components;
}

/**
 * Hash the built-in CC0 Demo Pack for offline verification.
 */
export function computeDemoPackHashes(demoPackDir) {
  if (!demoPackDir || !fs.existsSync(demoPackDir)) return null;
  const manifestPath = path.join(demoPackDir, "pack.manifest.json");
  const kartPath = path.join(demoPackDir, "karts", "demo_kart.json");
  const tracksPath = path.join(demoPackDir, "tracks.json");
  if (!fs.existsSync(kartPath)) {
    throw new Error(`Demo pack missing karts/demo_kart.json at ${demoPackDir}`);
  }

  const demoKartJson = JSON.parse(fs.readFileSync(kartPath, "utf8"));
  const demoTracksDoc = readJsonIfExists(tracksPath);
  const demoTrackId = "demo_R01";
  const demoTrackEntry =
    demoTracksDoc && demoTracksDoc.tracks && demoTracksDoc.tracks[demoTrackId]
      ? demoTracksDoc.tracks[demoTrackId]
      : null;
  const trackDetail = demoTrackEntry
    ? hashTrackPhysicsDetailed({ manifest: demoTrackEntry })
    : null;

  return {
    packId: "rekart-demo-pack",
    license: "CC0-1.0",
    kartId: "demo_kart",
    kartIdSha256: hashKartId("demo_kart"),
    kartFileSha256: sha256File(kartPath),
    kartPhysicsSha256: hashKartPhysics(demoKartJson),
    trackId: demoTrackId,
    trackPhysicsSha256: trackDetail ? trackDetail.sha256 : null,
    trackHashScope: trackDetail ? trackDetail.hashScope : [],
    packManifestSha256: fs.existsSync(manifestPath) ? sha256File(manifestPath) : null,
  };
}

/**
 * Generate an `official-hashes.json` object from a mounted local AssetPack directory,
 * optionally merging legacy client alternates (`legacyAssetsDir`) into
 * `tracks[id].acceptedSha256` and `kartsAltByIdHash` so BOTH latest and legacy
 * classic clients verify cleanly.
 */
export function generateOfficialHashes({ assetsDir, legacyAssetsDir = null, demoPackDir = null } = {}) {
  if (!assetsDir || !fs.existsSync(assetsDir)) {
    throw new Error(`Assets directory does not exist: ${assetsDir}`);
  }

  const tables = loadPackPhysicsTables(assetsDir);
  if (!tables.tracksManifest || !tables.tracksManifest.tracks) {
    throw new Error(`Missing tracks.json in assets directory: ${assetsDir}`);
  }

  const rawTrackIds = Object.keys(tables.tracksManifest.tracks).sort(compareAscii);
  const tracks = {};
  let excludedCrossoverTracks = 0;
  let includedTrackCount = 0;
  for (const trackId of rawTrackIds) {
    if (!/^[A-Za-z0-9_.-]+$/.test(trackId)) {
      throw new Error(`Unexpected trackId character set: "${trackId}"`);
    }
    if (isExcludedCrossoverTrack(trackId)) {
      excludedCrossoverTracks += 1;
      continue;
    }
    const entry = tables.tracksManifest.tracks[trackId];
    const components = collectTrackPhysicsComponents(assetsDir, trackId, entry, tables);
    const { sha256, hashScope } = hashTrackPhysicsDetailed(components);
    tracks[trackId] = {
      sha256,
      mode: normalizeTrackMode(entry.mode),
      hashScope,
    };
    includedTrackCount += 1;
  }

  const kartsDir = path.join(assetsDir, "karts");
  if (!fs.existsSync(kartsDir)) {
    throw new Error(`Missing karts/ directory in assets directory: ${assetsDir}`);
  }
  const kartFiles = fs
    .readdirSync(kartsDir)
    .filter((f) => f.endsWith(".json"))
    .sort(compareAscii);

  // Hash kart IDs and sort strictly by hashed key so zero plaintext kart names
  // or alphabetical ordering leaks into the manifest.
  const kartMap = new Map();
  const kartBoundsMap = new Map();
  for (const file of kartFiles) {
    const kartId = file.slice(0, -".json".length);
    const idHash = hashKartId(kartId);
    if (kartMap.has(idHash)) {
      throw new Error(`Duplicate kart ID hash detected for "${kartId}"`);
    }
    const kartJson = JSON.parse(fs.readFileSync(path.join(kartsDir, file), "utf8"));
    if (kartJson && kartJson.geometry && kartJson.geometry.source === SERVER_COLLISION_BOUNDS_SOURCE) {
      const normBounds = normalizeCollisionBounds(kartJson.geometry);
      if (normBounds) {
        kartBoundsMap.set(idHash, { halfWidth: normBounds.halfWidth, halfLength: normBounds.halfLength });
      }
    }
    const physSha = hashKartPhysics(kartJson);
    kartMap.set(idHash, physSha);
  }

  const kartAltMap = new Map();
  let legacyTrackAlternates = 0;
  let legacyKartAlternates = 0;

  if (legacyAssetsDir && fs.existsSync(legacyAssetsDir)) {
    const legacyTables = loadPackPhysicsTables(legacyAssetsDir);
    if (legacyTables.tracksManifest && legacyTables.tracksManifest.tracks) {
      let legacyExcluded = 0;
      for (const trackId of Object.keys(legacyTables.tracksManifest.tracks).sort(compareAscii)) {
        if (!/^[A-Za-z0-9_.-]+$/.test(trackId)) continue;
        if (isExcludedCrossoverTrack(trackId)) {
          legacyExcluded += 1;
          continue;
        }
        const entry = legacyTables.tracksManifest.tracks[trackId];
        const components = collectTrackPhysicsComponents(legacyAssetsDir, trackId, entry, legacyTables);
        const { sha256, hashScope } = hashTrackPhysicsDetailed(components);
        const legacyMode = normalizeTrackMode(entry.mode);
        if (Object.prototype.hasOwnProperty.call(tracks, trackId)) {
          // Prefer curated mode label from legacy catalog if primary had generic/unknown mode
          if (legacyMode && legacyMode !== "unknown" && legacyMode !== "other") {
            tracks[trackId].mode = legacyMode;
          }
          if (sha256 !== tracks[trackId].sha256) {
            const alts = Array.isArray(tracks[trackId].acceptedSha256)
              ? tracks[trackId].acceptedSha256
              : [];
            if (!alts.includes(sha256)) {
              alts.push(sha256);
              alts.sort(compareAscii);
              tracks[trackId].acceptedSha256 = alts;
              legacyTrackAlternates += 1;
            }
          }
        } else {
          tracks[trackId] = {
            sha256,
            mode: legacyMode,
            hashScope,
          };
          includedTrackCount += 1;
        }
      }
      if (legacyExcluded > excludedCrossoverTracks) {
        excludedCrossoverTracks = legacyExcluded;
      }
    }

    const legacyKartsDir = path.join(legacyAssetsDir, "karts");
    if (fs.existsSync(legacyKartsDir) && fs.statSync(legacyKartsDir).isDirectory()) {
      for (const file of fs.readdirSync(legacyKartsDir).filter((f) => f.endsWith(".json")).sort(compareAscii)) {
        const kartId = file.slice(0, -".json".length);
        const idHash = hashKartId(kartId);
        const kartJson = JSON.parse(fs.readFileSync(path.join(legacyKartsDir, file), "utf8"));
        if (
          !kartBoundsMap.has(idHash) &&
          kartJson &&
          kartJson.geometry &&
          kartJson.geometry.source === SERVER_COLLISION_BOUNDS_SOURCE
        ) {
          const normBounds = normalizeCollisionBounds(kartJson.geometry);
          if (normBounds) {
            kartBoundsMap.set(idHash, { halfWidth: normBounds.halfWidth, halfLength: normBounds.halfLength });
          }
        }
        const physSha = hashKartPhysics(kartJson);
        if (kartMap.has(idHash)) {
          if (kartMap.get(idHash) !== physSha) {
            const alts = kartAltMap.get(idHash) || [];
            if (!alts.includes(physSha)) {
              alts.push(physSha);
              alts.sort(compareAscii);
              kartAltMap.set(idHash, alts);
              legacyKartAlternates += 1;
            }
          }
        } else {
          kartMap.set(idHash, physSha);
        }
      }
    }
  }

  // Sort tracks & karts deterministically by ASCII key
  const sortedTracks = Object.fromEntries(
    Object.keys(tracks)
      .sort(compareAscii)
      .map((id) => [id, tracks[id]])
  );
  const kartHashPairs = Array.from(kartMap.entries()).sort(([a], [b]) => compareAscii(a, b));
  const kartsByIdHash = Object.fromEntries(kartHashPairs);
  const kartAltPairs = Array.from(kartAltMap.entries()).sort(([a], [b]) => compareAscii(a, b));
  const kartsAltByIdHash = kartAltPairs.length > 0 ? Object.fromEntries(kartAltPairs) : undefined;
  const kartBoundsPairs = Array.from(kartBoundsMap.entries()).sort(([a], [b]) => compareAscii(a, b));
  const kartCollisionBoundsByIdHash =
    kartBoundsPairs.length > 0 ? Object.fromEntries(kartBoundsPairs) : undefined;
  const kartEngineMetaByIdHash = extractKartEngineMetaByIdHash(assetsDir, kartsByIdHash);
  const kartEngineMetaCount = kartEngineMetaByIdHash ? Object.keys(kartEngineMetaByIdHash).length : 0;
  const kartItemIdByIdHash = extractKartItemIdByIdHash(assetsDir, kartsByIdHash);
  const kartItemIdCount = kartItemIdByIdHash ? Object.keys(kartItemIdByIdHash).length : 0;
  const characterItemIdByIdHash = extractCharacterItemIdByIdHash(assetsDir);
  const characterItemIdCount = characterItemIdByIdHash ? Object.keys(characterItemIdByIdHash).length : 0;

  const resolvedDemoDir = demoPackDir || path.join(assetsDir, "demo-pack");
  const demoPack = fs.existsSync(resolvedDemoDir)
    ? computeDemoPackHashes(resolvedDemoDir)
    : null;

  const manifestOut = {
    schema: OFFICIAL_HASHES_SCHEMA,
    hashAlgorithm: "sha256",
    canonicalSchema: CANONICAL_HASH_SCHEMA,
    kartPhysicsSchema: KART_PHYSICS_SCHEMA,
    trackPhysicsSchema: TRACK_PHYSICS_SCHEMA,
    excludedCrossoverThemes: [...EXCLUDED_CROSSOVER_THEMES],
    counts: {
      tracks: includedTrackCount,
      karts: kartHashPairs.length,
      excludedCrossoverTracks,
      ...(legacyTrackAlternates > 0 ? { legacyTrackAlternates } : {}),
      ...(legacyKartAlternates > 0 ? { legacyKartAlternates } : {}),
      ...(kartBoundsPairs.length > 0 ? { kartCollisionBoundsOverrides: kartBoundsPairs.length } : {}),
      ...(kartEngineMetaCount > 0 ? { kartEngineMetaEntries: kartEngineMetaCount } : {}),
      ...(kartItemIdCount > 0 ? { kartItemIdEntries: kartItemIdCount } : {}),
      ...(characterItemIdCount > 0 ? { characterItemIdEntries: characterItemIdCount } : {}),
    },
    demoPack,
    tracks: sortedTracks,
    kartsByIdHash,
  };
  if (kartsAltByIdHash) {
    manifestOut.kartsAltByIdHash = kartsAltByIdHash;
  }
  if (kartCollisionBoundsByIdHash) {
    manifestOut.kartCollisionBoundsByIdHash = kartCollisionBoundsByIdHash;
  }
  if (kartEngineMetaByIdHash) {
    manifestOut.kartEngineMetaByIdHash = kartEngineMetaByIdHash;
  }
  if (kartItemIdByIdHash) {
    manifestOut.kartItemIdByIdHash = kartItemIdByIdHash;
  }
  if (characterItemIdByIdHash) {
    manifestOut.characterItemIdByIdHash = characterItemIdByIdHash;
  }
  return manifestOut;
}

function extractKartItemIdByIdHash(assetsDir, kartsByIdHash) {
  const catalogPath = path.join(assetsDir, "catalog-metadata.json");
  if (!fs.existsSync(catalogPath) || !fs.statSync(catalogPath).isFile()) {
    return undefined;
  }
  const catalogDoc = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const tuples =
    catalogDoc && catalogDoc.kartCatalogTuples && typeof catalogDoc.kartCatalogTuples === "object"
      ? catalogDoc.kartCatalogTuples
      : null;
  if (!tuples) return undefined;
  const outMap = new Map();
  for (const [kartId, tuple] of Object.entries(tuples)) {
    if (!Array.isArray(tuple) || !Number.isInteger(tuple[4]) || tuple[4] <= 0 || tuple[4] > 0xffff) continue;
    const idHash = hashKartId(kartId);
    if (!Object.prototype.hasOwnProperty.call(kartsByIdHash, idHash)) continue;
    outMap.set(idHash, tuple[4]);
  }
  if (outMap.size === 0) return undefined;
  return Object.fromEntries(Array.from(outMap.entries()).sort(([a], [b]) => compareAscii(a, b)));
}

function extractCharacterItemIdByIdHash(assetsDir) {
  const charPath = path.join(assetsDir, "character-colors.json");
  if (!fs.existsSync(charPath) || !fs.statSync(charPath).isFile()) {
    return undefined;
  }
  const charDoc = JSON.parse(fs.readFileSync(charPath, "utf8"));
  const chars = charDoc && charDoc.characters && typeof charDoc.characters === "object"
    ? charDoc.characters
    : null;
  if (!chars) return undefined;
  const outMap = new Map();
  for (const [driverId, entry] of Object.entries(chars)) {
    const itemId = entry && entry.itemId;
    if (!Number.isInteger(itemId) || itemId <= 0 || itemId > 0xffff) continue;
    const idHash = hashKartId(driverId);
    if (!outMap.has(idHash)) outMap.set(idHash, itemId);
  }
  if (outMap.size === 0) return undefined;
  return Object.fromEntries(Array.from(outMap.entries()).sort(([a], [b]) => compareAscii(a, b)));
}

/**
 * Deterministically synchronize privacy-preserving hashed KSV item IDs
 * (`kartItemIdByIdHash` & `characterItemIdByIdHash`) from `<assetsDir>`
 * into an existing `official-hashes.json` manifest without touching track/kart hashes.
 */
export function syncKsvItemIdsIntoManifest({ existingManifest, assetsDir } = {}) {
  if (!existingManifest || typeof existingManifest !== "object") {
    throw new Error("syncKsvItemIdsIntoManifest requires existingManifest");
  }
  const kartsByIdHash = existingManifest.kartsByIdHash || {};
  const kartItemIdByIdHash = extractKartItemIdByIdHash(assetsDir, kartsByIdHash);
  const characterItemIdByIdHash = extractCharacterItemIdByIdHash(assetsDir);
  if (!kartItemIdByIdHash || !characterItemIdByIdHash) {
    throw new Error(`Missing catalog-metadata.json or character-colors.json in assets directory: ${assetsDir}`);
  }
  const kartItemIdEntries = Object.keys(kartItemIdByIdHash).length;
  const characterItemIdEntries = Object.keys(characterItemIdByIdHash).length;
  const nextManifest = {
    ...existingManifest,
    counts: {
      ...(existingManifest.counts || {}),
      kartItemIdEntries,
      characterItemIdEntries,
    },
    kartItemIdByIdHash,
    characterItemIdByIdHash,
  };
  return { manifest: nextManifest, kartItemIdEntries, characterItemIdEntries };
}

function extractKartEngineMetaByIdHash(assetsDir, kartsByIdHash) {
  const catalogPath = path.join(assetsDir, "catalog-metadata.json");
  if (!fs.existsSync(catalogPath) || !fs.statSync(catalogPath).isFile()) {
    return undefined;
  }
  const catalogDoc = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const tuples =
    catalogDoc && catalogDoc.kartCatalogTuples && typeof catalogDoc.kartCatalogTuples === "object"
      ? catalogDoc.kartCatalogTuples
      : null;
  if (!tuples) return undefined;
  const metaMap = new Map();
  for (const [kartId, tuple] of Object.entries(tuples)) {
    if (!Array.isArray(tuple) || !Number.isInteger(tuple[1])) continue;
    const idHash = hashKartId(kartId);
    if (!Object.prototype.hasOwnProperty.call(kartsByIdHash, idHash)) continue;
    const entry = { engineGrade: tuple[1] };
    if (Number.isInteger(tuple[4]) && PHYSICS_SENTINEL_ITEM_IDS.has(tuple[4])) {
      entry.itemId = tuple[4];
    }
    metaMap.set(idHash, entry);
  }
  if (metaMap.size === 0) return undefined;
  return Object.fromEntries(Array.from(metaMap.entries()).sort(([a], [b]) => compareAscii(a, b)));
}

/**
 * Deterministically synchronize privacy-preserving kart engine metadata
 * (`engineGrade` and physics sentinel `itemId`) from `<assetsDir>/catalog-metadata.json`
 * into an existing `official-hashes.json` manifest without touching track or kart hashes.
 */
export function syncEngineMetaIntoManifest({ existingManifest, assetsDir } = {}) {
  if (!existingManifest || typeof existingManifest !== "object") {
    throw new Error("syncEngineMetaIntoManifest requires existingManifest");
  }
  const kartsByIdHash = existingManifest.kartsByIdHash || {};
  const kartEngineMetaByIdHash = extractKartEngineMetaByIdHash(assetsDir, kartsByIdHash);
  if (!kartEngineMetaByIdHash) {
    throw new Error(`Missing or empty catalog-metadata.json in assets directory: ${assetsDir}`);
  }
  const engineMetaCount = Object.keys(kartEngineMetaByIdHash).length;
  const nextManifest = {
    ...existingManifest,
    counts: {
      ...(existingManifest.counts || {}),
      kartEngineMetaEntries: engineMetaCount,
    },
    kartEngineMetaByIdHash,
  };
  return { manifest: nextManifest, engineMetaCount };
}

/**
 * Deterministically synchronize server-calibrated collision bounds from an
 * authoritative assets directory (`karts/*.json` with `geometry.source ===
 * "server:collision-bounds"`) into an existing `official-hashes.json` manifest
 * without discarding newer client karts or track hashes.
 */
export function syncCollisionBoundsIntoManifest({ existingManifest, assetsDir } = {}) {
  if (!existingManifest || typeof existingManifest !== "object") {
    throw new Error("syncCollisionBoundsIntoManifest requires existingManifest");
  }
  const kartsDir = path.join(assetsDir, "karts");
  if (!fs.existsSync(kartsDir) || !fs.statSync(kartsDir).isDirectory()) {
    throw new Error(`Missing karts/ directory in assets directory: ${assetsDir}`);
  }
  const nextKartsByIdHash = { ...(existingManifest.kartsByIdHash || {}) };
  const boundsMap = new Map();
  let updatedHashes = 0;

  for (const file of fs.readdirSync(kartsDir).filter((f) => f.endsWith(".json")).sort(compareAscii)) {
    if (file === "karts-index.json") continue;
    const kartId = file.slice(0, -".json".length);
    const doc = JSON.parse(fs.readFileSync(path.join(kartsDir, file), "utf8"));
    if (!doc || !doc.geometry || doc.geometry.source !== SERVER_COLLISION_BOUNDS_SOURCE) continue;
    const normBounds = normalizeCollisionBounds(doc.geometry);
    if (!normBounds) {
      throw new Error(`Invalid server collision bounds on kart "${kartId}"`);
    }
    const idHash = hashKartId(kartId);
    if (!Object.prototype.hasOwnProperty.call(nextKartsByIdHash, idHash)) {
      throw new Error(`Server-bounds kart "${kartId}" missing from existing kartsByIdHash`);
    }
    boundsMap.set(idHash, { halfWidth: normBounds.halfWidth, halfLength: normBounds.halfLength });
    const nextPhysSha = hashKartPhysics(doc);
    if (nextKartsByIdHash[idHash] !== nextPhysSha) {
      nextKartsByIdHash[idHash] = nextPhysSha;
      updatedHashes += 1;
    }
  }

  const sortedKarts = Object.fromEntries(
    Object.entries(nextKartsByIdHash).sort(([a], [b]) => compareAscii(a, b))
  );
  const sortedBounds = Object.fromEntries(
    Array.from(boundsMap.entries()).sort(([a], [b]) => compareAscii(a, b))
  );

  const nextManifest = {
    ...existingManifest,
    counts: {
      ...(existingManifest.counts || {}),
      karts: Object.keys(sortedKarts).length,
      kartCollisionBoundsOverrides: boundsMap.size,
    },
    kartsByIdHash: sortedKarts,
  };
  if (boundsMap.size > 0) {
    nextManifest.kartCollisionBoundsByIdHash = sortedBounds;
  } else {
    delete nextManifest.kartCollisionBoundsByIdHash;
    delete nextManifest.counts.kartCollisionBoundsOverrides;
  }
  return { manifest: nextManifest, boundsCount: boundsMap.size, updatedHashes };
}

function readNestedField(obj, dottedPath) {
  const parts = String(dottedPath || "").split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function matchPredicateRule(rule, kartId, kartJson) {
  if (!rule || typeof rule !== "object") return false;
  if (rule.kind === "id-regex") {
    const rx = new RegExp(rule.pattern, rule.flags || "i");
    return rx.test(String(kartId || ""));
  }
  if (rule.kind === "required-object") {
    const val = readNestedField(kartJson, rule.field);
    return val === null || typeof val !== "object" || Array.isArray(val);
  }
  if (rule.kind === "number-threshold") {
    const val = readNestedField(kartJson, rule.field);
    if (val === undefined || val === null) {
      return rule.failIfMissing === true;
    }
    if (typeof val !== "number" || !Number.isFinite(val)) return true;
    switch (rule.op) {
      case "<=":
        return val <= rule.threshold;
      case "<":
        return val < rule.threshold;
      case ">=":
        return val >= rule.threshold;
      case ">":
        return val > rule.threshold;
      case "==":
        return val === rule.threshold;
      default:
        throw new Error(`Unsupported blacklist predicate op "${rule.op}"`);
    }
  }
  return false;
}

/**
 * Evaluate a kart against `banned-karts.json` (both explicit blacklisted IDs
 * and objective physics/placeholder predicates).
 */
export function evaluateKartBlacklist(kartId, kartJson, blacklist) {
  if (!blacklist || typeof blacklist !== "object") {
    return { banned: false, matchedRules: [], reasons: [] };
  }
  const normalizedId = String(kartId || "").trim().toLowerCase();
  const idSha = normalizedId ? hashKartId(normalizedId) : "";
  const matchedRules = new Set();
  const reasons = [];

  if (Array.isArray(blacklist.bannedIds)) {
    for (const entry of blacklist.bannedIds) {
      const entryId = typeof entry === "string" ? entry.toLowerCase() : String(entry.id || "").toLowerCase();
      const entrySha = typeof entry === "object" && entry && entry.idSha256 ? String(entry.idSha256).toLowerCase() : "";
      if ((normalizedId && entryId === normalizedId) || (idSha && entrySha && entrySha === idSha)) {
        const ruleList = typeof entry === "object" && Array.isArray(entry.ruleIds) ? entry.ruleIds : ["EXPLICIT_BANNED_ID"];
        for (const r of ruleList) matchedRules.add(r);
        reasons.push(
          typeof entry === "object" && entry.category
            ? `blacklisted-id:${entry.category}`
            : "blacklisted-id"
        );
      }
    }
  }

  if (Array.isArray(blacklist.rules)) {
    for (const rule of blacklist.rules) {
      if (matchPredicateRule(rule, normalizedId, kartJson)) {
        matchedRules.add(rule.id || "RULE");
        reasons.push(rule.reason || rule.id || "predicate-violation");
      }
    }
  }

  return {
    banned: matchedRules.size > 0,
    matchedRules: Array.from(matchedRules).sort(compareAscii),
    reasons: Array.from(new Set(reasons)),
  };
}

/**
 * Verify a single kart against `official-hashes.json` (`kartsByIdHash` or `demoPack`)
 * and `banned-karts.json`.
 */
export function verifyKartEntry(
  kartId,
  kartJson,
  { hashManifest = null, blacklist = null, mode = "official", rejectBanned = true } = {}
) {
  const manifest = hashManifest || loadDefaultOfficialHashes();
  const bl = blacklist === undefined ? loadDefaultBlacklist() : blacklist;
  const idHash = hashKartId(kartId);
  const actualSha = hashKartPhysics(kartJson);

  let expectedSha = null;
  let acceptedAlts = [];
  if (mode === "demo") {
    if (manifest.demoPack && manifest.demoPack.kartIdSha256 === idHash) {
      expectedSha = manifest.demoPack.kartPhysicsSha256;
    }
  } else {
    expectedSha =
      manifest.kartsByIdHash && Object.prototype.hasOwnProperty.call(manifest.kartsByIdHash, idHash)
        ? manifest.kartsByIdHash[idHash]
        : null;
    if (
      manifest.kartsAltByIdHash &&
      Object.prototype.hasOwnProperty.call(manifest.kartsAltByIdHash, idHash) &&
      Array.isArray(manifest.kartsAltByIdHash[idHash])
    ) {
      acceptedAlts = manifest.kartsAltByIdHash[idHash];
    }
  }

  const blResult = mode === "demo" ? { banned: false, matchedRules: [], reasons: [] } : evaluateKartBlacklist(kartId, kartJson, bl);
  const known = expectedSha !== null;
  const matchedVariant = !known
    ? null
    : actualSha === expectedSha
      ? "primary"
      : acceptedAlts.includes(actualSha)
        ? "accepted-legacy"
        : null;
  const hashMatch = matchedVariant !== null;
  const ok = known && hashMatch && (!rejectBanned || !blResult.banned);

  return {
    ok,
    kartId,
    kartIdSha256: idHash,
    expectedSha256: expectedSha,
    acceptedSha256: acceptedAlts.length > 0 ? acceptedAlts : undefined,
    actualSha256: actualSha,
    known,
    hashMatch,
    matchedVariant,
    banned: blResult.banned,
    matchedRules: blResult.matchedRules,
    banReasons: blResult.reasons,
  };
}

/**
 * Verify a single track's physics components against `official-hashes.json`.
 */
export function verifyTrackEntry(
  trackId,
  trackFiles,
  { hashManifest = null, mode = "official" } = {}
) {
  const manifest = hashManifest || loadDefaultOfficialHashes();
  const detail = hashTrackPhysicsDetailed(trackFiles);

  if (mode !== "demo" && isExcludedCrossoverTrack(trackId)) {
    return {
      ok: false,
      trackId,
      known: false,
      excludedCrossover: true,
      hashMatch: false,
      matchedVariant: null,
      expectedSha256: null,
      actualSha256: detail.sha256,
      expectedScope: null,
      actualScope: detail.hashScope,
    };
  }

  let expectedSha = null;
  let acceptedAlts = [];
  let expectedScope = null;
  if (mode === "demo") {
    if (manifest.demoPack && manifest.demoPack.trackId === trackId) {
      expectedSha = manifest.demoPack.trackPhysicsSha256;
      expectedScope = manifest.demoPack.trackHashScope || null;
    }
  } else {
    const rec = manifest.tracks && Object.prototype.hasOwnProperty.call(manifest.tracks, trackId)
      ? manifest.tracks[trackId]
      : null;
    if (rec) {
      expectedSha = rec.sha256;
      expectedScope = rec.hashScope || null;
      if (Array.isArray(rec.acceptedSha256)) {
        acceptedAlts = rec.acceptedSha256;
      }
    }
  }

  const known = expectedSha !== null;
  const matchedVariant = !known
    ? null
    : detail.sha256 === expectedSha
      ? "primary"
      : acceptedAlts.includes(detail.sha256)
        ? "accepted-legacy"
        : null;
  const hashMatch = matchedVariant !== null;

  return {
    ok: known && hashMatch,
    trackId,
    known,
    excludedCrossover: false,
    hashMatch,
    matchedVariant,
    expectedSha256: expectedSha,
    acceptedSha256: acceptedAlts.length > 0 ? acceptedAlts : undefined,
    actualSha256: detail.sha256,
    expectedScope,
    actualScope: detail.hashScope,
  };
}

export function loadDefaultOfficialHashes() {
  if (!fs.existsSync(DEFAULT_HASHES_PATH)) {
    throw new Error(`Default official-hashes.json not found at ${DEFAULT_HASHES_PATH}`);
  }
  return JSON.parse(fs.readFileSync(DEFAULT_HASHES_PATH, "utf8"));
}

export function loadDefaultBlacklist() {
  if (!fs.existsSync(DEFAULT_BLACKLIST_PATH)) return null;
  return JSON.parse(fs.readFileSync(DEFAULT_BLACKLIST_PATH, "utf8"));
}

function detectPackMode(tables) {
  if (tables.arenaPack && (tables.arenaPack.mode === "demo" || tables.arenaPack.mode === "official")) {
    return tables.arenaPack.mode;
  }
  if (tables.packManifest && tables.packManifest.id === "rekart-demo-pack") {
    return "demo";
  }
  if (
    tables.tracksManifest &&
    tables.tracksManifest.tracks &&
    Object.keys(tables.tracksManifest.tracks).length === 1 &&
    Object.prototype.hasOwnProperty.call(tables.tracksManifest.tracks, "demo_R01")
  ) {
    return "demo";
  }
  return "official";
}

/**
 * Verify an entire local BYOA AssetPack directory against `official-hashes.json`
 * and `banned-karts.json`.
 */
export function verifyByoaPack(
  packDir,
  {
    hashManifest = null,
    blacklist = undefined,
    mode = "auto",
    rejectBanned = true,
    requireAllTracks = false,
    requireAllKarts = false,
    tolerant = false,
  } = {}
) {
  const manifest = hashManifest || loadDefaultOfficialHashes();
  const bl = blacklist === undefined ? loadDefaultBlacklist() : blacklist;

  const report = {
    ok: false,
    mode: mode,
    tolerant: Boolean(tolerant),
    packDir: path.resolve(packDir),
    tracksVerified: 0,
    tracksLegacyVerified: 0,
    kartsVerified: 0,
    kartsLegacyVerified: 0,
    trackMismatches: [],
    unknownTracks: [],
    excludedCrossoverTracks: [],
    kartMismatches: [],
    unknownKarts: [],
    bannedKarts: [],
    missingTracks: [],
    missingWarpConfigs: [],
    missingKartsCount: 0,
    errors: [],
  };

  if (!packDir || !fs.existsSync(packDir) || !fs.statSync(packDir).isDirectory()) {
    report.errors.push(`Pack directory does not exist: ${packDir}`);
    return report;
  }

  const tables = loadPackPhysicsTables(packDir);
  const resolvedMode = mode === "auto" ? detectPackMode(tables) : mode;
  report.mode = resolvedMode;

  if (resolvedMode === "demo" && !manifest.demoPack) {
    report.errors.push("Hash manifest does not include a demoPack entry");
    return report;
  }

  // 1. Verify tracks present in tracks.json
  const seenTrackIds = new Set();
  if (tables.tracksManifest && tables.tracksManifest.tracks) {
    const trackIds = Object.keys(tables.tracksManifest.tracks).sort(compareAscii);
    for (const trackId of trackIds) {
      seenTrackIds.add(trackId);
      const entry = tables.tracksManifest.tracks[trackId];
      try {
        const components = collectTrackPhysicsComponents(packDir, trackId, entry, tables);
        const res = verifyTrackEntry(trackId, components, { hashManifest: manifest, mode: resolvedMode });
        if (res.excludedCrossover) {
          report.excludedCrossoverTracks.push(trackId);
        } else {
          const warpEdgeCount = getTrackComponentsWarpEdgeCount(components);
          if (warpEdgeCount > 0 && !resolvePackTrackWarpConfig(trackId, tables)) {
            report.missingWarpConfigs.push(trackId);
            report.errors.push(
              `Track "${trackId}" has ${warpEdgeCount} warpnext portal edge(s) in course graph ` +
                `but is missing warpConfig in warp-config.json`
            );
          }
          if (!res.known) {
            report.unknownTracks.push(trackId);
          } else if (!res.hashMatch) {
            report.trackMismatches.push({
              trackId,
              expectedSha256: res.expectedSha256,
              actualSha256: res.actualSha256,
              expectedScope: res.expectedScope,
              actualScope: res.actualScope,
            });
          } else {
            report.tracksVerified += 1;
            if (res.matchedVariant === "accepted-legacy") {
              report.tracksLegacyVerified += 1;
            }
          }
        }
      } catch (err) {
        report.errors.push(`Track "${trackId}": ${err.message}`);
      }
    }
  }

  // 2. Verify karts present in karts/*.json
  const kartsDir = path.join(packDir, "karts");
  const seenKartIdHashes = new Set();
  if (fs.existsSync(kartsDir) && fs.statSync(kartsDir).isDirectory()) {
    const kartFiles = fs
      .readdirSync(kartsDir)
      .filter((f) => f.endsWith(".json"))
      .sort(compareAscii);
    for (const file of kartFiles) {
      const kartId = file.slice(0, -".json".length);
      const kartPath = path.join(kartsDir, file);
      try {
        const kartJson = JSON.parse(fs.readFileSync(kartPath, "utf8"));
        const res = verifyKartEntry(kartId, kartJson, {
          hashManifest: manifest,
          blacklist: bl,
          mode: resolvedMode,
          rejectBanned,
        });
        seenKartIdHashes.add(res.kartIdSha256);

        if (resolvedMode === "demo" && manifest.demoPack && manifest.demoPack.kartFileSha256) {
          // Verify raw file SHA256 if this is an unmodified demo-pack copy,
          // while canonical physics SHA256 remains authoritative for stripped caches.
          res.fileSha256 = sha256File(kartPath);
        }

        if (!res.known) {
          if (res.banned) {
            report.bannedKarts.push({
              kartId,
              kartIdSha256: res.kartIdSha256,
              matchedRules: res.matchedRules,
              reasons: res.banReasons,
            });
          } else {
            report.unknownKarts.push(kartId);
          }
        } else if (!res.hashMatch) {
          if (res.banned) {
            report.bannedKarts.push({
              kartId,
              kartIdSha256: res.kartIdSha256,
              matchedRules: res.matchedRules,
              reasons: res.banReasons,
            });
          } else {
            report.kartMismatches.push({
              kartId,
              kartIdSha256: res.kartIdSha256,
              expectedSha256: res.expectedSha256,
              actualSha256: res.actualSha256,
            });
          }
        } else if (res.banned) {
          report.bannedKarts.push({
            kartId,
            kartIdSha256: res.kartIdSha256,
            matchedRules: res.matchedRules,
            reasons: res.banReasons,
          });
          if (!rejectBanned) {
            report.kartsVerified += 1;
          }
        } else {
          report.kartsVerified += 1;
          if (res.matchedVariant === "accepted-legacy") {
            report.kartsLegacyVerified += 1;
          }
        }
      } catch (err) {
        report.errors.push(`Kart "${kartId}": ${err.message}`);
      }
    }
  }

  // 3. Optional completeness assertions
  if (requireAllTracks && resolvedMode === "official" && manifest.tracks) {
    for (const expectedTrackId of Object.keys(manifest.tracks).sort(compareAscii)) {
      if (!seenTrackIds.has(expectedTrackId)) {
        report.missingTracks.push(expectedTrackId);
      }
    }
  }
  if (requireAllKarts && resolvedMode === "official" && manifest.kartsByIdHash) {
    const bannedSet = new Set(
      (bl && Array.isArray(bl.bannedIds) ? bl.bannedIds : [])
        .map((e) => (typeof e === "string" ? hashKartId(e) : String(e.idSha256 || "").toLowerCase()))
        .filter(Boolean)
    );
    for (const expectedIdHash of Object.keys(manifest.kartsByIdHash)) {
      if (rejectBanned && bannedSet.has(expectedIdHash)) continue;
      if (!seenKartIdHashes.has(expectedIdHash)) {
        report.missingKartsCount += 1;
      }
    }
  }

  const totalUsableTracks =
    report.tracksVerified + (tolerant ? report.trackMismatches.length + report.unknownTracks.length : 0);
  const totalUsableKarts =
    report.kartsVerified + (tolerant ? report.kartMismatches.length + report.unknownKarts.length : 0);
  if (totalUsableTracks === 0 && totalUsableKarts === 0 && report.errors.length === 0) {
    report.errors.push("No verifiable tracks or karts found in pack directory");
  }

  report.ok =
    report.errors.length === 0 &&
    report.excludedCrossoverTracks.length === 0 &&
    report.missingTracks.length === 0 &&
    report.missingKartsCount === 0 &&
    (!rejectBanned || report.bannedKarts.length === 0) &&
    (tolerant ||
      (report.trackMismatches.length === 0 &&
        report.unknownTracks.length === 0 &&
        report.kartMismatches.length === 0 &&
        report.unknownKarts.length === 0));

  return report;
}

function parseCliArgs(argv) {
  const cmd = argv[0] || "";
  const opts = {
    cmd,
    assetsDir: "",
    legacyAssetsDir: "",
    demoDir: "",
    out: "",
    pack: "",
    hashes: "",
    blacklist: "",
    mode: "auto",
    allowBanned: false,
    tolerant: false,
    json: false,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--assets-dir" && argv[i + 1]) opts.assetsDir = path.resolve(argv[++i]);
    else if (arg === "--legacy-assets-dir" && argv[i + 1]) opts.legacyAssetsDir = path.resolve(argv[++i]);
    else if (arg === "--demo-dir" && argv[i + 1]) opts.demoDir = path.resolve(argv[++i]);
    else if (arg === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === "--pack" && argv[i + 1]) opts.pack = path.resolve(argv[++i]);
    else if (arg === "--hashes" && argv[i + 1]) opts.hashes = path.resolve(argv[++i]);
    else if (arg === "--blacklist" && argv[i + 1]) opts.blacklist = path.resolve(argv[++i]);
    else if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === "--allow-banned") opts.allowBanned = true;
    else if (arg === "--tolerant") opts.tolerant = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.cmd = "help";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.cmd || opts.cmd === "help") {
    console.log(
      [
        "Usage:",
        "  node arena/byoa/official-hashes.mjs generate --assets-dir <dir> [--legacy-assets-dir <dir>] --out <file> [--demo-dir <dir>]",
        "  node arena/byoa/official-hashes.mjs sync-bounds --assets-dir <dir> [--hashes <file>] --out <file>",
        "  node arena/byoa/official-hashes.mjs sync-engine-meta --assets-dir <dir> [--hashes <file>] [--out <file>]",
        "  node arena/byoa/official-hashes.mjs verify --pack <dir> [--hashes <file>] [--blacklist <file>] [--mode auto|official|demo] [--tolerant] [--allow-banned] [--json]",
      ].join("\n")
    );
    process.exit(0);
  }

  if (opts.cmd === "generate") {
    if (!opts.assetsDir || !opts.out) {
      throw new Error("generate requires --assets-dir <dir> and --out <file>");
    }
    const manifest = generateOfficialHashes({
      assetsDir: opts.assetsDir,
      legacyAssetsDir: opts.legacyAssetsDir || null,
      demoPackDir: opts.demoDir || null,
    });
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    console.log(
      `Wrote ${opts.out} (schema=${manifest.schema}, tracks=${manifest.counts.tracks}, kartsByIdHash=${manifest.counts.karts}, legacyTrackAlts=${manifest.counts.legacyTrackAlternates || 0}, legacyKartAlts=${manifest.counts.legacyKartAlternates || 0}, demoPack=${manifest.demoPack ? "yes" : "no"})`
    );
    return;
  }

  if (opts.cmd === "sync-bounds") {
    if (!opts.assetsDir) {
      throw new Error("sync-bounds requires --assets-dir <dir>");
    }
    const existingManifest = opts.hashes
      ? JSON.parse(fs.readFileSync(opts.hashes, "utf8"))
      : loadDefaultOfficialHashes();
    const outPath = opts.out || opts.hashes || DEFAULT_HASHES_PATH;
    const { manifest, boundsCount, updatedHashes } = syncCollisionBoundsIntoManifest({
      existingManifest,
      assetsDir: opts.assetsDir,
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    console.log(
      `Synced ${outPath} (bounds=${boundsCount}, updatedKarts=${updatedHashes}, totalKarts=${manifest.counts.karts}, tracks=${manifest.counts.tracks})`
    );
    return;
  }

  if (opts.cmd === "sync-engine-meta") {
    if (!opts.assetsDir) {
      throw new Error("sync-engine-meta requires --assets-dir <dir>");
    }
    const existingManifest = opts.hashes
      ? JSON.parse(fs.readFileSync(opts.hashes, "utf8"))
      : loadDefaultOfficialHashes();
    const outPath = opts.out || opts.hashes || DEFAULT_HASHES_PATH;
    const { manifest, engineMetaCount } = syncEngineMetaIntoManifest({
      existingManifest,
      assetsDir: opts.assetsDir,
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    console.log(
      `Synced ${outPath} (engineMeta=${engineMetaCount}, totalKarts=${manifest.counts.karts}, tracks=${manifest.counts.tracks})`
    );
    return;
  }

  if (opts.cmd === "verify") {
    if (!opts.pack) {
      throw new Error("verify requires --pack <dir>");
    }
    const hashManifest = opts.hashes
      ? JSON.parse(fs.readFileSync(opts.hashes, "utf8"))
      : loadDefaultOfficialHashes();
    const blacklist = opts.blacklist
      ? JSON.parse(fs.readFileSync(opts.blacklist, "utf8"))
      : loadDefaultBlacklist();
    const report = verifyByoaPack(opts.pack, {
      hashManifest,
      blacklist,
      mode: opts.mode,
      rejectBanned: !opts.allowBanned,
      tolerant: opts.tolerant,
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `${report.ok ? "PASS" : "FAIL"} verifyByoaPack mode=${report.mode} tracks=${report.tracksVerified} karts=${report.kartsVerified} trackMismatches=${report.trackMismatches.length} kartMismatches=${report.kartMismatches.length} banned=${report.bannedKarts.length}`
      );
      for (const err of report.errors) console.error(`  error: ${err}`);
    }
    if (!report.ok) process.exit(1);
    return;
  }

  throw new Error(`Unknown command: ${opts.cmd}`);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
