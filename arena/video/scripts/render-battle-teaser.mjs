#!/usr/bin/env node
/*
 * ReKart Arena — Battle Cold-Open Teaser Renderer & Packager.
 *
 * Produces a punchy, spoiler-free cold-open teaser MP4 (~10-14 s, 3 curated clips)
 * for an Arena multi-car battle replay (`.ksvx[.gz]`):
 *   1. Loads the `.ksvx` ONCE in the real WebClient Replay Theater (`recordReplayTeaserClips`)
 *      so teaser clip selection (`rp.getTeaserPlan`) shares the single-truth
 *      `replay-storyline.ts` analyzer + real `worldGraph` centerline + real white-box
 *      kart collisions (`H7`), enforcing the hard 10-second anti-spoiler finish blackout.
 *   2. Records each curated clip using the LIVE Replay Theater Smart Director
 *      (`cameraMode: "auto"`) with Auto-Follow OFF (`autoFollow: false`) and `povIndex`
 *      explicitly locked to the planner's chosen contender.
 *   3. Packages the clips into a canonical stream-copy-compatible cold-open MP4
 *      (16:9 H.264 High + 48 kHz stereo AAC + `+faststart` + `rekart_enc=...` tag)
 *      with crisp flash-cut transitions (`xfade`), Arena transition whoosh SFX,
 *      and a subtle telemetry BGM bed — ready both for standalone review and for
 *      future zero-reencode `00-teaser` splicing ahead of `01-opener` in
 *      `packageArenaBattleBroadcast`.
 *
 * Usage:
 *   node arena/video/scripts/render-battle-teaser.mjs \
 *     --ksvx <battle.ksvx[.gz]> --out <teaser.mp4> \
 *     [--clips 3] [--finish-blackout-ms 10000] [--transition fadewhite] \
 *     [--width 1920] [--height 1080] [--fps 60] [--bitrate 12] \
 *     [--no-bgm] [--no-sfx] [--keep-clips-dir <dir>] [--url <http://...>] [--json]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  recordReplayTeaserClips,
  verifyMasteredVideoGates,
} from "../../../WebClient/scripts/record-replay-video.mjs";
import {
  buildVideoEncodeArgs,
  formatEncoderCommentTag,
  normalizeVideoEncoderPreference,
  probeVideoStreamSpec,
  resolveEffectiveBitrateMbps,
  resolveMediaBin,
  resolveRenderTempRoot,
  resolveVideoEncoderCandidates,
} from "../../replays/video-pipeline.mjs";
import { ensureArenaAudioAssets } from "./generate-arena-audio.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ARENA_AUDIO_DIR = path.resolve(__dirname, "..", "public", "audio", "arena");

export const TEASER_TRANSITIONS = Object.freeze([
  "fadewhite",
  "fadeblack",
  "wipeleft",
  "slideleft",
  "dissolve",
  "fade",
]);

export const TEASER_RENDER_DEFAULTS = Object.freeze({
  ksvx: "",
  out: "",
  manifestOut: "",
  keepClipsDir: "",
  width: 1920,
  height: 1080,
  fps: 60,
  bitrateMbps: null,
  crf: 18,
  encoder: "auto",
  tmpDir: "",
  url: "",
  browserPath: "",
  headless: true,
  hideTeaserHud: true,
  clipCount: 3,
  minClipDurationMs: 3800,
  defaultClipDurationMs: 4500,
  maxClipDurationMs: 5800,
  finishBlackoutMs: 10000,
  startBlackoutMs: 1500,
  minSeparationMs: 5200,
  sortBy: "chronological",
  transition: "fadeblack",
  transitionSec: 0.14,
  fadeInSec: 0.14,
  fadeOutSec: 0.28,
  includeSfx: false,
  sfxGain: 0.35,
  includeBgm: false,
  bgmGain: 0.11,
  json: false,
});

export function normalizeTeaserTransition(raw, fallback = "fadeblack") {
  const key = String(raw ?? "").trim().toLowerCase();
  if (!key) return fallback;
  if (TEASER_TRANSITIONS.includes(key)) return key;
  throw new Error(
    `Unknown teaser transition "${raw}" (expected ${TEASER_TRANSITIONS.join(" | ")})`,
  );
}

export function parseTeaserCliArgs(argv) {
  const cfg = { ...TEASER_RENDER_DEFAULTS };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--ksvx" && i + 1 < argv.length) cfg.ksvx = path.resolve(argv[++i]);
    else if (a === "--out" && i + 1 < argv.length) cfg.out = path.resolve(argv[++i]);
    else if (a === "--manifest" && i + 1 < argv.length) cfg.manifestOut = path.resolve(argv[++i]);
    else if (a === "--keep-clips-dir" && i + 1 < argv.length) cfg.keepClipsDir = path.resolve(argv[++i]);
    else if (a === "--clips" && i + 1 < argv.length) {
      cfg.clipCount = Math.max(1, Math.min(6, Math.floor(Number(argv[++i]) || 3)));
    } else if (a === "--finish-blackout-ms" && i + 1 < argv.length) {
      cfg.finishBlackoutMs = Math.max(0, Math.round(Number(argv[++i]) || 10000));
    } else if (a === "--start-blackout-ms" && i + 1 < argv.length) {
      cfg.startBlackoutMs = Math.max(0, Math.round(Number(argv[++i]) || 1500));
    } else if (a === "--min-separation-ms" && i + 1 < argv.length) {
      cfg.minSeparationMs = Math.max(1000, Math.round(Number(argv[++i]) || 8000));
    } else if (a === "--clip-ms" && i + 1 < argv.length) {
      cfg.defaultClipDurationMs = Math.max(2000, Math.min(8000, Math.round(Number(argv[++i]) || 3900)));
    } else if (a === "--sort-by" && i + 1 < argv.length) {
      const s = String(argv[++i]).trim().toLowerCase();
      cfg.sortBy = s === "score" ? "score" : "chronological";
    } else if (a === "--transition" && i + 1 < argv.length) {
      cfg.transition = normalizeTeaserTransition(argv[++i]);
    } else if (a === "--transition-sec" && i + 1 < argv.length) {
      cfg.transitionSec = Math.max(0.04, Math.min(0.5, Number(argv[++i]) || 0.16));
    } else if (a === "--width" && i + 1 < argv.length) {
      cfg.width = Math.max(320, Math.round(Number(argv[++i]) || 1920));
    } else if (a === "--height" && i + 1 < argv.length) {
      cfg.height = Math.max(180, Math.round(Number(argv[++i]) || 1080));
    } else if (a === "--fps" && i + 1 < argv.length) {
      cfg.fps = Math.max(15, Math.min(60, Math.round(Number(argv[++i]) || 60)));
    } else if (a === "--bitrate" && i + 1 < argv.length) {
      cfg.bitrateMbps = Math.max(1, Number(argv[++i]) || 12);
    } else if (a === "--crf" && i + 1 < argv.length) {
      cfg.crf = Math.max(10, Math.min(35, Math.round(Number(argv[++i]) || 18)));
    } else if (a === "--encoder" && i + 1 < argv.length) {
      cfg.encoder = normalizeVideoEncoderPreference(argv[++i]);
    } else if (a === "--tmp-dir" && i + 1 < argv.length) {
      cfg.tmpDir = path.resolve(argv[++i]);
    } else if (a === "--url" && i + 1 < argv.length) {
      cfg.url = argv[++i];
    } else if (a === "--browser-path" && i + 1 < argv.length) {
      cfg.browserPath = argv[++i];
    } else if (a === "--headed") cfg.headless = false;
    else if (a === "--headless") cfg.headless = true;
    else if (a === "--show-hud") cfg.hideTeaserHud = false;
    else if (a === "--hide-hud") cfg.hideTeaserHud = true;
    else if (a === "--sfx") cfg.includeSfx = true;
    else if (a === "--no-sfx") cfg.includeSfx = false;
    else if (a === "--bgm") cfg.includeBgm = true;
    else if (a === "--no-bgm") cfg.includeBgm = false;
    else if (a === "--sfx-gain" && i + 1 < argv.length) {
      cfg.sfxGain = Math.max(0, Math.min(1.5, Number(argv[++i]) || 0));
    } else if (a === "--bgm-gain" && i + 1 < argv.length) {
      cfg.bgmGain = Math.max(0, Math.min(1.0, Number(argv[++i]) || 0));
    } else if (a === "--json") cfg.json = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: node arena/video/scripts/render-battle-teaser.mjs --ksvx <battle.ksvx[.gz]> --out <teaser.mp4> [options]",
          "  --clips <1..6>                 Target teaser clip count (default: 3)",
          "  --finish-blackout-ms <ms>      Hard anti-spoiler blackout before winner finish (default: 10000)",
          "  --clip-ms <ms>                 Target duration per clip (default: 3900)",
          "  --transition <name>            fadewhite|fadeblack|wipeleft|slideleft|dissolve|fade (default: fadewhite)",
          "  --transition-sec <sec>         Cut transition duration in seconds (default: 0.16)",
          "  --width <px> --height <px> --fps <n> --bitrate <Mbps> --crf <n> --encoder auto|videotoolbox|libx264",
          "  --no-sfx --no-bgm --show-hud --keep-clips-dir <dir> --manifest <path.json> --url <http://...> --json",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a} (see --help)`);
    }
  }
  if (!cfg.ksvx || !cfg.out) {
    throw new Error("Both --ksvx <path> and --out <teaser.mp4> are required (see --help)");
  }
  if (!cfg.manifestOut) {
    const ext = path.extname(cfg.out);
    cfg.manifestOut = `${cfg.out.slice(0, cfg.out.length - ext.length)}.teaser.json`;
  }
  return cfg;
}

/**
 * Build deterministic FFmpeg filter_complex graph for stitching `clipSpecs`
 * into a cold-open teaser with crisp `xfade` video transitions, `acrossfade`
 * audio joins, transition whoosh SFX punches, and optional subtle BGM bed.
 */
export function buildTeaserFilterGraph({
  clipSpecs,
  width,
  height,
  fps,
  transition = "fadewhite",
  transitionSec = 0.16,
  fadeInSec = 0.16,
  fadeOutSec = 0.32,
  sfxInputIndex = -1,
  sfxGain = 0.42,
  bgmInputIndex = -1,
  bgmGain = 0.11,
}) {
  if (!Array.isArray(clipSpecs) || clipSpecs.length === 0) {
    throw new Error("buildTeaserFilterGraph requires at least 1 clip");
  }
  const n = clipSpecs.length;
  const durations = clipSpecs.map((s) => Math.max(0.4, Number(s.durationSec) || 0));
  const minDur = Math.min(...durations);
  const safeTrans = n > 1 ? Math.max(0.04, Math.min(Number(transitionSec) || 0.16, minDur * 0.3)) : 0;

  const safeFps = Math.max(15, Math.min(120, Math.round(Number(fps) || 60)));
  const videoTb = safeFps * 256;
  const filters = [];
  for (let i = 0; i < n; i += 1) {
    filters.push(
      `[${i}:v]scale=${width}:${height}:flags=lanczos:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p,setpts=PTS-STARTPTS,fps=${safeFps},settb=1/${videoTb}[v${i}]`,
    );
    if (clipSpecs[i].hasAudio) {
      filters.push(
        `[${i}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`,
      );
    } else {
      filters.push(
        `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${durations[i].toFixed(4)},asetpts=PTS-STARTPTS[a${i}]`,
      );
    }
  }

  const cutOffsetsSec = [];
  let runningDur = durations[0];
  let curV = "v0";
  let curA = "a0";
  for (let i = 1; i < n; i += 1) {
    const offset = Math.max(0.05, runningDur - safeTrans);
    cutOffsetsSec.push(Number(offset.toFixed(4)));
    const nextV = `vx${i}`;
    const nextA = `ax${i}`;
    filters.push(
      `[${curV}][v${i}]xfade=transition=${transition}:duration=${safeTrans.toFixed(4)}:offset=${offset.toFixed(4)},fps=${safeFps},settb=1/${videoTb}[${nextV}]`,
    );
    filters.push(
      `[${curA}][a${i}]acrossfade=d=${safeTrans.toFixed(4)}:c1=tri:c2=tri[${nextA}]`,
    );
    curV = nextV;
    curA = nextA;
    runningDur = offset + durations[i];
  }

  const totalDurSec = Math.max(0.5, runningDur);
  const safeFadeIn = Math.min(Math.max(0, Number(fadeInSec) || 0), totalDurSec * 0.2);
  const safeFadeOut = Math.min(Math.max(0, Number(fadeOutSec) || 0), totalDurSec * 0.25);
  const fadeOutStart = Math.max(0, totalDurSec - safeFadeOut);

  const vFinalParts = [];
  if (safeFadeIn > 0.01) {
    vFinalParts.push(`fade=t=in:st=0:d=${safeFadeIn.toFixed(4)}`);
  }
  if (safeFadeOut > 0.01) {
    vFinalParts.push(`fade=t=out:st=${fadeOutStart.toFixed(4)}:d=${safeFadeOut.toFixed(4)}`);
  }
  vFinalParts.push("format=yuv420p");
  filters.push(`[${curV}]${vFinalParts.join(",")}[vout]`);

  const aFadeParts = [];
  if (safeFadeIn > 0.01) {
    aFadeParts.push(`afade=t=in:st=0:d=${Math.min(0.1, safeFadeIn).toFixed(4)}`);
  }
  if (safeFadeOut > 0.01) {
    aFadeParts.push(`afade=t=out:st=${fadeOutStart.toFixed(4)}:d=${safeFadeOut.toFixed(4)}`);
  }
  filters.push(
    aFadeParts.length > 0
      ? `[${curA}]${aFadeParts.join(",")}[amain]`
      : `[${curA}]anull[amain]`,
  );

  const mixInputs = ["[amain]"];
  if (sfxInputIndex >= 0 && cutOffsetsSec.length > 0 && Number(sfxGain) > 0.001) {
    const sfxSplitLabels = cutOffsetsSec.map((_, idx) => `[sfx_src_${idx}]`);
    if (cutOffsetsSec.length === 1) {
      filters.push(`[${sfxInputIndex}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo${sfxSplitLabels[0]}`);
    } else {
      filters.push(
        `[${sfxInputIndex}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,asplit=${cutOffsetsSec.length}${sfxSplitLabels.join("")}`,
      );
    }
    for (let idx = 0; idx < cutOffsetsSec.length; idx += 1) {
      const hitSec = Math.max(0, cutOffsetsSec[idx] - 0.05);
      const delayMs = Math.round(hitSec * 1000);
      filters.push(
        `${sfxSplitLabels[idx]}volume=${Number(sfxGain).toFixed(3)},adelay=${delayMs}|${delayMs}[sfx_d_${idx}]`,
      );
      mixInputs.push(`[sfx_d_${idx}]`);
    }
  }

  if (bgmInputIndex >= 0 && Number(bgmGain) > 0.001) {
    const bgmFadeOutStart = Math.max(0, totalDurSec - Math.max(0.35, safeFadeOut));
    filters.push(
      `[${bgmInputIndex}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${totalDurSec.toFixed(4)},asetpts=PTS-STARTPTS,volume=${Number(bgmGain).toFixed(3)},afade=t=in:st=0:d=0.18,afade=t=out:st=${bgmFadeOutStart.toFixed(4)}:d=${Math.max(0.35, safeFadeOut).toFixed(4)}[abgm]`,
    );
    mixInputs.push("[abgm]");
  }

  const durStr = totalDurSec.toFixed(4);
  if (mixInputs.length === 1) {
    filters.push(
      `[amain]apad=whole_dur=${durStr},atrim=0:${durStr}[aout]`,
    );
  } else {
    filters.push(
      `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,apad=whole_dur=${durStr},atrim=0:${durStr}[aout]`,
    );
  }

  return {
    filterComplex: filters.join(";"),
    cutOffsetsSec,
    totalDurationSec: Number(totalDurSec.toFixed(4)),
    transitionSec: Number(safeTrans.toFixed(4)),
  };
}

/**
 * Package already-recorded clip MP4 files into a canonical Arena cold-open
 * teaser MP4 (stream-copy-compatible with `packageArenaBattleBroadcast`).
 */
export function packageArenaBattleTeaser({
  clipPaths,
  outMp4Path,
  width = 1920,
  height = 1080,
  fps = 60,
  bitrateMbps = null,
  crf = 18,
  encoder = "auto",
  transition = "fadewhite",
  transitionSec = 0.16,
  fadeInSec = 0.16,
  fadeOutSec = 0.32,
  includeSfx = true,
  sfxGain = 0.42,
  includeBgm = true,
  bgmGain = 0.11,
} = {}) {
  if (!Array.isArray(clipPaths) || clipPaths.length === 0) {
    throw new Error("packageArenaBattleTeaser requires at least one clip path");
  }
  if (!outMp4Path) {
    throw new Error("packageArenaBattleTeaser requires outMp4Path");
  }
  const resolvedClips = clipPaths.map((p) => {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) {
      throw new Error(`packageArenaBattleTeaser: clip not found: ${abs}`);
    }
    return abs;
  });

  const clipSpecs = resolvedClips.map((p) => probeVideoStreamSpec(p));
  let sfxPath = "";
  let bgmPath = "";
  if (includeSfx || includeBgm) {
    ensureArenaAudioAssets(ARENA_AUDIO_DIR);
    if (includeSfx) {
      const cand = path.join(ARENA_AUDIO_DIR, "sfx-transition.wav");
      if (fs.existsSync(cand)) sfxPath = cand;
    }
    if (includeBgm) {
      const cand = path.join(ARENA_AUDIO_DIR, "arena-telemetry-bgm.wav");
      if (fs.existsSync(cand)) bgmPath = cand;
    }
  }

  const inputArgs = [];
  for (const p of resolvedClips) {
    inputArgs.push("-i", p);
  }
  let nextInputIdx = resolvedClips.length;
  let sfxInputIndex = -1;
  let bgmInputIndex = -1;
  if (sfxPath && resolvedClips.length > 1) {
    sfxInputIndex = nextInputIdx++;
    inputArgs.push("-i", sfxPath);
  }
  if (bgmPath) {
    bgmInputIndex = nextInputIdx++;
    inputArgs.push("-stream_loop", "-1", "-i", bgmPath);
  }

  const graph = buildTeaserFilterGraph({
    clipSpecs,
    width,
    height,
    fps,
    transition: normalizeTeaserTransition(transition),
    transitionSec,
    fadeInSec,
    fadeOutSec,
    sfxInputIndex,
    sfxGain,
    bgmInputIndex,
    bgmGain,
  });

  const ffmpegBin = resolveMediaBin("ffmpeg");
  const candidates = resolveVideoEncoderCandidates({ forceEncoder: encoder });
  const effectiveBitrateMbps = resolveEffectiveBitrateMbps({ width, height, bitrateMbps });
  const audioBitrate = Math.round(Number(width) || 1920) >= 1920 ? "192k" : "128k";
  fs.mkdirSync(path.dirname(path.resolve(outMp4Path)), { recursive: true });

  const errors = [];
  let chosenEncoder = "";
  for (const candEnc of candidates) {
    const vArgs = buildVideoEncodeArgs(candEnc, {
      width,
      height,
      fps,
      bitrateMbps: effectiveBitrateMbps,
      crf,
    });
    const args = [
      "-y",
      "-hide_banner",
      "-loglevel", "error",
      ...inputArgs,
      "-filter_complex", graph.filterComplex,
      "-map", "[vout]",
      "-map", "[aout]",
      ...vArgs,
      "-c:a", "aac",
      "-b:a", audioBitrate,
      "-ar", "48000",
      "-ac", "2",
      "-pix_fmt", "yuv420p",
      "-color_range", "tv",
      "-colorspace", "bt709",
      "-color_primaries", "bt709",
      "-color_trc", "bt709",
      "-metadata", `comment=${formatEncoderCommentTag(candEnc)}`,
      "-movflags", "+faststart",
      "-shortest",
      "-t", graph.totalDurationSec.toFixed(4),
      path.resolve(outMp4Path),
    ];
    const res = spawnSync(ffmpegBin, args, { encoding: "utf8", timeout: 300_000 });
    if (res.status === 0 && fs.existsSync(outMp4Path) && fs.statSync(outMp4Path).size > 0) {
      chosenEncoder = candEnc;
      break;
    }
    errors.push(`${candEnc}: ${String(res.stderr || "unknown error").trim().slice(0, 260)}`);
  }
  if (!chosenEncoder) {
    throw new Error(`packageArenaBattleTeaser: ffmpeg encode failed (${errors.join(" | ")})`);
  }

  const gates = verifyMasteredVideoGates(outMp4Path, {
    expectedWidth: width,
    expectedHeight: height,
    expectedFps: fps,
    maxAvDeltaMs: 80,
  });
  if (!gates.ok) {
    throw new Error(`Teaser MP4 failed acceptance gates: ${gates.errors.join("; ")}`);
  }

  return {
    ok: true,
    outMp4Path: path.resolve(outMp4Path),
    encoder: chosenEncoder,
    transition: normalizeTeaserTransition(transition),
    transitionSec: graph.transitionSec,
    cutOffsetsSec: graph.cutOffsetsSec,
    expectedDurationSec: graph.totalDurationSec,
    usedSfx: sfxInputIndex >= 0,
    usedBgm: bgmInputIndex >= 0,
    gates,
  };
}

/**
 * End-to-end Battle Cold-Open Teaser pipeline:
 *   1. Single-session Smart Director clip recording (`recordReplayTeaserClips`)
 *   2. Canonical cold-open packaging (`packageArenaBattleTeaser`)
 *   3. Sidecar JSON manifest write
 */
export async function renderArenaBattleTeaser(inputCfg) {
  const cfg = { ...TEASER_RENDER_DEFAULTS, ...(inputCfg || {}) };
  if (!cfg.ksvx || !cfg.out) {
    throw new Error("renderArenaBattleTeaser requires ksvx and out");
  }
  const tStart = Date.now();
  const tempRoot = resolveRenderTempRoot(cfg.tmpDir);
  const ownedClipsDir = !cfg.keepClipsDir;
  const clipsDir = cfg.keepClipsDir
    ? path.resolve(cfg.keepClipsDir)
    : fs.mkdtempSync(path.join(tempRoot, "rk-battle-teaser-clips-"));

  try {
    const rec = await recordReplayTeaserClips({
      ksvx: cfg.ksvx,
      outDir: clipsDir,
      width: cfg.width,
      height: cfg.height,
      fps: cfg.fps,
      bitrateMbps: cfg.bitrateMbps,
      crf: cfg.crf,
      encoder: cfg.encoder,
      tmpDir: cfg.tmpDir,
      url: cfg.url,
      browserPath: cfg.browserPath,
      headless: cfg.headless,
      hideTeaserHud: cfg.hideTeaserHud,
      json: cfg.json,
      teaserOptions: {
        targetClipCount: cfg.clipCount,
        minClipDurationMs: cfg.minClipDurationMs,
        defaultClipDurationMs: cfg.defaultClipDurationMs,
        maxClipDurationMs: cfg.maxClipDurationMs,
        finishBlackoutMs: cfg.finishBlackoutMs,
        startBlackoutMs: cfg.startBlackoutMs,
        minSeparationMs: cfg.minSeparationMs,
        sortBy: cfg.sortBy,
      },
    });

    const pkg = packageArenaBattleTeaser({
      clipPaths: rec.clips.map((c) => c.mp4Path),
      outMp4Path: cfg.out,
      width: cfg.width,
      height: cfg.height,
      fps: cfg.fps,
      bitrateMbps: cfg.bitrateMbps,
      crf: cfg.crf,
      encoder: cfg.encoder,
      transition: cfg.transition,
      transitionSec: cfg.transitionSec,
      fadeInSec: cfg.fadeInSec,
      fadeOutSec: cfg.fadeOutSec,
      includeSfx: cfg.includeSfx,
      sfxGain: cfg.sfxGain,
      includeBgm: cfg.includeBgm,
      bgmGain: cfg.bgmGain,
    });

    const summary = {
      ok: true,
      outPath: pkg.outMp4Path,
      manifestPath: cfg.manifestOut ? path.resolve(cfg.manifestOut) : "",
      ksvx: rec.ksvx,
      trackId: rec.loadInfo.trackId,
      trackDisplay: rec.loadInfo.trackDisplay,
      raceDurationMs: rec.loadInfo.durationMs,
      racerCount: rec.loadInfo.racerCount,
      racerNames: rec.loadInfo.racerNames,
      captureMode: rec.captureMode,
      plan: {
        version: rec.plan.version,
        winnerFinishMs: rec.plan.winnerFinishMs,
        finishRefMs: rec.plan.finishRefMs,
        finishBlackoutMs: rec.plan.finishBlackoutMs,
        maxAllowedEndMs: rec.plan.maxAllowedEndMs,
        candidateCount: rec.plan.candidateCount,
      },
      clips: rec.clips.map((c) => ({
        id: c.id,
        order: c.order,
        kind: c.kind,
        label: c.label,
        startMs: c.startMs,
        peakMs: c.peakMs,
        endMs: c.endMs,
        durationMs: c.durationMs,
        recordedDurationSec: c.durationSec,
        povIndex: c.povIndex,
        racerName: c.racerName,
        involvedRank: c.involvedRank,
        score: c.score,
        cameraMode: c.cameraMode,
        autoFollow: c.autoFollow,
        meta: c.meta || {},
        telemetry: c.telemetry,
        ...(ownedClipsDir ? {} : { clipMp4Path: c.mp4Path }),
      })),
      packaging: {
        encoder: pkg.encoder,
        transition: pkg.transition,
        transitionSec: pkg.transitionSec,
        cutOffsetsSec: pkg.cutOffsetsSec,
        usedSfx: pkg.usedSfx,
        usedBgm: pkg.usedBgm,
      },
      gates: pkg.gates,
      wallElapsedMs: Date.now() - tStart,
      consoleErrors: rec.consoleErrors,
    };

    if (cfg.manifestOut) {
      fs.mkdirSync(path.dirname(path.resolve(cfg.manifestOut)), { recursive: true });
      fs.writeFileSync(path.resolve(cfg.manifestOut), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }

    if (!cfg.json) {
      console.log(
        `[TEASER DONE] ${summary.outPath} (${(pkg.gates.bytes / 1048576).toFixed(2)} MB, ${pkg.gates.durationSec}s, ${summary.clips.length} clips, avDelta=${pkg.gates.avDeltaMs}ms, wall=${(summary.wallElapsedMs / 1000).toFixed(1)}s)`,
      );
    }
    return summary;
  } finally {
    if (ownedClipsDir) {
      try {
        fs.rmSync(clipsDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
      } catch {}
    }
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  (async () => {
    try {
      const cfg = parseTeaserCliArgs(process.argv.slice(2));
      const summary = await renderArenaBattleTeaser(cfg);
      if (cfg.json) {
        console.log(JSON.stringify(summary, null, 2));
      }
    } catch (err) {
      console.error(`[BATTLE TEASER ERROR] ${err && err.stack ? err.stack : err}`);
      process.exit(1);
    }
  })();
}
