#!/usr/bin/env node
/**
 * Programmatic Full-Tournament Video Broadcast Pipeline (`render-p5-tournament.mjs` & `render-arena-tournament.mjs`).
 *
 * Merges an entire 2..32 entrant tournament into ONE broadcast-ready MP4 video:
 *   - Automatically adapts video chapter structure by participant count (`2..8` -> direct 1-match Final;
 *     `9..16` -> 2 Groups + Final; `17..24` -> 3 Groups + Final; `25..32` -> 4 Groups + Final),
 *     strictly aligned with `planEliminationHeats` in `arena/judge/matchmaker.mjs` (`H7`).
 *   - Supports two visual pipelines sharing 100% of the data & FFmpeg structure (`H7`):
 *       * `--style p5`    : Persona 5 Acid-Jazz & Jagged Comic Style
 *       * `--style arena` : Official ReKart Arena Website Style ("APEX Sunlit Ceramic Motorsport")
 */

import { execFileSync } from "node:child_process";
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
  encodeSegmentToCanonicalMp4,
  isSegmentStreamCopyCompatible,
  normalizeVideoEncoderPreference,
  probeVideoStreamSpec,
  resolveRenderTempRoot,
  resolveVideoEncoderCandidates,
} from "../../replays/video-pipeline.mjs";
import { ensureArenaAudioAssets } from "./generate-arena-audio.mjs";
import {
  assertRigRenderAssetsReady,
  collectRigSpecsFromOpenerProps,
  collectRigSpecsFromTournamentPlan,
  ensureKartDriverRenders,
} from "./generate-kart-driver-renders.mjs";
import { ensureP5AudioAssets } from "./generate-p5-audio.mjs";
import { ensureP5TrackMinimap } from "./generate-p5-track-minimaps.mjs";
import {
  buildBroadcastOutroProps,
  buildTimeTrialBroadcastPropsFromKsvx,
  buildTimeTrialRulesOpenerProps,
} from "./p5-opener-data.mjs";
import {
  buildP5TournamentPlan,
  buildP5TournamentPlanFromDirectory,
  buildP5TournamentPlanFromKsvxFiles,
} from "./p5-tournament-data.mjs";
import {
  probeVideoSpec,
  resolveReusableOutroCachePath,
  resolveReusableTimeTrialRulesOpenerCachePath,
  resolveVideoRemotionBrowserExecutable,
} from "./render-p5-opener.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VIDEO_ROOT = path.resolve(__dirname, "..");

let cachedBroadcastServeUrl = "";

/**
 * Reuse one Remotion Webpack bundle per process (`symlinkPublicDir: true` on macOS/Linux)
 * so batch Time Trial / Battle worker loops (`12` / `19` / `141` tracks) avoid re-bundling
 * Webpack on every job while picking up newly generated minimap SVGs and 3D rig PNGs live (`A4`).
 */
export async function ensureCachedBroadcastBundle({ requiredPublicRelPaths = [] } = {}) {
  const publicDir = path.join(VIDEO_ROOT, "public");
  if (!cachedBroadcastServeUrl || !fs.existsSync(cachedBroadcastServeUrl)) {
    cachedBroadcastServeUrl = await bundle({
      entryPoint: path.join(VIDEO_ROOT, "src", "broadcast-entry.ts"),
      publicDir,
      symlinkPublicDir: process.platform !== "win32",
    });
  } else if (process.platform === "win32") {
    for (const rel of requiredPublicRelPaths) {
      const cleanRel = String(rel || "").trim().replace(/^\/+/, "");
      if (!cleanRel) continue;
      const src = path.join(publicDir, cleanRel);
      const dst = path.join(cachedBroadcastServeUrl, "public", cleanRel);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    }
  }
  return cachedBroadcastServeUrl;
}

function convertPosterPngToOutputs(posterPng, outPosterJpg, outPosterWebp, ffmpegBin = resolveBin("ffmpeg")) {
  if (!posterPng || !fs.existsSync(posterPng)) return;
  if (outPosterJpg) {
    fs.mkdirSync(path.dirname(path.resolve(outPosterJpg)), { recursive: true });
    execFileSync(ffmpegBin, ["-y", "-i", posterPng, "-q:v", "2", path.resolve(outPosterJpg)], {
      stdio: "ignore",
    });
  }
  if (outPosterWebp) {
    fs.mkdirSync(path.dirname(path.resolve(outPosterWebp)), { recursive: true });
    try {
      execFileSync(
        ffmpegBin,
        ["-y", "-i", posterPng, "-c:v", "libwebp", "-quality", "88", path.resolve(outPosterWebp)],
        { stdio: "ignore" }
      );
    } catch {
      try {
        const cwebpBin = resolveBin("cwebp");
        execFileSync(cwebpBin, ["-q", "88", posterPng, "-o", path.resolve(outPosterWebp)], {
          stdio: "ignore",
        });
      } catch {
        try { fs.rmSync(path.resolve(outPosterWebp), { force: true }); } catch {}
      }
    }
  }
}

function resolveBin(name) {
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) {
    const cand = path.join(dir, name);
    if (fs.existsSync(cand)) return cand;
  }
  return name;
}

function hasValidCachedVideo(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    return fs.statSync(filePath).size > 1024;
  } catch {
    return false;
  }
}

function writeVideoAtomically(srcMp4Path, destMp4Path) {
  const destAbs = path.resolve(destMp4Path);
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  const tmpPath = `${destAbs}.tmp.${process.pid}.${Date.now()}`;
  fs.copyFileSync(path.resolve(srcMp4Path), tmpPath);
  fs.renameSync(tmpPath, destAbs);
}

export function parseP5TournamentCliArgs(argv, { defaultStyle = "p5" } = {}) {
  const args = {
    style: defaultStyle === "arena" ? "arena" : "p5",
    tournamentPath: "",
    fromDir: "",
    ksvxList: "",
    preset: "32car",
    count: 0,
    sampleRaceVideo: "",
    sampleKsvx: "",
    recordReplay: false,
    replayMode: "chase_near",
    replayAutoFollow: true,
    replayPreRollSec: 0.15,
    replayPostHoldSec: 1.5,
    replayCountdownMs: 3000,
    locale: "",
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
    crf: 19,
    outPath: "",
    posterOutPath: "",
    posterOnly: false,
    skipPoster: false,
    includeOutro: true,
    refreshOutro: false,
    chaptersOutPath: "",
    emitPlanPath: "",
    onlyCompositions: "",
    keepSegments: true,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--style" && argv[i + 1]) {
      args.style = String(argv[++i]).trim().toLowerCase() === "arena" ? "arena" : "p5";
    } else if ((a === "--tournament" || a === "--props") && argv[i + 1]) {
      args.tournamentPath = argv[++i];
    } else if ((a === "--from-dir" || a === "--ksvx-dir") && argv[i + 1]) {
      args.fromDir = argv[++i];
    } else if (a === "--ksvx-list" && argv[i + 1]) {
      args.ksvxList = argv[++i];
    } else if (a === "--preset" && argv[i + 1]) {
      args.preset = argv[++i];
    } else if (a === "--count" && argv[i + 1]) {
      args.count = Math.max(1, Math.min(32, Math.trunc(Number(argv[++i]) || 0)));
    } else if (a === "--sample-race-video" && argv[i + 1]) {
      args.sampleRaceVideo = argv[++i];
    } else if (a === "--sample-ksvx" && argv[i + 1]) {
      args.sampleKsvx = argv[++i];
      args.recordReplay = true;
    } else if (a === "--record-replay") {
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
    } else if (a === "--locale" && argv[i + 1]) args.locale = argv[++i];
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
    else if (a === "--out" && argv[i + 1]) args.outPath = argv[++i];
    else if (a === "--poster-out" && argv[i + 1]) args.posterOutPath = argv[++i];
    else if (a === "--poster-only") args.posterOnly = true;
    else if (a === "--no-poster") args.skipPoster = true;
    else if (a === "--no-outro") args.includeOutro = false;
    else if (a === "--refresh-outro") args.refreshOutro = true;
    else if (a === "--chapters-out" && argv[i + 1]) {
      args.chaptersOutPath = argv[++i];
    } else if (a === "--emit-plan" && argv[i + 1]) {
      args.emitPlanPath = argv[++i];
    } else if (a === "--only-comp" && argv[i + 1]) {
      args.onlyCompositions = argv[++i];
    } else if (a === "--clean-segments") {
      args.keepSegments = false;
    } else if (a === "--dry-run") {
      args.dryRun = true;
    } else {
      throw new Error(`Unknown CLI flag: ${a}`);
    }
  }
  return args;
}

function formatChapterTimestamp(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

/**
 * Stitch `segmentEntries` (`[{ videoPath, chapterTitle }]`) via single-truth
 * canonical lossless stream-copy concat (`H7`): long recorded race segments
 * already encoded in the canonical H.264/AAC spec are copied directly without
 * re-encoding (`~0.3s`, zero generation loss), while only mismatched short
 * graphics segments are normalized once using hardware VideoToolbox on macOS
 * (`libx264` fallback).
 */
export function concatTournamentSegments({
  segments,
  outMp4Path,
  width,
  height,
  fps,
  crf = 19,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error("concatTournamentSegments requires at least 1 segment");
  }
  const result = concatVideoSegmentsCanonical({
    segments,
    outMp4Path,
    width,
    height,
    fps,
    crf,
    bitrateMbps,
    encoder,
    tmpDir,
  });

  let cursorSec = 0;
  return result.specs.map((item) => {
    const row = {
      startSec: Number(cursorSec.toFixed(2)),
      timestamp: formatChapterTimestamp(cursorSec),
      durationSec: Number(item.spec.durationSec.toFixed(2)),
      chapterTitle: item.chapterTitle,
    };
    cursorSec += item.spec.durationSec;
    return row;
  });
}

async function openRemotionBrowserWithFallback(tag = "TOURNAMENT") {
  const browserExecutable = resolveVideoRemotionBrowserExecutable();
  try {
    const browser = await openBrowser("chrome", {
      ...(browserExecutable ? { browserExecutable } : {}),
      chromiumOptions: {},
    });
    return { browser, browserExecutable, chromiumOptions: {}, singleProcessFallback: false };
  } catch {
    console.error(
      `[${tag}] Multi-process Chromium unavailable; falling back to single-process Chromium...`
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

function loadPresetConfig(presetName, explicitCount = 0) {
  const base32Path = path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json");
  const raw = JSON.parse(fs.readFileSync(base32Path, "utf8"));
  const clean = String(presetName || "32car").trim().toLowerCase();
  let targetCount = explicitCount;
  if (!targetCount) {
    const numMatch = clean.match(/(\d+)/);
    if (numMatch) {
      targetCount = Math.max(1, Math.min(32, Number(numMatch[1])));
    } else {
      targetCount = 32;
    }
  }
  const slicedEntrants = raw.entrants.slice(0, targetCount);
  const nextEvent = { ...raw.event };
  if (targetCount !== 32) {
    delete nextEvent.titleSub;
    delete nextEvent.roundLabel;
  }
  return {
    ...raw,
    event: nextEvent,
    entrants: slicedEntrants,
  };
}

export async function runTournamentCli(
  argv = process.argv.slice(2),
  { defaultStyle = "p5" } = {}
) {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;
  const args = parseP5TournamentCliArgs(argv, { defaultStyle });
  const isArena = args.style === "arena";
  const tag = isArena ? "ARENA TOURNAMENT" : "P5 TOURNAMENT";
  const scriptCmd = isArena
    ? "node ./scripts/render-arena-tournament.mjs"
    : "node ./scripts/render-p5-tournament.mjs";
  const filePrefix = isArena ? "arena-tournament" : "p5-tournament";

  if (args.help) {
    console.log(
      [
        `Adaptive 2..32 Entrant Tournament Video Pipeline (${isArena ? "Official Arena Website Style" : "Persona 5 Style"})`,
        "",
        "Usage:",
        `  ${scriptCmd} [options]`,
        "",
        "Input Modes:",
        "  --style <p5|arena>             Visual pipeline: p5 (Persona 5) | arena (Official Website)",
        "  --tournament <file.json>       Load tournament config JSON (entrants, heats, results & .mp4/.ksvx paths)",
        "  --from-dir <replays-dir>       Scan directory for .ksvx[.gz] + matching .mp4 videos & auto-build bracket",
        "  --ksvx-list <a.ksvx,b.ksvx>    Explicit comma-separated .ksvx replays (auto-pairs <stem>.mp4)",
        "  --preset <32car|24car|16car|8car> Built-in adaptive tournament preset (or --count <2..32>)",
        "  --sample-race-video <clip.mp4> Attach a sample race video to every match when previewing presets",
        "  --sample-ksvx <clip.ksvx>      Directly record Replay Theater (native 3-2-1-GO!) for preset heats",
        "  --record-replay                Directly record Replay Theater from each heat's .ksvx[.gz] when MP4 absent",
        "  --replay-mode <chase_near|chase_far|smart> Replay Theater camera mode (default: chase_near + auto-follow)",
        "  --no-replay-auto-follow        Disable automatic leader switching during Replay Theater capture",
        "",
        "Overrides & Output:",
        `  --out <tournament.mp4>         Final unified MP4 path (default: out/${filePrefix}-<N>car.mp4)`,
        "  --poster-out <poster.png>      16:9 cover PNG path (or --poster-only / --no-poster)",
        "  --no-outro                     Omit the closing 5.5s Official Website Broadcast Outro",
        "  --chapters-out <chapters.txt>  Chapter timestamps output path",
        "  --date <MM/DD|YYYY-MM-DD>      Override match date stamp (prominent on cover & headers)",
        "  --day <DOW> --time <HH:MM>     Override day-of-week & broadcast time",
        "  --track <trackId> --locale <zh|en|ko> --title <text> --round <text>",
        "  --emit-plan <plan.json>        Export computed adaptive tournament structure JSON",
        "  --dry-run                      Print resolved tournament chapter structure and exit",
      ].join("\n")
    );
    return;
  }

  if (isArena) {
    ensureArenaAudioAssets();
  } else {
    ensureP5AudioAssets();
  }

  const overrides = {
    style: args.style,
    ...(args.recordReplay ? { recordReplay: true } : {}),
    ...(args.includeOutro === false ? { includeOutro: false } : {}),
    ...(args.locale ? { locale: args.locale } : {}),
    ...(args.track ? { track: args.track } : {}),
    ...(args.title ? { title: args.title } : {}),
    ...(args.subtitle ? { subtitle: args.subtitle } : {}),
    ...(args.round ? { round: args.round } : {}),
    ...(args.date ? { date: args.date } : {}),
    ...(args.day ? { day: args.day } : {}),
    ...(args.time ? { time: args.time } : {}),
    ...(args.bgmSrc ? { bgmSrc: args.bgmSrc } : {}),
    ...(args.enableBgm !== undefined ? { enableBgm: args.enableBgm } : {}),
    ...(args.enableSfx !== undefined ? { enableSfx: args.enableSfx } : {}),
    ...(args.width > 0 ? { width: args.width } : {}),
    ...(args.height > 0 ? { height: args.height } : {}),
    ...(args.fps > 0 ? { fps: args.fps } : {}),
  };

  let plan;
  if (args.fromDir) {
    plan = buildP5TournamentPlanFromDirectory(args.fromDir, overrides);
  } else if (args.ksvxList) {
    const files = args.ksvxList
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    plan = buildP5TournamentPlanFromKsvxFiles(files, overrides);
  } else if (args.tournamentPath) {
    const absJson = path.resolve(args.tournamentPath);
    const rawJson = JSON.parse(fs.readFileSync(absJson, "utf8"));
    plan = buildP5TournamentPlan(rawJson, {
      ...overrides,
      baseDir: path.dirname(absJson),
    });
  } else {
    const presetRaw = loadPresetConfig(args.preset, args.count);
    plan = buildP5TournamentPlan(presetRaw, {
      ...overrides,
      baseDir: VIDEO_ROOT,
    });
  }

  // Optionally inject `--sample-race-video` or `--sample-ksvx` after every heat/final intro if no external race video was wired
  if (args.sampleRaceVideo || args.sampleKsvx) {
    const sampleVideoAbs = args.sampleRaceVideo ? path.resolve(args.sampleRaceVideo) : "";
    const sampleKsvxAbs = args.sampleKsvx ? path.resolve(args.sampleKsvx) : "";
    if (sampleVideoAbs && !fs.existsSync(sampleVideoAbs)) {
      throw new Error(`--sample-race-video file not found: ${sampleVideoAbs}`);
    }
    if (sampleKsvxAbs && !fs.existsSync(sampleKsvxAbs)) {
      throw new Error(`--sample-ksvx file not found: ${sampleKsvxAbs}`);
    }
    const expanded = [];
    for (const ch of plan.chapters) {
      expanded.push(ch);
      const compId = String(ch.compositionId || "");
      const isLaunchIntro =
        ch.kind === "remotion" &&
        (compId.endsWith("TournamentHeatIntro") || compId.endsWith("RaceOpener"));
      if (isLaunchIntro) {
        const nextIdx = plan.chapters.indexOf(ch) + 1;
        const alreadyHasRace =
          plan.chapters[nextIdx] && plan.chapters[nextIdx].kind === "race_video";
        if (!alreadyHasRace) {
          expanded.push({
            id: `${ch.id}-sample-race`,
            kind: "race_video",
            chapterTitle: `${ch.chapterTitle.replace(/ · .*$/, "")} · 比赛实录`,
            videoPath: sampleVideoAbs,
            ...(sampleKsvxAbs ? { ksvxPath: sampleKsvxAbs } : {}),
          });
        }
      }
    }
    plan.chapters = expanded;
  }

  // Auto-match video resolution/fps to first external race video unless explicitly specified
  const firstRaceChapter = plan.chapters.find(
    (c) => c.kind === "race_video" && c.videoPath && fs.existsSync(c.videoPath)
  );
  if (firstRaceChapter && (!args.width || !args.height || !args.fps)) {
    const probed = probeVideoSpec(firstRaceChapter.videoPath);
    const targetW = args.width > 0 ? args.width : probed.width;
    const targetH = args.height > 0 ? args.height : probed.height;
    const targetFps = args.fps > 0 ? args.fps : probed.fps;
    plan.posterProps.video = {
      ...plan.posterProps.video,
      width: targetW,
      height: targetH,
      fps: targetFps,
    };
    plan.chapters.forEach((ch) => {
      if (ch.kind === "remotion" && ch.props?.video) {
        ch.props.video = {
          ...ch.props.video,
          width: targetW,
          height: targetH,
          fps: targetFps,
        };
      }
    });
  }

  // Ensure 2D vector track minimap SVGs exist for EVERY track in the tournament BEFORE bundling!
  for (const trackId of plan.trackIds) {
    ensureP5TrackMinimap(trackId, { style: args.style });
  }

  if (args.emitPlanPath) {
    const absPlan = path.resolve(args.emitPlanPath);
    fs.mkdirSync(path.dirname(absPlan), { recursive: true });
    fs.writeFileSync(absPlan, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    console.log(`[${tag}] Wrote resolved plan -> ${absPlan}`);
  }

  if (args.dryRun) {
    console.log(
      JSON.stringify(
        {
          style: plan.style,
          posterCompositionId: plan.posterCompositionId,
          structureMode: plan.structureMode,
          totalEntrants: plan.totalEntrants,
          groupCount: plan.groupCount,
          finalistCount: plan.finalistCount,
          totalMatches: plan.totalMatches,
          chapters: plan.chapters.map((c) => ({
            id: c.id,
            kind: c.kind,
            compositionId: c.compositionId || null,
            videoPath: c.videoPath || null,
            chapterTitle: c.chapterTitle,
          })),
        },
        null,
        2
      )
    );
    return;
  }

  if (isArena) {
    const allRigSpecs = collectRigSpecsFromTournamentPlan(plan);
    await ensureKartDriverRenders(allRigSpecs);
    assertRigRenderAssetsReady(allRigSpecs);
  }

  const outDir = path.join(VIDEO_ROOT, "out");
  fs.mkdirSync(outDir, { recursive: true });
  const finalMp4Out = path.resolve(
    args.outPath ||
      path.join(outDir, `${filePrefix}-${plan.totalEntrants}car.mp4`)
  );
  const posterOut = path.resolve(
    args.posterOutPath || finalMp4Out.replace(/\.mp4$/i, "") + "-poster.png"
  );
  const chaptersTxtOut = path.resolve(
    args.chaptersOutPath || finalMp4Out.replace(/\.mp4$/i, "") + "-chapters.txt"
  );
  const segmentsDir = path.join(
    path.dirname(finalMp4Out),
    path.basename(finalMp4Out, path.extname(finalMp4Out)) + "-segments"
  );

  const posterCompId =
    plan.posterCompositionId || (isArena ? "ArenaRacePoster" : "P5RacePoster");

  console.log(
    `[${tag}] Structure: ${plan.structureMode} (${plan.totalEntrants} entrants -> ${plan.groupCount} group(s) -> ${plan.finalistCount} finalists, ${plan.totalMatches} match(es), ${plan.chapters.length} chapters)`
  );
  console.log(`[${tag}] Bundling Remotion entry once...`);
  const serveUrl = await bundle({
    entryPoint: path.join(VIDEO_ROOT, "src", "broadcast-entry.ts"),
    publicDir: path.join(VIDEO_ROOT, "public"),
  });

  const { browser, browserExecutable, chromiumOptions, singleProcessFallback } =
    await openRemotionBrowserWithFallback(tag);

  const stitchList = [];

  try {
    if (args.posterOnly || !args.skipPoster) {
      fs.mkdirSync(path.dirname(posterOut), { recursive: true });
      console.log(`[${tag}] Rendering 16:9 Tournament Cover (${posterCompId}) -> ${posterOut}`);
      const posterComp = await selectComposition({
        serveUrl,
        id: posterCompId,
        inputProps: plan.posterProps,
        puppeteerInstance: browser,
        chromiumOptions,
      });
      await renderStill({
        composition: posterComp,
        serveUrl,
        output: posterOut,
        inputProps: plan.posterProps,
        imageFormat: "png",
        puppeteerInstance: browser,
        chromiumOptions,
      });
    }

    if (!args.posterOnly) {
      fs.mkdirSync(segmentsDir, { recursive: true });
      const recordedByKsvx = new Map();
      const remotionChapters = plan.chapters.filter((c) => c.kind === "remotion");
      let renderedIdx = 0;

      for (const ch of plan.chapters) {
        if (ch.kind === "race_video") {
          let resolvedRaceMp4 = ch.videoPath || "";
          if ((!resolvedRaceMp4 || !fs.existsSync(resolvedRaceMp4)) && ch.ksvxPath) {
            const absKsvx = path.resolve(ch.ksvxPath);
            if (!fs.existsSync(absKsvx)) {
              throw new Error(`Missing .ksvx replay file for chapter "${ch.id}": ${absKsvx}`);
            }
            if (recordedByKsvx.has(absKsvx)) {
              resolvedRaceMp4 = recordedByKsvx.get(absKsvx);
            } else {
              resolvedRaceMp4 = path.join(segmentsDir, `${ch.id}-replay.mp4`);
              const targetVideoCfg = plan.posterProps.video;
              console.log(
                `[${tag}] Recording Replay Theater (native 3-2-1-GO! countdown, mode=${args.replayMode}, autoFollow=${args.replayAutoFollow}) for ${ch.id} -> ${path.basename(resolvedRaceMp4)}`
              );
              await recordReplayVideo({
                ksvx: absKsvx,
                out: resolvedRaceMp4,
                noPoster: true,
                mode: args.replayMode || "chase_near",
                autoFollow: args.replayAutoFollow,
                width: targetVideoCfg.width || 1920,
                height: targetVideoCfg.height || 1080,
                fps: targetVideoCfg.fps || 60,
                bitrateMbps: args.bitrateMbps,
                encoder: args.encoder,
                tmpDir: args.tmpDir,
                crf: args.crf,
                preRollSec: args.replayPreRollSec,
                postHoldSec: args.replayPostHoldSec,
                countdown: args.replayCountdownMs > 0,
                countdownMs: args.replayCountdownMs,
              });
              recordedByKsvx.set(absKsvx, resolvedRaceMp4);
            }
            ch.videoPath = resolvedRaceMp4;
          }
          if (!resolvedRaceMp4 || !fs.existsSync(resolvedRaceMp4)) {
            throw new Error(`Missing race video file for chapter "${ch.id}": ${resolvedRaceMp4}`);
          }
          stitchList.push({
            videoPath: resolvedRaceMp4,
            chapterTitle: ch.chapterTitle,
          });
          continue;
        }

        renderedIdx += 1;
        const segMp4 = path.join(segmentsDir, `${ch.id}.mp4`);
        const filterSet = args.onlyCompositions
          ? new Set(
              args.onlyCompositions
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            )
          : null;
        if (filterSet && !filterSet.has(ch.compositionId) && fs.existsSync(segMp4)) {
          console.log(
            `[${tag}] [${renderedIdx}/${remotionChapters.length}] Reusing cached ${ch.id} (${ch.compositionId})`
          );
          stitchList.push({
            videoPath: segMp4,
            chapterTitle: ch.chapterTitle,
          });
          continue;
        }
        const isEvergreenOutro = String(ch.compositionId || "").endsWith("BroadcastOutro");
        const evergreenCachePath = isEvergreenOutro
          ? resolveReusableOutroCachePath(ch.compositionId, ch.props)
          : "";
        if (isEvergreenOutro && !args.refreshOutro && hasValidCachedVideo(evergreenCachePath)) {
          console.log(
            `[${tag}] [${renderedIdx}/${remotionChapters.length}] Reusing evergreen cached ${ch.compositionId} -> ${path.basename(evergreenCachePath)}`
          );
          stitchList.push({
            videoPath: evergreenCachePath,
            chapterTitle: ch.chapterTitle,
          });
          continue;
        }
        const comp = await selectComposition({
          serveUrl,
          id: ch.compositionId,
          inputProps: ch.props,
          puppeteerInstance: browser,
          chromiumOptions,
        });
        console.log(
          `[${tag}] [${renderedIdx}/${remotionChapters.length}] Rendering ${ch.id} (${ch.compositionId}, ${(comp.durationInFrames / comp.fps).toFixed(2)}s) -> ${path.basename(segMp4)}`
        );
        await renderMedia({
          composition: comp,
          serveUrl,
          outputLocation: segMp4,
          inputProps: ch.props,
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
        if (isEvergreenOutro && evergreenCachePath) {
          writeVideoAtomically(segMp4, evergreenCachePath);
        }

        stitchList.push({
          videoPath: segMp4,
          chapterTitle: ch.chapterTitle,
        });
      }
    }
  } finally {
    await browser.close({ silent: true });
  }

  if (!args.posterOnly) {
    const targetVideoCfg = plan.posterProps.video;
    console.log(
      `[${tag}] Stitching ${stitchList.length} segments into unified MP4 (${targetVideoCfg.width}x${targetVideoCfg.height} @ ${targetVideoCfg.fps}fps) -> ${finalMp4Out}`
    );
    const chapterMarkers = concatTournamentSegments({
      segments: stitchList,
      outMp4Path: finalMp4Out,
      width: targetVideoCfg.width,
      height: targetVideoCfg.height,
      fps: targetVideoCfg.fps,
      crf: args.crf,
      bitrateMbps: args.bitrateMbps,
      encoder: args.encoder,
      tmpDir: args.tmpDir,
    });

    const chaptersText =
      chapterMarkers.map((m) => `${m.timestamp} ${m.chapterTitle}`).join("\n") +
      "\n";
    fs.writeFileSync(chaptersTxtOut, chaptersText, "utf8");

    if (!args.keepSegments) {
      fs.rmSync(segmentsDir, { recursive: true, force: true });
    }

    console.log(`\n[${tag} DONE]`);
    console.log(`  Tournament MP4 : ${finalMp4Out}`);
    if (!args.skipPoster) {
      console.log(`  Cover Poster   : ${posterOut}`);
    }
    console.log(`  Chapters Index : ${chaptersTxtOut}`);
  } else {
    console.log(`\n[${tag} POSTER DONE]`);
    console.log(`  Cover Poster   : ${posterOut}`);
  }
}

/**
 * Ensure the evergreen reusable 5.5s Broadcast Outro MP4 (`ArenaBroadcastOutro` or
 * `P5BroadcastOutro`) exists in content-addressed disk cache for `(style, locale, width, height, fps)`.
 * On cache hit, returns immediately in 0ms without bundling Remotion or launching Chromium.
 */
function ensureCanonicalCachedOutroMp4(cachePath, { width, height, fps, crf = 21, bitrateMbps = null, encoder = "auto", tmpDir = "" }) {
  const candidates = resolveVideoEncoderCandidates({ forceEncoder: encoder });
  try {
    const spec = probeVideoStreamSpec(cachePath);
    if (candidates.some((cand) => isSegmentStreamCopyCompatible(spec, { width, height, fps, encoder: cand }))) {
      return;
    }
  } catch {
    // Normalize if probe failed or metadata missing
  }
  const tempRoot = resolveRenderTempRoot(tmpDir);
  const normDir = fs.mkdtempSync(path.join(tempRoot, "rekart-outro-norm-"));
  try {
    const normOut = path.join(normDir, "outro-canonical.mp4");
    encodeSegmentToCanonicalMp4({
      inputPath: cachePath,
      outPath: normOut,
      width,
      height,
      fps,
      bitrateMbps,
      crf,
      encoder,
      hasAudio: true,
      preserveAspectPad: true,
      audioBitrate: "192k",
    });
    writeVideoAtomically(normOut, cachePath);
  } finally {
    fs.rmSync(normDir, { recursive: true, force: true });
  }
}

export async function ensureEvergreenBroadcastOutroMp4({
  style = "arena",
  locale = "zh",
  width = 1920,
  height = 1080,
  fps = 60,
  crf = 21,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
  refreshOutro = false,
} = {}) {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;
  const resolvedStyle = String(style || "arena").trim().toLowerCase() === "p5" ? "p5" : "arena";
  const compositionId = resolvedStyle === "arena" ? "ArenaBroadcastOutro" : "P5BroadcastOutro";
  const outroProps = buildBroadcastOutroProps(
    {},
    {
      style: resolvedStyle,
      locale,
      width,
      height,
      fps,
    }
  );
  const cachePath = resolveReusableOutroCachePath(compositionId, outroProps);
  if (!refreshOutro && hasValidCachedVideo(cachePath)) {
    ensureCanonicalCachedOutroMp4(cachePath, { width, height, fps, crf, bitrateMbps, encoder, tmpDir });
    return {
      cachePath,
      compositionId,
      outroProps,
      fromCache: true,
    };
  }

  if (resolvedStyle === "arena") {
    ensureArenaAudioAssets();
  } else {
    ensureP5AudioAssets();
  }

  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const tempRoot = resolveRenderTempRoot(tmpDir);
  const workDir = fs.mkdtempSync(path.join(tempRoot, "outro-render-"));
  try {
    const serveUrl = await ensureCachedBroadcastBundle();
    const { browser, browserExecutable, chromiumOptions, singleProcessFallback } =
      await openRemotionBrowserWithFallback("ARENA OUTRO");
    try {
      const tmpOutMp4 = path.join(workDir, "outro.mp4");
      const comp = await selectComposition({
        serveUrl,
        id: compositionId,
        inputProps: outroProps,
        puppeteerInstance: browser,
        chromiumOptions,
      });
      await renderMedia({
        composition: comp,
        serveUrl,
        codec: "h264",
        crf,
        pixelFormat: "yuv420p",
        audioCodec: "aac",
        audioBitrate: "192k",
        outputLocation: tmpOutMp4,
        inputProps: outroProps,
        ...(browserExecutable ? { browserExecutable } : {}),
        ...(singleProcessFallback
          ? { puppeteerInstance: browser, concurrency: 1 }
          : { concurrency: "75%" }),
        chromiumOptions,
      });
      const canonicalOutMp4 = path.join(workDir, "outro-canonical.mp4");
      encodeSegmentToCanonicalMp4({
        inputPath: tmpOutMp4,
        outPath: canonicalOutMp4,
        width,
        height,
        fps,
        bitrateMbps,
        crf,
        encoder,
        hasAudio: true,
        preserveAspectPad: true,
        audioBitrate: "192k",
      });
      writeVideoAtomically(canonicalOutMp4, cachePath);
    } finally {
      await browser.close({ silent: true });
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return {
    cachePath,
    compositionId,
    outroProps,
    fromCache: false,
  };
}

/**
 * Ensure the evergreen reusable 4.8s Time Trial Rules Opener MP4 (`ArenaTimeTrialRulesOpener`)
 * exists in content-addressed disk cache for `(locale, width, height, fps)`.
 * On cache hit, returns immediately in ~0ms without launching Remotion/Chromium (`H7` / `A4`).
 */
export async function ensureEvergreenTimeTrialRulesOpenerMp4({
  locale = "zh",
  width = 1280,
  height = 720,
  fps = 60,
  crf = 21,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
  refreshOpener = false,
} = {}) {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;
  const compositionId = "ArenaTimeTrialRulesOpener";
  const rulesProps = buildTimeTrialRulesOpenerProps({
    locale,
    width,
    height,
    fps,
  });
  const cachePath = resolveReusableTimeTrialRulesOpenerCachePath(rulesProps);
  if (!refreshOpener && hasValidCachedVideo(cachePath)) {
    ensureCanonicalCachedOutroMp4(cachePath, {
      width,
      height,
      fps,
      crf,
      bitrateMbps,
      encoder,
      tmpDir,
    });
    return {
      cachePath,
      compositionId,
      rulesProps,
      fromCache: true,
    };
  }

  ensureArenaAudioAssets();
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const tempRoot = resolveRenderTempRoot(tmpDir);
  const workDir = fs.mkdtempSync(path.join(tempRoot, "tt-opener-render-"));
  try {
    const serveUrl = await ensureCachedBroadcastBundle();
    const { browser, browserExecutable, chromiumOptions, singleProcessFallback } =
      await openRemotionBrowserWithFallback("ARENA TT OPENER");
    try {
      const tmpOutMp4 = path.join(workDir, "tt-opener.mp4");
      const comp = await selectComposition({
        serveUrl,
        id: compositionId,
        inputProps: rulesProps,
        puppeteerInstance: browser,
        chromiumOptions,
      });
      await renderMedia({
        composition: comp,
        serveUrl,
        codec: "h264",
        crf,
        pixelFormat: "yuv420p",
        audioCodec: "aac",
        audioBitrate: "192k",
        outputLocation: tmpOutMp4,
        inputProps: rulesProps,
        ...(browserExecutable ? { browserExecutable } : {}),
        ...(singleProcessFallback
          ? { puppeteerInstance: browser, concurrency: 1 }
          : { concurrency: "75%" }),
        chromiumOptions,
      });
      const canonicalOutMp4 = path.join(workDir, "tt-opener-canonical.mp4");
      encodeSegmentToCanonicalMp4({
        inputPath: tmpOutMp4,
        outPath: canonicalOutMp4,
        width,
        height,
        fps,
        bitrateMbps,
        crf,
        encoder,
        hasAudio: true,
        preserveAspectPad: true,
        audioBitrate: "192k",
      });
      writeVideoAtomically(canonicalOutMp4, cachePath);
    } finally {
      await browser.close({ silent: true });
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return {
    cachePath,
    compositionId,
    rulesProps,
    fromCache: false,
  };
}

/**
 * Package a recorded Time Trial replay MP4 with the B+C broadcast sequence:
 *   - 16:9 Official Arena Time Trial Cover Poster (`ArenaTimeTrialPoster` -> `.jpg` + optional `.webp`)
 *   - 2.0s Animated Cover Splash Intro (`ArenaTimeTrialCoverIntro`, matching the cover 1:1)
 *   - Evergreen 4.8s Time Trial Rules Opener (`ArenaTimeTrialRulesOpener`, disk-cached)
 *   - Lossless stream-copy spliced Time Trial Race (`-c:v copy`, 0 re-encoding of gameplay)
 *   - Evergreen 5.5s Official Website Broadcast Outro (`ArenaBroadcastOutro`, disk-cached)
 *
 * Once both evergreen segments are cached for `(width, height, fps, locale)`, packaging renders
 * the cover Still + 2.0s Cover Intro inside ONE shared Chromium session (reusing the cached
 * Remotion bundle & 3D rig PNGs) and splices all 4 chapters via `-c:v copy` (`H7` / `A4`).
 */
export async function packageArenaTimeTrialBroadcast({
  ksvxPath = "",
  ksvxDoc = null,
  raceMp4Path,
  outMp4Path,
  outPosterJpg = "",
  outPosterWebp = "",
  board = "single_tt",
  team = "",
  kartId = "",
  driverId = "",
  officialColorId = null,
  preferredDriver = "",
  preferredPaint = null,
  tasTag = "",
  finishTimeMs = null,
  laps = null,
  decisionStepDtMs = null,
  engineId = "",
  tier = "",
  date = "",
  width = 1280,
  height = 720,
  fps = 60,
  crf = 21,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
  locale = "zh",
  style = "arena",
  coverIntroDurationSec = 2.0,
  includeOpener = true,
  includeCoverIntro = undefined,
  includeRulesOpener = undefined,
  includeOutro = true,
  refreshOpener = false,
  refreshOutro = false,
} = {}) {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;
  if (!raceMp4Path || !fs.existsSync(raceMp4Path)) {
    throw new Error(`packageArenaTimeTrialBroadcast: missing raceMp4Path: ${raceMp4Path}`);
  }
  if (!outMp4Path) {
    throw new Error("packageArenaTimeTrialBroadcast: missing outMp4Path");
  }

  const coverChapterTitle =
    locale === "en"
      ? "Time Trial Cover"
      : locale === "ko"
        ? "타임어택 오프닝 커버"
        : "片头 · 计时赛封面";
  const openerChapterTitle =
    locale === "en"
      ? "Time Trial Rules"
      : locale === "ko"
        ? "타임어택 규칙 안내"
        : "片头 · 计时赛制说明";
  const raceChapterTitle =
    locale === "en"
      ? "Time Trial Run"
      : locale === "ko"
        ? "타임어택 주행"
        : "计时赛实录";
  const outroChapterTitle =
    locale === "en"
      ? "Official Website & How to Join"
      : locale === "ko"
        ? "공식 웹사이트 안내 및 참가 초대"
        : "片尾 · 官网观赛与参赛邀请";

  const resolvedIncludeCoverIntro =
    includeCoverIntro !== undefined ? Boolean(includeCoverIntro) : Boolean(includeOpener);
  const resolvedIncludeRulesOpener =
    includeRulesOpener !== undefined ? Boolean(includeRulesOpener) : Boolean(includeOpener);

  const wantsPoster = Boolean(outPosterJpg || outPosterWebp);
  const ksvxSource = ksvxDoc || (ksvxPath && fs.existsSync(ksvxPath) ? ksvxPath : null);
  const wantsCoverIntro = Boolean(resolvedIncludeCoverIntro && ksvxSource);
  let posterProps = null;
  let coverIntroMp4Path = "";
  let workDir = "";

  try {
    if ((wantsPoster || wantsCoverIntro) && ksvxSource) {
      if (wantsCoverIntro) {
        ensureArenaAudioAssets();
      }
      posterProps = buildTimeTrialBroadcastPropsFromKsvx(ksvxSource, {
        board,
        team,
        kartId,
        driverId,
        officialColorId,
        preferredDriver,
        preferredPaint,
        tasTag,
        finishTimeMs,
        laps,
        decisionStepDtMs,
        engineId,
        tier,
        date,
        coverIntroDurationSec,
        locale,
        width,
        height,
        fps,
      });
      const minimapRel = ensureP5TrackMinimap(posterProps.track.id, { style: "arena" });
      posterProps.track.minimapSrc = posterProps.track.minimapSrc || minimapRel;
      const rigSpecs = collectRigSpecsFromOpenerProps(posterProps);
      await ensureKartDriverRenders(rigSpecs);
      assertRigRenderAssetsReady(rigSpecs);

      const serveUrl = await ensureCachedBroadcastBundle({
        requiredPublicRelPaths: [
          posterProps.track.minimapSrc,
          posterProps.racer?.rigImageSrc,
        ],
      });
      const tempRoot = resolveRenderTempRoot(tmpDir, {
        fallbackDir: path.dirname(path.resolve(outMp4Path)),
      });
      workDir = fs.mkdtempSync(path.join(tempRoot, "arena-tt-bcast-"));
      const { browser, browserExecutable, chromiumOptions, singleProcessFallback } =
        await openRemotionBrowserWithFallback("ARENA TT COVER");
      const posterPng = path.join(workDir, "poster.png");
      const coverRawMp4 = path.join(workDir, "cover-intro.raw.mp4");
      const coverCanonicalMp4 = path.join(workDir, "cover-intro.mp4");
      try {
        if (wantsPoster) {
          const posterComp = await selectComposition({
            serveUrl,
            id: "ArenaTimeTrialPoster",
            inputProps: posterProps,
            puppeteerInstance: browser,
            chromiumOptions,
          });
          await renderStill({
            composition: posterComp,
            serveUrl,
            output: posterPng,
            inputProps: posterProps,
            imageFormat: "png",
            puppeteerInstance: browser,
            chromiumOptions,
          });
        }

        if (wantsCoverIntro) {
          const coverComp = await selectComposition({
            serveUrl,
            id: "ArenaTimeTrialCoverIntro",
            inputProps: posterProps,
            puppeteerInstance: browser,
            chromiumOptions,
          });
          await renderMedia({
            composition: coverComp,
            serveUrl,
            codec: "h264",
            crf,
            pixelFormat: "yuv420p",
            audioCodec: "aac",
            audioBitrate: "192k",
            imageFormat: "jpeg",
            jpegQuality: 90,
            outputLocation: coverRawMp4,
            inputProps: posterProps,
            ...(browserExecutable ? { browserExecutable } : {}),
            ...(singleProcessFallback
              ? { puppeteerInstance: browser, concurrency: 1 }
              : { concurrency: "75%" }),
            chromiumOptions,
          });
        }
      } finally {
        await browser.close({ silent: true });
      }

      if (wantsPoster) {
        convertPosterPngToOutputs(posterPng, outPosterJpg, outPosterWebp, resolveBin("ffmpeg"));
      }
      if (wantsCoverIntro) {
        encodeSegmentToCanonicalMp4({
          inputPath: coverRawMp4,
          outPath: coverCanonicalMp4,
          width,
          height,
          fps,
          bitrateMbps,
          crf,
          encoder,
          hasAudio: true,
          preserveAspectPad: true,
          audioBitrate: "192k",
        });
        coverIntroMp4Path = coverCanonicalMp4;
      }
    }

    let opener = null;
    if (resolvedIncludeRulesOpener) {
      opener = await ensureEvergreenTimeTrialRulesOpenerMp4({
        locale,
        width,
        height,
        fps,
        crf,
        bitrateMbps,
        encoder,
        tmpDir,
        refreshOpener,
      });
    }

    let outro = null;
    if (includeOutro) {
      outro = await ensureEvergreenBroadcastOutroMp4({
        style,
        locale,
        width,
        height,
        fps,
        crf,
        bitrateMbps,
        encoder,
        tmpDir,
        refreshOutro,
      });
    }

    const segments = [];
    if (coverIntroMp4Path) {
      segments.push({ videoPath: coverIntroMp4Path, chapterTitle: coverChapterTitle });
    }
    if (opener) {
      segments.push({ videoPath: opener.cachePath, chapterTitle: openerChapterTitle });
    }
    segments.push({ videoPath: raceMp4Path, chapterTitle: raceChapterTitle });
    if (outro) {
      segments.push({ videoPath: outro.cachePath, chapterTitle: outroChapterTitle });
    }

    const chapters = concatTournamentSegments({
      segments,
      outMp4Path,
      width,
      height,
      fps,
      crf,
      bitrateMbps,
      encoder,
      tmpDir,
    });

    return {
      ok: true,
      outMp4Path: path.resolve(outMp4Path),
      outPosterJpg: outPosterJpg && fs.existsSync(outPosterJpg) ? path.resolve(outPosterJpg) : "",
      outPosterWebp: outPosterWebp && fs.existsSync(outPosterWebp) ? path.resolve(outPosterWebp) : "",
      coverIntroIncluded: Boolean(coverIntroMp4Path),
      openerMp4Path: opener ? opener.cachePath : "",
      outroMp4Path: outro ? outro.cachePath : "",
      fromOpenerCache: Boolean(opener && opener.fromCache),
      fromOutroCache: Boolean(outro && outro.fromCache),
      includeOpener: Boolean(includeOpener),
      includeCoverIntro: Boolean(coverIntroMp4Path),
      includeRulesOpener: Boolean(opener),
      includeOutro: Boolean(includeOutro),
      posterProps,
      chapters,
    };
  } finally {
    if (workDir) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Package BOTH battle replay variants (`primary`: chase_near + autoFollow, and
 * `champion_chase`: fixed chase_near champion POV) into complete Arena broadcast
 * MP4s (`[01-opener + race + 03-podium + 04-outro]`) plus 16:9 cover poster (`.jpg` + `.webp`),
 * rendering Remotion opener, podium, cover poster ONCE and reusing the evergreen cached outro (`H7 Single truth`).
 */
export async function packageArenaBattleBroadcast({
  ksvxPath,
  primaryRaceMp4,
  championRaceMp4,
  outPrimaryMp4,
  outChampionMp4,
  outPosterJpg = "",
  outPosterWebp = "",
  width = 1920,
  height = 1080,
  fps = 60,
  crf = 21,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
  date = "",
  locale = "zh",
  includeOutro = true,
  refreshOutro = false,
} = {}) {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;
  if (!ksvxPath || !fs.existsSync(ksvxPath)) {
    throw new Error(`packageArenaBattleBroadcast: missing ksvxPath: ${ksvxPath}`);
  }
  if (!primaryRaceMp4 || !fs.existsSync(primaryRaceMp4)) {
    throw new Error(`packageArenaBattleBroadcast: missing primaryRaceMp4: ${primaryRaceMp4}`);
  }

  ensureArenaAudioAssets();
  const plan = buildP5TournamentPlanFromKsvxFiles([ksvxPath], {
    style: "arena",
    locale,
    includeOutro,
    width,
    height,
    fps,
    ...(date ? { date } : {}),
  });

  for (const trackId of plan.trackIds) {
    ensureP5TrackMinimap(trackId, { style: "arena" });
  }

  const allRigSpecs = collectRigSpecsFromTournamentPlan(plan);
  await ensureKartDriverRenders(allRigSpecs);
  assertRigRenderAssetsReady(allRigSpecs);

  const workParent = resolveRenderTempRoot(tmpDir, {
    fallbackDir: path.dirname(path.resolve(outPrimaryMp4)),
  });
  const workDir = fs.mkdtempSync(path.join(workParent, "arena-bcast-"));
  const ffmpegBin = resolveBin("ffmpeg");
  try {
    const serveUrl = await ensureCachedBroadcastBundle({
      requiredPublicRelPaths: [
        ...plan.trackIds.map((tid) => `minimaps/arena/${tid}.svg`),
        ...allRigSpecs.map((s) => s.rigImageSrc),
      ],
    });
    const { browser, browserExecutable, chromiumOptions, singleProcessFallback } =
      await openRemotionBrowserWithFallback("ARENA BROADCAST");

    const renderedRemotionById = new Map();
    const posterPng = path.join(workDir, "poster.png");
    try {
      if (outPosterJpg || outPosterWebp) {
        const posterCompId = plan.posterCompositionId || "ArenaRacePoster";
        const posterComp = await selectComposition({
          serveUrl,
          id: posterCompId,
          inputProps: plan.posterProps,
          puppeteerInstance: browser,
          chromiumOptions,
        });
        await renderStill({
          composition: posterComp,
          serveUrl,
          output: posterPng,
          inputProps: plan.posterProps,
          imageFormat: "png",
          puppeteerInstance: browser,
          chromiumOptions,
        });
      }

      for (const ch of plan.chapters) {
        if (ch.kind !== "remotion") continue;
        const isEvergreenOutro = String(ch.compositionId || "").endsWith("BroadcastOutro");
        const evergreenCachePath = isEvergreenOutro
          ? resolveReusableOutroCachePath(ch.compositionId, ch.props)
          : "";
        if (isEvergreenOutro && !refreshOutro && hasValidCachedVideo(evergreenCachePath)) {
          ensureCanonicalCachedOutroMp4(evergreenCachePath, {
            width,
            height,
            fps,
            crf,
            bitrateMbps,
            encoder,
            tmpDir,
          });
          renderedRemotionById.set(ch.id, {
            videoPath: evergreenCachePath,
            chapterTitle: ch.chapterTitle,
          });
          continue;
        }
        const segRawMp4 = path.join(workDir, `${ch.id}.raw.mp4`);
        const segMp4 = path.join(workDir, `${ch.id}.mp4`);
        const comp = await selectComposition({
          serveUrl,
          id: ch.compositionId,
          inputProps: ch.props,
          puppeteerInstance: browser,
          chromiumOptions,
        });
        await renderMedia({
          composition: comp,
          serveUrl,
          codec: "h264",
          crf,
          pixelFormat: "yuv420p",
          audioCodec: "aac",
          audioBitrate: "192k",
          outputLocation: segRawMp4,
          inputProps: ch.props,
          ...(browserExecutable ? { browserExecutable } : {}),
          ...(singleProcessFallback
            ? { puppeteerInstance: browser, concurrency: 1 }
            : { concurrency: "75%" }),
          chromiumOptions,
        });
        encodeSegmentToCanonicalMp4({
          inputPath: segRawMp4,
          outPath: segMp4,
          width,
          height,
          fps,
          bitrateMbps,
          crf,
          encoder,
          hasAudio: true,
          preserveAspectPad: true,
          audioBitrate: "192k",
        });
        if (isEvergreenOutro && evergreenCachePath) {
          writeVideoAtomically(segMp4, evergreenCachePath);
        }
        renderedRemotionById.set(ch.id, { videoPath: segMp4, chapterTitle: ch.chapterTitle });
      }
    } finally {
      await browser.close({ silent: true });
    }

    convertPosterPngToOutputs(posterPng, outPosterJpg, outPosterWebp, ffmpegBin);

    const buildSegmentsForRace = (raceMp4Path) => {
      const segs = [];
      let insertedRace = false;
      for (const ch of plan.chapters) {
        if (ch.kind === "remotion") {
          const rendered = renderedRemotionById.get(ch.id);
          if (rendered) segs.push(rendered);
          if (!insertedRace && ch.compositionId && ch.compositionId.endsWith("RaceOpener")) {
            const hasExplicitRace = plan.chapters.some((c) => c.kind === "race_video");
            if (!hasExplicitRace) {
              segs.push({ videoPath: raceMp4Path, chapterTitle: "正赛实录" });
              insertedRace = true;
            }
          }
        } else if (ch.kind === "race_video" && !insertedRace) {
          segs.push({ videoPath: raceMp4Path, chapterTitle: ch.chapterTitle || "正赛实录" });
          insertedRace = true;
        }
      }
      if (!insertedRace) {
        segs.push({ videoPath: raceMp4Path, chapterTitle: "正赛实录" });
      }
      return segs;
    };

    const chaptersPrimary = concatTournamentSegments({
      segments: buildSegmentsForRace(primaryRaceMp4),
      outMp4Path: outPrimaryMp4,
      width,
      height,
      fps,
      crf,
      bitrateMbps,
      encoder,
      tmpDir,
    });

    let chaptersChampion = [];
    if (championRaceMp4 && outChampionMp4 && fs.existsSync(championRaceMp4)) {
      chaptersChampion = concatTournamentSegments({
        segments: buildSegmentsForRace(championRaceMp4),
        outMp4Path: outChampionMp4,
        width,
        height,
        fps,
        crf,
        bitrateMbps,
        encoder,
        tmpDir,
      });
    }

    return {
      ok: true,
      includeOutro: Boolean(includeOutro),
      outPrimaryMp4: path.resolve(outPrimaryMp4),
      outChampionMp4: outChampionMp4 ? path.resolve(outChampionMp4) : "",
      outPosterJpg: outPosterJpg && fs.existsSync(outPosterJpg) ? path.resolve(outPosterJpg) : "",
      outPosterWebp: outPosterWebp && fs.existsSync(outPosterWebp) ? path.resolve(outPosterWebp) : "",
      chaptersPrimary,
      chaptersChampion,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runTournamentCli(process.argv.slice(2), { defaultStyle: "p5" }).catch((err) => {
    console.error("[P5 TOURNAMENT ERROR]", err);
    process.exit(1);
  });
}
