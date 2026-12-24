import {
  buildBattleEntryHighlight,
  normalizeDecisionStepDtMs,
  recordHighlightEvent,
} from "../../record-events.mjs";
import {
  BATTLE_BOARD_IDS,
  DAILY_COMPUTE_POINTS_LIMIT,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
  VALID_SUB_ID_RX,
  isBattleBoardsOpen,
  isConfidentialChannelOpen,
  isValidTeamSlug,
  normalizeBoardId,
} from "../config/constants.mjs";
import {
  authenticateBearerOrSessionRequest,
  authenticateBearerRequest,
  isAuthorizedForTeam,
} from "../domain/auth-teams.mjs";
import {
  loadBattlePoolDoc,
  normalizeTasTag,
  removeTeamFromBattlePool,
  upsertBattlePoolSlot,
} from "../domain/leaderboards.mjs";
import {
  deleteBackingBlobFromStorage,
  deleteSubmissionFromStore,
  estimateSubmissionDeleteKvOps,
} from "../domain/submissions.mjs";
import {
  jsonResponse,
  kvReadJson,
  readBoundedTextBody,
  safeDecodePathParam,
} from "../lib/http.mjs";
import { getUtc8DateKey } from "../lib/time-utc8.mjs";
import { verifyBackingBlobExists } from "../storage/blobs.mjs";
import {
  listTeamEligibleBattleSubmissionsD1,
  listTeamSubmissionIdsD1,
  listTeamSubmissionsD1,
  loadBattlePoolDocD1,
  loadSubmissionMetaD1,
  recordHighlightEventD1,
} from "../storage/d1-queries.mjs";
import {
  deleteSubmissionRelationalD1,
  getDailyQuotaD1,
  getPrimaryD1,
  recordHighlightAndOutboxD1,
  removeBattlePoolSlotD1,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  upsertBattlePoolSlotD1,
} from "../storage/d1-repository.mjs";
import { removeManySubmissionsFromJudgeQueue } from "../storage/judge-queue.mjs";

export async function handleTeamRoutes(reqCtx) {
  const { req, env, ctx, nowMs, url, pathname, store, r2Bucket, seasonPhase } = reqCtx;

  // 6c. List all live submissions & active battle slots for a team (authenticated via team token, admin token, or portal session + owner check)
  const listSubsMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/submissions$/);
  if (req.method === "GET" && listSubsMatch) {
    const auth = await authenticateBearerOrSessionRequest(req, env, store, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawTeam = safeDecodePathParam(listSubsMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (!isAuthorizedForTeam(auth, team)) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot inspect another team's submissions" }, 403);
    }
    const boardFilterRaw = url.searchParams.get("board");
    const boardFilter = boardFilterRaw ? normalizeBoardId(boardFilterRaw) : null;
    if (boardFilterRaw && !boardFilter) {
      return jsonResponse({ ok: false, code: "INVALID_BOARD", error: `Invalid board filter "${boardFilterRaw}"` }, 400);
    }
    const statusFilter = String(url.searchParams.get("status") || "").trim();
    const limitParam = url.searchParams.get("limit");
    const limitRaw = limitParam !== null && limitParam.trim() !== "" ? Number(limitParam) : NaN;
    const maxLimit = primaryDb ? 100 : 40;
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(maxLimit, Math.trunc(limitRaw))) : 25;

    const activeBattleSlots = {};
    for (const b of BATTLE_BOARD_IDS) {
      const poolDoc = primaryDb
        ? await loadBattlePoolDocD1(primaryDb, seasonPhase, b)
        : await loadBattlePoolDoc(store, seasonPhase, b);
      activeBattleSlots[b] = poolDoc.slots[team] || null;
    }

    const utc8Day = getUtc8DateKey(nowMs);
    const quotaUsed = primaryDb
      ? await getDailyQuotaD1(primaryDb, team, utc8Day)
      : Number(((await kvReadJson(store, `quota:${team}:${utc8Day}`)) || { used: 0 }).used) || 0;
    const quota = {
      utc8Day,
      limit: DAILY_COMPUTE_POINTS_LIMIT,
      used: quotaUsed,
      remaining: Math.max(0, DAILY_COMPUTE_POINTS_LIMIT - quotaUsed),
    };

    const submissions = [];
    if (primaryDb) {
      const metas = await listTeamSubmissionsD1(primaryDb, {
        teamKey: team,
        board: boardFilter,
        status: statusFilter || null,
        limit,
      });
      for (const m of metas) {
        const isActiveBattle = Boolean(
          BATTLE_BOARD_IDS.has(m.board) &&
            activeBattleSlots[m.board] &&
            activeBattleSlots[m.board].submissionId === m.submissionId
        );
        submissions.push({ ...m, isActiveBattle });
      }
    } else {
      const ids = (await kvReadJson(store, `team_subs:${team}`)) || [];
      const recentIds = Array.isArray(ids) ? ids.slice(-limit).reverse() : [];
      for (const id of recentIds) {
        const m = await kvReadJson(store, `meta:${id}`);
        if (!m) continue;
        if (boardFilter && m.board !== boardFilter) continue;
        if (statusFilter && m.status !== statusFilter) continue;
        const isActiveBattle = Boolean(
          BATTLE_BOARD_IDS.has(m.board) &&
            activeBattleSlots[m.board] &&
            activeBattleSlots[m.board].submissionId === m.submissionId
        );
        submissions.push({ ...m, isActiveBattle });
      }
    }

    return jsonResponse(
      {
        ok: true,
        team,
        phase: seasonPhase,
        count: submissions.length,
        quota,
        activeBattleSlots,
        submissions,
      },
      200,
      { Vary: "Authorization" }
    );
  }

  // 6d. Team Battle Slots — inspect active 8-car battle assignments across all battle boards
  const battleSlotsListMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/battle-slots$/);
  if (req.method === "GET" && battleSlotsListMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawTeam = safeDecodePathParam(battleSlotsListMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot inspect another team's battle slots" }, 403);
    }

    const slots = {};
    for (const b of BATTLE_BOARD_IDS) {
      const poolDoc = primaryDb
        ? await loadBattlePoolDocD1(primaryDb, seasonPhase, b)
        : await loadBattlePoolDoc(store, seasonPhase, b);
      slots[b] = poolDoc.slots[team] || null;
    }

    const eligibleByBoard = { battle_single: [], battle_classic: [], battle_hard: [], battle_popular: [] };
    const candidateMetas = [];
    if (primaryDb) {
      candidateMetas.push(
        ...(await listTeamEligibleBattleSubmissionsD1(primaryDb, { teamKey: team, phase: seasonPhase, limit: 80 }))
      );
    } else {
      const ids = (await kvReadJson(store, `team_subs:${team}`)) || [];
      // Stay strictly under 50 subrequest cap (4 pools + 1 idx + <=40 metas = 45) and current phase only
      for (const id of (Array.isArray(ids) ? ids.slice(-40).reverse() : [])) {
        const m = await kvReadJson(store, `meta:${id}`);
        if (m) candidateMetas.push(m);
      }
    }
    for (const m of candidateMetas) {
      if (
        !m ||
        (m.phase || "phase0_prep") !== seasonPhase ||
        !BATTLE_BOARD_IDS.has(m.board) ||
        m.status !== "scored" ||
        !m.evaluation ||
        m.evaluation.passed !== true
      ) {
        continue;
      }
      eligibleByBoard[m.board].push({
        submissionId: m.submissionId,
        kartId: m.kartId || null,
        privacyMode: m.privacyMode,
        qualifierTimeMs: m.evaluation.finishTimeMs,
        tasTag: normalizeTasTag(m.evaluation.tasTag),
        decisionStepDtMs: normalizeDecisionStepDtMs(
          m.evaluation.decisionStepDtMs ?? (m.evaluation.metrics && m.evaluation.metrics.decisionStepDtMs),
          16
        ),
        evaluatedAt: m.evaluation.evaluatedAt || m.receivedAt,
        isActive: Boolean(slots[m.board] && slots[m.board].submissionId === m.submissionId),
      });
    }

    return jsonResponse({
      ok: true,
      team,
      phase: seasonPhase,
      battleBoardsOpen: isBattleBoardsOpen(env),
      slots,
      eligibleByBoard,
    });
  }

  // 6e. Switch or withdraw a team's active 8-car battle model for a specific battle board
  const battleSlotBoardMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/battle-slots\/([^/]+)$/);
  if (battleSlotBoardMatch && (req.method === "PUT" || req.method === "DELETE")) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const primaryDb = getPrimaryD1(env);
    if (!store && !primaryDb) {
      return jsonResponse({ ok: false, code: "STORAGE_UNAVAILABLE", error: "Gateway storage unavailable" }, 503);
    }
    const rawTeam = safeDecodePathParam(battleSlotBoardMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Cannot modify another team's battle slot" }, 403);
    }
    const rawBoard = safeDecodePathParam(battleSlotBoardMatch[2]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        {
          ok: false,
          code: "INVALID_BOARD",
          error: `Invalid battle board "${rawBoard}" (allowed: ${[...BATTLE_BOARD_IDS].join(", ")})`,
        },
        400
      );
    }

    if (req.method === "DELETE") {
      const removed = await removeTeamFromBattlePool(store, { phase: seasonPhase, board, team }, nowMs, {
        env,
        ctx,
      });
      if (!primaryDb) {
        await scheduleD1ShadowSync(env, ctx, (db) =>
          removeBattlePoolSlotD1(db, { phase: seasonPhase, board, teamKey: team })
        );
      }
      return jsonResponse({ ok: true, team, board, withdrawn: true, hadActiveModel: removed });
    }

    if (!isBattleBoardsOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "BATTLE_BOARD_NOT_OPEN_YET",
          error: `Battle board "${board}" opens in Stage 1; battle slots cannot be activated during Stage 0 warmup.`,
        },
        503
      );
    }

    const bounded = await readBoundedTextBody(req, 8 * 1024);
    if (!bounded.ok) {
      return jsonResponse({ ok: false, code: "BODY_TOO_LARGE", error: "Request body exceeds 8 KiB" }, 413);
    }
    let body;
    try {
      body = JSON.parse(bounded.text);
    } catch (err) {
      return jsonResponse({ ok: false, code: "INVALID_JSON", error: `Invalid JSON: ${err.message}` }, 400);
    }
    const targetSubId = String((body && body.submissionId) || "").trim();
    if (!targetSubId || !VALID_SUB_ID_RX.test(targetSubId)) {
      return jsonResponse({ ok: false, code: "INVALID_SUBMISSION_ID", error: "Valid submissionId is required" }, 400);
    }
    const targetMeta = primaryDb
      ? await loadSubmissionMetaD1(primaryDb, targetSubId)
      : await kvReadJson(store, `meta:${targetSubId}`);
    if (!targetMeta) {
      return jsonResponse({ ok: false, code: "SUBMISSION_NOT_FOUND", error: "Submission not found" }, 404);
    }
    if (targetMeta.team !== team) {
      return jsonResponse({ ok: false, code: "TEAM_FORBIDDEN", error: "Submission belongs to another team" }, 403);
    }
    if ((targetMeta.phase || "phase0_prep") !== seasonPhase) {
      return jsonResponse(
        {
          ok: false,
          code: "PHASE_MISMATCH",
          error: `Submission "${targetSubId}" belongs to phase "${targetMeta.phase || "phase0_prep"}", not active phase "${seasonPhase}"`,
        },
        409
      );
    }
    if (targetMeta.privacyMode !== PRIVACY_MODE_STANDARD && !isConfidentialChannelOpen(env)) {
      return jsonResponse(
        {
          ok: false,
          code: "CONFIDENTIAL_CHANNEL_NOT_OPEN_YET",
          error:
            "Confidential hardware-encrypted channel opens in Stage 1; cannot activate confidential battle model before channel opens.",
        },
        503
      );
    }
    if (targetMeta.board !== board) {
      return jsonResponse(
        {
          ok: false,
          code: "BOARD_MISMATCH",
          error: `Submission "${targetSubId}" was evaluated for "${targetMeta.board}", not "${board}" — enter "${board}" first via POST /v1/submissions/${targetSubId}/enter`,
        },
        400
      );
    }
    if (targetMeta.status !== "scored" || !targetMeta.evaluation || targetMeta.evaluation.passed !== true) {
      return jsonResponse(
        {
          ok: false,
          code: "QUALIFIER_NOT_PASSED",
          error: `Submission "${targetSubId}" has not passed the "${board}" Time Trial qualifier yet (status="${targetMeta.status}")`,
        },
        409
      );
    }
    const blobCheck = await verifyBackingBlobExists(store, r2Bucket, targetMeta);
    if (!blobCheck.ok) {
      return jsonResponse({ ok: false, code: blobCheck.code, error: blobCheck.error }, blobCheck.status);
    }
    const slotRes = await upsertBattlePoolSlot(
      store,
      {
        phase: seasonPhase,
        board,
        team,
        submissionId: targetMeta.submissionId,
        blobId: blobCheck.blobId,
        kartId: targetMeta.kartId || null,
        driverId: targetMeta.driverId || null,
        officialColorId: Number.isInteger(targetMeta.officialColorId) ? targetMeta.officialColorId : null,
        privacyMode: targetMeta.privacyMode,
        qualifierTimeMs: targetMeta.evaluation.finishTimeMs,
        tasTag: targetMeta.evaluation.tasTag,
        decisionStepDtMs:
          targetMeta.evaluation.decisionStepDtMs ??
          (targetMeta.evaluation.metrics && targetMeta.evaluation.metrics.decisionStepDtMs) ??
          null,
        activatedAt: new Date(nowMs).toISOString(),
      },
      nowMs,
      { env, ctx }
    );
    if (slotRes) {
      delete slotRes.slotRecord;
    }
    let highlightPublished = null;
    if (slotRes && slotRes.changed) {
      const entryHl = buildBattleEntryHighlight({
        phase: seasonPhase,
        board,
        team: slotRes.team,
        kartId: targetMeta.kartId || null,
        decisionStepDtMs: slotRes.decisionStepDtMs,
        activeCount: slotRes.activeCount,
        isUpdate: !slotRes.isNewEntrant,
        evaluatedAt: new Date(nowMs).toISOString(),
        nowMs,
      });
      if (entryHl) {
        const hlRes = primaryDb
          ? await recordHighlightEventD1(primaryDb, seasonPhase, entryHl, env, nowMs)
          : await recordHighlightEvent(store, seasonPhase, entryHl, nowMs);
        if (hlRes && hlRes.recorded) {
          highlightPublished = hlRes.event;
          if (primaryDb) {
            await scheduleKvFallbackMirror(env, ctx, (kv) =>
              recordHighlightEvent(kv, seasonPhase, highlightPublished, nowMs)
            );
          }
        }
      }
    }
    if (!primaryDb) {
      await scheduleD1ShadowSync(env, ctx, async (db) => {
        await upsertBattlePoolSlotD1(
          db,
          {
            phase: seasonPhase,
            board,
            slot: {
              teamKey: team,
              team: slotRes ? slotRes.team : team,
              submissionId: targetMeta.submissionId,
              blobId: blobCheck.blobId,
              kartId: targetMeta.kartId || null,
              driverId: targetMeta.driverId || null,
              officialColorId: Number.isInteger(targetMeta.officialColorId) ? targetMeta.officialColorId : null,
              privacyMode: targetMeta.privacyMode,
              qualifierTimeMs: targetMeta.evaluation.finishTimeMs,
              tasTag: targetMeta.evaluation.tasTag,
              decisionStepDtMs: slotRes ? slotRes.decisionStepDtMs : 16,
              activatedAt: new Date(nowMs).toISOString(),
            },
          },
          nowMs
        );
        if (highlightPublished) {
          await recordHighlightAndOutboxD1(db, { phase: seasonPhase, event: highlightPublished, nowMs });
        }
      });
    }
    return jsonResponse({ ok: true, slot: slotRes, ...(highlightPublished ? { highlight: highlightPublished } : {}) });
  }

  // 7. One-click irreversible purge for all ciphertexts of a team (authenticated + owner check)
  const purgeMatch = pathname.match(/^\/v1\/teams\/([^/]+)\/purge$/);
  if (req.method === "POST" && purgeMatch) {
    const auth = await authenticateBearerRequest(req, env, nowMs);
    if (!auth.ok) {
      return jsonResponse({ ok: false, code: auth.code, error: auth.error }, auth.status);
    }
    const rawTeam = safeDecodePathParam(purgeMatch[1]);
    const cleanRawTeam = rawTeam ? rawTeam.trim() : "";
    if (!cleanRawTeam || !isValidTeamSlug(cleanRawTeam)) {
      return jsonResponse({ ok: false, error: "Invalid team slug" }, 400);
    }
    const team = cleanRawTeam.toLowerCase();
    if (auth.role === "team" && team !== auth.team) {
      return jsonResponse(
        { ok: false, code: "TEAM_FORBIDDEN", error: "Cannot purge another team's submissions" },
        403
      );
    }
    const primaryDb = getPrimaryD1(env);
    if (primaryDb) {
      const d1Ids = await listTeamSubmissionIdsD1(primaryDb, team);
      let purgedCount = 0;
      const failedIds = [];
      const purgedStandardIds = new Set();
      const purgedConfidentialIds = new Set();
      for (const id of d1Ids) {
        const peekMeta = await loadSubmissionMetaD1(primaryDb, id);
        if (!peekMeta) continue;
        if (peekMeta.storageBackend === "r2" && (!r2Bucket || !peekMeta.r2Key)) {
          failedIds.push(id);
          continue;
        }
        const delD1 = await deleteSubmissionRelationalD1(primaryDb, id, nowMs, {
          skipLeaderboardRollback: true,
        });
        if (!delD1.deleted) continue;
        if (delD1.canDeleteBackingBlob) {
          await deleteBackingBlobFromStorage(store, r2Bucket, {
            blobId: delD1.blobId,
            storageBackend: (delD1.blobMeta && delD1.blobMeta.storage_backend) || peekMeta.storageBackend,
            payloadKind: (delD1.blobMeta && delD1.blobMeta.payload_kind) || peekMeta.payloadKind,
            partCount: (delD1.blobMeta && delD1.blobMeta.part_count) || peekMeta.partCount,
            cipherChunks: (delD1.blobMeta && delD1.blobMeta.cipher_chunks) || peekMeta.cipherChunks,
            r2Key: delD1.r2Key || peekMeta.r2Key,
          });
        }
        purgedCount += 1;
        if (peekMeta.privacyMode === PRIVACY_MODE_CONFIDENTIAL) {
          purgedConfidentialIds.add(id);
        } else {
          purgedStandardIds.add(id);
        }
      }
      for (const b of BATTLE_BOARD_IDS) {
        await removeBattlePoolSlotD1(primaryDb, { phase: seasonPhase, board: b, teamKey: team });
      }
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        for (const pid of [...purgedStandardIds, ...purgedConfidentialIds]) {
          await kv.delete(`meta:${pid}`);
        }
        if (purgedStandardIds.size > 0) {
          await removeManySubmissionsFromJudgeQueue(kv, purgedStandardIds, JUDGE_QUEUE_STANDARD_KEY);
        }
        if (purgedConfidentialIds.size > 0) {
          await removeManySubmissionsFromJudgeQueue(kv, purgedConfidentialIds, JUDGE_QUEUE_CONFIDENTIAL_KEY);
        }
        for (const b of BATTLE_BOARD_IDS) {
          await removeTeamFromBattlePool(kv, { phase: seasonPhase, board: b, team }, nowMs);
        }
        if (failedIds.length > 0) {
          await kv.put(`team_subs:${team}`, JSON.stringify(failedIds));
        } else {
          await kv.delete(`team_subs:${team}`);
        }
      });
      if (failedIds.length > 0) {
        return jsonResponse(
          {
            ok: false,
            code: "PURGE_INCOMPLETE",
            team,
            purgedCount,
            failedCount: failedIds.length,
            remainingCount: failedIds.length,
            error: "One or more R2-backed submissions could not be purged because ARENA_R2 is unavailable",
          },
          503
        );
      }
      return jsonResponse({ ok: true, team, purgedCount, remainingCount: 0, hasMore: false });
    }

    const idxKey = `team_subs:${team}`;
    const ids = (await kvReadJson(store, idxKey)) || [];
    const batchPurgeIds = new Set(Array.isArray(ids) ? ids : []);
    let purgedCount = 0;
    const purgedStandardIds = new Set();
    const purgedConfidentialIds = new Set();
    const failedIds = [];
    const deferredIds = [];
    // Strict <= 46 KV ops budget per Worker invocation: reserve ops for up to 2 queue cleanups (4),
    // all battle pools (2 * BATTLE_BOARD_IDS.size), and final team_subs put/delete (1).
    const PURGE_MAX_KV_OPS = 46;
    const PURGE_CLEANUP_RESERVE = 4 + 2 * BATTLE_BOARD_IDS.size + 1;
    let purgeKvOps = 1; // team_subs read
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (purgeKvOps + 1 + PURGE_CLEANUP_RESERVE > PURGE_MAX_KV_OPS) {
        deferredIds.push(...ids.slice(i));
        break;
      }
      const peekMeta = store ? await kvReadJson(store, `meta:${id}`) : null;
      purgeKvOps += 1;
      if (!peekMeta) {
        continue;
      }
      const estOps = estimateSubmissionDeleteKvOps(peekMeta, {
        skipQueueUpdate: true,
        skipTeamIndexUpdate: true,
        skipBattlePoolUpdate: true,
        skipLeaderboardRollback: true,
      });
      if (i > 0 && purgeKvOps + estOps + PURGE_CLEANUP_RESERVE > PURGE_MAX_KV_OPS) {
        deferredIds.push(...ids.slice(i));
        break;
      }
      const remainingBudget = Math.max(4, PURGE_MAX_KV_OPS - PURGE_CLEANUP_RESERVE - purgeKvOps);
      const delRes = await deleteSubmissionFromStore(store, r2Bucket, id, {
        nowMs,
        preloadedMeta: peekMeta,
        maxKvOps: remainingBudget,
        skipLeaderboardRollback: true,
        skipTeamIndexUpdate: true,
        skipQueueUpdate: true,
        skipBattlePoolUpdate: true,
        batchPurgeIds,
      });
      purgeKvOps += Number(delRes.kvOps) || 0;
      if (delRes.ok) {
        purgedCount += 1;
        if (delRes.privacyMode === PRIVACY_MODE_CONFIDENTIAL) {
          purgedConfidentialIds.add(id);
        } else {
          purgedStandardIds.add(id);
        }
      } else if (delRes.status !== 404) {
        failedIds.push(id);
      }
    }
    if (store) {
      if (purgedStandardIds.size > 0) {
        await removeManySubmissionsFromJudgeQueue(store, purgedStandardIds, JUDGE_QUEUE_STANDARD_KEY);
      }
      if (purgedConfidentialIds.size > 0) {
        await removeManySubmissionsFromJudgeQueue(store, purgedConfidentialIds, JUDGE_QUEUE_CONFIDENTIAL_KEY);
      }
      for (const b of BATTLE_BOARD_IDS) {
        await removeTeamFromBattlePool(store, { phase: seasonPhase, board: b, team }, nowMs);
      }
    }
    const purgedAllIds = [...purgedStandardIds, ...purgedConfidentialIds];
    await scheduleD1ShadowSync(env, ctx, async (db) => {
      for (const pid of purgedAllIds) {
        await deleteSubmissionRelationalD1(db, pid, nowMs);
      }
      for (const b of BATTLE_BOARD_IDS) {
        await removeBattlePoolSlotD1(db, { phase: seasonPhase, board: b, teamKey: team });
      }
    });
    const remainingIds = [...failedIds, ...deferredIds];
    if (failedIds.length > 0) {
      if (store) await store.put(idxKey, JSON.stringify(remainingIds));
      return jsonResponse(
        {
          ok: false,
          code: "PURGE_INCOMPLETE",
          team,
          purgedCount,
          failedCount: failedIds.length,
          remainingCount: remainingIds.length,
          error: "One or more R2-backed submissions could not be purged because ARENA_R2 is unavailable",
        },
        503
      );
    }
    if (deferredIds.length > 0) {
      if (store) await store.put(idxKey, JSON.stringify(deferredIds));
      return jsonResponse({
        ok: true,
        team,
        purgedCount,
        remainingCount: deferredIds.length,
        hasMore: true,
      });
    }
    if (store) {
      await store.delete(idxKey);
    }
    return jsonResponse({ ok: true, team, purgedCount, remainingCount: 0, hasMore: false });
  }

  return null;
}
