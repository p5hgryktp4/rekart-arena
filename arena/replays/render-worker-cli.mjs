#!/usr/bin/env node
/*
 * ReKart Arena — Self-Hosted Offline Replay Video Render Worker CLI (`X-108` M3).
 *
 * Pulls queued replay jobs from `arena/api` (`POST /v1/replays/queue/claim`)
 * using dedicated `REPLAY_PUBLISHER_SECRET`, renders 720p60 `chase_near`
 * MP4 + JPEG/WebP posters via `WebClient/scripts/record-replay-video.mjs` (SFX + Track BGM),
 * uploads public media artifacts to isolated `ARENA_MEDIA_R2` via `/v1/replays/:id/media/:kind`,
 * and publishes the entry to `#/replays` (`POST /v1/replays/publish`).
 *
 * Also supports one-shot local rendering & publishing (`--publish-local <file.ksvx>`).
 *
 * Usage:
 *   # Drain render queue once on Apple Silicon / GPU render host:
 *   REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/render-worker-cli.mjs \
 *     --once --endpoint https://api.arena.rekart.racing --overlay telemetry
 *
 *   # Continuous daemon polling every 10s:
 *   REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/render-worker-cli.mjs \
 *     --loop --poll-ms 10000 --endpoint https://api.arena.rekart.racing
 *
 *   # Render and publish a local `.ksvx` replay directly:
 *   REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/render-worker-cli.mjs \
 *     --publish-local arena/verify-physics/golden/village_R01.ksvx \
 *     --replay-id golden_village_R01 --board single_tt --team official-verified-ref \
 *     --kart whiteknightxun --endpoint https://api.arena.rekart.racing
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { isKsvxBinary, parseKsvxBytes } from "../../WebClient/public/play/ksvx-bin.js";
import {
  normalizeVideoEncoderPreference,
  packageMp4ToCmafHls,
  resolveRenderTempRoot,
  resolveReplayHlsLadder,
  resolveWorkerBitrateMbps,
} from "./video-pipeline.mjs";

export { resolveRenderTempRoot, resolveReplayHlsLadder, resolveWorkerBitrateMbps };

const __filename = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cachedDefaultRenderImpl = null;
async function resolveDefaultRenderImpl() {
  if (cachedDefaultRenderImpl) return cachedDefaultRenderImpl;
  const mod = await import("../../WebClient/scripts/record-replay-video.mjs");
  if (!mod || typeof mod.recordReplayVideo !== "function") {
    throw new Error("render-worker: WebClient/scripts/record-replay-video.mjs missing recordReplayVideo export");
  }
  cachedDefaultRenderImpl = mod.recordReplayVideo;
  return cachedDefaultRenderImpl;
}

let cachedDefaultBattleBroadcastPackager = null;
export async function resolveDefaultBattleBroadcastPackager() {
  if (cachedDefaultBattleBroadcastPackager) return cachedDefaultBattleBroadcastPackager;
  const mod = await import("../video/scripts/render-p5-tournament.mjs");
  if (!mod || typeof mod.packageArenaBattleBroadcast !== "function") {
    throw new Error("render-worker: arena/video/scripts/render-p5-tournament.mjs missing packageArenaBattleBroadcast export");
  }
  cachedDefaultBattleBroadcastPackager = mod.packageArenaBattleBroadcast;
  return cachedDefaultBattleBroadcastPackager;
}

let cachedDefaultTimeTrialBroadcastPackager = null;
export async function resolveDefaultTimeTrialBroadcastPackager() {
  if (cachedDefaultTimeTrialBroadcastPackager) return cachedDefaultTimeTrialBroadcastPackager;
  const mod = await import("../video/scripts/render-p5-tournament.mjs");
  if (!mod || typeof mod.packageArenaTimeTrialBroadcast !== "function") {
    throw new Error("render-worker: arena/video/scripts/render-p5-tournament.mjs missing packageArenaTimeTrialBroadcast export");
  }
  cachedDefaultTimeTrialBroadcastPackager = mod.packageArenaTimeTrialBroadcast;
  return cachedDefaultTimeTrialBroadcastPackager;
}

const VALID_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,119}$/;

export function normalizeReplayKartId(raw) {
  return String(raw || "").trim().toLowerCase();
}

function validateRenderEndpointUrl(rawEndpoint) {
  const trimmed = String(rawEndpoint || "").trim();
  if (!trimmed) throw new Error("render-worker: --endpoint is required");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`render-worker: invalid --endpoint URL "${trimmed}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("render-worker: --endpoint must not contain credentials");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`render-worker: --endpoint must use https:// for non-loopback host "${host}"`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

function assertSafeReplayJob(job) {
  const rid = String((job && job.replayId) || "").trim();
  if (!rid || rid.includes("..") || rid.includes("/") || rid.includes("\\") || !VALID_REPLAY_ID_RX.test(rid)) {
    throw new Error(`Refusing untrusted replay job replayId "${rid || "unknown"}"`);
  }
  const enc = encodeURIComponent(rid);
  const expectedSource = `/v1/replays/queue/${enc}/source`;
  const expectedVideo = `/v1/replays/${enc}/media/video`;
  const expectedChaseVideo = `/v1/replays/${enc}/media/video_chase`;
  const expectedHlsBase = `/v1/replays/${enc}/media/hls/primary`;
  const expectedHlsChaseBase = `/v1/replays/${enc}/media/hls/chase`;
  const expectedPoster = `/v1/replays/${enc}/media/poster`;
  const expectedPosterWebp = `/v1/replays/${enc}/media/poster_webp`;
  const expectedFail = `/v1/replays/queue/${enc}/fail`;
  if (
    String(job.sourceUrl || "") !== expectedSource ||
    String(job.videoUploadUrl || "") !== expectedVideo ||
    (job.videoChaseUploadUrl && String(job.videoChaseUploadUrl) !== expectedChaseVideo) ||
    (job.chaseVideoUploadUrl && String(job.chaseVideoUploadUrl) !== expectedChaseVideo) ||
    (job.hlsUploadBaseUrl && String(job.hlsUploadBaseUrl) !== expectedHlsBase) ||
    (job.hlsChaseUploadBaseUrl && String(job.hlsChaseUploadBaseUrl) !== expectedHlsChaseBase) ||
    String(job.posterUploadUrl || "") !== expectedPoster ||
    (job.posterWebpUploadUrl && String(job.posterWebpUploadUrl) !== expectedPosterWebp) ||
    (job.failUrl && String(job.failUrl) !== expectedFail) ||
    (job.publishUrl && String(job.publishUrl) !== "/v1/replays/publish")
  ) {
    throw new Error(`Refusing untrusted replay job URLs for ${rid}`);
  }
  return rid;
}

export const DEFAULT_REPLAY_MULTIPART_THRESHOLD_BYTES = 64 * 1024 * 1024;
export const DEFAULT_REPLAY_MULTIPART_PART_BYTES = 16 * 1024 * 1024;
export const DEFAULT_RENDER_WIDTH = 1920;
export const DEFAULT_RENDER_HEIGHT = 1080;
export const DEFAULT_RENDER_FPS = 60;
export const DEFAULT_RENDER_BITRATE_MBPS = 10;
export const DEFAULT_RENDER_POST_HOLD_SEC = 3.0;
export const DEFAULT_SMOOTHNESS_RENDER_RETRIES = 2;
export const DEFAULT_HTTP_RETRY_ATTEMPTS = 3;
export const DEFAULT_STALE_RENDER_TMP_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export function isRetryableSmoothnessGateError(err) {
  const msg = String((err && err.message) || err || "");
  return /video smoothness gate failed/i.test(msg);
}

export function isRetryableHttpStatus(status) {
  const code = Number(status) || 0;
  return code >= 500 || code === 408 || code === 429;
}

/**
 * Execute an HTTP JSON request with bounded retries for:
 *   - network / socket exceptions (`TypeError: fetch failed`, reset mid-flight)
 *   - transient HTTP statuses (`408`, `429`, `>= 500`)
 *   - truncated / empty HTTP 2xx bodies (`res.ok && (!body || typeof body !== "object")`,
 *     e.g. gateway connection reset after `HTTP 200` headers arrive)
 *
 * Non-retryable `4xx` responses or explicit `{ ok: false }` JSON errors on `4xx` fail immediately.
 */
export async function fetchJsonWithRetry(
  fetchImpl,
  url,
  init,
  {
    label = "HTTP request",
    maxAttempts = DEFAULT_HTTP_RETRY_ATTEMPTS,
    retryDelayMs = 350,
    requireOkField = true,
  } = {},
) {
  const attempts = Math.max(1, Math.min(6, Math.trunc(Number(maxAttempts) || DEFAULT_HTTP_RETRY_ATTEMPTS)));
  const baseDelay = Math.max(0, Math.trunc(Number(retryDelayMs) ?? 350));
  let lastErr = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, init);
      const body = await res.json().catch(() => null);
      const hasValidBody = Boolean(body && typeof body === "object" && (!requireOkField || body.ok));
      if (res.ok && hasValidBody) {
        return { res, body };
      }
      // HTTP 2xx with null/non-object body indicates mid-stream body truncation; treat as transient!
      const truncatedOkBody = res.ok && (!body || typeof body !== "object");
      const retryable = isRetryableHttpStatus(res.status) || truncatedOkBody;
      lastErr = new Error(`${label} (HTTP ${res.status}): ${JSON.stringify(body)}`);
      lastErr.status = res.status;
      if (!retryable) {
        lastErr.nonRetryable = true;
        throw lastErr;
      }
      if (attempt >= attempts) throw lastErr;
    } catch (err) {
      lastErr = err;
      if (err && err.nonRetryable) throw err;
      if (attempt >= attempts) throw err;
    }
    if (baseDelay > 0) {
      await sleep(baseDelay * attempt);
    }
  }
  throw lastErr;
}

const STALE_RENDER_TMP_PREFIXES = [
  "rekart-render-job-",
  "rekart-client-rec-",
  "rk-client-cap-",
  "rk-client-rec-work-",
  "rekart-concat-",
  "rekart-pub-local-",
];

export const ACTIVE_RENDER_MARKER_FILENAME = ".rekart-render-worker-active.json";

function writeActiveRenderJobMarkers(roots, payload) {
  const paths = [];
  const text = `${JSON.stringify(payload)}\n`;
  for (const r of new Set(roots.filter(Boolean))) {
    try {
      const p = path.join(r, ACTIVE_RENDER_MARKER_FILENAME);
      const tmp = `${p}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, text, "utf8");
      fs.renameSync(tmp, p);
      paths.push(p);
    } catch {
      // non-fatal
    }
  }
  return paths;
}

function removeActiveRenderJobMarkers(paths) {
  for (const p of paths || []) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Detect concurrent heavy Arena compute jobs (`judge-runner-cli.mjs`, `battle-runner-cli.mjs`,
 * `release-arena.mjs`) on the same shared host so real-time 60fps browser capture waits for
 * multi-core judge/release bursts to settle instead of dropping frames or starving judge workers.
 */
export function hasConcurrentLocalComputeBurst() {
  if (process.platform !== "darwin" && process.platform !== "linux") return false;
  try {
    const out = execFileSync(
      "pgrep",
      ["-f", "arena/judge/(judge-runner-cli|battle-runner-cli)\\.mjs|WebClient/scripts/release-arena\\.mjs"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

async function waitForLocalComputeQuiet({ maxWaitMs = 5 * 60_000, pollMs = 4_000, replayId = "" } = {}) {
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  let logged = false;
  while (Date.now() < deadline && hasConcurrentLocalComputeBurst()) {
    if (!logged) {
      console.log(
        `[render-worker] deferring real-time capture of ${replayId || "job"} while local judge/release burst is active...`,
      );
      logged = true;
    }
    await sleep(pollMs);
  }
}

export function pruneStaleRenderTempDirs(
  tempRoot,
  { maxAgeMs = DEFAULT_STALE_RENDER_TMP_MAX_AGE_MS, nowMs = Date.now() } = {},
) {
  if (!tempRoot || !fs.existsSync(tempRoot)) return 0;
  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(tempRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    if (!ent || !ent.isDirectory()) continue;
    if (!STALE_RENDER_TMP_PREFIXES.some((p) => ent.name.startsWith(p))) continue;
    const fullPath = path.join(tempRoot, ent.name);
    try {
      const st = fs.statSync(fullPath);
      if (nowMs - Number(st.mtimeMs || 0) >= maxAgeMs) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // ignore concurrent cleanup
    }
  }
  return removed;
}

function normalizePostHoldSec(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_RENDER_POST_HOLD_SEC;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_RENDER_POST_HOLD_SEC;
  return n;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256FileHex(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export async function uploadMediaBinary({
  baseUrl,
  uploadPath,
  authHeaders,
  filePath,
  contentType,
  fetchImpl = globalThis.fetch,
  multipartThresholdBytes = DEFAULT_REPLAY_MULTIPART_THRESHOLD_BYTES,
  partSize = DEFAULT_REPLAY_MULTIPART_PART_BYTES,
  maxAttempts = DEFAULT_HTTP_RETRY_ATTEMPTS,
  retryDelayMs = 350,
}) {
  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  const sha = sha256FileHex(filePath);
  const isVideoUpload = /\/media\/(video|video_chase)$/.test(String(uploadPath || ""));

  if (isVideoUpload && totalBytes > multipartThresholdBytes) {
    const { body: initBody } = await fetchJsonWithRetry(
      fetchImpl,
      `${baseUrl}${uploadPath}/multipart/init`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          totalBytes,
          sha256: sha,
          partSize,
        }),
      },
      {
        label: `Multipart init failed (${uploadPath}/multipart/init)`,
        maxAttempts,
        retryDelayMs,
      },
    );
    if (!initBody.uploadId) {
      throw new Error(`Multipart init missing uploadId (${uploadPath}/multipart/init): ${JSON.stringify(initBody)}`);
    }
    const uploadId = String(initBody.uploadId);
    const resolvedPartSize = Number(initBody.partSize) || partSize;
    const encUploadId = encodeURIComponent(uploadId);
    const parts = [];
    const fd = fs.openSync(filePath, "r");
    try {
      let offset = 0;
      let partNumber = 1;
      while (offset < totalBytes) {
        const len = Math.min(resolvedPartSize, totalBytes - offset);
        const buf = Buffer.allocUnsafe(len);
        let filled = 0;
        while (filled < len) {
          const n = fs.readSync(fd, buf, filled, len - filled, offset + filled);
          if (n <= 0) break;
          filled += n;
        }
        const slice = filled === len ? buf : buf.subarray(0, filled);
        const partSha = sha256Hex(slice);
        const { body: partBody } = await fetchJsonWithRetry(
          fetchImpl,
          `${baseUrl}${uploadPath}/multipart/${encUploadId}/part/${partNumber}`,
          {
            method: "PUT",
            headers: {
              ...authHeaders,
              "Content-Type": "application/octet-stream",
              "X-Content-Sha256": partSha,
            },
            body: slice,
          },
          {
            label: `Multipart part ${partNumber} upload failed`,
            maxAttempts,
            retryDelayMs,
          },
        );
        if (!partBody.etag) {
          throw new Error(`Multipart part ${partNumber} upload missing etag: ${JSON.stringify(partBody)}`);
        }
        parts.push({ partNumber, etag: partBody.etag });
        offset += filled;
        partNumber += 1;
      }
      const { body: completeBody } = await fetchJsonWithRetry(
        fetchImpl,
        `${baseUrl}${uploadPath}/multipart/${encUploadId}/complete`,
        {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ parts }),
        },
        {
          label: "Multipart complete failed",
          maxAttempts,
          retryDelayMs,
        },
      );
      return { ...completeBody, sha256: sha, bytes: totalBytes, multipartParts: parts.length };
    } catch (err) {
      await fetchImpl(`${baseUrl}${uploadPath}/multipart/${encUploadId}/abort`, {
        method: "POST",
        headers: authHeaders,
      }).catch(() => {});
      throw err;
    } finally {
      fs.closeSync(fd);
    }
  }

  const bytes = fs.readFileSync(filePath);
  const { body } = await fetchJsonWithRetry(
    fetchImpl,
    `${baseUrl}${uploadPath}`,
    {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": contentType,
        "X-Content-Sha256": sha,
      },
      body: bytes,
    },
    {
      label: `Media upload failed (${uploadPath})`,
      maxAttempts,
      retryDelayMs,
    },
  );
  return { ...body, sha256: sha, bytes: bytes.byteLength };
}

export const DEFAULT_HLS_UPLOAD_CONCURRENCY = 6;

/**
 * Upload a packaged CMAF HLS VOD directory (`init.mp4`, `seg_*.m4s`, sub-playlists,
 * and finally `master.m3u8` as atomic commit) to `/v1/replays/:id/media/hls/:variant/:relPath`.
 */
export async function uploadHlsBundle({
  baseUrl,
  uploadBasePath,
  authHeaders,
  hlsBundle,
  fetchImpl = globalThis.fetch,
  concurrency = DEFAULT_HLS_UPLOAD_CONCURRENCY,
  maxAttempts = DEFAULT_HTTP_RETRY_ATTEMPTS,
  retryDelayMs = 300,
}) {
  if (!hlsBundle || !hlsBundle.bundleId || !Array.isArray(hlsBundle.files) || hlsBundle.files.length === 0) {
    throw new Error("uploadHlsBundle: valid packaged HLS bundle is required");
  }
  const cleanBasePath = String(uploadBasePath || "").replace(/\/+$/, "");
  const nonMaster = [];
  let masterFile = null;
  for (const f of hlsBundle.files) {
    if (f.relPath === "master.m3u8") masterFile = f;
    else nonMaster.push(f);
  }
  if (!masterFile) {
    throw new Error("uploadHlsBundle: HLS bundle missing master.m3u8");
  }

  const uploadOne = async (fileRec, extraHeaders = {}) => {
    const bytes = fs.readFileSync(fileRec.absPath);
    const sha = fileRec.sha256 || sha256Hex(bytes);
    const url = `${baseUrl}${cleanBasePath}/${fileRec.relPath}`;
    const { body } = await fetchJsonWithRetry(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": fileRec.contentType || "application/octet-stream",
          "X-Content-Sha256": sha,
          "X-Hls-Bundle-Id": hlsBundle.bundleId,
          ...extraHeaders,
        },
        body: bytes,
      },
      {
        label: `HLS upload failed (${cleanBasePath}/${fileRec.relPath})`,
        maxAttempts,
        retryDelayMs,
      },
    );
    return body;
  };

  const workers = Math.max(1, Math.min(12, Math.trunc(Number(concurrency) || DEFAULT_HLS_UPLOAD_CONCURRENCY)));
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(workers, Math.max(1, nonMaster.length)) }, async () => {
      while (nextIdx < nonMaster.length) {
        const cur = nonMaster[nextIdx];
        nextIdx += 1;
        await uploadOne(cur);
      }
    }),
  );

  // Commit master.m3u8 strictly AFTER every segment & sub-playlist has landed in R2
  const masterBody = await uploadOne(masterFile, {
    "X-Hls-Total-Bytes": String(hlsBundle.totalBytes || 0),
    "X-Hls-File-Count": String(hlsBundle.fileCount || hlsBundle.files.length),
  });

  return {
    url: masterBody.url,
    r2Key: masterBody.r2Key || null,
    bundleId: hlsBundle.bundleId,
    totalBytes: Number(hlsBundle.totalBytes) || 0,
    fileCount: Number(hlsBundle.fileCount) || hlsBundle.files.length,
    variants: Array.isArray(hlsBundle.variants) ? hlsBundle.variants : [],
  };
}

/**
 * Parse a raw `.ksvx` / `.ksvx.gz` buffer (JSON or KXB1 binary) into a KSVX doc.
 */
export function parseKsvxReplayDocBuffer(rawBuf) {
  const raw = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  const unpacked =
    raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
  if (isKsvxBinary(unpacked)) {
    const parsed = parseKsvxBytes(unpacked);
    if (!parsed.ok || !parsed.doc) {
      throw new Error(
        `render-worker: invalid KXB1 .ksvx (${(parsed.errors || []).join("; ") || "decode failed"})`,
      );
    }
    return parsed.doc;
  }
  return JSON.parse(unpacked.toString("utf8"));
}

/**
 * Arena battle automatic recording requirement:
 *   battle replays are rendered twice — (1) 追尾近景 + 自动跟拍
 *   (mode: chase_near, autoFollow: true), and (2) champion fixed 追尾近景
 *   (mode: chase_near, autoFollow: false, povIndex: champion racer slot).
 * Non-battle replays keep the single primary render (chase_near, autoFollow: false).
 */
export function analyzeKsvxReplayForRender(doc, options = {}) {
  const cars = Array.isArray(doc && doc.cars) ? doc.cars : [];
  const mode = String(doc && doc.mode ? doc.mode : "").trim().toLowerCase();
  const battleBoard = /^battle_/i.test(String(options && options.board ? options.board : "").trim());
  const isBattle =
    cars.length >= 2 &&
    (mode === "battle" ||
      battleBoard ||
      (mode !== "ghost" &&
        mode !== "tt" &&
        mode !== "time_attack" &&
        mode !== "vs_ghost"));
  if (!isBattle || cars.length === 0) {
    return {
      isBattle: false,
      champion: null,
      renderModes: [
        { key: "primary", role: "primary", mode: "chase_near", autoFollow: false, povIndex: 0, cameraMode: "chase_near" },
      ],
    };
  }

  const fields = Array.isArray(doc.frameFields) ? doc.frameFields : [];
  let lapFieldIdx = fields.indexOf("lap");
  let lapProgressIdx = fields.indexOf("lapProgress");
  if (lapFieldIdx < 0) lapFieldIdx = 22;
  if (lapProgressIdx < 0) lapProgressIdx = 23;
  const durationFallback = Math.max(1, Number(doc.durationMs) || 1);

  const rows = cars.map((car, docIndex) => {
    const frames = Array.isArray(car && car.frames) ? car.frames : [];
    const last = frames.length ? frames[frames.length - 1] : null;
    const finished =
      Boolean(car && car.finished === true) ||
      String(car && car.status ? car.status : "").toLowerCase() === "finished";
    const rawFinishMs = Number(car && car.finishMs);
    const finishMs =
      Number.isFinite(rawFinishMs) && rawFinishMs > 0
        ? rawFinishMs
        : finished
          ? durationFallback
          : Infinity;
    const rank =
      Number.isInteger(car && car.rank) && car.rank > 0 ? Number(car.rank) : null;
    const finalLap = Number.isFinite(Number(car && car.finalLap))
      ? Number(car.finalLap)
      : last && Number.isFinite(Number(last[lapFieldIdx]))
        ? Number(last[lapFieldIdx])
        : 0;
    const lapProgress = Number.isFinite(Number(car && car.finalLapProgress))
      ? Number(car.finalLapProgress)
      : last && Number.isFinite(Number(last[lapProgressIdx]))
        ? Number(last[lapProgressIdx])
        : 0;
    const rawDistance = Number(car && car.totalDistance);
    const totalDistance = Number.isFinite(rawDistance) ? rawDistance : null;
    const progress =
      totalDistance !== null
        ? totalDistance
        : finalLap + Math.max(0, Math.min(1, lapProgress));
    return {
      car,
      docIndex,
      finished,
      finishMs,
      rank,
      progress,
      label: String((car && (car.label || car.team)) || `Car ${docIndex + 1}`).slice(0, 64),
    };
  });

  const hasRank = rows.some((r) => r.rank !== null);
  const hasFinished = rows.some((r) => r.finished);
  const sorted = rows.slice().sort((a, b) => {
    if (hasRank) {
      const ar = a.rank === null ? Number.MAX_SAFE_INTEGER : a.rank;
      const br = b.rank === null ? Number.MAX_SAFE_INTEGER : b.rank;
      if (ar !== br) return ar - br;
    }
    if (hasFinished) {
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (a.finished && a.finishMs !== b.finishMs) return a.finishMs - b.finishMs;
    }
    if (Math.abs(b.progress - a.progress) > 1e-9) return b.progress - a.progress;
    return a.docIndex - b.docIndex;
  });
  const championRow = sorted[0];

  // Replay Theater racer slot order mirrors raceReplayToTapeRecords(): the
  // player-designated car (explicit isPlayer, else doc index 0) is sorted first,
  // all remaining cars keep their document order.
  const hasExplicitPlayer = cars.some((c) => c && c.isPlayer === true);
  const slotOrder = cars.map((car, docIndex) => ({
    docIndex,
    isPlayer: hasExplicitPlayer ? Boolean(car && car.isPlayer === true) : docIndex === 0,
  }));
  slotOrder.sort((a, b) => {
    if (a.isPlayer === b.isPlayer) return 0;
    return a.isPlayer ? -1 : 1;
  });
  const championSlotIndex = Math.max(
    0,
    slotOrder.findIndex((entry) => entry.docIndex === championRow.docIndex),
  );
  const championCar = championRow.car || {};
  const champion = {
    docIndex: championRow.docIndex,
    carIndex: Number.isInteger(championCar.carIndex)
      ? championCar.carIndex
      : championRow.docIndex,
    slotIndex: championSlotIndex,
    label: championRow.label,
    finishMs:
      Number.isFinite(championRow.finishMs) && championRow.finishMs !== Infinity
        ? Math.round(championRow.finishMs)
        : null,
    finished: championRow.finished,
  };

  return {
    isBattle: true,
    champion,
    renderModes: [
      {
        key: "primary",
        role: "primary",
        mode: "chase_near",
        autoFollow: true,
        povIndex: 0,
        cameraMode: "chase_near",
      },
      {
        key: "champion_chase",
        role: "champion_chase",
        mode: "chase_near",
        autoFollow: false,
        povIndex: championSlotIndex,
        cameraMode: "chase_near",
      },
    ],
  };
}

/**
 * Claim, render, verify, upload, and publish up to `maxJobs` queued Time Trial replays.
 */
export async function runReplayRenderWorkerCycle({
  endpoint,
  secret,
  workerId = os.hostname() || "arena-render-node",
  overlay = "client-replay-theater",
  width = DEFAULT_RENDER_WIDTH,
  height = DEFAULT_RENDER_HEIGHT,
  fps = DEFAULT_RENDER_FPS,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
  postHoldSec = DEFAULT_RENDER_POST_HOLD_SEC,
  includeBgm = true,
  includeOpener = true,
  includeOutro = true,
  includeHls = true,
  defaultKart = "",
  driver = "",
  paint = null,
  boards = null,
  leaseMs = 20 * 60 * 1000,
  maxJobs = 10,
  maxSmoothnessRetries = DEFAULT_SMOOTHNESS_RENDER_RETRIES,
  smoothnessRetryDelayMs = 1500,
  httpRetryAttempts = DEFAULT_HTTP_RETRY_ATTEMPTS,
  httpRetryDelayMs = 350,
  webClientUrl = "",
  browserPath = "",
  headless = true,
  fetchImpl = globalThis.fetch,
  renderImpl = null,
  packageBattleBroadcastImpl = undefined,
  packageTimeTrialBroadcastImpl = undefined,
  packageHlsImpl = undefined,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: --secret / REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const cleanSmoothnessRetries = Math.max(0, Math.min(4, Math.trunc(Number(maxSmoothnessRetries) ?? DEFAULT_SMOOTHNESS_RENDER_RETRIES)));
  const cleanSmoothnessDelayMs = Math.max(0, Math.trunc(Number(smoothnessRetryDelayMs) ?? 1500));
  const usingDefaultRenderer = typeof renderImpl !== "function";
  const activeRenderImpl = usingDefaultRenderer ? await resolveDefaultRenderImpl() : renderImpl;
  const activeBattlePackager =
    typeof packageBattleBroadcastImpl === "function"
      ? packageBattleBroadcastImpl
      : packageBattleBroadcastImpl === null || !usingDefaultRenderer
        ? null
        : await resolveDefaultBattleBroadcastPackager();
  const activeTimeTrialPackager =
    typeof packageTimeTrialBroadcastImpl === "function"
      ? packageTimeTrialBroadcastImpl
      : packageTimeTrialBroadcastImpl === null || !usingDefaultRenderer
        ? null
        : await resolveDefaultTimeTrialBroadcastPackager();
  const activeHlsPackager =
    typeof packageHlsImpl === "function"
      ? packageHlsImpl
      : packageHlsImpl === null || !includeHls || !usingDefaultRenderer
        ? null
        : packageMp4ToCmafHls;

  const authHeaders = {
    Authorization: `Bearer ${String(secret).trim()}`,
    Accept: "application/json",
  };
  const tempRoot = resolveRenderTempRoot(tmpDir);
  pruneStaleRenderTempDirs(tempRoot);
  if (tempRoot !== os.tmpdir()) {
    pruneStaleRenderTempDirs(os.tmpdir());
  }
  const processed = [];

  for (let i = 0; i < maxJobs; i += 1) {
    const { body: claimDoc } = await fetchJsonWithRetry(
      fetchImpl,
      `${base}/v1/replays/queue/claim`,
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          workerId,
          leaseMs,
          ...(Array.isArray(boards) && boards.length > 0 ? { boards } : {}),
        }),
      },
      {
        label: "Replay queue claim failed",
        maxAttempts: httpRetryAttempts,
        retryDelayMs: httpRetryDelayMs,
        requireOkField: false,
      },
    );
    if (!claimDoc || !claimDoc.job) {
      break;
    }

    const job = claimDoc.job;
    const safeReplayId = assertSafeReplayJob(job);
    const effectiveBitrateMbps = resolveWorkerBitrateMbps({
      width,
      height,
      bitrateMbps,
      default1080pMbps: DEFAULT_RENDER_BITRATE_MBPS,
    });
    const workDir = fs.mkdtempSync(path.join(tempRoot, "rekart-render-job-"));
    const activeMarkers = writeActiveRenderJobMarkers([os.tmpdir(), tempRoot], {
      pid: process.pid,
      replayId: safeReplayId,
      startedAtMs: Date.now(),
    });
    try {
      let srcRes = null;
      let srcBytes = null;
      let expectedGzSha = "";
      for (let dlAttempt = 1; dlAttempt <= Math.max(1, httpRetryAttempts); dlAttempt += 1) {
        try {
          srcRes = await fetchImpl(`${base}${job.sourceUrl}`, {
            method: "GET",
            headers: authHeaders,
          });
          if (isRetryableHttpStatus(srcRes.status)) {
            throw new Error(`Transient source download HTTP ${srcRes.status} for ${job.replayId}`);
          }
          if (!srcRes.ok) break;
          srcBytes = Buffer.from(await srcRes.arrayBuffer());
          expectedGzSha = String(srcRes.headers.get("X-Ksvx-Gzip-Sha256") || "").trim().toLowerCase();
          if (expectedGzSha && sha256Hex(srcBytes) !== expectedGzSha) {
            throw new Error(`Source .ksvx.gz SHA-256 mismatch for ${job.replayId}`);
          }
          break;
        } catch (dlErr) {
          if (dlAttempt >= Math.max(1, httpRetryAttempts)) throw dlErr;
          if (httpRetryDelayMs > 0) await sleep(httpRetryDelayMs * dlAttempt);
        }
      }
      if (!srcRes || !srcRes.ok) {
        const status = srcRes ? srcRes.status : 0;
        if (job.failUrl) {
          await fetchJsonWithRetry(
            fetchImpl,
            `${base}${job.failUrl}`,
            {
              method: "POST",
              headers: { ...authHeaders, "Content-Type": "application/json" },
              body: JSON.stringify({ reason: `Source download HTTP ${status}` }),
            },
            {
              label: `Fail callback (${job.replayId})`,
              maxAttempts: httpRetryAttempts,
              retryDelayMs: httpRetryDelayMs,
              requireOkField: false,
            },
          ).catch(() => null);
        }
        processed.push({ replayId: job.replayId, status: "render_failed", error: `HTTP ${status}` });
        continue;
      }
      const isGz = srcBytes.length >= 2 && srcBytes[0] === 0x1f && srcBytes[1] === 0x8b;
      const ksvxPath = path.join(workDir, isGz ? "source.ksvx.gz" : "source.ksvx");
      fs.writeFileSync(ksvxPath, srcBytes);

      let replayAnalysis;
      try {
        const sourceDoc = parseKsvxReplayDocBuffer(srcBytes);
        replayAnalysis = analyzeKsvxReplayForRender(sourceDoc, { board: job.board });
      } catch (parseErr) {
        const msg = String(parseErr?.message || parseErr).slice(0, 280);
        if (job.failUrl) {
          await fetchImpl(`${base}${job.failUrl}`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ reason: `Source .ksvx parse failed: ${msg}` }),
          });
        }
        processed.push({ replayId: job.replayId, status: "render_failed", error: msg });
        continue;
      }
      const isBattleReplay = Boolean(replayAnalysis.isBattle && replayAnalysis.champion);

      const outMp4Path = path.join(workDir, `${safeReplayId}.mp4`);
      const outChaseMp4Path = path.join(workDir, `${safeReplayId}.champion_chase.mp4`);
      const useBattleBroadcast = Boolean(isBattleReplay && activeBattlePackager);
      const useTimeTrialBroadcast = Boolean(!isBattleReplay && activeTimeTrialPackager);
      const rawPrimaryMp4Path = useBattleBroadcast
        ? path.join(workDir, `${safeReplayId}.raw_primary.mp4`)
        : useTimeTrialBroadcast
          ? path.join(workDir, `${safeReplayId}.raw_tt.mp4`)
          : outMp4Path;
      const rawChaseMp4Path = useBattleBroadcast
        ? path.join(workDir, `${safeReplayId}.raw_champion_chase.mp4`)
        : outChaseMp4Path;
      const outPosterJpg = path.join(workDir, `${safeReplayId}.poster.jpg`);
      const outPosterWebp = path.join(workDir, `${safeReplayId}.poster.webp`);

      let renderResult = null;
      let chaseRenderResult = null;
      try {
        for (const variant of replayAnalysis.renderModes) {
          const isChase = variant.role === "champion_chase";
          const delegatePoster = isChase || useBattleBroadcast || useTimeTrialBroadcast;
          const useBroadcastLaunch = useBattleBroadcast || useTimeTrialBroadcast;
          const opts = {
            ksvx: ksvxPath,
            out: isChase ? rawChaseMp4Path : rawPrimaryMp4Path,
            poster: delegatePoster ? "" : outPosterJpg,
            posterWebp: delegatePoster ? "" : outPosterWebp,
            noPoster: delegatePoster,
            overlay,
            mode: variant.mode,
            autoFollow: Boolean(variant.autoFollow),
            povIndex: variant.povIndex,
            kart: isBattleReplay
              ? ""
              : (normalizeReplayKartId(job.kartId) && normalizeReplayKartId(job.kartId) !== "demo_kart"
                  ? normalizeReplayKartId(job.kartId)
                  : normalizeReplayKartId(defaultKart)),
            driver: isBattleReplay ? "" : driver,
            paint: isBattleReplay ? null : paint,
            ...(!isBattleReplay && job.driverId ? { preferredDriver: job.driverId } : {}),
            ...(!isBattleReplay && Number.isInteger(job.officialColorId) ? { preferredPaint: job.officialColorId } : {}),
            team: isBattleReplay ? "" : (job.team || ""),
            trackName: "",
            kartName: "",
            engine: job.engineId || "rekart_phys",
            tag: isBattleReplay ? "" : (job.tasTag || "AI"),
            width,
            height,
            fps,
            bitrateMbps: effectiveBitrateMbps,
            encoder,
            tmpDir,
            crf: 23,
            preRollSec: useBroadcastLaunch ? 0.15 : 0.5,
            postHoldSec: useBattleBroadcast ? 1.5 : normalizePostHoldSec(postHoldSec),
            ...(useBroadcastLaunch ? { countdown: true, countdownMs: 3000 } : {}),
            includeBgm,
            url: webClientUrl,
            browserPath,
            headless,
            json: true,
          };
          let result = null;
          const totalVariantAttempts = 1 + cleanSmoothnessRetries;
          for (let rAttempt = 1; rAttempt <= totalVariantAttempts; rAttempt += 1) {
            try {
              if (usingDefaultRenderer) {
                await waitForLocalComputeQuiet({ replayId: safeReplayId });
              }
              if (rAttempt > 1) {
                for (const staleOut of [opts.out, outPosterJpg, outPosterWebp]) {
                  if (staleOut) fs.rmSync(staleOut, { force: true });
                }
                if (cleanSmoothnessDelayMs > 0) {
                  await sleep(cleanSmoothnessDelayMs);
                }
              }
              result = await activeRenderImpl(opts);
              break;
            } catch (variantErr) {
              if (rAttempt < totalVariantAttempts && isRetryableSmoothnessGateError(variantErr)) {
                const dropMsg = String(variantErr?.message || variantErr).slice(0, 220);
                console.warn(
                  `[render-worker] transient smoothness failure on ${job.replayId} (${variant.role}, attempt ${rAttempt}/${totalVariantAttempts}): ${dropMsg}; retrying locally...`,
                );
                continue;
              }
              throw variantErr;
            }
          }
          if (isChase) chaseRenderResult = result;
          else renderResult = result;
        }
        if (useBattleBroadcast) {
          await activeBattlePackager({
            ksvxPath,
            primaryRaceMp4: rawPrimaryMp4Path,
            championRaceMp4: rawChaseMp4Path,
            outPrimaryMp4: outMp4Path,
            outChampionMp4: outChaseMp4Path,
            outPosterJpg,
            outPosterWebp,
            width,
            height,
            fps,
            bitrateMbps: effectiveBitrateMbps,
            encoder,
            tmpDir,
            crf: 21,
            includeOutro: Boolean(includeOutro),
          });
        } else if (useTimeTrialBroadcast) {
          const resolvedKartId = normalizeReplayKartId(
            renderResult?.loadInfo?.kartId || job.kartId || defaultKart
          );
          const resolvedDriverId = String(
            renderResult?.loadInfo?.driverId ||
              renderResult?.loadInfo?.racerDriverIds?.[0] ||
              job.driverId ||
              driver ||
              ""
          ).trim();
          const resolvedColorId = Number.isInteger(renderResult?.loadInfo?.racerColorIds?.[0])
            ? renderResult.loadInfo.racerColorIds[0]
            : Number.isInteger(job.officialColorId)
              ? job.officialColorId
              : paint;
          await activeTimeTrialPackager({
            ksvxPath,
            raceMp4Path: rawPrimaryMp4Path,
            outMp4Path,
            outPosterJpg,
            outPosterWebp,
            board: job.board || "single_tt",
            team: job.team || "",
            kartId: resolvedKartId,
            driverId: resolvedDriverId,
            officialColorId: resolvedColorId,
            preferredDriver: job.driverId || "",
            preferredPaint: Number.isInteger(job.officialColorId) ? job.officialColorId : null,
            tasTag: job.tasTag || "AI",
            finishTimeMs: job.finishTimeMs ?? null,
            laps: job.laps || null,
            engineId: job.engineId || "rekart_phys",
            width,
            height,
            fps,
            bitrateMbps: effectiveBitrateMbps,
            encoder,
            tmpDir,
            crf: 21,
            includeOpener: Boolean(includeOpener),
            includeOutro: Boolean(includeOutro),
          });
        }
      } catch (renderErr) {
        const msg = String(renderErr?.message || renderErr).slice(0, 280);
        if (job.failUrl) {
          await fetchJsonWithRetry(
            fetchImpl,
            `${base}${job.failUrl}`,
            {
              method: "POST",
              headers: { ...authHeaders, "Content-Type": "application/json" },
              body: JSON.stringify({ reason: msg }),
            },
            {
              label: `Fail callback (${job.replayId})`,
              maxAttempts: httpRetryAttempts,
              retryDelayMs: httpRetryDelayMs,
              requireOkField: false,
            },
          ).catch(() => null);
        }
        processed.push({ replayId: job.replayId, status: "render_failed", error: msg });
        continue;
      }

      const videoUp = await uploadMediaBinary({
        baseUrl: base,
        uploadPath: job.videoUploadUrl,
        authHeaders,
        filePath: outMp4Path,
        contentType: "video/mp4",
        fetchImpl,
        maxAttempts: httpRetryAttempts,
        retryDelayMs: httpRetryDelayMs,
      });

      let chaseVideoUp = null;
      const chaseVariant = replayAnalysis.renderModes.find((m) => m.role === "champion_chase") || null;
      if (isBattleReplay) {
        if (!chaseRenderResult || !fs.existsSync(outChaseMp4Path)) {
          throw new Error(`Battle replay ${job.replayId} missing champion chase_near video output`);
        }
        const encRid = encodeURIComponent(safeReplayId);
        const chaseUploadPath =
          job.videoChaseUploadUrl ||
          job.chaseVideoUploadUrl ||
          `/v1/replays/${encRid}/media/video_chase`;
        chaseVideoUp = await uploadMediaBinary({
          baseUrl: base,
          uploadPath: chaseUploadPath,
          authHeaders,
          filePath: outChaseMp4Path,
          contentType: "video/mp4",
          fetchImpl,
          maxAttempts: httpRetryAttempts,
          retryDelayMs: httpRetryDelayMs,
        });
      }

      let posterUp = null;
      if (fs.existsSync(outPosterJpg)) {
        posterUp = await uploadMediaBinary({
          baseUrl: base,
          uploadPath: job.posterUploadUrl,
          authHeaders,
          filePath: outPosterJpg,
          contentType: "image/jpeg",
          fetchImpl,
          maxAttempts: httpRetryAttempts,
          retryDelayMs: httpRetryDelayMs,
        });
      }

      if (job.posterWebpUploadUrl && fs.existsSync(outPosterWebp)) {
        await uploadMediaBinary({
          baseUrl: base,
          uploadPath: job.posterWebpUploadUrl,
          authHeaders,
          filePath: outPosterWebp,
          contentType: "image/webp",
          fetchImpl,
          maxAttempts: httpRetryAttempts,
          retryDelayMs: httpRetryDelayMs,
        });
      }

      let hlsPrimaryUp = null;
      let hlsChaseUp = null;
      if (activeHlsPackager) {
        const encRid = encodeURIComponent(safeReplayId);
        const hlsLadder = resolveReplayHlsLadder({ width, height });
        const hlsPrimaryBundle = await activeHlsPackager({
          inputMp4Path: outMp4Path,
          outDir: path.join(workDir, "hls_primary"),
          ladder: hlsLadder,
          segmentDurationSec: 4,
          encoder,
        });
        hlsPrimaryUp = await uploadHlsBundle({
          baseUrl: base,
          uploadBasePath: job.hlsUploadBaseUrl || `/v1/replays/${encRid}/media/hls/primary`,
          authHeaders,
          hlsBundle: hlsPrimaryBundle,
          fetchImpl,
          maxAttempts: httpRetryAttempts,
          retryDelayMs: httpRetryDelayMs,
        });
        if (isBattleReplay && fs.existsSync(outChaseMp4Path)) {
          const hlsChaseBundle = await activeHlsPackager({
            inputMp4Path: outChaseMp4Path,
            outDir: path.join(workDir, "hls_chase"),
            ladder: hlsLadder,
            segmentDurationSec: 4,
            encoder,
          });
          hlsChaseUp = await uploadHlsBundle({
            baseUrl: base,
            uploadBasePath: job.hlsChaseUploadBaseUrl || `/v1/replays/${encRid}/media/hls/chase`,
            authHeaders,
            hlsBundle: hlsChaseBundle,
            fetchImpl,
            maxAttempts: httpRetryAttempts,
            retryDelayMs: httpRetryDelayMs,
          });
        }
      }

      const { body: pubBody } = await fetchJsonWithRetry(
        fetchImpl,
        `${base}/v1/replays/publish`,
        {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            replayId: job.replayId,
            submissionId: job.submissionId || null,
            board: job.board,
            trackId: job.trackId,
            team: job.team,
            kartId: normalizeReplayKartId((renderResult?.loadInfo?.kartId) || job.kartId) || job.kartId,
            engineId: job.engineId || "rekart_phys",
            engineSha256: job.engineSha256 || "",
            finishTimeMs: job.finishTimeMs,
            durationMs: job.durationMs,
            laps: job.laps || 1,
            stepDtMs: job.stepDtMs || 16,
            tasTag: job.tasTag || "AI",
            overlayStyle: overlay,
            width,
            height,
            fps,
            videoBytes: videoUp.bytes,
            videoSha256: videoUp.sha256,
            ...(hlsPrimaryUp
              ? {
                  hlsBytes: hlsPrimaryUp.totalBytes,
                  hlsVariants: hlsPrimaryUp.variants,
                }
              : {}),
            cameraMode:
              (replayAnalysis.renderModes[0] && replayAnalysis.renderModes[0].cameraMode) ||
              "chase_near",
            ...(isBattleReplay
              ? {
                  chaseCameraMode: (chaseVariant && chaseVariant.cameraMode) || "chase_near",
                  champion: replayAnalysis.champion,
                  videoChaseBytes: chaseVideoUp.bytes,
                  videoChaseSha256: chaseVideoUp.sha256,
                  ...(hlsChaseUp ? { hlsChaseBytes: hlsChaseUp.totalBytes } : {}),
                }
              : {}),
            recordedAt: new Date().toISOString(),
          }),
        },
        {
          label: `Replay publish failed for ${job.replayId}`,
          maxAttempts: httpRetryAttempts,
          retryDelayMs: httpRetryDelayMs,
        },
      );

      processed.push({
        replayId: job.replayId,
        trackId: job.trackId,
        team: job.team,
        status: "ready",
        videoBytes: videoUp.bytes,
        videoChaseBytes: chaseVideoUp ? chaseVideoUp.bytes : 0,
        hlsBytes: hlsPrimaryUp ? hlsPrimaryUp.totalBytes : 0,
        hlsChaseBytes: hlsChaseUp ? hlsChaseUp.totalBytes : 0,
        modes: replayAnalysis.renderModes.map((m) => ({
          key: m.key,
          role: m.role,
          mode: m.mode,
          autoFollow: Boolean(m.autoFollow),
          povIndex: m.povIndex,
        })),
        champion: isBattleReplay ? replayAnalysis.champion : null,
        posterBytes: posterUp ? posterUp.bytes : 0,
        replay: pubBody.replay,
      });
    } finally {
      removeActiveRenderJobMarkers(activeMarkers);
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  return { ok: true, processedCount: processed.length, processed };
}

/**
 * Render and publish a local `.ksvx` replay file directly (e.g. curated showcase or golden replay).
 */
export async function renderAndPublishLocalKsvx({
  ksvxPath,
  replayId,
  board = "",
  team = "official-verified-ref",
  kart = "",
  driver = "",
  paint = null,
  engineId = "rekart_phys",
  tasTag = "AI",
  overlay = "client-replay-theater",
  width = DEFAULT_RENDER_WIDTH,
  height = DEFAULT_RENDER_HEIGHT,
  fps = DEFAULT_RENDER_FPS,
  bitrateMbps = null,
  encoder = "auto",
  tmpDir = "",
  postHoldSec = DEFAULT_RENDER_POST_HOLD_SEC,
  includeBgm = true,
  includeOpener = true,
  includeOutro = true,
  includeHls = true,
  endpoint,
  secret,
  webClientUrl = "",
  browserPath = "",
  headless = true,
  fetchImpl = globalThis.fetch,
  renderImpl = null,
  packageBattleBroadcastImpl = undefined,
  packageTimeTrialBroadcastImpl = undefined,
  packageHlsImpl = undefined,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const usingDefaultRenderer = typeof renderImpl !== "function";
  const activeRenderImpl = usingDefaultRenderer ? await resolveDefaultRenderImpl() : renderImpl;
  const activeBattlePackager =
    typeof packageBattleBroadcastImpl === "function"
      ? packageBattleBroadcastImpl
      : packageBattleBroadcastImpl === null || !usingDefaultRenderer
        ? null
        : await resolveDefaultBattleBroadcastPackager();
  const activeTimeTrialPackager =
    typeof packageTimeTrialBroadcastImpl === "function"
      ? packageTimeTrialBroadcastImpl
      : packageTimeTrialBroadcastImpl === null || !usingDefaultRenderer
        ? null
        : await resolveDefaultTimeTrialBroadcastPackager();
  const activeHlsPackager =
    typeof packageHlsImpl === "function"
      ? packageHlsImpl
      : packageHlsImpl === null || !includeHls || !usingDefaultRenderer
        ? null
        : packageMp4ToCmafHls;
  const authHeaders = {
    Authorization: `Bearer ${String(secret).trim()}`,
    Accept: "application/json",
  };

  const rawBuf = fs.readFileSync(path.resolve(ksvxPath));
  const doc = parseKsvxReplayDocBuffer(rawBuf);
  const rawBoard = String(board || "").trim();
  const replayAnalysis = analyzeKsvxReplayForRender(doc, { board: rawBoard });
  const isBattleReplay = Boolean(replayAnalysis.isBattle && replayAnalysis.champion);
  const car0 = Array.isArray(doc.cars) && doc.cars[0] ? doc.cars[0] : {};
  const trackId = String(doc.trackId || "village_R01");
  const resolvedBoard = rawBoard || (isBattleReplay ? "battle_single" : "single_tt");
  const resolvedReplayId = String(replayId || doc.replayId || `rpl_${trackId}_${Date.now()}`).replace(/[^A-Za-z0-9._-]+/g, "_");

  const effectiveBitrateMbps = resolveWorkerBitrateMbps({
    width,
    height,
    bitrateMbps,
    default1080pMbps: DEFAULT_RENDER_BITRATE_MBPS,
  });
  const tempRoot = resolveRenderTempRoot(tmpDir);
  const workDir = fs.mkdtempSync(path.join(tempRoot, "rekart-pub-local-"));
  try {
    const outMp4Path = path.join(workDir, `${resolvedReplayId}.mp4`);
    const outChaseMp4Path = path.join(workDir, `${resolvedReplayId}.champion_chase.mp4`);
    const useBattleBroadcast = Boolean(isBattleReplay && activeBattlePackager);
    const useTimeTrialBroadcast = Boolean(!isBattleReplay && activeTimeTrialPackager);
    const rawPrimaryMp4Path = useBattleBroadcast
      ? path.join(workDir, `${resolvedReplayId}.raw_primary.mp4`)
      : useTimeTrialBroadcast
        ? path.join(workDir, `${resolvedReplayId}.raw_tt.mp4`)
        : outMp4Path;
    const rawChaseMp4Path = useBattleBroadcast
      ? path.join(workDir, `${resolvedReplayId}.raw_champion_chase.mp4`)
      : outChaseMp4Path;
    const outPosterJpg = path.join(workDir, `${resolvedReplayId}.poster.jpg`);
    const outPosterWebp = path.join(workDir, `${resolvedReplayId}.poster.webp`);
    const outKsvxGz = path.join(workDir, `${resolvedReplayId}.ksvx.gz`);
    fs.writeFileSync(outKsvxGz, zlib.gzipSync(Buffer.from(JSON.stringify(doc), "utf8"), { level: 6 }));

    let renderResult = null;
    let chaseRenderResult = null;
    for (const variant of replayAnalysis.renderModes) {
      const isChase = variant.role === "champion_chase";
      const delegatePoster = isChase || useBattleBroadcast || useTimeTrialBroadcast;
      const useBroadcastLaunch = useBattleBroadcast || useTimeTrialBroadcast;
      const result = await activeRenderImpl({
        ksvx: path.resolve(ksvxPath),
        out: isChase ? rawChaseMp4Path : rawPrimaryMp4Path,
        poster: delegatePoster ? "" : outPosterJpg,
        posterWebp: delegatePoster ? "" : outPosterWebp,
        noPoster: delegatePoster,
        overlay,
        mode: variant.mode,
        autoFollow: Boolean(variant.autoFollow),
        povIndex: variant.povIndex,
        kart: isBattleReplay ? "" : normalizeReplayKartId(kart),
        driver: isBattleReplay ? "" : driver,
        paint: isBattleReplay ? null : paint,
        team: isBattleReplay ? "" : team,
        trackName: "",
        kartName: "",
        engine: engineId,
        tag: isBattleReplay ? "" : tasTag,
        width,
        height,
        fps,
        bitrateMbps: effectiveBitrateMbps,
        encoder,
        tmpDir,
        crf: 23,
        preRollSec: useBroadcastLaunch ? 0.15 : 0.5,
        postHoldSec: useBattleBroadcast ? 1.5 : normalizePostHoldSec(postHoldSec),
        ...(useBroadcastLaunch ? { countdown: true, countdownMs: 3000 } : {}),
        includeBgm,
        url: webClientUrl,
        browserPath,
        headless,
        json: true,
      });
      if (isChase) chaseRenderResult = result;
      else renderResult = result;
    }
    if (useBattleBroadcast) {
      await activeBattlePackager({
        ksvxPath: path.resolve(ksvxPath),
        primaryRaceMp4: rawPrimaryMp4Path,
        championRaceMp4: rawChaseMp4Path,
        outPrimaryMp4: outMp4Path,
        outChampionMp4: outChaseMp4Path,
        outPosterJpg,
        outPosterWebp,
        width,
        height,
        fps,
        bitrateMbps: effectiveBitrateMbps,
        encoder,
        tmpDir,
        crf: 21,
        includeOutro: Boolean(includeOutro),
      });
    } else if (useTimeTrialBroadcast) {
      const resolvedKartId = normalizeReplayKartId(
        renderResult?.loadInfo?.kartId || kart || car0.kartId
      );
      const resolvedDriverId = String(
        renderResult?.loadInfo?.driverId ||
          renderResult?.loadInfo?.racerDriverIds?.[0] ||
          driver ||
          ""
      ).trim();
      const resolvedColorId = Number.isInteger(renderResult?.loadInfo?.racerColorIds?.[0])
        ? renderResult.loadInfo.racerColorIds[0]
        : paint;
      await activeTimeTrialPackager({
        ksvxPath: path.resolve(ksvxPath),
        raceMp4Path: rawPrimaryMp4Path,
        outMp4Path,
        outPosterJpg,
        outPosterWebp,
        board: resolvedBoard,
        team,
        kartId: resolvedKartId,
        driverId: resolvedDriverId,
        officialColorId: resolvedColorId,
        tasTag,
        finishTimeMs: Number(car0.finishMs || doc.durationMs) || null,
        laps: Number(doc.laps) || null,
        engineId,
        width,
        height,
        fps,
        bitrateMbps: effectiveBitrateMbps,
        encoder,
        tmpDir,
        crf: 21,
        includeOpener: Boolean(includeOpener),
        includeOutro: Boolean(includeOutro),
      });
    }

    const encId = encodeURIComponent(resolvedReplayId);
    const ksvxUp = await uploadMediaBinary({
      baseUrl: base,
      uploadPath: `/v1/replays/${encId}/media/ksvx`,
      authHeaders,
      filePath: outKsvxGz,
      contentType: "application/gzip",
      fetchImpl,
    });
    const videoUp = await uploadMediaBinary({
      baseUrl: base,
      uploadPath: `/v1/replays/${encId}/media/video`,
      authHeaders,
      filePath: outMp4Path,
      contentType: "video/mp4",
      fetchImpl,
    });
    let chaseVideoUp = null;
    const chaseVariant = replayAnalysis.renderModes.find((m) => m.role === "champion_chase") || null;
    if (isBattleReplay) {
      if (!chaseRenderResult || !fs.existsSync(outChaseMp4Path)) {
        throw new Error(`Battle replay ${resolvedReplayId} missing champion chase_near video output`);
      }
      chaseVideoUp = await uploadMediaBinary({
        baseUrl: base,
        uploadPath: `/v1/replays/${encId}/media/video_chase`,
        authHeaders,
        filePath: outChaseMp4Path,
        contentType: "video/mp4",
        fetchImpl,
      });
    }
    if (fs.existsSync(outPosterJpg)) {
      await uploadMediaBinary({
        baseUrl: base,
        uploadPath: `/v1/replays/${encId}/media/poster`,
        authHeaders,
        filePath: outPosterJpg,
        contentType: "image/jpeg",
        fetchImpl,
      });
    }
    if (fs.existsSync(outPosterWebp)) {
      await uploadMediaBinary({
        baseUrl: base,
        uploadPath: `/v1/replays/${encId}/media/poster_webp`,
        authHeaders,
        filePath: outPosterWebp,
        contentType: "image/webp",
        fetchImpl,
      });
    }

    let hlsPrimaryUp = null;
    let hlsChaseUp = null;
    if (activeHlsPackager) {
      const hlsLadder = resolveReplayHlsLadder({ width, height });
      const hlsPrimaryBundle = await activeHlsPackager({
        inputMp4Path: outMp4Path,
        outDir: path.join(workDir, "hls_primary"),
        ladder: hlsLadder,
        segmentDurationSec: 4,
        encoder,
      });
      hlsPrimaryUp = await uploadHlsBundle({
        baseUrl: base,
        uploadBasePath: `/v1/replays/${encId}/media/hls/primary`,
        authHeaders,
        hlsBundle: hlsPrimaryBundle,
        fetchImpl,
      });
      if (isBattleReplay && fs.existsSync(outChaseMp4Path)) {
        const hlsChaseBundle = await activeHlsPackager({
          inputMp4Path: outChaseMp4Path,
          outDir: path.join(workDir, "hls_chase"),
          ladder: hlsLadder,
          segmentDurationSec: 4,
          encoder,
        });
        hlsChaseUp = await uploadHlsBundle({
          baseUrl: base,
          uploadBasePath: `/v1/replays/${encId}/media/hls/chase`,
          authHeaders,
          hlsBundle: hlsChaseBundle,
          fetchImpl,
        });
      }
    }

    const pubRes = await fetchImpl(`${base}/v1/replays/publish`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        replayId: resolvedReplayId,
        board: resolvedBoard,
        trackId,
        team,
        kartId: normalizeReplayKartId(renderResult?.loadInfo?.kartId || kart || car0.kartId) || "demo_kart",
        engineId,
        engineSha256: doc.engineSha256 || "",
        finishTimeMs: Math.round(
          Number(
            (isBattleReplay ? replayAnalysis.champion?.finishMs : null) ||
              car0.finishMs ||
              doc.durationMs
          ) || 0
        ),
        durationMs: Math.round(Number(doc.durationMs) || 0),
        laps: Number(doc.laps) || 1,
        stepDtMs: Number(doc.stepDtMs) || 16,
        tasTag,
        overlayStyle: overlay,
        width,
        height,
        fps,
        videoBytes: videoUp.bytes,
        videoSha256: videoUp.sha256,
        ...(hlsPrimaryUp
          ? {
              hlsBytes: hlsPrimaryUp.totalBytes,
              hlsVariants: hlsPrimaryUp.variants,
            }
          : {}),
        cameraMode:
          (replayAnalysis.renderModes[0] && replayAnalysis.renderModes[0].cameraMode) ||
          "chase_near",
        ...(isBattleReplay
          ? {
              chaseCameraMode: (chaseVariant && chaseVariant.cameraMode) || "chase_near",
              champion: replayAnalysis.champion,
              videoChaseBytes: chaseVideoUp.bytes,
              videoChaseSha256: chaseVideoUp.sha256,
              ...(hlsChaseUp ? { hlsChaseBytes: hlsChaseUp.totalBytes } : {}),
            }
          : {}),
        ksvxBytes: ksvxUp.bytes,
        recordedAt: new Date().toISOString(),
      }),
    });
    const pubBody = await pubRes.json().catch(() => null);
    if (!pubRes.ok || !pubBody || !pubBody.ok) {
      throw new Error(`Publish failed (HTTP ${pubRes.status}): ${JSON.stringify(pubBody)}`);
    }
    return { ok: true, replay: pubBody.replay, renderResult };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Query replay render queue status and failed-replay diagnostics (`GET /v1/replays/queue/status`).
 */
export async function fetchReplayQueueStatus({
  endpoint,
  secret,
  includeBattleStorage = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: --secret / REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const qs = includeBattleStorage ? "?includeBattleStorage=1" : "";
  const res = await fetchImpl(`${base}/v1/replays/queue/status${qs}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${String(secret).trim()}`,
      Accept: "application/json",
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.ok) {
    throw new Error(`Replay queue status failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

/**
 * Delete an obsolete replay and all its `ARENA_MEDIA_R2` artifacts (`DELETE /v1/replays/:id`).
 */
export async function deletePublishedReplay({
  endpoint,
  secret,
  replayId,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: --secret / REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const cleanId = String(replayId || "").trim();
  if (!cleanId || cleanId.includes("..") || !VALID_REPLAY_ID_RX.test(cleanId)) {
    throw new Error(`render-worker: invalid replayId "${cleanId}"`);
  }
  const res = await fetchImpl(`${base}/v1/replays/${encodeURIComponent(cleanId)}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${String(secret).trim()}`,
      Accept: "application/json",
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.ok) {
    throw new Error(`Delete replay failed for ${cleanId} (HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

/**
 * Prune rendered video/HLS/poster media for a replay while preserving `.ksvx`/`.ksv`
 * (`DELETE /v1/replays/:id?keepReplay=1`).
 */
export async function pruneReplayVideo({
  endpoint,
  secret,
  replayId,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: --secret / REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const cleanId = String(replayId || "").trim();
  if (!cleanId || cleanId.includes("..") || !VALID_REPLAY_ID_RX.test(cleanId)) {
    throw new Error(`render-worker: invalid replayId "${cleanId}"`);
  }
  const res = await fetchImpl(`${base}/v1/replays/${encodeURIComponent(cleanId)}?keepReplay=1`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${String(secret).trim()}`,
      Accept: "application/json",
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.ok) {
    throw new Error(`Prune replay video failed for ${cleanId} (HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

/**
 * Re-enqueue failed replays (`POST /v1/replays/queue/retry-failed`).
 */
export async function retryFailedReplays({
  endpoint,
  secret,
  replayIds = null,
  limit = 20,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: --secret / REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const res = await fetchImpl(`${base}/v1/replays/queue/retry-failed`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${String(secret).trim()}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      limit: Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20))),
      ...(Array.isArray(replayIds) && replayIds.length > 0 ? { replayIds } : {}),
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.ok) {
    throw new Error(`Retry failed replays error (HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

function parseCliArgs(argv) {
  const args = {
    mode: "once",
    endpoint: process.env.REKART_ARENA_ENDPOINT || "https://api.arena.rekart.racing",
    secret: process.env.REPLAY_PUBLISHER_SECRET || "",
    workerId: process.env.REPLAY_WORKER_ID || os.hostname() || "arena-render-node",
    overlay: "client-replay-theater",
    width: DEFAULT_RENDER_WIDTH,
    height: DEFAULT_RENDER_HEIGHT,
    fps: DEFAULT_RENDER_FPS,
    bitrateMbps: null,
    encoder: normalizeVideoEncoderPreference(process.env.REKART_VIDEO_ENCODER || "auto"),
    tmpDir: process.env.REKART_RENDER_TMP_DIR || "",
    postHoldSec: DEFAULT_RENDER_POST_HOLD_SEC,
    includeBgm: true,
    includeOpener: true,
    includeOutro: true,
    includeHls: true,
    defaultKart: "",
    driver: "",
    paint: null,
    boards: null,
    maxJobs: 10,
    maxSmoothnessRetries: DEFAULT_SMOOTHNESS_RENDER_RETRIES,
    limit: 20,
    pollMs: 60_000,
    webClientUrl: "",
    browserPath: "",
    headless: true,
    publishLocal: "",
    replayId: "",
    board: "",
    team: "official-verified-ref",
    kart: "",
    engineId: "rekart_phys",
    tasTag: "AI",
    includeBattleStorage: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--once") args.mode = "once";
    else if (a === "--loop") args.mode = "loop";
    else if (a === "--status") args.mode = "status";
    else if (a === "--include-battle-storage") args.includeBattleStorage = true;
    else if (a === "--retry-failed") args.mode = "retry-failed";
    else if (a === "--delete" && argv[i + 1]) {
      args.mode = "delete";
      args.replayId = argv[++i];
    } else if (a === "--prune-video" && argv[i + 1]) {
      args.mode = "prune-video";
      args.replayId = argv[++i];
    } else if (a === "--publish-local" && argv[i + 1]) {
      args.mode = "publish-local";
      args.publishLocal = argv[++i];
    } else if (a === "--endpoint" && argv[i + 1]) args.endpoint = argv[++i];
    else if (a === "--secret" && argv[i + 1]) args.secret = argv[++i];
    else if (a === "--worker-id" && argv[i + 1]) args.workerId = argv[++i];
    else if (a === "--overlay" && argv[i + 1]) args.overlay = argv[++i];
    else if (a === "--width" && argv[i + 1]) args.width = Number(argv[++i]);
    else if (a === "--height" && argv[i + 1]) args.height = Number(argv[++i]);
    else if (a === "--fps" && argv[i + 1]) args.fps = Number(argv[++i]);
    else if (a === "--bitrate" && argv[i + 1]) args.bitrateMbps = Number(argv[++i]);
    else if (a === "--encoder" && argv[i + 1]) args.encoder = normalizeVideoEncoderPreference(argv[++i]);
    else if (a === "--tmp-dir" && argv[i + 1]) args.tmpDir = path.resolve(argv[++i]);
    else if (a === "--post-hold" && i + 1 < argv.length) {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (raw === "" || !Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --post-hold value "${raw}" (expected finite number >= 0)`);
      }
      args.postHoldSec = parsed;
    }
    else if (a === "--no-bgm") args.includeBgm = false;
    else if (a === "--no-opener") args.includeOpener = false;
    else if (a === "--no-outro") args.includeOutro = false;
    else if (a === "--no-hls") args.includeHls = false;
    else if (a === "--default-kart" && argv[i + 1]) args.defaultKart = normalizeReplayKartId(argv[++i]);
    else if (a === "--kart" && argv[i + 1]) args.kart = normalizeReplayKartId(argv[++i]);
    else if (a === "--driver" && argv[i + 1]) args.driver = argv[++i];
    else if (a === "--paint" && argv[i + 1]) {
      const n = Math.trunc(Number(argv[++i]));
      args.paint = Number.isFinite(n) && n >= 0 ? n : null;
    }
    else if (a === "--boards" && argv[i + 1]) args.boards = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--board" && argv[i + 1]) args.board = argv[++i];
    else if (a === "--team" && argv[i + 1]) args.team = argv[++i];
    else if (a === "--replay-id" && argv[i + 1]) args.replayId = argv[++i];
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--tag" && argv[i + 1]) args.tasTag = argv[++i];
    else if (a === "--max-jobs" && argv[i + 1]) args.maxJobs = Math.max(1, Math.trunc(Number(argv[++i])));
    else if (a === "--smoothness-retries" && argv[i + 1] !== undefined) {
      args.maxSmoothnessRetries = Math.max(0, Math.min(4, Math.trunc(Number(argv[++i]))));
    }
    else if (a === "--limit" && argv[i + 1]) args.limit = Math.max(1, Math.min(50, Math.trunc(Number(argv[++i]))));
    else if (a === "--poll-ms" && argv[i + 1]) args.pollMs = Math.max(2000, Math.trunc(Number(argv[++i])));
    else if (a === "--webclient-url" && argv[i + 1]) args.webClientUrl = argv[++i];
    else if (a === "--browser-path" && argv[i + 1]) args.browserPath = argv[++i];
    else if (a === "--headed") args.headless = false;
    else if (a === "--json") args.json = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Usage: REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/render-worker-cli.mjs [--once | --loop | --status [--include-battle-storage] | --retry-failed | --delete <replayId> | --prune-video <replayId> | --publish-local <file.ksvx>] --endpoint <url> [--width 1920] [--height 1080] [--fps 60] [--bitrate 10] [--post-hold 3.0] [--limit 20] [--json]\nTime Trial replays render fixed chase_near; multi-car battle replays render BOTH chase_near (auto-follow) + champion fixed chase_near (default 1080p60 with 1080p60/720p60/720p30 CMAF HLS).",
    );
    process.exit(0);
  }
  if (args.mode === "status") {
    const status = await fetchReplayQueueStatus({
      endpoint: args.endpoint,
      secret: args.secret,
      includeBattleStorage: args.includeBattleStorage,
    });
    console.log(JSON.stringify(status, null, 2));
  } else if (args.mode === "delete") {
    const deleted = await deletePublishedReplay({
      endpoint: args.endpoint,
      secret: args.secret,
      replayId: args.replayId,
    });
    console.log(JSON.stringify(deleted, null, 2));
  } else if (args.mode === "prune-video") {
    const pruned = await pruneReplayVideo({
      endpoint: args.endpoint,
      secret: args.secret,
      replayId: args.replayId,
    });
    console.log(JSON.stringify(pruned, null, 2));
  } else if (args.mode === "retry-failed") {
    const retried = await retryFailedReplays({
      endpoint: args.endpoint,
      secret: args.secret,
      replayIds: args.replayId ? [args.replayId] : null,
      limit: args.limit,
    });
    console.log(JSON.stringify(retried, null, 2));
  } else if (args.mode === "publish-local") {
    const res = await renderAndPublishLocalKsvx({
      ksvxPath: args.publishLocal,
      replayId: args.replayId,
      board: args.board,
      team: args.team,
      kart: args.kart || args.defaultKart,
      driver: args.driver,
      paint: args.paint,
      engineId: args.engineId,
      tasTag: args.tasTag,
      overlay: args.overlay,
      width: args.width,
      height: args.height,
      fps: args.fps,
      bitrateMbps: args.bitrateMbps,
      encoder: args.encoder,
      tmpDir: args.tmpDir,
      postHoldSec: args.postHoldSec,
      includeBgm: args.includeBgm,
      includeOpener: args.includeOpener,
      includeOutro: args.includeOutro,
      includeHls: args.includeHls,
      endpoint: args.endpoint,
      secret: args.secret,
      webClientUrl: args.webClientUrl,
      browserPath: args.browserPath,
      headless: args.headless,
    });
    console.log(JSON.stringify(res.replay, null, 2));
  } else if (args.mode === "once") {
    const res = await runReplayRenderWorkerCycle(args);
    console.log(args.json ? JSON.stringify(res, null, 2) : `[render-worker] processed ${res.processedCount} job(s)`);
  } else {
    let stopping = false;
    const onStop = (sig) => {
      if (stopping) return;
      stopping = true;
      console.log(`[render-worker] ${new Date().toISOString()} received ${sig}; finishing current cycle before exit`);
    };
    process.on("SIGINT", () => onStop("SIGINT"));
    process.on("SIGTERM", () => onStop("SIGTERM"));

    while (!stopping) {
      try {
        const res = await runReplayRenderWorkerCycle(args);
        if (res.processedCount > 0) {
          console.log(`[render-worker] ${new Date().toISOString()} processed ${res.processedCount} job(s)`);
        }
      } catch (err) {
        console.error(`[render-worker] ${new Date().toISOString()} cycle error:`, err?.message || err);
      }
      if (!stopping) {
        await sleep(args.pollMs);
      }
    }
    console.log(`[render-worker] ${new Date().toISOString()} exited cleanly`);
  }
}
