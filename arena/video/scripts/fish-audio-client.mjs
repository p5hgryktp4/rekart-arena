#!/usr/bin/env node
/**
 * Fish Audio S3 Pro (`POST /v1/tts` & `GET /model`) zero-dependency client + CLI helper.
 *
 * Official API contract (`https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech`):
 *   - Endpoint : `POST https://api.fish.audio/v1/tts`
 *   - Headers  : `Authorization: Bearer <FISH_API_KEY>`, `Content-Type: application/json`, `model: s3-pro`
 *                (supports `s3-pro` production default and `s3-pro-free` $0 dev tier)
 *   - Body     : `{ text, reference_id?, format: "wav", sample_rate: 44100, latency: "normal",
 *                   normalize: true, temperature, top_p, prosody: { speed, volume, normalize_loudness } }`
 *   - Note     : `language` is intentionally omitted for mixed-language scripts (e.g. zh + ReKart Arena / AI / GPU)
 *                per Fish Audio docs ("For text that mixes languages, leave it unset").
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const VIDEO_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_FISH_API_BASE = "https://api.fish.audio";
export const DEFAULT_FISH_MODEL = "s3-pro";
export const DEFAULT_FISH_CACHE_DIR = path.join(VIDEO_ROOT, ".cache", "fish-audio");

/**
 * Parse a simple `.env` / `.env.local` file without external deps.
 * Never overrides variables already present in `targetEnv`.
 */
export function loadLocalEnvFiles(videoRoot = VIDEO_ROOT, targetEnv = process.env) {
  const loadedFrom = [];
  for (const name of [".env.local", ".env"]) {
    const filePath = path.join(videoRoot, name);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (targetEnv[key] !== undefined && String(targetEnv[key]).length > 0) continue;
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      targetEnv[key] = val;
    }
    loadedFrom.push(filePath);
  }
  return loadedFrom;
}

function clampNumber(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function resolveFishConfig({
  locale = "zh",
  voiceProfile = {},
  cliModel = null,
  cliVoice = null,
  cliSpeed = null,
  cliTemperature = null,
  cliTopP = null,
  cliStyleTag = null,
  env = process.env,
} = {}) {
  const locUpper = String(locale || "zh").trim().toUpperCase();
  const apiKey = String(env.FISH_API_KEY || "").trim();
  const apiBase = String(env.FISH_API_BASE || DEFAULT_FISH_API_BASE).trim().replace(/\/+$/, "");
  const model = String(cliModel || env.FISH_AUDIO_MODEL || DEFAULT_FISH_MODEL).trim() || DEFAULT_FISH_MODEL;
  const referenceId = String(
    cliVoice ||
      env[`FISH_VOICE_ID_${locUpper}`] ||
      env.FISH_VOICE_ID ||
      voiceProfile.fishVoiceId ||
      ""
  ).trim();
  const speed = clampNumber(
    cliSpeed ?? env[`FISH_SPEED_${locUpper}`] ?? env.FISH_SPEED ?? voiceProfile.fishSpeed,
    1.05,
    0.5,
    2.0
  );
  const temperature = clampNumber(cliTemperature ?? env.FISH_TEMPERATURE, 0.7, 0.0, 1.0);
  const topP = clampNumber(cliTopP ?? env.FISH_TOP_P, 0.7, 0.0, 1.0);
  const styleTag = String(cliStyleTag ?? env.FISH_STYLE_TAG ?? voiceProfile.fishStyleTag ?? "").trim();

  return {
    locale: String(locale || "zh"),
    apiKey,
    apiBase,
    model,
    referenceId,
    speed,
    temperature,
    topP,
    styleTag,
  };
}

export function sanitizeFishSpokenText(text) {
  // Fish Audio S3 Pro's multi-speaker parser can treat `<prefix>：` as a speaker label
  // and drop the prefix or truncate early. Replace fullwidth colons with commas before synthesis
  // (leaving `glm-scripts.json` and timestamps like `20:00` untouched).
  return String(text || "").trim().replaceAll("：", "，");
}

export function formatFishTextWithStyle(text, styleTag = "") {
  const cleanText = sanitizeFishSpokenText(text);
  const rawTag = String(styleTag || "").trim();
  if (!rawTag) return cleanText;
  const bracketed = rawTag.startsWith("[") && rawTag.endsWith("]") ? rawTag : `[${rawTag}]`;
  if (cleanText.startsWith(bracketed)) return cleanText;
  return `${bracketed} ${cleanText}`;
}

export function estimateSpokenUnits(text) {
  const clean = String(text || "").replace(/\[[^\]]*\]/g, " ");
  const cjk = (clean.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const latinWords = (clean.match(/[A-Za-z0-9]+/g) || []).length;
  return cjk + latinWords * 2;
}

export function buildFishTtsRequest({ text, config }) {
  const effectiveText = formatFishTextWithStyle(text, config.styleTag);
  const body = {
    text: effectiveText,
    format: "wav",
    sample_rate: 44100,
    latency: "normal",
    normalize: true,
    temperature: config.temperature,
    top_p: config.topP,
    prosody: {
      speed: config.speed,
      volume: 0,
      normalize_loudness: true,
    },
  };
  if (config.referenceId) {
    body.reference_id = config.referenceId;
  }
  return {
    url: `${config.apiBase}/v1/tts`,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      model: config.model,
    },
    body,
  };
}

export function computeFishCacheKey({ text, config }) {
  const payload = JSON.stringify({
    v: 1,
    model: config.model,
    referenceId: config.referenceId || "",
    speed: config.speed,
    temperature: config.temperature,
    topP: config.topP,
    styleTag: config.styleTag || "",
    text: sanitizeFishSpokenText(text),
  });
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

function isValidWavBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 512 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  );
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function parseErrorDetail(resp) {
  try {
    const raw = await resp.text();
    try {
      const parsed = JSON.parse(raw);
      return parsed.message || parsed.reason || parsed.detail || raw.slice(0, 300);
    } catch {
      return raw.slice(0, 300);
    }
  } catch {
    return "";
  }
}

export async function synthesizeFishCue({
  text,
  outWavPath,
  config,
  cacheDir = DEFAULT_FISH_CACHE_DIR,
  useCache = true,
  maxRetries = 3,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!config || !config.apiKey) {
    throw new Error(
      "Missing FISH_API_KEY. Set FISH_API_KEY in arena/video/.env.local or your shell environment (https://fish.audio/app/api-keys)."
    );
  }

  const cacheKey = computeFishCacheKey({ text, config });
  const cachePath = path.join(cacheDir, `${cacheKey}.wav`);
  if (useCache && fs.existsSync(cachePath)) {
    const cachedBuf = fs.readFileSync(cachePath);
    if (isValidWavBuffer(cachedBuf)) {
      fs.mkdirSync(path.dirname(outWavPath), { recursive: true });
      fs.copyFileSync(cachePath, outWavPath);
      return { cacheHit: true, cacheKey, bytes: cachedBuf.length };
    }
  }

  const req = buildFishTtsRequest({ text, config });
  let lastErr = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const resp = await fetchImpl(req.url, {
        method: "POST",
        headers: req.headers,
        body: JSON.stringify(req.body),
      });

      if (resp.ok) {
        const arr = await resp.arrayBuffer();
        const buf = Buffer.from(arr);
        if (!isValidWavBuffer(buf)) {
          throw new Error(
            `Fish Audio returned invalid WAV payload (${buf.length} bytes, header="${buf.subarray(0, 16).toString("utf8")}")`
          );
        }
        const units = estimateSpokenUnits(text);
        const wavSec = Math.max(0.05, (buf.length - 44) / (44100 * 2));
        const maxUnitsPerSec = 7.8 * (Number(config.speed) || 1.0);
        if (units >= 12 && units / wavSec > maxUnitsPerSec && attempt < maxRetries) {
          lastErr = new Error(
            `Fish Audio output looks truncated (${wavSec.toFixed(2)}s for ${units} units, ${(units / wavSec).toFixed(1)} u/s); retrying`
          );
          await sleepMs(400 * (attempt + 1));
          continue;
        }
        if (useCache) {
          fs.mkdirSync(cacheDir, { recursive: true });
          const tmpCache = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
          fs.writeFileSync(tmpCache, buf);
          fs.renameSync(tmpCache, cachePath);
        }
        fs.mkdirSync(path.dirname(outWavPath), { recursive: true });
        fs.writeFileSync(outWavPath, buf);
        return { cacheHit: false, cacheKey, bytes: buf.length };
      }

      const detail = await parseErrorDetail(resp);
      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`Fish Audio auth failed (HTTP ${resp.status}): ${detail || "check FISH_API_KEY"}`);
      }
      if (resp.status === 402) {
        throw new Error(
          `Fish Audio insufficient API credits (HTTP 402)${detail ? `: ${detail}` : ""} (add API balance on fish.audio, or test at $0 with --fish-model s3-pro-free)`
        );
      }

      const retryable = resp.status === 408 || resp.status === 429 || resp.status >= 500;
      lastErr = new Error(`Fish Audio TTS HTTP ${resp.status}: ${detail || resp.statusText}`);
      if (!retryable || attempt >= maxRetries) {
        throw lastErr;
      }
      const retryAfterSec = Number(resp.headers && resp.headers.get ? resp.headers.get("retry-after") : 0);
      const waitMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(15_000, Math.round(retryAfterSec * 1000))
          : Math.min(8_000, 800 * 2 ** attempt);
      await sleepMs(waitMs);
    } catch (err) {
      lastErr = err;
      const msg = String((err && err.message) || err);
      const nonRetryable =
        msg.includes("HTTP 401") ||
        msg.includes("HTTP 402") ||
        msg.includes("HTTP 403") ||
        msg.includes("HTTP 400") ||
        msg.includes("HTTP 422") ||
        msg.includes("Missing FISH_API_KEY");
      if (nonRetryable || attempt >= maxRetries) {
        throw err;
      }
      await sleepMs(Math.min(8_000, 800 * 2 ** attempt));
    }
  }

  throw lastErr || new Error("Fish Audio synthesis failed");
}

export async function listFishVoices({
  apiKey,
  apiBase = DEFAULT_FISH_API_BASE,
  language = "zh",
  title = "",
  tags = [],
  selfOnly = false,
  licensed = false,
  sortBy = "task_count",
  pageSize = 20,
  pageNumber = 1,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) {
    throw new Error(
      "Missing FISH_API_KEY. Set FISH_API_KEY in arena/video/.env.local or your shell environment."
    );
  }
  const params = new URLSearchParams();
  params.set("page_size", String(Math.max(1, Math.min(100, Number(pageSize) || 20))));
  params.set("page_number", String(Math.max(1, Number(pageNumber) || 1)));
  if (selfOnly) {
    params.set("self", "true");
  } else {
    if (language) params.set("language", String(language));
    if (licensed) params.set("licensed", "true");
  }
  if (title) params.set("title", String(title));
  for (const t of Array.isArray(tags) ? tags : []) {
    if (String(t).trim()) params.append("tag", String(t).trim());
  }
  if (sortBy) params.set("sort_by", String(sortBy));

  const url = `${String(apiBase || DEFAULT_FISH_API_BASE).replace(/\/+$/, "")}/model?${params.toString()}`;
  const resp = await fetchImpl(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });
  if (!resp.ok) {
    const detail = await parseErrorDetail(resp);
    throw new Error(`Fish Audio list voices HTTP ${resp.status}: ${detail || resp.statusText}`);
  }
  const data = await resp.json();
  const items = Array.isArray(data && data.items) ? data.items : [];
  return {
    total: Number(data && data.total) || items.length,
    items: items.map((item) => ({
      id: String(item._id || item.id || ""),
      title: String(item.title || ""),
      author: String((item.author && item.author.nickname) || ""),
      languages: Array.isArray(item.languages) ? item.languages : [],
      tags: Array.isArray(item.tags) ? item.tags : [],
      taskCount: Number(item.task_count) || 0,
      likeCount: Number(item.like_count) || 0,
      licensed: Boolean(item.licensed),
      description: String(item.description || "").replace(/\s+/g, " ").slice(0, 100),
    })),
  };
}

function getCliFlag(args, name, fallback = null) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : fallback;
}

function hasCliFlag(args, name) {
  return args.includes(name);
}

async function runCli() {
  loadLocalEnvFiles(VIDEO_ROOT, process.env);
  const args = process.argv.slice(2);
  const cmd = args[0] || "help";

  if (cmd === "voices") {
    const locale = getCliFlag(args, "--locale", "zh");
    const lang = getCliFlag(args, "--language", locale);
    const title = getCliFlag(args, "--query", "");
    const tagRaw = getCliFlag(args, "--tag", "");
    const tags = tagRaw ? tagRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const selfOnly = hasCliFlag(args, "--self");
    const licensed = hasCliFlag(args, "--licensed");
    const pageSize = Number(getCliFlag(args, "--limit", "15")) || 15;
    const sortBy = getCliFlag(args, "--sort", title ? "score" : "task_count");
    const config = resolveFishConfig({ locale });
    const res = await listFishVoices({
      apiKey: config.apiKey,
      apiBase: config.apiBase,
      language: lang,
      title,
      tags,
      selfOnly,
      licensed,
      sortBy,
      pageSize,
    });
    console.log(`[Fish Audio] Found ${res.total} voices (showing ${res.items.length}, lang=${lang}, sort=${sortBy}):\n`);
    for (const v of res.items) {
      const langs = v.languages.join(",") || "-";
      const t = v.tags.slice(0, 4).join(", ");
      console.log(`  ${v.id}  |  ${v.title}  (by ${v.author || "?"} · uses=${v.taskCount} · langs=${langs}${t ? ` · tags=${t}` : ""})`);
      if (v.description) console.log(`    ${v.description}`);
    }
    return;
  }

  if (cmd === "sample") {
    const { SCENES_BY_LOCALE, VOICE_PROFILES } = await import("./script-data.mjs");
    const locale = getCliFlag(args, "--locale", "zh");
    const beatsCsv = getCliFlag(args, "--beats", "0.1,1.4,2.9");
    const beatIds = beatsCsv.split(",").map((s) => s.trim()).filter(Boolean);
    const config = resolveFishConfig({
      locale,
      voiceProfile: VOICE_PROFILES[locale] || {},
      cliModel: getCliFlag(args, "--fish-model", null),
      cliVoice: getCliFlag(args, "--voice", null),
      cliSpeed: getCliFlag(args, "--speed", null),
      cliStyleTag: getCliFlag(args, "--fish-style", null),
    });
    const useCache = !hasCliFlag(args, "--no-cache");
    const allCues = (SCENES_BY_LOCALE[locale] || []).flatMap((s) => s.cues);
    const selected = beatIds.map((id) => {
      const found = allCues.find((c) => c.beatId === id);
      if (!found) throw new Error(`Beat "${id}" not found in locale "${locale}"`);
      return found;
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-fish-sample-"));
    try {
      const parts = [];
      const gapWav = path.join(tmpDir, "gap.wav");
      execFileSync("ffmpeg", [
        "-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
        "-t", "0.45", "-c:a", "pcm_s16le", gapWav,
      ]);

      for (let i = 0; i < selected.length; i += 1) {
        const cue = selected[i];
        const rawWav = path.join(tmpDir, `beat_${i}_raw.wav`);
        const normWav = path.join(tmpDir, `beat_${i}_norm.wav`);
        const info = await synthesizeFishCue({ text: cue.text, outWavPath: rawWav, config, useCache });
        console.log(`  [${i + 1}/${selected.length}] beat ${cue.beatId} (${info.cacheHit ? "cache" : "live"}, ${info.bytes} B): ${cue.text}`);
        execFileSync("ffmpeg", [
          "-y", "-v", "error", "-i", rawWav,
          "-af", "aresample=48000", "-ac", "2", "-c:a", "pcm_s16le", normWav,
        ]);
        parts.push(normWav);
        if (i < selected.length - 1) parts.push(gapWav);
      }

      const listPath = path.join(tmpDir, "concat.txt");
      fs.writeFileSync(listPath, parts.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join("\n"), "utf8");
      const outDir = path.join(VIDEO_ROOT, "out");
      fs.mkdirSync(outDir, { recursive: true });
      const outMp3 = getCliFlag(args, "--out", path.join(outDir, `fish-sample-${locale}.mp3`));
      execFileSync("ffmpeg", [
        "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", listPath,
        "-af", "highpass=f=75,acompressor=threshold=-18dB:ratio=2.2:attack=12:release=120,loudnorm=I=-16:TP=-1.5:LRA=9",
        "-ar", "48000", "-ac", "2", "-b:a", "192k", outMp3,
      ]);
      console.log(`\n[DONE] Sample audio: ${outMp3} (model=${config.model}, voice=${config.referenceId || "default"}, speed=${config.speed})`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return;
  }

  console.log([
    "Fish Audio S3 Pro CLI helper for ReKart Arena Video Studio",
    "",
    "Usage:",
    "  node ./scripts/fish-audio-client.mjs voices [--locale zh] [--query <text>] [--tag male] [--self] [--limit 15]",
    "  node ./scripts/fish-audio-client.mjs sample [--locale zh] [--beats 0.1,1.4,2.9] [--voice <reference_id>] [--fish-model s3-pro|s3-pro-free] [--speed 1.06]",
    "",
    "Environment (or arena/video/.env.local):",
    "  FISH_API_KEY        Required Bearer token from https://fish.audio/app/api-keys",
    "  FISH_VOICE_ID_ZH    Preferred Chinese voice reference_id",
    "  FISH_AUDIO_MODEL    Default: s3-pro (use s3-pro-free for $0 dev tier)",
  ].join("\n"));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error("[FISH AUDIO ERROR]", err && err.message ? err.message : err);
    process.exit(1);
  });
}
