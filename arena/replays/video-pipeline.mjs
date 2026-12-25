/*
 * Shared Single-Truth Video Encoding, Hardware Acceleration, Lossless Concat,
 * High-Bitrate Resolution Scaling, and Safe Temp-Root Helpers (`H7`).
 *
 * Used by:
 *   - `WebClient/scripts/record-replay-video.mjs`
 *   - `arena/replays/render-worker-cli.mjs`
 *   - `arena/video/scripts/render-p5-tournament.mjs`
 *   - `arena/video/scripts/render-p5-opener.mjs`
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const EXTRA_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

export function resolveMediaBin(name) {
  for (const dir of EXTRA_BIN_DIRS) {
    const cand = path.join(dir, name);
    if (fs.existsSync(cand)) return cand;
  }
  return name;
}

const warnedUnwritableTempDirs = new Set();

/**
 * Resolve the root temp directory for large video captures, Chrome profiles,
 * and intermediate broadcast packaging files.
 *
 * Priority: explicit `--tmp-dir` -> `REKART_RENDER_TMP_DIR` env -> `os.tmpdir()`.
 * Probes actual write+delete capability so unplugged USB volumes or macOS TCC
 * (`EPERM`) cleanly fall back to `os.tmpdir()` instead of aborting renders.
 */
export function resolveRenderTempRoot(
  explicitDir = "",
  { env = process.env, fallbackDir = os.tmpdir(), warn = true } = {},
) {
  const raw = String(explicitDir || (env && env.REKART_RENDER_TMP_DIR) || "").trim();
  if (!raw) return fallbackDir;
  const candidate = path.resolve(raw);
  try {
    fs.mkdirSync(candidate, { recursive: true });
    const probeFile = path.join(
      candidate,
      `.rekart-write-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    fs.writeFileSync(probeFile, "ok");
    fs.unlinkSync(probeFile);
    return candidate;
  } catch (err) {
    if (warn && !warnedUnwritableTempDirs.has(candidate)) {
      warnedUnwritableTempDirs.add(candidate);
      const code = err && err.code ? err.code : "ERR";
      process.stderr.write(
        `[video-pipeline] temp root "${candidate}" unavailable (${code}: ${err?.message || err}); falling back to "${fallbackDir}"\n`,
      );
    }
    return fallbackDir;
  }
}

/**
 * Move a file with instant zero-copy `renameSync` on the same filesystem,
 * falling back to `copyFileSync` + best-effort `unlinkSync` across volumes (`EXDEV`).
 */
export function moveFileSync(srcPath, destPath) {
  const srcAbs = path.resolve(srcPath);
  const destAbs = path.resolve(destPath);
  if (srcAbs === destAbs) return;
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  try {
    fs.renameSync(srcAbs, destAbs);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      fs.copyFileSync(srcAbs, destAbs);
      try {
        fs.unlinkSync(srcAbs);
      } catch {
        // ignore source cleanup failure
      }
      return;
    }
    throw err;
  }
}

export function normalizeVideoEncoderPreference(raw = "", env = process.env) {
  const v = String(raw || (env && env.REKART_VIDEO_ENCODER) || "auto")
    .trim()
    .toLowerCase();
  if (!v || v === "auto") return "auto";
  if (v === "videotoolbox" || v === "h264_videotoolbox" || v === "vt" || v === "hw" || v === "hardware") {
    return "h264_videotoolbox";
  }
  if (v === "libx264" || v === "x264" || v === "sw" || v === "software") {
    return "libx264";
  }
  throw new Error(
    `Unknown video encoder "${raw}" (expected auto | videotoolbox | libx264)`,
  );
}

let cachedAvailableEncodersText = null;

function readFfmpegEncodersText(ffmpegBin = resolveMediaBin("ffmpeg")) {
  if (cachedAvailableEncodersText !== null) return cachedAvailableEncodersText;
  const res = spawnSync(ffmpegBin, ["-hide_banner", "-encoders"], {
    encoding: "utf8",
    timeout: 5000,
  });
  cachedAvailableEncodersText = res.status === 0 ? res.stdout || "" : "";
  return cachedAvailableEncodersText;
}

/**
 * Resolve ordered candidate H.264 encoders for this host.
 *
 * - macOS (`darwin`) in `auto` mode prefers Apple Media Engine `h264_videotoolbox`
 *   (~3x faster and ~10-19x lower RAM at 4K60 than `libx264 medium`), with automatic
 *   `libx264` fallback for sandboxes/VMs without hardware VideoToolbox.
 * - Linux/other platforms in `auto` mode prefer `libx264`.
 */
export function resolveVideoEncoderCandidates({
  forceEncoder = "",
  platform = process.platform,
  availableEncoders = null,
  env = process.env,
} = {}) {
  const pref = normalizeVideoEncoderPreference(forceEncoder, env);
  const text =
    typeof availableEncoders === "string"
      ? availableEncoders
      : readFfmpegEncodersText();
  const hasVt = text.includes("h264_videotoolbox");
  const hasX264 = text.includes("libx264");

  if (pref === "h264_videotoolbox") {
    if (!hasVt) {
      throw new Error("Requested h264_videotoolbox encoder is not available in ffmpeg");
    }
    return ["h264_videotoolbox"];
  }
  if (pref === "libx264") {
    if (!hasX264) {
      throw new Error("Requested libx264 encoder is not available in ffmpeg");
    }
    return ["libx264"];
  }

  const ordered =
    platform === "darwin"
      ? [hasVt ? "h264_videotoolbox" : null, hasX264 ? "libx264" : null]
      : [hasX264 ? "libx264" : null, hasVt ? "h264_videotoolbox" : null];
  const filtered = ordered.filter(Boolean);
  if (filtered.length === 0) {
    throw new Error("ffmpeg lacks both libx264 and h264_videotoolbox H.264 encoders");
  }
  return filtered;
}

export function resolvePreferredVideoEncoder(options = {}) {
  return resolveVideoEncoderCandidates(options)[0];
}

export function resolveH264Level(width, height, fps = 60) {
  const w = Math.max(320, Math.round(Number(width) || 1280));
  const h = Math.max(180, Math.round(Number(height) || 720));
  const f = Math.max(15, Math.min(120, Math.round(Number(fps) || 60)));
  return w * h > 1920 * 1088 || (w * h > 1280 * 720 && f > 60) ? "5.2" : "4.2";
}

export function resolveH264LevelNumeric(width, height, fps = 60) {
  return resolveH264Level(width, height, fps) === "5.2" ? 52 : 42;
}

/**
 * Canonical MP4 video track timescale (`fps * 256`, e.g. `15360` for 60fps).
 * Matches Remotion/FFmpeg standard timescale so stream-copy concatenation never
 * suffers timescale drift or PTS discontinuities across segment boundaries.
 */
export function resolveVideoTrackTimescale(fps = 60) {
  const safeFps = Math.max(15, Math.min(120, Math.round(Number(fps) || 60)));
  return safeFps * 256;
}

export function resolveEffectiveBitrateMbps(cfg) {
  const explicit = Number(cfg && cfg.bitrateMbps);
  if (Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const width = Math.max(320, Math.round(Number(cfg && cfg.width) || 1280));
  const height = Math.max(180, Math.round(Number(cfg && cfg.height) || 720));
  const pixels = width * height;
  if (pixels >= 3840 * 2160) return 80;
  if (pixels >= 2560 * 1440) return 45;
  if (pixels > 1280 * 720) return 24;
  return 10;
}

/**
 * Resolve worker bitrate with online defaults (`5 Mbps` for 720p60, `10 Mbps` for
 * 1080p60), while automatically granting high bitrates (`45 / 80+ Mbps`) when higher
 * resolutions such as 1440p60 or 4K60 are requested without an explicit `--bitrate`.
 */
export function resolveWorkerBitrateMbps({
  width = 1920,
  height = 1080,
  bitrateMbps = null,
  default720pMbps = 5,
  default1080pMbps = 10,
} = {}) {
  const explicit = Number(bitrateMbps);
  if (Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const w = Math.max(320, Math.round(Number(width) || 1920));
  const h = Math.max(180, Math.round(Number(height) || 1080));
  if (w * h <= 1280 * 720) {
    return default720pMbps;
  }
  if (w * h <= 1920 * 1080) {
    return default1080pMbps;
  }
  return resolveEffectiveBitrateMbps({ width: w, height: h, bitrateMbps: null });
}

/**
 * Compute MediaRecorder `videoBitsPerSecond`.
 *
 * Chrome's macOS VideoToolbox MediaRecorder actually emits ~1.7-2.0x the
 * requested `videoBitsPerSecond`:
 *   - For <= 24 Mbps targets (720p/1080p): keep 2x (min 20 Mbps) for crisp intermediates.
 *   - For > 24 Mbps targets (1440p/4K60): request ~1.15x so an 80 Mbps 4K60 target
 *     captures at ~92 Mbps requested (~155 Mbps actual) instead of bloating to 279 Mbps
 *     (3.3 GB per 100s) while preserving generous quality headroom for high-bitrate 4K60.
 */
export function resolveCaptureBitrateBps(effectiveBitrateMbps) {
  const mbps = Math.max(1, Number(effectiveBitrateMbps) || 10);
  if (mbps <= 24) {
    return Math.max(20_000_000, Math.round(mbps * 2_000_000));
  }
  return Math.max(48_000_000, Math.round(mbps * 1_150_000));
}

export function buildVideoEncodeArgs(encoder, cfg) {
  const fps = Math.max(15, Math.min(120, Math.round(Number(cfg && cfg.fps) || 60)));
  const gop = Math.max(fps, Math.round(fps * 2));
  const bitrateMbps = Number(cfg && cfg.bitrateMbps);
  const hasBitrateCap = Number.isFinite(bitrateMbps) && bitrateMbps > 0;
  const width = Math.max(320, Math.round(Number(cfg && cfg.width) || 1280));
  const height = Math.max(180, Math.round(Number(cfg && cfg.height) || 720));
  const h264Level = resolveH264Level(width, height, fps);
  const timescale = resolveVideoTrackTimescale(fps);
  if (encoder === "libx264") {
    const crf = Number.isFinite(Number(cfg && cfg.crf)) ? Math.round(Number(cfg.crf)) : 22;
    return [
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", String(crf),
      ...(hasBitrateCap
        ? ["-maxrate", `${bitrateMbps}M`, "-bufsize", `${Math.round(bitrateMbps * 2)}M`]
        : []),
      "-profile:v", "high",
      "-level", h264Level,
      "-g", String(gop),
      "-keyint_min", String(gop),
      "-sc_threshold", "0",
      "-video_track_timescale", String(timescale),
    ];
  }
  const vtMbps = hasBitrateCap ? bitrateMbps : resolveEffectiveBitrateMbps(cfg);
  return [
    "-c:v", "h264_videotoolbox",
    "-b:v", `${vtMbps}M`,
    "-maxrate", `${Math.round(vtMbps * 1.4)}M`,
    "-bufsize", `${Math.round(vtMbps * 2)}M`,
    "-profile:v", "high",
    "-level", h264Level,
    "-g", String(gop),
    "-video_track_timescale", String(timescale),
  ];
}

export function formatEncoderCommentTag(encoder) {
  return `rekart_enc=${String(encoder || "").trim()}`;
}

export function parseEncoderCommentTag(comment = "") {
  const m = String(comment || "").match(/rekart_enc=([a-z0-9_]+)/i);
  return m ? m[1].toLowerCase() : "";
}

/**
 * Probe full video+audio container/stream spec needed for bounded A/V padding
 * and lossless stream-copy concatenation verification.
 */
export function probeVideoStreamSpec(videoPath, { ffprobeBin = resolveMediaBin("ffprobe") } = {}) {
  const res = spawnSync(
    ffprobeBin,
    [
      "-v", "error",
      "-show_entries",
      "stream=codec_type,codec_name,profile,level,width,height,pix_fmt,r_frame_rate,avg_frame_rate,time_base,duration,sample_rate,channels:format=duration,size,bit_rate:format_tags=comment",
      "-of", "json",
      path.resolve(videoPath),
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed for ${videoPath}: ${res.stderr || "unknown error"}`);
  }
  const parsed = JSON.parse(res.stdout || "{}");
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const vStream = streams.find((s) => s.codec_type === "video") || null;
  const aStream = streams.find((s) => s.codec_type === "audio") || null;

  const parseRate = (raw) => {
    const str = String(raw || "");
    if (str.includes("/")) {
      const [num, den] = str.split("/").map(Number);
      return den > 0 ? num / den : 0;
    }
    const n = Number(str);
    return Number.isFinite(n) ? n : 0;
  };
  const rFps = parseRate(vStream?.r_frame_rate);
  const avgFps = parseRate(vStream?.avg_frame_rate);
  const fps = Math.max(15, Math.min(120, Math.round(rFps || avgFps || 60)));
  const videoDurationSec = Number(vStream?.duration || 0);
  const formatDurationSec = Number(parsed.format?.duration || 0);
  const durationSec = Number.isFinite(formatDurationSec) && formatDurationSec > 0
    ? formatDurationSec
    : (Number.isFinite(videoDurationSec) ? videoDurationSec : 0);

  return {
    codec: String(vStream?.codec_name || "").toLowerCase(),
    profile: String(vStream?.profile || ""),
    level: Number(vStream?.level || 0),
    width: Number(vStream?.width) || 0,
    height: Number(vStream?.height) || 0,
    pixFmt: String(vStream?.pix_fmt || ""),
    fps,
    avgFps: Number((avgFps || rFps || 0).toFixed(3)),
    timeBase: String(vStream?.time_base || ""),
    videoDurationSec: Number.isFinite(videoDurationSec) && videoDurationSec > 0 ? videoDurationSec : durationSec,
    hasAudio: Boolean(aStream),
    audioCodec: String(aStream?.codec_name || "").toLowerCase(),
    sampleRate: Number(aStream?.sample_rate) || 48000,
    channels: Number(aStream?.channels) || (aStream ? 2 : 0),
    durationSec,
    bytes: Number(parsed.format?.size || 0),
    bitRate: Number(parsed.format?.bit_rate || 0),
    encoderTag: parseEncoderCommentTag(parsed.format?.tags?.comment || ""),
  };
}

/**
 * Determine whether a probed MP4 segment is bit-compatible for lossless
 * `-f concat -c:v copy` splicing into the target canonical broadcast spec.
 */
export function isSegmentStreamCopyCompatible(spec, target) {
  if (!spec || !target) return false;
  const targetWidth = Math.round(Number(target.width) || 0);
  const targetHeight = Math.round(Number(target.height) || 0);
  const targetFps = Math.round(Number(target.fps) || 60);
  const targetLevel = resolveH264LevelNumeric(targetWidth, targetHeight, targetFps);
  const targetTimeBase = `1/${resolveVideoTrackTimescale(targetFps)}`;
  const targetEncoder = String(target.encoder || "").toLowerCase();

  return Boolean(
    spec.codec === "h264" &&
      spec.profile === "High" &&
      spec.level === targetLevel &&
      spec.width === targetWidth &&
      spec.height === targetHeight &&
      spec.pixFmt === "yuv420p" &&
      spec.fps === targetFps &&
      Math.abs((spec.avgFps || spec.fps) - targetFps) <= 0.5 &&
      spec.timeBase === targetTimeBase &&
      spec.hasAudio &&
      spec.sampleRate === 48000 &&
      spec.channels === 2 &&
      Boolean(targetEncoder) &&
      spec.encoderTag === targetEncoder,
  );
}

function buildAudioPadFilter(targetDurationSec) {
  const dur = Number(targetDurationSec);
  if (Number.isFinite(dur) && dur >= 0.1) {
    const durStr = dur.toFixed(4);
    return {
      af: `aresample=48000,apad=whole_dur=${durStr},atrim=0:${durStr}`,
      useShortest: false,
    };
  }
  return {
    af: "aresample=48000,apad",
    useShortest: true,
  };
}

function canUseHwaccelVideotoolboxDecode(encoder, inputCodec) {
  if (encoder !== "h264_videotoolbox") return false;
  const c = String(inputCodec || "").toLowerCase();
  return c === "h264" || c === "hevc";
}

/**
 * Single-truth canonical MP4 transcode with:
 *   - Hardware `h264_videotoolbox` + `-hwaccel videotoolbox` on macOS (automatic fallback to `libx264`)
 *   - Bounded `apad=whole_dur=...` audio filter (eliminates 8+ GB FFmpeg muxer RAM spikes on 4K60)
 *   - Conditional scale skip when source dimensions already match target
 *   - Canonical `video_track_timescale` + `rekart_enc=<encoder>` tag for 0.3s lossless downstream concat
 */
export function encodeSegmentToCanonicalMp4({
  inputPath,
  outPath,
  width,
  height,
  fps = 60,
  bitrateMbps = null,
  crf = 18,
  encoder = "auto",
  hasAudio = true,
  preserveAspectPad = false,
  audioBitrate = "",
  sourceSpec = null,
  timeoutMs = 600_000,
} = {}) {
  const ffmpegBin = resolveMediaBin("ffmpeg");
  const w = Math.max(320, Math.round(Number(width) || 1280));
  const h = Math.max(180, Math.round(Number(height) || 720));
  const f = Math.max(15, Math.min(120, Math.round(Number(fps) || 60)));
  const effectiveBitrateMbps = resolveEffectiveBitrateMbps({ width: w, height: h, bitrateMbps });
  const resolvedAudioBitrate = audioBitrate || (w >= 1920 ? "192k" : "128k");

  let probed = sourceSpec;
  if (!probed) {
    try {
      probed = probeVideoStreamSpec(inputPath);
    } catch {
      probed = null;
    }
  }
  const sourceHasAudio = hasAudio && (probed ? probed.hasAudio : true);
  const needScale = !probed || probed.width !== w || probed.height !== h;
  const vfParts = [];
  if (needScale) {
    if (preserveAspectPad) {
      vfParts.push(
        `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
      );
    } else {
      vfParts.push(`scale=${w}:${h}:flags=lanczos`);
    }
  }
  vfParts.push(`fps=${f}`, "format=yuv420p");
  const vf = vfParts.join(",");

  const durForAudio = probed && probed.videoDurationSec > 0 ? probed.videoDurationSec : 0;
  const audioPad = buildAudioPadFilter(durForAudio);
  const candidates = resolveVideoEncoderCandidates({ forceEncoder: encoder });

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  const errors = [];

  for (const cand of candidates) {
    const hwDecodeModes = canUseHwaccelVideotoolboxDecode(cand, probed?.codec)
      ? [true, false]
      : [false];

    for (const useHwDecode of hwDecodeModes) {
      const vArgs = buildVideoEncodeArgs(cand, {
        width: w,
        height: h,
        fps: f,
        bitrateMbps: effectiveBitrateMbps,
        crf,
      });
      const inputArgs = [
        ...(useHwDecode ? ["-hwaccel", "videotoolbox"] : []),
        "-i", path.resolve(inputPath),
      ];
      let audioInputArgs = [];
      let audioMapArgs = [];
      let audioOutArgs = [];
      if (sourceHasAudio) {
        audioMapArgs = ["-map", "0:a:0"];
        audioOutArgs = [
          "-c:a", "aac",
          "-b:a", resolvedAudioBitrate,
          "-ar", "48000",
          "-ac", "2",
          "-af", audioPad.af,
          ...(audioPad.useShortest ? ["-shortest"] : []),
        ];
      } else if (hasAudio && durForAudio > 0) {
        audioInputArgs = [
          "-f", "lavfi",
          "-i", `anullsrc=channel_layout=stereo:sample_rate=48000:d=${durForAudio.toFixed(4)}`,
        ];
        audioMapArgs = ["-map", "1:a:0"];
        audioOutArgs = [
          "-c:a", "aac",
          "-b:a", resolvedAudioBitrate,
          "-ar", "48000",
          "-ac", "2",
          "-shortest",
        ];
      }

      const args = [
        "-y",
        "-hide_banner",
        "-loglevel", "error",
        ...inputArgs,
        ...audioInputArgs,
        "-map", "0:v:0",
        ...audioMapArgs,
        "-vf", vf,
        ...vArgs,
        ...audioOutArgs,
        "-pix_fmt", "yuv420p",
        "-color_range", "tv",
        "-colorspace", "bt709",
        "-color_primaries", "bt709",
        "-color_trc", "bt709",
        "-metadata", `comment=${formatEncoderCommentTag(cand)}`,
        "-movflags", "+faststart",
        path.resolve(outPath),
      ];
      const res = spawnSync(ffmpegBin, args, { encoding: "utf8", timeout: timeoutMs });
      if (res.status === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        return { encoder: cand, hwDecode: useHwDecode, bitrateMbps: effectiveBitrateMbps };
      }
      errors.push(
        `${cand}(hwDecode=${useHwDecode}): ${String(res.stderr || res.error?.message || "exit " + res.status).trim().slice(0, 260)}`,
      );
    }
  }
  throw new Error(`ffmpeg canonical encode failed (${errors.join(" | ")})`);
}

/**
 * Concatenate `[Opener?, Race, Podium?, Outro?]` into one broadcast MP4 while
 * avoiding full-length race re-encoding:
 *
 *   1. Segments already matching the canonical H.264/AAC spec (e.g. the long
 *      recorded race MP4 and pre-normalized evergreen outro) are kept untouched.
 *   2. Only short mismatched segments (e.g. fresh Remotion graphics) are normalized
 *      once into the canonical spec (hardware `h264_videotoolbox` on macOS).
 *   3. All matched segments are spliced via `-f concat -c:v copy -c:a aac`
 *      (~0.3s, ~35 MB RAM at 4K60, zero video generation loss).
 *   4. Automatic fallback to single-pass `filter_complex` concat (still using
 *      hardware `h264_videotoolbox` on macOS / `libx264` fallback) if stream-copy
 *      ever fails.
 */
export function concatVideoSegmentsCanonical({
  segments,
  outMp4Path,
  width,
  height,
  fps = 60,
  crf = 19,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
} = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error("concatVideoSegmentsCanonical requires at least 1 segment");
  }
  const ffmpegBin = resolveMediaBin("ffmpeg");
  const w = Math.max(320, Math.round(Number(width) || 1920));
  const h = Math.max(180, Math.round(Number(height) || 1080));
  const f = Math.max(15, Math.min(120, Math.round(Number(fps) || 60)));
  const effectiveBitrateMbps = resolveEffectiveBitrateMbps({ width: w, height: h, bitrateMbps });
  const outAbs = path.resolve(outMp4Path);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const probedList = segments.map((seg) => ({
    ...seg,
    absPath: path.resolve(seg.videoPath),
    spec: probeVideoStreamSpec(seg.videoPath),
  }));

  if (probedList.length === 1) {
    fs.copyFileSync(probedList[0].absPath, outAbs);
    return {
      mode: "single-copy",
      encoder: probedList[0].spec.encoderTag || "copy",
      normalizedCount: 0,
      specs: probedList,
    };
  }

  // Pick the canonical encoder family: if the longest segment (typically the
  // recorded race MP4) already matches width/height/fps/level/time_base with a
  // known `rekart_enc=*` tag and the user left encoder="auto", align short
  // graphics segments to that encoder so the long race video is NEVER re-encoded.
  const prefEnc = normalizeVideoEncoderPreference(encoder);
  const hostCandidates = resolveVideoEncoderCandidates({ forceEncoder: encoder });
  let primaryEncoder = hostCandidates[0];
  if (prefEnc === "auto") {
    const longest = probedList
      .slice()
      .sort((a, b) => (b.spec.durationSec || 0) - (a.spec.durationSec || 0))[0];
    if (
      longest?.spec?.encoderTag &&
      hostCandidates.includes(longest.spec.encoderTag) &&
      isSegmentStreamCopyCompatible(longest.spec, {
        width: w,
        height: h,
        fps: f,
        encoder: longest.spec.encoderTag,
      })
    ) {
      primaryEncoder = longest.spec.encoderTag;
    }
  }

  const encoderPlan = [
    primaryEncoder,
    ...(prefEnc === "auto" ? hostCandidates.filter((c) => c !== primaryEncoder) : []),
  ];
  const tempRoot = resolveRenderTempRoot(tmpDir);
  const workDir = fs.mkdtempSync(path.join(tempRoot, "rekart-concat-"));

  try {
    for (const targetEncoder of encoderPlan) {
      const targetSpec = { width: w, height: h, fps: f, encoder: targetEncoder };
      const readyPaths = [];
      let normalizedCount = 0;
      let normFailed = false;

      for (let i = 0; i < probedList.length; i += 1) {
        const item = probedList[i];
        if (isSegmentStreamCopyCompatible(item.spec, targetSpec)) {
          readyPaths.push(item.absPath);
          continue;
        }
        const normPath = path.join(workDir, `norm_${targetEncoder}_${String(i).padStart(2, "0")}.mp4`);
        try {
          encodeSegmentToCanonicalMp4({
            inputPath: item.absPath,
            outPath: normPath,
            width: w,
            height: h,
            fps: f,
            bitrateMbps: effectiveBitrateMbps,
            crf,
            encoder: targetEncoder,
            hasAudio: true,
            preserveAspectPad: true,
            audioBitrate: "192k",
            sourceSpec: item.spec,
          });
          readyPaths.push(normPath);
          normalizedCount += 1;
        } catch {
          normFailed = true;
          break;
        }
      }
      if (normFailed) continue;

      const listPath = path.join(workDir, `concat_${targetEncoder}.ffconcat`);
      const listText = readyPaths
        .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
        .join("\n");
      fs.writeFileSync(listPath, `${listText}\n`, "utf8");

      const spliceRes = spawnSync(
        ffmpegBin,
        [
          "-y",
          "-hide_banner",
          "-loglevel", "error",
          "-f", "concat",
          "-safe", "0",
          "-i", listPath,
          "-map", "0:v:0",
          "-map", "0:a:0",
          "-c:v", "copy",
          "-c:a", "aac",
          "-b:a", "192k",
          "-ar", "48000",
          "-ac", "2",
          "-metadata", `comment=${formatEncoderCommentTag(targetEncoder)}`,
          "-movflags", "+faststart",
          outAbs,
        ],
        { encoding: "utf8", timeout: 600_000 },
      );

      if (spliceRes.status === 0 && fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) {
        return {
          mode: "stream-copy",
          encoder: targetEncoder,
          normalizedCount,
          specs: probedList,
        };
      }
    }

    // Fallback: single-pass filter_complex concat using preferred encoder (VT on macOS, libx264 fallback).
    const inputArgs = [];
    const vFilters = [];
    const aFilters = [];
    const concatPairs = [];
    probedList.forEach((item, idx) => {
      inputArgs.push("-i", item.absPath);
      vFilters.push(
        `[${idx}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${f},format=yuv420p[v${idx}]`,
      );
      if (item.spec.hasAudio) {
        aFilters.push(
          `[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${idx}]`,
        );
      } else {
        aFilters.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000:d=${Math.max(0.1, item.spec.durationSec).toFixed(3)}[a${idx}]`,
        );
      }
      concatPairs.push(`[v${idx}][a${idx}]`);
    });
    const filterComplex = [
      ...vFilters,
      ...aFilters,
      `${concatPairs.join("")}concat=n=${probedList.length}:v=1:a=1[vout][aout]`,
    ].join(";");

    const fallbackEncoders = resolveVideoEncoderCandidates({ forceEncoder: encoder });
    const errors = [];
    for (const cand of fallbackEncoders) {
      const vArgs = buildVideoEncodeArgs(cand, {
        width: w,
        height: h,
        fps: f,
        bitrateMbps: effectiveBitrateMbps,
        crf,
      });
      const fbRes = spawnSync(
        ffmpegBin,
        [
          "-y",
          "-hide_banner",
          "-loglevel", "error",
          ...inputArgs,
          "-filter_complex", filterComplex,
          "-map", "[vout]",
          "-map", "[aout]",
          ...vArgs,
          "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          "-b:a", "192k",
          "-ar", "48000",
          "-ac", "2",
          "-metadata", `comment=${formatEncoderCommentTag(cand)}`,
          "-movflags", "+faststart",
          outAbs,
        ],
        { encoding: "utf8", timeout: 600_000 },
      );
      if (fbRes.status === 0 && fs.existsSync(outAbs) && fs.statSync(outAbs).size > 0) {
        return {
          mode: "filter-complex-fallback",
          encoder: cand,
          normalizedCount: probedList.length,
          specs: probedList,
        };
      }
      errors.push(`${cand}: ${String(fbRes.stderr || fbRes.error?.message || "exit " + fbRes.status).trim().slice(0, 220)}`);
    }
    throw new Error(`ffmpeg concat failed (${errors.join(" | ")})`);
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export const HLS_LADDERS = Object.freeze({
  replay_1080p: Object.freeze([
    Object.freeze({
      id: "v1080p60",
      label: "1080p60",
      width: 1920,
      height: 1080,
      fps: 60,
      level: "4.2",
      codec: "avc1.64002a",
      targetMbps: 9.0,
      maxMbps: 10.5,
      bufMbps: 18.0,
      crf: 20,
    }),
    Object.freeze({
      id: "v720p60",
      label: "720p60",
      width: 1280,
      height: 720,
      fps: 60,
      level: "4.2",
      codec: "avc1.64002a",
      targetMbps: 4.8,
      maxMbps: 5.5,
      bufMbps: 9.6,
      crf: 21,
    }),
    Object.freeze({
      id: "v720p30",
      label: "720p30",
      width: 1280,
      height: 720,
      fps: 30,
      level: "4.0",
      codec: "avc1.640028",
      targetMbps: 2.0,
      maxMbps: 2.4,
      bufMbps: 4.0,
      crf: 23,
    }),
  ]),
  replay_720p: Object.freeze([
    Object.freeze({
      id: "v720p60",
      label: "720p60",
      width: 1280,
      height: 720,
      fps: 60,
      level: "4.2",
      codec: "avc1.64002a",
      targetMbps: 4.8,
      maxMbps: 5.5,
      bufMbps: 9.6,
      crf: 21,
    }),
    Object.freeze({
      id: "v720p30",
      label: "720p30",
      width: 1280,
      height: 720,
      fps: 30,
      level: "4.0",
      codec: "avc1.640028",
      targetMbps: 2.0,
      maxMbps: 2.4,
      bufMbps: 4.0,
      crf: 23,
    }),
  ]),
  intro_1080p: Object.freeze([
    Object.freeze({
      id: "v1080p30",
      label: "1080p30",
      width: 1920,
      height: 1080,
      fps: 30,
      level: "4.0",
      codec: "avc1.640028",
      targetMbps: 1.6,
      maxMbps: 2.2,
      bufMbps: 4.0,
      crf: 22,
    }),
    Object.freeze({
      id: "v720p30",
      label: "720p30",
      width: 1280,
      height: 720,
      fps: 30,
      level: "4.0",
      codec: "avc1.640028",
      targetMbps: 0.8,
      maxMbps: 1.1,
      bufMbps: 2.0,
      crf: 24,
    }),
  ]),
});

/**
 * Pick the highest non-upscaling replay HLS ladder for a recorded MP4 resolution:
 *   - `>= 1080p` -> `"replay_1080p"` (`1080p60` + `720p60` + `720p30`)
 *   - `< 1080p`  -> `"replay_720p"` (`720p60` + `720p30`)
 */
export function resolveReplayHlsLadder({ width = 1920, height = 1080 } = {}) {
  const w = Math.max(0, Math.round(Number(width) || 0));
  const h = Math.max(0, Math.round(Number(height) || 0));
  return w >= 1920 || h >= 1080 ? "replay_1080p" : "replay_720p";
}

export function resolveHlsContentType(relPath) {
  const clean = String(relPath || "").trim().toLowerCase();
  if (clean.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (clean.endsWith(".m4s")) {
    return clean.startsWith("audio/") ? "audio/mp4" : "video/iso.segment";
  }
  if (clean.endsWith(".mp4")) {
    return clean.startsWith("audio/") ? "audio/mp4" : "video/mp4";
  }
  return "application/octet-stream";
}

export function parseHlsMediaPlaylistSegments(m3u8Text) {
  const lines = String(m3u8Text || "").split(/\r?\n/);
  const segments = [];
  let pendingDuration = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const m = /^#EXTINF:([0-9]+(?:\.[0-9]+)?)/.exec(line);
      pendingDuration = m ? Number(m[1]) : null;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingDuration !== null && Number.isFinite(pendingDuration)) {
      segments.push({ durationSec: pendingDuration, uri: line });
      pendingDuration = null;
    }
  }
  return segments;
}

export function buildHlsMasterPlaylist({
  variants,
  hasAudio = true,
  audioUri = "audio/index.m3u8",
  audioCodec = "mp4a.40.2",
} = {}) {
  if (!Array.isArray(variants) || variants.length === 0) {
    throw new Error("buildHlsMasterPlaylist requires at least one variant");
  }
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    "",
  ];
  if (hasAudio) {
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="${audioUri}"`,
      "",
    );
  }
  for (const v of variants) {
    const bandwidth = Math.max(100_000, Math.round(Number(v.bandwidthBps) || 1_000_000));
    const avgBandwidth = Math.max(
      100_000,
      Math.min(bandwidth, Math.round(Number(v.averageBandwidthBps) || bandwidth)),
    );
    const codecs = hasAudio ? `${v.codec},${audioCodec}` : v.codec;
    const attrs = [
      `BANDWIDTH=${bandwidth}`,
      `AVERAGE-BANDWIDTH=${avgBandwidth}`,
      `RESOLUTION=${Math.round(v.width)}x${Math.round(v.height)}`,
      `FRAME-RATE=${Number(v.fps).toFixed(3)}`,
      `CODECS="${codecs}"`,
    ];
    if (hasAudio) {
      attrs.push('AUDIO="audio"');
    }
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`);
    lines.push(v.uri);
  }
  return `${lines.join("\n")}\n`;
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function buildHlsVariantEncodeArgs(encoder, variant, keyframeIntervalSec) {
  const fps = Math.max(15, Math.min(120, Math.round(Number(variant.fps) || 60)));
  const kfSec = Math.max(1, Math.min(4, Math.round(Number(keyframeIntervalSec) || 2)));
  const gop = Math.max(fps, Math.round(fps * kfSec));
  const timescale = resolveVideoTrackTimescale(fps);
  const kfExpr = `expr:gte(t,n_forced*${kfSec})`;

  if (encoder === "libx264") {
    return [
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", String(Math.round(Number(variant.crf) || 22)),
      "-maxrate", `${variant.maxMbps}M`,
      "-bufsize", `${variant.bufMbps}M`,
      "-profile:v", "high",
      "-level", String(variant.level || "4.2"),
      "-g", String(gop),
      "-keyint_min", String(gop),
      "-sc_threshold", "0",
      "-force_key_frames", kfExpr,
      "-video_track_timescale", String(timescale),
    ];
  }
  return [
    "-c:v", "h264_videotoolbox",
    "-b:v", `${variant.targetMbps}M`,
    "-maxrate", `${variant.maxMbps}M`,
    "-bufsize", `${variant.bufMbps}M`,
    "-profile:v", "high",
    "-level", String(variant.level || "4.2"),
    "-g", String(gop),
    "-keyint_min", String(gop),
    "-sc_threshold", "0",
    "-force_key_frames", kfExpr,
    "-video_track_timescale", String(timescale),
  ];
}

/**
 * Package a canonical MP4 into a static multi-tier CMAF fMP4 HLS VOD bundle + 1 shared
 * AAC audio rendition (`EXT-X-MEDIA`) with strictly aligned 4-second `.m4s` segments.
 *
 * Ladders:
 *   - `"replay_1080p"`: `v1080p60` (~9.0 Mbps) + `v720p60` (~4.8 Mbps) + `v720p30` (~2.0 Mbps) + shared `audio`
 *   - `"replay_720p"`:  `v720p60` (~4.8 Mbps) + `v720p30` (~2.0 Mbps) + shared `audio`
 *   - `"intro_1080p"`:  `v1080p30` (~1.6 Mbps) + `v720p30` (~0.8 Mbps) + shared `audio`
 *
 * Uses Apple Silicon hardware `h264_videotoolbox` (+ `-hwaccel videotoolbox`) with
 * automatic fallback to `libx264`. Never produces low-resolution 480p/360p fallback tiers.
 */
export function packageMp4ToCmafHls({
  inputMp4Path,
  outDir,
  ladder = "replay_720p",
  segmentDurationSec = 4,
  keyframeIntervalSec = 2,
  encoder = "auto",
  timeoutMs = 600_000,
} = {}) {
  const inputAbs = path.resolve(String(inputMp4Path || ""));
  if (!inputAbs || !fs.existsSync(inputAbs)) {
    throw new Error(`packageMp4ToCmafHls: input MP4 not found: ${inputMp4Path}`);
  }
  const ladderSpec = HLS_LADDERS[ladder];
  if (!ladderSpec) {
    throw new Error(`packageMp4ToCmafHls: unknown ladder "${ladder}" (expected ${Object.keys(HLS_LADDERS).join(" | ")})`);
  }
  const segSec = Math.max(2, Math.min(8, Math.round(Number(segmentDurationSec) || 4)));
  const kfSec = segSec % Math.max(1, Math.round(Number(keyframeIntervalSec) || 2)) === 0
    ? Math.max(1, Math.round(Number(keyframeIntervalSec) || 2))
    : segSec;

  const outAbs = path.resolve(String(outDir || ""));
  fs.mkdirSync(outAbs, { recursive: true });

  const ffmpegBin = resolveMediaBin("ffmpeg");
  const probed = probeVideoStreamSpec(inputAbs);
  const hasAudio = Boolean(probed.hasAudio);
  const canCopyAudio =
    hasAudio &&
    probed.audioCodec === "aac" &&
    probed.sampleRate === 48000 &&
    probed.channels === 2;

  const candidates = resolveVideoEncoderCandidates({ forceEncoder: encoder });
  const errors = [];
  let chosenEncoder = "";
  let usedHwDecode = false;

  const cleanSubDirs = () => {
    for (const v of ladderSpec) {
      fs.rmSync(path.join(outAbs, v.id), { recursive: true, force: true });
    }
    fs.rmSync(path.join(outAbs, "audio"), { recursive: true, force: true });
    fs.rmSync(path.join(outAbs, "master.m3u8"), { force: true });
  };

  for (const cand of candidates) {
    const hwDecodeModes = canUseHwaccelVideotoolboxDecode(cand, probed.codec)
      ? [true, false]
      : [false];

    for (const useHwDecode of hwDecodeModes) {
      cleanSubDirs();
      for (const v of ladderSpec) {
        fs.mkdirSync(path.join(outAbs, v.id), { recursive: true });
      }
      if (hasAudio) {
        fs.mkdirSync(path.join(outAbs, "audio"), { recursive: true });
      }

      const args = [
        "-y",
        "-hide_banner",
        "-loglevel", "error",
        ...(useHwDecode ? ["-hwaccel", "videotoolbox"] : []),
        "-i", inputAbs,
      ];

      for (const v of ladderSpec) {
        const needScale = probed.width !== v.width || probed.height !== v.height;
        const vfParts = [];
        if (needScale) {
          vfParts.push(
            `scale=${v.width}:${v.height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${v.width}:${v.height}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
          );
        }
        vfParts.push(`fps=${v.fps}`, "format=yuv420p");

        const vDir = path.join(outAbs, v.id);
        args.push(
          "-map", "0:v:0",
          "-vf", vfParts.join(","),
          ...buildHlsVariantEncodeArgs(cand, v, kfSec),
          "-pix_fmt", "yuv420p",
          "-color_range", "tv",
          "-colorspace", "bt709",
          "-color_primaries", "bt709",
          "-color_trc", "bt709",
          "-f", "hls",
          "-hls_time", String(segSec),
          "-hls_playlist_type", "vod",
          "-hls_flags", "independent_segments",
          "-hls_segment_type", "fmp4",
          "-hls_fmp4_init_filename", "init.mp4",
          "-hls_segment_filename", path.join(vDir, "seg_%04d.m4s"),
          path.join(vDir, "index.m3u8"),
        );
      }

      if (hasAudio) {
        const aDir = path.join(outAbs, "audio");
        args.push(
          "-map", "0:a:0",
          ...(canCopyAudio
            ? ["-c:a", "copy"]
            : ["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"]),
          "-f", "hls",
          "-hls_time", String(segSec),
          "-hls_playlist_type", "vod",
          "-hls_flags", "independent_segments",
          "-hls_segment_type", "fmp4",
          "-hls_fmp4_init_filename", "init.mp4",
          "-hls_segment_filename", path.join(aDir, "seg_%04d.m4s"),
          path.join(aDir, "index.m3u8"),
        );
      }

      const res = spawnSync(ffmpegBin, args, { encoding: "utf8", timeout: timeoutMs });
      const allPlaylistsOk =
        res.status === 0 &&
        ladderSpec.every((v) => {
          const idx = path.join(outAbs, v.id, "index.m3u8");
          const init = path.join(outAbs, v.id, "init.mp4");
          return fs.existsSync(idx) && fs.existsSync(init) && fs.statSync(init).size > 0;
        }) &&
        (!hasAudio ||
          (fs.existsSync(path.join(outAbs, "audio", "index.m3u8")) &&
            fs.existsSync(path.join(outAbs, "audio", "init.mp4"))));

      if (allPlaylistsOk) {
        chosenEncoder = cand;
        usedHwDecode = useHwDecode;
        break;
      }
      errors.push(
        `${cand}(hwDecode=${useHwDecode}): ${String(res.stderr || res.error?.message || "exit " + res.status).trim().slice(0, 260)}`,
      );
    }
    if (chosenEncoder) break;
  }

  if (!chosenEncoder) {
    throw new Error(`packageMp4ToCmafHls failed (${errors.join(" | ")})`);
  }

  // Parse audio segments for exact combined bandwidth reporting
  let audioSegments = [];
  let audioBytesTotal = 0;
  if (hasAudio) {
    const aDir = path.join(outAbs, "audio");
    const aM3u8 = fs.readFileSync(path.join(aDir, "index.m3u8"), "utf8");
    audioSegments = parseHlsMediaPlaylistSegments(aM3u8).map((seg) => {
      const segPath = path.join(aDir, seg.uri);
      const bytes = fs.existsSync(segPath) ? fs.statSync(segPath).size : 0;
      audioBytesTotal += bytes;
      return { ...seg, bytes };
    });
    const aInitPath = path.join(aDir, "init.mp4");
    if (fs.existsSync(aInitPath)) audioBytesTotal += fs.statSync(aInitPath).size;
  }

  // Validate cross-variant segment alignment & measure empirical BANDWIDTH / AVERAGE-BANDWIDTH
  const variantMetrics = [];
  for (const v of ladderSpec) {
    const vDir = path.join(outAbs, v.id);
    const vM3u8 = fs.readFileSync(path.join(vDir, "index.m3u8"), "utf8");
    const segs = parseHlsMediaPlaylistSegments(vM3u8);
    if (segs.length === 0) {
      throw new Error(`packageMp4ToCmafHls: variant ${v.id} produced 0 segments`);
    }
    let videoBytes = fs.statSync(path.join(vDir, "init.mp4")).size;
    let totalDurationSec = 0;
    let peakBps = 0;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      const segPath = path.join(vDir, seg.uri);
      const segBytes = fs.existsSync(segPath) ? fs.statSync(segPath).size : 0;
      const aSegBytes = audioSegments[i] ? audioSegments[i].bytes : 0;
      videoBytes += segBytes;
      totalDurationSec += seg.durationSec;
      const effDur = Math.max(0.5, seg.durationSec);
      const segBps = Math.round(((segBytes + aSegBytes) * 8) / effDur);
      if (segBps > peakBps) peakBps = segBps;
    }
    const safeDur = Math.max(0.5, totalDurationSec);
    const avgBps = Math.round(((videoBytes + audioBytesTotal) * 8) / safeDur);
    const bandwidthBps = Math.max(avgBps, peakBps, 150_000);
    variantMetrics.push({
      id: v.id,
      label: v.label,
      width: v.width,
      height: v.height,
      fps: v.fps,
      codec: v.codec,
      uri: `${v.id}/index.m3u8`,
      segmentCount: segs.length,
      segmentDurations: segs.map((s) => s.durationSec),
      videoBytes,
      durationSec: Number(totalDurationSec.toFixed(3)),
      averageBandwidthBps: avgBps,
      bandwidthBps,
    });
  }

  // Enforce strict segment count & non-final boundary alignment across tiers
  const refSegs = variantMetrics[0].segmentDurations;
  for (let i = 1; i < variantMetrics.length; i += 1) {
    const curSegs = variantMetrics[i].segmentDurations;
    if (curSegs.length !== refSegs.length) {
      throw new Error(
        `packageMp4ToCmafHls: segment count mismatch (${variantMetrics[0].id}=${refSegs.length} vs ${variantMetrics[i].id}=${curSegs.length})`,
      );
    }
    for (let s = 0; s < refSegs.length - 1; s += 1) {
      if (Math.abs(curSegs[s] - refSegs[s]) > 0.15) {
        throw new Error(
          `packageMp4ToCmafHls: segment #${s} duration drift (${variantMetrics[0].id}=${refSegs[s]}s vs ${variantMetrics[i].id}=${curSegs[s]}s)`,
        );
      }
    }
  }

  const masterText = buildHlsMasterPlaylist({
    variants: variantMetrics,
    hasAudio,
    audioUri: "audio/index.m3u8",
    audioCodec: "mp4a.40.2",
  });
  const masterPath = path.join(outAbs, "master.m3u8");
  fs.writeFileSync(masterPath, masterText, "utf8");

  // Enumerate all files deterministically (sub-files first, master.m3u8 last for atomic commit)
  const relEntries = [];
  const subDirs = [...ladderSpec.map((v) => v.id), ...(hasAudio ? ["audio"] : [])];
  for (const sub of subDirs) {
    const subAbs = path.join(outAbs, sub);
    const names = fs.readdirSync(subAbs).sort();
    for (const name of names) {
      if (name === "init.mp4" || name === "index.m3u8" || /^seg_\d{4}\.m4s$/.test(name)) {
        relEntries.push(`${sub}/${name}`);
      }
    }
  }
  relEntries.push("master.m3u8");

  const files = relEntries.map((relPath) => {
    const absPath = path.join(outAbs, relPath);
    const bytes = fs.statSync(absPath).size;
    const sha256 = sha256FileSync(absPath);
    return {
      relPath,
      absPath,
      bytes,
      sha256,
      contentType: resolveHlsContentType(relPath),
    };
  });

  const bundleHash = crypto.createHash("sha256");
  for (const f of files.slice().sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    bundleHash.update(`${f.relPath}:${f.sha256}\n`);
  }
  const bundleId = bundleHash.digest("hex").slice(0, 16);
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);

  return {
    ladder,
    bundleId,
    encoder: chosenEncoder,
    hwDecode: usedHwDecode,
    hasAudio,
    audioCopied: canCopyAudio,
    segmentDurationSec: segSec,
    masterPath,
    totalBytes,
    fileCount: files.length,
    audioBytes: audioBytesTotal,
    variants: variantMetrics.map(({ segmentDurations: _drop, ...rest }) => rest),
    files,
  };
}
