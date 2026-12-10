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
import { extractCanonicalTrackBinary } from "../byoa/canonical-hash.mjs";
import {
  IDENT_MAT4,
  SceneGraphReader,
  convertOneSToKtrk,
  detectEncryptedArchives,
  det3Mat4,
  expandIndices,
  mulMat4,
  rtsToMat4,
} from "../byoa/convert-unpacked.mjs";
import { loadCommonTrackMetadata } from "../byoa/converters/track-sidecars.mjs";
import { normalizeTrackMode } from "../byoa/official-hashes.mjs";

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
const f32 = Math.fround;

// Bounded in-memory caches keyed by resolved root path
const encryptedCheckCache = new Map();
const commonMetaCache = new Map();
const trackDirLookupCache = new Map();
const textureIndexCache = new Map();
const ktrkBytesCache = new Map();
const trackUvCache = new Map();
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
  commonMetaCache.clear();
  trackDirLookupCache.clear();
  textureIndexCache.clear();
  ktrkBytesCache.clear();
  trackUvCache.clear();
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
  let hasEncrypted = encryptedCheckCache.get(cacheKey);
  if (hasEncrypted === undefined) {
    hasEncrypted = detectEncryptedArchives(resolved);
    setBoundedCache(encryptedCheckCache, cacheKey, hasEncrypted, 32);
  }
  if (hasEncrypted) {
    return {
      ok: false,
      resolved: null,
      reason:
        `Refused: "${resolved}" contains encrypted archive files. ` +
        "ReKart Arena ships zero archive decryption keys; point to an already-unpacked directory.",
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
 *   1. `explicitArtDir`
 *   2. `<packDir>/.local-art-source.json` (`unpackedDir`)
 *   3. `process.env.REKART_ARENA_ART_DIR`
 *   4. `null`
 *
 * Refuses missing directories and any directory containing encrypted archive files.
 */
export function resolveArtSource(optsOrExplicit = {}, maybePackDir = null) {
  let explicitArtDir = null;
  let packDir = null;
  if (optsOrExplicit && typeof optsOrExplicit === "object") {
    explicitArtDir = optsOrExplicit.explicitArtDir ?? optsOrExplicit.artDir ?? null;
    packDir = optsOrExplicit.packDir ?? null;
  } else {
    explicitArtDir = optsOrExplicit ?? null;
    packDir = maybePackDir ?? null;
  }

  // 1. Explicit override
  if (typeof explicitArtDir === "string" && explicitArtDir.trim()) {
    const check = checkDirectorySafeUnencrypted(explicitArtDir.trim());
    if (!check.ok) {
      return { available: false, artDir: null, source: "explicit", reason: check.reason };
    }
    return { available: true, artDir: check.resolved, source: "explicit" };
  }

  // 2. Pack-local non-hashed hint (`<packDir>/.local-art-source.json`)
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

  // 3. Environment variable fallback
  const envDir = process.env.REKART_ARENA_ART_DIR;
  if (typeof envDir === "string" && envDir.trim()) {
    const check = checkDirectorySafeUnencrypted(envDir.trim());
    if (!check.ok) {
      return { available: false, artDir: null, source: "env", reason: check.reason };
    }
    return { available: true, artDir: check.resolved, source: "env" };
  }

  return {
    available: false,
    artDir: null,
    source: "none",
    reason: hintFailureReason || "No local unpacked art directory configured",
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

  const trackRoot = path.join(artDir, "track");
  const trackAltRoot = path.join(artDir, "track_");
  const trackIdx = getSubdirIndexCaseInsensitive(trackRoot);
  const trackAltIdx = getSubdirIndexCaseInsensitive(trackAltRoot);

  const idKey = normKey(trackId);
  addDir(trackIdx.get(idKey));
  addDir(trackAltIdx.get(idKey));

  // Optional `folder=` alias from unpacked common track metadata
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
  if (meta && typeof meta.folder === "string" && meta.folder.trim()) {
    const folderKey = normKey(meta.folder.trim());
    addDir(trackIdx.get(folderKey));
    addDir(trackAltIdx.get(folderKey));
  }

  return dirs;
}

function getTrackTextureIndex(artDir, trackId) {
  const cacheKey = `${artDir}::${normKey(trackId)}`;
  if (textureIndexCache.has(cacheKey)) return textureIndexCache.get(cacheKey);

  const trackDirs = resolveTrackArtDirectories(artDir, trackId);
  const theme = String(trackId).split("_")[0].toLowerCase();
  const themeRoot = path.join(artDir, "theme");
  const themeIdx = getSubdirIndexCaseInsensitive(themeRoot);
  const themeDir = themeIdx.get(normKey(theme)) || path.join(themeRoot, theme);
  const commonThemeDir = themeIdx.get("common") || path.join(themeRoot, "common");

  const searchDirs = [
    ...trackDirs,
    path.join(themeDir, "texture"),
    themeDir,
    path.join(commonThemeDir, "texture"),
    commonThemeDir,
  ];

  const exactMap = new Map();
  const stemMap = new Map();
  const localeFallbackMap = new Map();

  for (const dir of searchDirs) {
    const st = safeStat(dir);
    if (!st || !st.isDirectory()) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => compareAscii(a.name, b.name));
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      const meta = TEXTURE_EXT_META[ext];
      if (!meta) continue;
      const fullPath = path.join(dir, ent.name);
      const record = {
        filePath: fullPath,
        ext,
        format: meta.format,
        contentType: meta.contentType,
      };
      const lowerFull = normKey(ent.name);
      const stem = lowerFull.slice(0, -ext.length);
      const trimmedStem = stem.trim();
      if (!exactMap.has(lowerFull)) exactMap.set(lowerFull, record);
      if (!stemMap.has(stem)) stemMap.set(stem, record);
      if (trimmedStem && trimmedStem !== stem && !stemMap.has(trimmedStem)) {
        stemMap.set(trimmedStem, record);
      }
      const stripped = trimmedStem.replace(/@[a-z]{2}$/, "");
      if (stripped && stripped !== trimmedStem && !localeFallbackMap.has(stripped)) {
        localeFallbackMap.set(stripped, record);
      }
    }
  }

  const index = { exactMap, stemMap, localeFallbackMap, trackDirs };
  setBoundedCache(textureIndexCache, cacheKey, index, 32);
  return index;
}

function lookupTextureInIndex(index, texName) {
  if (!index || !isSafeTexName(texName)) return null;
  const rawKey = normKey(texName);
  const trimmedKey = rawKey.trim();
  const hit =
    index.exactMap.get(rawKey) ||
    index.stemMap.get(rawKey) ||
    index.exactMap.get(trimmedKey) ||
    index.stemMap.get(trimmedKey) ||
    index.localeFallbackMap.get(trimmedKey) ||
    index.stemMap.get(`${trimmedKey}00`);
  if (hit) return hit;
  // Also try stripping an explicit extension from the requested name
  const ext = path.extname(trimmedKey);
  if (ext && TEXTURE_EXT_META[ext]) {
    const stem = trimmedKey.slice(0, -ext.length);
    return (
      index.stemMap.get(stem) ||
      index.stemMap.get(stem.trim()) ||
      index.localeFallbackMap.get(stem.trim()) ||
      null
    );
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

function readTrackMeshUvTransforms({ trackId, artDir, ktrkBytes = null }) {
  if (!isSafeId(trackId)) return { hasTrack1s: false, meshUvTransforms: {} };
  const safeArtDir = validateUsableArtDir(artDir);
  if (!safeArtDir) return { hasTrack1s: false, meshUvTransforms: {} };

  const track1sPath = findTrackOneSFile(safeArtDir, trackId);
  if (!track1sPath) return { hasTrack1s: false, meshUvTransforms: {} };
  const st = safeStat(track1sPath);
  if (!st || !st.isFile()) return { hasTrack1s: false, meshUvTransforms: {} };

  const cacheKey = `${track1sPath}:${st.mtimeMs}:${st.size}`;
  let cached = trackUvCache.get(cacheKey);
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
 * Return uncompressed `KTRK v2` bytes for a track in `packDir` (or `null` for
 * procedural demo tracks / missing geometry).
 */
export function readTrackKtrkBytes(optsOrTrackId, maybePackDir = null) {
  const opts =
    optsOrTrackId && typeof optsOrTrackId === "object"
      ? optsOrTrackId
      : { trackId: optsOrTrackId, packDir: maybePackDir };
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
  if (!ktkzPath) return null;
  const st = safeStat(ktkzPath);
  if (!st || !st.isFile()) return null;

  const verifiedPath = verifyRealPathContained(packDir, ktkzPath);
  if (!verifiedPath) return null;

  const cacheKey = `${verifiedPath}:${st.mtimeMs}:${st.size}`;
  if (ktrkBytesCache.has(cacheKey)) return ktrkBytesCache.get(cacheKey);

  try {
    const rawKtrk = extractCanonicalTrackBinary("ktkz", fs.readFileSync(verifiedPath));
    if (
      !Buffer.isBuffer(rawKtrk) ||
      rawKtrk.byteLength < 44 ||
      rawKtrk[0] !== 0x4b ||
      rawKtrk[1] !== 0x54 ||
      rawKtrk[2] !== 0x52 ||
      rawKtrk[3] !== 0x4b
    ) {
      return null;
    }
    setBoundedCache(ktrkBytesCache, cacheKey, rawKtrk, 16);
    return rawKtrk;
  } catch {
    return null;
  }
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
 */
export function readTrackSidecarsForReplay(optsOrTrackId, maybePackDir = null) {
  const opts =
    optsOrTrackId && typeof optsOrTrackId === "object"
      ? optsOrTrackId
      : { trackId: optsOrTrackId, packDir: maybePackDir };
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
      if (buf.byteLength > 4) {
        const inflated = zlib.inflateSync(buf.subarray(4));
        obs = JSON.parse(inflated.toString("utf8"));
      }
    } catch {
      obs = null;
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
  const entry = tracksDoc && tracksDoc.tracks ? tracksDoc.tracks[trackId] || null : null;

  const graphPath = resolveContainedPath(packDir, "tracks", `graph_${trackId}.json`);
  const obsPath = resolveContainedPath(packDir, "tracks", `obs_${trackId}.obsz`);
  const hasGraph = Boolean(graphPath && safeStat(graphPath)?.isFile());
  const hasObs = Boolean(obsPath && safeStat(obsPath)?.isFile());

  const ktrkBytes = readTrackKtrkBytes({ trackId, packDir });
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
  for (const container of ["kart_", "kart"]) {
    const containerPath = path.join(artDir, container);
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
  const vc = Math.floor(positions.length / 3);
  const normals = new Float64Array(vc * 3);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i];
    const i1 = indices[i + 1];
    const i2 = indices[i + 2];
    if (i0 >= vc || i1 >= vc || i2 >= vc) continue;
    const p0x = positions[i0 * 3];
    const p0y = positions[i0 * 3 + 1];
    const p0z = positions[i0 * 3 + 2];
    const e1x = positions[i1 * 3] - p0x;
    const e1y = positions[i1 * 3 + 1] - p0y;
    const e1z = positions[i1 * 3 + 2] - p0z;
    const e2x = positions[i2 * 3] - p0x;
    const e2y = positions[i2 * 3 + 1] - p0y;
    const e2z = positions[i2 * 3 + 2] - p0z;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[i0 * 3] += nx;
    normals[i0 * 3 + 1] += ny;
    normals[i0 * 3 + 2] += nz;
    normals[i1 * 3] += nx;
    normals[i1 * 3 + 1] += ny;
    normals[i1 * 3 + 2] += nz;
    normals[i2 * 3] += nx;
    normals[i2 * 3 + 1] += ny;
    normals[i2 * 3 + 2] += nz;
  }
  const out = new Array(vc * 3);
  for (let v = 0; v < vc; v += 1) {
    const nx = normals[v * 3];
    const ny = normals[v * 3 + 1];
    const nz = normals[v * 3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      out[v * 3] = round6(nx / len);
      out[v * 3 + 1] = round6(ny / len);
      out[v * 3 + 2] = round6(nz / len);
    } else {
      out[v * 3] = 0;
      out[v * 3 + 1] = 0;
      out[v * 3 + 2] = 1;
    }
  }
  return out;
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
