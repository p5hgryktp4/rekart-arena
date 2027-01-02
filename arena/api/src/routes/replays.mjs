import {
  BATTLE_BOARD_IDS,
  DEFAULT_REPLAY_LEASE_MS,
  HEX_64_RX,
  HLS_BUNDLE_ID_RX,
  HLS_REL_PATH_RX,
  HLS_VARIANT_NAMES,
  MAX_REPLAY_HLS_FILE_BYTES,
  MAX_REPLAY_INDEX_ENTRIES,
  MAX_REPLAY_KSVX_GZIP_BYTES,
  MAX_REPLAY_KSV_BYTES,
  MAX_REPLAY_POSTER_BYTES,
  MAX_REPLAY_RENDER_ATTEMPTS,
  MAX_REPLAY_VIDEO_KV_BYTES,
  MAX_REPLAY_VIDEO_R2_BYTES,
  REPLAYS_SCHEMA,
  REPLAY_FAILED_KV_KEY,
  REPLAY_INDEX_KV_KEY,
  REPLAY_PENDING_DIRTY_KV_KEY,
  REPLAY_PENDING_PREFIX,
  REPLAY_VIDEO_MULTIPART_DEFAULT_PART_BYTES,
  REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES,
  REPLAY_VIDEO_MULTIPART_MIN_PART_BYTES,
  TIME_TRIAL_BOARD_IDS,
  TRACK_ID_RX,
  VALID_ENGINE_IDS_SET,
  VALID_REPLAY_OVERLAY_STYLES,
  VALID_REPLAY_VIDEO_MODES,
  VALID_SUB_ID_RX,
  normalizeBoardId,
} from "../config/constants.mjs";
import {
  authenticateAdminOrJudgeRequest,
  authenticateReplayPublisherRequest,
} from "../domain/auth-teams.mjs";
import { leaderboardStorageKey } from "../domain/leaderboards.mjs";
import {
  buildPublicReplayView,
  clearReplayRenderFailure,
  drainPendingReplayBatchesIntoQueue,
  enqueueReplayRenderJobs,
  getPublicReplayBlob,
  loadReplayFailedList,
  loadReplayIndex,
  loadReplayRenderQueue,
  pruneReplayVideoMediaAssets,
  putPublicReplayBlob,
  recordReplayRenderFailure,
  removeReplayFromRenderQueue,
  resolvePublicReplayAssetUrl,
  resolvePublicReplayHlsAssetUrl,
  sanitizeReplayId,
  saveReplayRenderQueue,
} from "../domain/replays.mjs";
import {
  buildNativeVerifyBatchFailureOpsAlert,
  buildNativeVerifyFailureOpsAlert,
  buildReplayRenderBatchFailureOpsAlert,
  buildReplayRenderFailureOpsAlert,
  enqueueOpsAlert,
} from "../domain/ops-alerts.mjs";
import { sha256Hex } from "../lib/crypto.mjs";
import {
  buildRangedBinaryResponse,
  buildStreamingR2MediaResponse,
  corsHeaders,
  jsonResponse,
  kvReadJson,
  readBoundedBinaryBody,
  readBoundedTextBody,
  safeDecodePathParam,
} from "../lib/http.mjs";
import {
  DEFAULT_SINGLE_TT_TRACK,
} from "../config/constants.mjs";
import {
  countReplayRenderQueueRemainingD1,
  deleteEphemeralLockD1,
  deleteReplayD1,
  enqueueReplayRenderJobsD1,
  ensureReplaySkeletonRowD1,
  getEphemeralLockD1,
  getReplayQueueStatusD1,
  hydrateReplayMetaRowD1,
  listNativeVerificationCandidatesD1,
  loadReplayMetaD1,
  loadSubmissionMetaD1,
  markReplayRenderFailedD1,
  publishReplayD1,
  putEphemeralLockD1,
  queryPublicReplaysD1,
  retryFailedReplaysD1,
} from "../storage/d1-queries.mjs";
import {
  claimNextReplayRenderJobD1,
  getPrimaryD1,
  recordReplayNativeVerificationD1,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  updateReplayMediaColumnD1,
  upsertReplayMetaD1,
} from "../storage/d1-repository.mjs";

function resolveHlsMimeType(relPath) {
  const clean = String(relPath || "").toLowerCase();
  if (clean.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (clean.endsWith(".m4s")) {
    return clean.startsWith("audio/") ? "audio/mp4" : "video/iso.segment";
  }
  if (clean.endsWith(".mp4")) {
    return clean.startsWith("audio/") ? "audio/mp4" : "video/mp4";
  }
  return "application/octet-stream";
}

function sanitizeHlsVariants(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = [];
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = String(item.id || "").trim().slice(0, 24);
    const label = String(item.label || id).trim().slice(0, 24);
    if (!/^[a-z0-9_-]{2,24}$/i.test(id)) continue;
    const width = Math.max(320, Math.min(7680, Math.trunc(Number(item.width) || 1280)));
    const height = Math.max(180, Math.min(4320, Math.trunc(Number(item.height) || 720)));
    const fps = Math.max(15, Math.min(120, Math.round(Number(item.fps) || 60)));
    const bandwidthBps = Math.max(0, Math.trunc(Number(item.bandwidthBps) || 0));
    const averageBandwidthBps = Math.max(0, Math.trunc(Number(item.averageBandwidthBps) || 0));
    out.push({
      id,
      label,
      width,
      height,
      fps,
      ...(bandwidthBps > 0 ? { bandwidthBps } : {}),
      ...(averageBandwidthBps > 0 ? { averageBandwidthBps } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

export async function handleReplayRoutes(reqCtx) {
  const { req, env, ctx, nowMs, url, pathname, store, mediaR2, seasonPhase } = reqCtx;
  const primaryDb = getPrimaryD1(env);

  // 13a. Replay Render Worker — Manual enqueue / re-record by `replayId` or `submissionId`
  if (req.method === "POST" && pathname === "/v1/replays/queue/enqueue") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Body exceeds 16 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }

    const targets = [];
    if (body.replayId) {
      const rid = sanitizeReplayId(body.replayId);
      if (!rid) return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
      const rmeta = primaryDb
        ? await loadReplayMetaD1(primaryDb, rid)
        : await kvReadJson(store, `replay_meta:${rid}`);
      if (!rmeta) return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Replay not found" }, 404);
      targets.push(rmeta);
    } else if (body.submissionId) {
      const sid = String(body.submissionId || "").trim();
      if (!VALID_SUB_ID_RX.test(sid)) {
        return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
      }
      const subMeta = primaryDb
        ? await loadSubmissionMetaD1(primaryDb, sid)
        : await kvReadJson(store, `meta:${sid}`);
      const evalObj = subMeta && subMeta.evaluation ? subMeta.evaluation : null;
      const entries = evalObj && Array.isArray(evalObj.replayEntries) ? evalObj.replayEntries : [];
      if (entries.length > 0) {
        for (const ent of entries) {
          if (!ent || !ent.replayId || !ent.trackId) continue;
          targets.push({
            replayId: ent.replayId,
            submissionId: sid,
            board: subMeta.board,
            trackId: ent.trackId,
            team: subMeta.team,
            kartId: subMeta.kartId || "demo_kart",
            engineId: subMeta.engineId || "rekart_phys",
            tasTag: evalObj.tasTag || "AI",
            finishTimeMs: ent.finishTimeMs || evalObj.finishTimeMs || null,
          });
        }
      } else {
        const rids = evalObj && Array.isArray(evalObj.replayIds) ? evalObj.replayIds : [];
        for (const rid of rids.slice(0, 32)) {
          const rmeta = primaryDb
            ? await loadReplayMetaD1(primaryDb, rid)
            : await kvReadJson(store, `replay_meta:${rid}`);
          if (rmeta) targets.push(rmeta);
        }
      }
      if (targets.length === 0) {
        return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "No staged replays for submissionId" }, 404);
      }
    } else {
      return jsonResponse({ ok: false, code: "MISSING_TARGET", error: "Provide replayId or submissionId" }, 400);
    }

    if (primaryDb) {
      const queuedIds = await enqueueReplayRenderJobsD1(primaryDb, targets, nowMs, { forceRerender: true });
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        const mirrored = await enqueueReplayRenderJobs(kv, targets, nowMs);
        for (const qid of mirrored) {
          await clearReplayRenderFailure(kv, qid);
        }
      });
      return jsonResponse({ ok: true, queuedCount: queuedIds.length, queuedReplays: queuedIds });
    }

    const queuedIds = await enqueueReplayRenderJobs(store, targets, nowMs);
    for (const qid of queuedIds) {
      await clearReplayRenderFailure(store, qid);
    }
    await scheduleD1ShadowSync(env, ctx, (db) =>
      enqueueReplayRenderJobsD1(db, targets, nowMs, { forceRerender: true })
    );
    return jsonResponse({ ok: true, queuedCount: queuedIds.length, queuedReplays: queuedIds });
  }

  // 13a-2. Replay Render Worker — Queue monitoring & failed-replay diagnostics (`X-124`)
  if (req.method === "GET" && pathname === "/v1/replays/queue/status") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (primaryDb) {
      const statusDoc = await getReplayQueueStatusD1(primaryDb, nowMs);
      let battleStorage = undefined;
      if (url.searchParams.get("includeBattleStorage") === "1") {
        const batRows = await primaryDb
          .prepare(
            "SELECT replay_id, board, status, render_queue_state, recorded_at, updated_at_ms FROM replays WHERE board LIKE 'battle_%' OR replay_id LIKE 'rpl_btl_%' ORDER BY updated_at_ms DESC;"
          )
          .all();
        const r2BattleKeys = [];
        if (mediaR2 && typeof mediaR2.list === "function") {
          let cursor = undefined;
          for (let page = 0; page < 10; page += 1) {
            const listed = await mediaR2.list({
              prefix: "public/replays/rpl_btl_",
              limit: 500,
              ...(cursor ? { cursor } : {}),
            });
            for (const obj of (listed && listed.objects) || []) {
              if (obj && obj.key) r2BattleKeys.push({ key: obj.key, size: Number(obj.size) || 0 });
            }
            if (!listed || !listed.truncated || !listed.cursor) break;
            cursor = listed.cursor;
          }
        }
        battleStorage = {
          d1BattleReplays: batRows.results,
          r2BattleObjects: r2BattleKeys,
        };
      }
      return jsonResponse({
        ok: true,
        mediaR2Connected: Boolean(mediaR2),
        ...statusDoc,
        ...(battleStorage ? { battleStorage } : {}),
      });
    }
    const [queue, failed, indexDoc, dirtyMarker] = await Promise.all([
      loadReplayRenderQueue(store),
      loadReplayFailedList(store),
      loadReplayIndex(store),
      store.get(REPLAY_PENDING_DIRTY_KV_KEY),
    ]);
    const pendingListed =
      dirtyMarker && typeof store.list === "function"
        ? await store.list({ prefix: REPLAY_PENDING_PREFIX, limit: 100 })
        : { keys: [] };
    let queuedCount = 0;
    let renderingCount = 0;
    let expiredLeaseCount = 0;
    for (const entry of queue) {
      if (!entry || !entry.replayId) continue;
      if (entry.status === "rendering") {
        if (Number(entry.leaseExpiresAtMs || 0) <= nowMs) expiredLeaseCount += 1;
        else renderingCount += 1;
      } else {
        queuedCount += 1;
      }
    }
    const pendingBatchCount =
      pendingListed && Array.isArray(pendingListed.keys) ? pendingListed.keys.length : 0;
    return jsonResponse({
      ok: true,
      mediaR2Connected: Boolean(mediaR2),
      queueDepth: queue.length,
      queuedCount,
      renderingCount,
      expiredLeaseCount,
      pendingBatchCount,
      failedCount: failed.length,
      publishedCount: Array.isArray(indexDoc.items) ? indexDoc.items.length : 0,
      queue: queue.slice(0, 50).map((q) => ({
        replayId: q.replayId,
        board: q.board,
        trackId: q.trackId,
        team: q.team,
        status: q.status,
        attempts: q.attempts || 0,
        workerId: q.workerId || null,
        enqueuedAt: q.enqueuedAt || null,
        leaseExpiresAt: q.leaseExpiresAt || null,
      })),
      failed: failed.slice(0, 50),
    });
  }

  // 13a-3. Replay Render Worker — Batch re-enqueue failed replays (`X-124`)
  if (req.method === "POST" && pathname === "/v1/replays/queue/retry-failed") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
      }
    }
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(body.limit) || 20)));
    const requestedIds = Array.isArray(body.replayIds) && body.replayIds.length > 0
      ? new Set(body.replayIds.map((id) => sanitizeReplayId(id)).filter(Boolean))
      : null;

    if (primaryDb) {
      const requeuedReplays = await retryFailedReplaysD1(primaryDb, {
        replayIds: requestedIds ? [...requestedIds] : null,
        limit,
        nowMs,
      });
      if (requeuedReplays.length > 0) {
        const refreshedMetas = (
          await Promise.all(requeuedReplays.map((id) => loadReplayMetaD1(primaryDb, id)))
        ).filter(Boolean);
        await scheduleKvFallbackMirror(env, ctx, async (kv) => {
          for (const rmeta of refreshedMetas) {
            await kv.put(`replay_meta:${rmeta.replayId}`, JSON.stringify(rmeta));
          }
          await enqueueReplayRenderJobs(kv, refreshedMetas, nowMs);
          for (const qid of requeuedReplays) {
            await clearReplayRenderFailure(kv, qid);
          }
        });
      }
      return jsonResponse({ ok: true, requeuedCount: requeuedReplays.length, requeuedReplays });
    }

    const failed = await loadReplayFailedList(store);
    const candidates = failed
      .filter((f) => f && f.replayId && (!requestedIds || requestedIds.has(f.replayId)))
      .slice(0, limit);
    const targets = [];
    for (const item of candidates) {
      const rmeta = await kvReadJson(store, `replay_meta:${item.replayId}`);
      if (!rmeta || !rmeta.ksvxAsset) continue;
      rmeta.status = "staged";
      rmeta.renderError = null;
      rmeta.updatedAt = new Date(nowMs).toISOString();
      await store.put(`replay_meta:${item.replayId}`, JSON.stringify(rmeta));
      targets.push(rmeta);
    }
    const requeuedReplays = targets.length > 0 ? await enqueueReplayRenderJobs(store, targets, nowMs) : [];
    if (requeuedReplays.length > 0) {
      const requeuedSet = new Set(requeuedReplays);
      const remainingFailed = failed.filter((f) => f && !requeuedSet.has(f.replayId));
      await store.put(REPLAY_FAILED_KV_KEY, JSON.stringify(remainingFailed));
      await scheduleD1ShadowSync(env, ctx, async (db) => {
        for (const rmeta of targets) {
          await upsertReplayMetaD1(db, rmeta, { renderQueueState: "queued", nowMs });
        }
      });
    }
    return jsonResponse({ ok: true, requeuedCount: requeuedReplays.length, requeuedReplays });
  }

  // 13b. Replay Render Worker — Claim next queued Time Trial replay recording job (lease-based)
  if (req.method === "POST" && pathname === "/v1/replays/queue/claim") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid claim JSON body" }, 400);
      }
    }
    const workerId = String(body.workerId || "render-node").trim().slice(0, 64) || "render-node";
    const reqLease = Number(body.leaseMs);
    const leaseMs = Number.isFinite(reqLease)
      ? Math.max(60_000, Math.min(30 * 60 * 1000, Math.trunc(reqLease)))
      : DEFAULT_REPLAY_LEASE_MS;
    const boardFilter = Array.isArray(body.boards) && body.boards.length > 0
      ? new Set(body.boards.map((b) => normalizeBoardId(b)).filter(Boolean))
      : null;

    if (primaryDb) {
      const claimedRow = await claimNextReplayRenderJobD1(primaryDb, {
        workerId,
        leaseMs,
        boards: boardFilter ? [...boardFilter] : null,
        maxAttempts: MAX_REPLAY_RENDER_ATTEMPTS,
        nowMs,
      });
      const remainingQueued = await countReplayRenderQueueRemainingD1(primaryDb);
      if (!claimedRow) {
        return jsonResponse({ ok: true, job: null, remainingQueued });
      }
      const rmeta = hydrateReplayMetaRowD1(claimedRow);
      const attempts = Number(claimedRow.render_attempts) || 1;
      const leaseExpiresAt = new Date(Number(claimedRow.lease_expires_at_ms) || nowMs + leaseMs).toISOString();
      const claimedJob = {
        replayId: rmeta.replayId,
        submissionId: rmeta.submissionId || null,
        board: rmeta.board,
        trackId: rmeta.trackId,
        team: rmeta.team,
        kartId: rmeta.kartId || "demo_kart",
        ...(rmeta.driverId ? { driverId: rmeta.driverId } : {}),
        ...(Number.isInteger(rmeta.officialColorId) ? { officialColorId: rmeta.officialColorId } : {}),
        engineId: rmeta.engineId || "rekart_phys",
        engineSha256: rmeta.engineSha256 || "",
        laps: rmeta.laps || 1,
        stepDtMs: rmeta.stepDtMs || 16,
        durationMs: rmeta.durationMs,
        finishTimeMs: rmeta.finishTimeMs ?? null,
        tasTag: rmeta.tasTag === "TAS" ? "TAS" : "AI",
        ksvxSha256: rmeta.ksvxSha256 || null,
        ksvSha256: rmeta.ksvSha256 || null,
        attempts,
        leaseExpiresAt,
        sourceUrl: `/v1/replays/queue/${encodeURIComponent(rmeta.replayId)}/source`,
        videoUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/video`,
        videoChaseUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/video_chase`,
        hlsUploadBaseUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/hls/primary`,
        hlsChaseUploadBaseUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/hls/chase`,
        posterUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/poster`,
        posterWebpUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/poster_webp`,
        publishUrl: "/v1/replays/publish",
        failUrl: `/v1/replays/queue/${encodeURIComponent(rmeta.replayId)}/fail`,
      };
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        const q = await loadReplayRenderQueue(kv);
        const nextQ = q.map((item) =>
          item && item.replayId === rmeta.replayId
            ? {
                ...item,
                status: "rendering",
                attempts,
                workerId,
                claimedAt: new Date(nowMs).toISOString(),
                leaseExpiresAtMs: Number(claimedRow.lease_expires_at_ms) || nowMs + leaseMs,
                leaseExpiresAt,
              }
            : item
        );
        await saveReplayRenderQueue(kv, nextQ);
      });
      return jsonResponse({ ok: true, job: claimedJob, remainingQueued });
    }

    const initialQueue = await loadReplayRenderQueue(store);
    const { queue, drained: drainedPending } = await drainPendingReplayBatchesIntoQueue(store, initialQueue);
    let claimedJob = null;
    let claimedReplayMeta = null;
    const d1FailedMetas = [];
    let queueDirty = Boolean(drainedPending);
    const kept = [];

    for (const entry of queue) {
      if (!entry || !entry.replayId) {
        queueDirty = true;
        continue;
      }
      const isExpired = entry.status === "rendering" && Number(entry.leaseExpiresAtMs || 0) <= nowMs;
      if (
        !claimedJob &&
        (entry.status === "queued" || isExpired) &&
        (!boardFilter || boardFilter.has(entry.board))
      ) {
        const nextAttempts = (Number(entry.attempts) || 0) + 1;
        if (nextAttempts > MAX_REPLAY_RENDER_ATTEMPTS) {
          const expiredMeta = await kvReadJson(store, `replay_meta:${entry.replayId}`);
          if (expiredMeta) {
            expiredMeta.status = "render_failed";
            expiredMeta.renderError = "Exceeded max render attempts";
            expiredMeta.updatedAt = new Date(nowMs).toISOString();
            await store.put(`replay_meta:${entry.replayId}`, JSON.stringify(expiredMeta));
            d1FailedMetas.push(expiredMeta);
          }
          await recordReplayRenderFailure(store, {
            replayId: entry.replayId,
            board: (expiredMeta && expiredMeta.board) || entry.board || null,
            trackId: (expiredMeta && expiredMeta.trackId) || entry.trackId || null,
            team: (expiredMeta && expiredMeta.team) || entry.team || null,
            reason: "Exceeded max render attempts",
            failedAt: new Date(nowMs).toISOString(),
          });
          queueDirty = true;
          continue;
        }
        const rmeta = await kvReadJson(store, `replay_meta:${entry.replayId}`);
        if (!rmeta || !rmeta.ksvxAsset || rmeta.status === "replay_only") {
          queueDirty = true;
          continue;
        }
        const leaseExpiresAtMs = nowMs + leaseMs;
        const leaseExpiresAt = new Date(leaseExpiresAtMs).toISOString();
        const updatedEntry = {
          ...entry,
          status: "rendering",
          attempts: nextAttempts,
          workerId,
          claimedAt: new Date(nowMs).toISOString(),
          leaseExpiresAtMs,
          leaseExpiresAt,
        };
        kept.push(updatedEntry);
        queueDirty = true;
        claimedReplayMeta = rmeta;
        claimedJob = {
          replayId: rmeta.replayId,
          submissionId: rmeta.submissionId || null,
          board: rmeta.board,
          trackId: rmeta.trackId,
          team: entry.team || rmeta.team,
          kartId: rmeta.kartId || "demo_kart",
          ...(rmeta.driverId ? { driverId: rmeta.driverId } : {}),
          ...(Number.isInteger(rmeta.officialColorId) ? { officialColorId: rmeta.officialColorId } : {}),
          engineId: rmeta.engineId || "rekart_phys",
          engineSha256: rmeta.engineSha256 || "",
          laps: rmeta.laps || 1,
          stepDtMs: rmeta.stepDtMs || 16,
          durationMs: rmeta.durationMs,
          finishTimeMs: rmeta.finishTimeMs || entry.finishTimeMs || null,
          tasTag: (entry.tasTag || rmeta.tasTag) === "TAS" ? "TAS" : "AI",
          ksvxSha256: rmeta.ksvxSha256 || null,
          ksvSha256: rmeta.ksvSha256 || null,
          attempts: nextAttempts,
          leaseExpiresAt,
          sourceUrl: `/v1/replays/queue/${encodeURIComponent(rmeta.replayId)}/source`,
          videoUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/video`,
          videoChaseUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/video_chase`,
          hlsUploadBaseUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/hls/primary`,
          hlsChaseUploadBaseUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/hls/chase`,
          posterUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/poster`,
          posterWebpUploadUrl: `/v1/replays/${encodeURIComponent(rmeta.replayId)}/media/poster_webp`,
          publishUrl: "/v1/replays/publish",
          failUrl: `/v1/replays/queue/${encodeURIComponent(rmeta.replayId)}/fail`,
        };
        continue;
      }
      kept.push(entry);
    }

    if (queueDirty) {
      await saveReplayRenderQueue(store, kept);
    }
    if (claimedReplayMeta || d1FailedMetas.length > 0) {
      await scheduleD1ShadowSync(env, ctx, async (db) => {
        for (const fm of d1FailedMetas) {
          await upsertReplayMetaD1(db, fm, { renderQueueState: "failed", nowMs });
        }
        if (claimedReplayMeta) {
          await upsertReplayMetaD1(db, claimedReplayMeta, { renderQueueState: "rendering", nowMs });
        }
      });
    }
    return jsonResponse({ ok: true, job: claimedJob, remainingQueued: kept.length });
  }

  // 13c. Replay Render Worker — Download staged gzipped `.ksvx.gz` source for offline recording
  const replaySrcMatch = pathname.match(/^\/v1\/replays\/queue\/([^/]+)\/source$/);
  if (req.method === "GET" && replaySrcMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && (!primaryDb || !mediaR2)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replaySrcMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const rmeta = primaryDb
      ? await loadReplayMetaD1(primaryDb, replayId)
      : await kvReadJson(store, `replay_meta:${replayId}`);
    if (!rmeta || !rmeta.ksvxAsset) {
      return jsonResponse({ ok: false, code: "REPLAY_SOURCE_MISSING", error: "Replay source not found" }, 404);
    }
    const bytes = await getPublicReplayBlob(mediaR2, store, rmeta.ksvxAsset);
    if (!bytes) {
      return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: "Replay source blob missing" }, 404);
    }
    return new Response(bytes, {
      status: 200,
      headers: corsHeaders({
        "Content-Type": rmeta.ksvxAsset.gzipped ? "application/gzip" : "application/vnd.rekart.ksvx+json; charset=utf-8",
        "Content-Length": String(bytes.byteLength),
        "X-Replay-Id": replayId,
        "X-Ksvx-Sha256": String(rmeta.ksvxSha256 || ""),
        "X-Ksvx-Gzip-Sha256": String(rmeta.ksvxGzipSha256 || ""),
        "X-Track-Id": String(rmeta.trackId || ""),
        "Cache-Control": "no-store",
      }),
    });
  }

  // 13d. Replay Render Worker — Report permanent render failure
  const replayFailMatch = pathname.match(/^\/v1\/replays\/queue\/([^/]+)\/fail$/);
  if (req.method === "POST" && replayFailMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayFailMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    let body = {};
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        body = {};
      }
    }
    const failReason = String(body.reason || body.error || "Render failed").slice(0, 300);
    const failedAt = new Date(nowMs).toISOString();
    if (primaryDb) {
      const failedMeta = await markReplayRenderFailedD1(primaryDb, replayId, failReason, nowMs);
      let renderAlert = null;
      if (failedMeta && failedMeta.submissionId && failedMeta.board && failedMeta.board !== "single_tt") {
        const sibRes = await primaryDb
          .prepare(
            `SELECT replay_id, track_id, status, render_queue_state, render_error
             FROM replays
             WHERE submission_id = ?1
             ORDER BY track_id ASC;`
          )
          .bind(String(failedMeta.submissionId))
          .all();
        const siblings = (sibRes && sibRes.results) || [];
        const failedSibs = siblings.filter(
          (r) => r && (r.status === "render_failed" || r.render_queue_state === "failed")
        );
        const inFlightSibs = siblings.filter(
          (r) => r && (r.render_queue_state === "queued" || r.render_queue_state === "rendering")
        );
        if (failedSibs.length <= 1) {
          renderAlert = buildReplayRenderFailureOpsAlert({
            replayId,
            rmeta: failedMeta,
            reason: failReason,
            pendingSiblingCount: inFlightSibs.length,
            dedupKeyOverride:
              inFlightSibs.length > 0 ? `render_fail_first:${failedMeta.submissionId}` : `render_fail:${replayId}`,
            env,
            nowMs,
          });
        } else if (inFlightSibs.length === 0) {
          renderAlert = buildReplayRenderBatchFailureOpsAlert({
            submissionId: String(failedMeta.submissionId),
            board: failedMeta.board,
            team: failedMeta.team,
            totalTrackCount: siblings.length,
            failedItems: failedSibs.map((r) => ({
              replayId: String(r.replay_id),
              trackId: String(r.track_id || "?"),
              reason: String(r.render_error || failReason),
            })),
            env,
            nowMs,
          });
        }
      } else {
        renderAlert = buildReplayRenderFailureOpsAlert({
          replayId,
          rmeta: failedMeta,
          reason: failReason,
          env,
          nowMs,
        });
      }
      if (renderAlert) {
        await enqueueOpsAlert({ env, ctx, db: primaryDb, fetchImpl: reqCtx.fetchImpl || fetch, nowMs, alert: renderAlert });
      }
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        if (failedMeta) {
          await kv.put(`replay_meta:${replayId}`, JSON.stringify(failedMeta));
        }
        await recordReplayRenderFailure(kv, {
          replayId,
          board: (failedMeta && failedMeta.board) || null,
          trackId: (failedMeta && failedMeta.trackId) || null,
          team: (failedMeta && failedMeta.team) || null,
          reason: failReason,
          failedAt,
        });
        await removeReplayFromRenderQueue(kv, replayId);
      });
      return jsonResponse({ ok: true, replayId, status: "render_failed" });
    }
    const rmeta = await kvReadJson(store, `replay_meta:${replayId}`);
    if (rmeta) {
      rmeta.status = "render_failed";
      rmeta.renderError = failReason;
      rmeta.updatedAt = failedAt;
      await store.put(`replay_meta:${replayId}`, JSON.stringify(rmeta));
      await scheduleD1ShadowSync(env, ctx, (db) =>
        upsertReplayMetaD1(db, rmeta, { renderQueueState: "failed", nowMs })
      );
    }
    let renderAlert = null;
    if (rmeta && rmeta.submissionId && rmeta.board && rmeta.board !== "single_tt") {
      const drainedForFail = await drainPendingReplayBatchesIntoQueue(store, await loadReplayRenderQueue(store));
      if (drainedForFail.drained) {
        await saveReplayRenderQueue(store, drainedForFail.queue);
      }
    }
    await recordReplayRenderFailure(store, {
      replayId,
      board: (rmeta && rmeta.board) || null,
      trackId: (rmeta && rmeta.trackId) || null,
      team: (rmeta && rmeta.team) || null,
      reason: failReason,
      failedAt,
    });
    await removeReplayFromRenderQueue(store, replayId);
    if (rmeta && rmeta.submissionId && rmeta.board && rmeta.board !== "single_tt") {
      const subMeta = await kvReadJson(store, `meta:${rmeta.submissionId}`);
      const subReplayIds = Array.isArray(subMeta?.evaluation?.replayIds)
        ? subMeta.evaluation.replayIds
        : [replayId];
      const remQueue = await loadReplayRenderQueue(store);
      const inFlightSet = new Set(remQueue.map((q) => q && q.replayId).filter(Boolean));
      const failedSibs = [];
      let inFlightCount = 0;
      for (const rid of subReplayIds) {
        if (inFlightSet.has(rid)) {
          inFlightCount += 1;
          continue;
        }
        const m = rid === replayId ? rmeta : await kvReadJson(store, `replay_meta:${rid}`);
        if (m && m.status === "render_failed") {
          failedSibs.push({
            replayId: rid,
            trackId: String(m.trackId || "?"),
            reason: String(m.renderError || failReason),
          });
        }
      }
      if (failedSibs.length <= 1) {
        renderAlert = buildReplayRenderFailureOpsAlert({
          replayId,
          rmeta,
          reason: failReason,
          pendingSiblingCount: inFlightCount,
          dedupKeyOverride:
            inFlightCount > 0 ? `render_fail_first:${rmeta.submissionId}` : `render_fail:${replayId}`,
          env,
          nowMs,
        });
      } else if (inFlightCount === 0) {
        renderAlert = buildReplayRenderBatchFailureOpsAlert({
          submissionId: String(rmeta.submissionId),
          board: rmeta.board,
          team: rmeta.team,
          totalTrackCount: subReplayIds.length,
          failedItems: failedSibs,
          env,
          nowMs,
        });
      }
    } else {
      renderAlert = buildReplayRenderFailureOpsAlert({
        replayId,
        rmeta,
        reason: failReason,
        env,
        nowMs,
      });
    }
    if (renderAlert) {
      await enqueueOpsAlert({ env, ctx, db: null, fetchImpl: reqCtx.fetchImpl || fetch, nowMs, alert: renderAlert });
    }
    return jsonResponse({ ok: true, replayId, status: "render_failed" });
  }

  // 13e-0. Replay Render Worker — Chunked R2 multipart upload for large 1080p60 MP4s (up to 1 GiB, bypasses CF Edge 100 MiB request cap)
  const replayMpuInitMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/media\/(video|video_chase|video_native)\/multipart\/init$/);
  if (req.method === "POST" && replayMpuInitMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!mediaR2 || typeof mediaR2.createMultipartUpload !== "function") {
      return jsonResponse(
        { ok: false, code: "MEDIA_R2_REQUIRED", error: "ARENA_MEDIA_R2 multipart upload is not enabled" },
        503,
      );
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuInitMatch[1]));
    const kind = replayMpuInitMatch[2];
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Init body exceeds 16 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const totalBytes = Math.trunc(Number(body.totalBytes));
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      return jsonResponse({ ok: false, code: "INVALID_MEDIA_SIZE", error: "Positive totalBytes is required" }, 400);
    }
    if (totalBytes > MAX_REPLAY_VIDEO_R2_BYTES) {
      return jsonResponse(
        { ok: false, code: "MEDIA_TOO_LARGE", error: `Media exceeds ${MAX_REPLAY_VIDEO_R2_BYTES} bytes limit` },
        413,
      );
    }
    const sha256 = String(body.sha256 || "").trim().toLowerCase();
    if (!HEX_64_RX.test(sha256)) {
      return jsonResponse({ ok: false, code: "INVALID_CONTENT_SHA256", error: "Valid 64-hex sha256 is required" }, 400);
    }
    const reqPartSize = Number(body.partSize);
    const partSize = Number.isFinite(reqPartSize) && reqPartSize > 0
      ? Math.max(
          REPLAY_VIDEO_MULTIPART_MIN_PART_BYTES,
          Math.min(REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES, Math.trunc(reqPartSize)),
        )
      : REPLAY_VIDEO_MULTIPART_DEFAULT_PART_BYTES;
    const partCount = Math.ceil(totalBytes / partSize);
    if (partCount < 1 || partCount > 10_000) {
      return jsonResponse({ ok: false, code: "INVALID_PART_COUNT", error: "Multipart partCount out of bounds" }, 400);
    }
    const r2Key =
      kind === "video_native"
        ? `public/replays/${replayId}/native_${sha256.slice(0, 16)}.mp4`
        : `public/replays/${replayId}/${sha256.slice(0, 16)}.mp4`;
    const mpu = await mediaR2.createMultipartUpload(r2Key, {
      httpMetadata: {
        contentType: "video/mp4",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    const session = {
      uploadId: mpu.uploadId,
      replayId,
      kind,
      r2Key,
      totalBytes,
      sha256,
      partSize,
      partCount,
      createdAt: new Date(nowMs).toISOString(),
    };
    if (primaryDb) {
      await putEphemeralLockD1(primaryDb, {
        lockKey: `replay_mpu:${mpu.uploadId}`,
        payload: session,
        expiresAtMs: nowMs + 3600_000,
        nowMs,
      });
    } else {
      await store.put(`replay_mpu:${mpu.uploadId}`, JSON.stringify(session), { expirationTtl: 3600 });
    }
    return jsonResponse({
      ok: true,
      replayId,
      kind,
      uploadId: mpu.uploadId,
      r2Key,
      partSize,
      partCount,
    });
  }

  const replayMpuPartMatch = pathname.match(
    /^\/v1\/replays\/([^/]+)\/media\/(video|video_chase|video_native)\/multipart\/([^/]+)\/part\/(\d+)$/,
  );
  if (req.method === "PUT" && replayMpuPartMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if ((!store && !primaryDb) || !mediaR2 || typeof mediaR2.resumeMultipartUpload !== "function") {
      return jsonResponse({ ok: false, code: "MEDIA_R2_REQUIRED", error: "ARENA_MEDIA_R2 multipart unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuPartMatch[1]));
    const kind = replayMpuPartMatch[2];
    const uploadId = safeDecodePathParam(replayMpuPartMatch[3]);
    const partNumber = Number.parseInt(replayMpuPartMatch[4], 10);
    if (!replayId || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      return jsonResponse({ ok: false, code: "INVALID_PART_REQUEST", error: "Invalid multipart part parameters" }, 400);
    }
    const session = primaryDb
      ? ((await getEphemeralLockD1(primaryDb, `replay_mpu:${uploadId}`, nowMs)) || {}).payload || null
      : await kvReadJson(store, `replay_mpu:${uploadId}`);
    if (!session || session.replayId !== replayId || session.kind !== kind) {
      return jsonResponse({ ok: false, code: "UPLOAD_SESSION_NOT_FOUND", error: "Multipart upload session not found" }, 404);
    }
    const clHeader = Number(req.headers.get("Content-Length"));
    if (Number.isFinite(clHeader) && clHeader > REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES) {
      return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: "Part exceeds max part size" }, 413);
    }
    const ab = await req.arrayBuffer();
    if (!ab || ab.byteLength === 0) {
      return jsonResponse({ ok: false, code: "EMPTY_MEDIA_BODY", error: "Non-empty part body required" }, 400);
    }
    if (ab.byteLength > REPLAY_VIDEO_MULTIPART_MAX_PART_BYTES) {
      return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: "Part exceeds max part size" }, 413);
    }
    const bytes = new Uint8Array(ab);
    const expectedPartSha = String(req.headers.get("X-Content-Sha256") || "").trim().toLowerCase();
    if (expectedPartSha) {
      if (!HEX_64_RX.test(expectedPartSha)) {
        return jsonResponse({ ok: false, code: "INVALID_CONTENT_SHA256", error: "Invalid X-Content-Sha256 header" }, 400);
      }
      const actualPartSha = await sha256Hex(bytes);
      if (actualPartSha !== expectedPartSha) {
        return jsonResponse({ ok: false, code: "MEDIA_SHA_MISMATCH", error: "Part X-Content-Sha256 mismatch" }, 400);
      }
    }
    const mpu = mediaR2.resumeMultipartUpload(session.r2Key, uploadId);
    const uploaded = await mpu.uploadPart(partNumber, bytes);
    return jsonResponse({
      ok: true,
      partNumber,
      etag: uploaded.etag,
      bytes: bytes.byteLength,
    });
  }

  const replayMpuCompleteMatch = pathname.match(
    /^\/v1\/replays\/([^/]+)\/media\/(video|video_chase|video_native)\/multipart\/([^/]+)\/complete$/,
  );
  if (req.method === "POST" && replayMpuCompleteMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if ((!store && !primaryDb) || !mediaR2 || typeof mediaR2.resumeMultipartUpload !== "function") {
      return jsonResponse({ ok: false, code: "MEDIA_R2_REQUIRED", error: "ARENA_MEDIA_R2 multipart unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuCompleteMatch[1]));
    const kind = replayMpuCompleteMatch[2];
    const uploadId = safeDecodePathParam(replayMpuCompleteMatch[3]);
    const session =
      replayId && uploadId
        ? primaryDb
          ? ((await getEphemeralLockD1(primaryDb, `replay_mpu:${uploadId}`, nowMs)) || {}).payload || null
          : await kvReadJson(store, `replay_mpu:${uploadId}`)
        : null;
    if (!session || session.replayId !== replayId || session.kind !== kind) {
      return jsonResponse({ ok: false, code: "UPLOAD_SESSION_NOT_FOUND", error: "Multipart upload session not found" }, 404);
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Complete body too large" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
    }
    const rawParts = Array.isArray(body.parts) ? body.parts : [];
    if (rawParts.length !== session.partCount) {
      return jsonResponse(
        { ok: false, code: "INVALID_PARTS", error: `Expected ${session.partCount} parts, got ${rawParts.length}` },
        400,
      );
    }
    const cleanParts = [];
    for (const p of rawParts) {
      const pn = Number(p && p.partNumber);
      const etag = String((p && p.etag) || "").trim();
      if (!Number.isInteger(pn) || pn < 1 || pn > session.partCount || !etag) {
        return jsonResponse({ ok: false, code: "INVALID_PARTS", error: "Malformed part entry" }, 400);
      }
      cleanParts.push({ partNumber: pn, etag });
    }
    cleanParts.sort((a, b) => a.partNumber - b.partNumber);

    const removeReplayMpuSession = async () => {
      if (primaryDb) await deleteEphemeralLockD1(primaryDb, `replay_mpu:${uploadId}`);
      else if (store) await store.delete(`replay_mpu:${uploadId}`);
    };

    const mpu = mediaR2.resumeMultipartUpload(session.r2Key, uploadId);
    await mpu.complete(cleanParts);
    const headAfter = typeof mediaR2.head === "function" ? await mediaR2.head(session.r2Key) : null;
    const actualSize = Number(headAfter && headAfter.size) || 0;
    if (actualSize !== session.totalBytes || actualSize > MAX_REPLAY_VIDEO_R2_BYTES) {
      if (typeof mediaR2.delete === "function") await mediaR2.delete(session.r2Key);
      await removeReplayMpuSession();
      return jsonResponse(
        {
          ok: false,
          code: "MEDIA_SIZE_MISMATCH",
          error: `Assembled R2 object size (${actualSize}) != declared totalBytes (${session.totalBytes})`,
        },
        400,
      );
    }

    const asset = {
      storageBackend: "media_r2",
      r2Key: session.r2Key,
      kvKey: null,
      sha256: session.sha256,
      bytes: session.totalBytes,
    };
    await removeReplayMpuSession();
    if (primaryDb) {
      await ensureReplaySkeletonRowD1(primaryDb, replayId, nowMs);
      await updateReplayMediaColumnD1(primaryDb, replayId, kind, asset, nowMs);
      const refreshed = await loadReplayMetaD1(primaryDb, replayId);
      if (refreshed) {
        await scheduleKvFallbackMirror(env, ctx, (kv) =>
          kv.put(`replay_meta:${replayId}`, JSON.stringify(refreshed))
        );
      }
    } else {
      const existing = (await kvReadJson(store, `replay_meta:${replayId}`)) || {
        replayId,
        status: "staged",
        stagedAt: new Date(nowMs).toISOString(),
      };
      if (kind === "video") {
        existing.videoAsset = asset;
        existing.videoSha256 = session.sha256;
        existing.videoBytes = session.totalBytes;
      } else if (kind === "video_native") {
        existing.videoNativeAsset = asset;
        existing.videoNativeSha256 = session.sha256;
        existing.videoNativeBytes = session.totalBytes;
        existing.nativeVerified = true;
        existing.nativeVerifiedAt = new Date(nowMs).toISOString();
      } else {
        existing.videoChaseAsset = asset;
        existing.videoChaseSha256 = session.sha256;
        existing.videoChaseBytes = session.totalBytes;
      }
      existing.updatedAt = new Date(nowMs).toISOString();
      await store.put(`replay_meta:${replayId}`, JSON.stringify(existing));
      await scheduleD1ShadowSync(env, ctx, async (db) => {
        await upsertReplayMetaD1(db, existing, { nowMs });
        await updateReplayMediaColumnD1(db, replayId, kind, asset, nowMs);
      });
    }

    return jsonResponse({
      ok: true,
      replayId,
      kind,
      sha256: session.sha256,
      bytes: session.totalBytes,
      storageBackend: "media_r2",
      r2Key: session.r2Key,
      url: resolvePublicReplayAssetUrl(env, replayId, kind, session.r2Key, "media_r2"),
    });
  }

  const replayMpuAbortMatch = pathname.match(
    /^\/v1\/replays\/([^/]+)\/media\/(video|video_chase|video_native)\/multipart\/([^/]+)\/abort$/,
  );
  if (req.method === "POST" && replayMpuAbortMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMpuAbortMatch[1]));
    const kind = replayMpuAbortMatch[2];
    const uploadId = safeDecodePathParam(replayMpuAbortMatch[3]);
    const session =
      replayId && uploadId
        ? primaryDb
          ? ((await getEphemeralLockD1(primaryDb, `replay_mpu:${uploadId}`, nowMs)) || {}).payload || null
          : await kvReadJson(store, `replay_mpu:${uploadId}`)
        : null;
    if (session && session.replayId === replayId && session.kind === kind) {
      if (mediaR2 && typeof mediaR2.resumeMultipartUpload === "function") {
        try {
          const mpu = mediaR2.resumeMultipartUpload(session.r2Key, uploadId);
          if (mpu && typeof mpu.abort === "function") await mpu.abort();
        } catch {
          // best-effort abort
        }
      }
      if (primaryDb) await deleteEphemeralLockD1(primaryDb, `replay_mpu:${uploadId}`);
      else if (store) await store.delete(`replay_mpu:${uploadId}`);
    }
    return jsonResponse({ ok: true, aborted: true });
  }

  // 13e-hls. Replay Render Worker — Upload CMAF HLS bundle files (`master.m3u8`, sub-playlists, `init.mp4`, `seg_*.m4s`)
  const replayHlsUpMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/media\/hls\/(primary|chase)\/(.+)$/);
  if (req.method === "POST" && replayHlsUpMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && (!primaryDb || !mediaR2)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayHlsUpMatch[1]));
    const variant = replayHlsUpMatch[2];
    const relPath = safeDecodePathParam(replayHlsUpMatch[3]);
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    if (!HLS_VARIANT_NAMES.has(variant) || !relPath || relPath.includes("..") || relPath.includes("\\") || !HLS_REL_PATH_RX.test(relPath)) {
      return jsonResponse({ ok: false, code: "INVALID_HLS_PATH", error: "Unsupported or unsafe HLS asset path" }, 400);
    }
    const bundleId = String(req.headers.get("X-Hls-Bundle-Id") || "").trim().toLowerCase();
    if (!HLS_BUNDLE_ID_RX.test(bundleId)) {
      return jsonResponse(
        { ok: false, code: "INVALID_HLS_BUNDLE_ID", error: "Valid 16-hex X-Hls-Bundle-Id header is required" },
        400,
      );
    }
    const expectedSha = String(req.headers.get("X-Content-Sha256") || "").trim().toLowerCase();
    if (expectedSha && !HEX_64_RX.test(expectedSha)) {
      return jsonResponse({ ok: false, code: "INVALID_CONTENT_SHA256", error: "Invalid X-Content-Sha256 header" }, 400);
    }
    const clHeader = Number(req.headers.get("Content-Length"));
    if (Number.isFinite(clHeader) && clHeader > MAX_REPLAY_HLS_FILE_BYTES) {
      return jsonResponse(
        { ok: false, code: "MEDIA_TOO_LARGE", error: `HLS object exceeds ${MAX_REPLAY_HLS_FILE_BYTES} bytes limit` },
        413,
      );
    }

    const boundedBin = await readBoundedBinaryBody(req, MAX_REPLAY_HLS_FILE_BYTES);
    if (!boundedBin.ok) {
      return jsonResponse(
        { ok: false, code: "MEDIA_TOO_LARGE", error: `HLS object exceeds ${MAX_REPLAY_HLS_FILE_BYTES} bytes limit` },
        413,
      );
    }
    const bytes = boundedBin.bytes;
    if (!bytes || bytes.byteLength === 0) {
      return jsonResponse({ ok: false, code: "EMPTY_MEDIA_BODY", error: "Non-empty HLS asset body required" }, 400);
    }
    const actualSha = await sha256Hex(bytes);
    if (expectedSha && expectedSha !== actualSha) {
      return jsonResponse({ ok: false, code: "MEDIA_SHA_MISMATCH", error: "X-Content-Sha256 mismatch" }, 400);
    }
    const contentType = resolveHlsMimeType(relPath);
    const r2Key = `public/replays/${replayId}/hls/${variant}/${bundleId}/${relPath}`;
    const kvKey = `replay_blob:${replayId}:hls:${variant}:${bundleId}:${relPath}`;
    const asset = await putPublicReplayBlob(mediaR2, store, {
      r2Key,
      kvKey,
      bytes,
      contentType,
      cacheControl: "public, max-age=31536000, immutable",
    });

    const isMasterCommit = relPath === "master.m3u8";
    if (isMasterCommit) {
      const declaredTotalBytes = Math.trunc(Number(req.headers.get("X-Hls-Total-Bytes")) || 0);
      const declaredFileCount = Math.trunc(Number(req.headers.get("X-Hls-File-Count")) || 0);
      const totalBytes = declaredTotalBytes > 0 ? declaredTotalBytes : bytes.byteLength;
      const committedAsset = {
        ...asset,
        bundleId,
        sha256: actualSha,
        bytes: totalBytes,
        ...(declaredFileCount > 0 ? { fileCount: declaredFileCount } : {}),
      };
      const kind = variant === "chase" ? "hls_chase" : "hls";
      if (primaryDb) {
        await ensureReplaySkeletonRowD1(primaryDb, replayId, nowMs);
        await updateReplayMediaColumnD1(primaryDb, replayId, kind, committedAsset, nowMs);
        const refreshed = await loadReplayMetaD1(primaryDb, replayId);
        if (refreshed) {
          await scheduleKvFallbackMirror(env, ctx, (kv) =>
            kv.put(`replay_meta:${replayId}`, JSON.stringify(refreshed))
          );
        }
      } else {
        const existing = (await kvReadJson(store, `replay_meta:${replayId}`)) || {
          replayId,
          status: "staged",
          stagedAt: new Date(nowMs).toISOString(),
        };
        if (variant === "chase") {
          existing.hlsChaseAsset = committedAsset;
          existing.hlsChaseBytes = totalBytes;
        } else {
          existing.hlsAsset = committedAsset;
          existing.hlsBytes = totalBytes;
        }
        existing.updatedAt = new Date(nowMs).toISOString();
        await store.put(`replay_meta:${replayId}`, JSON.stringify(existing));
        await scheduleD1ShadowSync(env, ctx, async (db) => {
          await upsertReplayMetaD1(db, existing, { nowMs });
          await updateReplayMediaColumnD1(db, replayId, kind, committedAsset, nowMs);
        });
      }
    }

    return jsonResponse({
      ok: true,
      replayId,
      variant,
      bundleId,
      relPath,
      committed: isMasterCommit,
      sha256: actualSha,
      bytes: bytes.byteLength,
      storageBackend: asset.storageBackend,
      r2Key: asset.r2Key,
      url: resolvePublicReplayHlsAssetUrl(
        env,
        replayId,
        variant,
        bundleId,
        relPath,
        asset.r2Key,
        asset.storageBackend,
      ),
    });
  }

  // 13e. Replay Render Worker — Upload rendered public media artifact into isolated `ARENA_MEDIA_R2`
  const replayMediaUpMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/media\/(video|video_chase|video_native|poster|poster_webp|ksvx|ksv)$/);
  if (req.method === "POST" && replayMediaUpMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && (!primaryDb || !mediaR2)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayMediaUpMatch[1]));
    const kind = replayMediaUpMatch[2];
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const isVideoKind = kind === "video" || kind === "video_chase" || kind === "video_native";
    const capBytes = isVideoKind
      ? mediaR2
        ? MAX_REPLAY_VIDEO_R2_BYTES
        : MAX_REPLAY_VIDEO_KV_BYTES
      : kind === "poster" || kind === "poster_webp"
        ? MAX_REPLAY_POSTER_BYTES
        : kind === "ksvx"
          ? MAX_REPLAY_KSVX_GZIP_BYTES
          : MAX_REPLAY_KSV_BYTES;

    const expectedSha = String(req.headers.get("X-Content-Sha256") || "").trim().toLowerCase();
    if (expectedSha && !HEX_64_RX.test(expectedSha)) {
      return jsonResponse({ ok: false, code: "INVALID_CONTENT_SHA256", error: "Invalid X-Content-Sha256 header" }, 400);
    }

    const clHeader = Number(req.headers.get("Content-Length"));
    if (Number.isFinite(clHeader) && clHeader > capBytes) {
      return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: `Media exceeds ${capBytes} bytes limit` }, 413);
    }

    let asset;
    let actualSha = expectedSha;
    let byteLength = 0;
    const kindMetaBase = {
      video: { ext: "mp4", ct: "video/mp4", urlKind: "video", field: "videoAsset", disp: null },
      video_chase: {
        ext: "mp4",
        ct: "video/mp4",
        urlKind: "video_chase",
        field: "videoChaseAsset",
        disp: null,
      },
      video_native: {
        ext: "mp4",
        ct: "video/mp4",
        urlKind: "video_native",
        field: "videoNativeAsset",
        disp: null,
      },
      poster: { ext: "jpg", ct: "image/jpeg", urlKind: "poster", field: "posterAsset", disp: null },
      poster_webp: { ext: "webp", ct: "image/webp", urlKind: "poster.webp", field: "posterWebpAsset", disp: null },
      ksvx: {
        ext: "ksvx",
        ct: "application/vnd.rekart.ksvx+json; charset=utf-8",
        urlKind: "ksvx",
        field: "ksvxAsset",
        disp: `attachment; filename="${replayId}.ksvx"`,
      },
      ksv: {
        ext: "ksv",
        ct: "application/octet-stream",
        urlKind: "ksv",
        field: "ksvAsset",
        disp: `attachment; filename="${replayId}.ksv"`,
      },
    }[kind];

    // Zero-RAM streaming direct to `ARENA_MEDIA_R2` for large MP4 videos when `X-Content-Sha256` & stream body are present
    if (mediaR2 && isVideoKind && expectedSha && req.body && typeof req.body.getReader === "function") {
      const r2Key =
        kind === "video_native"
          ? `public/replays/${replayId}/native_${expectedSha.slice(0, 16)}.mp4`
          : `public/replays/${replayId}/${expectedSha.slice(0, 16)}.mp4`;
      let putRes;
      try {
        putRes = await mediaR2.put(r2Key, req.body, {
          sha256: expectedSha,
          httpMetadata: {
            contentType: kindMetaBase.ct,
            cacheControl: "public, max-age=31536000, immutable",
          },
        });
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            code: "MEDIA_SHA_MISMATCH",
            error: `Streaming R2 upload rejected: ${err && err.message ? err.message : "checksum mismatch"}`,
          },
          400,
        );
      }
      byteLength = Number(putRes && putRes.size) || (Number.isFinite(clHeader) && clHeader > 0 ? Math.trunc(clHeader) : 0);
      if (byteLength <= 0) {
        const headAfter = typeof mediaR2.head === "function" ? await mediaR2.head(r2Key) : null;
        byteLength = Number(headAfter && headAfter.size) || 0;
      }
      if (byteLength <= 0 || byteLength > capBytes) {
        if (typeof mediaR2.delete === "function") await mediaR2.delete(r2Key);
        return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: `Video size out of bounds (1..${capBytes} B)` }, 413);
      }
      asset = { storageBackend: "media_r2", r2Key, kvKey: null };
    } else {
      const ab = await req.arrayBuffer();
      if (!ab || ab.byteLength === 0) {
        return jsonResponse({ ok: false, code: "EMPTY_MEDIA_BODY", error: "Non-empty binary media body required" }, 400);
      }
      if (ab.byteLength > capBytes) {
        return jsonResponse({ ok: false, code: "MEDIA_TOO_LARGE", error: `Media exceeds ${capBytes} bytes limit` }, 413);
      }
      const bytes = new Uint8Array(ab);
      actualSha = await sha256Hex(bytes);
      if (expectedSha && expectedSha !== actualSha) {
        return jsonResponse({ ok: false, code: "MEDIA_SHA_MISMATCH", error: "X-Content-Sha256 mismatch" }, 400);
      }
      byteLength = bytes.byteLength;
      const isKsvxGz = kind === "ksvx" && bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
      const ext = isKsvxGz ? "ksvx.gz" : kindMetaBase.ext;
      const r2ObjName =
        kind === "video_native" ? `native_${actualSha.slice(0, 16)}.${ext}` : `${actualSha.slice(0, 16)}.${ext}`;
      asset = await putPublicReplayBlob(mediaR2, store, {
        r2Key: `public/replays/${replayId}/${r2ObjName}`,
        kvKey: `replay_blob:${replayId}:${kind}`,
        bytes,
        contentType: kindMetaBase.ct,
        contentEncoding: isKsvxGz ? "gzip" : null,
        contentDisposition: kindMetaBase.disp,
        cacheControl: "public, max-age=31536000, immutable",
      });
      if (isKsvxGz) {
        asset.gzipped = true;
      }
    }

    const enrichedAsset = { ...asset, sha256: actualSha, bytes: byteLength };
    if (primaryDb) {
      await ensureReplaySkeletonRowD1(primaryDb, replayId, nowMs);
      await updateReplayMediaColumnD1(primaryDb, replayId, kind, enrichedAsset, nowMs);
      const refreshed = await loadReplayMetaD1(primaryDb, replayId);
      if (refreshed) {
        await scheduleKvFallbackMirror(env, ctx, (kv) =>
          kv.put(`replay_meta:${replayId}`, JSON.stringify(refreshed))
        );
      }
    } else {
      const existing = (await kvReadJson(store, `replay_meta:${replayId}`)) || {
        replayId,
        status: "staged",
        stagedAt: new Date(nowMs).toISOString(),
      };
      existing[kindMetaBase.field] = enrichedAsset;
      if (kind === "video") {
        existing.videoSha256 = actualSha;
        existing.videoBytes = byteLength;
      } else if (kind === "video_chase") {
        existing.videoChaseSha256 = actualSha;
        existing.videoChaseBytes = byteLength;
      } else if (kind === "video_native") {
        existing.videoNativeSha256 = actualSha;
        existing.videoNativeBytes = byteLength;
        existing.nativeVerified = true;
        existing.nativeVerifiedAt = new Date(nowMs).toISOString();
      } else if (kind === "ksvx") {
        existing.ksvxSha256 = existing.ksvxSha256 || actualSha;
        existing.ksvxBytes = byteLength;
      } else if (kind === "ksv") {
        existing.ksvSha256 = actualSha;
        existing.ksvBytes = byteLength;
      }
      existing.updatedAt = new Date(nowMs).toISOString();
      await store.put(`replay_meta:${replayId}`, JSON.stringify(existing));
      await scheduleD1ShadowSync(env, ctx, async (db) => {
        await upsertReplayMetaD1(db, existing, { nowMs });
        await updateReplayMediaColumnD1(db, replayId, kind, enrichedAsset, nowMs);
      });
    }

    return jsonResponse({
      ok: true,
      replayId,
      kind,
      sha256: actualSha,
      bytes: byteLength,
      storageBackend: asset.storageBackend,
      r2Key: asset.r2Key,
      url: resolvePublicReplayAssetUrl(env, replayId, kindMetaBase.urlKind, asset.r2Key, asset.storageBackend),
    });
  }

  // 13f. Replay Render Worker — Publish rendered replay metadata into public `#/replays` index
  if (req.method === "POST" && pathname === "/v1/replays/publish") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    if (!pAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 64 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Publish payload exceeds 64 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ ok: false, code: "INVALID_PUBLISH_PAYLOAD", error: "JSON object required" }, 400);
    }

    const replayId = sanitizeReplayId(body.replayId);
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Valid replayId is required" }, 400);
    }
    const existing =
      (primaryDb
        ? await loadReplayMetaD1(primaryDb, replayId)
        : await kvReadJson(store, `replay_meta:${replayId}`)) || {};

    const board = normalizeBoardId(body.board || existing.board || "single_tt");
    if (!board || (!TIME_TRIAL_BOARD_IDS.has(board) && !BATTLE_BOARD_IDS.has(board))) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: "Valid Time Trial or battle board is required" },
        400,
      );
    }
    const trackId = String(body.trackId || existing.trackId || "").trim();
    if (!TRACK_ID_RX.test(trackId) || trackId.includes("..")) {
      return jsonResponse({ ok: false, code: "INVALID_TRACK_ID", error: "Valid trackId is required" }, 400);
    }
    const team = String(body.team || existing.team || "").trim().slice(0, 64);
    if (!team) {
      return jsonResponse({ ok: false, code: "INVALID_TEAM", error: "team is required" }, 400);
    }
    const engineId = String(body.engineId || existing.engineId || "rekart_phys").trim();
    if (!VALID_ENGINE_IDS_SET.has(engineId)) {
      return jsonResponse({ ok: false, code: "INVALID_ENGINE_ID", error: "Unsupported engineId" }, 400);
    }

    const SAFE_REL_REPLAY_ASSET_RX =
      /^\/v1\/replays\/[A-Za-z0-9][A-Za-z0-9._-]{3,119}\/(?:video|video_chase|poster|poster\.webp|ksvx|ksv|hls\/(?:primary|chase)\/[0-9a-f]{16}\/master\.m3u8)$/;
    const hasSafeExternalUrl = (u) => {
      if (typeof u !== "string" || !u.trim()) return null;
      const clean = u.trim();
      if (/[\u0000-\u001f\u007f\s]/.test(clean) || clean.includes("..")) return null;
      if (SAFE_REL_REPLAY_ASSET_RX.test(clean)) return clean;
      try {
        const parsed = new URL(clean);
        if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
          return parsed.toString();
        }
      } catch {
        // reject non-https
      }
      return null;
    };

    const externalVideoUrl = hasSafeExternalUrl(body.videoUrl);
    if (!existing.videoAsset && !externalVideoUrl) {
      return jsonResponse(
        { ok: false, code: "VIDEO_ASSET_REQUIRED", error: "Upload video via /media/video or provide https videoUrl" },
        400,
      );
    }
    const externalVideoChaseUrl = hasSafeExternalUrl(body.videoChaseUrl);
    const battleRequiresChase = BATTLE_BOARD_IDS.has(board);
    if (battleRequiresChase && !existing.videoChaseAsset && !externalVideoChaseUrl) {
      return jsonResponse(
        {
          ok: false,
          code: "VIDEO_CHASE_ASSET_REQUIRED",
          error: "Battle replays require champion chase video via /media/video_chase or https videoChaseUrl",
        },
        400,
      );
    }
    const externalHlsUrl = hasSafeExternalUrl(body.hlsUrl);
    const externalHlsChaseUrl = hasSafeExternalUrl(body.hlsChaseUrl);
    const externalPosterUrl = hasSafeExternalUrl(body.posterUrl);
    const externalPosterWebpUrl = hasSafeExternalUrl(body.posterWebpUrl);
    const externalKsvxUrl = hasSafeExternalUrl(body.ksvxUrl);
    const externalKsvUrl = hasSafeExternalUrl(body.ksvUrl);
    const sanitizedHlsVariants = sanitizeHlsVariants(body.hlsVariants) || existing.hlsVariants || null;

    const finishTimeMs = Number.isFinite(Number(body.finishTimeMs))
      ? Math.round(Number(body.finishTimeMs))
      : existing.finishTimeMs ?? null;
    const durationMs = Number.isFinite(Number(body.durationMs))
      ? Math.round(Number(body.durationMs))
      : existing.durationMs ?? finishTimeMs;
    const overlayStyle = VALID_REPLAY_OVERLAY_STYLES.has(String(body.overlayStyle || "").toLowerCase())
      ? String(body.overlayStyle).toLowerCase()
      : existing.overlayStyle || "client-replay-theater";
    const recordedAt =
      typeof body.recordedAt === "string" && body.recordedAt.trim()
        ? body.recordedAt.trim().slice(0, 40)
        : new Date(nowMs).toISOString();

    const publishedMeta = {
      ...existing,
      replayId,
      submissionId: body.submissionId || existing.submissionId || null,
      status: "ready",
      board,
      trackId,
      team,
      kartId: String(body.kartId || existing.kartId || "demo_kart").slice(0, 80),
      engineId,
      engineSha256: HEX_64_RX.test(String(body.engineSha256 || existing.engineSha256 || "").trim().toLowerCase())
        ? String(body.engineSha256 || existing.engineSha256).trim().toLowerCase()
        : "",
      finishTimeMs,
      durationMs,
      laps: Math.max(1, Math.trunc(Number(body.laps || existing.laps) || 1)),
      stepDtMs: Number.isFinite(Number(body.stepDtMs || existing.stepDtMs))
        ? Number(body.stepDtMs || existing.stepDtMs)
        : 16,
      tasTag: String(body.tasTag || existing.tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI",
      cameraMode: VALID_REPLAY_VIDEO_MODES.has(String(body.cameraMode || "").toLowerCase())
        ? String(body.cameraMode).toLowerCase()
        : VALID_REPLAY_VIDEO_MODES.has(String(existing.cameraMode || "").toLowerCase())
          ? String(existing.cameraMode).toLowerCase()
          : "chase_near",
      overlayStyle,
      width: Math.max(320, Math.trunc(Number(body.width) || 1280)),
      height: Math.max(180, Math.trunc(Number(body.height) || 720)),
      fps: Math.max(15, Math.min(120, Math.trunc(Number(body.fps) || 60))),
      videoBytes: Number(body.videoBytes || existing.videoBytes) || 0,
      videoSha256: HEX_64_RX.test(String(body.videoSha256 || existing.videoSha256 || "").toLowerCase())
        ? String(body.videoSha256 || existing.videoSha256).toLowerCase()
        : null,
      videoChaseBytes: Number(body.videoChaseBytes || existing.videoChaseBytes) || 0,
      videoChaseSha256: HEX_64_RX.test(String(body.videoChaseSha256 || existing.videoChaseSha256 || "").toLowerCase())
        ? String(body.videoChaseSha256 || existing.videoChaseSha256).toLowerCase()
        : null,
      hlsBytes: Number(body.hlsBytes || (existing.hlsAsset && existing.hlsAsset.bytes) || existing.hlsBytes) || 0,
      hlsChaseBytes:
        Number(body.hlsChaseBytes || (existing.hlsChaseAsset && existing.hlsChaseAsset.bytes) || existing.hlsChaseBytes) || 0,
      ...(sanitizedHlsVariants ? { hlsVariants: sanitizedHlsVariants } : {}),
      chaseCameraMode: ["chase_far", "chase_near"].includes(String(body.chaseCameraMode || "").toLowerCase())
        ? String(body.chaseCameraMode).toLowerCase()
        : existing.chaseCameraMode || null,
      champion:
        body.champion && typeof body.champion === "object" && !Array.isArray(body.champion)
          ? {
              carIndex: Number.isInteger(Number(body.champion.carIndex))
                ? Math.trunc(Number(body.champion.carIndex))
                : null,
              slotIndex: Number.isInteger(Number(body.champion.slotIndex))
                ? Math.trunc(Number(body.champion.slotIndex))
                : null,
              label: String(body.champion.label || "").slice(0, 64),
              finishMs:
                Number.isFinite(Number(body.champion.finishMs)) && Number(body.champion.finishMs) >= 0
                  ? Math.round(Number(body.champion.finishMs))
                  : null,
            }
          : existing.champion || null,
      ...(externalVideoUrl ? { externalVideoUrl } : {}),
      ...(externalVideoChaseUrl ? { externalVideoChaseUrl } : {}),
      ...(externalHlsUrl ? { externalHlsUrl } : {}),
      ...(externalHlsChaseUrl ? { externalHlsChaseUrl } : {}),
      ...(externalPosterUrl ? { externalPosterUrl } : {}),
      ...(externalPosterWebpUrl ? { externalPosterWebpUrl } : {}),
      ...(externalKsvxUrl ? { externalKsvxUrl } : {}),
      ...(externalKsvUrl ? { externalKsvUrl } : {}),
      recordedAt,
      updatedAt: new Date(nowMs).toISOString(),
    };

    const publicView = buildPublicReplayView(publishedMeta, env);
    const indexRecord = {
      ...publicView,
      ...(publishedMeta.videoAsset ? { videoAsset: publishedMeta.videoAsset } : {}),
      ...(publishedMeta.videoChaseAsset ? { videoChaseAsset: publishedMeta.videoChaseAsset } : {}),
      ...(publishedMeta.hlsAsset ? { hlsAsset: publishedMeta.hlsAsset } : {}),
      ...(publishedMeta.hlsChaseAsset ? { hlsChaseAsset: publishedMeta.hlsChaseAsset } : {}),
      ...(publishedMeta.posterAsset ? { posterAsset: publishedMeta.posterAsset } : {}),
      ...(publishedMeta.posterWebpAsset ? { posterWebpAsset: publishedMeta.posterWebpAsset } : {}),
      ...(publishedMeta.ksvxAsset ? { ksvxAsset: publishedMeta.ksvxAsset } : {}),
      ...(publishedMeta.ksvAsset ? { ksvAsset: publishedMeta.ksvAsset } : {}),
      ...(publishedMeta.externalVideoUrl ? { externalVideoUrl: publishedMeta.externalVideoUrl } : {}),
      ...(publishedMeta.externalVideoChaseUrl ? { externalVideoChaseUrl: publishedMeta.externalVideoChaseUrl } : {}),
      ...(publishedMeta.externalHlsUrl ? { externalHlsUrl: publishedMeta.externalHlsUrl } : {}),
      ...(publishedMeta.externalHlsChaseUrl ? { externalHlsChaseUrl: publishedMeta.externalHlsChaseUrl } : {}),
      ...(publishedMeta.externalPosterUrl ? { externalPosterUrl: publishedMeta.externalPosterUrl } : {}),
      ...(publishedMeta.externalPosterWebpUrl ? { externalPosterWebpUrl: publishedMeta.externalPosterWebpUrl } : {}),
      ...(publishedMeta.externalKsvxUrl ? { externalKsvxUrl: publishedMeta.externalKsvxUrl } : {}),
      ...(publishedMeta.externalKsvUrl ? { externalKsvUrl: publishedMeta.externalKsvUrl } : {}),
    };
    const hasKsvVal = Boolean(publishedMeta.ksvAsset || publishedMeta.externalKsvUrl);

    if (primaryDb) {
      const { totalPublished } = await publishReplayD1(primaryDb, publishedMeta, {
        seasonPhase,
        nowMs,
      });
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        await kv.put(`replay_meta:${replayId}`, JSON.stringify(publishedMeta));
        await removeReplayFromRenderQueue(kv, replayId);
        await clearReplayRenderFailure(kv, replayId);
        const indexDoc = await loadReplayIndex(kv);
        const filtered = indexDoc.items.filter((it) => it && it.replayId !== replayId);
        filtered.unshift(indexRecord);
        filtered.sort((a, b) => String(b?.recordedAt || "").localeCompare(String(a?.recordedAt || "")));
        await kv.put(
          REPLAY_INDEX_KV_KEY,
          JSON.stringify({
            schema: REPLAYS_SCHEMA,
            updatedAt: new Date(nowMs).toISOString(),
            items: filtered.slice(0, MAX_REPLAY_INDEX_ENTRIES),
          })
        );
        if (TIME_TRIAL_BOARD_IDS.has(board) && publishedMeta.submissionId) {
          const lbKey = leaderboardStorageKey(seasonPhase, board, board === "single_tt" ? trackId : null);
          const lbDoc = await kvReadJson(kv, lbKey);
          if (lbDoc && Array.isArray(lbDoc.entries)) {
            let touched = false;
            for (const entry of lbDoc.entries) {
              if (entry && entry.submissionId === publishedMeta.submissionId && !entry.replayId) {
                entry.replayId = replayId;
                entry.hasKsv = hasKsvVal;
                touched = true;
              }
            }
            if (touched) {
              await kv.put(lbKey, JSON.stringify(lbDoc));
            }
          }
        }
      });
      return jsonResponse({
        ok: true,
        replayId,
        status: "ready",
        replay: publicView,
        totalPublished,
      });
    }

    await store.put(`replay_meta:${replayId}`, JSON.stringify(publishedMeta));
    await removeReplayFromRenderQueue(store, replayId);
    await clearReplayRenderFailure(store, replayId);

    const indexDoc = await loadReplayIndex(store);
    const filtered = indexDoc.items.filter((it) => it && it.replayId !== replayId);
    filtered.unshift(indexRecord);
    filtered.sort((a, b) => String(b?.recordedAt || "").localeCompare(String(a?.recordedAt || "")));
    const nextIndex = {
      schema: REPLAYS_SCHEMA,
      updatedAt: new Date(nowMs).toISOString(),
      items: filtered.slice(0, MAX_REPLAY_INDEX_ENTRIES),
    };
    await store.put(REPLAY_INDEX_KV_KEY, JSON.stringify(nextIndex));

    let lbBackfilled = false;
    if (TIME_TRIAL_BOARD_IDS.has(board) && publishedMeta.submissionId) {
      const lbKey = leaderboardStorageKey(seasonPhase, board, board === "single_tt" ? trackId : null);
      const lbDoc = await kvReadJson(store, lbKey);
      if (lbDoc && Array.isArray(lbDoc.entries)) {
        let touched = false;
        for (const entry of lbDoc.entries) {
          if (entry && entry.submissionId === publishedMeta.submissionId && !entry.replayId) {
            entry.replayId = replayId;
            entry.hasKsv = hasKsvVal;
            touched = true;
          }
        }
        if (touched) {
          await store.put(lbKey, JSON.stringify(lbDoc));
          lbBackfilled = true;
        }
      }
    }
    await scheduleD1ShadowSync(env, ctx, async (db) => {
      await upsertReplayMetaD1(db, publishedMeta, { renderQueueState: "done", nowMs });
      if (lbBackfilled) {
        const d1Track = board === "single_tt" ? String(trackId || DEFAULT_SINGLE_TT_TRACK) : "";
        await db
          .prepare(
            `UPDATE leaderboard_entries
             SET replay_id = ?1, has_ksv = ?2, updated_at_ms = ?3
             WHERE phase = ?4 AND board = ?5 AND track_id = ?6 AND submission_id = ?7 AND replay_id IS NULL;`
          )
          .bind(replayId, hasKsvVal ? 1 : 0, Math.trunc(nowMs), seasonPhase, board, d1Track, publishedMeta.submissionId)
          .run();
      }
    });

    return jsonResponse({
      ok: true,
      replayId,
      status: "ready",
      replay: publicView,
      totalPublished: nextIndex.items.length,
    });
  }

  // 14a. Public Read-Only — List published official Time Trial replay videos (`#/replays`)
  if (req.method === "GET" && pathname === "/v1/replays") {
    const boardQ = normalizeBoardId(url.searchParams.get("board") || "");
    const trackQ = String(url.searchParams.get("track") || "").trim();
    const engineQ = String(url.searchParams.get("engine") || "").trim();
    const tagQ = String(url.searchParams.get("tag") || "").trim().toUpperCase();
    const teamQ = String(url.searchParams.get("team") || "").trim().toLowerCase();
    const submissionIdQ = String(url.searchParams.get("submissionId") || "").trim();
    if (submissionIdQ && !VALID_SUB_ID_RX.test(submissionIdQ)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const rawSortParam = url.searchParams.get("sort");
    const sortQ = rawSortParam
      ? String(rawSortParam).trim().toLowerCase()
      : (submissionIdQ ? "track" : "newest");
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(url.searchParams.get("limit")) || 24)));
    const offset = Math.max(0, Math.trunc(Number(url.searchParams.get("offset")) || 0));

    if (primaryDb) {
      const queried = await queryPublicReplaysD1(primaryDb, {
        board: boardQ,
        track: trackQ,
        engine: engineQ,
        tag: tagQ,
        team: teamQ,
        submissionId: submissionIdQ,
        sort: sortQ,
        limit,
        offset,
      });
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        updatedAt: queried.updatedAt,
        total: queried.total,
        limit,
        offset,
        items: queried.items.map((it) => buildPublicReplayView(it, env)),
        facets: queried.facets,
      });
    }
    if (!store) {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        updatedAt: null,
        total: 0,
        limit,
        offset,
        items: [],
        facets: { boards: [], tracks: [], engines: [] },
      });
    }
    const indexDoc = await loadReplayIndex(store);
    const allItems = Array.isArray(indexDoc.items) ? indexDoc.items : [];
    let candidateItems = allItems;
    if (submissionIdQ) {
      const byReplayId = new Map();
      for (const it of allItems) {
        if (it && it.replayId && it.submissionId === submissionIdQ) {
          byReplayId.set(it.replayId, it);
        }
      }
      const subMeta = await kvReadJson(store, `meta:${submissionIdQ}`);
      const subReplayIds = Array.isArray(subMeta?.evaluation?.replayIds)
        ? subMeta.evaluation.replayIds
        : [];
      for (const rid of subReplayIds) {
        if (!rid || byReplayId.has(rid)) continue;
        const rmeta = await kvReadJson(store, `replay_meta:${rid}`);
        if (
          rmeta &&
          rmeta.submissionId === submissionIdQ &&
          (rmeta.status === "ready" ||
            ((rmeta.status === "staged" || rmeta.status === "replay_only" || rmeta.status === "render_failed") &&
              (rmeta.ksvxAsset || rmeta.ksvAsset || rmeta.videoNativeAsset)))
        ) {
          byReplayId.set(rid, rmeta);
        }
      }
      candidateItems = [...byReplayId.values()];
    }

    let matched = candidateItems.filter((it) => {
      if (!it || !it.replayId) return false;
      if (submissionIdQ && it.submissionId !== submissionIdQ) return false;
      if (boardQ && it.board !== boardQ) return false;
      if (trackQ && it.trackId !== trackQ) return false;
      if (engineQ && it.engineId !== engineQ) return false;
      if ((tagQ === "AI" || tagQ === "TAS") && String(it.tasTag || "AI").toUpperCase() !== tagQ) return false;
      if (teamQ && String(it.team || "").toLowerCase() !== teamQ) return false;
      return true;
    });

    if (sortQ === "track") {
      matched = matched.slice().sort((a, b) => String(a.trackId || "").localeCompare(String(b.trackId || "")));
    } else if (sortQ === "fastest") {
      matched = matched.slice().sort((a, b) => {
        const ta = Number.isFinite(Number(a.finishTimeMs)) ? Number(a.finishTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.finishTimeMs)) ? Number(b.finishTimeMs) : Infinity;
        return ta - tb;
      });
    }

    const facets = {
      boards: [...new Set(allItems.map((it) => it && it.board).filter(Boolean))],
      tracks: [...new Set(allItems.map((it) => it && it.trackId).filter(Boolean))],
      engines: [...new Set(allItems.map((it) => it && it.engineId).filter(Boolean))],
    };

    return jsonResponse({
      ok: true,
      schema: REPLAYS_SCHEMA,
      updatedAt: indexDoc.updatedAt,
      total: matched.length,
      limit,
      offset,
      items: matched.slice(offset, offset + limit).map((it) => buildPublicReplayView(it, env)),
      facets,
    });
  }

  // 14b-hls. Public Read-Only — Fallback HLS streaming route when `MEDIA_PUBLIC_BASE_URL` is unset
  const replayHlsGetMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/hls\/(primary|chase)\/([0-9a-f]{16})\/(.+)$/);
  if ((req.method === "GET" || req.method === "HEAD") && replayHlsGetMatch) {
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayHlsGetMatch[1]));
    const variant = replayHlsGetMatch[2];
    const bundleId = replayHlsGetMatch[3];
    const relPath = safeDecodePathParam(replayHlsGetMatch[4]);
    if (
      !replayId ||
      !HLS_VARIANT_NAMES.has(variant) ||
      !HLS_BUNDLE_ID_RX.test(bundleId) ||
      !relPath ||
      relPath.includes("..") ||
      relPath.includes("\\") ||
      !HLS_REL_PATH_RX.test(relPath)
    ) {
      return jsonResponse({ ok: false, code: "INVALID_HLS_PATH", error: "Invalid HLS asset path" }, 400);
    }
    const rmeta = primaryDb
      ? await loadReplayMetaD1(primaryDb, replayId)
      : await kvReadJson(store, `replay_meta:${replayId}`);
    if (!rmeta || rmeta.status !== "ready") {
      return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Published replay not found" }, 404);
    }
    const hlsAsset = variant === "chase" ? rmeta.hlsChaseAsset : rmeta.hlsAsset;
    if (!hlsAsset || hlsAsset.bundleId !== bundleId) {
      return jsonResponse({ ok: false, code: "REPLAY_ASSET_NOT_FOUND", error: "HLS bundle not available" }, 404);
    }
    const headers = {
      "Content-Type": resolveHlsMimeType(relPath),
      "Cache-Control": "public, max-age=31536000, immutable",
    };
    const isRanged = !relPath.endsWith(".m3u8");
    const r2Key = `public/replays/${replayId}/hls/${variant}/${bundleId}/${relPath}`;
    const kvKey = `replay_blob:${replayId}:hls:${variant}:${bundleId}:${relPath}`;
    if (hlsAsset.storageBackend === "media_r2") {
      const streamed = await buildStreamingR2MediaResponse(req, mediaR2, r2Key, headers, { ranged: isRanged });
      if (!streamed) {
        return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: "HLS object missing" }, 404);
      }
      return streamed;
    }
    const bytes = await getPublicReplayBlob(mediaR2, store, {
      storageBackend: hlsAsset.storageBackend,
      r2Key,
      kvKey,
    });
    if (!bytes) {
      return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: "HLS object missing" }, 404);
    }
    if (isRanged) {
      return buildRangedBinaryResponse(req, bytes, headers);
    }
    if (req.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: corsHeaders({
          ...headers,
          "Content-Length": String(bytes.byteLength),
        }),
      });
    }
    return new Response(bytes, {
      status: 200,
      headers: corsHeaders({
        ...headers,
        "Content-Length": String(bytes.byteLength),
      }),
    });
  }

  // 14a-2. Replay Publisher / Ops — List unverified Time Trial `.ksv` candidates with video-recording policy
  if (req.method === "GET" && pathname === "/v1/replays/native-candidates") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!primaryDb) {
      return jsonResponse({ ok: true, phase: reqCtx.seasonPhase, count: 0, candidates: [] });
    }
    const maxItems = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 24));
    const rawMaxVid = url.searchParams.get("maxVideos");
    const maxRecordVideos =
      rawMaxVid !== null && rawMaxVid.trim() !== "" && Number.isFinite(Number(rawMaxVid))
        ? Math.max(0, Math.min(maxItems, Math.trunc(Number(rawMaxVid))))
        : Math.min(maxItems, 6);
    const candidates = await listNativeVerificationCandidatesD1(primaryDb, reqCtx.seasonPhase, {
      maxItems,
      maxRecordVideos,
    });
    return jsonResponse({
      ok: true,
      phase: reqCtx.seasonPhase,
      count: candidates.length,
      videoCount: candidates.filter((c) => c.shouldRecordVideo).length,
      candidates,
    });
  }

  // 14a-3. Replay Publisher / Ops — Record real-client playback verification result (& fire Discord DM on failure)
  const nativeVerifyMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/native-verify$/);
  if (req.method === "POST" && nativeVerifyMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(nativeVerifyMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const bounded = await readBoundedTextBody(req, 32 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Body exceeds 32 KiB" }, 413);
    }
    let body = {};
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON" }, 400);
    }
    if (typeof body.passed !== "boolean") {
      return jsonResponse({ ok: false, code: "INVALID_VERIFY_RESULT", error: "Boolean `passed` is required" }, 400);
    }
    const rmeta = primaryDb
      ? await loadReplayMetaD1(primaryDb, replayId)
      : await kvReadJson(store, `replay_meta:${replayId}`);
    if (!rmeta) {
      return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Replay not found" }, 404);
    }
    const verifiedAt = new Date(nowMs).toISOString();
    const cleanSummary =
      body.summary && typeof body.summary === "object" && !Array.isArray(body.summary)
        ? {
            ...(body.summary.mode === "ksvx_live_ta" || body.summary.mode === "ksv_replay"
              ? { mode: body.summary.mode }
              : {}),
            ...(Number.isFinite(Number(body.summary.durationMs))
              ? { durationMs: Math.round(Number(body.summary.durationMs)) }
              : {}),
            ...(Number.isFinite(Number(body.summary.clientFinishTimeMs))
              ? { clientFinishTimeMs: Math.round(Number(body.summary.clientFinishTimeMs)) }
              : {}),
            ...(Number.isFinite(Number(body.summary.expectedClientFinishTimeMs))
              ? { expectedClientFinishTimeMs: Math.round(Number(body.summary.expectedClientFinishTimeMs)) }
              : {}),
            ...(body.summary.finishDeltaMs !== null &&
            body.summary.finishDeltaMs !== undefined &&
            Number.isFinite(Number(body.summary.finishDeltaMs))
              ? { finishDeltaMs: Math.round(Number(body.summary.finishDeltaMs)) }
              : {}),
            ...(Number.isFinite(Number(body.summary.serverFinishTimeMs)) && Number(body.summary.serverFinishTimeMs) > 0
              ? { serverFinishTimeMs: Math.round(Number(body.summary.serverFinishTimeMs)) }
              : {}),
            ...(Number.isFinite(Number(body.summary.maxCheckpointDistM)) && Number(body.summary.maxCheckpointDistM) >= 0
              ? { maxCheckpointDistM: Math.round(Number(body.summary.maxCheckpointDistM) * 100000) / 100000 }
              : {}),
            ...(Number.isFinite(Number(body.summary.preGoSettleMs)) && Number(body.summary.preGoSettleMs) > 0
              ? { preGoSettleMs: Math.round(Number(body.summary.preGoSettleMs)) }
              : {}),
            ...(Number.isFinite(Number(body.summary.racerCount))
              ? { racerCount: Math.trunc(Number(body.summary.racerCount)) }
              : {}),
            ...(Number.isFinite(Number(body.summary.fps))
              ? { fps: Math.round(Number(body.summary.fps) * 100) / 100 }
              : {}),
            ...(Number.isFinite(Number(body.summary.writtenFrames))
              ? { writtenFrames: Math.trunc(Number(body.summary.writtenFrames)) }
              : {}),
            ...(typeof body.summary.hasAudio === "boolean" ? { hasAudio: body.summary.hasAudio } : {}),
          }
        : null;
    const errText = body.passed ? null : String(body.reason || body.error || "Native playback check failed").slice(0, 300);

    if (primaryDb) {
      await recordReplayNativeVerificationD1(
        primaryDb,
        replayId,
        { passed: body.passed, verifiedAt, summary: cleanSummary, error: errText },
        nowMs
      );
      const refreshed = await loadReplayMetaD1(primaryDb, replayId);
      if (refreshed) {
        await scheduleKvFallbackMirror(env, ctx, (kv) =>
          kv.put(`replay_meta:${replayId}`, JSON.stringify(refreshed))
        );
      }
    } else if (store) {
      rmeta.nativeVerified = body.passed;
      rmeta.nativeVerifiedAt = verifiedAt;
      if (cleanSummary) rmeta.nativeVerifySummary = cleanSummary;
      rmeta.nativeVerifyError = errText;
      await store.put(`replay_meta:${replayId}`, JSON.stringify(rmeta));
      await scheduleD1ShadowSync(env, ctx, (db) =>
        recordReplayNativeVerificationD1(
          db,
          replayId,
          { passed: body.passed, verifiedAt, summary: cleanSummary, error: errText },
          nowMs
        )
      );
    }

    const suppressAlert = body.suppressAlert === true;
    if (!body.passed && !suppressAlert) {
      const multiTrackSubWindowKey =
        rmeta && rmeta.submissionId && rmeta.board && rmeta.board !== "single_tt"
          ? `native_verify_sub:${rmeta.submissionId}:${Math.floor(nowMs / 1_800_000)}`
          : null;
      const alert = buildNativeVerifyFailureOpsAlert({
        replayId,
        rmeta,
        reason: errText,
        summary: cleanSummary,
        dedupKeyOverride: multiTrackSubWindowKey,
        env,
        nowMs,
      });
      if (alert) {
        await enqueueOpsAlert({
          env,
          ctx,
          db: primaryDb,
          fetchImpl: reqCtx.fetchImpl || fetch,
          nowMs,
          alert,
        });
      }
    }

    const latest = primaryDb
      ? await loadReplayMetaD1(primaryDb, replayId)
      : rmeta;
    return jsonResponse({
      ok: true,
      replayId,
      nativeVerified: body.passed,
      nativeVerifiedAt: verifiedAt,
      alertSuppressed: Boolean(!body.passed && suppressAlert),
      replay: buildPublicReplayView(latest, env),
    });
  }

  // 14a-4. Replay Publisher / Ops — Emit one aggregated Discord DM for a batch native-client verification run
  if (req.method === "POST" && pathname === "/v1/replays/native-verify-batch-alert") {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    const bounded = await readBoundedTextBody(req, 128 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Body exceeds 128 KiB" }, 413);
    }
    let body = {};
    try {
      body = JSON.parse(bounded.text || "{}");
    } catch {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON" }, 400);
    }
    const batchId = String(body.batchId || "").trim().slice(0, 100);
    const rawFailures = Array.isArray(body.failures) ? body.failures : [];
    if (!batchId || rawFailures.length === 0) {
      return jsonResponse(
        { ok: false, code: "INVALID_BATCH_ALERT", error: "Non-empty batchId and failures[] are required" },
        400
      );
    }
    const failedItems = [];
    for (const item of rawFailures.slice(0, 100)) {
      if (!item || typeof item !== "object") continue;
      const rid = sanitizeReplayId(String(item.replayId || ""));
      let rmeta = null;
      if (rid && (!item.trackId || !item.team || !item.board)) {
        rmeta = primaryDb
          ? await loadReplayMetaD1(primaryDb, rid)
          : store
            ? await kvReadJson(store, `replay_meta:${rid}`)
            : null;
      }
      failedItems.push({
        replayId: rid || String(item.replayId || "").slice(0, 120),
        trackId: String(item.trackId || (rmeta && rmeta.trackId) || "?").slice(0, 64),
        board: String(item.board || (rmeta && rmeta.board) || "unknown").slice(0, 40),
        team: String(item.team || (rmeta && rmeta.team) || "—").slice(0, 64),
        reason: String(item.reason || (rmeta && rmeta.nativeVerifyError) || "Native playback check failed").slice(0, 240),
        summary:
          item.summary && typeof item.summary === "object"
            ? item.summary
            : (rmeta && rmeta.nativeVerifySummary) || null,
      });
    }
    if (failedItems.length === 0) {
      return jsonResponse({ ok: false, code: "INVALID_BATCH_ALERT", error: "No valid failure items" }, 400);
    }
    const batchAlert = buildNativeVerifyBatchFailureOpsAlert({
      batchId,
      totalChecked: Number(body.totalChecked) || failedItems.length,
      failedItems,
      env,
      nowMs,
    });
    const alertRes = batchAlert
      ? await enqueueOpsAlert({
          env,
          ctx,
          db: primaryDb,
          fetchImpl: reqCtx.fetchImpl || fetch,
          nowMs,
          alert: batchAlert,
        })
      : { queued: false, sent: false };
    return jsonResponse({
      ok: true,
      batchId,
      failureCount: failedItems.length,
      alert: alertRes,
    });
  }

  // 14b. Public Read-Only — Serve published replay media binary (GET & HEAD, zero-RAM R2 streaming + Range 206)
  const replayAssetGetMatch = pathname.match(/^\/v1\/replays\/([^/]+)\/(video|video_chase|video_native|poster|poster\.webp|ksvx|ksv)$/);
  if ((req.method === "GET" || req.method === "HEAD") && replayAssetGetMatch) {
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayAssetGetMatch[1]));
    const kind = replayAssetGetMatch[2];
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const rmeta = primaryDb
      ? await loadReplayMetaD1(primaryDb, replayId)
      : await kvReadJson(store, `replay_meta:${replayId}`);
    const isEarlyReadableKind = kind === "ksvx" || kind === "ksv" || kind === "video_native";
    const assetReadable =
      rmeta &&
      (rmeta.status === "ready" ||
        (isEarlyReadableKind &&
          (rmeta.status === "staged" || rmeta.status === "replay_only" || rmeta.status === "render_failed")));
    if (!assetReadable) {
      return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Published replay not found" }, 404);
    }

    const assetMap = {
      video: {
        asset: rmeta.videoAsset,
        headers: {
          "Content-Type": "video/mp4",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: true,
      },
      video_chase: {
        asset: rmeta.videoChaseAsset,
        headers: {
          "Content-Type": "video/mp4",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: true,
      },
      video_native: {
        asset: rmeta.videoNativeAsset,
        headers: {
          "Content-Type": "video/mp4",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: true,
      },
      poster: {
        asset: rmeta.posterAsset,
        headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
      "poster.webp": {
        asset: rmeta.posterWebpAsset,
        headers: {
          "Content-Type": "image/webp",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
      ksvx: {
        asset: rmeta.ksvxAsset,
        headers: {
          "Content-Type": "application/vnd.rekart.ksvx+json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${replayId}.ksvx"`,
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
      ksv: {
        asset: rmeta.ksvAsset,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${replayId}.ksv"`,
          "Cache-Control": "public, max-age=31536000, immutable",
        },
        ranged: false,
      },
    };

    const spec = assetMap[kind];
    if (!spec || !spec.asset) {
      return jsonResponse({ ok: false, code: "REPLAY_ASSET_NOT_FOUND", error: `Asset "${kind}" not available` }, 404);
    }
    const extraHeaders = { ...spec.headers };
    if (kind === "ksvx" && spec.asset.gzipped) {
      extraHeaders["Content-Encoding"] = "gzip";
    }
    if (spec.asset.storageBackend === "media_r2") {
      const streamed = await buildStreamingR2MediaResponse(req, mediaR2, spec.asset.r2Key, extraHeaders, {
        ranged: spec.ranged,
      });
      if (!streamed) {
        return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: `Asset "${kind}" blob missing` }, 404);
      }
      return streamed;
    }
    const bytes = await getPublicReplayBlob(mediaR2, store, spec.asset);
    if (!bytes) {
      return jsonResponse({ ok: false, code: "REPLAY_BLOB_MISSING", error: `Asset "${kind}" blob missing` }, 404);
    }
    if (spec.ranged) {
      return buildRangedBinaryResponse(req, bytes, extraHeaders);
    }
    if (req.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: corsHeaders({
          ...extraHeaders,
          "Content-Length": String(bytes.byteLength),
        }),
      });
    }
    return new Response(bytes, {
      status: 200,
      headers: corsHeaders({
        ...extraHeaders,
        "Content-Length": String(bytes.byteLength),
      }),
    });
  }

  // 14c. Public Read-Only — Fetch single published replay metadata
  const replayDetailMatch = pathname.match(/^\/v1\/replays\/([^/]+)$/);
  if (req.method === "GET" && replayDetailMatch) {
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayDetailMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }
    const rmeta = primaryDb
      ? await loadReplayMetaD1(primaryDb, replayId)
      : await kvReadJson(store, `replay_meta:${replayId}`);
    if (rmeta && rmeta.status === "ready") {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        status: "ready",
        replay: buildPublicReplayView(rmeta, env),
      });
    }
    if (rmeta && rmeta.status === "staged" && rmeta.ksvxAsset) {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        status: "rendering",
        replay: {
          ...buildPublicReplayView(rmeta, env),
          status: "rendering",
        },
      });
    }
    if (rmeta && rmeta.status === "replay_only" && rmeta.ksvxAsset) {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        status: "replay_only",
        replay: {
          ...buildPublicReplayView(rmeta, env),
          status: "replay_only",
        },
      });
    }
    if (rmeta && rmeta.status === "render_failed" && (rmeta.ksvxAsset || rmeta.ksvAsset || rmeta.videoNativeAsset)) {
      return jsonResponse({
        ok: true,
        schema: REPLAYS_SCHEMA,
        status: "render_failed",
        replay: {
          ...buildPublicReplayView(rmeta, env),
          status: "render_failed",
        },
      });
    }
    return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Published replay not found" }, 404);
  }

  // 14d. Replay Publisher / Admin — Delete obsolete replay metadata & R2 media artifacts
  //      (supports `?keepReplay=1` to prune MP4/HLS/poster media while keeping `.ksvx`/`.ksv`!)
  if (req.method === "DELETE" && replayDetailMatch) {
    const pAuth = authenticateReplayPublisherRequest(req, env);
    const aAuth = pAuth.ok ? pAuth : authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: pAuth.code, error: pAuth.error }, pAuth.status);
    }
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const replayId = sanitizeReplayId(safeDecodePathParam(replayDetailMatch[1]));
    if (!replayId) {
      return jsonResponse({ ok: false, code: "INVALID_REPLAY_ID", error: "Invalid replayId" }, 400);
    }

    const keepReplay =
      url.searchParams.get("keepReplay") === "1" ||
      url.searchParams.get("keep_replay") === "1" ||
      url.searchParams.get("videoOnly") === "1";
    if (keepReplay) {
      const pruned = await pruneReplayVideoMediaAssets({
        env,
        ctx,
        store,
        primaryDb,
        mediaR2,
        replayId,
        nowMs,
      });
      if (!pruned.found) {
        return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Replay not found" }, 404);
      }
      return jsonResponse({
        ok: true,
        replayId,
        prunedVideoOnly: true,
        keptReplayFiles: pruned.keptReplayFiles,
        deletedR2Count: pruned.deletedR2Count,
        deletedR2Keys: pruned.deletedR2Keys,
        totalPublished: pruned.totalPublished,
        replay: pruned.replay,
      });
    }

    const existing = primaryDb
      ? await loadReplayMetaD1(primaryDb, replayId)
      : await kvReadJson(store, `replay_meta:${replayId}`);

    const r2KeysToDelete = new Set();
    const kvKeysToDelete = new Set();
    if (existing) {
      for (const assetField of [
        "videoAsset",
        "videoChaseAsset",
        "videoNativeAsset",
        "hlsAsset",
        "hlsChaseAsset",
        "posterAsset",
        "posterWebpAsset",
        "ksvxAsset",
        "ksvAsset",
      ]) {
        const asset = existing[assetField];
        if (!asset || typeof asset !== "object") continue;
        if (asset.r2Key) r2KeysToDelete.add(String(asset.r2Key));
        if (asset.kvKey) kvKeysToDelete.add(String(asset.kvKey));
      }
    }
    if (mediaR2 && typeof mediaR2.list === "function") {
      const r2Prefix = `public/replays/${replayId}/`;
      let cursor = undefined;
      for (let page = 0; page < 50; page += 1) {
        const listed = await mediaR2.list({
          prefix: r2Prefix,
          limit: 500,
          ...(cursor ? { cursor } : {}),
        });
        for (const obj of (listed && listed.objects) || []) {
          if (obj && obj.key && String(obj.key).startsWith(r2Prefix)) {
            r2KeysToDelete.add(String(obj.key));
          }
        }
        if (!listed || !listed.truncated || !listed.cursor) break;
        cursor = listed.cursor;
      }
    }

    if (!existing && r2KeysToDelete.size === 0) {
      return jsonResponse({ ok: false, code: "REPLAY_NOT_FOUND", error: "Replay not found" }, 404);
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

    const cleanKvMirror = async (kv) => {
      await kv.delete(`replay_meta:${replayId}`);
      if (typeof kv.list === "function") {
        const hlsPrefix = `replay_blob:${replayId}:hls:`;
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
        `replay_blob:${replayId}:video`,
        `replay_blob:${replayId}:video_chase`,
        `replay_blob:${replayId}:video_native`,
        `replay_blob:${replayId}:poster`,
        `replay_blob:${replayId}:poster_webp`,
        `replay_blob:${replayId}:ksvx`,
        `replay_blob:${replayId}:ksvx_gz`,
        `replay_blob:${replayId}:ksv`,
      ]) {
        await kv.delete(k);
      }
      await removeReplayFromRenderQueue(kv, replayId);
      await clearReplayRenderFailure(kv, replayId);
      const indexDoc = await loadReplayIndex(kv);
      const filtered = indexDoc.items.filter((it) => it && it.replayId !== replayId);
      if (filtered.length !== indexDoc.items.length) {
        await kv.put(
          REPLAY_INDEX_KV_KEY,
          JSON.stringify({
            schema: REPLAYS_SCHEMA,
            updatedAt: new Date(nowMs).toISOString(),
            items: filtered,
          })
        );
      }
    };

    let deletedD1 = false;
    let totalPublished = 0;
    if (primaryDb) {
      const d1Res = await deleteReplayD1(primaryDb, replayId, { nowMs });
      deletedD1 = d1Res.deleted;
      totalPublished = d1Res.totalPublished;
      await scheduleKvFallbackMirror(env, ctx, cleanKvMirror);
    } else if (store) {
      await cleanKvMirror(store);
      const indexAfter = await loadReplayIndex(store);
      totalPublished = Array.isArray(indexAfter.items) ? indexAfter.items.length : 0;
      await scheduleD1ShadowSync(env, ctx, (db) => deleteReplayD1(db, replayId, { nowMs }));
    }

    return jsonResponse({
      ok: true,
      replayId,
      deleted: true,
      deletedD1,
      deletedR2Count: deletedR2Keys.length,
      deletedR2Keys,
      totalPublished,
    });
  }

  return null;
}
