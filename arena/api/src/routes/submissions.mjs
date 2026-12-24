import {
  BATTLE_BOARD_IDS,
  BINARY_UPLOAD_INIT_SCHEMA,
  BOARD_COSTS,
  DAILY_COMPUTE_POINTS_LIMIT,
  DEFAULT_SINGLE_TT_TRACK,
  HEX_64_RX,
  LEGACY_TEE_ENVELOPE_SCHEMA,
  MAX_BLOB_REFS,
  MAX_JSON_BODY_BYTES,
  MAX_JSON_CIPHERTEXT_BYTES,
  MAX_PACKAGE_BYTES,
  MAX_UPLOAD_INIT_BODY_BYTES,
  MIN_ZIP_BYTES,
  MULTIPART_AUTO_FULL_SHA256_MAX_BYTES,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
  QUEUE_TIER_CONFIDENTIAL,
  QUEUE_TIER_STANDARD,
  R2_PRESIGNED_TTL_SECONDS,
  RETENTION_TTL_SECONDS,
  SINGLE_SYNC_ELIGIBLE_BOARDS,
  TRACK_ID_RX,
  UPLOAD_REQUEST_SCHEMA,
  UPLOAD_SESSION_TTL_SECONDS,
  VALID_SUB_ID_RX,
  VALID_UPLOAD_ID_RX,
  containsPlaintextLeakMarker,
  isBattleBoardsOpen,
  isConfidentialChannelOpen,
  isSingleSyncEligibleBoard,
  isValidTeamSlug,
  resolveRequestPrivacyMode,
  resolveSyncSingleTracks,
} from "../config/constants.mjs";
import {
  parseAndValidateEnvelopeHeader,
  resolveActiveConfidentialSnapshot,
  verifyEnvelopeMeasurements,
} from "../domain/attestation.mjs";
import {
  authenticateBearerOrSessionRequest,
  authenticateBearerRequest,
  isAuthorizedForTeam,
  parseSubmissionAppearancePreferences,
  resolveTeamProfileSnapshot,
} from "../domain/auth-teams.mjs";
import { triggerJudgeRepositoryDispatch } from "../domain/judge.mjs";
import { normalizeSubmissionKind } from "../domain/leaderboards.mjs";
import {
  deleteBackingBlobFromStorage,
  deleteSubmissionFromStore,
} from "../domain/submissions.mjs";
import {
  base64ToBytes,
  bytesToHex,
  constantTimeHexEqual,
  createR2PresignedPutUrl,
  createStreamingSha256,
  hashReadableStreamSha256Hex,
  isRawZipMagicBytes,
  randomHex,
  sha256Hex,
} from "../lib/crypto.mjs";
import {
  jsonResponse,
  kvReadJson,
  readBoundedBinaryBody,
  readBoundedTextBody,
  safeDecodePathParam,
} from "../lib/http.mjs";
import {
  computeNextConfidentialBatchUtc8,
  getUtc8DateKey,
} from "../lib/time-utc8.mjs";
import {
  cleanupUploadSession,
  parseBlobRefsRecord,
  refreshOrPromoteBlobRetention,
  storeCiphertextEnvelope,
  verifyBackingBlobExists,
} from "../storage/blobs.mjs";
import {
  createUploadSessionD1,
  deleteUploadSessionD1,
  getBlobRefSummaryD1,
  getUploadSessionD1,
  listUploadPartsD1,
  loadSubmissionMetaD1,
  promoteBlobPermanenceD1,
  upsertUploadPartD1,
} from "../storage/d1-queries.mjs";
import {
  deductDailyQuotaD1,
  deleteSubmissionRelationalD1,
  getDailyQuotaD1,
  getPrimaryD1,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  upsertBlobAndSubmissionD1,
} from "../storage/d1-repository.mjs";
import {
  enqueueConfidentialJudgeJob,
  enqueueStandardJudgeJob,
} from "../storage/judge-queue.mjs";

export async function handleSubmissionRoutes(reqCtx) {
  const { req, env, ctx, nowMs, fetchImpl, pathname, store, r2Bucket, uploadCaps, enclaveMode, seasonPhase, expectedMeas256, expectedMeas384 } = reqCtx;

  // 5. Dual-channel submission intake — small JSON fast-path (<= 4 MiB payload)
  //    Packages > 4 MiB MUST use POST /v1/submissions/uploads (binary chunked / direct R2 presigned PUT)
  //    so Cloudflare Workers isolates stay well below the 128 MB RAM limit.
  //    Legacy requests omitting `privacyMode` are ALWAYS treated strictly as `confidential` (fail-closed).
  if (req.method === "POST" && pathname === "/v1/submissions") {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }

    const bounded = await readBoundedTextBody(req, MAX_JSON_BODY_BYTES);
    if (!bounded.ok) {
      return jsonResponse(
        {
          ok: false,
          code: "USE_BINARY_UPLOAD",
          maxJsonBodyBytes: MAX_JSON_BODY_BYTES,
          maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
          binaryUploadEndpoint: "/v1/submissions/uploads",
          error: `JSON submission body exceeds ${Math.round(MAX_JSON_BODY_BYTES / (1024 * 1024))} MiB limit — use binary upload at POST /v1/submissions/uploads for packages up to ${Math.round(MAX_PACKAGE_BYTES / (1024 * 1024))} MiB`,
        },
        413
      );
    }
    const rawText = bounded.text;

    const leakReason = containsPlaintextLeakMarker(rawText);
    if (leakReason) {
      return jsonResponse({ ok: false, code: "PLAINTEXT_REJECTED", error: leakReason }, 400);
    }

    let body;
    try {
      body = JSON.parse(rawText);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }

    if (!body || typeof body !== "object" || body.schema !== UPLOAD_REQUEST_SCHEMA) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_UPLOAD_SCHEMA",
          error: `Expected schema "${UPLOAD_REQUEST_SCHEMA}"`,
        },
        400
      );
    }

    const privacyRes = resolveRequestPrivacyMode(body);
    if (!privacyRes.ok) {
      return jsonResponse({ ok: false, code: privacyRes.code, error: privacyRes.error }, privacyRes.status);
    }
    const privacyMode = privacyRes.privacyMode;
    const isStandard = privacyMode === PRIVACY_MODE_STANDARD;
    if (!isStandard && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; Stage 0 warmup currently accepts Standard Instant uploads (--privacy standard).",
        },
        503
      );
    }

    const board = String(body.board || "").trim();
    if (!Object.prototype.hasOwnProperty.call(BOARD_COSTS, board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid board "${board}" (allowed: ${Object.keys(BOARD_COSTS).join(", ")})`,
        },
        400
      );
    }
    const submissionKind = normalizeSubmissionKind(body.submissionKind);
    if (submissionKind === "tas" && BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "TAS_BATTLE_FORBIDDEN",
          error: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${board}")`,
        },
        400
      );
    }
    if (BATTLE_BOARD_IDS.has(board) && !isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }

    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String(body.trackId || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_TRACK_ID",
            error: `Invalid or excluded trackId "${rawTrack}" for single_tt`,
          },
          400
        );
      }
      trackId = rawTrack;
    }

    let envelope = null;
    let hdr = null;
    let payloadBytesBuf = null;
    let actualPayloadSha = "";

    if (isStandard) {
      if (body.envelope !== undefined || body.envelopeHeader !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard submission must not include an encrypted TEE envelope",
          },
          400
        );
      }
      const claimedSha = String(body.packageSha256 || "").trim().toLowerCase();
      const pkgB64 = typeof body.packageBase64 === "string" ? body.packageBase64 : "";
      if (!pkgB64 || !HEX_64_RX.test(claimedSha)) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard submission requires packageBase64 and 64-hex packageSha256",
          },
          400
        );
      }
      try {
        payloadBytesBuf = base64ToBytes(pkgB64);
      } catch {
        return jsonResponse(
          { ok: false, code: "INVALID_STANDARD_PAYLOAD", error: "Standard submission contains invalid base64 packageBase64" },
          400
        );
      }
      if (payloadBytesBuf.byteLength > MAX_JSON_CIPHERTEXT_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "USE_BINARY_UPLOAD",
            maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
            binaryUploadEndpoint: "/v1/submissions/uploads",
            error: `Package (${payloadBytesBuf.byteLength} bytes) exceeds ${Math.round(MAX_JSON_CIPHERTEXT_BYTES / (1024 * 1024))} MiB JSON fast-path cap — use POST /v1/submissions/uploads`,
          },
          413
        );
      }
      if (payloadBytesBuf.byteLength < MIN_ZIP_BYTES) {
        return jsonResponse(
          { ok: false, code: "INVALID_SUBMISSION_ZIP", error: "Standard submission package is too small to be a valid .zip archive" },
          400
        );
      }
      if (
        body.packageBytes !== undefined &&
        (!Number.isSafeInteger(body.packageBytes) || body.packageBytes !== payloadBytesBuf.byteLength)
      ) {
        return jsonResponse(
          {
            ok: false,
            code: "PACKAGE_SIZE_MISMATCH",
            error: `Declared packageBytes (${String(body.packageBytes)}) does not match decoded length (${payloadBytesBuf.byteLength})`,
          },
          400
        );
      }
      if (!isRawZipMagicBytes(payloadBytesBuf)) {
        return jsonResponse(
          { ok: false, code: "INVALID_SUBMISSION_ZIP", error: "Standard submission payload must be a valid .zip archive starting with PK\\x03\\x04" },
          400
        );
      }
      actualPayloadSha = await sha256Hex(payloadBytesBuf);
      if (!constantTimeHexEqual(actualPayloadSha, claimedSha)) {
        return jsonResponse(
          { ok: false, code: "PACKAGE_SHA_MISMATCH", error: "Standard package SHA-256 integrity mismatch" },
          400
        );
      }
    } else {
      if (body.packageBase64 !== undefined || body.packageBytes !== undefined || body.packageSha256 !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "UNENCRYPTED_PAYLOAD_REJECTED",
            error: "Confidential channel accepts encrypted TEE envelopes only (plain package fields forbidden)",
          },
          400
        );
      }
      envelope = body.envelope;
      hdr = parseAndValidateEnvelopeHeader(envelope, { requireCipherBase64: true });
      if (!hdr.ok) {
        return jsonResponse({ ok: false, code: hdr.code, error: hdr.error }, hdr.status);
      }

      try {
        payloadBytesBuf = base64ToBytes(hdr.cipherB64);
      } catch {
        return jsonResponse(
          { ok: false, code: "MALFORMED_ENVELOPE", error: "Envelope contains invalid base64 ciphertext" },
          400
        );
      }

      if (payloadBytesBuf.byteLength === 0) {
        return jsonResponse(
          { ok: false, code: "CIPHERTEXT_SIZE_INVALID", error: "Ciphertext cannot be empty" },
          400
        );
      }
      if (payloadBytesBuf.byteLength > MAX_JSON_CIPHERTEXT_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "USE_BINARY_UPLOAD",
            maxJsonCiphertextBytes: MAX_JSON_CIPHERTEXT_BYTES,
            binaryUploadEndpoint: "/v1/submissions/uploads",
            error: `Ciphertext (${payloadBytesBuf.byteLength} bytes) exceeds ${Math.round(MAX_JSON_CIPHERTEXT_BYTES / (1024 * 1024))} MiB JSON fast-path cap — use POST /v1/submissions/uploads`,
          },
          413
        );
      }

      // Refuse raw ZIP magic disguised inside ciphertextBytes
      if (isRawZipMagicBytes(payloadBytesBuf)) {
        return jsonResponse(
          { ok: false, code: "PLAINTEXT_REJECTED", error: "Unencrypted ZIP bytes detected inside ciphertext field" },
          400
        );
      }

      actualPayloadSha = await sha256Hex(payloadBytesBuf);
      if (!constantTimeHexEqual(actualPayloadSha, hdr.cipherShaClaim)) {
        return jsonResponse(
          { ok: false, code: "CIPHERTEXT_SHA_MISMATCH", error: "Ciphertext SHA-256 integrity mismatch" },
          400
        );
      }

      // Verify envelope measurements match active gateway enclave measurements INDEPENDENTLY (AND semantics)
      let activeMeas256 = expectedMeas256;
      let activeMeas384 = expectedMeas384;
      const liveSnap = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
      if (liveSnap) {
        activeMeas256 = String(liveSnap.measurementSha256 || "").trim().toLowerCase();
        activeMeas384 = String(liveSnap.launchMeasurementSha384 || "").trim().toLowerCase();
      } else if (enclaveMode === "sev_snp_live") {
        return jsonResponse(
          {
            ok: false,
            code: "LIVE_ATTESTATION_NOT_PUBLISHED",
            error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
          },
          503
        );
      }
      const measCheck = verifyEnvelopeMeasurements(hdr, activeMeas256, activeMeas384);
      if (!measCheck.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "MEASUREMENT_MISMATCH",
            error: measCheck.error,
          },
          409
        );
      }
    }

    // Resolve team slug and enforce team-token ownership isolation
    const rawExplicitTeam =
      body.team ?? (!isStandard && envelope && envelope.metadata ? envelope.metadata.teamId : null);
    const explicitTeam = rawExplicitTeam ? String(rawExplicitTeam).trim() : "";
    if (explicitTeam && !isValidTeamSlug(explicitTeam)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_TEAM_SLUG",
          error:
            'Invalid team slug (must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ without "..")',
        },
        400
      );
    }
    const team = explicitTeam
      ? explicitTeam.toLowerCase()
      : auth.role === "team"
        ? auth.team
        : "anonymous-zip";
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse(
        {
          ok: false,
          code: "TEAM_FORBIDDEN",
          error: `Token for team "${auth.team}" cannot submit on behalf of "${team}"`,
        },
        403
      );
    }

    const appPref = parseSubmissionAppearancePreferences(body);
    if (!appPref.ok) {
      return jsonResponse({ ok: false, code: appPref.code, error: appPref.error }, 400);
    }

    // Enforce UTC+8 daily 100 compute-point quota (atomic SQL RETURNING in D1 primary mode)
    const primaryDb = getPrimaryD1(env);
    if (primaryDb && !r2Bucket && !store) {
      return jsonResponse(
        {
          ok: false,
          code: "R2_STORAGE_UNAVAILABLE",
          error: "ARENA_R2 binding is required for submission payloads when KV storage is disabled",
        },
        503
      );
    }
    const costPoints = BOARD_COSTS[board];
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${team}:${utc8Day}`;
    let newUsed = 0;
    if (primaryDb) {
      const qRes = await deductDailyQuotaD1(primaryDb, {
        teamKey: team,
        utc8Day,
        costPoints,
        limit: DAILY_COMPUTE_POINTS_LIMIT,
        nowMs,
      });
      if (!qRes.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "QUOTA_EXCEEDED",
            error: `Daily compute-point quota exceeded (${qRes.usedPoints}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
            utc8Day,
            usedPointsToday: qRes.usedPoints,
            remainingPointsToday: qRes.remainingPoints,
          },
          429
        );
      }
      newUsed = qRes.usedPoints;
    } else {
      const quotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
      const prevUsed = Number(quotaRec.used) || 0;
      if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
        return jsonResponse(
          {
            ok: false,
            code: "QUOTA_EXCEEDED",
            error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
            utc8Day,
            usedPointsToday: prevUsed,
            remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
          },
          429
        );
      }
      newUsed = prevUsed + costPoints;
    }

    const submissionId = `sub_${utc8Day.replace(/-/g, "")}_${randomHex(8)}`;
    const receivedAt = new Date(nowMs).toISOString();
    const isBattleBoard = BATTLE_BOARD_IDS.has(board);
    const syncEligible = isSingleSyncEligibleBoard(board, { d1Primary: Boolean(primaryDb) });
    const syncSingleTracks = resolveSyncSingleTracks(board, body.syncSingleTracks, {
      d1Primary: Boolean(primaryDb),
    });
    const metaPutOpts = isBattleBoard ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
    const teamProfile = (store || primaryDb)
      ? await resolveTeamProfileSnapshot(store, team, nowMs, env)
      : { teamDisplay: team, preferredDriverId: null, preferredColorId: null };
    const teamDisplay = teamProfile.teamDisplay;
    const resolvedDriverId = appPref.hasDriver ? appPref.explicitDriverId : teamProfile.preferredDriverId;
    const resolvedColorId = appPref.hasColor ? appPref.explicitColorId : teamProfile.preferredColorId;

    const envHdrJson = !isStandard && hdr && hdr.canonicalHeader ? JSON.stringify(hdr.canonicalHeader) : null;
    let meta;
    if (isStandard) {
      let storageBackend = "kv-binary";
      let r2Key = null;
      if (r2Bucket) {
        storageBackend = "r2";
        r2Key = `standard/${submissionId}/package.zip`;
        await r2Bucket.put(r2Key, payloadBytesBuf, {
          httpMetadata: { contentType: "application/zip" },
          customMetadata: {
            submissionId,
            team,
            privacyMode: PRIVACY_MODE_STANDARD,
            packageSha256: actualPayloadSha,
          },
        });
      } else if (store) {
        const rawSlice = payloadBytesBuf.buffer.slice(
          payloadBytesBuf.byteOffset,
          payloadBytesBuf.byteOffset + payloadBytesBuf.byteLength
        );
        await store.put(`pkg_bin:${submissionId}:0`, rawSlice, metaPutOpts);
      }
      meta = {
        submissionId,
        status: isBattleBoard ? "queued_qualifier_tt" : "queued_standard_instant",
        privacyMode: PRIVACY_MODE_STANDARD,
        queueTier: QUEUE_TIER_STANDARD,
        payloadKind: "standard_zip",
        standardPrivacyAcknowledged: true,
        enclaveMode,
        phase: seasonPhase,
        board,
        ...(trackId ? { trackId } : {}),
        ...(syncEligible ? { syncSingleTracks } : {}),
        team,
        teamDisplay,
        ...(submissionKind === "tas" ? { submissionKind: "tas" } : {}),
        engineId: String(body.engineId || "rekart_phys"),
        kartId: body.kartId ? String(body.kartId) : null,
        ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
        ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
        packageBytes: payloadBytesBuf.byteLength,
        packageSha256: actualPayloadSha,
        storageBackend,
        ...(r2Key ? { r2Key } : {}),
        uploadMode: "json_small",
        sha256VerificationMode: "full_digest",
        partCount: 1,
        costPoints,
        retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
        qualifierRequired: isBattleBoard,
        utc8Day,
        receivedAt,
      };
    } else {
      let storageBackend = "kv-json";
      let r2Key = null;
      let cipherChunks = 1;
      if (r2Bucket) {
        storageBackend = "r2";
        r2Key = `cipher/${submissionId}/payload.bin`;
        await r2Bucket.put(r2Key, payloadBytesBuf, {
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: {
            submissionId,
            team,
            privacyMode: PRIVACY_MODE_CONFIDENTIAL,
            ciphertextSha256: actualPayloadSha,
          },
        });
        if (!primaryDb && store && envHdrJson) {
          await store.put(`cipher_hdr:${submissionId}`, envHdrJson, metaPutOpts);
        }
      } else {
        const persistedEnvelope = hdr.isJudgeSchema
          ? { ...hdr.canonicalHeader, ciphertextBase64: hdr.cipherB64 }
          : {
              ...hdr.canonicalHeader,
              payload: { ...hdr.canonicalHeader.payload, ciphertextBase64: hdr.cipherB64 },
            };
        const envelopeJson = JSON.stringify(persistedEnvelope);
        cipherChunks = await storeCiphertextEnvelope(store, submissionId, envelopeJson, {
          permanent: isBattleBoard,
        });
      }
      meta = {
        submissionId,
        status: isBattleBoard ? "queued_qualifier_tt" : "queued_ciphertext",
        privacyMode: PRIVACY_MODE_CONFIDENTIAL,
        queueTier: QUEUE_TIER_CONFIDENTIAL,
        payloadKind: "tee_ciphertext",
        nextBatchAtUtc8: computeNextConfidentialBatchUtc8(nowMs),
        enclaveMode,
        phase: seasonPhase,
        board,
        ...(trackId ? { trackId } : {}),
        ...(syncEligible ? { syncSingleTracks } : {}),
        team,
        teamDisplay,
        ...(submissionKind === "tas" ? { submissionKind: "tas" } : {}),
        engineId: String(body.engineId || "rekart_phys"),
        kartId: body.kartId ? String(body.kartId) : null,
        ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
        ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
        envelopeSchema: envelope.schema,
        measurementSha256: String(hdr.envMeas256 || ""),
        ...(hdr.envMeas384 ? { launchMeasurementSha384: String(hdr.envMeas384) } : {}),
        ciphertextBytes: payloadBytesBuf.byteLength,
        ciphertextSha256: actualPayloadSha,
        storageBackend,
        ...(r2Key ? { r2Key, partCount: 1 } : { cipherChunks }),
        uploadMode: "json_small",
        sha256VerificationMode: "full_digest",
        costPoints,
        retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
        qualifierRequired: isBattleBoard,
        utc8Day,
        receivedAt,
      };
    }

    if (primaryDb) {
      await upsertBlobAndSubmissionD1(primaryDb, meta, {
        envelopeHeaderJson: envHdrJson,
        quotaUsedPoints: newUsed,
        utc8Day,
        nowMs,
      });
      if (isStandard) {
        triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
      }
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        if (!isStandard && meta.storageBackend === "r2" && envHdrJson) {
          await kv.put(`cipher_hdr:${submissionId}`, envHdrJson, metaPutOpts);
        }
        await kv.put(`meta:${submissionId}`, JSON.stringify(meta), metaPutOpts);
        await kv.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
          expirationTtl: 48 * 3600,
        });
        const idxKey = `team_subs:${team}`;
        const existing = (await kvReadJson(kv, idxKey)) || [];
        existing.push(submissionId);
        await kv.put(idxKey, JSON.stringify(existing.slice(-200)));
        if (isStandard) {
          await enqueueStandardJudgeJob(kv, meta);
        } else {
          await enqueueConfidentialJudgeJob(kv, meta);
        }
      });
    } else if (store) {
      await store.put(`meta:${submissionId}`, JSON.stringify(meta), metaPutOpts);
      await store.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
        expirationTtl: 48 * 3600,
      });
      const idxKey = `team_subs:${team}`;
      const existing = (await kvReadJson(store, idxKey)) || [];
      existing.push(submissionId);
      await store.put(idxKey, JSON.stringify(existing.slice(-200)));
      if (isStandard) {
        await enqueueStandardJudgeJob(store, meta);
        triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
      } else {
        await enqueueConfidentialJudgeJob(store, meta);
      }
      await scheduleD1ShadowSync(env, ctx, (db) =>
        upsertBlobAndSubmissionD1(db, meta, {
          envelopeHeaderJson: envHdrJson,
          quotaUsedPoints: newUsed,
          utc8Day,
          nowMs,
        })
      );
    }

    return jsonResponse(
      {
        ok: true,
        ...meta,
        usedPointsToday: newUsed,
        remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - newUsed),
      },
      201
    );
  }

  // 5a. Binary / R2 Presigned Upload — Init Session (supports 1 B .. 64 MiB with <= 8 MiB Worker RAM)
  if (req.method === "POST" && pathname === "/v1/submissions/uploads") {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    if (uploadCaps.mode === "kv_binary" && !store) {
      return jsonResponse(
        { ok: false, code: "R2_STORAGE_UNAVAILABLE", error: "ARENA_R2 binding is required when KV storage is disabled" },
        503
      );
    }

    const bounded = await readBoundedTextBody(req, MAX_UPLOAD_INIT_BODY_BYTES);
    if (!bounded.ok) {
      return jsonResponse(
        { ok: false, code: "INIT_BODY_TOO_LARGE", error: "Binary upload init metadata exceeds 64 KiB limit" },
        413
      );
    }
    const leakReason = containsPlaintextLeakMarker(bounded.text);
    if (leakReason) {
      return jsonResponse({ ok: false, code: "PLAINTEXT_REJECTED", error: leakReason }, 400);
    }

    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }

    if (!body || typeof body !== "object" || body.schema !== BINARY_UPLOAD_INIT_SCHEMA) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_UPLOAD_SCHEMA",
          error: `Expected schema "${BINARY_UPLOAD_INIT_SCHEMA}"`,
        },
        400
      );
    }

    const privacyRes = resolveRequestPrivacyMode(body);
    if (!privacyRes.ok) {
      return jsonResponse({ ok: false, code: privacyRes.code, error: privacyRes.error }, privacyRes.status);
    }
    const privacyMode = privacyRes.privacyMode;
    const isStandard = privacyMode === PRIVACY_MODE_STANDARD;
    if (!isStandard && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; Stage 0 warmup currently accepts Standard Instant uploads (--privacy standard).",
        },
        503
      );
    }
    const queueTier = isStandard ? QUEUE_TIER_STANDARD : QUEUE_TIER_CONFIDENTIAL;

    const board = String(body.board || "").trim();
    if (!Object.prototype.hasOwnProperty.call(BOARD_COSTS, board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid board "${board}" (allowed: ${Object.keys(BOARD_COSTS).join(", ")})`,
        },
        400
      );
    }
    const submissionKind = normalizeSubmissionKind(body.submissionKind);
    if (submissionKind === "tas" && BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "TAS_BATTLE_FORBIDDEN",
          error: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${board}")`,
        },
        400
      );
    }
    if (BATTLE_BOARD_IDS.has(board) && !isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }

    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String(body.trackId || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_TRACK_ID",
            error: `Invalid or excluded trackId "${rawTrack}" for single_tt`,
          },
          400
        );
      }
      trackId = rawTrack;
    }

    let envelopeHeader = null;
    let hdr = null;
    let declaredPayloadBytes = 0;
    let declaredPayloadSha = "";

    if (isStandard) {
      if (body.envelopeHeader !== undefined || body.envelope !== undefined || body.packageBase64 !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard binary upload init requires packageBytes + packageSha256 only (no envelope or base64)",
          },
          400
        );
      }
      const pkgBytes = body.packageBytes;
      if (typeof pkgBytes === "number" && pkgBytes > MAX_PACKAGE_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "PACKAGE_TOO_LARGE",
            error: `packageBytes (${pkgBytes}) exceeds max limit (${MAX_PACKAGE_BYTES})`,
          },
          413
        );
      }
      if (!Number.isSafeInteger(pkgBytes) || pkgBytes < MIN_ZIP_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "PACKAGE_SIZE_INVALID",
            error: `packageBytes (${String(pkgBytes)}) outside allowed range (${MIN_ZIP_BYTES}..${MAX_PACKAGE_BYTES})`,
          },
          400
        );
      }
      const pkgSha = String(body.packageSha256 || "").trim().toLowerCase();
      if (!HEX_64_RX.test(pkgSha)) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_STANDARD_PAYLOAD",
            error: "Standard binary upload init requires 64-hex packageSha256",
          },
          400
        );
      }
      declaredPayloadBytes = pkgBytes;
      declaredPayloadSha = pkgSha;
    } else {
      if (body.packageBytes !== undefined || body.packageSha256 !== undefined || body.packageBase64 !== undefined) {
        return jsonResponse(
          {
            ok: false,
            code: "UNENCRYPTED_PAYLOAD_REJECTED",
            error: "Confidential channel accepts encrypted TEE envelopeHeader only (plain package fields forbidden)",
          },
          400
        );
      }
      envelopeHeader = body.envelopeHeader;
      hdr = parseAndValidateEnvelopeHeader(envelopeHeader, { forbidCipherBase64: true });
      if (!hdr.ok) {
        return jsonResponse({ ok: false, code: hdr.code, error: hdr.error }, hdr.status);
      }

      const ciphertextBytes = hdr.cipherBytesClaim;
      if (!Number.isSafeInteger(ciphertextBytes) || ciphertextBytes <= 0 || ciphertextBytes > MAX_PACKAGE_BYTES) {
        return jsonResponse(
          {
            ok: false,
            code: "CIPHERTEXT_SIZE_INVALID",
            error: `ciphertextBytes (${String(ciphertextBytes)}) outside allowed range (1..${MAX_PACKAGE_BYTES})`,
          },
          ciphertextBytes > MAX_PACKAGE_BYTES ? 413 : 400
        );
      }

      let activeMeas256 = expectedMeas256;
      let activeMeas384 = expectedMeas384;
      const liveSnap = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
      if (liveSnap) {
        activeMeas256 = String(liveSnap.measurementSha256 || "").trim().toLowerCase();
        activeMeas384 = String(liveSnap.launchMeasurementSha384 || "").trim().toLowerCase();
      } else if (enclaveMode === "sev_snp_live") {
        return jsonResponse(
          {
            ok: false,
            code: "LIVE_ATTESTATION_NOT_PUBLISHED",
            error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
          },
          503
        );
      }
      const measCheck = verifyEnvelopeMeasurements(hdr, activeMeas256, activeMeas384);
      if (!measCheck.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "MEASUREMENT_MISMATCH",
            error: measCheck.error,
          },
          409
        );
      }
      declaredPayloadBytes = ciphertextBytes;
      declaredPayloadSha = hdr.cipherShaClaim;
    }

    const rawExplicitTeam =
      body.team ??
      (!isStandard && envelopeHeader && envelopeHeader.metadata ? envelopeHeader.metadata.teamId : null);
    const explicitTeam = rawExplicitTeam ? String(rawExplicitTeam).trim() : "";
    if (explicitTeam && !isValidTeamSlug(explicitTeam)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_TEAM_SLUG",
          error: 'Invalid team slug (must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ without "..")',
        },
        400
      );
    }
    const team = explicitTeam
      ? explicitTeam.toLowerCase()
      : auth.role === "team"
        ? auth.team
        : "anonymous-zip";
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse(
        {
          ok: false,
          code: "TEAM_FORBIDDEN",
          error: `Token for team "${auth.team}" cannot submit on behalf of "${team}"`,
        },
        403
      );
    }

    const appPref = parseSubmissionAppearancePreferences(body);
    if (!appPref.ok) {
      return jsonResponse({ ok: false, code: appPref.code, error: appPref.error }, 400);
    }

    // Pre-check daily quota BEFORE accepting binary transfer (re-checked & deducted atomically on /complete)
    const costPoints = BOARD_COSTS[board];
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${team}:${utc8Day}`;
    const prevUsed = primaryDb
      ? await getDailyQuotaD1(primaryDb, team, utc8Day)
      : Number(((await kvReadJson(store, quotaKey)) || { used: 0 }).used) || 0;
    if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
      return jsonResponse(
        {
          ok: false,
          code: "QUOTA_EXCEEDED",
          error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
          utc8Day,
          usedPointsToday: prevUsed,
          remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
        },
        429
      );
    }

    const dayCompact = utc8Day.replace(/-/g, "");
    const uploadId = `upl_${dayCompact}_${randomHex(10)}`;
    const submissionId = `sub_${dayCompact}_${randomHex(8)}`;
    const expiresAtMs = nowMs + UPLOAD_SESSION_TTL_SECONDS * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const syncEligible = isSingleSyncEligibleBoard(board, { d1Primary: Boolean(primaryDb) });
    const syncSingleTracks = resolveSyncSingleTracks(board, body.syncSingleTracks, {
      d1Primary: Boolean(primaryDb),
    });
    const teamProfile = (store || primaryDb)
      ? await resolveTeamProfileSnapshot(store, team, nowMs, env)
      : { teamDisplay: team, preferredDriverId: null, preferredColorId: null };
    const teamDisplay = teamProfile.teamDisplay;
    const resolvedDriverId = appPref.hasDriver ? appPref.explicitDriverId : teamProfile.preferredDriverId;
    const resolvedColorId = appPref.hasColor ? appPref.explicitColorId : teamProfile.preferredColorId;
    const baseSession = {
      uploadId,
      submissionId,
      uploadMode: uploadCaps.mode,
      privacyMode,
      queueTier,
      payloadKind: isStandard ? "standard_zip" : "tee_ciphertext",
      team,
      teamDisplay,
      ...(submissionKind === "tas" ? { submissionKind: "tas" } : {}),
      board,
      ...(trackId ? { trackId } : {}),
      ...(syncEligible ? { syncSingleTracks } : {}),
      engineId: String(body.engineId || "rekart_phys"),
      kartId: body.kartId ? String(body.kartId) : null,
      ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
      ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
      payloadBytes: declaredPayloadBytes,
      payloadSha256: declaredPayloadSha,
      ...(isStandard
        ? {
            standardPrivacyAcknowledged: true,
            packageBytes: declaredPayloadBytes,
            packageSha256: declaredPayloadSha,
          }
        : {
            envelopeHeader: hdr.canonicalHeader,
            envelopeSchema: envelopeHeader.schema,
            measurementSha256: hdr.envMeas256,
            ...(hdr.envMeas384 ? { launchMeasurementSha384: String(hdr.envMeas384) } : {}),
            ciphertextBytes: declaredPayloadBytes,
            ciphertextSha256: declaredPayloadSha,
          }),
      costPoints,
      createdAt: new Date(nowMs).toISOString(),
      expiresAtMs,
    };

    const r2ObjectKey = isStandard
      ? `standard/${submissionId}/submission.zip`
      : `cipher/${submissionId}/payload.bin`;

    if (uploadCaps.mode === "r2_presigned_put") {
      const r2Key = r2ObjectKey;
      const presigned = await createR2PresignedPutUrl({
        accountId: uploadCaps.r2Config.accountId,
        bucketName: uploadCaps.r2Config.bucketName,
        objectKey: r2Key,
        accessKeyId: uploadCaps.r2Config.accessKeyId,
        secretAccessKey: uploadCaps.r2Config.secretAccessKey,
        contentLength: declaredPayloadBytes,
        sha256HexDigest: declaredPayloadSha,
        expiresSec: R2_PRESIGNED_TTL_SECONDS,
        nowMs,
        s3Endpoint: uploadCaps.r2Config.s3Endpoint,
      });
      const presignedSession = { ...baseSession, r2Key, partCount: 1 };
      if (primaryDb) {
        await createUploadSessionD1(primaryDb, presignedSession, nowMs);
      } else {
        await store.put(
          `upload:${uploadId}`,
          JSON.stringify(presignedSession),
          { expirationTtl: UPLOAD_SESSION_TTL_SECONDS }
        );
      }
      return jsonResponse(
        {
          ok: true,
          uploadId,
          submissionId,
          privacyMode,
          queueTier,
          uploadMode: "r2_presigned_put",
          putUrl: presigned.putUrl,
          putHeaders: presigned.putHeaders,
          completeUrl: `/v1/submissions/uploads/${uploadId}/complete`,
          abortUrl: `/v1/submissions/uploads/${uploadId}`,
          expiresAt: presigned.expiresAt,
        },
        201
      );
    }

    const chunkSizeBytes = uploadCaps.chunkBytes;
    const partCount = Math.ceil(declaredPayloadBytes / chunkSizeBytes);
    let r2Key = null;
    let r2UploadId = null;
    if (uploadCaps.mode === "r2_multipart") {
      r2Key = r2ObjectKey;
      try {
        const mpu = await r2Bucket.createMultipartUpload(r2Key, {
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: {
            submissionId,
            team,
            privacyMode,
            ...(isStandard
              ? { packageSha256: declaredPayloadSha }
              : { ciphertextSha256: declaredPayloadSha }),
          },
        });
        r2UploadId = mpu.uploadId;
      } catch (err) {
        return jsonResponse(
          { ok: false, code: "R2_MULTIPART_INIT_FAILED", error: `Failed to initialize R2 multipart upload: ${err.message || err}` },
          502
        );
      }
    }

    const multipartSession = {
      ...baseSession,
      ...(r2Key ? { r2Key, r2UploadId } : {}),
      chunkSizeBytes,
      partCount,
    };
    if (primaryDb) {
      await createUploadSessionD1(primaryDb, multipartSession, nowMs);
    } else {
      await store.put(
        `upload:${uploadId}`,
        JSON.stringify(multipartSession),
        { expirationTtl: UPLOAD_SESSION_TTL_SECONDS }
      );
    }

    return jsonResponse(
      {
        ok: true,
        uploadId,
        submissionId,
        privacyMode,
        queueTier,
        uploadMode: uploadCaps.mode,
        chunkSizeBytes,
        partCount,
        partUrlTemplate: `/v1/submissions/uploads/${uploadId}/parts/{partIndex}`,
        completeUrl: `/v1/submissions/uploads/${uploadId}/complete`,
        abortUrl: `/v1/submissions/uploads/${uploadId}`,
        expiresAt,
      },
      201
    );
  }

  // 5b. Binary Chunked Upload — PUT Raw Binary Part (8 MiB KV staging / 8 MiB R2 multipart, zero Base64)
  const partMatch = pathname.match(/^\/v1\/submissions\/uploads\/([^/]+)\/parts\/(\d+)$/);
  if (req.method === "PUT" && partMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const uploadId = safeDecodePathParam(partMatch[1]);
    const partIndex = Number(partMatch[2]);
    if (!uploadId || !VALID_UPLOAD_ID_RX.test(uploadId) || !Number.isSafeInteger(partIndex) || partIndex < 0) {
      return jsonResponse({ ok: false, code: "INVALID_UPLOAD_PART", error: "Invalid uploadId or partIndex" }, 400);
    }

    const session = primaryDb
      ? await getUploadSessionD1(primaryDb, uploadId)
      : await kvReadJson(store, `upload:${uploadId}`);
    if (!session) {
      return jsonResponse({ ok: false, code: "UPLOAD_NOT_FOUND", error: "Upload session not found or expired" }, 404);
    }
    if (auth.role === "team" && session.team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot upload parts for another team" }, 403);
    }
    // Check committed state FIRST so stale/post-complete PUTs never mutate or clean up committed data
    const partAlreadyCommitted = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, session.submissionId)
      : await kvReadJson(store, `meta:${session.submissionId}`);
    if (partAlreadyCommitted) {
      if (primaryDb) await deleteUploadSessionD1(primaryDb, uploadId);
      else if (store) await store.delete(`upload:${uploadId}`);
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    if (Number(session.expiresAtMs) <= nowMs) {
      await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
      return jsonResponse({ ok: false, code: "UPLOAD_EXPIRED", error: "Upload session has expired" }, 410);
    }
    if (BATTLE_BOARD_IDS.has(session.board) && !isBattleBoardsOpen(env)) {
      await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${session.board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }
    if (session.uploadMode === "r2_presigned_put") {
      return jsonResponse(
        {
          ok: false,
          code: "WRONG_UPLOAD_MODE",
          error: "This session uses direct r2_presigned_put; upload directly to putUrl instead of /parts",
        },
        400
      );
    }
    if (partIndex >= Number(session.partCount)) {
      return jsonResponse(
        { ok: false, code: "INVALID_PART_INDEX", error: `partIndex ${partIndex} out of range 0..${session.partCount - 1}` },
        400
      );
    }

    const isStandard = session.privacyMode === PRIVACY_MODE_STANDARD;
    const declaredTotalBytes = Number(session.payloadBytes ?? (isStandard ? session.packageBytes : session.ciphertextBytes));
    const declaredTotalSha = String(session.payloadSha256 || (isStandard ? session.packageSha256 : session.ciphertextSha256) || "");
    const chunkSize = Number(session.chunkSizeBytes);
    const expectedPartBytes =
      partIndex === Number(session.partCount) - 1
        ? declaredTotalBytes - partIndex * chunkSize
        : chunkSize;

    const bounded = await readBoundedBinaryBody(req, chunkSize);
    if (!bounded.ok) {
      return jsonResponse(
        { ok: false, code: "PART_TOO_LARGE", error: `Part exceeds max chunk size (${chunkSize} bytes)` },
        413
      );
    }
    const partBuf = bounded.bytes;
    if (partBuf.byteLength !== expectedPartBytes) {
      return jsonResponse(
        {
          ok: false,
          code: "PART_SIZE_MISMATCH",
          error: `Part ${partIndex} expected ${expectedPartBytes} bytes, received ${partBuf.byteLength}`,
        },
        400
      );
    }

    // Channel-strict magic byte boundary on part 0:
    //   - `confidential`: MUST reject raw unencrypted ZIP magic (`PK\x03\x04`)
    //   - `standard`:     MUST require valid ZIP magic (`PK\x03\x04`)
    if (partIndex === 0) {
      if (isStandard) {
        if (!isRawZipMagicBytes(partBuf)) {
          return jsonResponse(
            {
              ok: false,
              code: "INVALID_SUBMISSION_ZIP",
              error: "Standard submission binary part 0 must begin with valid .zip magic bytes (PK\\x03\\x04)",
            },
            400
          );
        }
      } else if (isRawZipMagicBytes(partBuf)) {
        return jsonResponse(
          { ok: false, code: "PLAINTEXT_REJECTED", error: "Unencrypted ZIP bytes detected in binary part 0" },
          400
        );
      }
    }

    const actualPartSha = await sha256Hex(partBuf);
    const claimedPartSha = String(req.headers.get("X-Chunk-Sha256") || "").trim().toLowerCase();
    if (claimedPartSha) {
      if (!HEX_64_RX.test(claimedPartSha) || !constantTimeHexEqual(actualPartSha, claimedPartSha)) {
        return jsonResponse(
          { ok: false, code: "PART_SHA_MISMATCH", error: `Part ${partIndex} SHA-256 mismatch` },
          400
        );
      }
    }
    if (Number(session.partCount) === 1 && !constantTimeHexEqual(actualPartSha, declaredTotalSha)) {
      return jsonResponse(
        {
          ok: false,
          code: isStandard ? "PACKAGE_SHA_MISMATCH" : "CIPHERTEXT_SHA_MISMATCH",
          error: isStandard ? "Standard package SHA-256 integrity mismatch" : "Ciphertext SHA-256 integrity mismatch",
        },
        400
      );
    }

    let etag = null;
    if (session.uploadMode === "r2_multipart") {
      if (!r2Bucket || !session.r2Key || !session.r2UploadId) {
        return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "R2 bucket unavailable" }, 503);
      }
      try {
        const mpu = r2Bucket.resumeMultipartUpload(session.r2Key, session.r2UploadId);
        const uploaded = await mpu.uploadPart(partIndex + 1, partBuf);
        etag = uploaded && uploaded.etag ? String(uploaded.etag) : null;
      } catch (err) {
        return jsonResponse(
          { ok: false, code: "R2_PART_UPLOAD_FAILED", error: `Failed to store R2 part ${partIndex}: ${err.message || err}` },
          502
        );
      }
    } else {
      if (!store) {
        return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "KV staging storage unavailable" }, 503);
      }
      // Always stage uncommitted binary parts under TTL-bounded `upload_bin:` (never permanent before /complete!)
      await store.put(`upload_bin:${uploadId}:${partIndex}`, partBuf.buffer, {
        expirationTtl: UPLOAD_SESSION_TTL_SECONDS,
      });
    }

    if (primaryDb) {
      await upsertUploadPartD1(primaryDb, {
        uploadId,
        partIndex,
        bytes: partBuf.byteLength,
        sha256: actualPartSha,
        etag,
        nowMs,
      });
    } else {
      // Per-part receipt stored in its own KV key (zero read-modify-write races under concurrent part PUTs)
      await store.put(
        `upload_part:${uploadId}:${partIndex}`,
        JSON.stringify({
          partIndex,
          bytes: partBuf.byteLength,
          sha256: actualPartSha,
          ...(etag ? { etag } : {}),
        }),
        { expirationTtl: UPLOAD_SESSION_TTL_SECONDS }
      );
    }

    return jsonResponse({
      ok: true,
      uploadId,
      partIndex,
      bytes: partBuf.byteLength,
      sha256: actualPartSha,
      ...(etag ? { etag } : {}),
    });
  }

  // 5c. Binary / R2 Upload — Finalize & Commit Submission
  const completeMatch = pathname.match(/^\/v1\/submissions\/uploads\/([^/]+)\/complete$/);
  if (req.method === "POST" && completeMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const uploadId = safeDecodePathParam(completeMatch[1]);
    if (!uploadId || !VALID_UPLOAD_ID_RX.test(uploadId)) {
      return jsonResponse({ ok: false, code: "INVALID_UPLOAD_ID", error: "Invalid uploadId" }, 400);
    }

    const session = primaryDb
      ? await getUploadSessionD1(primaryDb, uploadId)
      : await kvReadJson(store, `upload:${uploadId}`);
    if (!session) {
      return jsonResponse({ ok: false, code: "UPLOAD_NOT_FOUND", error: "Upload session not found or already completed" }, 404);
    }
    if (auth.role === "team" && session.team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot complete another team's upload" }, 403);
    }

    const hasCommittedSubmission = async () =>
      primaryDb
        ? Boolean(await loadSubmissionMetaD1(primaryDb, session.submissionId))
        : Boolean(await kvReadJson(store, `meta:${session.submissionId}`));
    const removeUploadSessionRecord = async () => {
      if (primaryDb) await deleteUploadSessionD1(primaryDb, uploadId);
      else if (store) await store.delete(`upload:${uploadId}`);
    };

    // Guard against duplicate completion replays BEFORE checking expiry or running any cleanup
    if (await hasCommittedSubmission()) {
      await removeUploadSessionRecord();
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    if (Number(session.expiresAtMs) <= nowMs) {
      await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
      return jsonResponse({ ok: false, code: "UPLOAD_EXPIRED", error: "Upload session has expired" }, 410);
    }
    if (BATTLE_BOARD_IDS.has(session.board) && !isBattleBoardsOpen(env)) {
      await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${session.board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }

    // Re-check UTC+8 daily quota before verification & promotion
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${session.team}:${utc8Day}`;
    const prevUsed = primaryDb
      ? await getDailyQuotaD1(primaryDb, session.team, utc8Day)
      : Number(((await kvReadJson(store, quotaKey)) || { used: 0 }).used) || 0;
    const costPoints = Number(session.costPoints) || BOARD_COSTS[session.board];
    if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
      await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
      return jsonResponse(
        {
          ok: false,
          code: "QUOTA_EXCEEDED",
          error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${session.board}" requires ${costPoints} pts)`,
          utc8Day,
          usedPointsToday: prevUsed,
          remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
        },
        429
      );
    }

    const isStandard = session.privacyMode === PRIVACY_MODE_STANDARD;
    const declaredTotalBytes = Number(session.payloadBytes ?? (isStandard ? session.packageBytes : session.ciphertextBytes));
    const declaredTotalSha = String(session.payloadSha256 || (isStandard ? session.packageSha256 : session.ciphertextSha256) || "");
    const sizeErrCode = isStandard ? "PACKAGE_SIZE_INVALID" : "CIPHERTEXT_SIZE_INVALID";
    const shaErrCode = isStandard ? "PACKAGE_SHA_MISMATCH" : "CIPHERTEXT_SHA_MISMATCH";
    const shaErrMsg = isStandard ? "Standard package SHA-256 integrity mismatch" : "Ciphertext SHA-256 integrity mismatch";
    const kvBinPrefix = isStandard ? "pkg_bin" : "cipher_bin";
    const hasNativeDigestStream = typeof crypto !== "undefined" && typeof crypto.DigestStream === "function";

    const verifyFullMultipart =
      declaredTotalBytes <= MULTIPART_AUTO_FULL_SHA256_MAX_BYTES ||
      String(env.VERIFY_MULTIPART_FULL_SHA256 || "") === "1" ||
      (isStandard && hasNativeDigestStream);

    const isBattleBoard = BATTLE_BOARD_IDS.has(session.board);
    const metaPutOpts = isBattleBoard ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };
    let storageBackend = "kv-binary";
    let sha256VerificationMode = "full_digest";
    let partSha256s = null;
    const partCount = Number(session.partCount) || 1;

    if (session.uploadMode === "r2_presigned_put") {
      if (!r2Bucket || !session.r2Key) {
        return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "R2 bucket unavailable" }, 503);
      }
      storageBackend = "r2";
      const head = await r2Bucket.head(session.r2Key);
      if (!head) {
        return jsonResponse(
          {
            ok: false,
            code: "UPLOAD_INCOMPLETE",
            error: isStandard
              ? "Standard package object has not been uploaded to R2 putUrl yet"
              : "Ciphertext object has not been uploaded to R2 putUrl yet",
          },
          400
        );
      }
      if (Number(head.size) !== declaredTotalBytes) {
        await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
        return jsonResponse(
          {
            ok: false,
            code: sizeErrCode,
            error: `Uploaded R2 object size (${head.size} bytes) does not match declared ${declaredTotalBytes} bytes`,
          },
          400
        );
      }

      // Range-read strictly the first 4 bytes to enforce channel magic-byte boundary (4 bytes RAM!)
      const prefixObj = await r2Bucket.get(session.r2Key, { range: { offset: 0, length: 4 } });
      if (!prefixObj) {
        return jsonResponse(
          { ok: false, code: "UPLOAD_INCOMPLETE", error: "Unable to inspect uploaded R2 object header" },
          400
        );
      }
      const prefixBytes = new Uint8Array(await prefixObj.arrayBuffer());
      if (isStandard) {
        if (!isRawZipMagicBytes(prefixBytes)) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
          return jsonResponse(
            {
              ok: false,
              code: "INVALID_SUBMISSION_ZIP",
              error: "Uploaded R2 standard object is not a valid .zip archive (missing PK\\x03\\x04 header)",
            },
            400
          );
        }
      } else if (isRawZipMagicBytes(prefixBytes)) {
        await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
        return jsonResponse(
          { ok: false, code: "PLAINTEXT_REJECTED", error: "Unencrypted ZIP bytes detected in uploaded R2 object" },
          400
        );
      }

      if (head.checksums && head.checksums.sha256) {
        const r2ShaHex = bytesToHex(new Uint8Array(head.checksums.sha256));
        if (!constantTimeHexEqual(r2ShaHex, declaredTotalSha)) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
          return jsonResponse(
            { ok: false, code: shaErrCode, error: "R2 object SHA-256 checksum mismatch" },
            400
          );
        }
        sha256VerificationMode = "r2_checksum";
      } else if (verifyFullMultipart) {
        const obj = await r2Bucket.get(session.r2Key);
        if (!obj || !obj.body) {
          return jsonResponse({ ok: false, code: "UPLOAD_INCOMPLETE", error: "Unable to read R2 object body" }, 400);
        }
        const actualSha = await hashReadableStreamSha256Hex(obj.body);
        if (!constantTimeHexEqual(actualSha, declaredTotalSha)) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
          return jsonResponse(
            { ok: false, code: shaErrCode, error: "R2 object SHA-256 integrity mismatch" },
            400
          );
        }
        sha256VerificationMode = "full_digest";
      } else {
        sha256VerificationMode = "r2_sigv4_checksum";
      }
    } else {
      // Collect & verify all part receipts for r2_multipart or kv_binary
      const missingParts = [];
      const partRecs = [];
      let totalBytes = 0;
      if (primaryDb) {
        const d1Parts = await listUploadPartsD1(primaryDb, uploadId);
        const byPartIndex = new Map(d1Parts.map((r) => [r.partIndex, r]));
        for (let i = 0; i < partCount; i += 1) {
          const rec = byPartIndex.get(i);
          if (!rec) {
            missingParts.push(i);
          } else {
            partRecs.push(rec);
            totalBytes += Number(rec.bytes) || 0;
          }
        }
      } else {
        for (let i = 0; i < partCount; i += 1) {
          const rec = await kvReadJson(store, `upload_part:${uploadId}:${i}`);
          if (!rec) {
            missingParts.push(i);
          } else {
            partRecs.push(rec);
            totalBytes += Number(rec.bytes) || 0;
          }
        }
      }
      if (missingParts.length > 0) {
        return jsonResponse(
          {
            ok: false,
            code: "UPLOAD_INCOMPLETE",
            missingParts,
            error: `Missing ${missingParts.length} upload part(s): ${missingParts.slice(0, 8).join(", ")}`,
          },
          400
        );
      }
      if (totalBytes !== declaredTotalBytes) {
        await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
        return jsonResponse(
          {
            ok: false,
            code: sizeErrCode,
            error: `Combined part size (${totalBytes} bytes) does not match declared ${declaredTotalBytes} bytes`,
          },
          400
        );
      }
      partSha256s = partRecs.map((r) => r.sha256);

      if (session.uploadMode === "r2_multipart") {
        if (!r2Bucket || !session.r2Key || !session.r2UploadId) {
          return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "R2 bucket unavailable" }, 503);
        }
        storageBackend = "r2";
        try {
          const mpu = r2Bucket.resumeMultipartUpload(session.r2Key, session.r2UploadId);
          await mpu.complete(
            partRecs.map((r, idx) => ({
              partNumber: idx + 1,
              etag: r.etag,
            }))
          );
        } catch (err) {
          if (await hasCommittedSubmission()) {
            await removeUploadSessionRecord();
            return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
          }
          return jsonResponse(
            { ok: false, code: "R2_MULTIPART_COMPLETE_FAILED", error: `Failed to complete R2 multipart upload: ${err.message || err}` },
            502
          );
        }
        const head = await r2Bucket.head(session.r2Key);
        if (!head || Number(head.size) !== declaredTotalBytes) {
          await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
          return jsonResponse(
            { ok: false, code: sizeErrCode, error: "Completed R2 multipart size mismatch" },
            400
          );
        }
        if (partCount === 1) {
          if (!constantTimeHexEqual(partRecs[0].sha256, declaredTotalSha)) {
            await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
            return jsonResponse(
              { ok: false, code: shaErrCode, error: shaErrMsg },
              400
            );
          }
          sha256VerificationMode = "full_digest";
        } else if (verifyFullMultipart) {
          const obj = await r2Bucket.get(session.r2Key);
          if (!obj || !obj.body) {
            await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
            return jsonResponse(
              { ok: false, code: "UPLOAD_INCOMPLETE", error: "Unable to read completed R2 object body" },
              400
            );
          }
          const actualSha = await hashReadableStreamSha256Hex(obj.body);
          if (!constantTimeHexEqual(actualSha, declaredTotalSha)) {
            await cleanupUploadSession(store, r2Bucket, session, { deleteR2Object: true, primaryDb });
            return jsonResponse(
              { ok: false, code: shaErrCode, error: shaErrMsg },
              400
            );
          }
          sha256VerificationMode = "full_digest";
        } else {
          sha256VerificationMode = isStandard ? "per_part_verified_zip" : "per_part_verified_tee_gcm";
        }
      } else {
        if (!store) {
          return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "KV staging storage unavailable" }, 503);
        }
        // kv_binary: single-pass streaming read from TTL-bounded `upload_bin:` -> promote to `cipher_bin:` / `pkg_bin:`
        // (Peak Worker RAM <= 8 MiB; total KV ops for 64 MiB <= 35 on complete, <= 40 on rollback — safe under Free-tier 50 subrequest cap!)
        storageBackend = "kv-binary";
        if (partCount === 1 && !constantTimeHexEqual(partRecs[0].sha256, declaredTotalSha)) {
          await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
          return jsonResponse(
            { ok: false, code: shaErrCode, error: shaErrMsg },
            400
          );
        }
        const needMultiPartHash = partCount > 1 && verifyFullMultipart;
        const hasher = needMultiPartHash ? createStreamingSha256() : null;
        let promotedCount = 0;
        let hashOk = true;
        try {
          for (let i = 0; i < partCount; i += 1) {
            const rawChunk = await store.get(`upload_bin:${uploadId}:${i}`, "arrayBuffer");
            if (!rawChunk) {
              hashOk = false;
              if (hasher) await hasher.abort();
              if (!(await hasCommittedSubmission())) {
                for (let j = 0; j < promotedCount; j += 1) {
                  await store.delete(`${kvBinPrefix}:${session.submissionId}:${j}`);
                }
              }
              // Staging `upload_part:`/`upload_bin:` keys already expire in 1h; skip deleting them to stay <= 40 KV subreqs.
              await cleanupUploadSession(store, r2Bucket, session, { skipStagingKeyDeletes: true, primaryDb });
              return jsonResponse(
                { ok: false, code: "UPLOAD_INCOMPLETE", error: `KV staging binary chunk ${i} missing` },
                400
              );
            }
            if (hasher) await hasher.update(new Uint8Array(rawChunk));
            await store.put(`${kvBinPrefix}:${session.submissionId}:${i}`, rawChunk, metaPutOpts);
            promotedCount += 1;
          }
          if (hasher) {
            const actualSha = await hasher.digestHex();
            if (!constantTimeHexEqual(actualSha, declaredTotalSha)) {
              hashOk = false;
              if (!(await hasCommittedSubmission())) {
                for (let j = 0; j < promotedCount; j += 1) {
                  await store.delete(`${kvBinPrefix}:${session.submissionId}:${j}`);
                }
              }
              // Delete session key immediately; TTL-bounded staging keys auto-expire in 1h (keeps 64 MiB rollback <= 38 KV subreqs).
              await cleanupUploadSession(store, r2Bucket, session, { skipStagingKeyDeletes: true, primaryDb });
              return jsonResponse(
                { ok: false, code: shaErrCode, error: shaErrMsg },
                400
              );
            }
          }
        } catch (err) {
          if (hasher && hashOk) await hasher.abort().catch(() => {});
          if (promotedCount > 0) {
            try {
              if (!(await hasCommittedSubmission())) {
                for (let j = 0; j < promotedCount; j += 1) {
                  await store.delete(`${kvBinPrefix}:${session.submissionId}:${j}`).catch(() => {});
                }
              }
            } catch {
              // Best-effort cleanup on unexpected promotion failure
            }
          }
          throw err;
        }
        sha256VerificationMode =
          partCount === 1 || needMultiPartHash
            ? "full_digest"
            : isStandard
              ? "per_part_verified_zip"
              : "per_part_verified_tee_gcm";
      }
    }

    // Final re-check of duplicate commit & quota right before committing (atomic SQL RETURNING in D1 primary mode)
    if (await hasCommittedSubmission()) {
      await removeUploadSessionRecord();
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    let newUsed = 0;
    if (primaryDb) {
      const qRes = await deductDailyQuotaD1(primaryDb, {
        teamKey: session.team,
        utc8Day,
        costPoints,
        limit: DAILY_COMPUTE_POINTS_LIMIT,
        nowMs,
      });
      if (!qRes.ok) {
        if (storageBackend === "kv-binary" && store && !(await hasCommittedSubmission())) {
          for (let i = 0; i < partCount; i += 1) {
            await store.delete(`${kvBinPrefix}:${session.submissionId}:${i}`);
          }
        }
        await cleanupUploadSession(store, r2Bucket, session, {
          deleteR2Object: storageBackend === "r2",
          skipStagingKeyDeletes: storageBackend === "kv-binary",
          primaryDb,
        });
        return jsonResponse(
          {
            ok: false,
            code: "QUOTA_EXCEEDED",
            error: `Daily compute-point quota exceeded (${qRes.usedPoints}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${session.board}" requires ${costPoints} pts)`,
            utc8Day,
            usedPointsToday: qRes.usedPoints,
            remainingPointsToday: qRes.remainingPoints,
          },
          429
        );
      }
      newUsed = qRes.usedPoints;
    } else {
      const freshQuotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
      const freshUsed = Number(freshQuotaRec.used) || 0;
      if (freshUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
        if (storageBackend === "kv-binary" && !(await hasCommittedSubmission())) {
          for (let i = 0; i < partCount; i += 1) {
            await store.delete(`${kvBinPrefix}:${session.submissionId}:${i}`);
          }
        }
        await cleanupUploadSession(store, r2Bucket, session, {
          deleteR2Object: storageBackend === "r2",
          skipStagingKeyDeletes: storageBackend === "kv-binary",
        });
        return jsonResponse(
          {
            ok: false,
            code: "QUOTA_EXCEEDED",
            error: `Daily compute-point quota exceeded (${freshUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${session.board}" requires ${costPoints} pts)`,
            utc8Day,
            usedPointsToday: freshUsed,
            remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - freshUsed),
          },
          429
        );
      }
      newUsed = freshUsed + costPoints;
    }

    const receivedAt = new Date(nowMs).toISOString();

    const meta = isStandard
      ? {
          submissionId: session.submissionId,
          status: isBattleBoard ? "queued_qualifier_tt" : "queued_standard_instant",
          privacyMode: PRIVACY_MODE_STANDARD,
          queueTier: QUEUE_TIER_STANDARD,
          payloadKind: "standard_zip",
          standardPrivacyAcknowledged: true,
          enclaveMode,
          phase: seasonPhase,
          board: session.board,
          ...(session.trackId ? { trackId: session.trackId } : {}),
          ...(isSingleSyncEligibleBoard(session.board, { d1Primary: Boolean(primaryDb) })
            ? {
                syncSingleTracks: resolveSyncSingleTracks(session.board, session.syncSingleTracks, {
                  d1Primary: Boolean(primaryDb),
                }),
              }
            : {}),
          team: session.team,
          ...(session.teamDisplay ? { teamDisplay: session.teamDisplay } : {}),
          ...(session.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
          engineId: session.engineId,
          kartId: session.kartId,
          ...(session.driverId ? { driverId: session.driverId } : {}),
          ...(Number.isInteger(session.officialColorId) ? { officialColorId: session.officialColorId } : {}),
          packageBytes: declaredTotalBytes,
          packageSha256: declaredTotalSha,
          storageBackend,
          uploadMode: session.uploadMode,
          sha256VerificationMode,
          ...(session.r2Key ? { r2Key: session.r2Key } : {}),
          partCount,
          ...(partSha256s ? { partSha256s } : {}),
          costPoints,
          retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
          qualifierRequired: isBattleBoard,
          utc8Day,
          receivedAt,
        }
      : {
          submissionId: session.submissionId,
          status: isBattleBoard ? "queued_qualifier_tt" : "queued_ciphertext",
          privacyMode: PRIVACY_MODE_CONFIDENTIAL,
          queueTier: QUEUE_TIER_CONFIDENTIAL,
          payloadKind: "tee_ciphertext",
          nextBatchAtUtc8: computeNextConfidentialBatchUtc8(nowMs),
          enclaveMode,
          phase: seasonPhase,
          board: session.board,
          ...(session.trackId ? { trackId: session.trackId } : {}),
          ...(isSingleSyncEligibleBoard(session.board, { d1Primary: Boolean(primaryDb) })
            ? {
                syncSingleTracks: resolveSyncSingleTracks(session.board, session.syncSingleTracks, {
                  d1Primary: Boolean(primaryDb),
                }),
              }
            : {}),
          team: session.team,
          ...(session.teamDisplay ? { teamDisplay: session.teamDisplay } : {}),
          ...(session.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
          engineId: session.engineId,
          kartId: session.kartId,
          ...(session.driverId ? { driverId: session.driverId } : {}),
          ...(Number.isInteger(session.officialColorId) ? { officialColorId: session.officialColorId } : {}),
          envelopeSchema: session.envelopeSchema,
          measurementSha256: String(session.measurementSha256 || ""),
          ...(session.launchMeasurementSha384 ? { launchMeasurementSha384: String(session.launchMeasurementSha384) } : {}),
          ciphertextBytes: declaredTotalBytes,
          ciphertextSha256: declaredTotalSha,
          storageBackend,
          uploadMode: session.uploadMode,
          sha256VerificationMode,
          ...(session.r2Key ? { r2Key: session.r2Key } : {}),
          partCount,
          ...(partSha256s ? { partSha256s } : {}),
          costPoints,
          retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
          qualifierRequired: isBattleBoard,
          utc8Day,
          receivedAt,
        };

    const completeHdrJson = !isStandard && session.envelopeHeader ? JSON.stringify(session.envelopeHeader) : null;
    if (!primaryDb && !isStandard && store && completeHdrJson) {
      await store.put(`cipher_hdr:${session.submissionId}`, completeHdrJson, metaPutOpts);
    }
    // Delete upload session record immediately (staging `upload_part:`/`upload_bin:` keys also auto-expire in 1 h)
    await removeUploadSessionRecord();
    if (primaryDb) {
      await upsertBlobAndSubmissionD1(primaryDb, meta, {
        envelopeHeaderJson: completeHdrJson,
        quotaUsedPoints: newUsed,
        utc8Day,
        nowMs,
      });
      if (isStandard) {
        triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
      }
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        if (!isStandard && completeHdrJson) {
          await kv.put(`cipher_hdr:${session.submissionId}`, completeHdrJson, metaPutOpts);
        }
        await kv.put(`meta:${session.submissionId}`, JSON.stringify(meta), metaPutOpts);
        await kv.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
          expirationTtl: 48 * 3600,
        });
        const idxKey = `team_subs:${session.team}`;
        const existing = (await kvReadJson(kv, idxKey)) || [];
        existing.push(session.submissionId);
        await kv.put(idxKey, JSON.stringify(existing.slice(-200)));
        if (isStandard) {
          await enqueueStandardJudgeJob(kv, meta);
        } else {
          await enqueueConfidentialJudgeJob(kv, meta);
        }
      });
    } else {
      await store.put(`meta:${session.submissionId}`, JSON.stringify(meta), metaPutOpts);
      await store.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
        expirationTtl: 48 * 3600,
      });
      const idxKey = `team_subs:${session.team}`;
      const existing = (await kvReadJson(store, idxKey)) || [];
      existing.push(session.submissionId);
      await store.put(idxKey, JSON.stringify(existing.slice(-200)));
      if (isStandard) {
        await enqueueStandardJudgeJob(store, meta);
        triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
      } else {
        await enqueueConfidentialJudgeJob(store, meta);
      }
      await scheduleD1ShadowSync(env, ctx, (db) =>
        upsertBlobAndSubmissionD1(db, meta, {
          envelopeHeaderJson: completeHdrJson,
          quotaUsedPoints: newUsed,
          utc8Day,
          nowMs,
        })
      );
    }

    return jsonResponse(
      {
        ok: true,
        ...meta,
        usedPointsToday: newUsed,
        remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - newUsed),
      },
      201
    );
  }

  // 5d. Binary / R2 Upload — Abort Uncommitted Session & Clean Up Partial Storage
  const abortMatch = pathname.match(/^\/v1\/submissions\/uploads\/([^/]+)$/);
  if (req.method === "DELETE" && abortMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const uploadId = safeDecodePathParam(abortMatch[1]);
    if (!uploadId || !VALID_UPLOAD_ID_RX.test(uploadId)) {
      return jsonResponse({ ok: false, code: "INVALID_UPLOAD_ID", error: "Invalid uploadId" }, 400);
    }
    const session = primaryDb
      ? await getUploadSessionD1(primaryDb, uploadId)
      : await kvReadJson(store, `upload:${uploadId}`);
    if (!session) {
      return jsonResponse({ ok: false, code: "UPLOAD_NOT_FOUND", error: "Upload session not found" }, 404);
    }
    if (auth.role === "team" && session.team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot abort another team's upload" }, 403);
    }
    // Never abort or delete an already-committed submission under KV eventual consistency
    const abortCommitted = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, session.submissionId)
      : await kvReadJson(store, `meta:${session.submissionId}`);
    if (abortCommitted) {
      if (primaryDb) await deleteUploadSessionD1(primaryDb, uploadId);
      else if (store) await store.delete(`upload:${uploadId}`);
      return jsonResponse({ ok: false, code: "UPLOAD_ALREADY_COMPLETED", error: "Upload already finalized" }, 409);
    }
    await cleanupUploadSession(store, r2Bucket, session, { primaryDb });
    return jsonResponse({ ok: true, uploadId, aborted: true });
  }

  // 6. Submission metadata receipt & one-click delete (authenticated via team token, admin token, or portal session + owner check)
  const subMatch = pathname.match(/^\/v1\/submissions\/([^/]+)$/);
  if (subMatch) {
    const auth = await authenticateBearerOrSessionRequest(req, env, store, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const submissionId = safeDecodePathParam(subMatch[1]);
    if (!submissionId || !VALID_SUB_ID_RX.test(submissionId)) {
      return jsonResponse({ ok: false, error: "Invalid submissionId" }, 400);
    }
    const primaryDb = getPrimaryD1(env);
    const meta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, submissionId)
      : await kvReadJson(store, `meta:${submissionId}`);
    if (!meta) return jsonResponse({ ok: false, error: "Submission not found" }, 404);
    if (!isAuthorizedForTeam(auth, meta.team)) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot access another team's submission" },
        403
      );
    }
    if (req.method === "GET") {
      return jsonResponse({ ok: true, submission: meta });
    }
    if (req.method === "DELETE") {
      if (primaryDb) {
        const blobId = meta.blobId || submissionId;
        if (meta.storageBackend === "r2") {
          const bSum = await getBlobRefSummaryD1(primaryDb, blobId);
          if ((!bSum || bSum.refCount <= 1) && (!r2Bucket || !meta.r2Key)) {
            return jsonResponse(
              {
                ok: false,
                code: "R2_STORAGE_UNAVAILABLE",
                error: "Cannot purge R2-backed submission: ARENA_R2 binding is unavailable",
              },
              503
            );
          }
        }
        const delD1 = await deleteSubmissionRelationalD1(primaryDb, submissionId, nowMs);
        if (!delD1.deleted) {
          return jsonResponse({ ok: false, error: "Submission not found" }, 404);
        }
        if (delD1.canDeleteBackingBlob) {
          const blobDelRes = await deleteBackingBlobFromStorage(store, r2Bucket, {
            blobId: delD1.blobId,
            storageBackend: (delD1.blobMeta && delD1.blobMeta.storage_backend) || meta.storageBackend,
            payloadKind: (delD1.blobMeta && delD1.blobMeta.payload_kind) || meta.payloadKind,
            partCount: (delD1.blobMeta && delD1.blobMeta.part_count) || meta.partCount,
            cipherChunks: (delD1.blobMeta && delD1.blobMeta.cipher_chunks) || meta.cipherChunks,
            r2Key: delD1.r2Key || meta.r2Key,
          });
          if (!blobDelRes.ok) {
            return jsonResponse(
              { ok: false, code: blobDelRes.code, error: blobDelRes.error },
              blobDelRes.status || 503
            );
          }
        }
        await scheduleKvFallbackMirror(env, ctx, async (kv) => {
          await deleteSubmissionFromStore(kv, { delete: async () => {} }, submissionId, { nowMs });
        });
        return jsonResponse({ ok: true, submissionId, purged: true, blobDeleted: delD1.canDeleteBackingBlob });
      }
      const delRes = await deleteSubmissionFromStore(store, r2Bucket, submissionId, { nowMs });
      if (!delRes.ok) {
        return jsonResponse({ ok: false, code: delRes.code, error: delRes.error }, delRes.status || 500);
      }
      await scheduleD1ShadowSync(env, ctx, (db) => deleteSubmissionRelationalD1(db, submissionId, nowMs));
      return jsonResponse({ ok: true, submissionId, purged: true, blobDeleted: delRes.blobDeleted !== false });
    }
  }

  // 6b. Reuse an already-uploaded model package to enter another board / track (zero re-upload; refcounted blob)
  const enterMatch = pathname.match(/^\/v1\/submissions\/([^/]+)\/enter$/);
  if (req.method === "POST" && enterMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const sourceSubmissionId = safeDecodePathParam(enterMatch[1]);
    if (!sourceSubmissionId || !VALID_SUB_ID_RX.test(sourceSubmissionId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Invalid source submissionId" }, 400);
    }
    const sourceMeta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, sourceSubmissionId)
      : await kvReadJson(store, `meta:${sourceSubmissionId}`);
    if (!sourceMeta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Source submission not found" }, 404);
    }
    if (auth.role === "team" && sourceMeta.team !== auth.team) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot reuse another team's submission" },
        403
      );
    }

    const bounded = await readBoundedTextBody(req, 16 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Request body exceeds 16 KiB" }, 413);
    }
    let body;
    try {
      body = bounded.text.trim() ? JSON.parse(bounded.text) : {};
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }

    const board = String((body && body.board) || "").trim();
    if (!Object.prototype.hasOwnProperty.call(BOARD_COSTS, board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid board "${board}" (allowed: ${Object.keys(BOARD_COSTS).join(", ")})`,
        },
        400
      );
    }
    const isStandard = sourceMeta.privacyMode === PRIVACY_MODE_STANDARD;
    if (!isStandard && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; Stage 0 warmup currently accepts Standard Instant uploads (--privacy standard).",
        },
        503
      );
    }
    if (sourceMeta.submissionKind === "tas" && BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "TAS_BATTLE_FORBIDDEN",
          error: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${board}")`,
        },
        400
      );
    }
    if (BATTLE_BOARD_IDS.has(board) && !isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; Stage 0 warmup currently accepts Time Trial boards only (single_tt, weekly_tt, classic_tt, hard_tt, popular_tt, all_tt).`,
        },
        503
      );
    }
    if (!isStandard) {
      let activeMeas256 = expectedMeas256;
      let activeMeas384 = expectedMeas384;
      const liveSnap = await resolveActiveConfidentialSnapshot(store, env, enclaveMode);
      if (liveSnap) {
        activeMeas256 = String(liveSnap.measurementSha256 || "").trim().toLowerCase();
        activeMeas384 = String(liveSnap.launchMeasurementSha384 || "").trim().toLowerCase();
      } else if (enclaveMode === "sev_snp_live") {
        return jsonResponse(
          {
            ok: false,
            code: "LIVE_ATTESTATION_NOT_PUBLISHED",
            error: "Live AMD SEV-SNP hardware attestation snapshot has not been published to gateway KV yet",
          },
          503
        );
      }
      const measCheck = verifyEnvelopeMeasurements(
        {
          isJudgeSchema: sourceMeta.envelopeSchema !== LEGACY_TEE_ENVELOPE_SCHEMA,
          envMeas256: String(sourceMeta.measurementSha256 || ""),
          envMeas384: String(sourceMeta.launchMeasurementSha384 || ""),
        },
        activeMeas256,
        activeMeas384
      );
      if (!measCheck.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "MEASUREMENT_MISMATCH",
            error: "Source confidential envelope TEE measurement does not match active judge enclave",
          },
          409
        );
      }
    }

    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String((body && body.trackId) || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          { ok: false, code: "INVALID_TRACK_ID", error: `Invalid or excluded trackId "${rawTrack}" for single_tt` },
          400
        );
      }
      trackId = rawTrack;
    }

    const blobCheck = await verifyBackingBlobExists(store, r2Bucket, sourceMeta);
    if (!blobCheck.ok) {
      return jsonResponse({ ok: false, code: blobCheck.code, error: blobCheck.error }, blobCheck.status);
    }
    const blobId = blobCheck.blobId;
    const refsKey = `blob_refs:${blobId}`;
    let existingRefsRec = null;
    let existingRefs = [sourceMeta.submissionId];
    let d1BlobSummary = null;
    if (primaryDb) {
      d1BlobSummary = await getBlobRefSummaryD1(primaryDb, blobId);
      const activeCount = d1BlobSummary ? Math.max(1, d1BlobSummary.refCount) : 1;
      if (activeCount >= MAX_BLOB_REFS) {
        return jsonResponse(
          { ok: false, code: "MAX_MODEL_REUSE_EXCEEDED", error: `Model payload reached max reuse limit (${MAX_BLOB_REFS})` },
          409
        );
      }
    } else {
      existingRefsRec = parseBlobRefsRecord(await kvReadJson(store, refsKey));
      existingRefs = existingRefsRec ? existingRefsRec.refs : [sourceMeta.submissionId];
      if (existingRefs.length >= MAX_BLOB_REFS) {
        return jsonResponse(
          { ok: false, code: "MAX_MODEL_REUSE_EXCEEDED", error: `Model payload reached max reuse limit (${MAX_BLOB_REFS})` },
          409
        );
      }
    }

    const team = sourceMeta.team;
    const costPoints = BOARD_COSTS[board];
    const utc8Day = getUtc8DateKey(nowMs);
    const quotaKey = `quota:${team}:${utc8Day}`;
    let newUsed = 0;
    if (primaryDb) {
      const qRes = await deductDailyQuotaD1(primaryDb, {
        teamKey: team,
        utc8Day,
        costPoints,
        limit: DAILY_COMPUTE_POINTS_LIMIT,
        nowMs,
      });
      if (!qRes.ok) {
        return jsonResponse(
          {
            ok: false,
            code: "QUOTA_EXCEEDED",
            error: `Daily compute-point quota exceeded (${qRes.usedPoints}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
            utc8Day,
            usedPointsToday: qRes.usedPoints,
            remainingPointsToday: qRes.remainingPoints,
          },
          429
        );
      }
      newUsed = qRes.usedPoints;
    } else {
      const quotaRec = (await kvReadJson(store, quotaKey)) || { used: 0 };
      const prevUsed = Number(quotaRec.used) || 0;
      if (prevUsed + costPoints > DAILY_COMPUTE_POINTS_LIMIT) {
        return jsonResponse(
          {
            ok: false,
            code: "QUOTA_EXCEEDED",
            error: `Daily compute-point quota exceeded (${prevUsed}/${DAILY_COMPUTE_POINTS_LIMIT}, board "${board}" requires ${costPoints} pts)`,
            utc8Day,
            usedPointsToday: prevUsed,
            remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - prevUsed),
          },
          429
        );
      }
      newUsed = prevUsed + costPoints;
    }

    const isBattleBoard = BATTLE_BOARD_IDS.has(board);
    const syncEligible = isSingleSyncEligibleBoard(board, { d1Primary: Boolean(primaryDb) });
    const syncSingleTracks = resolveSyncSingleTracks(board, body && body.syncSingleTracks, {
      d1Primary: Boolean(primaryDb),
    });
    const submissionId = `sub_${utc8Day.replace(/-/g, "")}_${randomHex(8)}`;
    const receivedAt = new Date(nowMs).toISOString();
    const metaPutOpts = isBattleBoard ? undefined : { expirationTtl: RETENTION_TTL_SECONDS };

    // Monotonic permanence: once any reference on this blob is permanent, blob & blob_refs NEVER downgrade back to TTL.
    // On non-permanent TT->TT reuse, refresh KV backing blob & cipher_hdr TTL so blob lives as long as new meta!
    const alreadyPermanent = Boolean(
      (primaryDb ? d1BlobSummary && d1BlobSummary.isPermanent : existingRefsRec && existingRefsRec.permanent) ||
        sourceMeta.retentionPolicy === "permanent_until_purge"
    );
    const keepRefsPermanent = alreadyPermanent || isBattleBoard;
    if (store) {
      await refreshOrPromoteBlobRetention(store, sourceMeta, {
        makePermanent: keepRefsPermanent,
        alreadyPermanent,
      });
    }
    if (primaryDb) {
      await promoteBlobPermanenceD1(primaryDb, blobId, {
        makePermanent: keepRefsPermanent,
        nowMs,
      });
    }

    const meta = {
      submissionId,
      sourceSubmissionId: sourceMeta.submissionId,
      blobId,
      status: isBattleBoard ? "queued_qualifier_tt" : isStandard ? "queued_standard_instant" : "queued_ciphertext",
      privacyMode: sourceMeta.privacyMode,
      queueTier: isStandard ? QUEUE_TIER_STANDARD : QUEUE_TIER_CONFIDENTIAL,
      payloadKind: sourceMeta.payloadKind,
      ...(isStandard ? { standardPrivacyAcknowledged: true } : { nextBatchAtUtc8: computeNextConfidentialBatchUtc8(nowMs) }),
      enclaveMode,
      phase: seasonPhase,
      board,
      ...(trackId ? { trackId } : {}),
      ...(syncEligible ? { syncSingleTracks } : {}),
      team,
      ...(sourceMeta.teamDisplay ? { teamDisplay: sourceMeta.teamDisplay } : {}),
      ...(sourceMeta.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
      engineId: sourceMeta.engineId || "rekart_phys",
      kartId: sourceMeta.kartId || null,
      ...(sourceMeta.driverId ? { driverId: sourceMeta.driverId } : {}),
      ...(Number.isInteger(sourceMeta.officialColorId) ? { officialColorId: sourceMeta.officialColorId } : {}),
      ...(isStandard
        ? { packageBytes: sourceMeta.packageBytes, packageSha256: sourceMeta.packageSha256 }
        : {
            envelopeSchema: sourceMeta.envelopeSchema,
            measurementSha256: String(sourceMeta.measurementSha256 || ""),
            ...(sourceMeta.launchMeasurementSha384
              ? { launchMeasurementSha384: String(sourceMeta.launchMeasurementSha384) }
              : {}),
            ciphertextBytes: sourceMeta.ciphertextBytes,
            ciphertextSha256: sourceMeta.ciphertextSha256,
          }),
      storageBackend: sourceMeta.storageBackend,
      uploadMode: "model_reuse",
      sha256VerificationMode: sourceMeta.sha256VerificationMode || "full_digest",
      ...(sourceMeta.r2Key ? { r2Key: sourceMeta.r2Key } : {}),
      ...(Number.isFinite(Number(sourceMeta.partCount)) ? { partCount: Number(sourceMeta.partCount) } : {}),
      ...(Number.isFinite(Number(sourceMeta.cipherChunks)) ? { cipherChunks: Number(sourceMeta.cipherChunks) } : {}),
      costPoints,
      retentionPolicy: isBattleBoard ? "permanent_until_purge" : "ttl_45d",
      qualifierRequired: isBattleBoard,
      utc8Day,
      receivedAt,
    };

    if (primaryDb) {
      await upsertBlobAndSubmissionD1(primaryDb, meta, {
        quotaUsedPoints: newUsed,
        utc8Day,
        nowMs,
      });
      if (isStandard) {
        triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
      }
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        const kvRefsRec = parseBlobRefsRecord(await kvReadJson(kv, refsKey));
        const kvExistingRefs = kvRefsRec ? kvRefsRec.refs : [sourceMeta.submissionId];
        const nextRefs = Array.from(new Set([...kvExistingRefs, sourceMeta.submissionId, submissionId]));
        await kv.put(
          refsKey,
          JSON.stringify({ permanent: keepRefsPermanent, refs: nextRefs }),
          keepRefsPermanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS }
        );
        await kv.put(`meta:${submissionId}`, JSON.stringify(meta), metaPutOpts);
        await kv.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
          expirationTtl: 48 * 3600,
        });
        const idxKey = `team_subs:${team}`;
        const existingSubs = (await kvReadJson(kv, idxKey)) || [];
        existingSubs.push(submissionId);
        await kv.put(idxKey, JSON.stringify(existingSubs.slice(-200)));
        if (isStandard) {
          await enqueueStandardJudgeJob(kv, meta);
        } else {
          await enqueueConfidentialJudgeJob(kv, meta);
        }
      });
    } else {
      const nextRefs = Array.from(new Set([...existingRefs, sourceMeta.submissionId, submissionId]));
      await store.put(
        refsKey,
        JSON.stringify({ permanent: keepRefsPermanent, refs: nextRefs }),
        keepRefsPermanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS }
      );
      await store.put(`meta:${submissionId}`, JSON.stringify(meta), metaPutOpts);
      await store.put(quotaKey, JSON.stringify({ used: newUsed, updatedAt: receivedAt }), {
        expirationTtl: 48 * 3600,
      });
      const idxKey = `team_subs:${team}`;
      const existingSubs = (await kvReadJson(store, idxKey)) || [];
      existingSubs.push(submissionId);
      await store.put(idxKey, JSON.stringify(existingSubs.slice(-200)));

      if (isStandard) {
        await enqueueStandardJudgeJob(store, meta);
        triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, meta);
      } else {
        await enqueueConfidentialJudgeJob(store, meta);
      }
      await scheduleD1ShadowSync(env, ctx, (db) =>
        upsertBlobAndSubmissionD1(db, meta, {
          quotaUsedPoints: newUsed,
          utc8Day,
          nowMs,
        })
      );
    }

    return jsonResponse(
      {
        ok: true,
        reusedFrom: sourceMeta.submissionId,
        ...meta,
        usedPointsToday: newUsed,
        remainingPointsToday: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - newUsed),
      },
      201
    );
  }

  return null;
}
