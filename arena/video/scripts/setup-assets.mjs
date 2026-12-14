#!/usr/bin/env node
/**
 * Stage verified source footage (`clip-1..6.mp4`, `intro-light.mp4`, `outro-light.mp4`)
 * from the shared local archive (`~/.cache/rekart-arena-video-assets` by default) into
 * `arena/video/public/footage/` and generate `cover-bg.jpg` from `clip-1.mp4`.
 *
 * Usage:
 *   node ./scripts/setup-assets.mjs
 *   node ./scripts/setup-assets.mjs --source-dir /path/to/archive --copy
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(__dirname, "footage-manifest.json");
const DEST_DIR = path.join(VIDEO_ROOT, "public", "footage");

const args = process.argv.slice(2);
function getFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const useCopy = args.includes("--copy");
const useSymlink = args.includes("--symlink");
const skipHash = args.includes("--skip-hash");
const rawSource =
  getFlag("--source-dir", null) ||
  process.env.REKART_ARENA_FOOTAGE_DIR ||
  path.join(os.homedir(), ".cache", "rekart-arena-video-assets");
const sourceDir = path.resolve(rawSource.replace(/^~(?=\/|$)/, os.homedir()));

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
if (!fs.existsSync(sourceDir)) {
  console.error(`[setup-assets] Missing footage archive directory: ${sourceDir}`);
  console.error(`  Set --source-dir <dir> or REKART_ARENA_FOOTAGE_DIR=<dir>.`);
  process.exit(1);
}

fs.mkdirSync(DEST_DIR, { recursive: true });

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

const modeLabel = useCopy ? "copy" : useSymlink ? "symlink" : "hardlink/copy";
console.log(`[setup-assets] Staging ${manifest.files.length} files from ${sourceDir} -> ${DEST_DIR} (${modeLabel})`);

for (const entry of manifest.files) {
  const srcPath = path.join(sourceDir, entry.name);
  const dstPath = path.join(DEST_DIR, entry.name);
  if (!fs.existsSync(srcPath)) {
    console.error(`[setup-assets] Missing required source file: ${srcPath}`);
    process.exit(1);
  }
  const stat = fs.statSync(srcPath);
  if (entry.bytes && stat.size !== entry.bytes) {
    console.error(`[setup-assets] Size mismatch for ${entry.name}: got ${stat.size} B, expected ${entry.bytes} B`);
    process.exit(1);
  }
  if (!skipHash && entry.sha256) {
    const actual = sha256File(srcPath);
    if (actual !== entry.sha256) {
      console.error(`[setup-assets] SHA-256 mismatch for ${entry.name}: got ${actual}, expected ${entry.sha256}`);
      process.exit(1);
    }
  }

  try {
    fs.lstatSync(dstPath);
    fs.unlinkSync(dstPath);
  } catch {
    // destination does not exist yet
  }

  if (useCopy) {
    fs.copyFileSync(srcPath, dstPath);
  } else if (useSymlink) {
    fs.symlinkSync(srcPath, dstPath);
  } else {
    // Remotion's webpack bundler skips symlinks in `public/`; prefer zero-copy APFS hardlink with copy fallback.
    try {
      fs.linkSync(srcPath, dstPath);
    } catch {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
  console.log(`  [OK] ${entry.name} (${(stat.size / 1048576).toFixed(2)} MiB)`);
}

// Extract 1080p cover backdrop frame from clip-1.mp4 at t=2.5s
const coverBgPath = path.join(DEST_DIR, "cover-bg.jpg");
execFileSync("ffmpeg", [
  "-y",
  "-v",
  "error",
  "-ss",
  "2.5",
  "-i",
  path.join(DEST_DIR, "clip-1.mp4"),
  "-frames:v",
  "1",
  "-q:v",
  "2",
  coverBgPath,
]);
const coverStat = fs.statSync(coverBgPath);
console.log(`  [OK] cover-bg.jpg (${Math.round(coverStat.size / 1024)} KB, extracted from clip-1.mp4 @ 2.5s)`);
console.log("[setup-assets] Done.");
