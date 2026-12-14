#!/usr/bin/env node
/*
 * ReKart Arena — Self-Hosted Offline Replay Video Render Worker CLI (`X-108` M3).
 *
 * Pulls queued Time Trial replay jobs from `arena/api` (`POST /v1/replays/queue/claim`)
 * using dedicated `REPLAY_PUBLISHER_SECRET`, renders deterministic 1080p60 `chase_near`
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

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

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

const VALID_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,119}$/;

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
  const expectedPoster = `/v1/replays/${enc}/media/poster`;
  const expectedPosterWebp = `/v1/replays/${enc}/media/poster_webp`;
  const expectedFail = `/v1/replays/queue/${enc}/fail`;
  if (
    String(job.sourceUrl || "") !== expectedSource ||
    String(job.videoUploadUrl || "") !== expectedVideo ||
    String(job.posterUploadUrl || "") !== expectedPoster ||
    (job.posterWebpUploadUrl && String(job.posterWebpUploadUrl) !== expectedPosterWebp) ||
    (job.failUrl && String(job.failUrl) !== expectedFail) ||
    (job.publishUrl && String(job.publishUrl) !== "/v1/replays/publish")
  ) {
    throw new Error(`Refusing untrusted replay job URLs for ${rid}`);
  }
  return rid;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function uploadMediaBinary({ baseUrl, uploadPath, authHeaders, filePath, contentType, fetchImpl }) {
  const bytes = fs.readFileSync(filePath);
  const sha = sha256Hex(bytes);
  const res = await fetchImpl(`${baseUrl}${uploadPath}`, {
    method: "POST",
    headers: {
      ...authHeaders,
      "Content-Type": contentType,
      "X-Content-Sha256": sha,
    },
    body: bytes,
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.ok) {
    throw new Error(`Media upload failed (${uploadPath}, HTTP ${res.status}): ${JSON.stringify(body)}`);
  }
  return { ...body, sha256: sha, bytes: bytes.byteLength };
}

/**
 * Claim, render, verify, upload, and publish up to `maxJobs` queued Time Trial replays.
 */
export async function runReplayRenderWorkerCycle({
  endpoint,
  secret,
  workerId = os.hostname() || "arena-render-node",
  overlay = "visor",
  width = 1920,
  height = 1080,
  fps = 60,
  bitrateMbps = 8,
  includeBgm = true,
  defaultKart = "",
  driver = "dao",
  paint = 1,
  boards = null,
  leaseMs = 15 * 60 * 1000,
  maxJobs = 10,
  webClientUrl = "",
  browserPath = "",
  headless = true,
  fetchImpl = globalThis.fetch,
  renderImpl = null,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: --secret / REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const activeRenderImpl = typeof renderImpl === "function" ? renderImpl : await resolveDefaultRenderImpl();

  const authHeaders = {
    Authorization: `Bearer ${String(secret).trim()}`,
    Accept: "application/json",
  };
  const processed = [];

  for (let i = 0; i < maxJobs; i += 1) {
    const claimRes = await fetchImpl(`${base}/v1/replays/queue/claim`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        workerId,
        leaseMs,
        ...(Array.isArray(boards) && boards.length > 0 ? { boards } : {}),
      }),
    });
    if (!claimRes.ok) {
      const errText = await claimRes.text().catch(() => "");
      throw new Error(`Replay queue claim failed (HTTP ${claimRes.status}): ${errText.slice(0, 200)}`);
    }
    const claimDoc = await claimRes.json();
    if (!claimDoc || !claimDoc.job) {
      break;
    }

    const job = claimDoc.job;
    const safeReplayId = assertSafeReplayJob(job);

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-render-job-"));
    try {
      const srcRes = await fetchImpl(`${base}${job.sourceUrl}`, {
        method: "GET",
        headers: authHeaders,
      });
      if (srcRes.status >= 500 || srcRes.status === 429) {
        throw new Error(`Transient source download HTTP ${srcRes.status} for ${job.replayId}`);
      }
      if (!srcRes.ok) {
        if (job.failUrl) {
          await fetchImpl(`${base}${job.failUrl}`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ reason: `Source download HTTP ${srcRes.status}` }),
          });
        }
        processed.push({ replayId: job.replayId, status: "render_failed", error: `HTTP ${srcRes.status}` });
        continue;
      }

      const srcBytes = Buffer.from(await srcRes.arrayBuffer());
      const expectedGzSha = String(srcRes.headers.get("X-Ksvx-Gzip-Sha256") || "").trim().toLowerCase();
      if (expectedGzSha && sha256Hex(srcBytes) !== expectedGzSha) {
        throw new Error(`Source .ksvx.gz SHA-256 mismatch for ${job.replayId}`);
      }
      const isGz = srcBytes.length >= 2 && srcBytes[0] === 0x1f && srcBytes[1] === 0x8b;
      const ksvxPath = path.join(workDir, isGz ? "source.ksvx.gz" : "source.ksvx");
      fs.writeFileSync(ksvxPath, srcBytes);

      const outMp4Path = path.join(workDir, `${safeReplayId}.mp4`);
      const outPosterJpg = path.join(workDir, `${safeReplayId}.poster.jpg`);
      const outPosterWebp = path.join(workDir, `${safeReplayId}.poster.webp`);

      let renderResult;
      try {
        renderResult = await activeRenderImpl({
          ksvx: ksvxPath,
          out: outMp4Path,
          poster: outPosterJpg,
          posterWebp: outPosterWebp,
          noPoster: false,
          overlay,
          kart: job.kartId && job.kartId !== "demo_kart" ? job.kartId : defaultKart,
          driver,
          paint,
          team: job.team || "",
          trackName: "",
          kartName: "",
          engine: job.engineId || "rekart_phys",
          tag: job.tasTag || "AI",
          width,
          height,
          fps,
          bitrateMbps,
          crf: 20,
          preRollSec: 0.5,
          postHoldSec: 1.8,
          includeBgm,
          url: webClientUrl,
          browserPath,
          headless,
          json: true,
        });
      } catch (renderErr) {
        const msg = String(renderErr?.message || renderErr).slice(0, 280);
        if (job.failUrl) {
          await fetchImpl(`${base}${job.failUrl}`, {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ reason: msg }),
          });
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
      });

      let posterUp = null;
      if (fs.existsSync(outPosterJpg)) {
        posterUp = await uploadMediaBinary({
          baseUrl: base,
          uploadPath: job.posterUploadUrl,
          authHeaders,
          filePath: outPosterJpg,
          contentType: "image/jpeg",
          fetchImpl,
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
        });
      }

      const publishRes = await fetchImpl(`${base}/v1/replays/publish`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          replayId: job.replayId,
          submissionId: job.submissionId || null,
          board: job.board,
          trackId: job.trackId,
          team: job.team,
          kartId: (renderResult?.loadInfo?.kartId) || job.kartId,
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
          recordedAt: new Date().toISOString(),
        }),
      });
      const pubBody = await publishRes.json().catch(() => null);
      if (!publishRes.ok || !pubBody || !pubBody.ok) {
        throw new Error(`Replay publish failed for ${job.replayId} (HTTP ${publishRes.status}): ${JSON.stringify(pubBody)}`);
      }

      processed.push({
        replayId: job.replayId,
        trackId: job.trackId,
        team: job.team,
        status: "ready",
        videoBytes: videoUp.bytes,
        posterBytes: posterUp ? posterUp.bytes : 0,
        replay: pubBody.replay,
      });
    } finally {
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
  board = "single_tt",
  team = "official-verified-ref",
  kart = "",
  driver = "dao",
  paint = 1,
  engineId = "rekart_phys",
  tasTag = "AI",
  overlay = "telemetry",
  width = 1920,
  height = 1080,
  fps = 60,
  bitrateMbps = 8,
  includeBgm = true,
  endpoint,
  secret,
  webClientUrl = "",
  browserPath = "",
  headless = true,
  fetchImpl = globalThis.fetch,
  renderImpl = null,
} = {}) {
  const base = validateRenderEndpointUrl(endpoint);
  if (!secret || String(secret).trim().length < 16) {
    throw new Error("render-worker: REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const activeRenderImpl = typeof renderImpl === "function" ? renderImpl : await resolveDefaultRenderImpl();
  const authHeaders = {
    Authorization: `Bearer ${String(secret).trim()}`,
    Accept: "application/json",
  };

  const rawBuf = fs.readFileSync(path.resolve(ksvxPath));
  const jsonBuf = rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b ? zlib.gunzipSync(rawBuf) : rawBuf;
  const doc = JSON.parse(jsonBuf.toString("utf8"));
  const car0 = Array.isArray(doc.cars) && doc.cars[0] ? doc.cars[0] : {};
  const trackId = String(doc.trackId || "village_R01");
  const resolvedReplayId = String(replayId || doc.replayId || `rpl_${trackId}_${Date.now()}`).replace(/[^A-Za-z0-9._-]+/g, "_");

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-pub-local-"));
  try {
    const outMp4Path = path.join(workDir, `${resolvedReplayId}.mp4`);
    const outPosterJpg = path.join(workDir, `${resolvedReplayId}.poster.jpg`);
    const outPosterWebp = path.join(workDir, `${resolvedReplayId}.poster.webp`);
    const outKsvxGz = path.join(workDir, `${resolvedReplayId}.ksvx.gz`);
    fs.writeFileSync(outKsvxGz, zlib.gzipSync(jsonBuf, { level: 6 }));

    const renderResult = await activeRenderImpl({
      ksvx: path.resolve(ksvxPath),
      out: outMp4Path,
      poster: outPosterJpg,
      posterWebp: outPosterWebp,
      noPoster: false,
      overlay,
      kart,
      driver,
      paint,
      team,
      trackName: "",
      kartName: "",
      engine: engineId,
      tag: tasTag,
      width,
      height,
      fps,
      bitrateMbps,
      crf: 20,
      preRollSec: 0.5,
      postHoldSec: 1.8,
      includeBgm,
      url: webClientUrl,
      browserPath,
      headless,
      json: true,
    });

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

    const pubRes = await fetchImpl(`${base}/v1/replays/publish`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        replayId: resolvedReplayId,
        board,
        trackId,
        team,
        kartId: renderResult?.loadInfo?.kartId || kart || car0.kartId || "demo_kart",
        engineId,
        engineSha256: doc.engineSha256 || "",
        finishTimeMs: Math.round(Number(car0.finishMs || doc.durationMs) || 0),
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

function parseCliArgs(argv) {
  const args = {
    mode: "once",
    endpoint: process.env.REKART_ARENA_ENDPOINT || "https://api.arena.rekart.racing",
    secret: process.env.REPLAY_PUBLISHER_SECRET || "",
    workerId: process.env.REPLAY_WORKER_ID || os.hostname() || "arena-render-node",
    overlay: "visor",
    width: 1920,
    height: 1080,
    fps: 60,
    bitrateMbps: 8,
    includeBgm: true,
    defaultKart: "",
    driver: "dao",
    paint: 1,
    boards: null,
    maxJobs: 10,
    pollMs: 10_000,
    webClientUrl: "",
    browserPath: "",
    headless: true,
    publishLocal: "",
    replayId: "",
    board: "single_tt",
    team: "official-verified-ref",
    kart: "",
    engineId: "rekart_phys",
    tasTag: "AI",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--once") args.mode = "once";
    else if (a === "--loop") args.mode = "loop";
    else if (a === "--publish-local" && argv[i + 1]) {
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
    else if (a === "--no-bgm") args.includeBgm = false;
    else if (a === "--default-kart" && argv[i + 1]) args.defaultKart = argv[++i];
    else if (a === "--kart" && argv[i + 1]) args.kart = argv[++i];
    else if (a === "--driver" && argv[i + 1]) args.driver = argv[++i];
    else if (a === "--paint" && argv[i + 1]) args.paint = Math.trunc(Number(argv[++i]));
    else if (a === "--boards" && argv[i + 1]) args.boards = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--board" && argv[i + 1]) args.board = argv[++i];
    else if (a === "--team" && argv[i + 1]) args.team = argv[++i];
    else if (a === "--replay-id" && argv[i + 1]) args.replayId = argv[++i];
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--tag" && argv[i + 1]) args.tasTag = argv[++i];
    else if (a === "--max-jobs" && argv[i + 1]) args.maxJobs = Math.max(1, Math.trunc(Number(argv[++i])));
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
      "Usage: REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/render-worker-cli.mjs [--once | --loop | --publish-local <file.ksvx>] --endpoint <url> [--overlay clean|telemetry|visor] [--json]",
    );
    process.exit(0);
  }
  if (args.mode === "publish-local") {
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
      includeBgm: args.includeBgm,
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
    while (true) {
      try {
        const res = await runReplayRenderWorkerCycle(args);
        if (res.processedCount > 0) {
          console.log(`[render-worker] processed ${res.processedCount} job(s)`);
        }
      } catch (err) {
        console.error("[render-worker] cycle error:", err?.message || err);
      }
      await sleep(args.pollMs);
    }
  }
}
