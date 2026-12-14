#!/usr/bin/env node
/**
 * Generate per-scene TTS audio + exact beat timestamps (with visual directives) + portal snapshot + SRT subtitles.
 *
 * Providers:
 *   --provider fish   Fish Audio Cloud TTS (`s3-pro` default, or `s3-pro-free`; auto-default when `FISH_API_KEY` is set)
 *   --provider qwen3  (fallback when `.venv-tts` is present) Local Apple Silicon MLX Qwen3-TTS 1.7B CustomVoice
 *                     (uses `HF_ENDPOINT=https://hf-mirror.com` automatically for fast China downloads)
 *   --provider edge   Microsoft Edge Neural TTS (`msedge-tts`)
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

import {
  loadLocalEnvFiles,
  resolveFishConfig,
  synthesizeFishCue,
} from "./fish-audio-client.mjs";
import { loadPortalSnapshot } from "./portal-bridge.mjs";
import { SCENES_BY_LOCALE, VIDEO_CONFIG, VOICE_PROFILES } from "./script-data.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");
loadLocalEnvFiles(VIDEO_ROOT, process.env);

const args = process.argv.slice(2);
function getFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : fallback;
}
function hasFlag(name) {
  return args.includes(name);
}

const locale = getFlag("--locale", "zh");
const venvPython = path.join(VIDEO_ROOT, ".venv-tts", "bin", "python");
const defaultProvider = process.env.FISH_API_KEY
  ? "fish"
  : fs.existsSync(venvPython)
    ? "qwen3"
    : "edge";
const provider = getFlag("--provider", defaultProvider);

const scenes = SCENES_BY_LOCALE[locale];
if (!scenes) {
  console.error(`Unsupported locale: ${locale}. Available: ${Object.keys(SCENES_BY_LOCALE).join(", ")}`);
  process.exit(1);
}

const voiceOverride = getFlag("--voice", null);
const voiceProfile = {
  ...VOICE_PROFILES[locale],
  ...(voiceOverride ? { edgeVoice: voiceOverride } : {}),
};

const speaker = getFlag("--speaker", voiceProfile.qwenSpeaker || "serena");
const qwenModel = getFlag("--model", "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit");
const instruct = getFlag("--instruct", voiceProfile.qwenInstruct || "");
const fishConfig = resolveFishConfig({
  locale,
  voiceProfile,
  cliModel: getFlag("--fish-model", null),
  cliVoice: voiceOverride,
  cliSpeed: getFlag("--speed", null),
  cliTemperature: getFlag("--temperature", null),
  cliTopP: getFlag("--top-p", null),
  cliStyleTag: getFlag("--fish-style", null),
  env: process.env,
});
const useFishCache = !hasFlag("--no-cache");

const audioOutDir = path.join(VIDEO_ROOT, "public", "audio", locale);
const generatedDir = path.join(VIDEO_ROOT, "src", "generated");
const outDir = path.join(VIDEO_ROOT, "out");
fs.mkdirSync(audioOutDir, { recursive: true });
fs.mkdirSync(generatedDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

for (const oldFile of fs.readdirSync(audioOutDir)) {
  if (oldFile.endsWith(".mp3")) {
    fs.unlinkSync(path.join(audioOutDir, oldFile));
  }
}

function ffprobeDurationSec(filePath) {
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { encoding: "utf8" }
  ).trim();
  const dur = Number.parseFloat(out);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`Invalid audio duration from ffprobe for ${filePath}: "${out}"`);
  }
  return dur;
}

function formatSrtTime(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

async function synthesizeCueEdge(text, outMp3Path) {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voiceProfile.edgeVoice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text, {
    rate: voiceProfile.rate,
    pitch: voiceProfile.pitch,
  });
  await new Promise((resolve, reject) => {
    const chunks = [];
    audioStream.on("data", (c) => chunks.push(c));
    audioStream.on("end", () => {
      const buf = Buffer.concat(chunks);
      if (buf.length < 256) {
        reject(new Error(`Edge TTS returned tiny/empty buffer (${buf.length} bytes)`));
        return;
      }
      fs.writeFileSync(outMp3Path, buf);
      resolve();
    });
    audioStream.on("error", reject);
  });
}

function buildSilenceWav(durSec, outPath) {
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=stereo",
    "-t",
    durSec.toFixed(4),
    "-c:a",
    "pcm_s16le",
    outPath,
  ]);
}

function trimAndNormalizeCueToWav(inPath, outWavPath) {
  // Preserve gentle natural room decay on sentence endings, apply optional pitch-preserving tempo
  // (Fish Audio controls speed natively via `prosody.speed`, so skip ffmpeg `atempo` for `fish`),
  // and finish with smooth 15ms/35ms micro-fades to avoid clipped edges.
  const tempo = provider === "fish" ? 1.0 : Number(voiceProfile.tempo || 1.0);
  const tempoFilter = Math.abs(tempo - 1.0) > 0.005 ? `,atempo=${tempo.toFixed(3)}` : "";
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-i",
    inPath,
    "-af",
    `silenceremove=start_periods=1:start_threshold=-46dB:start_silence=0.04,areverse,silenceremove=start_periods=1:start_threshold=-46dB:start_silence=0.09,areverse${tempoFilter},afade=t=in:d=0.015,areverse,afade=t=in:d=0.035,areverse,aresample=48000`,
    "-ac",
    "2",
    "-c:a",
    "pcm_s16le",
    outWavPath,
  ]);
}

async function main() {
  const totalCueCount = scenes.reduce((n, s) => n + s.cues.length, 0);
  const effectiveSpeedLabel =
    provider === "fish"
      ? `model=${fishConfig.model}, voice=${fishConfig.referenceId || "default"}, speed=${fishConfig.speed}x`
      : `tempo=${voiceProfile.tempo || 1.0}x`;
  console.log(`[TTS] Building ${totalCueCount}-beat timeline for locale="${locale}" via provider="${provider}" (${effectiveSpeedLabel})...`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-tts-"));
  const { fps, transitionFrames, defaultLeadPadSec, defaultTailPadSec, cueGapSec } = VIDEO_CONFIG;

  try {
    // Stage 1: Synthesize all raw beat audio files
    const rawCueFiles = new Map();

    if (provider === "fish") {
      let beatNum = 0;
      let cacheHits = 0;
      for (let sIdx = 0; sIdx < scenes.length; sIdx += 1) {
        for (let cIdx = 0; cIdx < scenes[sIdx].cues.length; cIdx += 1) {
          beatNum += 1;
          const cue = scenes[sIdx].cues[cIdx];
          const outWav = path.join(tmpRoot, `s${sIdx}_c${cIdx}_raw.wav`);
          const res = await synthesizeFishCue({
            text: cue.text,
            outWavPath: outWav,
            config: fishConfig,
            useCache: useFishCache,
          });
          if (res.cacheHit) cacheHits += 1;
          console.log(
            `  [Fish ${String(beatNum).padStart(2, "0")}/${totalCueCount}] beat ${cue.beatId} (${res.cacheHit ? "cache" : "live"}, ${(res.bytes / 1024).toFixed(1)} KB)`
          );
          rawCueFiles.set(`${sIdx}:${cIdx}`, outWav);
        }
      }
      console.log(`[Fish] Done: ${totalCueCount - cacheHits} live synthesized, ${cacheHits} reused from cache.`);
    } else if (provider === "qwen3") {
      if (!fs.existsSync(venvPython)) {
        throw new Error(`Missing local MLX TTS venv at ${venvPython}. Run pip install mlx-audio soundfile first.`);
      }
      const batchManifest = [];
      for (let sIdx = 0; sIdx < scenes.length; sIdx += 1) {
        for (let cIdx = 0; cIdx < scenes[sIdx].cues.length; cIdx += 1) {
          const cue = scenes[sIdx].cues[cIdx];
          const outWav = path.join(tmpRoot, `s${sIdx}_c${cIdx}_raw.wav`);
          batchManifest.push({ beatId: cue.beatId, text: cue.text, outWav });
          rawCueFiles.set(`${sIdx}:${cIdx}`, outWav);
        }
      }
      const manifestPath = path.join(tmpRoot, "qwen3_manifest.json");
      fs.writeFileSync(manifestPath, JSON.stringify(batchManifest, null, 2), "utf8");

      const langMap = { zh: "Chinese", en: "English", ko: "Korean" };
      execFileSync(
        venvPython,
        [
          path.join(__dirname, "qwen3_tts_batch.py"),
          "--manifest",
          manifestPath,
          "--model",
          qwenModel,
          "--speaker",
          speaker,
          "--language",
          voiceProfile.qwenLanguage || langMap[locale] || "auto",
          "--instruct",
          instruct,
        ],
        {
          stdio: "inherit",
          env: {
            ...process.env,
            HF_ENDPOINT: process.env.HF_ENDPOINT || "https://hf-mirror.com",
            HF_HUB_DISABLE_XET: process.env.HF_HUB_DISABLE_XET || "1",
          },
        }
      );
    } else if (provider === "edge") {
      for (let sIdx = 0; sIdx < scenes.length; sIdx += 1) {
        for (let cIdx = 0; cIdx < scenes[sIdx].cues.length; cIdx += 1) {
          const cue = scenes[sIdx].cues[cIdx];
          const outMp3 = path.join(tmpRoot, `s${sIdx}_c${cIdx}_raw.mp3`);
          await synthesizeCueEdge(cue.text, outMp3);
          rawCueFiles.set(`${sIdx}:${cIdx}`, outMp3);
        }
      }
    } else {
      throw new Error(`Unsupported --provider "${provider}". Use "fish", "qwen3", or "edge".`);
    }

    // Stage 2: Trim silence, stitch per-scene audio with broadcast polish, and measure exact frame timings
    const sceneManifests = [];
    let globalCursorSec = 0;

    for (let sIdx = 0; sIdx < scenes.length; sIdx += 1) {
      const scene = scenes[sIdx];
      const leadPadSec = scene.leadPadSec ?? defaultLeadPadSec;
      const tailPadSec = scene.tailPadSec ?? defaultTailPadSec;
      const sceneAudioRel = `audio/${locale}/scene_${String(sIdx).padStart(2, "0")}_${scene.id}.mp3`;
      const sceneAudioAbs = path.join(VIDEO_ROOT, "public", sceneAudioRel);

      const concatParts = [];
      const leadWav = path.join(tmpRoot, `s${sIdx}_lead.wav`);
      buildSilenceWav(leadPadSec, leadWav);
      concatParts.push(leadWav);

      const cueEntries = [];
      let localCursorSec = leadPadSec;

      for (let cIdx = 0; cIdx < scene.cues.length; cIdx += 1) {
        const cue = scene.cues[cIdx];
        const rawPath = rawCueFiles.get(`${sIdx}:${cIdx}`);
        const cleanWav = path.join(tmpRoot, `s${sIdx}_c${cIdx}_clean.wav`);

        trimAndNormalizeCueToWav(rawPath, cleanWav);
        const speechDurSec = ffprobeDurationSec(cleanWav);

        const targetBeatDur = Math.max(speechDurSec, cue.minDurationSec ?? 0);
        const extraPad = Math.max(0, targetBeatDur - speechDurSec);
        const prePad = extraPad > 0.2 ? Math.min(0.35, extraPad * 0.35) : 0;
        const postPad = Math.max(0, extraPad - prePad);

        const beatStartSec = localCursorSec;
        if (prePad > 0.01) {
          const preWav = path.join(tmpRoot, `s${sIdx}_c${cIdx}_pre.wav`);
          buildSilenceWav(prePad, preWav);
          concatParts.push(preWav);
          localCursorSec += prePad;
        }

        const speechStartSec = localCursorSec;
        concatParts.push(cleanWav);
        localCursorSec += speechDurSec;
        const speechEndSec = localCursorSec;

        if (postPad > 0.01) {
          const postWav = path.join(tmpRoot, `s${sIdx}_c${cIdx}_post.wav`);
          buildSilenceWav(postPad, postWav);
          concatParts.push(postWav);
          localCursorSec += postPad;
        }

        const beatEndSec = localCursorSec;

        cueEntries.push({
          index: cIdx,
          beatId: cue.beatId,
          text: cue.text,
          subtitle: cue.subtitle || cue.text,
          visual: cue.visual,
          startSec: Number(speechStartSec.toFixed(3)),
          endSec: Number(speechEndSec.toFixed(3)),
          beatStartSec: Number(beatStartSec.toFixed(3)),
          beatEndSec: Number(beatEndSec.toFixed(3)),
          durationSec: Number((beatEndSec - beatStartSec).toFixed(3)),
          startFrame: Math.round(speechStartSec * fps),
          endFrame: Math.round(speechEndSec * fps),
          beatStartFrame: Math.round(beatStartSec * fps),
          beatEndFrame: Math.round(beatEndSec * fps),
        });

        if (cIdx < scene.cues.length - 1) {
          const gapSec = cue.pauseAfterSec ?? cueGapSec;
          const gapWav = path.join(tmpRoot, `s${sIdx}_gap${cIdx}.wav`);
          buildSilenceWav(gapSec, gapWav);
          concatParts.push(gapWav);
          localCursorSec += gapSec;
        }
      }

      if (tailPadSec > 0.01) {
        const tailWav = path.join(tmpRoot, `s${sIdx}_tail.wav`);
        buildSilenceWav(tailPadSec, tailWav);
        concatParts.push(tailWav);
        localCursorSec += tailPadSec;
      }

      const listPath = path.join(tmpRoot, `s${sIdx}_concat.txt`);
      fs.writeFileSync(
        listPath,
        concatParts.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join("\n"),
        "utf8"
      );

      execFileSync("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listPath,
        "-af",
        "highpass=f=75,acompressor=threshold=-18dB:ratio=2.2:attack=12:release=120,loudnorm=I=-16:TP=-1.5:LRA=9",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-b:a",
        "192k",
        sceneAudioAbs,
      ]);

      const measuredSceneSec = ffprobeDurationSec(sceneAudioAbs);
      const durationFrames = Math.ceil(measuredSceneSec * fps);
      const startSecGlobal = sIdx === 0 ? 0 : globalCursorSec - transitionFrames / fps;

      if (cueEntries.length > 0) {
        cueEntries[cueEntries.length - 1].beatEndFrame = durationFrames;
      }

      sceneManifests.push({
        id: scene.id,
        index: sIdx,
        audioSrc: sceneAudioRel,
        durationSec: Number(measuredSceneSec.toFixed(3)),
        durationFrames,
        globalStartSec: Number(startSecGlobal.toFixed(3)),
        cues: cueEntries,
      });

      globalCursorSec = startSecGlobal + durationFrames / fps;
      console.log(
        `  [OK] Scene ${String(sIdx).padStart(2, "0")} (${scene.id}): ${measuredSceneSec.toFixed(2)}s (${durationFrames}f, ${cueEntries.length} beats)`
      );
    }

    const totalFrames =
      sceneManifests.reduce((acc, s) => acc + s.durationFrames, 0) -
      Math.max(0, sceneManifests.length - 1) * transitionFrames;
    const totalSec = Number((totalFrames / fps).toFixed(3));

    const portal = loadPortalSnapshot(locale);
    const timeline = {
      schema: "rekart-arena-video-timeline/v2",
      generatedAt: new Date().toISOString(),
      locale,
      ttsEngines: [
        provider === "fish"
          ? `fish-audio:${fishConfig.model}`
          : provider === "qwen3"
            ? `qwen3-tts:${qwenModel}`
            : "edge-tts",
      ],
      voice:
        provider === "fish"
          ? fishConfig.referenceId || "fish-default"
          : provider === "qwen3"
            ? speaker
            : voiceProfile.edgeVoice,
      video: {
        ...VIDEO_CONFIG,
        totalFrames,
        totalSec,
      },
      scenes: sceneManifests,
      portal,
    };

    const timelinePath = path.join(generatedDir, `timeline.${locale}.json`);
    fs.writeFileSync(timelinePath, JSON.stringify(timeline, null, 2), "utf8");

    fs.writeFileSync(
      path.join(generatedDir, "active-timeline.ts"),
      `import timelineData from "./timeline.${locale}.json";\nexport const ACTIVE_TIMELINE = timelineData;\nexport type TimelineData = typeof timelineData;\n`,
      "utf8"
    );

    const srtBlocks = [];
    let srtIdx = 1;
    for (const s of sceneManifests) {
      for (const c of s.cues) {
        const gStart = s.globalStartSec + c.startSec;
        const gEnd = s.globalStartSec + c.endSec;
        srtBlocks.push(`${srtIdx}\n${formatSrtTime(gStart)} --> ${formatSrtTime(gEnd)}\n${c.subtitle}\n`);
        srtIdx += 1;
      }
    }
    const srtPath = path.join(outDir, `arena-intro-${locale}.srt`);
    fs.writeFileSync(srtPath, srtBlocks.join("\n"), "utf8");

    console.log(`\n[DONE] Timeline: ${timelinePath}`);
    console.log(`[DONE] Subtitles (external SRT): ${srtPath} (${srtIdx - 1} cues)`);
    console.log(`[DONE] Total duration: ${totalSec.toFixed(2)}s (${totalFrames} frames @ ${fps}fps) via ${provider} (${timeline.voice})`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[TTS ERROR]", err);
  process.exit(1);
});
