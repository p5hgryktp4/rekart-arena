#!/usr/bin/env node
/**
 * Programmatic Race Opener CLI (`P5RaceOpener` & `ArenaRaceOpener`).
 *
 * Uses `@remotion/bundler` + `@remotion/renderer` directly so Webpack bundles once
 * for both the 16:9 poster PNG and the 1080p60 MP4, with automatic single-process
 * fallback when executed inside macOS Seatbelt / container sandboxes.
 *
 * Supports two visual pipelines sharing 100% of the data & FFmpeg structure (`H7`):
 *   - `--style p5`    : Persona 5 Acid-Jazz & Jagged Comic Style (`P5RaceOpener`)
 *   - `--style arena` : Official ReKart Arena Website Style (`ArenaRaceOpener`)
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bundle } from "@remotion/bundler";
import {
  openBrowser,
  renderMedia,
  renderStill,
  selectComposition,
} from "@remotion/renderer";

import { recordReplayVideo } from "../../../WebClient/scripts/record-replay-video.mjs";
import {
  concatVideoSegmentsCanonical,
  normalizeVideoEncoderPreference,
  probeVideoStreamSpec,
} from "../../replays/video-pipeline.mjs";
import { ensureArenaAudioAssets } from "./generate-arena-audio.mjs";
import {
  assertRigRenderAssetsReady,
  collectRigSpecsFromOpenerProps,
  ensureKartDriverRenders,
} from "./generate-kart-driver-renders.mjs";
import { ensureP5AudioAssets } from "./generate-p5-audio.mjs";
import {
  ensureP5TrackMinimap,
  generatePopular22Minimaps,
} from "./generate-p5-track-minimaps.mjs";
import {
  buildBroadcastOutroProps,
  buildP5OpenerProps,
  buildP5OpenerPropsFromKsvx,
} from "./p5-opener-data.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VIDEO_ROOT = path.resolve(__dirname, "..");

function resolveBin(name) {
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) {
    const cand = path.join(dir, name);
    if (fs.existsSync(cand)) return cand;
  }
  return name;
}

function computeOutroComponentSourceSignature(compositionId) {
  const isP5 = String(compositionId || "").trim() === "P5BroadcastOutro";
  const compRel = isP5
    ? path.join("src", "p5", "P5BroadcastOutro.tsx")
    : path.join("src", "arena", "ArenaBroadcastOutro.tsx");
  const qrRel = path.join("src", "utils", "qrCode.ts");
  const hash = crypto.createHash("sha1");
  for (const rel of [compRel, qrRel]) {
    const abs = path.join(VIDEO_ROOT, rel);
    if (fs.existsSync(abs)) {
      hash.update(rel);
      hash.update("\0");
      hash.update(fs.readFileSync(abs));
      hash.update("\0");
    }
  }
  return hash.digest("hex").slice(0, 12);
}

/**
 * Resolve content-addressed reusable cache path for the evergreen match-agnostic Broadcast Outro MP4.
 * Includes the SHA-1 signature of the BroadcastOutro TSX + QR renderer source so layout updates
 * automatically invalidate stale cached MP4s while cross-match runs hit the exact same cached MP4!
 */
export function resolveReusableOutroCachePath(compositionId, outroProps) {
  const comp = String(compositionId || "ArenaBroadcastOutro").trim();
  const loc = String(outroProps?.locale || "zh").trim();
  const w = Math.round(Number(outroProps?.video?.width) || 1920);
  const h = Math.round(Number(outroProps?.video?.height) || 1080);
  const fps = Math.round(Number(outroProps?.video?.fps) || 60);
  const srcSig = computeOutroComponentSourceSignature(comp);
  const digest = crypto
    .createHash("sha1")
    .update(JSON.stringify({ comp, srcSig, outroProps }))
    .digest("hex")
    .slice(0, 10);
  return path.join(
    VIDEO_ROOT,
    "out",
    "cache",
    `${comp.toLowerCase()}-${loc}-${w}x${h}-${fps}fps-${digest}.mp4`
  );
}

function computeTimeTrialRulesOpenerSourceSignature() {
  const hash = crypto.createHash("sha1");
  for (const rel of [
    path.join("src", "arena", "ArenaTimeTrialRulesOpener.tsx"),
    path.join("src", "arena", "ArenaSharedActs.tsx"),
    path.join("src", "arena", "ArenaPrimitives.tsx"),
    path.join("src", "arena", "time-trial-types.ts"),
  ]) {
    const abs = path.join(VIDEO_ROOT, rel);
    if (fs.existsSync(abs)) {
      hash.update(rel);
      hash.update("\0");
      hash.update(fs.readFileSync(abs));
      hash.update("\0");
    }
  }
  return hash.digest("hex").slice(0, 12);
}

/**
 * Resolve content-addressed reusable cache path for the evergreen match-agnostic
 * Time Trial 4-Card Rules Opener MP4 (`ArenaTimeTrialRulesOpener`).
 */
export function resolveReusableTimeTrialRulesOpenerCachePath(rulesProps) {
  const comp = "ArenaTimeTrialRulesOpener";
  const loc = String(rulesProps?.locale || "zh").trim();
  const w = Math.round(Number(rulesProps?.video?.width) || 1920);
  const h = Math.round(Number(rulesProps?.video?.height) || 1080);
  const fps = Math.round(Number(rulesProps?.video?.fps) || 60);
  const srcSig = computeTimeTrialRulesOpenerSourceSignature();
  const digest = crypto
    .createHash("sha1")
    .update(JSON.stringify({ comp, srcSig, rulesProps }))
    .digest("hex")
    .slice(0, 10);
  return path.join(
    VIDEO_ROOT,
    "out",
    "cache",
    `${comp.toLowerCase()}-${loc}-${w}x${h}-${fps}fps-${digest}.mp4`
  );
}

export function probeVideoSpec(videoPath) {
  const spec = probeVideoStreamSpec(videoPath);
  return {
    ...spec,
    width: spec.width || 1920,
    height: spec.height || 1080,
    fps: Math.max(24, Math.min(120, spec.fps || 60)),
  };
}

/**
 * Seamlessly concatenate [Opener MP4] + [Existing Race MP4] (+ optional [Outro MP4])
 * into a single broadcast-ready MP4 using single-truth canonical stream-copy concat
 * (`H7`: avoids re-encoding the long recorded race video).
 */
export function concatOpenerWithRaceVideo({
  openerMp4Path,
  raceMp4Path,
  outroMp4Path = "",
  concatOutPath,
  width,
  height,
  fps,
  crf = 19,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
}) {
  const segments = [
    openerMp4Path ? { videoPath: openerMp4Path, chapterTitle: "Opener" } : null,
    raceMp4Path ? { videoPath: raceMp4Path, chapterTitle: "Race" } : null,
    outroMp4Path ? { videoPath: outroMp4Path, chapterTitle: "Outro" } : null,
  ].filter(Boolean);
  return concatVideoSegmentsCanonical({
    segments,
    outMp4Path: concatOutPath,
    width,
    height,
    fps,
    crf,
    bitrateMbps,
    encoder,
    tmpDir,
  });
}

export function parseP5CliArgs(argv, { defaultStyle = "p5" } = {}) {
  const args = {
    style: defaultStyle === "arena" ? "arena" : "p5",
    propsPath: "",
    ksvxPath: "",
    preset: "battle-8car",
    locale: "",
    mode: "",
    track: "",
    title: "",
    subtitle: "",
    round: "",
    date: "",
    day: "",
    time: "",
    bgmSrc: "",
    enableBgm: undefined,
    enableSfx: undefined,
    width: 0,
    height: 0,
    fps: 0,
    bitrateMbps: null,
    encoder: "auto",
    tmpDir: "",
    crf: 18,
    frames: "",
    outPath: "",
    posterOutPath: "",
    posterOnly: false,
    skipPoster: false,
    outroOnly: false,
    includeOutro: true,
    refreshOutro: false,
    outroOutPath: "",
    raceVideoPath: "",
    concatOutPath: "",
    recordReplay: false,
    recordKsvxPath: "",
    replayMode: "chase_near",
    replayAutoFollow: true,
    replayPreRollSec: 0.15,
    replayPostHoldSec: 1.5,
    replayCountdownMs: 3000,
    emitPropsPath: "",
    popularSheetOnly: false,
    alsoPopularSheet: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--style" && argv[i + 1]) {
      args.style = String(argv[++i]).trim().toLowerCase() === "arena" ? "arena" : "p5";
    } else if (a === "--props" && argv[i + 1]) args.propsPath = argv[++i];
    else if (a === "--from-ksvx" && argv[i + 1]) args.ksvxPath = argv[++i];
    else if (a === "--preset" && argv[i + 1]) args.preset = argv[++i];
    else if (a === "--locale" && argv[i + 1]) args.locale = argv[++i];
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--track" && argv[i + 1]) args.track = argv[++i];
    else if (a === "--title" && argv[i + 1]) args.title = argv[++i];
    else if (a === "--subtitle" && argv[i + 1]) args.subtitle = argv[++i];
    else if (a === "--round" && argv[i + 1]) args.round = argv[++i];
    else if (a === "--date" && argv[i + 1]) args.date = argv[++i];
    else if (a === "--day" && argv[i + 1]) args.day = argv[++i];
    else if (a === "--time" && argv[i + 1]) args.time = argv[++i];
    else if (a === "--bgm" && argv[i + 1]) args.bgmSrc = argv[++i];
    else if (a === "--no-bgm") args.enableBgm = false;
    else if (a === "--no-sfx") args.enableSfx = false;
    else if (a === "--width" && argv[i + 1]) args.width = Number(argv[++i]);
    else if (a === "--height" && argv[i + 1]) args.height = Number(argv[++i]);
    else if (a === "--fps" && argv[i + 1]) args.fps = Number(argv[++i]);
    else if (a === "--bitrate" && argv[i + 1]) args.bitrateMbps = Math.max(1, Number(argv[++i]) || 10);
    else if (a === "--encoder" && argv[i + 1]) args.encoder = normalizeVideoEncoderPreference(argv[++i]);
    else if (a === "--tmp-dir" && argv[i + 1]) args.tmpDir = path.resolve(argv[++i]);
    else if (a === "--crf" && argv[i + 1]) args.crf = Number(argv[++i]);
    else if (a === "--frames" && argv[i + 1]) args.frames = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.outPath = argv[++i];
    else if (a === "--poster-out" && argv[i + 1]) args.posterOutPath = argv[++i];
    else if (a === "--poster-only") args.posterOnly = true;
    else if (a === "--no-poster") args.skipPoster = true;
    else if (a === "--outro-only") args.outroOnly = true;
    else if (a === "--no-outro") args.includeOutro = false;
    else if (a === "--refresh-outro") args.refreshOutro = true;
    else if (a === "--outro-out" && argv[i + 1]) args.outroOutPath = argv[++i];
    else if ((a === "--race-video" || a === "--concat-race") && argv[i + 1]) {
      args.raceVideoPath = argv[++i];
    } else if (a === "--concat-out" && argv[i + 1]) args.concatOutPath = argv[++i];
    else if (a === "--record-replay") args.recordReplay = true;
    else if (a === "--record-ksvx" && argv[i + 1]) {
      args.recordKsvxPath = argv[++i];
      args.recordReplay = true;
    } else if (a === "--replay-mode" && argv[i + 1]) {
      args.replayMode = argv[++i];
    } else if (a === "--replay-auto-follow") {
      args.replayAutoFollow = true;
    } else if (a === "--no-replay-auto-follow") {
      args.replayAutoFollow = false;
    } else if (a === "--replay-pre-roll" && argv[i + 1]) {
      args.replayPreRollSec = Math.max(0, Number(argv[++i]) || 0);
    } else if (a === "--replay-post-hold" && argv[i + 1]) {
      args.replayPostHoldSec = Math.max(0, Number(argv[++i]) || 0);
    } else if (a === "--replay-countdown-ms" && argv[i + 1]) {
      args.replayCountdownMs = Math.max(0, Math.round(Number(argv[++i]) || 0));
    } else if (a === "--emit-props" && argv[i + 1]) args.emitPropsPath = argv[++i];
    else if (a === "--popular-sheet-only") args.popularSheetOnly = true;
    else if (a === "--with-popular-sheet") args.alsoPopularSheet = true;
    else if (a === "--dry-run") args.dryRun = true;
    else throw new Error(`Unknown CLI flag: ${a}`);
  }
  return args;
}

function resolvePresetFile(presetName) {
  const clean = String(presetName || "battle-8car").trim().toLowerCase();
  const map = {
    "battle-8car": "p5-battle-8car.zh.json",
    battle: "p5-battle-8car.zh.json",
    "star-invitational": "p5-star-invitational.zh.json",
    invitational: "p5-star-invitational.zh.json",
    duel: "p5-star-invitational.zh.json",
  };
  const fileName = map[clean] || (clean.endsWith(".json") ? clean : `p5-${clean}.zh.json`);
  return path.join(VIDEO_ROOT, "presets", fileName);
}

function stageExternalAssetIfNeeded(srcPathOrFile, subFolder = "custom") {
  if (!srcPathOrFile) return "";
  if (/^(https?:|data:)/i.test(srcPathOrFile)) return srcPathOrFile;
  const publicCandidate = path.join(VIDEO_ROOT, "public", srcPathOrFile.replace(/^\/+/, ""));
  if (fs.existsSync(publicCandidate)) {
    return srcPathOrFile.replace(/^\/+/, "");
  }
  const abs = path.resolve(srcPathOrFile);
  if (!fs.existsSync(abs)) {
    throw new Error(`Audio/Asset file not found: ${srcPathOrFile}`);
  }
  const targetDir = path.join(VIDEO_ROOT, "public", "audio", subFolder);
  fs.mkdirSync(targetDir, { recursive: true });
  const base = path.basename(abs);
  fs.copyFileSync(abs, path.join(targetDir, base));
  return `audio/${subFolder}/${base}`;
}

function parseFrameRange(raw) {
  if (!raw) return undefined;
  const s = String(raw).trim();
  if (s.includes("-")) {
    const [a, b] = s.split("-").map((x) => Number(x.trim()));
    if (Number.isFinite(a) && Number.isFinite(b)) return [a, b];
  }
  const single = Number(s);
  return Number.isFinite(single) ? [single, single] : undefined;
}

export function resolveVideoRemotionBrowserExecutable() {
  const roots = [
    path.join(VIDEO_ROOT, "node_modules", ".remotion", "chrome-headless-shell"),
    path.join(VIDEO_ROOT, "node_modules", ".remotion", "chrome-for-testing"),
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let versions = [];
    try {
      versions = fs.readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const ver of versions) {
      const verDir = path.join(root, ver);
      let plats = [];
      try {
        plats = fs.readdirSync(verDir);
      } catch {
        continue;
      }
      for (const plat of plats) {
        const candidates = [
          path.join(verDir, plat, `chrome-headless-shell-${plat}`, "headless_shell"),
          path.join(verDir, plat, `chrome-headless-shell-${plat}`, "chrome-headless-shell"),
          path.join(verDir, plat, `chrome-headless-shell-${plat}`, "chrome-headless-shell.exe"),
          path.join(
            verDir,
            plat,
            `chrome-${plat}`,
            "Google Chrome for Testing.app",
            "Contents",
            "MacOS",
            "Google Chrome for Testing"
          ),
          path.join(verDir, plat, `chrome-${plat}`, "chrome"),
          path.join(verDir, plat, `chrome-${plat}`, "chrome.exe"),
        ];
        for (const cand of candidates) {
          if (fs.existsSync(cand)) return cand;
        }
      }
    }
  }
  return null;
}

async function openRemotionBrowserWithFallback(tag = "OPENER") {
  const browserExecutable = resolveVideoRemotionBrowserExecutable();
  try {
    const browser = await openBrowser("chrome", {
      ...(browserExecutable ? { browserExecutable } : {}),
      chromiumOptions: {},
    });
    return { browser, browserExecutable, chromiumOptions: {}, singleProcessFallback: false };
  } catch {
    console.log(
      `[${tag}] Multi-process Chromium unavailable in current environment; falling back to single-process Chromium...`
    );
    const chromiumOptions = {
      flags: {
        "single-process": true,
      },
    };
    const browser = await openBrowser("chrome", {
      ...(browserExecutable ? { browserExecutable } : {}),
      chromiumOptions,
    });
    return { browser, browserExecutable, chromiumOptions, singleProcessFallback: true };
  }
}

async function capturePopular22ContactSheet({
  serveUrl,
  browser,
  chromiumOptions,
  popularGen,
}) {
  const sheetOut = path.join(popularGen.inspectionOutDir, "popular-22-contact-sheet.png");
  const sheetProps = { tracks: popularGen.entries };
  const sheetComp = await selectComposition({
    serveUrl,
    id: "P5Popular22Sheet",
    inputProps: sheetProps,
    puppeteerInstance: browser,
    chromiumOptions,
  });
  await renderStill({
    composition: sheetComp,
    serveUrl,
    output: sheetOut,
    inputProps: sheetProps,
    imageFormat: "png",
    puppeteerInstance: browser,
    chromiumOptions,
  });
  console.log(`[MINIMAP] Rendered 22-track Contact Sheet PNG -> ${sheetOut}`);
  return sheetOut;
}

export async function runOpenerCli(argv = process.argv.slice(2), { defaultStyle = "p5" } = {}) {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;
  const args = parseP5CliArgs(argv, { defaultStyle });
  const isArena = args.style === "arena";
  const tag = isArena ? "ARENA OPENER" : "P5 OPENER";
  const scriptCmd = isArena
    ? "node ./scripts/render-arena-opener.mjs"
    : "node ./scripts/render-p5-opener.mjs";
  const defaultOutName = isArena ? "arena-race-opener.mp4" : "p5-race-opener.mp4";
  const defaultOutroName = isArena ? "arena-outro.mp4" : "p5-outro.mp4";
  const openerCompId = isArena ? "ArenaRaceOpener" : "P5RaceOpener";
  const posterCompId = isArena ? "ArenaRacePoster" : "P5RacePoster";
  const outroCompId = isArena ? "ArenaBroadcastOutro" : "P5BroadcastOutro";

  if (args.help) {
    console.log(
      [
        `Programmatic Race Opener CLI (${openerCompId})`,
        "",
        "Usage:",
        `  ${scriptCmd} [options]`,
        "",
        "Input Data Options:",
        "  --style <p5|arena>         Visual pipeline: p5 (Persona 5) | arena (Official Website)",
        "  --props <file.json>        Load match format & roster from JSON file",
        "  --from-ksvx <file.ksvx>    Auto-extract track, mode & contenders from .ksvx / .ksvx.gz replay",
        "  --preset <name>            Built-in preset: battle-8car (default) | star-invitational",
        "  --locale <zh|en|ko>        Override display & rule locale",
        "  --mode <battle|tt|duel>    Override rule template mode",
        "  --track <trackId>          Override track ID (auto-resolves official name, minimap, laps & stars)",
        "  --title <text>             Override main event headline",
        "  --subtitle <text>          Override secondary banner text",
        "  --round <text>             Override round badge text",
        "  --date <MM/DD|YYYY-MM-DD>  Override match date stamp (auto-derives weekday for YYYY-MM-DD)",
        "  --day <DOW>                Override day-of-week badge (e.g. TUE / SAT)",
        "  --time <text>              Override match broadcast time badge (e.g. 20:00 UTC+8)",
        "",
        "Audio & Video Output Options:",
        `  --out <opener.mp4>         Output opener MP4 path (default: out/${defaultOutName})`,
        "  --poster-out <poster.png>  Output 16:9 cover PNG path (or --no-poster to skip)",
        "  --poster-only              Only render the 16:9 cover poster PNG (skip MP4 video render)",
        "  --outro-only               Only render the 5.5s Broadcast Outro MP4",
        "  --no-outro                 Omit closing Broadcast Outro when stitching --concat-out",
        "  --outro-out <outro.mp4>    Explicit output path for rendered Broadcast Outro MP4",
        "  --race-video <race.mp4>    Existing race video: auto-matches width/height/fps!",
        "  --record-replay            Directly record Replay Theater (with native 3-2-1-GO!) from --from-ksvx",
        "  --record-ksvx <file.ksvx>  Directly record Replay Theater from explicit .ksvx[.gz] & stitch",
        "  --replay-mode <chase_near|chase_far|smart> Replay Theater camera mode (default: chase_near + auto-follow)",
        "  --no-replay-auto-follow  Disable automatic leader switching during Replay Theater capture",
        "  --concat-out <final.mp4>   Seamlessly stitch [Opener + Race Video (+ Outro)] into one MP4",
        "  --bgm <audio.mp3|wav>      Use custom BGM track instead of procedural BGM",
        "  --no-bgm / --no-sfx        Disable background music or transition sound effects",
        "  --width <px> --height <px> --fps <n> --crf <n> --frames <start-end>",
        "  --emit-props <out.json>    Save resolved props JSON for inspection/reuse",
      ].join("\n")
    );
    return;
  }

  if (args.popularSheetOnly) {
    const popularGen = generatePopular22Minimaps({ force: true });
    const serveUrl = await bundle({
      entryPoint: path.join(VIDEO_ROOT, "src", "broadcast-entry.ts"),
      publicDir: path.join(VIDEO_ROOT, "public"),
    });
    const { browser, chromiumOptions } = await openRemotionBrowserWithFallback(tag);
    try {
      await capturePopular22ContactSheet({
        serveUrl,
        browser,
        chromiumOptions,
        popularGen,
      });
    } finally {
      await browser.close({ silent: true });
    }
    return;
  }

  // 1. Ensure procedural 48kHz BGM & SFX WAVs exist for the selected style
  if (isArena) {
    ensureArenaAudioAssets();
  } else {
    ensureP5AudioAssets();
  }

  // 2. Directly record WebClient Replay Theater (with its native 3-2-1-GO! countdown) when requested
  if (!args.dryRun && !args.posterOnly && (args.recordReplay || args.recordKsvxPath)) {
    const sourceKsvx = args.recordKsvxPath || args.ksvxPath;
    if (!sourceKsvx) {
      throw new Error("--record-replay requires --from-ksvx <file.ksvx> or --record-ksvx <file.ksvx>");
    }
    const absKsvx = path.resolve(sourceKsvx);
    if (!fs.existsSync(absKsvx)) {
      throw new Error(`Replay .ksvx file does not exist: ${absKsvx}`);
    }
    const outDirForReplay = path.join(VIDEO_ROOT, "out");
    fs.mkdirSync(outDirForReplay, { recursive: true });
    const ksvxStem = path.basename(absKsvx).replace(/\.ksvx(\.gz)?$/i, "");
    const recordedRaceOut = args.raceVideoPath
      ? path.resolve(args.raceVideoPath)
      : path.join(outDirForReplay, `${isArena ? "arena" : "p5"}-${ksvxStem}-replay.mp4`);
    console.log(
      `[${tag}] Recording real WebClient Replay Theater (native 3-2-1-GO! countdown, mode=${args.replayMode}, autoFollow=${args.replayAutoFollow}) -> ${recordedRaceOut}`
    );
    await recordReplayVideo({
      ksvx: absKsvx,
      out: recordedRaceOut,
      noPoster: true,
      mode: args.replayMode || "chase_near",
      autoFollow: args.replayAutoFollow,
      width: args.width > 0 ? args.width : 1920,
      height: args.height > 0 ? args.height : 1080,
      fps: args.fps > 0 ? args.fps : 60,
      bitrateMbps: args.bitrateMbps,
      encoder: args.encoder,
      tmpDir: args.tmpDir,
      crf: args.crf,
      preRollSec: args.replayPreRollSec,
      postHoldSec: args.replayPostHoldSec,
      countdown: args.replayCountdownMs > 0,
      countdownMs: args.replayCountdownMs,
    });
    args.raceVideoPath = recordedRaceOut;
    if (!args.concatOutPath) {
      args.concatOutPath = path.join(
        outDirForReplay,
        isArena ? "arena-full-demo.mp4" : "p5-full-demo.mp4"
      );
    }
  }

  // 2b. Auto-match existing race video resolution & frame rate if `--race-video` is passed
  let matchedSpec = null;
  if (args.raceVideoPath) {
    if (!fs.existsSync(path.resolve(args.raceVideoPath))) {
      throw new Error(`--race-video file does not exist: ${args.raceVideoPath}`);
    }
    matchedSpec = probeVideoSpec(args.raceVideoPath);
    console.log(
      `[${tag}] Probed race video: ${matchedSpec.width}x${matchedSpec.height} @ ${matchedSpec.fps}fps (${matchedSpec.durationSec.toFixed(2)}s)`
    );
  }

  const stagedBgm = args.bgmSrc ? stageExternalAssetIfNeeded(args.bgmSrc, "custom") : "";

  const overrides = {
    style: args.style,
    ...(args.locale ? { locale: args.locale } : {}),
    ...(args.mode ? { mode: args.mode } : {}),
    ...(args.track ? { track: args.track } : {}),
    ...(args.title ? { title: args.title } : {}),
    ...(args.subtitle ? { subtitle: args.subtitle } : {}),
    ...(args.round ? { round: args.round } : {}),
    ...(args.date ? { date: args.date } : {}),
    ...(args.day ? { day: args.day } : {}),
    ...(args.time ? { time: args.time } : {}),
    ...(stagedBgm ? { bgmSrc: stagedBgm } : {}),
    ...(args.enableBgm !== undefined ? { enableBgm: args.enableBgm } : {}),
    ...(args.enableSfx !== undefined ? { enableSfx: args.enableSfx } : {}),
    ...(args.width > 0
      ? { width: args.width }
      : matchedSpec
        ? { width: matchedSpec.width }
        : {}),
    ...(args.height > 0
      ? { height: args.height }
      : matchedSpec
        ? { height: matchedSpec.height }
        : {}),
    ...(args.fps > 0
      ? { fps: args.fps }
      : matchedSpec
        ? { fps: matchedSpec.fps }
        : {}),
  };

  let resolvedProps;
  if (args.ksvxPath) {
    resolvedProps = buildP5OpenerPropsFromKsvx(args.ksvxPath, overrides);
  } else if (args.propsPath) {
    const rawJson = JSON.parse(fs.readFileSync(path.resolve(args.propsPath), "utf8"));
    resolvedProps = buildP5OpenerProps(rawJson, overrides);
  } else {
    const presetFile = resolvePresetFile(args.preset);
    const rawJson = fs.existsSync(presetFile)
      ? JSON.parse(fs.readFileSync(presetFile, "utf8"))
      : {};
    resolvedProps = buildP5OpenerProps(rawJson, overrides);
  }

  // 3. Ensure authoritative 2D vector top-down track minimap SVG exists BEFORE bundling `public/`!
  const minimapRel = ensureP5TrackMinimap(resolvedProps.track.id, {
    style: args.style,
  });
  resolvedProps.track.minimapSrc = resolvedProps.track.minimapSrc || minimapRel;

  const outroProps = buildBroadcastOutroProps(resolvedProps, overrides);

  if (args.emitPropsPath) {
    const emitAbs = path.resolve(args.emitPropsPath);
    fs.mkdirSync(path.dirname(emitAbs), { recursive: true });
    fs.writeFileSync(
      emitAbs,
      `${JSON.stringify(args.outroOnly ? outroProps : resolvedProps, null, 2)}\n`,
      "utf8"
    );
    console.log(`[${tag}] Wrote resolved props -> ${emitAbs}`);
  }

  if (args.dryRun) {
    console.log(JSON.stringify(args.outroOnly ? outroProps : resolvedProps, null, 2));
    return;
  }

  if (isArena && !args.outroOnly) {
    const rigSpecs = collectRigSpecsFromOpenerProps(resolvedProps);
    await ensureKartDriverRenders(rigSpecs);
    assertRigRenderAssetsReady(rigSpecs);
  }

  const outDir = path.join(VIDEO_ROOT, "out");
  fs.mkdirSync(outDir, { recursive: true });
  const reusableOutroCache = resolveReusableOutroCachePath(outroCompId, outroProps);

  if (args.outroOnly) {
    const outroMp4Out = path.resolve(
      args.outPath || args.outroOutPath || path.join(outDir, defaultOutroName)
    );
    fs.mkdirSync(path.dirname(outroMp4Out), { recursive: true });
    console.log(`[${tag}] Bundling Remotion entry once...`);
    const serveUrl = await bundle({
      entryPoint: path.join(VIDEO_ROOT, "src", "broadcast-entry.ts"),
      publicDir: path.join(VIDEO_ROOT, "public"),
    });
    const { browser, browserExecutable, chromiumOptions, singleProcessFallback } =
      await openRemotionBrowserWithFallback(tag);
    try {
      const outroComp = await selectComposition({
        serveUrl,
        id: outroCompId,
        inputProps: outroProps,
        puppeteerInstance: browser,
        chromiumOptions,
      });
      console.log(
        `[${tag}] Rendering evergreen ${outroCompId} (${outroComp.width}x${outroComp.height} @ ${outroComp.fps}fps, ${outroComp.durationInFrames} frames) -> ${outroMp4Out}`
      );
      const frameRange = parseFrameRange(args.frames);
      await renderMedia({
        composition: outroComp,
        serveUrl,
        outputLocation: outroMp4Out,
        inputProps: outroProps,
        codec: "h264",
        crf: args.crf,
        pixelFormat: "yuv420p",
        audioCodec: "aac",
        audioBitrate: "192k",
        imageFormat: "jpeg",
        jpegQuality: 90,
        overwrite: true,
        ...(frameRange ? { frameRange } : {}),
        ...(browserExecutable ? { browserExecutable } : {}),
        ...(singleProcessFallback
          ? { puppeteerInstance: browser, concurrency: 1 }
          : { concurrency: "75%" }),
        chromiumOptions,
      });
      if (!frameRange) {
        fs.mkdirSync(path.dirname(reusableOutroCache), { recursive: true });
        if (path.resolve(outroMp4Out) !== path.resolve(reusableOutroCache)) {
          fs.copyFileSync(outroMp4Out, reusableOutroCache);
        }
      }
      if (args.posterOutPath) {
        const outroStillOut = path.resolve(args.posterOutPath);
        fs.mkdirSync(path.dirname(outroStillOut), { recursive: true });
        const settleFrame = Math.min(
          Math.max(0, outroComp.durationInFrames - 1),
          Math.round(2.0 * outroComp.fps)
        );
        await renderStill({
          composition: outroComp,
          serveUrl,
          output: outroStillOut,
          frame: settleFrame,
          inputProps: outroProps,
          imageFormat: "png",
          puppeteerInstance: browser,
          chromiumOptions,
        });
        console.log(`[${tag}] Rendered Outro preview PNG -> ${outroStillOut}`);
      }
    } finally {
      await browser.close({ silent: true });
    }
    console.log(`\n[${tag} OUTRO DONE]`);
    console.log(`  Outro MP4  : ${outroMp4Out}`);
    console.log(`  Cache MP4  : ${reusableOutroCache}`);
    if (args.posterOutPath) {
      console.log(`  Preview PNG: ${path.resolve(args.posterOutPath)}`);
    }
    return;
  }

  const mp4Out = path.resolve(args.outPath || path.join(outDir, defaultOutName));
  const posterOut = path.resolve(
    args.posterOutPath || mp4Out.replace(/\.mp4$/i, "") + "-poster.png"
  );
  const shouldIncludeConcatOutro =
    !args.posterOnly &&
    Boolean((args.raceVideoPath && args.concatOutPath && args.includeOutro) || args.outroOutPath);
  const outroMp4Out = shouldIncludeConcatOutro
    ? path.resolve(args.outroOutPath || reusableOutroCache)
    : "";
  fs.mkdirSync(path.dirname(mp4Out), { recursive: true });

  const popularGen = args.alsoPopularSheet
    ? generatePopular22Minimaps({ force: true })
    : null;

  console.log(`[${tag}] Bundling Remotion entry once...`);
  const serveUrl = await bundle({
    entryPoint: path.join(VIDEO_ROOT, "src", "broadcast-entry.ts"),
    publicDir: path.join(VIDEO_ROOT, "public"),
  });

  const { browser, browserExecutable, chromiumOptions, singleProcessFallback } =
    await openRemotionBrowserWithFallback(tag);

  const activeProps = resolvedProps;

  try {
    if (popularGen) {
      await capturePopular22ContactSheet({
        serveUrl,
        browser,
        chromiumOptions,
        popularGen,
      });
    }

    if (args.posterOnly || (!args.skipPoster && !args.frames)) {
      fs.mkdirSync(path.dirname(posterOut), { recursive: true });
      console.log(`[${tag}] Rendering 16:9 Poster (${posterCompId}) -> ${posterOut}`);
      const posterComp = await selectComposition({
        serveUrl,
        id: posterCompId,
        inputProps: activeProps,
        puppeteerInstance: browser,
        chromiumOptions,
      });
      await renderStill({
        composition: posterComp,
        serveUrl,
        output: posterOut,
        inputProps: activeProps,
        imageFormat: "png",
        puppeteerInstance: browser,
        chromiumOptions,
      });
    }

    if (!args.posterOnly) {
      const openerComp = await selectComposition({
        serveUrl,
        id: openerCompId,
        inputProps: activeProps,
        puppeteerInstance: browser,
        chromiumOptions,
      });

      console.log(
        `[${tag}] Rendering ${openerCompId} (${openerComp.width}x${openerComp.height} @ ${openerComp.fps}fps, ${openerComp.durationInFrames} frames, ${activeProps.racers.length} contenders) -> ${mp4Out}`
      );

      const frameRange = parseFrameRange(args.frames);
      let lastLoggedPct = -1;
      await renderMedia({
        composition: openerComp,
        serveUrl,
        outputLocation: mp4Out,
        inputProps: activeProps,
        codec: "h264",
        crf: args.crf,
        pixelFormat: "yuv420p",
        audioCodec: "aac",
        audioBitrate: "192k",
        imageFormat: "jpeg",
        jpegQuality: 90,
        overwrite: true,
        ...(frameRange ? { frameRange } : {}),
        ...(browserExecutable ? { browserExecutable } : {}),
        ...(singleProcessFallback
          ? { puppeteerInstance: browser, concurrency: 1 }
          : { concurrency: "75%" }),
        chromiumOptions,
        onProgress: ({ progress }) => {
          const pct = Math.floor(progress * 10) * 10;
          if (pct > lastLoggedPct && pct % 20 === 0) {
            lastLoggedPct = pct;
            console.log(`  [RENDER] ${pct}%`);
          }
        },
      });

      if (shouldIncludeConcatOutro && outroMp4Out) {
        if (!args.refreshOutro && fs.existsSync(reusableOutroCache)) {
          if (path.resolve(outroMp4Out) !== path.resolve(reusableOutroCache)) {
            fs.mkdirSync(path.dirname(outroMp4Out), { recursive: true });
            fs.copyFileSync(reusableOutroCache, outroMp4Out);
          }
          console.log(`[${tag}] Reusing cached evergreen ${outroCompId} -> ${outroMp4Out}`);
        } else {
          fs.mkdirSync(path.dirname(outroMp4Out), { recursive: true });
          const outroComp = await selectComposition({
            serveUrl,
            id: outroCompId,
            inputProps: outroProps,
            puppeteerInstance: browser,
            chromiumOptions,
          });
          console.log(
            `[${tag}] Rendering evergreen ${outroCompId} (${outroComp.durationInFrames} frames) -> ${outroMp4Out}`
          );
          await renderMedia({
            composition: outroComp,
            serveUrl,
            outputLocation: outroMp4Out,
            inputProps: outroProps,
            codec: "h264",
            crf: args.crf,
            pixelFormat: "yuv420p",
            audioCodec: "aac",
            audioBitrate: "192k",
            imageFormat: "jpeg",
            jpegQuality: 90,
            overwrite: true,
            ...(browserExecutable ? { browserExecutable } : {}),
            ...(singleProcessFallback
              ? { puppeteerInstance: browser, concurrency: 1 }
              : { concurrency: "75%" }),
            chromiumOptions,
          });
          if (path.resolve(outroMp4Out) !== path.resolve(reusableOutroCache)) {
            fs.mkdirSync(path.dirname(reusableOutroCache), { recursive: true });
            fs.copyFileSync(outroMp4Out, reusableOutroCache);
          }
        }
      }
    }
  } finally {
    await browser.close({ silent: true });
  }

  if (!args.posterOnly && args.raceVideoPath && args.concatOutPath) {
    console.log(
      `[${tag}] Stitching [Opener + Race Video${args.includeOutro && outroMp4Out ? " + Outro" : ""}] -> ${path.resolve(args.concatOutPath)}`
    );
    concatOpenerWithRaceVideo({
      openerMp4Path: mp4Out,
      raceMp4Path: args.raceVideoPath,
      outroMp4Path: args.includeOutro ? outroMp4Out : "",
      concatOutPath: args.concatOutPath,
      width: activeProps.video.width,
      height: activeProps.video.height,
      fps: activeProps.video.fps,
      crf: args.crf,
      bitrateMbps: args.bitrateMbps,
      encoder: args.encoder,
      tmpDir: args.tmpDir,
    });
  }

  console.log(`\n[${tag} DONE]`);
  if (!args.posterOnly) {
    console.log(`  Opener MP4 : ${mp4Out}`);
  }
  if (outroMp4Out) {
    console.log(`  Outro MP4  : ${outroMp4Out}`);
  }
  if (args.posterOnly || (!args.skipPoster && !args.frames)) {
    console.log(`  Poster PNG : ${posterOut}`);
  }
  if (!args.posterOnly && args.raceVideoPath && args.concatOutPath) {
    console.log(`  Full Video : ${path.resolve(args.concatOutPath)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runOpenerCli(process.argv.slice(2), { defaultStyle: "p5" }).catch((err) => {
    console.error("[P5 OPENER ERROR]", err);
    process.exit(1);
  });
}
