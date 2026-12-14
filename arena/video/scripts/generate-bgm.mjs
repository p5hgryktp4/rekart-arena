#!/usr/bin/env node
/**
 * Master the original game `title.mp3` BGM into `public/audio/title-bgm.mp3`
 * for seamless looping underneath voiceover (gentle 1.5 kHz vocal-pocket EQ,
 * mastered around -23.4 dB mean / -9.6 dB peak; ducked dynamically in `ArenaIntroVideo.tsx`).
 *
 * Usage:
 *   node ./scripts/generate-bgm.mjs
 *   node ./scripts/generate-bgm.mjs --input /path/to/title.mp3
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(VIDEO_ROOT, "../..");

const args = process.argv.slice(2);
function getFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const explicitInput = getFlag("--input", null) || process.env.REKART_TITLE_BGM || null;
const candidates = explicitInput
  ? [path.resolve(explicitInput.replace(/^~(?=\/|$)/, os.homedir()))]
  : [
      path.join(REPO_ROOT, "WebClient", "public", "assets", "sounds", "bgm", "title.mp3"),
      path.join(os.homedir(), ".cache", "rekart-arena-video-assets", "title.mp3"),
    ];
const inputPath = candidates.find((p) => fs.existsSync(p));
const outDir = path.join(VIDEO_ROOT, "public", "audio");
const outMp3 = path.join(outDir, "title-bgm.mp3");

if (!inputPath) {
  console.error(`[BGM] Missing source title.mp3 (checked: ${candidates.join(", ")})`);
  console.error("  Pass --input <path> or set REKART_TITLE_BGM=<path>.");
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

console.log(`[BGM] Mastering ${inputPath} -> ${outMp3}...`);

// Loop source 4x (~270s), carve a gentle -3 dB pocket at 1.5 kHz for voice clarity,
// and master to ~ -23.4 dB mean so ArenaIntroVideo.tsx (0.25 speaking / 0.45 pauses) hits broadcast bed level.
execFileSync("ffmpeg", [
  "-y",
  "-v",
  "error",
  "-stream_loop",
  "3",
  "-i",
  inputPath,
  "-af",
  "aresample=48000,equalizer=f=1500:width_type=o:width=1.5:g=-3,volume=-9.5dB",
  "-ac",
  "2",
  "-b:a",
  "192k",
  outMp3,
]);

const dur = execFileSync(
  "ffprobe",
  ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", outMp3],
  { encoding: "utf8" }
).trim();

const volRes = spawnSync("ffmpeg", ["-i", outMp3, "-af", "volumedetect", "-f", "null", "-"], {
  encoding: "utf8",
});
const volOut = `${volRes.stdout || ""}\n${volRes.stderr || ""}`;
const meanMatch = volOut.match(/mean_volume:\s*([-\d.]+\s*dB)/);
const maxMatch = volOut.match(/max_volume:\s*([-\d.]+\s*dB)/);

console.log(
  `[DONE] ${outMp3} (${Number(dur).toFixed(2)}s, mean=${meanMatch ? meanMatch[1] : "?"}, max=${maxMatch ? maxMatch[1] : "?"})`
);
