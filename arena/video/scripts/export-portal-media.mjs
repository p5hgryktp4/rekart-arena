#!/usr/bin/env node
/**
 * Compress rendered 1080p master videos (`out/arena-intro-{zh,en,ko}.mp4`) and
 * PNG covers (`out/arena-intro-{zh,en,ko}-cover.png`) into web-optimized `+faststart`
 * assets strictly below Cloudflare Workers Static Assets' 25 MiB per-file limit,
 * writing them into `<repo-root>/.rekart-arena-media/` (or `--out-dir`).
 *
 * Usage:
 *   node ./scripts/export-portal-media.mjs
 *   node ./scripts/export-portal-media.mjs --locales zh,en,ko --out-dir ../../.rekart-arena-media
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(VIDEO_ROOT, "../..");
const OUT_DIR = path.join(VIDEO_ROOT, "out");
const CF_LIMIT_BYTES = 25 * 1024 * 1024; // 26,214,400 B Cloudflare Workers Static Assets ceiling

const args = process.argv.slice(2);
function getFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const locales = getFlag("--locales", "zh,en,ko")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const destDir = path.resolve(getFlag("--out-dir", path.join(REPO_ROOT, ".rekart-arena-media")));

const PRESETS = {
  zh: { crf: 27, audioBitrate: "128k" },
  en: { crf: 29, audioBitrate: "112k" },
  ko: { crf: 29, audioBitrate: "112k" },
};

fs.mkdirSync(destDir, { recursive: true });

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

console.log(`[export-portal-media] Exporting [${locales.join(", ")}] -> ${destDir} (limit < 25.00 MiB per file)`);

for (const loc of locales) {
  const srcMp4 = path.join(OUT_DIR, `arena-intro-${loc}.mp4`);
  const srcCover = path.join(OUT_DIR, `arena-intro-${loc}-cover.png`);
  if (!fs.existsSync(srcMp4)) {
    console.error(`[export-portal-media] Missing rendered master video: ${srcMp4}`);
    process.exit(1);
  }
  if (!fs.existsSync(srcCover)) {
    console.error(`[export-portal-media] Missing rendered cover PNG: ${srcCover}`);
    process.exit(1);
  }

  const dstMp4 = path.join(destDir, `arena-intro-${loc}.mp4`);
  const dstPoster = path.join(destDir, `arena-intro-${loc}-poster.jpg`);
  const preset = PRESETS[loc] || { crf: 28, audioBitrate: "112k" };

  let crf = preset.crf;
  let sizeBytes = Infinity;
  while (crf <= 34) {
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-i",
      srcMp4,
      "-c:v",
      "libx264",
      "-preset",
      "slow",
      "-crf",
      String(crf),
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      preset.audioBitrate,
      "-movflags",
      "+faststart",
      dstMp4,
    ]);
    sizeBytes = fs.statSync(dstMp4).size;
    if (sizeBytes < CF_LIMIT_BYTES) break;
    console.log(
      `  [retry ${loc}] CRF ${crf} produced ${(sizeBytes / 1048576).toFixed(2)} MiB (>= 25 MiB); stepping up to CRF ${crf + 2}...`
    );
    crf += 2;
  }

  if (sizeBytes >= CF_LIMIT_BYTES) {
    console.error(`[export-portal-media] Failed to compress ${loc} below 25 MiB (got ${sizeBytes} B).`);
    process.exit(1);
  }

  execFileSync("ffmpeg", ["-y", "-v", "error", "-i", srcCover, "-q:v", "3", dstPoster]);
  const posterBytes = fs.statSync(dstPoster).size;

  console.log(
    `  [OK] ${loc}: MP4 ${(sizeBytes / 1048576).toFixed(2)} MiB (CRF ${crf}, sha256=${sha256File(dstMp4).slice(0, 12)}) + poster ${Math.round(posterBytes / 1024)} KB`
  );
}

console.log("[export-portal-media] All files strictly under Cloudflare 25 MiB limit.");
