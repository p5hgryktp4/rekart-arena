import {
  validateArenaColorPreferenceInput,
  validateArenaDriverPreferenceInput,
} from "../../../../WebClient/public/play/arena-appearance.js";
import {
  HEX_64_RX,
  MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES,
  MAX_REPLAY_FAILED_LOG,
  MAX_REPLAY_KSVX_GZIP_BYTES,
  MAX_REPLAY_KSV_BYTES,
  MAX_REPLAY_QUEUE_LENGTH,
  PRIVACY_MODE_STANDARD,
  REPLAYS_SCHEMA,
  REPLAY_FAILED_KV_KEY,
  REPLAY_INDEX_KV_KEY,
  REPLAY_PENDING_DIRTY_KV_KEY,
  REPLAY_PENDING_PREFIX,
  REPLAY_RENDER_QUEUE_KV_KEY,
  RETENTION_TTL_SECONDS,
  TRACK_ID_RX,
  VALID_ENGINE_IDS_SET,
  VALID_REPLAY_ID_RX,
} from "../config/constants.mjs";
import {
  base64ToBytes,
  sha256Hex,
} from "../lib/crypto.mjs";
import {
  jsonResponse,
  kvReadJson,
  readBoundedTextBody,
} from "../lib/http.mjs";
import {
  loadReplayMetaD1,
  pruneReplayVideoD1,
} from "../storage/d1-queries.mjs";
import {
  getPrimaryD1,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  upsertReplayMetaD1,
} from "../storage/d1-repository.mjs";

export function sanitizeReplayId(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 116);
  if (!clean || clean.includes("..") || !VALID_REPLAY_ID_RX.test(clean)) return null;
  return clean;
}

export function buildDeterministicReplayId(submissionId, trackId) {
  const subPart = String(submissionId || "").replace(/^sub_/, "").slice(0, 48);
  const trackPart = String(trackId || "").replace(/[^A-Za-z0-9_.-]+/g, "").slice(0, 48);
  return sanitizeReplayId(`rpl_${subPart}_${trackPart}`);
}

export async function buildDeterministicBattleReplayId(board, batchId, matchId, trackId) {
  const boardPart = String(board || "").replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 20);
  const rawBatch = String(batchId || "").trim();
  const cleanBatch = rawBatch.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[-._]+|[-._]+$/g, "");
  const batchPart =
    cleanBatch.length > 28
      ? `${cleanBatch.slice(0, 19)}_${(await sha256Hex(rawBatch)).slice(0, 8)}`
      : cleanBatch;
  const matchPart = String(matchId || "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[-._]+|[-._]+$/g, "").slice(0, 20);
  const trackPart = String(trackId || "").replace(/[^A-Za-z0-9_.-]+/g, "").slice(0, 32);
  if (!boardPart || !batchPart || !matchPart || !trackPart) return null;
  return sanitizeReplayId(`rpl_btl_${boardPart}_${batchPart}_${matchPart}_${trackPart}`);
}

export function resolvePublicReplayAssetUrl(env, replayId, kind, r2Key, storageBackend) {
  const mediaPublicBase = String(env && env.MEDIA_PUBLIC_BASE_URL ? env.MEDIA_PUBLIC_BASE_URL : "")
    .trim()
    .replace(/\/+$/, "");
  if (mediaPublicBase && storageBackend === "media_r2" && r2Key) {
    return `${mediaPublicBase}/${String(r2Key).replace(/^\/+/, "")}`;
  }
  return `/v1/replays/${encodeURIComponent(replayId)}/${kind}`;
}

export function resolvePublicReplayHlsAssetUrl(env, replayId, variant, bundleId, relPath, r2Key, storageBackend) {
  const mediaPublicBase = String(env && env.MEDIA_PUBLIC_BASE_URL ? env.MEDIA_PUBLIC_BASE_URL : "")
    .trim()
    .replace(/\/+$/, "");
  if (mediaPublicBase && storageBackend === "media_r2" && r2Key) {
    return `${mediaPublicBase}/${String(r2Key).replace(/^\/+/, "")}`;
  }
  const cleanRel = String(relPath || "master.m3u8").replace(/^\/+/, "");
  return `/v1/replays/${encodeURIComponent(replayId)}/hls/${encodeURIComponent(variant)}/${encodeURIComponent(bundleId)}/${cleanRel}`;
}

export async function putPublicReplayBlob(
  mediaR2,
  store,
  { r2Key, kvKey, bytes, contentType, cacheControl, contentEncoding = null, contentDisposition = null, kvTtlSec = null },
) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (mediaR2) {
    await mediaR2.put(r2Key, buf, {
      httpMetadata: {
        contentType,
        ...(cacheControl ? { cacheControl } : {}),
        ...(contentEncoding ? { contentEncoding } : {}),
        ...(contentDisposition ? { contentDisposition } : {}),
      },
    });
    return { storageBackend: "media_r2", r2Key, kvKey: null };
  }
  if (!store) {
    throw new Error("Gateway storage unavailable for replay artifact");
  }
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const putOpts = Number.isFinite(Number(kvTtlSec)) && Number(kvTtlSec) > 0
    ? { expirationTtl: Math.trunc(Number(kvTtlSec)) }
    : undefined;
  await store.put(kvKey, ab, putOpts);
  return { storageBackend: "kv_replay", r2Key: null, kvKey };
}

export async function getPublicReplayBlob(mediaR2, store, { storageBackend, r2Key, kvKey }) {
  if (storageBackend === "media_r2") {
    if (!mediaR2 || !r2Key) return null;
    const obj = await mediaR2.get(r2Key);
    if (!obj) return null;
    const ab = typeof obj.arrayBuffer === "function" ? await obj.arrayBuffer() : null;
    return ab ? new Uint8Array(ab) : null;
  }
  if (!store || !kvKey) return null;
  const ab = await store.get(kvKey, "arrayBuffer");
  return ab ? new Uint8Array(ab) : null;
}

export async function loadReplayRenderQueue(store) {
  const raw = await kvReadJson(store, REPLAY_RENDER_QUEUE_KV_KEY);
  return Array.isArray(raw) ? raw : [];
}

export async function saveReplayRenderQueue(store, queue) {
  const trimmed = Array.isArray(queue) ? queue.slice(-MAX_REPLAY_QUEUE_LENGTH) : [];
  await store.put(REPLAY_RENDER_QUEUE_KV_KEY, JSON.stringify(trimmed));
  return trimmed;
}

export function buildReplayQueueEntry(j, nowMs) {
  return {
    replayId: j.replayId,
    submissionId: j.submissionId || null,
    board: j.board || "single_tt",
    trackId: j.trackId,
    team: j.team,
    kartId: j.kartId || "demo_kart",
    engineId: j.engineId || "rekart_phys",
    tasTag: j.tasTag === "TAS" ? "TAS" : "AI",
    finishTimeMs: Number.isFinite(Number(j.finishTimeMs)) ? Math.round(Number(j.finishTimeMs)) : null,
    status: "queued",
    attempts: 0,
    enqueuedAt: new Date(nowMs).toISOString(),
    enqueuedAtMs: nowMs,
    leaseExpiresAtMs: 0,
    workerId: null,
  };
}

export async function enqueueReplayRenderJobs(store, jobs = [], nowMs = Date.now()) {
  if (!store || !Array.isArray(jobs) || jobs.length === 0) return [];
  const queue = await loadReplayRenderQueue(store);
  const byId = new Map();
  for (const item of queue) {
    if (item && item.replayId) byId.set(item.replayId, item);
  }
  const enqueuedIds = [];
  for (const j of jobs) {
    if (!j || !j.replayId) continue;
    byId.set(j.replayId, buildReplayQueueEntry(j, nowMs));
    enqueuedIds.push(j.replayId);
  }
  await saveReplayRenderQueue(store, [...byId.values()]);
  return enqueuedIds;
}

/**
 * O(1) single-KV-op staging for automatic replay enqueue inside `finalizeJudgeSubmissionResult`.
 * Uses 1 `put` (0 `get`s, zero concurrent read-modify-write races) when `store.list` is available
 * (standard Cloudflare Workers KV); drained into `replay_render_queue:v1` by `/v1/replays/queue/claim`.
 */
export async function stagePendingReplayRenderJobs(
  store,
  submissionId,
  jobs = [],
  nowMs = Date.now(),
  { setDirtyMarker = true } = {},
) {
  if (!store || !Array.isArray(jobs) || jobs.length === 0) return [];
  if (typeof store.list !== "function") {
    return enqueueReplayRenderJobs(store, jobs, nowMs);
  }
  const entries = [];
  const enqueuedIds = [];
  for (const j of jobs) {
    if (!j || !j.replayId) continue;
    entries.push(buildReplayQueueEntry(j, nowMs));
    enqueuedIds.push(j.replayId);
  }
  if (entries.length === 0) return [];
  const batchKey = `${REPLAY_PENDING_PREFIX}${String(submissionId || nowMs)}`;
  const puts = [
    store.put(batchKey, JSON.stringify({ submissionId: submissionId || null, entries, enqueuedAtMs: nowMs }), {
      expirationTtl: RETENTION_TTL_SECONDS,
    }),
  ];
  if (setDirtyMarker) {
    const dirtyToken = `${nowMs}:${Math.random().toString(36).slice(2, 8)}`;
    puts.push(
      store.put(REPLAY_PENDING_DIRTY_KV_KEY, dirtyToken, {
        expirationTtl: RETENTION_TTL_SECONDS,
      }),
    );
  }
  await Promise.all(puts);
  return enqueuedIds;
}

export async function drainPendingReplayBatchesIntoQueue(store, queue) {
  if (!store || typeof store.list !== "function") return { queue, drained: false };
  // Guard KV list() behind a cheap get() dirty marker so idle polling uses 0 list ops/day
  // (Cloudflare Workers KV Free tier caps list() at 1,000/day vs 100,000/day for get()).
  const dirtyMarker = await store.get(REPLAY_PENDING_DIRTY_KV_KEY);
  if (!dirtyMarker) return { queue, drained: false };
  const listed = await store.list({ prefix: REPLAY_PENDING_PREFIX, limit: 12 });
  const keys = listed && Array.isArray(listed.keys) ? listed.keys : [];
  const allDrained = listed && listed.list_complete !== false && keys.length < 12;
  if (keys.length === 0) {
    if (allDrained && typeof store.delete === "function") {
      const latestMarker = await store.get(REPLAY_PENDING_DIRTY_KV_KEY);
      if (latestMarker === dirtyMarker) {
        await store.delete(REPLAY_PENDING_DIRTY_KV_KEY);
      }
    }
    return { queue, drained: false };
  }
  const byId = new Map();
  for (const item of queue) {
    if (item && item.replayId) byId.set(item.replayId, item);
  }
  let drainedAny = false;
  for (const k of keys) {
    const keyName = typeof k === "string" ? k : (k && k.name);
    if (!keyName || !keyName.startsWith(REPLAY_PENDING_PREFIX)) continue;
    const batch = await kvReadJson(store, keyName);
    const entries = batch && Array.isArray(batch.entries) ? batch.entries : [];
    for (const ent of entries) {
      if (ent && ent.replayId && !byId.has(ent.replayId)) {
        byId.set(ent.replayId, ent);
        drainedAny = true;
      }
    }
    await store.delete(keyName);
  }
  if (allDrained && typeof store.delete === "function") {
    const latestMarker = await store.get(REPLAY_PENDING_DIRTY_KV_KEY);
    if (latestMarker === dirtyMarker) {
      await store.delete(REPLAY_PENDING_DIRTY_KV_KEY);
    }
  }
  return { queue: [...byId.values()], drained: drainedAny || keys.length > 0 };
}

export async function removeReplayFromRenderQueue(store, replayId) {
  if (!store || !replayId) return;
  const queue = await loadReplayRenderQueue(store);
  const next = queue.filter((q) => q && q.replayId !== replayId);
  if (next.length !== queue.length) {
    await saveReplayRenderQueue(store, next);
  }
}

export async function loadReplayFailedList(store) {
  if (!store) return [];
  const raw = await kvReadJson(store, REPLAY_FAILED_KV_KEY);
  return Array.isArray(raw) ? raw : [];
}

export async function recordReplayRenderFailure(store, entry) {
  if (!store || !entry || !entry.replayId) return;
  const current = await loadReplayFailedList(store);
  const filtered = current.filter((item) => item && item.replayId !== entry.replayId);
  const next = [
    {
      replayId: entry.replayId,
      board: entry.board || null,
      trackId: entry.trackId || null,
      team: entry.team || null,
      reason: String(entry.reason || "Render failed").slice(0, 300),
      failedAt: entry.failedAt || new Date().toISOString(),
    },
    ...filtered,
  ].slice(0, MAX_REPLAY_FAILED_LOG);
  await store.put(REPLAY_FAILED_KV_KEY, JSON.stringify(next));
}

export async function clearReplayRenderFailure(store, replayId) {
  if (!store || !replayId) return;
  const current = await loadReplayFailedList(store);
  const next = current.filter((item) => item && item.replayId !== replayId);
  if (next.length !== current.length) {
    await store.put(REPLAY_FAILED_KV_KEY, JSON.stringify(next));
  }
}

export async function loadReplayIndex(store) {
  const raw = await kvReadJson(store, REPLAY_INDEX_KV_KEY);
  if (raw && raw.schema === REPLAYS_SCHEMA && Array.isArray(raw.items)) {
    return raw;
  }
  return {
    schema: REPLAYS_SCHEMA,
    updatedAt: null,
    items: [],
  };
}

export function buildPublicReplayView(rec, env) {
  if (!rec || typeof rec !== "object") return null;
  const isWebMediaPublished = !rec.status || rec.status === "ready";
  const videoUrl = isWebMediaPublished
    ? rec.externalVideoUrl ||
      (rec.videoAsset
        ? resolvePublicReplayAssetUrl(env, rec.replayId, "video", rec.videoAsset.r2Key, rec.videoAsset.storageBackend)
        : null)
    : null;
  const posterUrl = isWebMediaPublished
    ? rec.externalPosterUrl ||
      (rec.posterAsset
        ? resolvePublicReplayAssetUrl(env, rec.replayId, "poster", rec.posterAsset.r2Key, rec.posterAsset.storageBackend)
        : null)
    : null;
  const posterWebpUrl = isWebMediaPublished
    ? rec.externalPosterWebpUrl ||
      (rec.posterWebpAsset
        ? resolvePublicReplayAssetUrl(
            env,
            rec.replayId,
            "poster.webp",
            rec.posterWebpAsset.r2Key,
            rec.posterWebpAsset.storageBackend,
          )
        : null)
    : null;
  const ksvxUrl =
    rec.externalKsvxUrl ||
    (rec.ksvxAsset
      ? resolvePublicReplayAssetUrl(env, rec.replayId, "ksvx", rec.ksvxAsset.r2Key, rec.ksvxAsset.storageBackend)
      : null);
  const ksvUrl =
    rec.externalKsvUrl ||
    (rec.ksvAsset
      ? resolvePublicReplayAssetUrl(env, rec.replayId, "ksv", rec.ksvAsset.r2Key, rec.ksvAsset.storageBackend)
      : null);
  const videoChaseUrl = isWebMediaPublished
    ? rec.externalVideoChaseUrl ||
      (rec.videoChaseAsset
        ? resolvePublicReplayAssetUrl(
            env,
            rec.replayId,
            "video_chase",
            rec.videoChaseAsset.r2Key,
            rec.videoChaseAsset.storageBackend,
          )
        : null)
    : null;
  const videoNativeUrl =
    rec.externalVideoNativeUrl ||
    (rec.videoNativeAsset
      ? resolvePublicReplayAssetUrl(
          env,
          rec.replayId,
          "video_native",
          rec.videoNativeAsset.r2Key,
          rec.videoNativeAsset.storageBackend,
        )
      : null);
  const hlsUrl = isWebMediaPublished
    ? rec.externalHlsUrl ||
      (rec.hlsAsset && rec.hlsAsset.bundleId
        ? resolvePublicReplayHlsAssetUrl(
            env,
            rec.replayId,
            "primary",
            rec.hlsAsset.bundleId,
            "master.m3u8",
            rec.hlsAsset.r2Key,
            rec.hlsAsset.storageBackend,
          )
        : null)
    : null;
  const hlsChaseUrl = isWebMediaPublished
    ? rec.externalHlsChaseUrl ||
      (rec.hlsChaseAsset && rec.hlsChaseAsset.bundleId
        ? resolvePublicReplayHlsAssetUrl(
            env,
            rec.replayId,
            "chase",
            rec.hlsChaseAsset.bundleId,
            "master.m3u8",
            rec.hlsChaseAsset.r2Key,
            rec.hlsChaseAsset.storageBackend,
          )
        : null)
    : null;

  return {
    replayId: rec.replayId,
    submissionId: rec.submissionId || null,
    board: rec.board,
    trackId: rec.trackId,
    team: rec.team,
    kartId: rec.kartId || null,
    engineId: rec.engineId || "rekart_phys",
    engineSha256: rec.engineSha256 || "",
    finishTimeMs: Number.isFinite(Number(rec.finishTimeMs)) ? Math.round(Number(rec.finishTimeMs)) : null,
    durationMs: Number.isFinite(Number(rec.durationMs)) ? Math.round(Number(rec.durationMs)) : null,
    laps: Number.isFinite(Number(rec.laps)) ? Math.max(1, Math.trunc(Number(rec.laps))) : 1,
    stepDtMs: Number.isFinite(Number(rec.stepDtMs)) ? Number(rec.stepDtMs) : 16,
    tasTag: rec.tasTag === "TAS" ? "TAS" : "AI",
    cameraMode: rec.cameraMode || "chase_near",
    overlayStyle: rec.overlayStyle || "client-replay-theater",
    width: Number(rec.width) || 1280,
    height: Number(rec.height) || 720,
    fps: Number(rec.fps) || 60,
    videoBytes: Number(rec.videoBytes) || 0,
    videoSha256: rec.videoSha256 || null,
    videoChaseUrl,
    videoChaseBytes: Number(rec.videoChaseBytes) || 0,
    videoChaseSha256: rec.videoChaseSha256 || null,
    ...(videoNativeUrl
      ? {
          videoNativeUrl,
          videoNativeBytes: Number(rec.videoNativeBytes) || 0,
          videoNativeSha256: rec.videoNativeSha256 || null,
        }
      : {}),
    ...(rec.nativeVerified === true || Boolean(videoNativeUrl)
      ? {
          nativeVerified: true,
          ...(rec.nativeVerifiedAt ? { nativeVerifiedAt: String(rec.nativeVerifiedAt) } : {}),
        }
      : {}),
    hlsUrl,
    hlsBytes: Number(rec.hlsBytes) || (rec.hlsAsset && Number(rec.hlsAsset.bytes)) || 0,
    hlsChaseUrl,
    hlsChaseBytes: Number(rec.hlsChaseBytes) || (rec.hlsChaseAsset && Number(rec.hlsChaseAsset.bytes)) || 0,
    hlsVariants: Array.isArray(rec.hlsVariants) && rec.hlsVariants.length > 0 ? rec.hlsVariants : null,
    chaseCameraMode: rec.chaseCameraMode || null,
    champion: rec.champion && typeof rec.champion === "object" ? rec.champion : null,
    ksvxBytes: Number(rec.ksvxBytes) || 0,
    ksvxSha256: rec.ksvxSha256 || null,
    ksvBytes: Number(rec.ksvBytes) || 0,
    ksvSha256: rec.ksvSha256 || null,
    videoUrl,
    posterUrl,
    posterWebpUrl,
    ksvxUrl,
    ksvUrl,
    ...(rec.status === "staged" || rec.status === "rendering"
      ? { status: "rendering" }
      : rec.status === "replay_only"
        ? { status: "replay_only" }
        : rec.status === "render_failed"
          ? { status: "render_failed" }
          : {}),
    recordedAt: rec.recordedAt || rec.updatedAt || null,
  };
}

function isProtectedRawReplayKey(key) {
  const s = String(key || "").trim();
  if (!s) return false;
  if (/\.(ksvx(\.gz)?|ksv)$/i.test(s)) return true;
  if (/^replay_blob:[^:]+:(ksvx|ksvx_gz|ksv)$/i.test(s)) return true;
  return false;
}

export function buildPrunedReplayMeta(existing, nowMs = Date.now()) {
  if (!existing || typeof existing !== "object") return null;
  return {
    ...existing,
    status: "replay_only",
    videoAsset: null,
    videoChaseAsset: null,
    hlsAsset: null,
    hlsChaseAsset: null,
    posterAsset: null,
    posterWebpAsset: null,
    videoBytes: 0,
    videoSha256: null,
    videoChaseBytes: 0,
    videoChaseSha256: null,
    hlsBytes: 0,
    hlsChaseBytes: 0,
    hlsVariants: null,
    externalVideoUrl: null,
    externalVideoChaseUrl: null,
    externalHlsUrl: null,
    externalHlsChaseUrl: null,
    externalPosterUrl: null,
    externalPosterWebpUrl: null,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Prune rendered video/HLS/poster media for a replay while strictly preserving
 * raw `.ksvx` / `.ksv` replay files and transitioning metadata to `replay_only`.
 */
export async function pruneReplayVideoMediaAssets({
  env = null,
  ctx = null,
  store = null,
  primaryDb = null,
  mediaR2 = null,
  replayId,
  nowMs = Date.now(),
}) {
  const cleanId = sanitizeReplayId(replayId);
  if (!cleanId) {
    return {
      found: false,
      prunedVideoOnly: false,
      keptReplayFiles: false,
      deletedR2Count: 0,
      deletedR2Keys: [],
      totalPublished: 0,
      replay: null,
    };
  }
  const existing = primaryDb
    ? await loadReplayMetaD1(primaryDb, cleanId)
    : store
      ? await kvReadJson(store, `replay_meta:${cleanId}`)
      : null;

  const protectedR2Keys = new Set();
  if (existing) {
    if (existing.ksvxAsset && existing.ksvxAsset.r2Key) protectedR2Keys.add(String(existing.ksvxAsset.r2Key));
    if (existing.ksvAsset && existing.ksvAsset.r2Key) protectedR2Keys.add(String(existing.ksvAsset.r2Key));
  }

  const r2KeysToDelete = new Set();
  const kvKeysToDelete = new Set();
  if (existing) {
    for (const assetField of [
      "videoAsset",
      "videoChaseAsset",
      "hlsAsset",
      "hlsChaseAsset",
      "posterAsset",
      "posterWebpAsset",
    ]) {
      const asset = existing[assetField];
      if (!asset || typeof asset !== "object") continue;
      if (asset.r2Key) {
        const key = String(asset.r2Key);
        if (!protectedR2Keys.has(key) && !isProtectedRawReplayKey(key)) {
          r2KeysToDelete.add(key);
        }
      }
      if (asset.kvKey) {
        const key = String(asset.kvKey);
        if (!isProtectedRawReplayKey(key)) {
          kvKeysToDelete.add(key);
        }
      }
    }
  }
  if (mediaR2 && typeof mediaR2.list === "function") {
    const r2Prefix = `public/replays/${cleanId}/`;
    let cursor = undefined;
    for (let page = 0; page < 50; page += 1) {
      const listed = await mediaR2.list({
        prefix: r2Prefix,
        limit: 500,
        ...(cursor ? { cursor } : {}),
      });
      for (const obj of (listed && listed.objects) || []) {
        const key = obj && obj.key ? String(obj.key) : "";
        if (!key || !key.startsWith(r2Prefix)) continue;
        if (protectedR2Keys.has(key) || isProtectedRawReplayKey(key)) continue;
        r2KeysToDelete.add(key);
      }
      if (!listed || !listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
  }

  if (!existing && r2KeysToDelete.size === 0) {
    return {
      found: false,
      prunedVideoOnly: false,
      keptReplayFiles: false,
      deletedR2Count: 0,
      deletedR2Keys: [],
      totalPublished: 0,
      replay: null,
    };
  }

  const deletedR2Keys = [];
  if (mediaR2 && typeof mediaR2.delete === "function" && r2KeysToDelete.size > 0) {
    const allKeys = [...r2KeysToDelete];
    for (let i = 0; i < allKeys.length; i += 500) {
      const chunk = allKeys.slice(i, i + 500);
      await mediaR2.delete(chunk.length === 1 ? chunk[0] : chunk);
      deletedR2Keys.push(...chunk);
    }
  }

  const prunedMeta = existing ? buildPrunedReplayMeta(existing, nowMs) : null;
  const cleanKvMirror = async (kv) => {
    if (prunedMeta) {
      await kv.put(`replay_meta:${cleanId}`, JSON.stringify(prunedMeta));
    }
    if (typeof kv.list === "function") {
      const hlsPrefix = `replay_blob:${cleanId}:hls:`;
      let cursor = undefined;
      for (let page = 0; page < 20; page += 1) {
        const listed = await kv.list({ prefix: hlsPrefix, limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const k of (listed && listed.keys) || []) {
          const name = typeof k === "string" ? k : (k && k.name);
          if (name && name.startsWith(hlsPrefix)) kvKeysToDelete.add(name);
        }
        if (!listed || listed.list_complete !== false || !listed.cursor) break;
        cursor = listed.cursor;
      }
    }
    for (const k of [
      ...kvKeysToDelete,
      `replay_blob:${cleanId}:video`,
      `replay_blob:${cleanId}:video_chase`,
      `replay_blob:${cleanId}:poster`,
      `replay_blob:${cleanId}:poster_webp`,
    ]) {
      if (!isProtectedRawReplayKey(k)) {
        await kv.delete(k);
      }
    }
    await removeReplayFromRenderQueue(kv, cleanId);
    await clearReplayRenderFailure(kv, cleanId);
    const indexDoc = await loadReplayIndex(kv);
    const filtered = indexDoc.items.filter((it) => it && it.replayId !== cleanId);
    if (filtered.length !== indexDoc.items.length) {
      await kv.put(
        REPLAY_INDEX_KV_KEY,
        JSON.stringify({
          schema: REPLAYS_SCHEMA,
          updatedAt: new Date(nowMs).toISOString(),
          items: filtered,
        }),
      );
    }
  };

  let totalPublished = 0;
  let updatedD1 = false;
  if (primaryDb) {
    const d1Res = await pruneReplayVideoD1(primaryDb, cleanId, prunedMeta, { nowMs });
    updatedD1 = d1Res.updated;
    totalPublished = d1Res.totalPublished;
    await scheduleKvFallbackMirror(env, ctx, cleanKvMirror);
  } else if (store) {
    await cleanKvMirror(store);
    const indexAfter = await loadReplayIndex(store);
    totalPublished = Array.isArray(indexAfter.items) ? indexAfter.items.length : 0;
    await scheduleD1ShadowSync(env, ctx, (db) => pruneReplayVideoD1(db, cleanId, prunedMeta, { nowMs }));
  }

  return {
    found: true,
    prunedVideoOnly: true,
    updatedD1,
    keptReplayFiles: Boolean(prunedMeta && (prunedMeta.ksvxAsset || prunedMeta.ksvAsset)),
    deletedR2Count: deletedR2Keys.length,
    deletedR2Keys,
    totalPublished,
    replay: prunedMeta ? buildPublicReplayView(prunedMeta, env) : null,
  };
}

/**
 * Mark staged non-PB Time Trial replays as `replay_only` in KV (keeps `.ksvx`/`.ksv`
 * downloadable while never queueing them for video rendering).
 */
export async function markReplaysReplayOnlyKv(store, jobs = [], nowMs = Date.now()) {
  if (!store || !Array.isArray(jobs) || jobs.length === 0) return [];
  const markedIds = [];
  for (const job of jobs) {
    if (!job || !job.replayId) continue;
    const rid = sanitizeReplayId(job.replayId);
    if (!rid) continue;
    const existing = await kvReadJson(store, `replay_meta:${rid}`);
    if (existing && existing.status !== "ready") {
      const next = {
        ...existing,
        status: "replay_only",
        ...(job.team ? { team: job.team } : {}),
        ...(job.tasTag ? { tasTag: job.tasTag === "TAS" ? "TAS" : "AI" } : {}),
        ...(Number.isFinite(Number(job.finishTimeMs)) && Number(job.finishTimeMs) > 0
          ? { finishTimeMs: Math.round(Number(job.finishTimeMs)) }
          : {}),
        updatedAt: new Date(nowMs).toISOString(),
      };
      await store.put(`replay_meta:${rid}`, JSON.stringify(next));
    }
    markedIds.push(rid);
  }
  return markedIds;
}

export async function handleJudgeReplayUpload({
  req,
  env = null,
  ctx = null,
  store,
  mediaR2,
  meta,
  submissionId,
  nowMs,
}) {
  // Base64 of <= 4 MiB gzipped .ksvx + <= 1 MiB .ksv + JSON wrapper fits inside 7.5 MiB cap
  const bounded = await readBoundedTextBody(req, 7.5 * 1024 * 1024);
  if (!bounded.ok) {
    return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Replay upload exceeds 7.5 MiB cap" }, 413);
  }
  let body;
  try {
    body = JSON.parse(bounded.text);
  } catch (err) {
    return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_UPLOAD", error: "JSON object required" }, 400);
  }

  const trackId = String(body.trackId || "").trim();
  if (!TRACK_ID_RX.test(trackId) || trackId.includes("..")) {
    return jsonResponse({ ok: false, code: "INVALID_TRACK_ID", error: "Valid trackId required" }, 400);
  }
  const engineId = String(body.engineId || meta.engineId || "rekart_phys").trim();
  if (!VALID_ENGINE_IDS_SET.has(engineId)) {
    return jsonResponse({ ok: false, code: "INVALID_ENGINE_ID", error: "Unsupported engineId" }, 400);
  }
  const ksvxGzipB64 = typeof body.ksvxGzipBase64 === "string" ? body.ksvxGzipBase64.trim() : "";
  if (!ksvxGzipB64) {
    return jsonResponse({ ok: false, code: "MISSING_KSVX", error: "ksvxGzipBase64 is required" }, 400);
  }

  let ksvxGzipBytes;
  try {
    ksvxGzipBytes = base64ToBytes(ksvxGzipB64);
  } catch {
    return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvxGzipBase64" }, 400);
  }
  if (
    ksvxGzipBytes.byteLength < 20 ||
    ksvxGzipBytes.byteLength > MAX_REPLAY_KSVX_GZIP_BYTES ||
    ksvxGzipBytes[0] !== 0x1f ||
    ksvxGzipBytes[1] !== 0x8b
  ) {
    return jsonResponse(
      { ok: false, code: "INVALID_KSVX_GZIP", error: "ksvxGzipBase64 must be a bounded gzip stream (<= 4 MiB)" },
      400,
    );
  }

  const actualGzSha = await sha256Hex(ksvxGzipBytes);
  const declaredGzSha = String(body.ksvxGzipSha256 || "").trim().toLowerCase();
  if (declaredGzSha && declaredGzSha !== actualGzSha) {
    return jsonResponse({ ok: false, code: "KSVX_GZIP_SHA_MISMATCH", error: "ksvxGzipSha256 mismatch" }, 400);
  }
  const ksvxSha256 = HEX_64_RX.test(String(body.ksvxSha256 || "").trim().toLowerCase())
    ? String(body.ksvxSha256).trim().toLowerCase()
    : actualGzSha;

  const replayId = buildDeterministicReplayId(submissionId, trackId);
  if (!replayId) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Could not derive valid replayId" }, 400);
  }

  const ksvxAsset = await putPublicReplayBlob(mediaR2, store, {
    r2Key: `public/replays/${replayId}/${ksvxSha256.slice(0, 16)}.ksvx.gz`,
    kvKey: `replay_blob:${replayId}:ksvx_gz`,
    bytes: ksvxGzipBytes,
    contentType: "application/vnd.rekart.ksvx+json; charset=utf-8",
    contentEncoding: "gzip",
    contentDisposition: `attachment; filename="${replayId}.ksvx"`,
    cacheControl: "public, max-age=31536000, immutable",
    kvTtlSec: RETENTION_TTL_SECONDS,
  });
  ksvxAsset.gzipped = true;

  let ksvAsset = null;
  let ksvSha256 = null;
  let ksvBytesLen = 0;
  if (typeof body.ksvBase64 === "string" && body.ksvBase64.trim()) {
    let ksvBytes;
    try {
      ksvBytes = base64ToBytes(body.ksvBase64.trim());
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvBase64" }, 400);
    }
    if (ksvBytes.byteLength === 0 || ksvBytes.byteLength > MAX_REPLAY_KSV_BYTES) {
      return jsonResponse({ ok: false, code: "INVALID_KSV_SIZE", error: "ksvBase64 exceeds 1 MiB limit" }, 400);
    }
    const actualKsvSha = await sha256Hex(ksvBytes);
    const declaredKsvSha = String(body.ksvSha256 || "").trim().toLowerCase();
    if (declaredKsvSha && declaredKsvSha !== actualKsvSha) {
      return jsonResponse({ ok: false, code: "KSV_SHA_MISMATCH", error: "ksvSha256 mismatch" }, 400);
    }
    ksvSha256 = actualKsvSha;
    ksvBytesLen = ksvBytes.byteLength;
    ksvAsset = await putPublicReplayBlob(mediaR2, store, {
      r2Key: `public/replays/${replayId}/${ksvSha256.slice(0, 16)}.ksv`,
      kvKey: `replay_blob:${replayId}:ksv`,
      bytes: ksvBytes,
      contentType: "application/octet-stream",
      contentDisposition: `attachment; filename="${replayId}.ksv"`,
      cacheControl: "public, max-age=31536000, immutable",
      kvTtlSec: RETENTION_TTL_SECONDS,
    });
  }

  const finishTimeMs =
    Number.isFinite(Number(body.finishTimeMs)) && Number(body.finishTimeMs) > 0
      ? Math.round(Number(body.finishTimeMs))
      : null;
  const durationMs =
    Number.isFinite(Number(body.durationMs)) && Number(body.durationMs) > 0
      ? Math.round(Number(body.durationMs))
      : finishTimeMs;

  const replayDrvCheck = validateArenaDriverPreferenceInput(body.driverId ?? meta.driverId);
  const replayDriverId = replayDrvCheck.ok ? replayDrvCheck.value : null;
  const replayColCheck = validateArenaColorPreferenceInput(body.officialColorId ?? meta.officialColorId);
  const replayColorId = replayColCheck.ok ? replayColCheck.value : null;

  const replayMeta = {
    replayId,
    submissionId,
    status: "staged",
    privacyMode: meta.privacyMode,
    board: meta.board,
    trackId,
    team: meta.team,
    kartId: String(body.kartId || meta.kartId || "demo_kart").slice(0, 80),
    ...(replayDriverId ? { driverId: replayDriverId } : {}),
    ...(replayColorId !== null ? { officialColorId: replayColorId } : {}),
    engineId,
    engineSha256: HEX_64_RX.test(String(body.engineSha256 || "").trim().toLowerCase())
      ? String(body.engineSha256).trim().toLowerCase()
      : "",
    laps: Math.max(1, Math.trunc(Number(body.laps) || 1)),
    stepDtMs: Number.isFinite(Number(body.stepDtMs)) && Number(body.stepDtMs) > 0 ? Number(body.stepDtMs) : 16,
    durationMs,
    finishTimeMs,
    frameCount: Math.max(0, Math.trunc(Number(body.frameCount) || 0)),
    tasTag: "AI",
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxBytes: Math.max(0, Math.trunc(Number(body.ksvxBytes) || ksvxGzipBytes.byteLength)),
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvxAsset,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    ksvAsset,
    videoAsset: null,
    hlsAsset: null,
    hlsChaseAsset: null,
    posterAsset: null,
    posterWebpAsset: null,
    stagedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  const primaryDb = getPrimaryD1(env);
  if (primaryDb) {
    await upsertReplayMetaD1(primaryDb, replayMeta, { renderQueueState: "none", nowMs });
    await scheduleKvFallbackMirror(env, ctx, (kv) =>
      Promise.all([
        kv.put(`replay_meta:${replayId}`, JSON.stringify(replayMeta)),
        kv.put(REPLAY_PENDING_DIRTY_KV_KEY, `${nowMs}:${replayId.slice(-8)}`, {
          expirationTtl: RETENTION_TTL_SECONDS,
        }),
      ])
    );
  } else {
    await Promise.all([
      store.put(`replay_meta:${replayId}`, JSON.stringify(replayMeta)),
      store.put(REPLAY_PENDING_DIRTY_KV_KEY, `${nowMs}:${replayId.slice(-8)}`, {
        expirationTtl: RETENTION_TTL_SECONDS,
      }),
    ]);
    await scheduleD1ShadowSync(env, ctx, (db) =>
      upsertReplayMetaD1(db, replayMeta, { renderQueueState: "none", nowMs })
    );
  }

  return jsonResponse({
    ok: true,
    replayId,
    submissionId,
    trackId,
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    storageBackend: ksvxAsset.storageBackend,
  });
}

export async function handleJudgeBattleReplayUpload({
  req,
  env = null,
  ctx = null,
  store,
  mediaR2,
  board,
  privacyMode,
  nowMs,
}) {
  const bounded = await readBoundedTextBody(req, 24 * 1024 * 1024);
  if (!bounded.ok) {
    return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Battle replay upload exceeds 24 MiB cap" }, 413);
  }
  let body;
  try {
    body = JSON.parse(bounded.text);
  } catch (err) {
    return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_UPLOAD", error: "JSON object required" }, 400);
  }

  const batchId = String(body.batchId || "").trim();
  if (!batchId || !/^[A-Za-z0-9._:@/-]{1,96}$/.test(batchId)) {
    return jsonResponse({ ok: false, code: "INVALID_BATCH_ID", error: "Valid batchId is required" }, 400);
  }
  const matchId = String(body.matchId || "").trim();
  if (!matchId || matchId.includes("..") || !/^[A-Za-z0-9._-]{1,48}$/.test(matchId)) {
    return jsonResponse({ ok: false, code: "INVALID_MATCH_ID", error: "Valid matchId is required" }, 400);
  }
  const trackId = String(body.trackId || "").trim();
  if (!TRACK_ID_RX.test(trackId) || trackId.includes("..")) {
    return jsonResponse({ ok: false, code: "INVALID_TRACK_ID", error: "Valid trackId required" }, 400);
  }
  const racerCount = Number(body.racerCount);
  if (!Number.isInteger(racerCount) || racerCount < 2 || racerCount > 8) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATTLE_RACER_COUNT", error: "Battle replay requires racerCount integer in [2, 8]" },
      400,
    );
  }
  const engineId = String(body.engineId || "rekart_phys").trim();
  if (!VALID_ENGINE_IDS_SET.has(engineId)) {
    return jsonResponse({ ok: false, code: "INVALID_ENGINE_ID", error: "Unsupported engineId" }, 400);
  }
  const ksvxGzipB64 = typeof body.ksvxGzipBase64 === "string" ? body.ksvxGzipBase64.trim() : "";
  if (!ksvxGzipB64) {
    return jsonResponse({ ok: false, code: "MISSING_KSVX", error: "ksvxGzipBase64 is required" }, 400);
  }

  let ksvxGzipBytes;
  try {
    ksvxGzipBytes = base64ToBytes(ksvxGzipB64);
  } catch {
    return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvxGzipBase64" }, 400);
  }
  if (
    ksvxGzipBytes.byteLength < 20 ||
    ksvxGzipBytes.byteLength > MAX_BATTLE_REPLAY_KSVX_GZIP_BYTES ||
    ksvxGzipBytes[0] !== 0x1f ||
    ksvxGzipBytes[1] !== 0x8b
  ) {
    return jsonResponse(
      { ok: false, code: "INVALID_KSVX_GZIP", error: "ksvxGzipBase64 must be a bounded gzip stream (<= 16 MiB)" },
      400,
    );
  }

  const actualGzSha = await sha256Hex(ksvxGzipBytes);
  const declaredGzSha = String(body.ksvxGzipSha256 || "").trim().toLowerCase();
  if (declaredGzSha && declaredGzSha !== actualGzSha) {
    return jsonResponse({ ok: false, code: "KSVX_GZIP_SHA_MISMATCH", error: "ksvxGzipSha256 mismatch" }, 400);
  }
  const ksvxSha256 = HEX_64_RX.test(String(body.ksvxSha256 || "").trim().toLowerCase())
    ? String(body.ksvxSha256).trim().toLowerCase()
    : actualGzSha;

  const replayId = await buildDeterministicBattleReplayId(board, batchId, matchId, trackId);
  if (!replayId) {
    return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Could not derive valid battle replayId" }, 400);
  }

  const ksvxAsset = await putPublicReplayBlob(mediaR2, store, {
    r2Key: `public/replays/${replayId}/${ksvxSha256.slice(0, 16)}.ksvx.gz`,
    kvKey: `replay_blob:${replayId}:ksvx_gz`,
    bytes: ksvxGzipBytes,
    contentType: "application/vnd.rekart.ksvx+json; charset=utf-8",
    contentEncoding: "gzip",
    contentDisposition: `attachment; filename="${replayId}.ksvx"`,
    cacheControl: "public, max-age=31536000, immutable",
    kvTtlSec: RETENTION_TTL_SECONDS,
  });
  ksvxAsset.gzipped = true;

  let ksvAsset = null;
  let ksvSha256 = null;
  let ksvBytesLen = 0;
  if (typeof body.ksvBase64 === "string" && body.ksvBase64.trim()) {
    let ksvBytes;
    try {
      ksvBytes = base64ToBytes(body.ksvBase64.trim());
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_BASE64", error: "Invalid ksvBase64" }, 400);
    }
    if (ksvBytes.byteLength === 0 || ksvBytes.byteLength > MAX_REPLAY_KSV_BYTES) {
      return jsonResponse({ ok: false, code: "INVALID_KSV_SIZE", error: "ksvBase64 exceeds 1 MiB limit" }, 400);
    }
    const actualKsvSha = await sha256Hex(ksvBytes);
    const declaredKsvSha = String(body.ksvSha256 || "").trim().toLowerCase();
    if (declaredKsvSha && declaredKsvSha !== actualKsvSha) {
      return jsonResponse({ ok: false, code: "KSV_SHA_MISMATCH", error: "ksvSha256 mismatch" }, 400);
    }
    ksvSha256 = actualKsvSha;
    ksvBytesLen = ksvBytes.byteLength;
    ksvAsset = await putPublicReplayBlob(mediaR2, store, {
      r2Key: `public/replays/${replayId}/${ksvSha256.slice(0, 16)}.ksv`,
      kvKey: `replay_blob:${replayId}:ksv`,
      bytes: ksvBytes,
      contentType: "application/octet-stream",
      contentDisposition: `attachment; filename="${replayId}.ksv"`,
      cacheControl: "public, max-age=31536000, immutable",
      kvTtlSec: RETENTION_TTL_SECONDS,
    });
  }

  const finishTimeMs =
    Number.isFinite(Number(body.finishTimeMs)) && Number(body.finishTimeMs) > 0
      ? Math.round(Number(body.finishTimeMs))
      : null;
  const durationMs =
    Number.isFinite(Number(body.durationMs)) && Number(body.durationMs) > 0
      ? Math.round(Number(body.durationMs))
      : finishTimeMs;
  const championTeam =
    String(body.championTeam || body.team || "battle-field").trim().slice(0, 64) || "battle-field";
  const participants = Array.isArray(body.participants)
    ? [...new Set(body.participants.map((p) => String(p || "").trim().slice(0, 64)).filter(Boolean))].slice(0, 8)
    : [];
  const roundNumber =
    Number.isInteger(Number(body.roundNumber)) && Number(body.roundNumber) >= 1
      ? Number(body.roundNumber)
      : null;

  const replayMeta = {
    replayId,
    replayKind: "battle_match",
    submissionId: null,
    batchId,
    matchId,
    ...(roundNumber !== null ? { roundNumber } : {}),
    racerCount,
    participants,
    status: "staged",
    privacyMode: privacyMode || PRIVACY_MODE_STANDARD,
    board,
    trackId,
    team: championTeam,
    kartId: String(body.kartId || "demo_kart").slice(0, 80),
    engineId,
    engineSha256: HEX_64_RX.test(String(body.engineSha256 || "").trim().toLowerCase())
      ? String(body.engineSha256).trim().toLowerCase()
      : "",
    laps: Math.max(1, Math.trunc(Number(body.laps) || 1)),
    stepDtMs: Number.isFinite(Number(body.stepDtMs)) && Number(body.stepDtMs) > 0 ? Number(body.stepDtMs) : 16,
    durationMs,
    finishTimeMs,
    frameCount: Math.max(0, Math.trunc(Number(body.frameCount) || 0)),
    tasTag: "AI",
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxBytes: Math.max(0, Math.trunc(Number(body.ksvxBytes) || ksvxGzipBytes.byteLength)),
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvxAsset,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    ksvAsset,
    videoAsset: null,
    videoChaseAsset: null,
    hlsAsset: null,
    hlsChaseAsset: null,
    posterAsset: null,
    posterWebpAsset: null,
    stagedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  const primaryDb = getPrimaryD1(env);
  if (primaryDb) {
    await upsertReplayMetaD1(primaryDb, replayMeta, { renderQueueState: "none", nowMs });
    await scheduleKvFallbackMirror(env, ctx, (kv) =>
      Promise.all([
        kv.put(`replay_meta:${replayId}`, JSON.stringify(replayMeta)),
        kv.put(REPLAY_PENDING_DIRTY_KV_KEY, `${nowMs}:${replayId.slice(-8)}`, {
          expirationTtl: RETENTION_TTL_SECONDS,
        }),
      ])
    );
  } else {
    await Promise.all([
      store.put(`replay_meta:${replayId}`, JSON.stringify(replayMeta)),
      store.put(REPLAY_PENDING_DIRTY_KV_KEY, `${nowMs}:${replayId.slice(-8)}`, {
        expirationTtl: RETENTION_TTL_SECONDS,
      }),
    ]);
    await scheduleD1ShadowSync(env, ctx, (db) =>
      upsertReplayMetaD1(db, replayMeta, { renderQueueState: "none", nowMs })
    );
  }

  return jsonResponse({
    ok: true,
    replayId,
    board,
    batchId,
    matchId,
    trackId,
    racerCount,
    ksvxSha256,
    ksvxGzipSha256: actualGzSha,
    ksvxGzipBytes: ksvxGzipBytes.byteLength,
    ksvSha256,
    ksvBytes: ksvBytesLen,
    storageBackend: ksvxAsset.storageBackend,
  });
}

export function collectReplayRenderJobsForSubmission({
  submissionId,
  meta,
  replayArtifacts,
  team,
  tasTag,
  finishTimeMs,
}) {
  if (!Array.isArray(replayArtifacts) || replayArtifacts.length === 0) return [];
  const jobsToEnqueue = [];
  const seenRids = new Set();
  for (const art of replayArtifacts.slice(0, 160)) {
    if (!art || typeof art !== "object") continue;
    const tid = String(art.trackId || "").trim();
    if (!TRACK_ID_RX.test(tid) || tid.includes("..")) continue;
    const expectedRid = buildDeterministicReplayId(submissionId, tid);
    const rid = sanitizeReplayId(art.replayId);
    if (!rid || !expectedRid || rid !== expectedRid || seenRids.has(rid)) continue;
    seenRids.add(rid);
    jobsToEnqueue.push({
      replayId: rid,
      submissionId,
      board: meta.board,
      trackId: tid,
      team: team || meta.team,
      kartId: meta.kartId || "demo_kart",
      engineId: meta.engineId || "rekart_phys",
      tasTag,
      finishTimeMs:
        Number.isFinite(Number(art.finishTimeMs)) && Number(art.finishTimeMs) > 0
          ? Math.round(Number(art.finishTimeMs))
          : finishTimeMs,
    });
  }
  return jobsToEnqueue;
}

export async function stageSubmissionReplayArtifacts({
  store,
  submissionId,
  meta,
  replayArtifacts,
  team,
  tasTag,
  finishTimeMs,
  updatedMeta,
  nowMs,
  setDirtyMarker = true,
}) {
  const jobsToEnqueue = collectReplayRenderJobsForSubmission({
    submissionId,
    meta,
    replayArtifacts,
    team,
    tasTag,
    finishTimeMs,
  });
  if (jobsToEnqueue.length === 0) return;
  const queuedReplayIds = await stagePendingReplayRenderJobs(store, submissionId, jobsToEnqueue, nowMs, {
    setDirtyMarker,
  });
  updatedMeta.evaluation.replayIds = queuedReplayIds;
  updatedMeta.evaluation.replayEntries = jobsToEnqueue.map((j) => ({
    replayId: j.replayId,
    trackId: j.trackId,
    finishTimeMs: j.finishTimeMs,
  }));
}
