/*
 * ReKart Arena — Zero-Key, Zero-Commercial-Asset Local Art Bridge
 *
 * On-demand local visual asset server helper for the Local Replay Studio.
 * Reads ONLY from a user's locally unpacked (already-decrypted) directory and
 * local physics-only BYOA pack cache, serving track KTRK geometry, skydomes,
 * textures (.dds/.png/.tga/.jpg), sidecars, and parsed kart 3D meshes in memory.
 *
 * Security & compliance invariants:
 *   - Zero external npm dependencies (Node.js built-ins + local ESM modules only).
 *   - Ships zero archive decryption keys, zero archive unpackers, and zero
 *     commercial assets or tables.
 *   - Strictly refuses any directory containing encrypted archive files via
 *     `detectEncryptedArchives`.
 *   - Enforces strict path containment (rejects traversal segments and verifies
 *     resolved real paths remain inside the authorized root directory).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { trackSceneTransform } from "../../WebClient/public/engine/rekart-phys-track.js";
import { parseObsz } from "../../WebClient/public/engine/rekart-phys-obstacles.js";
import { canonicalizeValue, extractCanonicalTrackBinary } from "../byoa/canonical-hash.mjs";
import {
  IDENT_MAT4,
  SceneGraphReader,
  convertOneSToKtrk,
  det3Mat4,
  expandIndices,
  formatEncryptedArchiveError,
  inspectEncryptedArchives,
  mulMat4,
  rtsToMat4,
} from "../byoa/convert-unpacked.mjs";
import {
  extractTrackSidecarsFrom1s,
  loadCommonTrackMetadata,
} from "../byoa/converters/track-sidecars.mjs";
import { collectUnpackedSearchRoots } from "../byoa/converters/unpacked-layout.mjs";
import { normalizeTrackMode } from "../byoa/official-hashes.mjs";
import {
  KART_NORMALS_FRAME_ZUP_CCW,
  computeSignedVolume,
  computeSmoothNormalsCcw,
  swapTriangleWindingInPlace,
} from "./geometry-normals.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DEMO_PACK_DIR = path.resolve(
  __dirname,
  "..",
  "..",
  "WebClient",
  "public",
  "assets",
  "demo-pack"
);

const ART_HINT_FILENAME = ".local-art-source.json";
const VALID_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const VALID_KART_SLOTS = new Set(["0", "1", "2", "shadow"]);

const TEXTURE_EXT_META = Object.freeze({
  ".png": Object.freeze({ format: "png", contentType: "image/png" }),
  ".dds": Object.freeze({ format: "dds", contentType: "application/octet-stream" }),
  ".tga": Object.freeze({ format: "tga", contentType: "application/octet-stream" }),
  ".jpg": Object.freeze({ format: "jpeg", contentType: "image/jpeg" }),
  ".jpeg": Object.freeze({ format: "jpeg", contentType: "image/jpeg" }),
});

const KART_MODEL_MAGIC = [0xaa, 0x47, 0x49, 0x02];
const THEME_ALIASES = Object.freeze({
  transformer: "mechanic",
});
const f32 = Math.fround;

// Bounded in-memory caches keyed by resolved root path
const encryptedCheckCache = new Map();
const unpackedRootsCache = new Map();
const unpackedThemeRootsCache = new Map();
const commonMetaCache = new Map();
const trackDirLookupCache = new Map();
const textureIndexCache = new Map();
const crossThemeTextureIndexCache = new Map();
const ktrkBytesCache = new Map();
const trackUvCache = new Map();
const trackOneSFallbackCache = new Map();
const skydomeKtrkCache = new Map();
const kartDirIndexCache = new Map();
const kartModelPresenceCache = new Map();
const kartModelCache = new Map();

const MAX_CACHE_ENTRIES = 64;

function setBoundedCache(map, key, value, maxEntries = MAX_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function clearArtBridgeCaches() {
  encryptedCheckCache.clear();
  unpackedRootsCache.clear();
  unpackedThemeRootsCache.clear();
  commonMetaCache.clear();
  trackDirLookupCache.clear();
  textureIndexCache.clear();
  crossThemeTextureIndexCache.clear();
  ktrkBytesCache.clear();
  trackUvCache.clear();
  trackOneSFallbackCache.clear();
  skydomeKtrkCache.clear();
  kartDirIndexCache.clear();
  kartModelPresenceCache.clear();
  kartModelCache.clear();
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normKey(str) {
  return String(str || "").normalize("NFC").toLowerCase();
}

function isSafeId(id) {
  if (typeof id !== "string" || !id) return false;
  if (id === "." || id === ".." || id.includes("..") || id.includes("/") || id.includes("\\") || id.includes("\0")) {
    return false;
  }
  return VALID_ID_RX.test(id);
}

function isSafeTexName(name) {
  if (typeof name !== "string" || !name.trim()) return false;
  if (name.length > 256) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0") || name.includes("..")) {
    return false;
  }
  return true;
}

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function readJsonIfExists(filePath) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function resolveContainedPath(rootDir, ...segments) {
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, ...segments);
  if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return candidate;
}

function verifyRealPathContained(rootDir, filePath) {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(filePath);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function checkDirectorySafeUnencrypted(dirPath) {
  const resolved = path.resolve(dirPath);
  const st = safeStat(resolved);
  if (!st || !st.isDirectory()) {
    return { ok: false, resolved: null, reason: `Directory does not exist: ${resolved}` };
  }
  const cacheKey = `${resolved}:${st.mtimeMs}`;
  let encInfo = encryptedCheckCache.get(cacheKey);
  if (encInfo === undefined) {
    encInfo = inspectEncryptedArchives(resolved);
    setBoundedCache(encryptedCheckCache, cacheKey, encInfo, 32);
  }
  if (encInfo.found) {
    return {
      ok: false,
      resolved: null,
      reason: formatEncryptedArchiveError(resolved, encInfo, { role: "art-dir" }),
    };
  }
  return { ok: true, resolved, reason: null };
}

function validateUsableArtDir(artDir) {
  if (typeof artDir !== "string" || !artDir.trim()) return null;
  const check = checkDirectorySafeUnencrypted(artDir.trim());
  return check.ok ? check.resolved : null;
}

/**
 * Resolve the user's local already-unpacked art directory by priority:
 *   1. `explicitArtDir` (CLI flag or runtime override)
 *   2. `process.env.REKART_ARENA_ART_DIR` (environment variable)
 *   3. `configArtDir` (`.rekart-arena.local.json`)
 *   4. `<packDir>/.local-art-source.json` (`unpackedDir`, auto-detected pack hint)
 *   5. `null`
 *
 * Refuses missing directories and any directory containing encrypted archive files.
 */
export function resolveArtSource(optsOrExplicit = {}, maybePackDir = null) {
  let explicitArtDir = null;
  let configArtDir = null;
  let packDir = null;
  if (optsOrExplicit && typeof optsOrExplicit === "object") {
    explicitArtDir = optsOrExplicit.explicitArtDir ?? optsOrExplicit.artDir ?? null;
    configArtDir = optsOrExplicit.configArtDir ?? null;
    packDir = optsOrExplicit.packDir ?? null;
  } else {
    explicitArtDir = optsOrExplicit ?? null;
    packDir = maybePackDir ?? null;
  }

  // 1. Explicit override (CLI / runtime UI)
  if (typeof explicitArtDir === "string" && explicitArtDir.trim()) {
    const check = checkDirectorySafeUnencrypted(explicitArtDir.trim());
    if (!check.ok) {
      return { available: false, artDir: null, source: "explicit", reason: check.reason };
    }
    return { available: true, artDir: check.resolved, source: "explicit" };
  }

  // 2. Environment variable (`REKART_ARENA_ART_DIR`)
  const envDir = process.env.REKART_ARENA_ART_DIR;
  if (typeof envDir === "string" && envDir.trim()) {
    const check = checkDirectorySafeUnencrypted(envDir.trim());
    if (!check.ok) {
      return { available: false, artDir: null, source: "env", reason: check.reason };
    }
    return { available: true, artDir: check.resolved, source: "env" };
  }

  // 3. Local workspace config (`.rekart-arena.local.json`)
  let configFailureReason = null;
  if (typeof configArtDir === "string" && configArtDir.trim()) {
    const check = checkDirectorySafeUnencrypted(configArtDir.trim());
    if (check.ok) {
      return { available: true, artDir: check.resolved, source: "config" };
    }
    if (check.reason && check.reason.startsWith("Refused:")) {
      return { available: false, artDir: null, source: "config", reason: check.reason };
    }
    configFailureReason = check.reason;
  }

  // 4. Pack-local non-hashed hint (`<packDir>/.local-art-source.json`)
  let hintFailureReason = null;
  if (typeof packDir === "string" && packDir.trim()) {
    const resolvedPack = path.resolve(packDir.trim());
    const hintPath = resolveContainedPath(resolvedPack, ART_HINT_FILENAME);
    const hintDoc = hintPath ? readJsonIfExists(hintPath) : null;
    if (hintDoc && typeof hintDoc.unpackedDir === "string" && hintDoc.unpackedDir.trim()) {
      const check = checkDirectorySafeUnencrypted(hintDoc.unpackedDir.trim());
      if (check.ok) {
        return { available: true, artDir: check.resolved, source: "pack-hint" };
      }
      if (check.reason && check.reason.startsWith("Refused:")) {
        return { available: false, artDir: null, source: "pack-hint", reason: check.reason };
      }
      hintFailureReason = check.reason;
    }
  }

  return {
    available: false,
    artDir: null,
    source: "none",
    reason: configFailureReason || hintFailureReason || "No local unpacked art directory configured",
  };
}

function resolveEffectivePackDir(packDir) {
  if (typeof packDir === "string" && packDir.trim()) {
    const resolved = path.resolve(packDir.trim());
    const st = safeStat(resolved);
    if (st && st.isDirectory()) {
      const hasTracks = Boolean(safeStat(path.join(resolved, "tracks.json"))?.isFile());
      const hasKarts = Boolean(safeStat(path.join(resolved, "karts"))?.isDirectory());
      if (hasTracks || hasKarts) {
        return { dir: resolved, isFallbackDemo: false };
      }
    }
  }
  return { dir: DEFAULT_DEMO_PACK_DIR, isFallbackDemo: true };
}

/**
 * List available tracks & karts in a BYOA pack directory (falling back cleanly
 * to the built-in CC0 Demo Pack when `packDir` is empty or missing).
 */
export function listAvailablePackAssets(packDirOrOpts = null) {
  const rawPackDir =
    packDirOrOpts && typeof packDirOrOpts === "object" ? packDirOrOpts.packDir : packDirOrOpts;
  const rawArtDir =
    packDirOrOpts && typeof packDirOrOpts === "object" ? packDirOrOpts.artDir : null;
  const { dir: effectivePackDir, isFallbackDemo } = resolveEffectivePackDir(rawPackDir);

  const tracksDoc = readJsonIfExists(path.join(effectivePackDir, "tracks.json"));
  const propsDoc = readJsonIfExists(path.join(effectivePackDir, "track-properties.json"));
  const arenaPackDoc = readJsonIfExists(path.join(effectivePackDir, "arena-pack.json"));

  const defaultLaps =
    propsDoc && Number.isInteger(propsDoc.defaultLapCount) ? propsDoc.defaultLapCount : 3;

  const tracks = [];
  if (tracksDoc && tracksDoc.tracks && typeof tracksDoc.tracks === "object") {
    for (const id of Object.keys(tracksDoc.tracks).sort(compareAscii)) {
      if (!isSafeId(id)) continue;
      const entry = tracksDoc.tracks[id];
      if (!entry || typeof entry !== "object") continue;
      const propRec = propsDoc && propsDoc.tracks ? propsDoc.tracks[id] : null;
      const laps =
        propRec && Number.isInteger(propRec.lapCount) && propRec.lapCount > 0
          ? propRec.lapCount
          : Number.isInteger(entry.laps) && entry.laps > 0
            ? entry.laps
            : defaultLaps;
      const ktkzRel = typeof entry.ktkz === "string" && entry.ktkz.trim() ? entry.ktkz.trim() : null;
      const ktkzFull = ktkzRel ? resolveContainedPath(effectivePackDir, ktkzRel) : null;
      const hasKtkz = Boolean(!entry.procedural && ktkzFull && safeStat(ktkzFull)?.isFile());
      tracks.push({
        id,
        mode: normalizeTrackMode(entry.mode),
        laps,
        hasKtkz,
        procedural: Boolean(entry.procedural || !hasKtkz),
      });
    }
  }

  const karts = [];
  const kartsDir = path.join(effectivePackDir, "karts");
  if (safeStat(kartsDir)?.isDirectory()) {
    for (const ent of fs.readdirSync(kartsDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".json")) continue;
      if (ent.name.toLowerCase() === "karts-index.json") continue;
      const id = ent.name.slice(0, -".json".length);
      if (isSafeId(id)) karts.push(id);
    }
    karts.sort(compareAscii);
  }

  let mode = isFallbackDemo ? "demo" : "official";
  if (arenaPackDoc && typeof arenaPackDoc.mode === "string") {
    mode = arenaPackDoc.mode;
  } else if (tracks.length > 0 && tracks.every((t) => t.procedural)) {
    mode = "demo";
  }

  let kartsWithModel = null;
  let kartsMissingModelCount = 0;
  const safeArtDir = validateUsableArtDir(rawArtDir);
  if (safeArtDir) {
    const modelSet = getKartModelPresenceSet(safeArtDir);
    kartsWithModel = karts.filter((id) => modelSet.has(normKey(id)));
    kartsMissingModelCount = Math.max(0, karts.length - kartsWithModel.length);
  }

  return {
    packDir: effectivePackDir,
    mode,
    tracks,
    karts,
    kartsWithModel,
    kartsMissingModelCount,
  };
}

// ---------------------------------------------------------------------------
// KTRK v2 Mesh Texture Header Scanner
// ---------------------------------------------------------------------------

function scanKtrkMeshHeaders(rawKtrk) {
  if (!Buffer.isBuffer(rawKtrk) || rawKtrk.byteLength < 44) return [];
  if (
    rawKtrk[0] !== 0x4b ||
    rawKtrk[1] !== 0x54 ||
    rawKtrk[2] !== 0x52 ||
    rawKtrk[3] !== 0x4b
  ) {
    return [];
  }
  const meshCount = rawKtrk.readUInt32LE(8);
  const headers = [];
  let off = 44;
  for (let m = 0; m < meshCount; m += 1) {
    if (off + 204 > rawKtrk.byteLength) break;
    let nameEnd = off;
    const nameLimit = off + 96;
    while (nameEnd < nameLimit && rawKtrk[nameEnd] !== 0) nameEnd += 1;
    const name = nameEnd > off ? rawKtrk.subarray(off, nameEnd).toString("utf8") : "";

    let texEnd = off + 96;
    const texLimit = off + 192;
    while (texEnd < texLimit && rawKtrk[texEnd] !== 0) texEnd += 1;
    const texture = texEnd > off + 96 ? rawKtrk.subarray(off + 96, texEnd).toString("utf8") : "";

    const vertCount = rawKtrk.readUInt32LE(off + 196);
    const indexCount = rawKtrk.readUInt32LE(off + 200);
    headers.push({ index: m, name, texture });
    off += 204 + vertCount * 20 + indexCount * 4;
  }
  return headers;
}

function scanKtrkTextureNames(rawKtrk) {
  const headers = scanKtrkMeshHeaders(rawKtrk);
  const names = new Set();
  for (let i = 0; i < headers.length; i += 1) {
    if (headers[i].texture.trim()) names.add(headers[i].texture);
  }
  return Array.from(names).sort(compareAscii);
}

// ---------------------------------------------------------------------------
// Unpacked Track Metadata, Directory & Texture Indexing
// ---------------------------------------------------------------------------

function getCachedCommonMeta(artDir) {
  if (commonMetaCache.has(artDir)) return commonMetaCache.get(artDir);
  let meta;
  try {
    meta = loadCommonTrackMetadata(artDir);
  } catch {
    meta = new Map();
  }
  setBoundedCache(commonMetaCache, artDir, meta, 16);
  return meta;
}

function getSubdirIndexCaseInsensitive(parentDir) {
  const st = safeStat(parentDir);
  if (!st || !st.isDirectory()) return new Map();
  const key = `${parentDir}:${st.mtimeMs}`;
  if (trackDirLookupCache.has(key)) return trackDirLookupCache.get(key);
  const map = new Map();
  try {
    for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const k = normKey(ent.name);
      if (!map.has(k)) map.set(k, path.join(parentDir, ent.name));
    }
  } catch {
    // ignore unreadable dir
  }
  setBoundedCache(trackDirLookupCache, key, map, 32);
  return map;
}

function getCachedUnpackedRoots(artDir) {
  const st = safeStat(artDir);
  const key = `${artDir}:${st ? st.mtimeMs : 0}`;
  if (unpackedRootsCache.has(key)) return unpackedRootsCache.get(key);
  const roots = collectUnpackedSearchRoots(artDir);
  setBoundedCache(unpackedRootsCache, key, roots, 16);
  return roots;
}

function getCachedThemeRoots(artDir) {
  const st = safeStat(artDir);
  const key = `${artDir}:${st ? st.mtimeMs : 0}`;
  if (unpackedThemeRootsCache.has(key)) return unpackedThemeRootsCache.get(key);

  const themeRoots = [];
  const seen = new Set();
  const addThemeRoot = (candidate) => {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return;
    const dirSt = safeStat(resolved);
    if (dirSt && dirSt.isDirectory()) {
      seen.add(resolved);
      themeRoots.push(resolved);
    }
  };

  for (const root of getCachedUnpackedRoots(artDir)) {
    addThemeRoot(path.join(root, "theme"));
  }

  // Also support per-archive split layouts where `theme/` lives in its own top-level archive folder.
  try {
    const topEntries = fs
      .readdirSync(artDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .sort((a, b) => compareAscii(a.name, b.name));
    for (const ent of topEntries) {
      addThemeRoot(path.join(artDir, ent.name, "theme"));
    }
  } catch {
    // ignore unreadable dir
  }

  setBoundedCache(unpackedThemeRootsCache, key, themeRoots, 16);
  return themeRoots;
}

function resolveTrackArtDirectories(artDir, trackId) {
  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d) return;
    const resolved = path.resolve(d);
    if (seen.has(resolved)) return;
    const st = safeStat(resolved);
    if (st && st.isDirectory()) {
      seen.add(resolved);
      dirs.push(resolved);
    }
  };

  const idKey = normKey(trackId);
  const commonMeta = getCachedCommonMeta(artDir);
  let meta = commonMeta.get(trackId) || null;
  if (!meta) {
    for (const [k, v] of commonMeta.entries()) {
      if (normKey(k) === idKey) {
        meta = v;
        break;
      }
    }
  }
  const folderKey =
    meta && typeof meta.folder === "string" && meta.folder.trim()
      ? normKey(meta.folder.trim())
      : null;

  for (const root of getCachedUnpackedRoots(artDir)) {
    const trackIdx = getSubdirIndexCaseInsensitive(path.join(root, "track"));
    const trackAltIdx = getSubdirIndexCaseInsensitive(path.join(root, "track_"));
    addDir(trackIdx.get(idKey));
    addDir(trackAltIdx.get(idKey));
    if (folderKey) {
      addDir(trackIdx.get(folderKey));
      addDir(trackAltIdx.get(folderKey));
    }
  }

  return dirs;
}

function addTextureFileToIndex(target, fullPath, fileName, ext, meta) {
  const record = {
    filePath: fullPath,
    ext,
    format: meta.format,
    contentType: meta.contentType,
  };
  const lowerFull = normKey(fileName);
  const stem = lowerFull.slice(0, -ext.length);
  const trimmedStem = stem.trim();
  if (!target.exactMap.has(lowerFull)) target.exactMap.set(lowerFull, record);
  if (!target.stemMap.has(stem)) target.stemMap.set(stem, record);
  if (trimmedStem && trimmedStem !== stem && !target.stemMap.has(trimmedStem)) {
    target.stemMap.set(trimmedStem, record);
  }
  const stripped = trimmedStem.replace(/@[a-z]{2}$/, "");
  if (stripped && stripped !== trimmedStem && !target.localeFallbackMap.has(stripped)) {
    target.localeFallbackMap.set(stripped, record);
  }
}

function indexTextureDirectory(dir, target) {
  const st = safeStat(dir);
  if (!st || !st.isDirectory()) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareAscii(a.name, b.name));
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    const meta = TEXTURE_EXT_META[ext];
    if (!meta) continue;
    addTextureFileToIndex(target, path.join(dir, ent.name), ent.name, ext, meta);
  }
}

function getCrossThemeTextureIndex(artDir) {
  const themeRoots = getCachedThemeRoots(artDir);
  if (themeRoots.length === 0) return null;
  const cacheKey = themeRoots
    .map((r) => `${r}:${safeStat(r)?.mtimeMs || 0}`)
    .join("|");
  if (crossThemeTextureIndexCache.has(cacheKey)) {
    return crossThemeTextureIndexCache.get(cacheKey);
  }

  const target = {
    exactMap: new Map(),
    stemMap: new Map(),
    localeFallbackMap: new Map(),
  };

  const allThemeDirs = [];
  for (const themeRoot of themeRoots) {
    try {
      const themeEntries = fs
        .readdirSync(themeRoot, { withFileTypes: true })
        .filter((ent) => ent.isDirectory())
        .sort((a, b) => compareAscii(a.name, b.name));
      for (const themeEnt of themeEntries) {
        allThemeDirs.push(path.join(themeRoot, themeEnt.name));
      }
    } catch {
      // ignore unreadable dir
    }
  }

  // Prefer `theme/<name>/texture` before top-level `theme/<name>` files across all themes
  for (const themeDir of allThemeDirs) {
    indexTextureDirectory(path.join(themeDir, "texture"), target);
  }
  for (const themeDir of allThemeDirs) {
    indexTextureDirectory(themeDir, target);
  }

  setBoundedCache(crossThemeTextureIndexCache, cacheKey, target, 8);
  return target;
}

function getTrackTextureIndex(artDir, trackId) {
  const cacheKey = `${artDir}::${normKey(trackId)}`;
  if (textureIndexCache.has(cacheKey)) return textureIndexCache.get(cacheKey);

  const trackDirs = resolveTrackArtDirectories(artDir, trackId);
  const theme = String(trackId).split("_")[0].toLowerCase();
  const themeAlias = Object.prototype.hasOwnProperty.call(THEME_ALIASES, theme)
    ? THEME_ALIASES[theme]
    : null;
  const themeRoots = getCachedThemeRoots(artDir);
  const ownThemeSearchDirs = [];
  const aliasThemeSearchDirs = [];
  const commonThemeSearchDirs = [];

  for (const themeRoot of themeRoots) {
    const themeIdx = getSubdirIndexCaseInsensitive(themeRoot);
    const themeDir = themeIdx.get(normKey(theme)) || path.join(themeRoot, theme);
    ownThemeSearchDirs.push(path.join(themeDir, "texture"), themeDir);
    if (themeAlias) {
      const aliasThemeDir =
        themeIdx.get(normKey(themeAlias)) || path.join(themeRoot, themeAlias);
      aliasThemeSearchDirs.push(path.join(aliasThemeDir, "texture"), aliasThemeDir);
    }
    const commonThemeDir = themeIdx.get("common") || path.join(themeRoot, "common");
    commonThemeSearchDirs.push(path.join(commonThemeDir, "texture"), commonThemeDir);
  }

  const rawSearchDirs = [
    ...trackDirs,
    ...ownThemeSearchDirs,
    ...aliasThemeSearchDirs,
    ...commonThemeSearchDirs,
  ];
  const searchDirs = [];
  const seenDirs = new Set();
  for (const d of rawSearchDirs) {
    const resolved = path.resolve(d);
    if (!seenDirs.has(resolved)) {
      seenDirs.add(resolved);
      searchDirs.push(resolved);
    }
  }

  const target = {
    exactMap: new Map(),
    stemMap: new Map(),
    localeFallbackMap: new Map(),
  };

  for (const dir of searchDirs) {
    indexTextureDirectory(dir, target);
  }

  const index = {
    artDir,
    exactMap: target.exactMap,
    stemMap: target.stemMap,
    localeFallbackMap: target.localeFallbackMap,
    trackDirs,
  };
  setBoundedCache(textureIndexCache, cacheKey, index, 32);
  return index;
}

function lookupTextureInMaps(maps, rawKey, trimmedKey, stem) {
  const hit =
    maps.exactMap.get(rawKey) ||
    maps.stemMap.get(rawKey) ||
    maps.exactMap.get(trimmedKey) ||
    maps.stemMap.get(trimmedKey) ||
    maps.localeFallbackMap.get(trimmedKey) ||
    maps.stemMap.get(`${trimmedKey}00`);
  if (hit) return hit;
  if (stem) {
    return (
      maps.stemMap.get(stem) ||
      maps.stemMap.get(stem.trim()) ||
      maps.localeFallbackMap.get(stem.trim()) ||
      null
    );
  }
  return null;
}

function lookupTextureInIndex(index, texName) {
  if (!index || !isSafeTexName(texName)) return null;
  const rawKey = normKey(texName);
  const trimmedKey = rawKey.trim();
  const ext = path.extname(trimmedKey);
  const stem = ext && TEXTURE_EXT_META[ext] ? trimmedKey.slice(0, -ext.length) : "";

  const localHit = lookupTextureInMaps(index, rawKey, trimmedKey, stem);
  if (localHit) return localHit;

  // Cross-theme fallback (lazy, cached once per artDir):
  // modern unpacked clients keep shared textures like `ad_board_*` / `ad_fence_*`
  // or cross-theme assets under another theme's `texture/` folder.
  if (index.artDir) {
    const crossIndex = getCrossThemeTextureIndex(index.artDir);
    if (crossIndex) {
      return lookupTextureInMaps(crossIndex, rawKey, trimmedKey, stem);
    }
  }
  return null;
}

function findTrackSceneFile(artDir, trackId, fileNameLower) {
  const trackDirs = resolveTrackArtDirectories(artDir, trackId);
  for (const dir of trackDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isFile() && ent.name.toLowerCase() === fileNameLower) {
        const candidate = path.join(dir, ent.name);
        const verified = verifyRealPathContained(artDir, candidate);
        if (verified) return verified;
      }
    }
  }
  return null;
}

function findSkydomeFile(artDir, trackId) {
  return findTrackSceneFile(artDir, trackId, "skydome.1s");
}

function findTrackOneSFile(artDir, trackId) {
  return findTrackSceneFile(artDir, trackId, "track.1s");
}

function inferTrackModeFromId(trackId, commonMeta) {
  const metaEntry = commonMeta ? commonMeta.get(trackId) : null;
  if (metaEntry && metaEntry.mode) return normalizeTrackMode(metaEntry.mode);
  if (/_R\d/i.test(trackId)) return "speed";
  if (/_I\d/i.test(trackId)) return "item";
  if (/_(P|A|F|B|C|D|E|S)\d/i.test(trackId)) return "special";
  return "other";
}

/**
 * On-demand in-memory fallback for Replay Studio visual playback:
 * when a replay references a track not mounted in `packDir` (e.g. a competitor
 * prepared a different subset pack or imported a leaderboard `.ksvx`), convert
 * `<artDir>/track/<trackId>/track.1s` once into KTRK + sidecars in memory so
 * Replay Studio renders the full official 3D track without extra configuration.
 */
function readTrackOneSFallback({ trackId, artDir }) {
  const cleanId = String(trackId || "").trim();
  if (!isSafeId(cleanId)) return null;
  const safeArtDir = validateUsableArtDir(artDir);
  if (!safeArtDir) return null;

  const track1sPath = findTrackOneSFile(safeArtDir, cleanId);
  if (!track1sPath) return null;
  const st = safeStat(track1sPath);
  if (!st || !st.isFile()) return null;

  const cacheKey = `${track1sPath}:${st.mtimeMs}:${st.size}`;
  if (trackOneSFallbackCache.has(cacheKey)) {
    return trackOneSFallbackCache.get(cacheKey);
  }

  try {
    const raw1s = fs.readFileSync(track1sPath);
    const built = convertOneSToKtrk(raw1s);
    if (!built || !Buffer.isBuffer(built.rawKtrk) || built.rawKtrk.byteLength < 44) {
      return null;
    }
    const commonMeta = getCachedCommonMeta(safeArtDir);
    let sidecars = null;
    try {
      sidecars = extractTrackSidecarsFrom1s({
        raw1s,
        trackId: cleanId,
        parsedRoot: built.root,
        ktkzMeshes: built.meshes,
        ktkzStats: built.stats,
        mirrorX: true,
        commonMeta,
      });
    } catch {
      sidecars = null;
    }

    const stats = built.stats || {};
    const patch = sidecars && sidecars.manifestPatch ? sidecars.manifestPatch : null;
    const entry = {
      mode: inferTrackModeFromId(cleanId, commonMeta),
      meshCount: stats.meshCount || 0,
      vertexCount: stats.vertexCount || 0,
      triangleCount: stats.triangleCount || 0,
      collidableMeshCount: stats.collidableMeshCount || 0,
      bounds: stats.bounds || null,
      mirrorX: true,
      ...(patch && patch.cMin ? { cMin: patch.cMin } : {}),
      ...(patch && patch.cMax ? { cMax: patch.cMax } : {}),
      ...(patch && patch.cGroundZ !== undefined ? { cGroundZ: patch.cGroundZ } : {}),
      ...(patch && patch.legacyCourse !== undefined ? { legacyCourse: Boolean(patch.legacyCourse) } : {}),
      ...(sidecars && sidecars.graph ? { courseGraph: true } : {}),
    };

    const meshMeta = Array.isArray(built.meshes)
      ? built.meshes.map((m) => ({
          name: m.name || "",
          texture: m.texture || "",
          uvTransform: m.uvTransform || null,
        }))
      : [];

    const result = {
      rawKtrk: built.rawKtrk,
      meshCount: meshMeta.length,
      meshes: meshMeta,
      meshUvTransforms: built.meshUvTransforms || {},
      entry,
      sidecars: {
        startPose: (sidecars && sidecars.startPose) || null,
        graph: (sidecars && sidecars.graph) || null,
        obs: (sidecars && sidecars.obs) || null,
        properties: (sidecars && sidecars.properties) || null,
        entry,
      },
    };
    setBoundedCache(trackOneSFallbackCache, cacheKey, result, 8);
    return result;
  } catch {
    return null;
  }
}

function readTrackMeshUvTransforms({ trackId, artDir, ktrkBytes = null }) {
  if (!isSafeId(trackId)) return { hasTrack1s: false, meshUvTransforms: {} };
  const safeArtDir = validateUsableArtDir(artDir);
  if (!safeArtDir) return { hasTrack1s: false, meshUvTransforms: {} };

  const track1sPath = findTrackOneSFile(safeArtDir, trackId);
  if (!track1sPath) return { hasTrack1s: false, meshUvTransforms: {} };
  const st = safeStat(track1sPath);
  if (!st || !st.isFile()) return { hasTrack1s: false, meshUvTransforms: {} };

  const cacheKey = `${track1sPath}:${st.mtimeMs}:${st.size}`;
  let cached = trackOneSFallbackCache.get(cacheKey) || trackUvCache.get(cacheKey);
  if (!cached) {
    try {
      const built = convertOneSToKtrk(fs.readFileSync(track1sPath));
      const meshMeta = Array.isArray(built.meshes)
        ? built.meshes.map((m) => ({
            name: m.name || "",
            texture: m.texture || "",
            uvTransform: m.uvTransform || null,
          }))
        : [];
      cached = {
        meshCount: meshMeta.length,
        meshes: meshMeta,
        meshUvTransforms: built.meshUvTransforms || {},
      };
      setBoundedCache(trackUvCache, cacheKey, cached, 16);
    } catch {
      return { hasTrack1s: true, meshUvTransforms: {} };
    }
  }

  if (!ktrkBytes) {
    return { hasTrack1s: true, meshUvTransforms: cached.meshUvTransforms };
  }

  const ktrkHeaders = scanKtrkMeshHeaders(ktrkBytes);
  if (ktrkHeaders.length === cached.meshCount) {
    return { hasTrack1s: true, meshUvTransforms: cached.meshUvTransforms };
  }

  // Fallback alignment by (name, texture) order when KTKZ & unpacked track.1s came from different client builds
  const buckets = new Map();
  for (let i = 0; i < cached.meshes.length; i += 1) {
    const m = cached.meshes[i];
    const key = `${m.name}\0${m.texture}`;
    let q = buckets.get(key);
    if (!q) {
      q = [];
      buckets.set(key, q);
    }
    q.push(m.uvTransform);
  }
  const aligned = {};
  for (let i = 0; i < ktrkHeaders.length; i += 1) {
    const h = ktrkHeaders[i];
    const q = buckets.get(`${h.name}\0${h.texture}`);
    if (q && q.length > 0) {
      const xf = q.shift();
      if (xf) aligned[i] = xf;
    }
  }
  return { hasTrack1s: true, meshUvTransforms: aligned };
}

function computeTrackTransformSafe(entry) {
  if (!entry || typeof entry !== "object") return null;
  const cMin = Array.isArray(entry.cMin) && entry.cMin.length >= 3
    ? entry.cMin
    : (entry.bounds && Array.isArray(entry.bounds.min) ? entry.bounds.min : null);
  const cMax = Array.isArray(entry.cMax) && entry.cMax.length >= 3
    ? entry.cMax
    : (entry.bounds && Array.isArray(entry.bounds.max) ? entry.bounds.max : null);
  if (!cMin || !cMax) return null;
  const cGroundZ = Number.isFinite(Number(entry.cGroundZ)) ? Number(entry.cGroundZ) : 0;
  return trackSceneTransform({
    cMin,
    cMax,
    cGroundZ,
    mirrorX: entry.mirrorX !== undefined ? Boolean(entry.mirrorX) : true,
  });
}

// ---------------------------------------------------------------------------
// Public Track Art & Sidecar API
// ---------------------------------------------------------------------------

/**
 * Return uncompressed `KTRK v2` bytes for a track in `packDir` (falling back
 * on demand to unpacked `<artDir>/track/<trackId>/track.1s` when `artDir` is
 * supplied and `packDir` does not mount that track; returns `null` for
 * procedural demo tracks or missing geometry).
 */
export function readTrackKtrkBytes(optsOrTrackId, maybePackDir = null, maybeArtDir = null) {
  const opts =
    optsOrTrackId && typeof optsOrTrackId === "object"
      ? optsOrTrackId
      : { trackId: optsOrTrackId, packDir: maybePackDir, artDir: maybeArtDir };
  const trackId = String(opts.trackId || "").trim();
  if (!isSafeId(trackId)) return null;

  const { dir: packDir } = resolveEffectivePackDir(opts.packDir);
  const tracksDoc = readJsonIfExists(path.join(packDir, "tracks.json"));
  const entry = tracksDoc && tracksDoc.tracks ? tracksDoc.tracks[trackId] : null;
  if (entry && entry.procedural) return null;

  const relKtkz =
    entry && typeof entry.ktkz === "string" && entry.ktkz.trim()
      ? entry.ktkz.trim()
      : `tracks/${trackId}.ktkz`;
  const ktkzPath = resolveContainedPath(packDir, relKtkz);
  const st = ktkzPath ? safeStat(ktkzPath) : null;
  if (ktkzPath && st && st.isFile()) {
    const verifiedPath = verifyRealPathContained(packDir, ktkzPath);
    if (verifiedPath) {
      const cacheKey = `${verifiedPath}:${st.mtimeMs}:${st.size}`;
      if (ktrkBytesCache.has(cacheKey)) return ktrkBytesCache.get(cacheKey);
      try {
        const rawKtrk = extractCanonicalTrackBinary("ktkz", fs.readFileSync(verifiedPath));
        if (
          Buffer.isBuffer(rawKtrk) &&
          rawKtrk.byteLength >= 44 &&
          rawKtrk[0] === 0x4b &&
          rawKtrk[1] === 0x54 &&
          rawKtrk[2] === 0x52 &&
          rawKtrk[3] === 0x4b
        ) {
          setBoundedCache(ktrkBytesCache, cacheKey, rawKtrk, 16);
          return rawKtrk;
        }
      } catch {
        // Fall through to optional unpacked artDir fallback below
      }
    }
  }

  if (opts.artDir) {
    const fallback = readTrackOneSFallback({ trackId, artDir: opts.artDir });
    if (fallback && Buffer.isBuffer(fallback.rawKtrk)) {
      return fallback.rawKtrk;
    }
  }
  return null;
}

function readTrackSkydomeArt({ trackId, artDir }) {
  const cleanId = String(trackId || "").trim();
  if (!isSafeId(cleanId)) return null;

  const safeArtDir = validateUsableArtDir(artDir);
  if (!safeArtDir) return null;

  const skyPath = findSkydomeFile(safeArtDir, cleanId);
  if (!skyPath) return null;
  const st = safeStat(skyPath);
  if (!st || !st.isFile()) return null;

  const cacheKey = `${skyPath}:${st.mtimeMs}:${st.size}`;
  if (skydomeKtrkCache.has(cacheKey)) return skydomeKtrkCache.get(cacheKey);

  try {
    const raw1s = fs.readFileSync(skyPath);
    const built = convertOneSToKtrk(raw1s);
    if (!built || !Buffer.isBuffer(built.rawKtrk)) return null;
    const entry = {
      rawKtrk: built.rawKtrk,
      meshUvTransforms: built.meshUvTransforms || {},
    };
    setBoundedCache(skydomeKtrkCache, cacheKey, entry, 16);
    return entry;
  } catch {
    return null;
  }
}

/**
 * Parse a track's unpacked `skydome.1s` into uncompressed `KTRK v2` bytes
 * (cached in memory; returns `null` if absent, invalid, or artDir is unsafe).
 */
export function readTrackSkydomeKtrk(optsOrTrackId, maybeArtDir = null) {
  const opts =
    optsOrTrackId && typeof optsOrTrackId === "object"
      ? optsOrTrackId
      : { trackId: optsOrTrackId, artDir: maybeArtDir };
  const entry = readTrackSkydomeArt({ trackId: opts.trackId, artDir: opts.artDir });
  return entry ? entry.rawKtrk : null;
}

/**
 * Safe texture asset lookup for a track (returns `{ bytes, contentType, format, ext }` or `null`).
 */
export function readTrackTextureAsset(optsOrTrackId, maybeTexName = null, maybeArtDir = null) {
  const opts =
    optsOrTrackId && typeof optsOrTrackId === "object"
      ? optsOrTrackId
      : { trackId: optsOrTrackId, texName: maybeTexName, artDir: maybeArtDir };
  const trackId = String(opts.trackId || "").trim();
  const texName = typeof opts.texName === "string" ? opts.texName : "";
  if (!isSafeId(trackId) || !isSafeTexName(texName)) return null;

  const safeArtDir = validateUsableArtDir(opts.artDir);
  if (!safeArtDir) return null;

  const index = getTrackTextureIndex(safeArtDir, trackId);
  const hit = lookupTextureInIndex(index, texName);
  if (!hit) return null;

  const verifiedPath = verifyRealPathContained(safeArtDir, hit.filePath);
  if (!verifiedPath) return null;
  try {
    return {
      bytes: fs.readFileSync(verifiedPath),
      contentType: hit.contentType,
      format: hit.format,
      ext: hit.ext,
    };
  } catch {
    return null;
  }
}

/**
 * Read track sidecars needed for replay playback and 3D inspection:
 * `{ startPose, graph, obs, properties, entry }`, inflating `obs_<id>.obsz` JSON.
 * When `packDir` does not mount the track and `artDir` is supplied, falls back
 * on demand to unpacked `<artDir>/track/<trackId>/track.1s`.
 */
export function readTrackSidecarsForReplay(optsOrTrackId, maybePackDir = null, maybeArtDir = null) {
  const opts =
    optsOrTrackId && typeof optsOrTrackId === "object"
      ? optsOrTrackId
      : { trackId: optsOrTrackId, packDir: maybePackDir, artDir: maybeArtDir };
  const trackId = String(opts.trackId || "").trim();
  if (!isSafeId(trackId)) {
    return { startPose: null, graph: null, obs: null, properties: null, entry: null };
  }

  const { dir: packDir } = resolveEffectivePackDir(opts.packDir);
  const tracksDoc = readJsonIfExists(path.join(packDir, "tracks.json"));
  const startDoc = readJsonIfExists(path.join(packDir, "track-start.json"));
  const propsDoc = readJsonIfExists(path.join(packDir, "track-properties.json"));

  const entry = tracksDoc && tracksDoc.tracks ? tracksDoc.tracks[trackId] || null : null;
  const startPose = startDoc && startDoc.tracks ? startDoc.tracks[trackId] || null : null;
  const properties = propsDoc && propsDoc.tracks ? propsDoc.tracks[trackId] || null : null;

  const graphPath = resolveContainedPath(packDir, "tracks", `graph_${trackId}.json`);
  const graph = graphPath ? readJsonIfExists(graphPath) : null;

  let obs = null;
  const obsPath = resolveContainedPath(packDir, "tracks", `obs_${trackId}.obsz`);
  if (obsPath && safeStat(obsPath)?.isFile()) {
    try {
      const buf = fs.readFileSync(obsPath);
      if (buf.byteLength >= 5) {
        obs = canonicalizeValue(parseObsz(buf));
      }
    } catch {
      obs = null;
    }
  }

  if (!entry && !startPose && !graph && !obs && !properties && opts.artDir) {
    const fallback = readTrackOneSFallback({ trackId, artDir: opts.artDir });
    if (fallback && fallback.sidecars) {
      return fallback.sidecars;
    }
  }

  return { startPose, graph, obs, properties, entry };
}

/**
 * Build the complete local track art descriptor for the Replay Studio viewer:
 * transform, KTRK texture resolution table, skydome availability/textures, and sidecars.
 */
export function getTrackArtBundle(optsOrTrackId, maybePackDir = null, maybeArtDir = null) {
  const opts =
    optsOrTrackId && typeof optsOrTrackId === "object"
      ? optsOrTrackId
      : { trackId: optsOrTrackId, packDir: maybePackDir, artDir: maybeArtDir };
  const trackId = String(opts.trackId || "").trim();
  if (!isSafeId(trackId)) {
    throw new Error(`Invalid trackId: "${trackId}"`);
  }

  const urlPrefix = typeof opts.urlPrefix === "string" && opts.urlPrefix ? opts.urlPrefix.replace(/\/+$/, "") : "/api/art";
  const { dir: packDir } = resolveEffectivePackDir(opts.packDir);
  const artInfo = resolveArtSource({
    explicitArtDir: opts.artDir || null,
    packDir,
  });

  const tracksDoc = readJsonIfExists(path.join(packDir, "tracks.json"));
  let entry = tracksDoc && tracksDoc.tracks ? tracksDoc.tracks[trackId] || null : null;

  const graphPath = resolveContainedPath(packDir, "tracks", `graph_${trackId}.json`);
  const obsPath = resolveContainedPath(packDir, "tracks", `obs_${trackId}.obsz`);
  let hasGraph = Boolean(graphPath && safeStat(graphPath)?.isFile());
  let hasObs = Boolean(obsPath && safeStat(obsPath)?.isFile());

  let ktrkBytes = readTrackKtrkBytes({ trackId, packDir });
  let geometrySource = ktrkBytes ? "pack" : "none";
  if (!ktrkBytes && !(entry && entry.procedural) && artInfo.available) {
    const fallback = readTrackOneSFallback({ trackId, artDir: artInfo.artDir });
    if (fallback && Buffer.isBuffer(fallback.rawKtrk)) {
      ktrkBytes = fallback.rawKtrk;
      geometrySource = "art-1s";
      if (!entry && fallback.entry) entry = fallback.entry;
      if (!hasGraph && fallback.sidecars && fallback.sidecars.graph) hasGraph = true;
      if (!hasObs && fallback.sidecars && fallback.sidecars.obs) hasObs = true;
    }
  }
  const hasKtkz = Boolean(ktrkBytes);
  const procedural = Boolean(!hasKtkz || (entry && entry.procedural));
  const transform = entry ? computeTrackTransformSafe(entry) : null;

  const texNames = ktrkBytes ? scanKtrkTextureNames(ktrkBytes) : [];
  const texIndex = artInfo.available ? getTrackTextureIndex(artInfo.artDir, trackId) : null;

  const textures = {};
  const missingTextures = [];
  let foundCount = 0;
  for (const texName of texNames) {
    const hit = texIndex ? lookupTextureInIndex(texIndex, texName) : null;
    if (hit) {
      foundCount += 1;
      textures[texName] = {
        found: true,
        format: hit.format,
        url: `${urlPrefix}/texture?track=${encodeURIComponent(trackId)}&name=${encodeURIComponent(texName)}`,
      };
    } else {
      missingTextures.push(texName);
      textures[texName] = {
        found: false,
        format: null,
        url: null,
      };
    }
  }

  const uvInfo =
    artInfo.available && ktrkBytes
      ? readTrackMeshUvTransforms({ trackId, artDir: artInfo.artDir, ktrkBytes })
      : { hasTrack1s: false, meshUvTransforms: {} };

  const skyArt = artInfo.available ? readTrackSkydomeArt({ trackId, artDir: artInfo.artDir }) : null;
  const skyKtrk = skyArt ? skyArt.rawKtrk : null;
  const hasSkydome = Boolean(skyKtrk);
  const skydomeTextures = {};
  const skydomeMissingTextures = [];
  if (skyKtrk) {
    for (const texName of scanKtrkTextureNames(skyKtrk)) {
      const hit = texIndex ? lookupTextureInIndex(texIndex, texName) : null;
      if (hit) {
        skydomeTextures[texName] = {
          found: true,
          format: hit.format,
          url: `${urlPrefix}/texture?track=${encodeURIComponent(trackId)}&name=${encodeURIComponent(texName)}`,
        };
      } else {
        skydomeMissingTextures.push(texName);
        skydomeTextures[texName] = { found: false, format: null, url: null };
      }
    }
  }

  return {
    trackId,
    procedural,
    hasKtkz,
    geometrySource,
    hasArtDir: artInfo.available,
    hasTrack1s: uvInfo.hasTrack1s,
    artSource: artInfo.source,
    transform,
    entry,
    textures,
    meshUvTransforms: uvInfo.meshUvTransforms,
    textureStats: {
      total: texNames.length,
      found: foundCount,
      missing: missingTextures.length,
    },
    missingTextures: missingTextures.slice(0, 40),
    hasSkydome,
    skydomeTextures,
    skydomeUvTransforms: skyArt ? skyArt.meshUvTransforms : {},
    skydomeMissingTextures: skydomeMissingTextures.slice(0, 20),
    hasGraph,
    hasObs,
  };
}

// ---------------------------------------------------------------------------
// Unpacked Kart 3D Model (`model.1s`) & Texture Slots (`0/1/2/shadow.png`)
// ---------------------------------------------------------------------------

function getKartDirectoryIndex(artDir) {
  if (kartDirIndexCache.has(artDir)) return kartDirIndexCache.get(artDir);
  const index = new Map();
  for (const root of getCachedUnpackedRoots(artDir)) {
    for (const container of ["kart_", "kart"]) {
      const containerPath = path.join(root, container);
      const st = safeStat(containerPath);
      if (!st || !st.isDirectory()) continue;
      let entries;
      try {
        entries = fs.readdirSync(containerPath, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => compareAscii(a.name, b.name));
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const key = normKey(ent.name);
        if (!index.has(key)) {
          index.set(key, path.join(containerPath, ent.name));
        }
      }
    }
  }
  setBoundedCache(kartDirIndexCache, artDir, index, 16);
  return index;
}

function getKartModelPresenceSet(artDir) {
  if (kartModelPresenceCache.has(artDir)) return kartModelPresenceCache.get(artDir);
  const dirIndex = getKartDirectoryIndex(artDir);
  const present = new Set();
  for (const [key, kartDir] of dirIndex.entries()) {
    if (safeStat(path.join(kartDir, "model.1s"))?.isFile()) {
      present.add(key);
      continue;
    }
    try {
      const entries = fs.readdirSync(kartDir, { withFileTypes: true });
      if (entries.some((e) => e.isFile() && e.name.toLowerCase() === "model.1s")) {
        present.add(key);
      }
    } catch {
      // ignore unreadable directory
    }
  }
  setBoundedCache(kartModelPresenceCache, artDir, present, 16);
  return present;
}

function resolveKartDirFiles(artDir, kartId) {
  if (!isSafeId(kartId)) return null;
  const dirIndex = getKartDirectoryIndex(artDir);
  const kartDir = dirIndex.get(normKey(kartId));
  if (!kartDir) return null;
  const verifiedDir = verifyRealPathContained(artDir, kartDir);
  if (!verifiedDir) return null;

  const filesByLower = new Map();
  try {
    for (const ent of fs.readdirSync(verifiedDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      if (!filesByLower.has(lower)) {
        filesByLower.set(lower, path.join(verifiedDir, ent.name));
      }
    }
  } catch {
    return null;
  }
  return { kartDir: verifiedDir, filesByLower };
}

function round6(v) {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function computeSmoothNormals(positions, indices) {
  return computeSmoothNormalsCcw(positions, indices, { asArray: true, roundDigits: 6 });
}

/**
 * Parse a kart's unpacked `model.1s` into local Z-up right-handed meshes
 * (`-Y = forward`, `+X = driver's left`, `-X = driver's right`, `+Z = up`) with
 * computed smooth normals, native top-left Direct3D UVs (`(u, v)`, `uvFlipY: false`,
 * matching track/skydome/obstacle textures uniformly), material texture slot
 * (`0`, `1`, `2`), and exact mesh bbox.
 *
 * Cached in memory; returns `null` cleanly if not found or invalid.
 */
export function readKartArtModel(optsOrKartId, maybeArtDir = null) {
  const opts =
    optsOrKartId && typeof optsOrKartId === "object"
      ? optsOrKartId
      : { kartId: optsOrKartId, artDir: maybeArtDir };
  const kartId = String(opts.kartId || "").trim();
  if (!isSafeId(kartId)) return null;

  const safeArtDir = validateUsableArtDir(opts.artDir);
  if (!safeArtDir) return null;

  const cacheKey = `${safeArtDir}::${normKey(kartId)}`;
  if (kartModelCache.has(cacheKey)) return kartModelCache.get(cacheKey);

  const located = resolveKartDirFiles(safeArtDir, kartId);
  if (!located) return null;
  const modelPath = located.filesByLower.get("model.1s");
  if (!modelPath) return null;

  const availableTextures = [];
  for (const slot of [0, 1, 2]) {
    if (located.filesByLower.has(`${slot}.png`)) {
      availableTextures.push(slot);
    }
  }
  const hasShadow = located.filesByLower.has("shadow.png");
  const defaultMatSlot = availableTextures.includes(1)
    ? 1
    : availableTextures.includes(0)
      ? 0
      : (availableTextures[0] ?? 0);

  let rawBytes;
  try {
    rawBytes = fs.readFileSync(modelPath);
  } catch {
    return null;
  }
  if (
    rawBytes.byteLength < 16 ||
    rawBytes[0] !== KART_MODEL_MAGIC[0] ||
    rawBytes[1] !== KART_MODEL_MAGIC[1] ||
    rawBytes[2] !== KART_MODEL_MAGIC[2] ||
    rawBytes[3] !== KART_MODEL_MAGIC[3]
  ) {
    return null;
  }

  let children;
  try {
    const reader = new SceneGraphReader(rawBytes);
    const nameRes = reader.readWstr(8);
    const childCnt = reader.u32(nameRes.off);
    if (childCnt > 4096) return null;
    let off = nameRes.off + 4;
    children = [];
    for (let i = 0; i < childCnt; i += 1) {
      const chRes = reader.readSceneNode(off);
      children.push(chRes.val);
      off = chRes.off;
    }
  } catch {
    return null;
  }

  const meshes = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  function resolveMatSlot(texName) {
    if (typeof texName === "string" && texName.trim()) {
      const m = texName.trim().match(/^([012])(?:\.png)?$/i);
      if (m) {
        const slot = Number(m[1]);
        if (availableTextures.length === 0 || availableTextures.includes(slot)) {
          return slot;
        }
      }
    }
    return defaultMatSlot;
  }

  function walk(node, parentMat, parentName, inhTex) {
    const curMat = mulMat4(parentMat, rtsToMat4(node.transform));
    const curName = node.name && node.name.trim() ? node.name.trim() : parentName;
    const curTex = node.texture || inhTex;

    if (node.kind === "mesh" && node.geo && node.geo.positions && node.geo.indices) {
      const rawPos = node.geo.positions;
      const rawUvs = node.geo.uvs;
      const vc = Math.floor(rawPos.length / 3);
      const flip = det3Mat4(curMat) < 0.0;
      const indices = expandIndices(node.geo, node.ver, flip);
      if (vc > 0 && indices.length > 0) {
        const m0 = curMat[0], m1 = curMat[1], m2 = curMat[2], m3 = curMat[3];
        const m4 = curMat[4], m5 = curMat[5], m6 = curMat[6], m7 = curMat[7];
        const m8 = curMat[8], m9 = curMat[9], m10 = curMat[10], m11 = curMat[11];

        const positions = new Array(vc * 3);
        const uvs = new Array(vc * 2);

        for (let i = 0; i < vc; i += 1) {
          const px = f32(rawPos[3 * i]);
          const py = f32(rawPos[3 * i + 1]);
          const pz = f32(rawPos[3 * i + 2]);
          let wx = f32(f32(f32(f32(m0 * px) + f32(m1 * py)) + f32(m2 * pz)) + m3);
          let wy = f32(f32(f32(f32(m4 * px) + f32(m5 * py)) + f32(m6 * pz)) + m7);
          let wz = f32(f32(f32(f32(m8 * px) + f32(m9 * py)) + f32(m10 * pz)) + m11);
          if (!Number.isFinite(wx)) wx = 0;
          if (!Number.isFinite(wy)) wy = 0;
          if (!Number.isFinite(wz)) wz = 0;

          if (wx < minX) minX = wx;
          if (wy < minY) minY = wy;
          if (wz < minZ) minZ = wz;
          if (wx > maxX) maxX = wx;
          if (wy > maxY) maxY = wy;
          if (wz > maxZ) maxZ = wz;

          positions[3 * i] = round6(wx);
          positions[3 * i + 1] = round6(wy);
          positions[3 * i + 2] = round6(wz);

          // Preserve raw Direct3D top-left UVs (`uvFlipY: false`) so all track/skydome/kart textures load uniformly
          const rawU = rawUvs && 2 * i + 1 < rawUvs.length && Number.isFinite(rawUvs[2 * i]) ? rawUvs[2 * i] : 0;
          const rawV = rawUvs && 2 * i + 1 < rawUvs.length && Number.isFinite(rawUvs[2 * i + 1]) ? rawUvs[2 * i + 1] : 0;
          uvs[2 * i] = round6(rawU);
          uvs[2 * i + 1] = round6(rawV);
        }

        // Canonicalize closed submeshes with negative signed volume to outward CCW before computing normals
        if (computeSignedVolume(positions, indices) < -1e-5) {
          swapTriangleWindingInPlace(indices);
        }
        const normals = computeSmoothNormals(positions, indices);
        meshes.push({
          name: curName || `mesh_${meshes.length}`,
          matSlot: resolveMatSlot(curTex),
          positions,
          normals,
          uvs,
          indices,
        });
      }
    }

    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i += 1) {
        walk(node.children[i], curMat, curName, curTex);
      }
    }
  }

  for (let i = 0; i < children.length; i += 1) {
    walk(children[i], IDENT_MAT4, "", "");
  }

  if (meshes.length === 0 || !Number.isFinite(minX)) {
    return null;
  }

  const result = {
    kartId: kartId.toLowerCase(),
    uvFlipY: false,
    normalsFrame: KART_NORMALS_FRAME_ZUP_CCW,
    winding: "ccw",
    meshes,
    availableTextures,
    hasShadow,
    bbox: {
      min: [round6(minX), round6(minY), round6(minZ)],
      max: [round6(maxX), round6(maxY), round6(maxZ)],
    },
  };
  setBoundedCache(kartModelCache, cacheKey, result, 32);
  return result;
}

/**
 * Read a kart's PNG texture slot (`"0"`, `"1"`, `"2"`, or `"shadow"`).
 * Returns `{ bytes: Buffer, contentType: "image/png" }` or `null`.
 */
export function readKartTextureAsset(optsOrKartId, maybeSlot = null, maybeArtDir = null) {
  const opts =
    optsOrKartId && typeof optsOrKartId === "object"
      ? optsOrKartId
      : { kartId: optsOrKartId, slot: maybeSlot, artDir: maybeArtDir };
  const kartId = String(opts.kartId || "").trim();
  const slot = String(opts.slot ?? "").trim().toLowerCase();
  if (!isSafeId(kartId) || !VALID_KART_SLOTS.has(slot)) return null;

  const safeArtDir = validateUsableArtDir(opts.artDir);
  if (!safeArtDir) return null;

  const located = resolveKartDirFiles(safeArtDir, kartId);
  if (!located) return null;
  const pngPath = located.filesByLower.get(`${slot}.png`);
  if (!pngPath) return null;

  const verifiedPath = verifyRealPathContained(safeArtDir, pngPath);
  if (!verifiedPath) return null;

  try {
    return {
      bytes: fs.readFileSync(verifiedPath),
      contentType: "image/png",
    };
  } catch {
    return null;
  }
}
