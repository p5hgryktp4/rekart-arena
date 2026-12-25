#!/usr/bin/env node
/*
 * ReKart Arena — Retroactive CMAF HLS Backfill CLI (`#/replays`).
 *
 * Scans published replays from `GET /v1/replays` (or a single `--replay-id`),
 * downloads their canonical MP4 (and battle `videoChaseUrl` when present),
 * packages static 2-tier 4s CMAF fMP4 HLS (`v720p60` + `v720p30` + shared AAC `audio`)
 * using `arena/replays/video-pipeline.mjs`, uploads segments + atomic `master.m3u8`
 * via `POST /v1/replays/:id/media/hls/:variant/:relPath`, and republishes metadata
 * in place (preserving original `recordedAt` ordering).
 *
 * Usage:
 *   REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/backfill-hls-cli.mjs \
 *     --endpoint https://api.arena.rekart.racing --limit 20
 *
 *   REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/backfill-hls-cli.mjs \
 *     --endpoint https://api.arena.rekart.racing --replay-id <id> --dry-run
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_HLS_UPLOAD_CONCURRENCY,
  uploadHlsBundle,
} from "./render-worker-cli.mjs";
import {
  normalizeVideoEncoderPreference,
  packageMp4ToCmafHls,
  resolveRenderTempRoot,
  resolveReplayHlsLadder,
} from "./video-pipeline.mjs";

const __filename = fileURLToPath(import.meta.url);
const VALID_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,119}$/;

function normalizeEndpoint(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) throw new Error("backfill-hls: --endpoint is required");
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error("backfill-hls: --endpoint must not contain credentials");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`backfill-hls: --endpoint must use https:// for non-loopback host "${host}"`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

function resolveDownloadUrl(baseUrl, rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  if (clean.startsWith("/")) return `${baseUrl}${clean}`;
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return "";
  }
  if (parsed.username || parsed.password) return "";
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`backfill-hls: refusing non-HTTPS media download URL "${clean}"`);
  }
  return parsed.href;
}

async function downloadToFile(url, destPath, fetchImpl) {
  const res = await fetchImpl(url, { method: "GET" });
  if (!res.ok) {
    throw new Error(`Download failed (${url}, HTTP ${res.status})`);
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.byteLength === 0) {
    throw new Error(`Downloaded empty MP4 from ${url}`);
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
  return buf.byteLength;
}

export async function runReplayHlsBackfill({
  endpoint,
  secret,
  replayId = "",
  limit = 50,
  force = false,
  dryRun = false,
  encoder = "auto",
  tmpDir = "",
  concurrency = DEFAULT_HLS_UPLOAD_CONCURRENCY,
  fetchImpl = globalThis.fetch,
  packageHlsImpl = packageMp4ToCmafHls,
} = {}) {
  const base = normalizeEndpoint(endpoint);
  if (!dryRun && (!secret || String(secret).trim().length < 16)) {
    throw new Error("backfill-hls: --secret / REPLAY_PUBLISHER_SECRET (>= 16 chars) is required");
  }
  const authHeaders = secret
    ? {
        Authorization: `Bearer ${String(secret).trim()}`,
        Accept: "application/json",
      }
    : { Accept: "application/json" };

  const targets = [];
  if (replayId) {
    const cleanReplayId = String(replayId).trim();
    if (!cleanReplayId || cleanReplayId.includes("..") || !VALID_REPLAY_ID_RX.test(cleanReplayId)) {
      throw new Error(`backfill-hls: invalid --replay-id "${replayId}"`);
    }
    const res = await fetchImpl(`${base}/v1/replays/${encodeURIComponent(cleanReplayId)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    const doc = await res.json().catch(() => null);
    if (!res.ok || !doc || !doc.ok || !doc.replay) {
      throw new Error(`Replay not found (${cleanReplayId}, HTTP ${res.status})`);
    }
    targets.push(doc.replay);
  } else {
    let offset = 0;
    const pageSize = 100;
    while (targets.length < limit) {
      const res = await fetchImpl(`${base}/v1/replays?limit=${pageSize}&offset=${offset}`, {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      const doc = await res.json().catch(() => null);
      if (!res.ok || !doc || !doc.ok || !Array.isArray(doc.items)) {
        throw new Error(`Failed to list replays (HTTP ${res.status})`);
      }
      if (doc.items.length === 0) break;
      for (const item of doc.items) {
        if (!item || !item.replayId || !item.videoUrl) continue;
        const needsPrimary = force || !item.hlsUrl;
        const needsChase = Boolean(item.videoChaseUrl) && (force || !item.hlsChaseUrl);
        if (needsPrimary || needsChase) {
          targets.push(item);
          if (targets.length >= limit) break;
        }
      }
      offset += doc.items.length;
      if (offset >= Number(doc.total || 0)) break;
    }
  }

  const results = [];
  for (const item of targets) {
    if (!item.videoUrl) {
      results.push({ replayId: item.replayId, status: "skipped_no_video" });
      continue;
    }
    const needsPrimary = force || !item.hlsUrl;
    const needsChase = Boolean(item.videoChaseUrl) && (force || !item.hlsChaseUrl);
    if (!needsPrimary && !needsChase) {
      results.push({ replayId: item.replayId, status: "skipped_already_has_hls" });
      continue;
    }
    if (dryRun) {
      results.push({
        replayId: item.replayId,
        board: item.board,
        status: "dry_run",
        needsPrimary,
        needsChase,
      });
      continue;
    }

    const tempRoot = resolveRenderTempRoot(tmpDir);
    const workDir = fs.mkdtempSync(path.join(tempRoot, "rekart-hls-backfill-"));
    try {
      const encId = encodeURIComponent(item.replayId);
      let hlsPrimaryUp = null;
      let hlsChaseUp = null;

      const hlsLadder = resolveReplayHlsLadder({
        width: Number(item.width) || 1280,
        height: Number(item.height) || 720,
      });

      if (needsPrimary) {
        const primaryUrl = resolveDownloadUrl(base, item.videoUrl);
        const primaryMp4 = path.join(workDir, "primary.mp4");
        await downloadToFile(primaryUrl, primaryMp4, fetchImpl);
        const bundle = await packageHlsImpl({
          inputMp4Path: primaryMp4,
          outDir: path.join(workDir, "hls_primary"),
          ladder: hlsLadder,
          segmentDurationSec: 4,
          encoder,
        });
        hlsPrimaryUp = await uploadHlsBundle({
          baseUrl: base,
          uploadBasePath: `/v1/replays/${encId}/media/hls/primary`,
          authHeaders,
          hlsBundle: bundle,
          fetchImpl,
          concurrency,
        });
      }

      if (needsChase) {
        const chaseUrl = resolveDownloadUrl(base, item.videoChaseUrl);
        const chaseMp4 = path.join(workDir, "chase.mp4");
        await downloadToFile(chaseUrl, chaseMp4, fetchImpl);
        const bundle = await packageHlsImpl({
          inputMp4Path: chaseMp4,
          outDir: path.join(workDir, "hls_chase"),
          ladder: hlsLadder,
          segmentDurationSec: 4,
          encoder,
        });
        hlsChaseUp = await uploadHlsBundle({
          baseUrl: base,
          uploadBasePath: `/v1/replays/${encId}/media/hls/chase`,
          authHeaders,
          hlsBundle: bundle,
          fetchImpl,
          concurrency,
        });
      }

      const pubRes = await fetchImpl(`${base}/v1/replays/publish`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          replayId: item.replayId,
          submissionId: item.submissionId || null,
          board: item.board,
          trackId: item.trackId,
          team: item.team,
          kartId: item.kartId || "demo_kart",
          engineId: item.engineId || "rekart_phys",
          engineSha256: item.engineSha256 || "",
          finishTimeMs: item.finishTimeMs,
          durationMs: item.durationMs,
          laps: item.laps || 1,
          stepDtMs: item.stepDtMs || 16,
          tasTag: item.tasTag || "AI",
          overlayStyle: item.overlayStyle || "client-replay-theater",
          width: item.width || 1280,
          height: item.height || 720,
          fps: item.fps || 60,
          videoBytes: item.videoBytes || 0,
          videoSha256: item.videoSha256 || null,
          cameraMode: item.cameraMode || "chase_near",
          ...(item.videoChaseUrl
            ? {
                chaseCameraMode: item.chaseCameraMode || "chase_near",
                champion: item.champion || null,
                videoChaseBytes: item.videoChaseBytes || 0,
                videoChaseSha256: item.videoChaseSha256 || null,
              }
            : {}),
          ...(hlsPrimaryUp
            ? {
                hlsBytes: hlsPrimaryUp.totalBytes,
                hlsVariants: hlsPrimaryUp.variants,
              }
            : {}),
          ...(hlsChaseUp
            ? {
                hlsChaseBytes: hlsChaseUp.totalBytes,
                ...(!hlsPrimaryUp && hlsChaseUp.variants ? { hlsVariants: hlsChaseUp.variants } : {}),
              }
            : {}),
          recordedAt: item.recordedAt || new Date().toISOString(),
        }),
      });
      const pubBody = await pubRes.json().catch(() => null);
      if (!pubRes.ok || !pubBody || !pubBody.ok) {
        throw new Error(`Republish failed for ${item.replayId} (HTTP ${pubRes.status}): ${JSON.stringify(pubBody)}`);
      }

      results.push({
        replayId: item.replayId,
        status: "updated",
        hlsUrl: pubBody.replay?.hlsUrl || null,
        hlsChaseUrl: pubBody.replay?.hlsChaseUrl || null,
        hlsBytes: hlsPrimaryUp ? hlsPrimaryUp.totalBytes : Number(item.hlsBytes) || 0,
        hlsChaseBytes: hlsChaseUp ? hlsChaseUp.totalBytes : Number(item.hlsChaseBytes) || 0,
      });
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  return {
    ok: true,
    matchedCount: targets.length,
    processedCount: results.filter((r) => r.status === "updated").length,
    results,
  };
}

function parseCliArgs(argv) {
  const args = {
    endpoint: process.env.REKART_ARENA_ENDPOINT || "https://api.arena.rekart.racing",
    secret: process.env.REPLAY_PUBLISHER_SECRET || "",
    replayId: "",
    limit: 50,
    force: false,
    dryRun: false,
    encoder: normalizeVideoEncoderPreference(process.env.REKART_VIDEO_ENCODER || "auto"),
    tmpDir: process.env.REKART_RENDER_TMP_DIR || "",
    concurrency: DEFAULT_HLS_UPLOAD_CONCURRENCY,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--endpoint" && argv[i + 1]) args.endpoint = argv[++i];
    else if (a === "--secret" && argv[i + 1]) args.secret = argv[++i];
    else if (a === "--replay-id" && argv[i + 1]) args.replayId = argv[++i];
    else if (a === "--limit" && argv[i + 1]) args.limit = Math.max(1, Math.min(500, Math.trunc(Number(argv[++i]))));
    else if (a === "--force") args.force = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--encoder" && argv[i + 1]) args.encoder = normalizeVideoEncoderPreference(argv[++i]);
    else if (a === "--tmp-dir" && argv[i + 1]) args.tmpDir = path.resolve(argv[++i]);
    else if (a === "--concurrency" && argv[i + 1]) args.concurrency = Math.max(1, Math.min(12, Math.trunc(Number(argv[++i]))));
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
      "Usage: REPLAY_PUBLISHER_SECRET=<secret> node arena/replays/backfill-hls-cli.mjs [--endpoint <url>] [--replay-id <id>] [--limit 50] [--force] [--dry-run] [--encoder auto|videotoolbox|libx264] [--tmp-dir <dir>] [--json]",
    );
    process.exit(0);
  }
  const summary = await runReplayHlsBackfill(args);
  console.log(JSON.stringify(summary, null, 2));
}
