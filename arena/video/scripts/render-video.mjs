#!/usr/bin/env node
/**
 * Render the ReKart Arena Intro MP4 video (+ optional PNG cover) for a given locale (`zh` | `en` | `ko`).
 * Automatically switches `src/generated/active-timeline.ts` to the requested locale's timeline before rendering.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const localeIdx = args.indexOf("--locale");
const locale = localeIdx >= 0 && args[localeIdx + 1] ? args[localeIdx + 1] : "zh";
const skipCover = args.includes("--no-cover");
const framesIdx = args.indexOf("--frames");
const framesRange = framesIdx >= 0 && args[framesIdx + 1] ? args[framesIdx + 1] : null;

const timelineFile = path.join(VIDEO_ROOT, "src", "generated", `timeline.${locale}.json`);
if (!fs.existsSync(timelineFile)) {
  console.error(`Missing timeline for locale="${locale}": ${timelineFile}. Run generate-tts.mjs --locale ${locale} first.`);
  process.exit(1);
}

// Point active-timeline.ts at the target locale so Remotion bundles the exact locale timeline
fs.writeFileSync(
  path.join(VIDEO_ROOT, "src", "generated", "active-timeline.ts"),
  `import timelineData from "./timeline.${locale}.json";\nexport const ACTIVE_TIMELINE = timelineData;\nexport type TimelineData = typeof timelineData;\n`,
  "utf8"
);

const outDir = path.join(VIDEO_ROOT, "out");
fs.mkdirSync(outDir, { recursive: true });

const mp4Out = path.join(outDir, `arena-intro-${locale}.mp4`);
const coverOut = path.join(outDir, `arena-intro-${locale}-cover.png`);
const remotionBin = path.join(VIDEO_ROOT, "node_modules", ".bin", "remotion");

if (!skipCover) {
  console.log(`[RENDER] Rendering cover image (${locale}) -> ${coverOut}`);
  execFileSync(remotionBin, ["still", "src/index.ts", "ArenaCover", coverOut], {
    cwd: VIDEO_ROOT,
    stdio: "inherit",
  });
}

console.log(`[RENDER] Rendering 1080p MP4 (${locale}) -> ${mp4Out}`);
const renderCmdArgs = [
  "render",
  "src/index.ts",
  "ArenaIntro",
  mp4Out,
  "--codec",
  "h264",
  "--crf",
  "19",
  "--pixel-format",
  "yuv420p",
  "--audio-codec",
  "aac",
  "--audio-bitrate",
  "192k",
  "--concurrency",
  "75%",
];
if (framesRange) {
  renderCmdArgs.push("--frames", framesRange);
}

execFileSync(remotionBin, renderCmdArgs, { cwd: VIDEO_ROOT, stdio: "inherit" });

console.log(`\n[RENDER DONE] (${locale})`);
console.log(`  Video : ${mp4Out}`);
if (!skipCover) console.log(`  Cover : ${coverOut}`);
