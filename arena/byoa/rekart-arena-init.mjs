#!/usr/bin/env node
/**
 * ReKart Arena BYOA Local Initialization & 0-ULP Verification CLI.
 *
 * Modes:
 *   --demo --out <dir>
 *       Build a ready-to-train offline cache from the CC0 Demo Pack and verify
 *       its SHA-256 digests against `official-hashes.json`.
 *
 *   --pack <extracted-dir> --out <dir> [--pool single|classic_speed|classic|grip4_speed|hard|popular_speed|popular|all] [--tracks id1,id2] [--fail-on-banned]
 *       Strip all non-physics assets (models, textures, audio, UI/provenance
 *       metadata) from a user's locally extracted AssetPack directory, verify
 *       every track and kart SHA-256 against `official-hashes.json`
 *       (`tracks` + `kartsByIdHash`), filter/enforce `banned-karts.json`, and
 *       write a clean `arena-pack.json` manifest ready for `rekart_phys` and
 *       `kartsim`.
 *
 *   --client-dir <dir> --out <dir> [--extractor <cmd>]
 *       Validate the local directory exists, optionally invoke a user-supplied
 *       local extractor command via `--extractor` (ships ZERO built-in
 *       commercial decryption keys or proprietary archive bypass code), and
 *       run the exact same strip + 0-ULP SHA-256 verification pipeline.
 *
 * Zero external dependencies (pure Node.js built-ins).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ARENA_STEP_DT_MS } from "../../WebClient/public/engine/arena-engine-adapter.js";
import {
  countGraphWarpnextElements,
  extractCanonicalTrackBinary,
  extractPhysicsOnlyKart,
  extractPhysicsTrackGraph,
  extractPhysicsTrackManifest,
  extractPhysicsTrackProperties,
  extractPhysicsTrackStart,
  extractPhysicsTrackSurfaces,
  extractPhysicsTrackWarpConfig,
  hashKartId,
  sha256File,
} from "./canonical-hash.mjs";
import {
  writeLocalConfig,
  writePackArtSourceHint,
} from "../cli/local-config.mjs";
import {
  collectUnpackedSearchRoots,
  convertUnpackedDirectory,
  formatEncryptedArchiveError,
  inspectEncryptedArchives,
} from "./convert-unpacked.mjs";
import {
  DEFAULT_BLACKLIST_PATH,
  DEFAULT_HASHES_PATH,
  applyOfficialKartCollisionBounds,
  collectTrackPhysicsComponents,
  evaluateKartBlacklist,
  getTrackComponentsWarpEdgeCount,
  isExcludedCrossoverTrack,
  loadDefaultBlacklist,
  loadDefaultOfficialHashes,
  loadPackPhysicsTables,
  normalizeTrackMode,
  resolvePackTrackWarpConfig,
  verifyByoaPack,
  verifyKartEntry,
  verifyTrackEntry,
} from "./official-hashes.mjs";

export const ARENA_PACK_SCHEMA = "rekart-arena-pack/v1";
export const DEFAULT_OUT_DIR = "./.rekart-arena-cache";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TRACK_POOLS_PATH = path.join(__dirname, "track-pools.json");
export const DEFAULT_DEMO_PACK_DIR = path.resolve(
  __dirname,
  "..",
  "..",
  "WebClient",
  "public",
  "assets",
  "demo-pack"
);

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function sortObjectKeysAscii(obj) {
  const out = {};
  for (const k of Object.keys(obj || {}).sort(compareAscii)) {
    out[k] = obj[k];
  }
  return out;
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

function resolveFileInDir(baseDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const full = path.resolve(baseDir, clean);
  const root = path.resolve(baseDir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return full;
}

function shellQuote(value) {
  if (process.platform === "win32") {
    return `"${String(value).replace(/"/g, '\\"')}"`;
  }
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function resolveTrackFilter({ pool = null, tracks = null, trackPoolsPath = DEFAULT_TRACK_POOLS_PATH }) {
  if (Array.isArray(tracks) && tracks.length > 0) {
    return new Set(tracks.map((s) => String(s).trim()).filter(Boolean));
  }
  if (!pool) return null;
  const poolsDoc = readJson(trackPoolsPath);
  if (pool === "single") {
    return new Set([poolsDoc.singleTrack.id]);
  }
  if (pool === "classic_speed" || pool === "classic") {
    return new Set(poolsDoc.classicRandomPool.tracks);
  }
  if (pool === "grip4_speed" || pool === "hard") {
    return new Set(poolsDoc.hardRandomPool.tracks);
  }
  if (pool === "popular_speed" || pool === "popular") {
    return new Set(poolsDoc.popularPool.tracks);
  }
  if (pool === "all" || pool === "all-normal") {
    return new Set(poolsDoc.allNormalRaceTracks.tracks);
  }
  throw new Error(
    `Unsupported --pool "${pool}" (expected single, classic_speed, classic, grip4_speed, hard, popular_speed, popular, or all)`
  );
}

/**
 * Initialize a ready-to-train local offline cache from the CC0 Demo Pack
 * and verify its SHA-256 digests against `official-hashes.json`.
 */
export function initDemoPack({
  outDir,
  demoSrcDir = DEFAULT_DEMO_PACK_DIR,
  hashesPath = DEFAULT_HASHES_PATH,
  hashManifest = null,
} = {}) {
  if (!outDir) throw new Error("initDemoPack requires outDir");
  const resolvedOut = path.resolve(outDir);
  const resolvedDemoSrc = path.resolve(demoSrcDir);
  if (!fs.existsSync(resolvedDemoSrc) || !fs.statSync(resolvedDemoSrc).isDirectory()) {
    throw new Error(`CC0 demo-pack source directory not found: ${resolvedDemoSrc}`);
  }

  const manifest = hashManifest || (hashesPath ? readJson(hashesPath) : loadDefaultOfficialHashes());
  if (!manifest.demoPack) {
    throw new Error("official-hashes.json is missing demoPack verification metadata");
  }

  const demoKartSrc = path.join(resolvedDemoSrc, "karts", "demo_kart.json");
  const demoTracksSrc = path.join(resolvedDemoSrc, "tracks.json");
  const demoManifestSrc = path.join(resolvedDemoSrc, "pack.manifest.json");
  if (!fs.existsSync(demoKartSrc) || !fs.existsSync(demoTracksSrc)) {
    throw new Error(`Incomplete CC0 demo-pack at ${resolvedDemoSrc}`);
  }

  // 1. Verify raw file SHA-256 AND canonical physics SHA-256 of demo_kart.json
  const actualKartFileSha = sha256File(demoKartSrc);
  if (manifest.demoPack.kartFileSha256 && actualKartFileSha !== manifest.demoPack.kartFileSha256) {
    throw new Error(
      `Demo kart file SHA-256 mismatch: expected ${manifest.demoPack.kartFileSha256}, got ${actualKartFileSha}`
    );
  }

  const demoKartJson = readJson(demoKartSrc);
  const kartCheck = verifyKartEntry("demo_kart", demoKartJson, {
    hashManifest: manifest,
    blacklist: null,
    mode: "demo",
  });
  if (!kartCheck.ok) {
    throw new Error(
      `Demo kart physics SHA-256 mismatch: expected ${kartCheck.expectedSha256}, got ${kartCheck.actualSha256}`
    );
  }

  const demoTracksDoc = readJson(demoTracksSrc);
  const demoTrackEntry = demoTracksDoc.tracks && demoTracksDoc.tracks.demo_R01;
  if (!demoTrackEntry) {
    throw new Error(`Demo pack tracks.json missing demo_R01 at ${demoTracksSrc}`);
  }
  const trackCheck = verifyTrackEntry("demo_R01", { manifest: demoTrackEntry }, {
    hashManifest: manifest,
    mode: "demo",
  });
  if (!trackCheck.ok) {
    throw new Error(
      `Demo track physics SHA-256 mismatch: expected ${trackCheck.expectedSha256}, got ${trackCheck.actualSha256}`
    );
  }

  // 2. Write clean physics-only demo cache to outDir
  fs.mkdirSync(path.join(resolvedOut, "karts"), { recursive: true });
  fs.copyFileSync(demoKartSrc, path.join(resolvedOut, "karts", "demo_kart.json"));
  if (fs.existsSync(demoManifestSrc)) {
    fs.copyFileSync(demoManifestSrc, path.join(resolvedOut, "pack.manifest.json"));
  }
  const cleanTracksJson = {
    default: "demo_R01",
    mirrorX: false,
    tracks: {
      demo_R01: {
        ...extractPhysicsTrackManifest(demoTrackEntry),
        mode: "speed",
        ktkz: null,
      },
    },
  };
  writeJson(path.join(resolvedOut, "tracks.json"), cleanTracksJson);

  const hashesManifestSha = hashesPath && fs.existsSync(hashesPath) ? sha256File(hashesPath) : null;
  const arenaPack = {
    schema: ARENA_PACK_SCHEMA,
    mode: "demo",
    license: "CC0-1.0",
    engineTargets: ["rekart_phys", "kartsim"],
    coordSystem: "z-up",
    stepDtMs: ARENA_STEP_DT_MS,
    hashesManifestSchema: manifest.schema,
    hashesManifestSha256: hashesManifestSha,
    verified: true,
    counts: {
      tracks: 1,
      karts: 1,
      bannedKartsExcluded: 0,
    },
    files: {
      tracksManifest: "tracks.json",
      kartsDir: "karts",
      packManifest: fs.existsSync(demoManifestSrc) ? "pack.manifest.json" : null,
    },
    tracks: {
      demo_R01: {
        sha256: trackCheck.actualSha256,
        mode: "speed",
        hashScope: trackCheck.actualScope,
        procedural: true,
        laps: demoTrackEntry.laps || 3,
      },
    },
    kartsByIdHash: {
      [kartCheck.kartIdSha256]: kartCheck.actualSha256,
    },
    demoPack: {
      kartId: "demo_kart",
      kartFileSha256: actualKartFileSha,
      kartPhysicsSha256: kartCheck.actualSha256,
      trackId: "demo_R01",
      trackPhysicsSha256: trackCheck.actualSha256,
    },
  };
  writeJson(path.join(resolvedOut, "arena-pack.json"), arenaPack);

  // 3. Re-verify written output directory
  const postVerify = verifyByoaPack(resolvedOut, {
    hashManifest: manifest,
    blacklist: null,
    mode: "demo",
  });
  if (!postVerify.ok) {
    throw new Error(`Post-write verification failed for demo cache: ${postVerify.errors.join("; ")}`);
  }

  return {
    ok: true,
    mode: "demo",
    sourceDir: resolvedDemoSrc,
    outDir: resolvedOut,
    arenaPackPath: path.join(resolvedOut, "arena-pack.json"),
    tracksVerified: postVerify.tracksVerified,
    kartsVerified: postVerify.kartsVerified,
    bannedKartsExcluded: [],
    demoKartFileSha256: actualKartFileSha,
    demoKartPhysicsSha256: kartCheck.actualSha256,
    demoTrackPhysicsSha256: trackCheck.actualSha256,
    postVerify,
  };
}

function looksLikeRawUnpackedClientDir(dir) {
  if (
    fs.existsSync(path.join(dir, "tracks.json")) ||
    fs.existsSync(path.join(dir, "karts"))
  ) {
    return false;
  }
  const searchRoots = collectUnpackedSearchRoots(dir);
  for (let i = 0; i < searchRoots.length; i += 1) {
    const rootDir = searchRoots[i];
    if (i === 0 && fs.existsSync(path.join(rootDir, "track.1s"))) return true;
    for (const name of ["track", "track_", "tracks", "kart_", "kart"]) {
      const sub = path.join(rootDir, name);
      if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) return true;
    }
    try {
      for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (fs.existsSync(path.join(rootDir, ent.name, "track.1s"))) return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function isStructurallyValidKtkzFile(filePath) {
  try {
    const raw = extractCanonicalTrackBinary("ktkz", fs.readFileSync(filePath));
    return (
      raw.byteLength >= 44 &&
      raw[0] === 0x4b &&
      raw[1] === 0x54 &&
      raw[2] === 0x52 &&
      raw[3] === 0x4b &&
      raw.readUInt32LE(8) > 0
    );
  } catch {
    return false;
  }
}

/**
 * Strip non-physics assets from a locally extracted AssetPack directory
 * (or auto-convert a raw already-unpacked client directory), verify track & kart
 * SHA-256 digests against `official-hashes.json`, filter `banned-karts.json`,
 * and emit a physics-only cache + `arena-pack.json`.
 *
 * By default (`strict: false`), supports multi-version classic clients tolerantly:
 *   - Primary (latest client) and accepted-legacy hashes verify cleanly.
 *   - Excluded crossover IP tracks and banned karts are automatically filtered.
 *   - Structurally valid version-drifted or newer-client extra tracks/karts are
 *     mounted for local training with explicit non-blocking warnings.
 *   - Corrupt geometry, invalid kart JSON, encrypted archives, and empty packs
 *     always fail closed.
 * Pass `strict: true` (`--strict`) to require 100% exact hash match with zero
 * version drift or unlisted items.
 */
export function initFromExtractedPack({
  packDir,
  outDir,
  artDir = null,
  saveConfig = false,
  configPath = null,
  hashesPath = DEFAULT_HASHES_PATH,
  blacklistPath = DEFAULT_BLACKLIST_PATH,
  trackPoolsPath = DEFAULT_TRACK_POOLS_PATH,
  hashManifest = null,
  blacklist = undefined,
  pool = null,
  tracks = null,
  merge = "auto",
  failOnBanned = false,
  strict = false,
} = {}) {
  if (!packDir) throw new Error("initFromExtractedPack requires packDir");
  if (!outDir) throw new Error("initFromExtractedPack requires outDir");
  const resolvedPackInput = path.resolve(packDir);
  const resolvedOut = path.resolve(outDir);

  if (!fs.existsSync(resolvedPackInput) || !fs.statSync(resolvedPackInput).isDirectory()) {
    throw new Error(`Extracted pack directory does not exist: ${resolvedPackInput}`);
  }
  const encInfo = inspectEncryptedArchives(resolvedPackInput);
  if (encInfo.found) {
    throw new Error(formatEncryptedArchiveError(resolvedPackInput, encInfo));
  }

  const trackFilter = resolveTrackFilter({ pool, tracks, trackPoolsPath });

  let autoConvertStagingDir = null;
  let autoConverted = false;
  let resolvedPack = resolvedPackInput;

  try {
    if (looksLikeRawUnpackedClientDir(resolvedPackInput)) {
      autoConvertStagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-autoconv-"));
      convertUnpackedDirectory({
        inDir: resolvedPackInput,
        outDir: autoConvertStagingDir,
        tracksFilter: trackFilter ? Array.from(trackFilter) : null,
      });
      resolvedPack = autoConvertStagingDir;
      autoConverted = true;
    }

    const manifest = hashManifest || (hashesPath ? readJson(hashesPath) : loadDefaultOfficialHashes());
    const bl =
      blacklist !== undefined
        ? blacklist
        : blacklistPath && fs.existsSync(blacklistPath)
          ? readJson(blacklistPath)
          : loadDefaultBlacklist();

    const tables = loadPackPhysicsTables(resolvedPack);

    // 1. Validate & verify tracks BEFORE writing output
    const mountedTracks = [];
    const trackMismatches = [];
    const unknownTracks = [];
    const excludedCrossoverTracks = [];
    const warnings = [];
    const errors = [];
    let tracksExact = 0;
    let tracksLegacy = 0;

    if (tables.tracksManifest && tables.tracksManifest.tracks) {
      const allIds = Object.keys(tables.tracksManifest.tracks).sort(compareAscii);
      const selectedIds = trackFilter ? allIds.filter((id) => trackFilter.has(id)) : allIds;

      if (trackFilter) {
        for (const reqId of trackFilter) {
          if (isExcludedCrossoverTrack(reqId)) {
            errors.push(`Requested track "${reqId}" belongs to an excluded crossover IP theme`);
            continue;
          }
          if (!Object.prototype.hasOwnProperty.call(tables.tracksManifest.tracks, reqId)) {
            errors.push(`Requested track "${reqId}" not found in ${path.join(resolvedPack, "tracks.json")}`);
          }
        }
      }

      for (const trackId of selectedIds) {
        if (isExcludedCrossoverTrack(trackId)) {
          excludedCrossoverTracks.push(trackId);
          continue;
        }
        const entry = tables.tracksManifest.tracks[trackId];
        try {
          const components = collectTrackPhysicsComponents(resolvedPack, trackId, entry, tables);
          const warpEdgeCount = getTrackComponentsWarpEdgeCount(components);
          const warpConfig = resolvePackTrackWarpConfig(trackId, tables);
          if (warpEdgeCount > 0 && !warpConfig) {
            errors.push(
              `Track "${trackId}": missing warpConfig (warp-config.json) for ${warpEdgeCount} warpnext portal edge(s); ` +
                `re-convert from unpacked client files with track.bml / track.xml present`
            );
            continue;
          }
          const check = verifyTrackEntry(trackId, components, { hashManifest: manifest, mode: "official" });

          if (check.known && check.hashMatch) {
            const matchStatus = check.matchedVariant === "accepted-legacy" ? "exact-legacy" : "exact";
            if (matchStatus === "exact-legacy") tracksLegacy += 1;
            else tracksExact += 1;
            mountedTracks.push({
              trackId,
              entry,
              components,
              warpConfig,
              sha256: check.actualSha256,
              hashScope: check.actualScope,
              mode: normalizeTrackMode(entry.mode),
              matchStatus,
            });
            continue;
          }

          // For non-matching or unlisted tracks, verify structural KTRK integrity so
          // corrupt/tampered binaries always fail closed even in tolerant mode.
          if (
            components.ktkz &&
            components.ktkz.filePath &&
            !isStructurallyValidKtkzFile(components.ktkz.filePath)
          ) {
            errors.push(`Track "${trackId}": corrupt or invalid KTRK geometry binary (${entry.ktkz})`);
            continue;
          }

          if (!check.known) {
            unknownTracks.push(trackId);
            if (!strict) {
              mountedTracks.push({
                trackId,
                entry,
                components,
                warpConfig,
                sha256: check.actualSha256,
                hashScope: check.actualScope,
                mode: normalizeTrackMode(entry.mode),
                matchStatus: "unlisted-client",
              });
            }
          } else {
            trackMismatches.push({
              trackId,
              expectedSha256: check.expectedSha256,
              actualSha256: check.actualSha256,
            });
            if (!strict) {
              mountedTracks.push({
                trackId,
                entry,
                components,
                warpConfig,
                sha256: check.actualSha256,
                hashScope: check.actualScope,
                mode: normalizeTrackMode(entry.mode),
                matchStatus: "version-drifted",
              });
            }
          }
        } catch (err) {
          errors.push(`Track "${trackId}": ${err.message}`);
        }
      }
    }

    // 2. Validate & verify karts BEFORE writing output
    const kartsSrcDir = path.join(resolvedPack, "karts");
    const eligibleKarts = [];
    const bannedKartsExcluded = [];
    const kartMismatches = [];
    const unknownKarts = [];
    let kartsExact = 0;
    let kartsLegacy = 0;

    if (fs.existsSync(kartsSrcDir) && fs.statSync(kartsSrcDir).isDirectory()) {
      const kartFiles = fs
        .readdirSync(kartsSrcDir)
        .filter((f) => f.endsWith(".json"))
        .sort(compareAscii);

      for (const file of kartFiles) {
        const kartId = file.slice(0, -".json".length);
        const kartPath = path.join(kartsSrcDir, file);
        try {
          const kartJson = readJson(kartPath);
          const rawPhysicsOnly = extractPhysicsOnlyKart(kartJson);
          const physicsOnly = applyOfficialKartCollisionBounds(kartId, rawPhysicsOnly, {
            hashManifest: manifest,
          }).kart;
          const check = verifyKartEntry(kartId, physicsOnly, {
            hashManifest: manifest,
            blacklist: bl,
            mode: "official",
            rejectBanned: false,
          });
          const blEval = evaluateKartBlacklist(kartId, physicsOnly, bl);
          if (blEval.banned) {
            bannedKartsExcluded.push({
              kartId,
              kartIdSha256: check.kartIdSha256,
              matchedRules: blEval.matchedRules,
              reasons: blEval.reasons,
            });
            continue;
          }

          if (check.known && check.hashMatch) {
            const matchStatus = check.matchedVariant === "accepted-legacy" ? "exact-legacy" : "exact";
            if (matchStatus === "exact-legacy") kartsLegacy += 1;
            else kartsExact += 1;
            eligibleKarts.push({
              kartId,
              kartIdSha256: check.kartIdSha256,
              sha256: check.actualSha256,
              physicsOnly,
              matchStatus,
            });
          } else if (!check.known) {
            unknownKarts.push(kartId);
            if (!strict) {
              eligibleKarts.push({
                kartId,
                kartIdSha256: check.kartIdSha256,
                sha256: check.actualSha256,
                physicsOnly,
                matchStatus: "unlisted-client",
              });
            }
          } else {
            kartMismatches.push({
              kartId,
              kartIdSha256: check.kartIdSha256,
              expectedSha256: check.expectedSha256,
              actualSha256: check.actualSha256,
            });
            if (!strict) {
              eligibleKarts.push({
                kartId,
                kartIdSha256: check.kartIdSha256,
                sha256: check.actualSha256,
                physicsOnly,
                matchStatus: "version-drifted",
              });
            }
          }
        } catch (err) {
          errors.push(`Kart "${kartId}": ${err.message}`);
        }
      }
    }

    if (mountedTracks.length === 0 && eligibleKarts.length === 0 && errors.length === 0) {
      errors.push("No verifiable tracks or eligible karts found in extracted pack");
    }

    const failed =
      errors.length > 0 ||
      (strict &&
        (trackMismatches.length > 0 ||
          unknownTracks.length > 0 ||
          kartMismatches.length > 0 ||
          unknownKarts.length > 0)) ||
      (failOnBanned && bannedKartsExcluded.length > 0);

    if (failed) {
      return {
        ok: false,
        mode: "official",
        strict: Boolean(strict),
        autoConverted,
        sourceDir: resolvedPackInput,
        outDir: resolvedOut,
        arenaPackPath: null,
        tracksVerified: tracksExact + tracksLegacy,
        tracksExact,
        tracksLegacy,
        tracksMounted: mountedTracks.length,
        kartsVerified: kartsExact + kartsLegacy,
        kartsExact,
        kartsLegacy,
        kartsMounted: eligibleKarts.length,
        trackMismatches,
        unknownTracks,
        excludedCrossoverTracks,
        kartMismatches,
        unknownKarts,
        bannedKartsExcluded,
        warnings,
        errors,
      };
    }

    if (!strict) {
      if (trackMismatches.length > 0) {
        warnings.push(
          `${trackMismatches.length} track(s) differ from the canonical season baseline (client version drift) and were mounted for local training; official server judging runs on the canonical season snapshot.`
        );
      }
      if (unknownTracks.length > 0) {
        warnings.push(
          `${unknownTracks.length} newer/unlisted track(s) were mounted for local training.`
        );
      }
      if (kartMismatches.length > 0) {
        warnings.push(
          `${kartMismatches.length} kart(s) differ from the canonical season baseline (client version drift) and were mounted for local training.`
        );
      }
      if (unknownKarts.length > 0) {
        warnings.push(
          `${unknownKarts.length} newer/unlisted kart(s) were mounted for local training.`
        );
      }
    }

    // 3. Emit stripped physics-only output directory (optionally merging into existing official cache)
    const existingArenaPack = readJsonIfExists(path.join(resolvedOut, "arena-pack.json"));
    const existingTracksDoc = readJsonIfExists(path.join(resolvedOut, "tracks.json"));
    const hasExistingOfficialPack = Boolean(
      existingArenaPack &&
        existingArenaPack.mode === "official" &&
        (existingTracksDoc || fs.existsSync(path.join(resolvedOut, "karts")))
    );
    const shouldMerge =
      merge === true
        ? hasExistingOfficialPack
        : merge === false
          ? false
          : Boolean(trackFilter) && hasExistingOfficialPack;

    // Clean leftover CC0 demo files when upgrading a demo cache to an official pack
    if (!shouldMerge && existingArenaPack && existingArenaPack.mode === "demo") {
      try {
        fs.rmSync(path.join(resolvedOut, "karts", "demo_kart.json"), { force: true });
        fs.rmSync(path.join(resolvedOut, "pack.manifest.json"), { force: true });
      } catch {
        // ignore cleanup failure
      }
    }

    fs.mkdirSync(resolvedOut, { recursive: true });
    const outTracksDir = path.join(resolvedOut, "tracks");
    const outKartsDir = path.join(resolvedOut, "karts");

    const outTracksManifest = {
      default: "",
      mirrorX: tables.tracksManifest
        ? Boolean(tables.tracksManifest.mirrorX)
        : existingTracksDoc
          ? Boolean(existingTracksDoc.mirrorX)
          : true,
      tracks: {},
    };
    const outTrackStart = { version: 1, tracks: {} };
    const outTrackProps = {
      version: 1,
      defaultLapCount:
        tables.trackProperties && Number.isInteger(tables.trackProperties.defaultLapCount)
          ? tables.trackProperties.defaultLapCount
          : 3,
      tracks: {},
    };
    const outTrackSurfaces = { version: 4, tracks: {} };
    const outRailPolyline = { version: 8, tracks: {}, elementGraphs: {} };
    const outRailSurfaces = { version: 1, tracks: {} };
    const outWarpConfig = { version: 2, tracks: {} };
    const arenaTracksIndex = {};

    const newTrackIdSet = new Set(mountedTracks.map((t) => t.trackId));
    const preservedTrackIds = [];
    let preservedTracksExact = 0;
    let preservedTracksLegacy = 0;
    let preservedTracksDrifted = 0;
    let preservedTracksUnlisted = 0;

    if (shouldMerge) {
      const prevStartDoc = readJsonIfExists(path.join(resolvedOut, "track-start.json"));
      const prevPropsDoc = readJsonIfExists(path.join(resolvedOut, "track-properties.json"));
      const prevSurfacesDoc = readJsonIfExists(path.join(resolvedOut, "track-surfaces.json"));
      const prevRailPolyDoc = readJsonIfExists(path.join(resolvedOut, "rail-polyline.json"));
      const prevRailSurfDoc = readJsonIfExists(path.join(resolvedOut, "rail-surfaces.json"));
      const prevWarpTables = {
        warpConfig: readJsonIfExists(path.join(resolvedOut, "warp-config.json")),
        warpCameras: readJsonIfExists(path.join(resolvedOut, "warpnext-cameras.json")),
      };
      const prevArenaTracks =
        existingArenaPack && existingArenaPack.tracks && typeof existingArenaPack.tracks === "object"
          ? existingArenaPack.tracks
          : {};

      if (
        prevPropsDoc &&
        Number.isInteger(prevPropsDoc.defaultLapCount) &&
        !(tables.trackProperties && Number.isInteger(tables.trackProperties.defaultLapCount))
      ) {
        outTrackProps.defaultLapCount = prevPropsDoc.defaultLapCount;
      }

      if (existingTracksDoc && existingTracksDoc.tracks && typeof existingTracksDoc.tracks === "object") {
        for (const prevTrackId of Object.keys(existingTracksDoc.tracks).sort(compareAscii)) {
          if (newTrackIdSet.has(prevTrackId)) continue;
          if (isExcludedCrossoverTrack(prevTrackId)) continue;
          const prevEntry = existingTracksDoc.tracks[prevTrackId];
          if (!prevEntry || typeof prevEntry !== "object") continue;
          if (!prevEntry.procedural && typeof prevEntry.ktkz === "string" && prevEntry.ktkz.trim()) {
            let ktkzFull = null;
            try {
              ktkzFull = resolveFileInDir(resolvedOut, prevEntry.ktkz.trim());
            } catch {
              ktkzFull = null;
            }
            if (!ktkzFull || !fs.existsSync(ktkzFull)) continue;
          }

          const prevWarpCfg =
            resolvePackTrackWarpConfig(prevTrackId, prevWarpTables) ||
            resolvePackTrackWarpConfig(prevTrackId, tables);
          const prevGraph = readJsonIfExists(path.join(resolvedOut, "tracks", `graph_${prevTrackId}.json`));
          const prevRailGraph =
            prevRailPolyDoc &&
            prevRailPolyDoc.elementGraphs &&
            prevRailPolyDoc.elementGraphs[prevTrackId]
              ? prevRailPolyDoc.elementGraphs[prevTrackId]
              : null;
          const prevWarpEdges = Math.max(
            countGraphWarpnextElements(prevGraph),
            countGraphWarpnextElements(prevRailGraph)
          );
          if (prevWarpEdges > 0 && !prevWarpCfg) {
            throw new Error(
              `Existing cached portal track "${prevTrackId}" in ${resolvedOut} is missing warpConfig (warp-config.json); ` +
                `re-run \`rekart-arena init --pack <dir> --replace\` (or include "${prevTrackId}" in --tracks) to upgrade stale portal metadata`
            );
          }

          outTracksManifest.tracks[prevTrackId] = prevEntry;
          if (prevStartDoc && prevStartDoc.tracks && prevStartDoc.tracks[prevTrackId]) {
            outTrackStart.tracks[prevTrackId] = prevStartDoc.tracks[prevTrackId];
          }
          if (prevPropsDoc && prevPropsDoc.tracks && prevPropsDoc.tracks[prevTrackId]) {
            outTrackProps.tracks[prevTrackId] = prevPropsDoc.tracks[prevTrackId];
          }
          if (prevSurfacesDoc && prevSurfacesDoc.tracks && prevSurfacesDoc.tracks[prevTrackId]) {
            outTrackSurfaces.tracks[prevTrackId] = prevSurfacesDoc.tracks[prevTrackId];
          }
          if (prevRailPolyDoc && prevRailPolyDoc.tracks && prevRailPolyDoc.tracks[prevTrackId]) {
            outRailPolyline.tracks[prevTrackId] = prevRailPolyDoc.tracks[prevTrackId];
          }
          if (
            prevRailPolyDoc &&
            prevRailPolyDoc.elementGraphs &&
            prevRailPolyDoc.elementGraphs[prevTrackId]
          ) {
            outRailPolyline.elementGraphs[prevTrackId] = prevRailPolyDoc.elementGraphs[prevTrackId];
          }
          if (prevRailSurfDoc && prevRailSurfDoc.tracks && prevRailSurfDoc.tracks[prevTrackId]) {
            outRailSurfaces.tracks[prevTrackId] = prevRailSurfDoc.tracks[prevTrackId];
          }
          if (prevWarpCfg) {
            outWarpConfig.tracks[prevTrackId] = prevWarpCfg;
          }

          const prevIndexEntry = prevArenaTracks[prevTrackId] || null;
          if (prevIndexEntry) {
            arenaTracksIndex[prevTrackId] = prevIndexEntry;
          } else {
            arenaTracksIndex[prevTrackId] = {
              sha256: null,
              mode: normalizeTrackMode(prevEntry.mode),
              matchStatus: "exact",
              hashScope: null,
              ktkz: prevEntry.ktkz || null,
              graph: fs.existsSync(path.join(outTracksDir, `graph_${prevTrackId}.json`))
                ? `tracks/graph_${prevTrackId}.json`
                : null,
              obs: fs.existsSync(path.join(outTracksDir, `obs_${prevTrackId}.obsz`))
                ? `tracks/obs_${prevTrackId}.obsz`
                : null,
              laps:
                prevPropsDoc &&
                prevPropsDoc.tracks &&
                prevPropsDoc.tracks[prevTrackId] &&
                Number.isInteger(prevPropsDoc.tracks[prevTrackId].lapCount)
                  ? prevPropsDoc.tracks[prevTrackId].lapCount
                  : outTrackProps.defaultLapCount,
            };
          }
          const st = arenaTracksIndex[prevTrackId].matchStatus;
          if (st === "exact-legacy") preservedTracksLegacy += 1;
          else if (st === "version-drifted") preservedTracksDrifted += 1;
          else if (st === "unlisted-client") preservedTracksUnlisted += 1;
          else preservedTracksExact += 1;
          preservedTrackIds.push(prevTrackId);
        }
      }
    }

    if (mountedTracks.length > 0 || preservedTrackIds.length > 0) {
      fs.mkdirSync(outTracksDir, { recursive: true });
    }
    if (eligibleKarts.length > 0) {
      fs.mkdirSync(outKartsDir, { recursive: true });
    }

    for (const item of mountedTracks) {
      const { trackId, entry, components, warpConfig, sha256, hashScope, mode, matchStatus } = item;
      let relKtkz = null;
      if (components.ktkz && components.ktkz.filePath) {
        relKtkz = `tracks/${trackId}.ktkz`;
        fs.copyFileSync(components.ktkz.filePath, resolveFileInDir(resolvedOut, relKtkz));
      }

      let relGraph = null;
      if (components.graph) {
        relGraph = `tracks/graph_${trackId}.json`;
        writeJson(resolveFileInDir(resolvedOut, relGraph), extractPhysicsTrackGraph(components.graph));
      }

      let relObs = null;
      if (components.obs && components.obs.filePath) {
        relObs = `tracks/obs_${trackId}.obsz`;
        fs.copyFileSync(components.obs.filePath, resolveFileInDir(resolvedOut, relObs));
      }

      outTracksManifest.tracks[trackId] = {
        ...extractPhysicsTrackManifest(entry),
        mode,
        ktkz: relKtkz,
      };

      if (components.startPose) {
        const strippedStart = extractPhysicsTrackStart(components.startPose);
        if (components.startPose.native && typeof components.startPose.native === "object") {
          strippedStart.native = components.startPose.native;
        }
        outTrackStart.tracks[trackId] = strippedStart;
      }
      if (components.properties) {
        outTrackProps.tracks[trackId] = extractPhysicsTrackProperties(components.properties);
      }
      if (components.surfaces) {
        outTrackSurfaces.tracks[trackId] = extractPhysicsTrackSurfaces(components.surfaces);
      }
      if (components.railPolyline) {
        outRailPolyline.tracks[trackId] = components.railPolyline;
      }
      if (components.railGraph) {
        outRailPolyline.elementGraphs[trackId] = extractPhysicsTrackGraph(components.railGraph);
      }
      if (components.railSurfaces) {
        outRailSurfaces.tracks[trackId] = components.railSurfaces;
      }
      if (warpConfig) {
        outWarpConfig.tracks[trackId] = extractPhysicsTrackWarpConfig(warpConfig);
      }

      arenaTracksIndex[trackId] = {
        sha256,
        mode,
        matchStatus,
        hashScope,
        ktkz: relKtkz,
        graph: relGraph,
        obs: relObs,
        laps:
          components.properties && Number.isInteger(components.properties.lapCount)
            ? components.properties.lapCount
            : outTrackProps.defaultLapCount,
      };
    }

    // Deterministic sorted keys for merged track tables & default track selection
    outTracksManifest.tracks = sortObjectKeysAscii(outTracksManifest.tracks);
    outTrackStart.tracks = sortObjectKeysAscii(outTrackStart.tracks);
    outTrackProps.tracks = sortObjectKeysAscii(outTrackProps.tracks);
    outTrackSurfaces.tracks = sortObjectKeysAscii(outTrackSurfaces.tracks);
    outRailPolyline.tracks = sortObjectKeysAscii(outRailPolyline.tracks);
    outRailPolyline.elementGraphs = sortObjectKeysAscii(outRailPolyline.elementGraphs);
    outRailSurfaces.tracks = sortObjectKeysAscii(outRailSurfaces.tracks);
    outWarpConfig.tracks = sortObjectKeysAscii(outWarpConfig.tracks);
    const sortedArenaTracksIndex = sortObjectKeysAscii(arenaTracksIndex);
    const allTrackIds = Object.keys(outTracksManifest.tracks);
    outTracksManifest.default = Object.prototype.hasOwnProperty.call(
      outTracksManifest.tracks,
      "village_R01"
    )
      ? "village_R01"
      : existingTracksDoc &&
          typeof existingTracksDoc.default === "string" &&
          Object.prototype.hasOwnProperty.call(outTracksManifest.tracks, existingTracksDoc.default)
        ? existingTracksDoc.default
        : allTrackIds[0] || "";

    // Write physics-only stripped kart JSON files and index karts strictly by id hash
    const kartsByIdHashMap = new Map();
    const newKartIdSet = new Set();
    for (const kart of eligibleKarts) {
      writeJson(path.join(outKartsDir, `${kart.kartId}.json`), kart.physicsOnly);
      kartsByIdHashMap.set(kart.kartIdSha256, kart.sha256);
      newKartIdSet.add(kart.kartId);
    }

    const preservedKartIds = [];
    let preservedKartsExact = 0;
    let preservedKartsLegacy = 0;
    let preservedKartsDrifted = 0;
    let preservedKartsUnlisted = 0;
    if (shouldMerge && fs.existsSync(outKartsDir) && fs.statSync(outKartsDir).isDirectory()) {
      const prevKartsByIdHash =
        existingArenaPack &&
        existingArenaPack.kartsByIdHash &&
        typeof existingArenaPack.kartsByIdHash === "object"
          ? existingArenaPack.kartsByIdHash
          : {};
      const existingKartFiles = fs
        .readdirSync(outKartsDir)
        .filter((f) => f.endsWith(".json") && f.toLowerCase() !== "karts-index.json")
        .sort(compareAscii);
      for (const file of existingKartFiles) {
        const kartId = file.slice(0, -".json".length);
        if (newKartIdSet.has(kartId)) continue;
        const idHash = hashKartId(kartId);
        let kartSha = prevKartsByIdHash[idHash] || null;
        if (!kartSha) {
          try {
            const kJson = readJson(path.join(outKartsDir, file));
            const kCheck = verifyKartEntry(kartId, kJson, {
              hashManifest: manifest,
              blacklist: bl,
              mode: "official",
              rejectBanned: false,
            });
            kartSha = kCheck.actualSha256;
            if (kCheck.known && kCheck.hashMatch) {
              if (kCheck.matchedVariant === "accepted-legacy") preservedKartsLegacy += 1;
              else preservedKartsExact += 1;
            } else if (!kCheck.known) {
              preservedKartsUnlisted += 1;
            } else {
              preservedKartsDrifted += 1;
            }
          } catch {
            continue;
          }
        } else {
          preservedKartsExact += 1;
        }
        kartsByIdHashMap.set(idHash, kartSha);
        preservedKartIds.push(kartId);
      }
    }

    const totalTracksCount = allTrackIds.length;
    const totalKartsCount = eligibleKarts.length + preservedKartIds.length;
    const totalTracksExact = tracksExact + preservedTracksExact;
    const totalTracksLegacy = tracksLegacy + preservedTracksLegacy;
    const totalTracksDrifted = trackMismatches.length + preservedTracksDrifted;
    const totalTracksUnlisted = unknownTracks.length + preservedTracksUnlisted;
    const totalKartsExact = kartsExact + preservedKartsExact;
    const totalKartsLegacy = kartsLegacy + preservedKartsLegacy;
    const totalKartsDrifted = kartMismatches.length + preservedKartsDrifted;
    const totalKartsUnlisted = unknownKarts.length + preservedKartsUnlisted;

    const emittedFiles = {
      tracksManifest: null,
      trackStart: null,
      trackProperties: null,
      trackSurfaces: null,
      railPolyline: null,
      railSurfaces: null,
      warpConfig: null,
      tracksDir: totalTracksCount > 0 ? "tracks" : null,
      kartsDir: totalKartsCount > 0 ? "karts" : null,
    };

    if (totalTracksCount > 0) {
      writeJson(path.join(resolvedOut, "tracks.json"), outTracksManifest);
      emittedFiles.tracksManifest = "tracks.json";
    }
    if (Object.keys(outTrackStart.tracks).length > 0) {
      writeJson(path.join(resolvedOut, "track-start.json"), outTrackStart);
      emittedFiles.trackStart = "track-start.json";
    }
    if (Object.keys(outTrackProps.tracks).length > 0) {
      writeJson(path.join(resolvedOut, "track-properties.json"), outTrackProps);
      emittedFiles.trackProperties = "track-properties.json";
    }
    if (Object.keys(outTrackSurfaces.tracks).length > 0) {
      writeJson(path.join(resolvedOut, "track-surfaces.json"), outTrackSurfaces);
      emittedFiles.trackSurfaces = "track-surfaces.json";
    }
    if (
      Object.keys(outRailPolyline.tracks).length > 0 ||
      Object.keys(outRailPolyline.elementGraphs).length > 0
    ) {
      writeJson(path.join(resolvedOut, "rail-polyline.json"), outRailPolyline);
      emittedFiles.railPolyline = "rail-polyline.json";
    }
    if (Object.keys(outRailSurfaces.tracks).length > 0) {
      writeJson(path.join(resolvedOut, "rail-surfaces.json"), outRailSurfaces);
      emittedFiles.railSurfaces = "rail-surfaces.json";
    }
    if (Object.keys(outWarpConfig.tracks).length > 0) {
      writeJson(path.join(resolvedOut, "warp-config.json"), outWarpConfig);
      emittedFiles.warpConfig = "warp-config.json";
    } else if (!shouldMerge) {
      fs.rmSync(path.join(resolvedOut, "warp-config.json"), { force: true });
    }
    if (!shouldMerge) {
      fs.rmSync(path.join(resolvedOut, "warpnext-cameras.json"), { force: true });
    }

    const kartsByIdHashPairs = Array.from(kartsByIdHashMap.entries()).sort(([a], [b]) =>
      compareAscii(a, b)
    );

    const exactVerifiedAll =
      totalTracksDrifted === 0 &&
      totalTracksUnlisted === 0 &&
      totalKartsDrifted === 0 &&
      totalKartsUnlisted === 0;

    const arenaPack = {
      schema: ARENA_PACK_SCHEMA,
      mode: "official",
      verificationMode: strict ? "strict" : "tolerant",
      engineTargets: ["rekart_phys", "kartsim"],
      coordSystem: "z-up",
      stepDtMs: ARENA_STEP_DT_MS,
      hashesManifestSchema: manifest.schema,
      hashesManifestSha256: hashesPath && fs.existsSync(hashesPath) ? sha256File(hashesPath) : null,
      blacklistSha256: blacklistPath && fs.existsSync(blacklistPath) ? sha256File(blacklistPath) : null,
      verified: exactVerifiedAll,
      counts: {
        tracks: totalTracksCount,
        tracksExact: totalTracksExact,
        tracksLegacy: totalTracksLegacy,
        tracksVersionDrifted: totalTracksDrifted,
        tracksUnlisted: totalTracksUnlisted,
        karts: totalKartsCount,
        kartsExact: totalKartsExact,
        kartsLegacy: totalKartsLegacy,
        kartsVersionDrifted: totalKartsDrifted,
        kartsUnlisted: totalKartsUnlisted,
        bannedKartsExcluded: bannedKartsExcluded.length,
        crossoverTracksExcluded: excludedCrossoverTracks.length,
      },
      files: emittedFiles,
      tracks: sortedArenaTracksIndex,
      kartsByIdHash: Object.fromEntries(kartsByIdHashPairs),
    };
    const arenaPackPath = path.join(resolvedOut, "arena-pack.json");
    writeJson(arenaPackPath, arenaPack);

    // Propagate or write non-hashed local art source hint (ignored by official-hashes.mjs)
    const outArtHintPath = path.join(resolvedOut, ".local-art-source.json");
    let resolvedArtHintDir = null;
    if (typeof artDir === "string" && artDir.trim()) {
      const explicitArt = path.resolve(artDir.trim());
      if (!fs.existsSync(explicitArt) || !fs.statSync(explicitArt).isDirectory()) {
        throw new Error(`--art-dir directory does not exist: ${explicitArt}`);
      }
      const artEncInfo = inspectEncryptedArchives(explicitArt);
      if (artEncInfo.found) {
        throw new Error(formatEncryptedArchiveError(explicitArt, artEncInfo, { role: "art-dir" }));
      }
      writePackArtSourceHint(resolvedOut, explicitArt);
      resolvedArtHintDir = explicitArt;
    } else if (autoConverted) {
      writePackArtSourceHint(resolvedOut, resolvedPackInput);
      resolvedArtHintDir = resolvedPackInput;
    } else {
      const srcArtHintPath = path.join(resolvedPack, ".local-art-source.json");
      if (
        fs.existsSync(srcArtHintPath) &&
        fs.statSync(srcArtHintPath).isFile()
      ) {
        try {
          const hintDoc = readJson(srcArtHintPath);
          if (hintDoc && typeof hintDoc.unpackedDir === "string" && hintDoc.unpackedDir.trim()) {
            resolvedArtHintDir = path.resolve(hintDoc.unpackedDir.trim());
          }
        } catch {
          // ignore unreadable hint
        }
        if (path.resolve(srcArtHintPath) !== path.resolve(outArtHintPath)) {
          fs.copyFileSync(srcArtHintPath, outArtHintPath);
        }
      }
    }

    let localConfigPath = null;
    if (saveConfig) {
      const patch = { packDir: resolvedOut };
      if (resolvedArtHintDir) patch.artDir = resolvedArtHintDir;
      const saved = writeLocalConfig(patch, { configPath });
      localConfigPath = saved.path;
    }

    // 4. Re-verify stripped output directory end-to-end (idempotence + zero-banned guarantee)
    const postVerify = verifyByoaPack(resolvedOut, {
      hashManifest: manifest,
      blacklist: bl,
      mode: "official",
      rejectBanned: true,
      tolerant: !strict,
    });
    if (!postVerify.ok) {
      throw new Error(
        `Post-write verification failed on stripped pack: ${JSON.stringify({
          errors: postVerify.errors,
          trackMismatches: postVerify.trackMismatches.length,
          kartMismatches: postVerify.kartMismatches.length,
          bannedKarts: postVerify.bannedKarts.length,
        })}`
      );
    }

    // Reconcile merged arena-pack.json counts & verified flag with postVerify ground truth
    if (shouldMerge) {
      const reconciledExact =
        postVerify.trackMismatches.length === 0 &&
        postVerify.unknownTracks.length === 0 &&
        postVerify.kartMismatches.length === 0 &&
        postVerify.unknownKarts.length === 0;
      const pvTracksExact = Math.max(0, postVerify.tracksVerified - postVerify.tracksLegacyVerified);
      const pvKartsExact = Math.max(0, postVerify.kartsVerified - postVerify.kartsLegacyVerified);
      const nextCounts = {
        ...arenaPack.counts,
        tracksExact: pvTracksExact,
        tracksLegacy: postVerify.tracksLegacyVerified,
        tracksVersionDrifted: postVerify.trackMismatches.length,
        tracksUnlisted: postVerify.unknownTracks.length,
        kartsExact: pvKartsExact,
        kartsLegacy: postVerify.kartsLegacyVerified,
        kartsVersionDrifted: postVerify.kartMismatches.length,
        kartsUnlisted: postVerify.unknownKarts.length,
      };
      if (
        arenaPack.verified !== reconciledExact ||
        JSON.stringify(arenaPack.counts) !== JSON.stringify(nextCounts)
      ) {
        arenaPack.verified = reconciledExact;
        arenaPack.counts = nextCounts;
        writeJson(arenaPackPath, arenaPack);
      }
    }

    return {
      ok: true,
      mode: "official",
      strict: Boolean(strict),
      merged: Boolean(shouldMerge),
      preservedTracks: preservedTrackIds.length,
      preservedKarts: preservedKartIds.length,
      autoConverted,
      verifiedExact: arenaPack.verified,
      sourceDir: resolvedPackInput,
      outDir: resolvedOut,
      artHintDir: resolvedArtHintDir,
      localConfigPath,
      arenaPackPath,
      tracksVerified: postVerify.tracksVerified,
      tracksExact: arenaPack.counts.tracksExact,
      tracksLegacy: arenaPack.counts.tracksLegacy,
      tracksMounted: totalTracksCount,
      kartsVerified: postVerify.kartsVerified,
      kartsExact: arenaPack.counts.kartsExact,
      kartsLegacy: arenaPack.counts.kartsLegacy,
      kartsMounted: totalKartsCount,
      trackMismatches,
      unknownTracks,
      excludedCrossoverTracks,
      kartMismatches,
      unknownKarts,
      bannedKartsExcluded,
      warnings,
      errors: [],
      postVerify,
    };
  } finally {
    if (autoConvertStagingDir) {
      fs.rmSync(autoConvertStagingDir, { recursive: true, force: true });
    }
  }
}

/**
 * Initialize from a local installed client directory using an optional
 * user-supplied local extractor command (`--extractor <cmd>`).
 *
 * Strictly contains ZERO built-in commercial decryption keys or proprietary
 * archive bypass code.
 */
export function initFromClientDir({
  clientDir,
  outDir,
  artDir = null,
  saveConfig = false,
  configPath = null,
  extractorCmd = "",
  hashesPath = DEFAULT_HASHES_PATH,
  blacklistPath = DEFAULT_BLACKLIST_PATH,
  trackPoolsPath = DEFAULT_TRACK_POOLS_PATH,
  hashManifest = null,
  blacklist = undefined,
  pool = null,
  tracks = null,
  merge = "auto",
  failOnBanned = false,
  strict = false,
} = {}) {
  if (!clientDir) throw new Error("initFromClientDir requires clientDir");
  if (!outDir) throw new Error("initFromClientDir requires outDir");
  const resolvedClientDir = path.resolve(clientDir);
  if (!fs.existsSync(resolvedClientDir) || !fs.statSync(resolvedClientDir).isDirectory()) {
    throw new Error(`Client directory does not exist or is not a directory: ${resolvedClientDir}`);
  }

  const trimmedExtractor = String(extractorCmd || "").trim();
  if (!trimmedExtractor) {
    const encInfo = inspectEncryptedArchives(resolvedClientDir);
    const looksExtracted =
      !encInfo.found &&
      (fs.existsSync(path.join(resolvedClientDir, "tracks.json")) ||
        fs.existsSync(path.join(resolvedClientDir, "karts")) ||
        looksLikeRawUnpackedClientDir(resolvedClientDir));
    if (looksExtracted) {
      return initFromExtractedPack({
        packDir: resolvedClientDir,
        outDir,
        artDir,
        saveConfig,
        configPath,
        hashesPath,
        blacklistPath,
        trackPoolsPath,
        hashManifest,
        blacklist,
        pool,
        tracks,
        merge,
        failOnBanned,
        strict,
      });
    }
    if (encInfo.found) {
      throw new Error(
        [
          formatEncryptedArchiveError(resolvedClientDir, encInfo),
          "ReKart Arena ships zero proprietary archive extractors or decryption keys.",
        ].join(" ")
      );
    }
    throw new Error(
      [
        `No extracted AssetPack layout (tracks.json / karts/) or unpacked plaintext folders (track/ / kart_/) found in "${resolvedClientDir}".`,
        "ReKart Arena ships zero proprietary archive extractors or decryption keys.",
        'Provide a local user-supplied extractor command via `--extractor "<cmd> {clientDir} {outDir}"` (it only needs to unpack plaintext `track/` + `kart_/` into `{outDir}`)',
        "(or extract locally first and pass `--pack <unpacked-dir>`, or use `--demo` for offline testing).",
      ].join(" ")
    );
  }

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-extract-"));
  try {
    const expandedCmd = trimmedExtractor
      .replaceAll("{clientDir}", shellQuote(resolvedClientDir))
      .replaceAll("{outDir}", shellQuote(stagingDir));

    const res = spawnSync(expandedCmd, {
      shell: true,
      encoding: "utf8",
      env: {
        ...process.env,
        REKART_CLIENT_DIR: resolvedClientDir,
        REKART_EXTRACT_OUT: stagingDir,
      },
    });
    if (res.error) {
      throw new Error(`User extractor failed to spawn: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || "").trim().slice(0, 400);
      throw new Error(`User extractor exited with code ${res.status}${detail ? `: ${detail}` : ""}`);
    }

    const report = initFromExtractedPack({
      packDir: stagingDir,
      outDir,
      artDir,
      saveConfig,
      configPath,
      hashesPath,
      blacklistPath,
      trackPoolsPath,
      hashManifest,
      blacklist,
      pool,
      tracks,
      merge,
      failOnBanned,
      strict,
    });
    return {
      ...report,
      clientDir: resolvedClientDir,
      extractorUsed: true,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function formatInitReport(report) {
  const lines = [];
  const badge = report.ok ? "PASS" : "FAIL";
  const vMode = report.mode === "official" ? ` (${report.strict ? "strict" : "tolerant"})` : "";
  lines.push(`${badge} rekart-arena-init mode=${report.mode}${vMode} out=${report.outDir}`);
  if (report.autoConverted) {
    lines.push("  auto-converted  : yes (raw unpacked client directory converted automatically)");
  }
  if (report.merged) {
    lines.push(
      `  merged existing : yes (preserved ${report.preservedTracks || 0} track(s), ${report.preservedKarts || 0} kart(s) in cache)`
    );
  }
  const tMounted = report.tracksMounted !== undefined ? report.tracksMounted : report.tracksVerified;
  const kMounted = report.kartsMounted !== undefined ? report.kartsMounted : report.kartsVerified;
  const tLegacyNote = report.tracksLegacy > 0 ? `, legacy=${report.tracksLegacy}` : "";
  const kLegacyNote = report.kartsLegacy > 0 ? `, legacy=${report.kartsLegacy}` : "";
  lines.push(`  tracks verified : ${report.tracksVerified} (mounted=${tMounted}${tLegacyNote})`);
  lines.push(`  karts verified  : ${report.kartsVerified} (mounted=${kMounted}${kLegacyNote})`);
  if (report.bannedKartsExcluded && report.bannedKartsExcluded.length > 0) {
    lines.push(
      `  banned excluded : ${report.bannedKartsExcluded.length} (${report.bannedKartsExcluded.slice(0, 8).map((b) => b.kartId).join(", ")}${report.bannedKartsExcluded.length > 8 ? ", ..." : ""})`
    );
  }
  if (report.excludedCrossoverTracks && report.excludedCrossoverTracks.length > 0) {
    lines.push(`  crossover skip  : ${report.excludedCrossoverTracks.length} excluded IP theme tracks`);
  }
  if (report.arenaPackPath) {
    lines.push(`  manifest        : ${report.arenaPackPath}`);
  }
  if (report.artHintDir) {
    lines.push(`  art hint        : ${report.artHintDir} (.local-art-source.json)`);
  }
  if (report.localConfigPath) {
    lines.push(`  local config    : ${report.localConfigPath} (saved)`);
  }
  if (report.trackMismatches && report.trackMismatches.length > 0) {
    lines.push(`  track drifted   : ${report.trackMismatches.length}`);
    for (const m of report.trackMismatches.slice(0, 5)) {
      lines.push(`    - ${m.trackId}: expected ${m.expectedSha256}, got ${m.actualSha256}`);
    }
  }
  if (report.unknownTracks && report.unknownTracks.length > 0) {
    lines.push(`  extra tracks    : ${report.unknownTracks.length} (${report.unknownTracks.slice(0, 5).join(", ")})`);
  }
  if (report.kartMismatches && report.kartMismatches.length > 0) {
    lines.push(`  kart drifted    : ${report.kartMismatches.length}`);
    for (const m of report.kartMismatches.slice(0, 5)) {
      lines.push(`    - ${m.kartId}: expected ${m.expectedSha256}, got ${m.actualSha256}`);
    }
  }
  if (report.unknownKarts && report.unknownKarts.length > 0) {
    lines.push(`  extra karts     : ${report.unknownKarts.length}`);
  }
  if (report.warnings && report.warnings.length > 0) {
    for (const w of report.warnings) {
      lines.push(`  warning         : ${w}`);
    }
  }
  if (report.errors && report.errors.length > 0) {
    for (const err of report.errors) {
      lines.push(`  error           : ${err}`);
    }
  }
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    demo: false,
    demoSrc: "",
    pack: "",
    clientDir: "",
    extractor: "",
    out: "",
    artDir: "",
    saveConfig: false,
    hashes: "",
    blacklist: "",
    pool: "",
    tracks: [],
    merge: "auto",
    failOnBanned: false,
    strict: false,
    verifyHashes: true,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--demo") opts.demo = true;
    else if (a === "--demo-src" && argv[i + 1]) opts.demoSrc = argv[++i];
    else if (a === "--pack" && argv[i + 1]) opts.pack = argv[++i];
    else if (a === "--client-dir" && argv[i + 1]) opts.clientDir = argv[++i];
    else if (a === "--extractor" && argv[i + 1]) opts.extractor = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (a === "--art-dir" && argv[i + 1]) opts.artDir = argv[++i];
    else if (a === "--save-config") opts.saveConfig = true;
    else if (a === "--hashes" && argv[i + 1]) opts.hashes = argv[++i];
    else if (a === "--blacklist" && argv[i + 1]) opts.blacklist = argv[++i];
    else if (a === "--pool" && argv[i + 1]) opts.pool = argv[++i];
    else if (a === "--tracks" && argv[i + 1]) {
      opts.tracks = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === "--merge") opts.merge = true;
    else if (a === "--replace") opts.merge = false;
    else if (a === "--fail-on-banned") opts.failOnBanned = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--verify-hashes") opts.verifyHashes = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.demo && !opts.pack && !opts.clientDir)) {
    console.log(
      [
        "Usage: node arena/byoa/rekart-arena-init.mjs <mode> [--out <dir>] [options]",
        "",
        "Modes (choose exactly one):",
        "  --demo                         Build offline cache from CC0 Demo Pack",
        "  --pack <extracted-dir>         Strip & verify a converted BYOA pack (or auto-convert a raw unpacked dir)",
        "  --client-dir <dir>             Validate local client dir (with optional --extractor <cmd>)",
        "",
        "Options:",
        `  --out <dir>                    Destination physics-only cache (default: ${DEFAULT_OUT_DIR})`,
        "  --art-dir <dir>                Write <out>/.local-art-source.json pointing to an unpacked art directory",
        "  --save-config                  Persist resolved packDir (+ artDir if known) to .rekart-arena.local.json",
        "  --strict                       Require 100% exact hash match (reject version-drifted / newer-client items)",
        "  --verify-hashes                Explicitly enforce SHA-256 verification (enabled by default)",
        "  --extractor <cmd>              User-supplied local extractor command ({clientDir}, {outDir})",
        "  --demo-src <dir>               Override CC0 demo-pack source directory",
        "  --hashes <file>                Override official-hashes.json path",
        "  --blacklist <file>             Override banned-karts.json path",
        "  --pool <single|classic_speed|classic|grip4_speed|hard|popular_speed|popular|all>  Optional track pool subset filter",
        "  --tracks <id1,id2,...>         Optional comma-separated track ID filter (auto-merges into existing official cache)",
        "  --merge                        Explicitly merge into existing official cache in --out",
        "  --replace                      Replace existing cache cleanly instead of auto-merging subset updates",
        "  --fail-on-banned               Exit non-zero if any blacklisted kart is present in source pack",
        "  --json                         Print structured JSON report",
      ].join("\n")
    );
    process.exit(opts.help ? 0 : 1);
  }

  const modeCount = (opts.demo ? 1 : 0) + (opts.pack ? 1 : 0) + (opts.clientDir ? 1 : 0);
  if (modeCount !== 1) {
    throw new Error("Specify exactly one of --demo, --pack <dir>, or --client-dir <dir>");
  }
  const resolvedOut = opts.out || DEFAULT_OUT_DIR;

  let report;
  if (opts.demo) {
    report = initDemoPack({
      outDir: resolvedOut,
      demoSrcDir: opts.demoSrc || DEFAULT_DEMO_PACK_DIR,
      hashesPath: opts.hashes || DEFAULT_HASHES_PATH,
    });
    if (opts.saveConfig) {
      const saved = writeLocalConfig({ packDir: report.outDir });
      report.localConfigPath = saved.path;
    }
  } else if (opts.pack) {
    report = initFromExtractedPack({
      packDir: opts.pack,
      outDir: resolvedOut,
      artDir: opts.artDir || null,
      saveConfig: opts.saveConfig,
      hashesPath: opts.hashes || DEFAULT_HASHES_PATH,
      blacklistPath: opts.blacklist || DEFAULT_BLACKLIST_PATH,
      pool: opts.pool || null,
      tracks: opts.tracks.length ? opts.tracks : null,
      merge: opts.merge,
      failOnBanned: opts.failOnBanned,
      strict: opts.strict,
    });
  } else {
    report = initFromClientDir({
      clientDir: opts.clientDir,
      outDir: resolvedOut,
      artDir: opts.artDir || null,
      saveConfig: opts.saveConfig,
      extractorCmd: opts.extractor,
      hashesPath: opts.hashes || DEFAULT_HASHES_PATH,
      blacklistPath: opts.blacklist || DEFAULT_BLACKLIST_PATH,
      pool: opts.pool || null,
      tracks: opts.tracks.length ? opts.tracks : null,
      merge: opts.merge,
      failOnBanned: opts.failOnBanned,
      strict: opts.strict,
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatInitReport(report));
  }
  if (!report.ok) process.exit(1);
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
