/*
 * ReKart Arena — Shared Zero-Key Unpacked Layout & Encrypted Archive Helpers
 *
 * Single source of truth for:
 *   1. Detecting unextracted commercial archive files (`.lpk`, `.rho*`) so all
 *      CLI/converter/dashboard entry points fail closed with actionable guidance.
 *   2. Discovering unpacked plaintext roots across flat (`track/`, `kart_/`),
 *      nested wrapper (`Data/track/`, `extracted/track/`), and per-archive split
 *      (`<archiveDir>/track/`, `<archiveDir>/kart_/`) unpacker layouts.
 *
 * Compliance invariant: ships ZERO archive decryption keys or unpackers.
 */

import fs from "node:fs";
import path from "node:path";

export const ENCRYPTED_ARCHIVE_RX = /\.(?:rho\d*|lpk)$/i;

const KNOWN_ASSET_CONTAINERS = Object.freeze([
  "track",
  "track_",
  "tracks",
  "kart_",
  "kart",
  "karts",
  "common",
  "track_common",
]);

const KNOWN_ASSET_CONTAINER_SET = new Set(KNOWN_ASSET_CONTAINERS);

// Directories that never wrap another unpacked root (skip descending when
// locating nested wrapper / per-archive split directories).
const NON_WRAPPER_DIR_SET = new Set([
  ...KNOWN_ASSET_CONTAINERS,
  "theme",
  "sound",
  "etc_",
  "etc",
  "zeta_",
  "zeta",
  "character",
  "character_",
  "item",
  "item_",
  "ui",
  "effect",
  "shader",
  "font",
  "movie",
  "replay",
  "profile",
  "blackcipher",
  "node_modules",
  ".git",
]);

const PARAM_FILE_RX = /^param(?:@(?:cn|kr|tw))?\.(?:xml|kml|bml|eml)$/i;

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function archiveExtensionOf(name) {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

/**
 * Inspect a directory tree for encrypted game archive files (`.lpk`, `.rho*`).
 * Returns a summary with extension counts and sample relative paths for clear
 * diagnostics. Never reads archive contents or attempts decryption.
 */
export function inspectEncryptedArchives(
  dir,
  maxDepth = 16,
  { maxMatches = 2048, maxSamples = 5, stopOnFirst = false } = {}
) {
  const empty = {
    found: false,
    count: 0,
    truncated: false,
    extensions: [],
    countsByExt: {},
    samples: [],
  };
  const rootReal = safeRealpath(dir);
  if (!rootReal) return empty;

  const visited = new Set([rootReal]);
  const countsByExt = new Map();
  const samples = [];
  let count = 0;
  let truncated = false;

  function recordMatch(fileName, fullPath) {
    const ext = archiveExtensionOf(fileName);
    countsByExt.set(ext, (countsByExt.get(ext) || 0) + 1);
    count += 1;
    if (samples.length < maxSamples) {
      const rel = path.relative(dir, fullPath) || fileName;
      samples.push(rel);
    }
    if (stopOnFirst) return true;
    if (count >= maxMatches) {
      truncated = true;
      return true;
    }
    return false;
  }

  function scan(curDir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      if (ent.isFile()) {
        if (ENCRYPTED_ARCHIVE_RX.test(ent.name)) {
          if (recordMatch(ent.name, full)) return true;
        }
        continue;
      }
      if (ent.isDirectory()) {
        if (depth >= maxDepth) continue;
        const real = safeRealpath(full);
        if (!real || visited.has(real)) continue;
        visited.add(real);
        if (scan(full, depth + 1)) return true;
        continue;
      }
      if (ent.isSymbolicLink()) {
        const real = safeRealpath(full);
        if (!real) continue;
        const st = safeStat(real);
        if (!st) continue;
        if (st.isFile()) {
          const base = path.basename(real);
          if (ENCRYPTED_ARCHIVE_RX.test(ent.name) || ENCRYPTED_ARCHIVE_RX.test(base)) {
            const matchedName = ENCRYPTED_ARCHIVE_RX.test(ent.name) ? ent.name : base;
            if (recordMatch(matchedName, full)) return true;
          }
        } else if (st.isDirectory()) {
          if (depth >= maxDepth || visited.has(real)) continue;
          visited.add(real);
          if (scan(full, depth + 1)) return true;
        }
      }
    }
    return false;
  }

  scan(dir, 0);

  const extensions = Array.from(countsByExt.keys()).sort(compareAscii);
  const countsObj = {};
  for (const ext of extensions) {
    countsObj[ext] = countsByExt.get(ext);
  }
  return {
    found: count > 0,
    count,
    truncated,
    extensions,
    countsByExt: countsObj,
    samples,
  };
}

/**
 * Fast boolean check for encrypted archive files (`.lpk`, `.rho*`) anywhere
 * under `dir`. Short-circuits on the first matching file.
 */
export function detectEncryptedArchives(dir, maxDepth = 16) {
  return inspectEncryptedArchives(dir, maxDepth, { stopOnFirst: true }).found;
}

/**
 * Format a clear, actionable refusal message when encrypted archives are found.
 * Preserves the fail-closed zero-key notice and adds `.lpk` vs legacy `.rho`
 * guidance so competitors immediately know how to proceed.
 */
export function formatEncryptedArchiveError(dir, info = null, { role = "input" } = {}) {
  const summary = info && info.found ? info : inspectEncryptedArchives(dir);
  const extParts = summary.extensions.map((ext) => `${summary.countsByExt[ext]} ${ext}`);
  const countSuffix = summary.truncated ? "+" : "";
  const detail =
    extParts.length > 0
      ? ` (detected ${summary.count}${countSuffix} archive file(s): ${extParts.join(", ")})`
      : "";
  const hasLpk = summary.extensions.includes(".lpk");

  const prefix =
    role === "art-dir"
      ? `Refused: --art-dir "${dir}" contains encrypted archive files${detail}.`
      : `Refused: "${dir}" contains encrypted archive files${detail}.`;

  const lines = [
    `${prefix} ReKart Arena ships ZERO archive decryption keys or proprietary archive unpackers.`,
  ];

  if (hasLpk) {
    lines.push(
      "Note: newer 64-bit classic PC client builds store assets in `.lpk` archives (legacy `.rho`-only unpackers will not read `.lpk`)."
    );
  }

  if (role === "art-dir") {
    lines.push(
      "Unpack your legally owned client archives locally to a plaintext directory (containing `track/`, `theme/`, `kart_/`), then point `--art-dir` to that unpacked directory."
    );
  } else {
    lines.push(
      "How to proceed: (1) unpack your legally owned client archives locally with a compatible third-party tool into a plaintext directory (containing `track/` and `kart_/` — flat, nested, or per-archive folders are all accepted); " +
        "(2) run `rekart-arena init --pack <unpacked-dir>` (auto-converts in one step; add `--pool classic_speed` or `--tracks village_R01` for fast subset setup) " +
        'or `rekart-arena init --client-dir <dir> --extractor "<unpack-cmd> {clientDir} {outDir}"` (your extractor only needs to output plaintext `track/` + `kart_/`). ' +
        "See arena/byoa/BYOA-SCHEMA.md or ask in Discord / GitHub Discussions for community tooling help."
    );
  }

  return lines.join(" ");
}

function inspectChildDirRole(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { isLeafAsset: false, hasContainer: false, hasDirectTrack: false, childDirs: [] };
  }

  let hasContainer = false;
  let hasDirectTrack = false;
  const childDirs = [];

  for (const ent of entries) {
    const lower = ent.name.toLowerCase();
    if (ent.isFile()) {
      if (lower === "track.1s" || PARAM_FILE_RX.test(ent.name)) {
        return { isLeafAsset: true, hasContainer: false, hasDirectTrack: false, childDirs: [] };
      }
      continue;
    }
    const full = path.join(dirPath, ent.name);
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      const st = safeStat(full);
      isDir = Boolean(st && st.isDirectory());
    }
    if (!isDir) continue;

    if (KNOWN_ASSET_CONTAINER_SET.has(lower)) {
      hasContainer = true;
      continue;
    }
    const directTrack1s = path.join(full, "track.1s");
    const trackSt = safeStat(directTrack1s);
    if (trackSt && trackSt.isFile()) {
      hasDirectTrack = true;
      continue;
    }
    if (!NON_WRAPPER_DIR_SET.has(lower)) {
      childDirs.push({ name: ent.name, fullPath: full });
    }
  }

  childDirs.sort((a, b) => compareAscii(a.name, b.name));
  return { isLeafAsset: false, hasContainer, hasDirectTrack, childDirs };
}

/**
 * Collect candidate unpacked asset roots under `inDir` up to `maxDepth` wrapper
 * levels (always starting with `path.resolve(inDir)`).
 *
 * Handles:
 *   - Flat unpacked layout: `<in>/track/`, `<in>/track_/`, `<in>/kart_/`
 *   - Nested wrapper layout: `<in>/Data/track/`, `<in>/extracted/track/`
 *   - Per-archive split layout: `<in>/<packA>/track/`, `<in>/<packB>/kart_/`
 *
 * Skips descending into known leaf/asset roots (`track/`, `kart_/`, `theme/`,
 * `sound/`, etc.) so large 30k+ file extractions stay fast.
 */
export function collectUnpackedSearchRoots(inDir, maxDepth = 2) {
  const resolved = path.resolve(inDir);
  const rootReal = safeRealpath(resolved);
  if (!rootReal) return [resolved];

  const roots = [resolved];
  const visited = new Set([rootReal]);

  function walk(curDir, depth) {
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareAscii(a.name, b.name));

    for (const ent of entries) {
      const lower = ent.name.toLowerCase();
      if (NON_WRAPPER_DIR_SET.has(lower)) continue;
      const full = path.join(curDir, ent.name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        const st = safeStat(full);
        isDir = Boolean(st && st.isDirectory());
      }
      if (!isDir) continue;

      const real = safeRealpath(full);
      if (!real || visited.has(real)) continue;
      visited.add(real);

      const role = inspectChildDirRole(full);
      if (role.isLeafAsset) continue;
      if (role.hasContainer || role.hasDirectTrack) {
        roots.push(full);
      }
      if (depth + 1 < maxDepth && role.childDirs.length > 0) {
        for (const sub of role.childDirs) {
          const subReal = safeRealpath(sub.fullPath);
          if (!subReal || visited.has(subReal)) continue;
          visited.add(subReal);
          const subRole = inspectChildDirRole(sub.fullPath);
          if (subRole.isLeafAsset) continue;
          if (subRole.hasContainer || subRole.hasDirectTrack) {
            roots.push(sub.fullPath);
          }
        }
      }
    }
  }

  walk(resolved, 0);
  return roots;
}
