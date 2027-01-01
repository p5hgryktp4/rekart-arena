import {
  buildDiscordTestPayload,
  flushHighlightNotifications,
  isValidDiscordWebhookUrl,
} from "../../record-events.mjs";
import {
  BATTLE_BOARD_IDS,
  BATTLE_POOL_SCHEMA,
  CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
  DEFAULT_JUDGE_LEASE_MS,
  DEFAULT_SINGLE_TT_TRACK,
  HEX_64_RX,
  HEX_96_RX,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  MAX_ACTIVE_BATTLE_POOL,
  MAX_JUDGE_LEASE_MS,
  MIN_JUDGE_LEASE_MS,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
  RETENTION_TTL_SECONDS,
  SUPPORTED_TEE_PLATFORMS,
  TEAMS_REGISTRY_KV_KEY,
  TRACK_ID_RX,
  VALID_SUB_ID_RX,
  isBattleBoardsOpen,
  isValidTeamSlug,
  normalizeBoardId,
  resolveSubmissionCoordinateFrame,
} from "../config/constants.mjs";
import {
  normalizePem,
  parseRawSnpReportBytes,
  validateRsaSpkiPem,
  verifyConfidentialSpaceJwt,
} from "../domain/attestation.mjs";
import {
  authenticateAdminOrJudgeRequest,
  authenticateConfidentialJudgeRequest,
  authenticateJudgeRunnerRequest,
  loadTeamsRegistryKv,
} from "../domain/auth-teams.mjs";
import {
  claimNextJudgeQueueJob,
  finalizeJudgeSubmissionResult,
  triggerJudgeRepositoryDispatch,
} from "../domain/judge.mjs";
import {
  computeBattleRosterStatus,
  leaderboardStorageKey,
  loadBattlePoolDoc,
  publishBattleLeaderboardResults,
  reconcileMissingBattleHighlights,
  reconcileMissingSingleTrackHighlights,
} from "../domain/leaderboards.mjs";
import {
  handleJudgeBattleReplayUpload,
  handleJudgeReplayUpload,
} from "../domain/replays.mjs";
import {
  flushPendingOpsAlertsD1,
  getOpsDiscordDmConfigStatus,
  sendDiscordOpsDirectMessage,
} from "../domain/ops-alerts.mjs";
import {
  base64ToBytes,
  bytesToBase64,
  constantTimeHexEqual,
  sha256Hex,
  textEncoder,
} from "../lib/crypto.mjs";
import {
  corsHeaders,
  jsonResponse,
  kvReadJson,
  readBoundedTextBody,
  safeDecodePathParam,
} from "../lib/http.mjs";
import { createKvMultiPartStream } from "../storage/blobs.mjs";
import {
  NON_EXPIRING_LOCK_MS,
  flushHighlightNotificationsD1,
  getBlobRefSummaryD1,
  getEphemeralLockD1,
  loadBattlePoolDocD1,
  loadLeaderboardDocD1,
  loadSubmissionMetaD1,
  loadTeamsRegistryD1,
  putEphemeralLockD1,
  seedTeamsAtomicD1,
  syncD1ToKvFallback,
} from "../storage/d1-queries.mjs";
import {
  auditKvToD1Parity,
  backfillKvToD1,
  getPrimaryD1,
  requeueSubmissionD1,
  resolveD1Database,
  resolveD1Mode,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  syncHighlightsDocOutboxD1,
  syncTeamsListD1,
} from "../storage/d1-repository.mjs";
import {
  cleanupLegacyKvKeys,
  migrateKvBlobsToR2,
} from "../storage/kv-cleanup.mjs";
import {
  enqueueConfidentialJudgeJob,
  enqueueStandardJudgeJob,
  removeSubmissionFromJudgeQueue,
} from "../storage/judge-queue.mjs";

export async function handleJudgeAndAdminRoutes(reqCtx) {
  const { req, env, ctx, nowMs, fetchImpl, pathname, store, r2Bucket, mediaR2, seasonPhase } = reqCtx;

  // 9. Judge Runner — Claim next standard submission job (lease-based, auto-reclaims expired leases)
  if (req.method === "POST" && pathname === "/v1/judge/claim") {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store && !getPrimaryD1(env)) {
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
    const runnerId = String(body.runnerId || "standard-runner").trim().slice(0, 64) || "standard-runner";
    const reqLease = Number(body.leaseMs);
    const leaseMs = Number.isFinite(reqLease)
      ? Math.max(MIN_JUDGE_LEASE_MS, Math.min(MAX_JUDGE_LEASE_MS, Math.trunc(reqLease)))
      : DEFAULT_JUDGE_LEASE_MS;
    const boardFilter = Array.isArray(body.boards) && body.boards.length > 0
      ? new Set(body.boards.map((b) => normalizeBoardId(b)).filter(Boolean))
      : null;

    const claimRes = await claimNextJudgeQueueJob({
      store,
      env,
      ctx,
      queueKey: JUDGE_QUEUE_STANDARD_KEY,
      expectedPrivacyMode: PRIVACY_MODE_STANDARD,
      expectedPayloadKind: "standard_zip",
      runnerId,
      leaseMs,
      boardFilter,
      nowMs,
      seasonPhase,
      buildJob: (meta, updatedEntry, leaseExpiresAt, phase) => ({
        submissionId: meta.submissionId,
        board: meta.board,
        trackId: meta.trackId || (meta.board === "single_tt" ? DEFAULT_SINGLE_TT_TRACK : null),
        team: meta.team,
        phase: meta.phase || phase,
        kartId: meta.kartId || null,
        ...(meta.driverId ? { driverId: meta.driverId } : {}),
        ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
        engineId: meta.engineId || "rekart_phys",
        coordinateFrame: resolveSubmissionCoordinateFrame(meta),
        packageBytes: meta.packageBytes,
        packageSha256: meta.packageSha256,
        storageBackend: meta.storageBackend,
        partCount: Number(meta.partCount) || 1,
        attempts: updatedEntry.attempts,
        leaseExpiresAt,
        packageUrl: `/v1/judge/submissions/${meta.submissionId}/package`,
        replaysUrl: `/v1/judge/submissions/${meta.submissionId}/replays`,
        resultUrl: `/v1/judge/submissions/${meta.submissionId}/result`,
      }),
    });
    return jsonResponse(claimRes);
  }

  // 10. Judge Runner — Stream/download standard .zip submission package (NEVER serves confidential ciphertext!
  //     Accepts both standard JUDGE_RUNNER_SECRET and TEE CONFIDENTIAL_JUDGE_SECRET so mixed-channel
  //     8-car battles inside the AMD SEV-SNP TEE can load standard-channel opponents cleanly.)
  const judgePkgMatch = pathname.match(/^\/v1\/judge\/submissions\/([^/]+)\/package$/);
  if (req.method === "GET" && judgePkgMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    const cAuth = jAuth.ok ? null : authenticateConfidentialJudgeRequest(req, env);
    if (!jAuth.ok && (!cAuth || !cAuth.ok)) {
      const errAuth =
        cAuth &&
        (cAuth.code === "CONFIDENTIAL_JUDGE_SECRET_NOT_DISTINCT" ||
          cAuth.code === "REPLAY_PUBLISHER_SECRET_NOT_DISTINCT")
          ? cAuth
          : jAuth;
      return jsonResponse({ ok: false, code: errAuth.code, error: errAuth.error }, errAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(judgePkgMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_STANDARD || meta.payloadKind !== "standard_zip") {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_PACKAGE_FORBIDDEN",
          error: "Standard judge endpoint refuses confidential ciphertext payloads",
        },
        403
      );
    }

    const baseHeaders = {
      "Content-Type": "application/zip",
      "X-Storage-Backend": String(meta.storageBackend || "kv-binary"),
      "X-Package-Sha256": String(meta.packageSha256 || ""),
      "Cache-Control": "no-store",
      ...corsHeaders(),
    };
    if (Number.isFinite(Number(meta.packageBytes)) && Number(meta.packageBytes) > 0) {
      baseHeaders["Content-Length"] = String(Math.trunc(Number(meta.packageBytes)));
    }

    if (meta.storageBackend === "r2") {
      if (!r2Bucket || !meta.r2Key) {
        return jsonResponse({ ok: false, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 unavailable" }, 503);
      }
      const obj = await r2Bucket.get(meta.r2Key);
      if (!obj || !obj.body) {
        return jsonResponse({ ok: false, code: "PACKAGE_BLOB_MISSING", error: "R2 package object missing" }, 404);
      }
      return new Response(obj.body, { status: 200, headers: baseHeaders });
    }

    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Legacy KV storage unavailable" }, 503);
    }
    const blobId = meta.blobId || submissionId;
    const partCount = Math.max(1, Number(meta.partCount) || 1);
    if (partCount === 1) {
      const raw = await store.get(`pkg_bin:${blobId}:0`, "arrayBuffer");
      if (!raw) {
        return jsonResponse({ ok: false, code: "PACKAGE_BLOB_MISSING", error: "KV package chunk 0 missing" }, 404);
      }
      return new Response(raw, { status: 200, headers: baseHeaders });
    }

    const firstChunk = await store.get(`pkg_bin:${blobId}:0`, "arrayBuffer");
    if (!firstChunk) {
      return jsonResponse({ ok: false, code: "PACKAGE_BLOB_MISSING", error: "KV package chunk 0 missing" }, 404);
    }
    const stream = createKvMultiPartStream(store, blobId, partCount, firstChunk);
    return new Response(stream, { status: 200, headers: baseHeaders });
  }

  // 10b. Judge Runner — Read active 8-car battle roster for daily 20:00 UTC+8 batch
  const judgeBattlePoolMatch = pathname.match(/^\/v1\/judge\/battle-pool\/([^/]+)$/);
  if (req.method === "GET" && judgeBattlePoolMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawBoard = safeDecodePathParam(judgeBattlePoolMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const [poolDoc, boardLbDoc] = primaryDb
      ? await Promise.all([
          loadBattlePoolDocD1(primaryDb, seasonPhase, board),
          loadLeaderboardDocD1(primaryDb, seasonPhase, board, null),
        ])
      : await Promise.all([
          loadBattlePoolDoc(store, seasonPhase, board),
          kvReadJson(store, leaderboardStorageKey(seasonPhase, board, null)),
        ]);
    const rosterStatus = await computeBattleRosterStatus(poolDoc, boardLbDoc);
    const rawStdSlots = rosterStatus.activeSlots;
    const stdMetaBySubId = new Map();
    const missingCoordStdSlots = rawStdSlots.filter(
      (s) => s.coordinateFrame !== "native" && s.coordinateFrame !== "web-mirrored"
    );
    if (missingCoordStdSlots.length > 0) {
      const loadedMetas = await Promise.all(
        missingCoordStdSlots.slice(0, MAX_ACTIVE_BATTLE_POOL).map(async (s) => {
          const meta = primaryDb
            ? await loadSubmissionMetaD1(primaryDb, s.submissionId)
            : store
              ? await kvReadJson(store, `meta:${s.submissionId}`)
              : null;
          return [s.submissionId, meta];
        })
      );
      for (const [subId, meta] of loadedMetas) {
        if (meta && typeof meta === "object") stdMetaBySubId.set(subId, meta);
      }
    }
    const entries = rawStdSlots
      .map((s) => {
        const meta = stdMetaBySubId.get(s.submissionId) || null;
        const coordinateFrame =
          s.coordinateFrame === "native" || s.coordinateFrame === "web-mirrored"
            ? s.coordinateFrame
            : resolveSubmissionCoordinateFrame(meta || { receivedAt: s.activatedAt || "" });
        return {
          ...s,
          coordinateFrame,
          ...(s.privacyMode === PRIVACY_MODE_STANDARD
            ? { packageUrl: `/v1/judge/submissions/${s.submissionId}/package` }
            : {}),
        };
      })
      .sort((a, b) => {
        const ta = Number.isFinite(Number(a.qualifierTimeMs)) ? Number(a.qualifierTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.qualifierTimeMs)) ? Number(b.qualifierTimeMs) : Infinity;
        if (ta !== tb) return ta - tb;
        return String(a.activatedAt || "").localeCompare(String(b.activatedAt || ""));
      });
    return jsonResponse({
      ok: true,
      schema: BATTLE_POOL_SCHEMA,
      phase: seasonPhase,
      board,
      updatedAt: poolDoc.updatedAt,
      maxSlots: MAX_ACTIVE_BATTLE_POOL,
      totalPoolSlots: rosterStatus.allSlots.length,
      reserveCount: rosterStatus.reserveSlots.length,
      completedBatchesCount: rosterStatus.completedBatchesCount,
      pendingNewModelsCount: rosterStatus.pendingNewModelsCount,
      confidentialModelsCount: rosterStatus.confidentialModelsCount,
      hasConfidentialModels: rosterStatus.hasConfidentialModels,
      requiresConfidentialTee: rosterStatus.requiresConfidentialTee,
      requiredChannel: rosterStatus.requiredChannel,
      shouldRunBattle: rosterStatus.shouldRunBattle,
      skipReason: rosterStatus.skipReason,
      rosterDigest: rosterStatus.rosterDigest,
      lastRacedRosterDigest: rosterStatus.lastRacedRosterDigest,
      count: entries.length,
      entries,
    });
  }

  // 10b-2. Judge Runner — Out-of-band multi-car daily battle `.ksvx` (+ optional `.ksv`) staging (`X-122`)
  const judgeBattleReplaysMatch = pathname.match(/^\/v1\/judge\/battle-replays\/([^/]+)$/);
  if (req.method === "POST" && judgeBattleReplaysMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store && (!getPrimaryD1(env) || !mediaR2)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle replays cannot be staged during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(judgeBattleReplaysMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    return handleJudgeBattleReplayUpload({
      req,
      env,
      ctx,
      store,
      mediaR2,
      board,
      privacyMode: PRIVACY_MODE_STANDARD,
      nowMs,
    });
  }

  // 10c. Judge Runner — Publish 8-car battle Plackett-Luce / Elo ratings & recompute 6 adaptive tiers
  const judgeBattleResultsMatch = pathname.match(/^\/v1\/judge\/battle-results\/([^/]+)$/);
  if (req.method === "POST" && judgeBattleResultsMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    if (!store && !getPrimaryD1(env)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle ratings cannot be published during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(judgeBattleResultsMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Battle results payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    return publishBattleLeaderboardResults({
      store,
      env,
      ctx,
      seasonPhase,
      board,
      body,
      nowMs,
      defaultRunnerId: "standard-runner",
    });
  }

  // 11. Judge Runner — Publish standard evaluation result & recompute leaderboard rankings + 6 adaptive tiers
  const judgeResultMatch = pathname.match(/^\/v1\/judge\/submissions\/([^/]+)\/result$/);
  if (req.method === "POST" && judgeResultMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(judgeResultMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      if (!primaryDb && store) {
        await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_STANDARD_KEY);
      }
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_STANDARD || meta.payloadKind !== "standard_zip") {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_PACKAGE_FORBIDDEN",
          error: "Standard judge result endpoint refuses confidential ciphertext submissions",
        },
        403
      );
    }
    if (meta.status === "scored" || meta.status === "failed") {
      if (!primaryDb && store) {
        await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_STANDARD_KEY);
      }
      return jsonResponse(
        {
          ok: false,
          code: "SUBMISSION_ALREADY_FINALIZED",
          error: `Submission ${submissionId} is already finalized with status "${meta.status}"`,
        },
        409
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Result payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || typeof body.passed !== "boolean") {
      return jsonResponse({ ok: false, code: "INVALID_RESULT", error: "Boolean field `passed` is required" }, 400);
    }
    return finalizeJudgeSubmissionResult({
      store,
      env,
      ctx,
      fetchImpl,
      meta,
      submissionId,
      body,
      nowMs,
      seasonPhase,
      queueKey: JUDGE_QUEUE_STANDARD_KEY,
      defaultRunnerId: "standard-runner",
      requireRunnerIdOnRunningLease: false,
    });
  }

  // 11a. Confidential Judge Runner (AMD SEV-SNP CVM) — Claim next confidential ciphertext job
  //      Strictly isolated auth (`CONFIDENTIAL_JUDGE_SECRET`) and dedicated queue (`judge_queue:confidential`).
  if (req.method === "POST" && pathname === "/v1/judge/confidential/claim") {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store && !getPrimaryD1(env)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Confidential claim body exceeds 16 KiB" }, 413);
    }
    if (bounded.text.trim()) {
      try {
        const parsed = JSON.parse(bounded.text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Claim body must be a JSON object" }, 400);
        }
        body = parsed;
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid claim JSON body" }, 400);
      }
    }
    const runnerId =
      String(body.runnerId || "confidential-sev-snp-runner").trim().slice(0, 64) ||
      "confidential-sev-snp-runner";
    const reqLease = Number(body.leaseMs);
    const leaseMs = Number.isFinite(reqLease)
      ? Math.max(MIN_JUDGE_LEASE_MS, Math.min(MAX_JUDGE_LEASE_MS, Math.trunc(reqLease)))
      : DEFAULT_JUDGE_LEASE_MS;
    const boardFilter = Array.isArray(body.boards) && body.boards.length > 0
      ? new Set(body.boards.map((b) => normalizeBoardId(b)).filter(Boolean))
      : null;

    const claimRes = await claimNextJudgeQueueJob({
      store,
      env,
      ctx,
      queueKey: JUDGE_QUEUE_CONFIDENTIAL_KEY,
      expectedPrivacyMode: PRIVACY_MODE_CONFIDENTIAL,
      expectedPayloadKind: "tee_ciphertext",
      runnerId,
      leaseMs,
      boardFilter,
      nowMs,
      seasonPhase,
      buildJob: (meta, updatedEntry, leaseExpiresAt, phase) => ({
        submissionId: meta.submissionId,
        blobId: meta.blobId || meta.submissionId,
        board: meta.board,
        trackId: meta.trackId || (meta.board === "single_tt" ? DEFAULT_SINGLE_TT_TRACK : null),
        team: meta.team,
        phase: meta.phase || phase,
        kartId: meta.kartId || null,
        ...(meta.driverId ? { driverId: meta.driverId } : {}),
        ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
        engineId: meta.engineId || "rekart_phys",
        coordinateFrame: resolveSubmissionCoordinateFrame(meta),
        storageBackend: meta.storageBackend || "kv-json",
        partCount: Number(meta.partCount) || 1,
        ciphertextBytes: meta.ciphertextBytes,
        ciphertextSha256: meta.ciphertextSha256,
        measurementSha256: String(meta.measurementSha256 || ""),
        launchMeasurementSha384: meta.launchMeasurementSha384 ? String(meta.launchMeasurementSha384) : null,
        attempts: updatedEntry.attempts,
        leaseExpiresAt,
        envelopeUrl: `/v1/judge/confidential/submissions/${meta.submissionId}/envelope`,
        replaysUrl: `/v1/judge/confidential/submissions/${meta.submissionId}/replays`,
        resultUrl: `/v1/judge/confidential/submissions/${meta.submissionId}/result`,
      }),
    });
    return jsonResponse(claimRes);
  }

  // 11b. Confidential Judge Runner — Stream/download encrypted ciphertext envelope (ALL 3 backends: kv-json, kv-binary, r2)
  //      Refuses standard plaintext submissions (403 STANDARD_PACKAGE_FORBIDDEN).
  const confEnvMatch = pathname.match(/^\/v1\/judge\/confidential\/submissions\/([^/]+)\/envelope$/);
  if (req.method === "GET" && confEnvMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(confEnvMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL || meta.payloadKind !== "tee_ciphertext") {
      return jsonResponse(
        {
          ok: false,
          code: "STANDARD_PACKAGE_FORBIDDEN",
          error: "Confidential judge envelope endpoint refuses standard plaintext submissions",
        },
        403
      );
    }

    const blobId = meta.blobId || submissionId;
    const backend = meta.storageBackend || "kv-json";

    if (backend === "kv-json") {
      if (!store) {
        return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "KV storage unavailable" }, 503);
      }
      const rawEnvelope = await store.get(`cipher:${blobId}:0`);
      if (!rawEnvelope) {
        return jsonResponse({ ok: false, code: "ENVELOPE_BLOB_MISSING", error: "KV ciphertext envelope missing" }, 404);
      }
      return new Response(rawEnvelope, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "X-Storage-Backend": "kv-json",
          "X-Ciphertext-Sha256": String(meta.ciphertextSha256 || ""),
          "X-Submission-Id": submissionId,
          "X-Blob-Id": blobId,
        }),
      });
    }

    // Binary streaming path (`kv-binary` & `r2`): attach cryptographic header in `X-Envelope-Header-Base64`
    // and stream raw ciphertext bytes as `application/octet-stream` (zero Worker RAM blowup up to 64 MiB!).
    let hdrRaw = null;
    if (primaryDb) {
      const blobSummary = await getBlobRefSummaryD1(primaryDb, blobId);
      hdrRaw = blobSummary ? blobSummary.envelopeHeaderJson : null;
    }
    if (!hdrRaw && store && resolveD1Mode(env) !== "d1_only") {
      hdrRaw = await store.get(`cipher_hdr:${blobId}`);
    }
    if (!hdrRaw) {
      return jsonResponse({ ok: false, code: "ENVELOPE_HEADER_MISSING", error: "KV ciphertext envelope header missing" }, 404);
    }
    const binHeaders = corsHeaders({
      "Content-Type": "application/octet-stream",
      "X-Storage-Backend": backend,
      "X-Envelope-Header-Base64": bytesToBase64(textEncoder.encode(hdrRaw)),
      "X-Ciphertext-Sha256": String(meta.ciphertextSha256 || ""),
      "X-Submission-Id": submissionId,
      "X-Blob-Id": blobId,
    });
    if (Number.isFinite(Number(meta.ciphertextBytes)) && Number(meta.ciphertextBytes) > 0) {
      binHeaders["Content-Length"] = String(Math.trunc(Number(meta.ciphertextBytes)));
    }

    if (backend === "r2") {
      if (!r2Bucket || !meta.r2Key) {
        return jsonResponse({ ok: false, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 unavailable" }, 503);
      }
      const obj = await r2Bucket.get(meta.r2Key);
      if (!obj || !obj.body) {
        return jsonResponse({ ok: false, code: "ENVELOPE_BLOB_MISSING", error: "R2 ciphertext object missing" }, 404);
      }
      return new Response(obj.body, { status: 200, headers: binHeaders });
    }

    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Legacy KV storage unavailable" }, 503);
    }
    const partCount = Math.max(1, Number(meta.partCount) || 1);
    const firstChunk = await store.get(`cipher_bin:${blobId}:0`, "arrayBuffer");
    if (!firstChunk) {
      return jsonResponse({ ok: false, code: "ENVELOPE_BLOB_MISSING", error: "KV ciphertext chunk 0 missing" }, 404);
    }
    if (partCount === 1) {
      return new Response(firstChunk, { status: 200, headers: binHeaders });
    }
    const stream = createKvMultiPartStream(store, blobId, partCount, firstChunk, "cipher_bin");
    return new Response(stream, { status: 200, headers: binHeaders });
  }

  // 11c. Confidential Judge Runner — Publish confidential evaluation result into shared leaderboard & battle pool
  //      Refuses standard submissions (403 STANDARD_PACKAGE_FORBIDDEN), enforces lease ownership & < 50 KV ops.
  const confResultMatch = pathname.match(/^\/v1\/judge\/confidential\/submissions\/([^/]+)\/result$/);
  if (req.method === "POST" && confResultMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(confResultMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      if (!primaryDb && store) {
        await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_CONFIDENTIAL_KEY);
      }
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL || meta.payloadKind !== "tee_ciphertext") {
      return jsonResponse(
        {
          ok: false,
          code: "STANDARD_PACKAGE_FORBIDDEN",
          error: "Confidential judge result endpoint refuses standard plaintext submissions",
        },
        403
      );
    }
    if (meta.status === "scored" || meta.status === "failed") {
      if (!primaryDb && store) {
        await removeSubmissionFromJudgeQueue(store, submissionId, JUDGE_QUEUE_CONFIDENTIAL_KEY);
      }
      return jsonResponse(
        {
          ok: false,
          code: "SUBMISSION_ALREADY_FINALIZED",
          error: `Submission ${submissionId} is already finalized with status "${meta.status}"`,
        },
        409
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Result payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || typeof body.passed !== "boolean") {
      return jsonResponse({ ok: false, code: "INVALID_RESULT", error: "Boolean field `passed` is required" }, 400);
    }
    return finalizeJudgeSubmissionResult({
      store,
      env,
      ctx,
      fetchImpl,
      meta,
      submissionId,
      body,
      nowMs,
      seasonPhase,
      queueKey: JUDGE_QUEUE_CONFIDENTIAL_KEY,
      defaultRunnerId: "confidential-sev-snp-runner",
      requireRunnerIdOnRunningLease: true,
    });
  }

  // 11c-2. Confidential Judge Runner — Read active 8-car battle roster for daily 20:00 UTC+8 TEE batch
  const confBattlePoolMatch = pathname.match(/^\/v1\/judge\/confidential\/battle-pool\/([^/]+)$/);
  if (req.method === "GET" && confBattlePoolMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawBoard = safeDecodePathParam(confBattlePoolMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const [poolDoc, boardLbDoc] = primaryDb
      ? await Promise.all([
          loadBattlePoolDocD1(primaryDb, seasonPhase, board),
          loadLeaderboardDocD1(primaryDb, seasonPhase, board, null),
        ])
      : await Promise.all([
          loadBattlePoolDoc(store, seasonPhase, board),
          kvReadJson(store, leaderboardStorageKey(seasonPhase, board, null)),
        ]);
    const rosterStatus = await computeBattleRosterStatus(poolDoc, boardLbDoc);
    const rawSlots = rosterStatus.activeSlots;
    const confMetaBySubId = new Map();
    const missingMetaSlots = rawSlots.filter(
      (s) =>
        (s.privacyMode === PRIVACY_MODE_CONFIDENTIAL && !s.ciphertextSha256) ||
        (s.coordinateFrame !== "native" && s.coordinateFrame !== "web-mirrored")
    );
    if (missingMetaSlots.length > 0) {
      const loadedMetas = await Promise.all(
        missingMetaSlots.slice(0, MAX_ACTIVE_BATTLE_POOL).map(async (s) => {
          const meta = primaryDb
            ? await loadSubmissionMetaD1(primaryDb, s.submissionId)
            : store
              ? await kvReadJson(store, `meta:${s.submissionId}`)
              : null;
          return [s.submissionId, meta];
        })
      );
      for (const [subId, meta] of loadedMetas) {
        if (meta && typeof meta === "object") confMetaBySubId.set(subId, meta);
      }
    }
    const entries = rawSlots
      .map((s) => {
        const meta = confMetaBySubId.get(s.submissionId) || null;
        const coordinateFrame =
          s.coordinateFrame === "native" || s.coordinateFrame === "web-mirrored"
            ? s.coordinateFrame
            : resolveSubmissionCoordinateFrame(meta || { receivedAt: s.activatedAt || "" });
        if (s.privacyMode === PRIVACY_MODE_CONFIDENTIAL) {
          const ciphertextSha256 = s.ciphertextSha256 || (meta && meta.ciphertextSha256) || null;
          const storageBackend = s.storageBackend || (meta && meta.storageBackend) || null;
          return {
            ...s,
            coordinateFrame,
            ...(ciphertextSha256 ? { ciphertextSha256 } : {}),
            ...(storageBackend ? { storageBackend } : {}),
            envelopeUrl: `/v1/judge/confidential/submissions/${s.submissionId}/envelope`,
          };
        }
        return {
          ...s,
          coordinateFrame,
          packageUrl: `/v1/judge/submissions/${s.submissionId}/package`,
        };
      })
      .sort((a, b) => {
        const ta = Number.isFinite(Number(a.qualifierTimeMs)) ? Number(a.qualifierTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.qualifierTimeMs)) ? Number(b.qualifierTimeMs) : Infinity;
        if (ta !== tb) return ta - tb;
        return String(a.activatedAt || "").localeCompare(String(b.activatedAt || ""));
      });
    return jsonResponse({
      ok: true,
      schema: BATTLE_POOL_SCHEMA,
      phase: seasonPhase,
      board,
      updatedAt: poolDoc.updatedAt,
      maxSlots: MAX_ACTIVE_BATTLE_POOL,
      totalPoolSlots: rosterStatus.allSlots.length,
      reserveCount: rosterStatus.reserveSlots.length,
      completedBatchesCount: rosterStatus.completedBatchesCount,
      pendingNewModelsCount: rosterStatus.pendingNewModelsCount,
      confidentialModelsCount: rosterStatus.confidentialModelsCount,
      hasConfidentialModels: rosterStatus.hasConfidentialModels,
      requiresConfidentialTee: rosterStatus.requiresConfidentialTee,
      requiredChannel: rosterStatus.requiredChannel,
      shouldRunBattle: rosterStatus.shouldRunBattle,
      skipReason: rosterStatus.skipReason,
      rosterDigest: rosterStatus.rosterDigest,
      lastRacedRosterDigest: rosterStatus.lastRacedRosterDigest,
      count: entries.length,
      entries,
    });
  }

  // 11c-2b. Confidential Judge Runner — Out-of-band multi-car daily battle `.ksvx` (+ optional `.ksv`) staging (`X-122`)
  const confBattleReplaysMatch = pathname.match(/^\/v1\/judge\/confidential\/battle-replays\/([^/]+)$/);
  if (req.method === "POST" && confBattleReplaysMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store && (!getPrimaryD1(env) || !mediaR2)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle replays cannot be staged during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(confBattleReplaysMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    return handleJudgeBattleReplayUpload({
      req,
      env,
      ctx,
      store,
      mediaR2,
      board,
      privacyMode: PRIVACY_MODE_CONFIDENTIAL,
      nowMs,
    });
  }

  // 11c-3. Confidential Judge Runner — Publish 8-car battle Plackett-Luce / Elo ratings & recompute 6 adaptive tiers
  const confBattleResultsMatch = pathname.match(/^\/v1\/judge\/confidential\/battle-results\/([^/]+)$/);
  if (req.method === "POST" && confBattleResultsMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    if (!store && !getPrimaryD1(env)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: "Battle boards open in Stage 1; battle ratings cannot be published during Stage 0 warmup.",
        },
        503
      );
    }
    const rawBoard = safeDecodePathParam(confBattleResultsMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const bounded = await readBoundedTextBody(req, 256 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Battle results payload exceeds 256 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    return publishBattleLeaderboardResults({
      store,
      env,
      ctx,
      seasonPhase,
      board,
      body,
      nowMs,
      defaultRunnerId: "confidential-sev-snp-runner",
    });
  }

  // 11d. Confidential Judge Runner — Publish active verified AMD SEV-SNP hardware attestation snapshot into KV
  if (req.method === "POST" && pathname === "/v1/judge/confidential/attestation/publish") {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 128 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Attestation publish payload exceeds 128 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ ok: false, code: "INVALID_ATTESTATION", error: "Attestation body must be a JSON object" }, 400);
    }
    const platform = String(body.platform || "").trim();
    if (!SUPPORTED_TEE_PLATFORMS.includes(platform)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_PLATFORM",
          error: `platform must be one of ${SUPPORTED_TEE_PLATFORMS.join(", ")}`,
        },
        400
      );
    }
    const measurementSha256 = String(body.measurementSha256 || "").trim().toLowerCase();
    if (!HEX_64_RX.test(measurementSha256)) {
      return jsonResponse(
        { ok: false, code: "INVALID_MEASUREMENT", error: "measurementSha256 must be a 64-character lowercase hex SHA-256 digest" },
        400
      );
    }
    const rawLaunch384 = String(body.launchMeasurementSha384 || body.measurementSha384 || "").trim().toLowerCase();
    if (rawLaunch384 && !HEX_96_RX.test(rawLaunch384)) {
      return jsonResponse(
        { ok: false, code: "INVALID_LAUNCH_MEASUREMENT", error: "launchMeasurementSha384 must be a 96-character lowercase hex SHA-384 digest" },
        400
      );
    }
    if (body.policyFlags && (typeof body.policyFlags !== "object" || body.policyFlags.debugDisabled !== true)) {
      return jsonResponse(
        { ok: false, code: "DEBUG_ENABLED", error: "AMD SEV-SNP policyFlags.debugDisabled MUST be true" },
        400
      );
    }
    const keyCheck = await validateRsaSpkiPem(body.publicKeyPem || body.pkTeePem || "");
    if (!keyCheck.ok) {
      return jsonResponse({ ok: false, code: "INVALID_PUBLIC_KEY", error: keyCheck.error }, 400);
    }
    const rawRep =
      body.snpReportBase64 !== undefined && body.snpReportBase64 !== null
        ? String(body.snpReportBase64).trim()
        : "";
    const rawCsJwt =
      body.confidentialSpaceJwt !== undefined && body.confidentialSpaceJwt !== null
        ? String(body.confidentialSpaceJwt).trim()
        : "";

    if (!rawRep && !rawCsJwt) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_SNP_REPORT",
          error:
            "Hardware evidence required: provide raw AMD SEV-SNP snpReportBase64 (>= 1184 bytes) and/or Google Confidential Space confidentialSpaceJwt",
        },
        400
      );
    }

    let parsedSnp = null;
    let snpReportBase64 = null;
    let effectiveLaunch384 = rawLaunch384 || null;
    if (rawRep) {
      if (rawRep.length > 16 * 1024) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_SNP_REPORT",
            error: "Valid AMD SEV-SNP snpReportBase64 (>= 1184 raw bytes, <= 16 KiB base64) is required",
          },
          400
        );
      }
      let repBytes;
      try {
        repBytes = base64ToBytes(rawRep);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_SNP_REPORT", error: "snpReportBase64 is not valid base64" }, 400);
      }
      parsedSnp = parseRawSnpReportBytes(repBytes);
      if (!parsedSnp.ok) {
        return jsonResponse({ ok: false, code: parsedSnp.code, error: parsedSnp.error }, 400);
      }
      if (rawLaunch384 && !constantTimeHexEqual(rawLaunch384, parsedSnp.launchMeasurementSha384)) {
        return jsonResponse(
          {
            ok: false,
            code: "SNP_MEASUREMENT_MISMATCH",
            error: "Declared launchMeasurementSha384 does not match raw AMD SEV-SNP report bytes 144..192",
          },
          400
        );
      }
      effectiveLaunch384 = rawLaunch384 || parsedSnp.launchMeasurementSha384;
      snpReportBase64 = rawRep;
    }

    let verifiedCs = null;
    let confidentialSpaceJwt = null;
    if (rawCsJwt) {
      verifiedCs = await verifyConfidentialSpaceJwt({
        jwt: rawCsJwt,
        expectedMeasurementSha256: measurementSha256,
        env,
        nowMs,
      });
      if (!verifiedCs.ok) {
        return jsonResponse({ ok: false, code: verifiedCs.code, error: verifiedCs.error }, 400);
      }
      if (verifiedCs.platform !== platform) {
        return jsonResponse(
          {
            ok: false,
            code: "PLATFORM_HWMODEL_MISMATCH",
            error: `Declared platform "${platform}" does not match Confidential Space hardware "${verifiedCs.claims.hwmodel}" (${verifiedCs.platform})`,
          },
          400
        );
      }
      confidentialSpaceJwt = rawCsJwt;
    }

    const effectivePolicyFlags = parsedSnp
      ? {
          ...parsedSnp.policyFlags,
          ...(verifiedCs ? { secboot: true, hwmodel: verifiedCs.claims.hwmodel } : {}),
        }
      : verifiedCs.policyFlags;
    const effectiveSource =
      snpReportBase64 && confidentialSpaceJwt
        ? "kv_sev_snp_and_confidential_space_live"
        : confidentialSpaceJwt
          ? "kv_gcp_confidential_space_live"
          : "kv_sev_snp_live";
    let vcekCertChainPem = null;
    if (body.vcekCertChainPem !== undefined && body.vcekCertChainPem !== null && body.vcekCertChainPem !== "") {
      const cleanCert = normalizePem(body.vcekCertChainPem);
      if (cleanCert.length > 32 * 1024 || !cleanCert.includes("-----BEGIN CERTIFICATE-----")) {
        return jsonResponse(
          { ok: false, code: "INVALID_VCEK_CERT_CHAIN", error: "vcekCertChainPem must be a valid PEM certificate chain (<= 32 KiB)" },
          400
        );
      }
      vcekCertChainPem = cleanCert;
    }
    let keyAttestation = null;
    if (body.keyAttestation !== undefined && body.keyAttestation !== null) {
      if (typeof body.keyAttestation !== "object" || Array.isArray(body.keyAttestation)) {
        return jsonResponse(
          { ok: false, code: "INVALID_KEY_ATTESTATION", error: "keyAttestation must be a JSON object" },
          400
        );
      }
      if (JSON.stringify(body.keyAttestation).length > 16 * 1024) {
        return jsonResponse(
          { ok: false, code: "INVALID_KEY_ATTESTATION", error: "keyAttestation exceeds 16 KiB" },
          400
        );
      }
      keyAttestation = body.keyAttestation;
    }
    const publishedAtRaw = body.publishedAt ? String(body.publishedAt).trim() : new Date(nowMs).toISOString();
    if (!Number.isFinite(Date.parse(publishedAtRaw))) {
      return jsonResponse({ ok: false, code: "INVALID_TIMESTAMP", error: "publishedAt must be a valid ISO-8601 timestamp" }, 400);
    }

    const pkTeeSha256 = await sha256Hex(keyCheck.pem);
    const snapshot = {
      platform,
      attestationSource: effectiveSource,
      measurementSha256,
      ...(effectiveLaunch384 ? { launchMeasurementSha384: effectiveLaunch384 } : {}),
      publicKeyPem: keyCheck.pem,
      pkTeeSha256,
      modulusLength: keyCheck.modulusLength,
      tcbVersion: String(body.tcbVersion || env.TEE_TCB_VERSION || "1.55.0").trim().slice(0, 64),
      policyFlags: effectivePolicyFlags,
      ...(snpReportBase64 ? { snpReportBase64 } : {}),
      ...(confidentialSpaceJwt ? { confidentialSpaceJwt } : {}),
      ...(verifiedCs ? { confidentialSpaceClaims: verifiedCs.claims } : {}),
      vcekCertChainPem,
      keyAttestation,
      ...(body.seasonId ? { seasonId: String(body.seasonId).trim().slice(0, 64) } : {}),
      ...(body.keyMode ? { keyMode: String(body.keyMode).trim().slice(0, 64) } : {}),
      publishedAt: publishedAtRaw,
    };

    if (primaryDb) {
      await putEphemeralLockD1(primaryDb, {
        lockKey: CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
        payload: snapshot,
        expiresAtMs: NON_EXPIRING_LOCK_MS,
        nowMs,
      });
      await scheduleKvFallbackMirror(env, ctx, (kv) =>
        kv.put(CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, JSON.stringify(snapshot))
      );
    } else {
      await store.put(CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, JSON.stringify(snapshot));
      await scheduleD1ShadowSync(env, ctx, (db) =>
        putEphemeralLockD1(db, {
          lockKey: CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
          payload: snapshot,
          expiresAtMs: NON_EXPIRING_LOCK_MS,
          nowMs,
        })
      );
    }
    return jsonResponse({
      ok: true,
      key: CONFIDENTIAL_ACTIVE_ATTESTATION_KEY,
      attestation: snapshot,
    });
  }

  // 12. Admin / Judge — Idempotent Seed of Pre-Registered Teams (preserves existing real owners)
  if (req.method === "POST" && pathname === "/v1/admin/teams/seed") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const bounded = await readBoundedTextBody(req, 64 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Seed body exceeds 64 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    const replaceSeeded = Boolean(body && body.replaceSeeded === true);
    const minEntries = replaceSeeded ? 0 : 1;
    if (!body || !Array.isArray(body.teams) || body.teams.length < minEntries || body.teams.length > 100) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_SEED_PAYLOAD",
          error: "Provide `teams` array with 1..100 entries (or 0..100 when replaceSeeded=true)",
        },
        400
      );
    }

    const normalizedEntries = [];
    for (const rawEntry of body.teams) {
      const slug = String(typeof rawEntry === "string" ? rawEntry : (rawEntry && rawEntry.teamSlug) || "").trim();
      if (!isValidTeamSlug(slug)) {
        return jsonResponse(
          { ok: false, code: "INVALID_TEAM_SLUG", error: `Invalid teamSlug "${slug}" in seed payload` },
          400
        );
      }
      const regAt =
        rawEntry && typeof rawEntry === "object" && rawEntry.registeredAt
          ? String(rawEntry.registeredAt)
          : new Date(nowMs).toISOString();
      const bio =
        rawEntry && typeof rawEntry === "object" && rawEntry.bio
          ? String(rawEntry.bio).trim().slice(0, 140)
          : "";
      normalizedEntries.push({ slug, lower: slug.toLowerCase(), regAt, bio });
    }

    if (primaryDb) {
      const seedSummary = await seedTeamsAtomicD1(primaryDb, normalizedEntries, {
        replaceSeeded,
        nowMs,
      });
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        const fullReg = await loadTeamsRegistryD1(primaryDb, nowMs);
        await kv.put(TEAMS_REGISTRY_KV_KEY, JSON.stringify(fullReg));
      });
      return jsonResponse({ ok: true, ...seedSummary });
    }

    const registry = await loadTeamsRegistryKv(store, nowMs);
    const isSeededTeamRecord = (t) =>
      Boolean(t && (t.seeded === true || String(t.ownerHash || "") === "00000000000000000000000000000000"));
    const removed = [];
    if (replaceSeeded) {
      const realTeams = [];
      for (const existing of registry.teams) {
        if (isSeededTeamRecord(existing)) {
          if (existing && existing.teamSlug) removed.push(existing.teamSlug);
        } else if (existing) {
          realTeams.push(existing);
        }
      }
      registry.teams = realTeams;
    }

    const existingLower = new Set(registry.teams.map((t) => String((t && t.teamSlug) || "").toLowerCase()));
    const added = [];
    const skipped = [];

    for (const entry of normalizedEntries) {
      if (existingLower.has(entry.lower)) {
        skipped.push(entry.slug);
        continue;
      }
      existingLower.add(entry.lower);
      registry.teams.push({
        teamSlug: entry.slug,
        bio: entry.bio,
        status: "registered",
        registeredAt: entry.regAt,
        updatedAt: entry.regAt,
        ownerHash: "00000000000000000000000000000000",
        seeded: true,
      });
      added.push(entry.slug);
    }

    registry.updatedAt = new Date(nowMs).toISOString();
    await store.put(TEAMS_REGISTRY_KV_KEY, JSON.stringify(registry));
    await scheduleD1ShadowSync(env, ctx, async (db) => {
      if (replaceSeeded) {
        await db.prepare("DELETE FROM teams WHERE seeded = 1;").run();
      }
      await syncTeamsListD1(db, registry.teams, nowMs);
    });

    return jsonResponse({
      ok: true,
      replaceSeeded,
      addedCount: added.length,
      skippedCount: skipped.length,
      removedCount: removed.length,
      totalCount: registry.teams.length,
      added,
      skipped,
      removed,
    });
  }

  // 13. Admin / Judge — Drain Pending Notification Outbox Now (same path as Cron `scheduled()`)
  if (req.method === "POST" && pathname === "/v1/admin/notifications/flush") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (primaryDb) {
      const summary = await flushHighlightNotificationsD1({
        db: primaryDb,
        env,
        fetchImpl,
        nowMs,
        phase: seasonPhase,
        maxPerRun: 10,
      });
      await scheduleKvFallbackMirror(env, ctx, (kv) =>
        syncD1ToKvFallback(primaryDb, kv, { seasonPhase, nowMs })
      );
      return jsonResponse(summary);
    }
    const summary = await flushHighlightNotifications({
      store,
      env,
      fetchImpl,
      nowMs,
      phase: seasonPhase,
      maxPerRun: 10,
    });
    await scheduleD1ShadowSync(env, ctx, (db) =>
      syncHighlightsDocOutboxD1(db, store, seasonPhase, env, nowMs)
    );
    return jsonResponse(summary);
  }

  // 13-reconcile. Admin / Judge — Idempotently Backfill Missing Settled Battle Highlights & Drain Outbox
  if (req.method === "POST" && pathname === "/v1/admin/notifications/reconcile-battle") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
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
    const boardFilter =
      body && typeof body.board === "string" && body.board.trim() ? normalizeBoardId(body.board) : null;
    if (body && body.board !== undefined && body.board !== null && (!boardFilter || !BATTLE_BOARD_IDS.has(boardFilter))) {
      return jsonResponse({ ok: false, code: "INVALID_BOARD", error: "board must be a valid battle_* board" }, 400);
    }
    const reconcileSummary = await reconcileMissingBattleHighlights({
      env,
      ctx,
      store,
      seasonPhase,
      boardFilter,
      nowMs,
    });
    let flushSummary = null;
    if (!body || body.flush !== false) {
      flushSummary = primaryDb
        ? await flushHighlightNotificationsD1({
            db: primaryDb,
            env,
            fetchImpl,
            nowMs,
            phase: seasonPhase,
            maxPerRun: 10,
          })
        : await flushHighlightNotifications({
            store,
            env,
            fetchImpl,
            nowMs,
            phase: seasonPhase,
            maxPerRun: 10,
          });
      if (primaryDb) {
        await scheduleKvFallbackMirror(env, ctx, (kv) =>
          syncD1ToKvFallback(primaryDb, kv, { seasonPhase, nowMs })
        );
      } else {
        await scheduleD1ShadowSync(env, ctx, (db) =>
          syncHighlightsDocOutboxD1(db, store, seasonPhase, env, nowMs)
        );
      }
    }
    return jsonResponse({
      ...reconcileSummary,
      ...(flushSummary ? { flush: flushSummary } : {}),
    });
  }

  // 13-reconcile-single. Admin / Judge — Idempotently Backfill Missing Single-Track Highlights & Drain Outbox
  if (req.method === "POST" && pathname === "/v1/admin/notifications/reconcile-single-tt") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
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
    let trackIds = null;
    if (body && body.trackIds !== undefined && body.trackIds !== null) {
      if (!Array.isArray(body.trackIds) || body.trackIds.length > 200) {
        return jsonResponse({ ok: false, code: "INVALID_TRACK_IDS", error: "trackIds must be an array of <= 200 track IDs" }, 400);
      }
      trackIds = [];
      for (const rawTid of body.trackIds) {
        const cleanTid = String(rawTid || "").trim();
        if (!TRACK_ID_RX.test(cleanTid) || cleanTid.includes("..")) {
          return jsonResponse({ ok: false, code: "INVALID_TRACK_ID", error: `Invalid trackId "${cleanTid}"` }, 400);
        }
        trackIds.push(cleanTid);
      }
    }
    const reconcileSummary = await reconcileMissingSingleTrackHighlights({
      env,
      ctx,
      store,
      seasonPhase,
      trackIds,
      nowMs,
    });
    let flushSummary = null;
    if (!body || body.flush !== false) {
      flushSummary = primaryDb
        ? await flushHighlightNotificationsD1({
            db: primaryDb,
            env,
            fetchImpl,
            nowMs,
            phase: seasonPhase,
            maxPerRun: 10,
          })
        : await flushHighlightNotifications({
            store,
            env,
            fetchImpl,
            nowMs,
            phase: seasonPhase,
            maxPerRun: 10,
          });
      if (primaryDb) {
        await scheduleKvFallbackMirror(env, ctx, (kv) =>
          syncD1ToKvFallback(primaryDb, kv, { seasonPhase, nowMs })
        );
      } else {
        await scheduleD1ShadowSync(env, ctx, (db) =>
          syncHighlightsDocOutboxD1(db, store, seasonPhase, env, nowMs)
        );
      }
    }
    return jsonResponse({
      ...reconcileSummary,
      ...(flushSummary ? { flush: flushSummary } : {}),
    });
  }

  // 13a. Admin / Judge — Send a Single Trilingual Connectivity Test Card to Discord Webhook
  if (req.method === "POST" && pathname === "/v1/admin/notifications/test") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const webhookUrl = String(env.DISCORD_WEBHOOK_URL || "").trim();
    if (!isValidDiscordWebhookUrl(webhookUrl)) {
      return jsonResponse(
        {
          ok: false,
          code: "DISCORD_WEBHOOK_NOT_CONFIGURED",
          error: "Configure a valid HTTPS Discord webhook URL via `wrangler secret put DISCORD_WEBHOOK_URL`",
        },
        503
      );
    }
    const payload = buildDiscordTestPayload({
      phase: seasonPhase,
      portalBaseUrl: env.PORTAL_BASE_URL || "https://arena.rekart.racing",
      nowMs,
    });
    try {
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const bodyTxt = await res.text().catch(() => "");
        return jsonResponse(
          {
            ok: false,
            code: "DISCORD_DELIVERY_FAILED",
            status: res.status,
            error: bodyTxt.slice(0, 200) || `Discord webhook returned HTTP ${res.status}`,
          },
          502
        );
      }
      return jsonResponse({
        ok: true,
        channel: "discord",
        phase: seasonPhase,
        status: res.status,
      });
    } catch (err) {
      return jsonResponse(
        {
          ok: false,
          code: "DISCORD_DELIVERY_ERROR",
          error: (err && err.message) || "Discord webhook network error",
        },
        502
      );
    }
  }

  // 13a-2. Admin / Judge — Send a Direct Message (DM) Ops Alert Connectivity Test & Drain Pending Ops DMs
  if (req.method === "POST" && pathname === "/v1/admin/notifications/test-ops-dm") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const cfg = getOpsDiscordDmConfigStatus(env);
    if (!cfg.configured) {
      return jsonResponse(
        {
          ok: false,
          code: "OPS_DISCORD_DM_NOT_CONFIGURED",
          missing: cfg.missing,
          error:
            `Missing ${cfg.missing.join(" & ")}. Configure via: ` +
            "`npx wrangler secret put DISCORD_OPS_BOT_TOKEN` and `npx wrangler secret put DISCORD_OPS_USER_ID`.",
        },
        503
      );
    }
    const primaryDb = getPrimaryD1(env);
    const sendRes = await sendDiscordOpsDirectMessage({
      env,
      db: primaryDb,
      fetchImpl,
      nowMs,
      embed: {
        title: "✅ ReKart Arena 运维主动监控私信已连通",
        description:
          "当出现 **TAS 未完赛/异常**、**选手提交失败**、**Judge 争用/超时**、**回放渲染失败** 或 **原版实机校验不一致** 时，系统将第一时间通过此私信主动推送。",
        color: 0x00c47a,
        timestamp: new Date(nowMs).toISOString(),
        footer: { text: "ReKart Arena Ops Monitor" },
      },
    });
    if (!sendRes.ok) {
      return jsonResponse(
        {
          ok: false,
          code: "OPS_DISCORD_DM_FAILED",
          status: sendRes.status,
          error: sendRes.error || "Failed to send Discord DM",
        },
        502
      );
    }
    const drained = primaryDb
      ? await flushPendingOpsAlertsD1({ db: primaryDb, env, fetchImpl, nowMs, maxPerRun: 10 })
      : null;
    return jsonResponse({
      ok: true,
      channel: "discord_ops_dm",
      userId: cfg.userId,
      dmChannelId: sendRes.channelId,
      messageId: sendRes.messageId,
      ...(drained ? { drained } : {}),
    });
  }

  if (req.method === "POST" && pathname === "/v1/admin/notifications/flush-ops-dm") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    const summary = await flushPendingOpsAlertsD1({
      db: primaryDb,
      env,
      fetchImpl,
      nowMs,
      maxPerRun: 10,
    });
    return jsonResponse({ ok: true, ...summary });
  }

  // 13b. Admin / Judge — Phase 1 Idempotent KV -> D1 Backfill
  if (req.method === "POST" && pathname === "/v1/admin/d1/backfill") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const db = resolveD1Database(env);
    if (!db) {
      return jsonResponse({ ok: false, code: "D1_UNAVAILABLE", error: "ARENA_DB binding is not configured" }, 503);
    }
    const counts = await backfillKvToD1(store, db, { env, seasonPhase, nowMs });
    return jsonResponse({ ok: true, phase: seasonPhase, counts });
  }

  // 13c. Admin / Judge — Phase 1 Live KV vs D1 Structural Parity Audit
  if (req.method === "GET" && pathname === "/v1/admin/d1/parity") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const db = resolveD1Database(env);
    if (!db) {
      return jsonResponse({ ok: false, code: "D1_UNAVAILABLE", error: "ARENA_DB binding is not configured" }, 503);
    }
    const report = await auditKvToD1Parity(store, db, { seasonPhase });
    return jsonResponse(report);
  }

  // 13d. Admin / Judge — Phase 2 On-Demand D1 -> KV Emergency Fallback Snapshot Sync
  if (req.method === "POST" && pathname === "/v1/admin/d1/sync-kv") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    if (!store) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway KV storage unavailable" }, 503);
    }
    const db = resolveD1Database(env);
    if (!db) {
      return jsonResponse({ ok: false, code: "D1_UNAVAILABLE", error: "ARENA_DB binding is not configured" }, 503);
    }
    const counts = await syncD1ToKvFallback(db, store, { seasonPhase, nowMs });
    return jsonResponse({ ok: true, phase: seasonPhase, counts });
  }

  // 13e. Admin / Judge — Phase 3 Legacy KV -> R2 Binary Package & Ciphertext Migration
  if (req.method === "POST" && pathname === "/v1/admin/r2/migrate-kv-blobs") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const db = resolveD1Database(env);
    if (!db) {
      return jsonResponse({ ok: false, code: "D1_UNAVAILABLE", error: "ARENA_DB binding is not configured" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 32 * 1024);
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
      }
    }
    const migRes = await migrateKvBlobsToR2({
      db,
      store,
      r2Bucket,
      mediaR2,
      limit: body && body.limit,
      dryRun: Boolean(body && body.dryRun === true),
      deleteKvSource: Boolean(body && body.deleteKvSource === true),
      includeReplays: body && body.includeReplays !== undefined ? Boolean(body.includeReplays) : true,
      nowMs,
    });
    const { status = 200, ...payload } = migRes;
    return jsonResponse(payload, status);
  }

  // 13f. Admin / Judge — Phase 3 Fail-Safe Legacy KV Key Audit & Cleanup
  if (req.method === "POST" && pathname === "/v1/admin/kv/cleanup") {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const db = resolveD1Database(env);
    if (!db) {
      return jsonResponse({ ok: false, code: "D1_UNAVAILABLE", error: "ARENA_DB binding is not configured" }, 503);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 32 * 1024);
    if (bounded.ok && bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
      }
    }
    const cleanRes = await cleanupLegacyKvKeys({
      db,
      store,
      env,
      categories: body && body.categories,
      dryRun: body && body.dryRun !== undefined ? body.dryRun : true,
      confirm: body && body.confirm,
      force: Boolean(body && body.force === true),
      limit: body && body.limit,
    });
    const { status = 200, ...payload } = cleanRes;
    return jsonResponse(payload, status);
  }

  // 13g. Admin / Judge — Fail-Safe Submission Re-Queue (post-infra-fix re-evaluation; 0 quota cost)
  const adminRequeueMatch = pathname.match(/^\/v1\/admin\/submissions\/([^/]+)\/requeue$/);
  if (req.method === "POST" && adminRequeueMatch) {
    const aAuth = authenticateAdminOrJudgeRequest(req, env);
    if (!aAuth.ok) {
      return jsonResponse({ ok: false, code: aAuth.code, error: aAuth.error }, aAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(adminRequeueMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    let body = {};
    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Requeue payload exceeds 16 KiB" }, 413);
    }
    if (bounded.text.trim()) {
      try {
        body = JSON.parse(bounded.text);
      } catch {
        return jsonResponse({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, 400);
      }
    }
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    const prevStatus = String(meta.status || "");
    if (prevStatus.startsWith("queued")) {
      return jsonResponse({
        ok: true,
        submissionId,
        team: meta.team,
        board: meta.board,
        trackId: meta.trackId || null,
        privacyMode: meta.privacyMode,
        alreadyQueued: true,
        previousStatus: prevStatus,
        status: prevStatus,
      });
    }
    const leaseExp = Number(meta.leaseExpiresAtMs || meta.leaseExpiresAt || 0) || 0;
    if (prevStatus === "running" && leaseExp > nowMs && body?.forceRunning !== true) {
      return jsonResponse(
        {
          ok: false,
          code: "SUBMISSION_CURRENTLY_RUNNING",
          error: `Submission ${submissionId} has an active judge lease until ${new Date(leaseExp).toISOString()}`,
        },
        409
      );
    }
    if (prevStatus === "scored" && body?.allowRescore !== true) {
      return jsonResponse(
        {
          ok: false,
          code: "SUBMISSION_ALREADY_SCORED",
          error: `Submission ${submissionId} is already scored; pass allowRescore: true to authorize re-evaluation`,
        },
        409
      );
    }

    const isConfidential = meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL;
    const blobId = meta.blobId || submissionId;
    const backend = meta.storageBackend || (isConfidential ? "kv-json" : "kv-binary");

    // Enforce single-car confidential measurement pinning invariant (`SECURITY-PROOF.md` §3):
    // single-car `judge_queue:confidential` strictly unwraps ONLY envelopes pinned to the current
    // live TEE image digest, so never allow re-queuing an envelope pinned to a retired digest.
    if (isConfidential) {
      let hdrObj = null;
      if (backend === "kv-json" && store) {
        hdrObj = await kvReadJson(store, `cipher:${blobId}:0`);
      } else {
        let hdrRaw = null;
        if (primaryDb) {
          const blobSummary = await getBlobRefSummaryD1(primaryDb, blobId);
          hdrRaw = blobSummary ? blobSummary.envelopeHeaderJson : null;
        }
        if (!hdrRaw && store && resolveD1Mode(env) !== "d1_only") {
          hdrRaw = await store.get(`cipher_hdr:${blobId}`);
        }
        if (hdrRaw) {
          try {
            hdrObj = JSON.parse(hdrRaw);
          } catch {
            hdrObj = null;
          }
        }
      }
      const pinnedMeas = String(
        (hdrObj &&
          (hdrObj.allowedMeasurementSha256 ||
            hdrObj.measurementSha256 ||
            (hdrObj.aad && (hdrObj.aad.allowedMeasurementSha256 || hdrObj.aad.measurementSha256)))) ||
          meta.allowedMeasurementSha256 ||
          ""
      )
        .trim()
        .toLowerCase();
      let activeMeas = String(reqCtx.expectedMeas256 || "").trim().toLowerCase();
      if (primaryDb) {
        const lockRow = await getEphemeralLockD1(primaryDb, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY, nowMs);
        const pubMeas = String((lockRow && lockRow.payload && lockRow.payload.measurementSha256) || "")
          .trim()
          .toLowerCase();
        if (HEX_64_RX.test(pubMeas)) activeMeas = pubMeas;
      } else if (store) {
        const snap = await kvReadJson(store, CONFIDENTIAL_ACTIVE_ATTESTATION_KEY);
        const pubMeas = String((snap && snap.measurementSha256) || "").trim().toLowerCase();
        if (HEX_64_RX.test(pubMeas)) activeMeas = pubMeas;
      }
      if (HEX_64_RX.test(pinnedMeas) && HEX_64_RX.test(activeMeas) && pinnedMeas !== activeMeas) {
        return jsonResponse(
          {
            ok: false,
            code: "CONFIDENTIAL_MEASUREMENT_PINNED",
            error:
              `Confidential submission ${submissionId} is cryptographically pinned to retired TEE digest ` +
              `${pinnedMeas.slice(0, 12)}... (active TEE digest is ${activeMeas.slice(0, 12)}...); ` +
              `single-car confidential queue strictly refuses retired measurements.`,
            pinnedMeasurementSha256: pinnedMeas,
            activeMeasurementSha256: activeMeas,
          },
          409
        );
      }
    }

    // Fail-closed backing package / ciphertext existence check BEFORE mutating submission state
    if (backend === "r2") {
      if (!r2Bucket || !meta.r2Key) {
        return jsonResponse({ ok: false, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 unavailable" }, 503);
      }
      const existsObj =
        typeof r2Bucket.head === "function"
          ? await r2Bucket.head(meta.r2Key)
          : await r2Bucket.get(meta.r2Key);
      if (!existsObj) {
        return jsonResponse(
          { ok: false, code: "PACKAGE_BLOB_MISSING", error: `Backing R2 object missing for ${submissionId}` },
          409
        );
      }
    } else if (backend === "kv-json") {
      const rawEnv = store ? await store.get(`cipher:${blobId}:0`) : null;
      if (!rawEnv) {
        return jsonResponse(
          { ok: false, code: "PACKAGE_BLOB_MISSING", error: `Backing KV ciphertext missing for ${submissionId}` },
          409
        );
      }
    } else {
      const chunkPrefix = isConfidential ? "cipher_bin" : "pkg_bin";
      const chunk0 = store ? await store.get(`${chunkPrefix}:${blobId}:0`, "arrayBuffer") : null;
      if (!chunk0) {
        return jsonResponse(
          { ok: false, code: "PACKAGE_BLOB_MISSING", error: `Backing KV package chunk missing for ${submissionId}` },
          409
        );
      }
    }

    const nextStatus = isConfidential ? "queued_confidential_batch" : "queued_standard_instant";
    const requeuedAt = new Date(nowMs).toISOString();
    const requeueCount = (Number(meta.requeueCount) || 0) + 1;
    const reason =
      typeof body?.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 160)
        : undefined;
    const {
      evaluation: _omitEval,
      runnerId: _omitRunner,
      claimedBy: _omitClaimedBy,
      claimedAt: _omitClaimedAt,
      leaseExpiresAt: _omitLease,
      leaseExpiresAtMs: _omitLeaseMs,
      ...baseMeta
    } = meta;
    const nextMeta = {
      ...baseMeta,
      status: nextStatus,
      attempts: 0,
      requeuedAt,
      requeueCount,
      ...(reason ? { requeueReason: reason } : {}),
    };
    const metaPutOpts = BATTLE_BOARD_IDS.has(meta.board)
      ? undefined
      : { expirationTtl: RETENTION_TTL_SECONDS };
    const queueKey = isConfidential ? JUDGE_QUEUE_CONFIDENTIAL_KEY : JUDGE_QUEUE_STANDARD_KEY;

    if (primaryDb) {
      await requeueSubmissionD1(primaryDb, submissionId, nextMeta, { nowMs });
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        await removeSubmissionFromJudgeQueue(kv, submissionId, queueKey);
        await kv.put(`meta:${submissionId}`, JSON.stringify(nextMeta), metaPutOpts);
        if (isConfidential) {
          await enqueueConfidentialJudgeJob(kv, nextMeta);
        } else {
          await enqueueStandardJudgeJob(kv, nextMeta);
        }
      });
    } else if (store) {
      await removeSubmissionFromJudgeQueue(store, submissionId, queueKey);
      await store.put(`meta:${submissionId}`, JSON.stringify(nextMeta), metaPutOpts);
      if (isConfidential) {
        await enqueueConfidentialJudgeJob(store, nextMeta);
      } else {
        await enqueueStandardJudgeJob(store, nextMeta);
      }
      await scheduleD1ShadowSync(env, ctx, (db) => requeueSubmissionD1(db, submissionId, nextMeta, { nowMs }));
    }

    const shouldDispatch = !isConfidential && body?.dispatchJudge !== false;
    if (shouldDispatch) {
      triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, {
        submissionId,
        board: meta.board,
        trackId: meta.trackId || null,
        team: meta.team,
      });
    }

    return jsonResponse({
      ok: true,
      submissionId,
      team: meta.team,
      board: meta.board,
      trackId: meta.trackId || null,
      privacyMode: meta.privacyMode,
      previousStatus: prevStatus,
      status: nextStatus,
      requeuedAt,
      requeueCount,
      dispatchedStandardJudge: shouldDispatch,
    });
  }

  // 12. Standard Judge Runner — Out-of-band `.ksvx` (gzipped) + `.ksv` replay staging (`X-108` M2/M3)
  const stdReplaysMatch = pathname.match(/^\/v1\/judge\/submissions\/([^/]+)\/replays$/);
  if (req.method === "POST" && stdReplaysMatch) {
    const jAuth = authenticateJudgeRunnerRequest(req, env);
    if (!jAuth.ok) {
      return jsonResponse({ ok: false, code: jAuth.code, error: jAuth.error }, jAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && (!primaryDb || !mediaR2)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(stdReplaysMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_STANDARD || meta.payloadKind !== "standard_zip") {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_PACKAGE_FORBIDDEN",
          error: "Standard judge replay endpoint refuses confidential ciphertext submissions",
        },
        403,
      );
    }
    return handleJudgeReplayUpload({ req, env, ctx, store, mediaR2, meta, submissionId, nowMs });
  }

  // 12b. Confidential Judge Runner — Out-of-band `.ksvx` (gzipped) + `.ksv` replay staging (`X-108` M2/M3)
  const confReplaysMatch = pathname.match(/^\/v1\/judge\/confidential\/submissions\/([^/]+)\/replays$/);
  if (req.method === "POST" && confReplaysMatch) {
    const cAuth = authenticateConfidentialJudgeRequest(req, env);
    if (!cAuth.ok) {
      return jsonResponse({ ok: false, code: cAuth.code, error: cAuth.error }, cAuth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && (!primaryDb || !mediaR2)) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const submissionId = safeDecodePathParam(confReplaysMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid submissionId" }, 400);
    }
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL || meta.payloadKind !== "tee_ciphertext") {
      return jsonResponse(
        {
          ok: false,
          code: "STANDARD_PACKAGE_FORBIDDEN",
          error: "Confidential judge replay endpoint refuses standard plaintext submissions",
        },
        403,
      );
    }
    return handleJudgeReplayUpload({ req, env, ctx, store, mediaR2, meta, submissionId, nowMs });
  }

  return null;
}
