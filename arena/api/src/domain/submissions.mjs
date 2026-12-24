import {
  leaderboardEntryKey,
  normalizeDecisionStepDtMs,
} from "../../record-events.mjs";
import {
  BATTLE_BOARD_IDS,
  DEFAULT_SINGLE_TT_TRACK,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  MAX_BLOB_REFS,
  PRIVACY_MODE_CONFIDENTIAL,
  RETENTION_TTL_SECONDS,
  TIME_TRIAL_BOARD_IDS,
} from "../config/constants.mjs";
import { resolveTeamDisplaySlug } from "./auth-teams.mjs";
import {
  leaderboardStorageKey,
  normalizeTasTag,
  removeTeamFromBattlePool,
} from "./leaderboards.mjs";
import { kvReadJson } from "../lib/http.mjs";
import { parseBlobRefsRecord } from "../storage/blobs.mjs";
import { removeSubmissionFromJudgeQueue } from "../storage/judge-queue.mjs";

export async function deleteBackingBlobFromStorage(
  store,
  r2Bucket,
  { blobId, storageBackend, payloadKind, partCount = 1, cipherChunks = 1, r2Key = null }
) {
  if (storageBackend === "r2") {
    if (!r2Bucket || !r2Key) {
      return {
        ok: false,
        status: 503,
        code: "R2_STORAGE_UNAVAILABLE",
        error: "Cannot purge R2-backed submission: ARENA_R2 binding is unavailable",
      };
    }
    await r2Bucket.delete(r2Key);
    if (store && payloadKind !== "standard_zip") {
      await store.delete(`cipher_hdr:${blobId}`);
    }
    return { ok: true };
  }
  if (store) {
    if (storageBackend === "kv-binary") {
      const parts = Math.max(1, Number(partCount) || 1);
      const binPrefix = payloadKind === "standard_zip" ? "pkg_bin" : "cipher_bin";
      for (let i = 0; i < parts; i += 1) {
        await store.delete(`${binPrefix}:${blobId}:${i}`);
      }
      if (payloadKind !== "standard_zip") {
        await store.delete(`cipher_hdr:${blobId}`);
      }
    } else {
      const chunks = Math.max(1, Number(cipherChunks) || 1);
      for (let i = 0; i < chunks; i += 1) {
        await store.delete(`cipher:${blobId}:${i}`);
      }
    }
  }
  return { ok: true };
}

export function findBestRollbackCandidateFromMetas({ candidateMetas, phase, board, trackId, normTeam, displayTeam, targetTag, targetDecisionStepDtMs = null }) {
  let bestFallback = null;
  const targetTrack = trackId || DEFAULT_SINGLE_TT_TRACK;
  const targetKey = leaderboardEntryKey(normTeam, targetTag, targetDecisionStepDtMs);
  for (const cm of candidateMetas) {
    if (!cm || (cm.phase || "phase0_prep") !== phase || cm.status !== "scored") continue;
    const ev = cm.evaluation;
    if (!ev || ev.passed !== true) continue;
    const candTag = normalizeTasTag(ev.tasTag);
    const candDecisionDt =
      candTag === "AI"
        ? normalizeDecisionStepDtMs(ev.decisionStepDtMs ?? (ev.metrics && ev.metrics.decisionStepDtMs), 16)
        : null;
    if (leaderboardEntryKey(normTeam, candTag, candDecisionDt) !== targetKey) continue;

    let candTimeMs = null;
    if (cm.board === board && (board !== "single_tt" || (cm.trackId || DEFAULT_SINGLE_TT_TRACK) === targetTrack)) {
      if (Number.isFinite(Number(ev.finishTimeMs)) && Number(ev.finishTimeMs) > 0) {
        candTimeMs = Math.round(Number(ev.finishTimeMs));
      }
    } else if (
      board === "single_tt" &&
      Array.isArray(ev.syncedSingleTracks) &&
      ev.syncedSingleTracks.includes(targetTrack) &&
      Array.isArray(ev.trackResults)
    ) {
      const hit = ev.trackResults.find(
        (tr) => tr && tr.trackId === targetTrack && tr.finished && Number(tr.finishTimeMs) > 0
      );
      if (hit) candTimeMs = Math.round(Number(hit.finishTimeMs));
    }

    if (candTimeMs !== null) {
      if (
        !bestFallback ||
        candTimeMs < bestFallback.finishTimeMs ||
        (candTimeMs === bestFallback.finishTimeMs &&
          String(ev.evaluatedAt || "") < String(bestFallback.evaluatedAt || ""))
      ) {
        bestFallback = {
          teamKey: normTeam,
          team: displayTeam,
          finishTimeMs: candTimeMs,
          tasTag: targetTag,
          ...(candDecisionDt !== null ? { decisionStepDtMs: candDecisionDt } : {}),
          submissionId: cm.submissionId,
          kartId: cm.kartId || null,
          evaluatedAt: ev.evaluatedAt || cm.receivedAt || null,
        };
      }
    }
  }
  return bestFallback;
}

export function estimateSubmissionDeleteKvOps(
  meta,
  {
    skipQueueUpdate = false,
    skipTeamIndexUpdate = false,
    skipBattlePoolUpdate = false,
    skipLeaderboardRollback = false,
  } = {}
) {
  if (!meta || typeof meta !== "object") return 3;
  let est = 2; // blob_refs get + put/del
  if (meta.storageBackend === "r2") {
    est += meta.payloadKind !== "standard_zip" ? 2 : 1;
  } else if (meta.storageBackend === "kv-binary") {
    est += (Math.max(1, Number(meta.partCount) || 1)) + (meta.payloadKind !== "standard_zip" ? 1 : 0);
  } else {
    est += Math.max(1, Number(meta.cipherChunks) || 1);
  }
  est += 1; // meta delete
  if (!skipQueueUpdate) est += 2;
  if (!skipTeamIndexUpdate) est += 2;
  const syncedCount =
    meta.evaluation && Array.isArray(meta.evaluation.syncedSingleTracks)
      ? meta.evaluation.syncedSingleTracks.length
      : 0;
  const boardCount = (TIME_TRIAL_BOARD_IDS.has(meta.board) ? 1 : 0) + syncedCount;
  // Phase 1 always reads affected leaderboard docs to delete team rows (even when rollback is skipped).
  est += skipLeaderboardRollback ? boardCount : boardCount * 2;
  if (BATTLE_BOARD_IDS.has(meta.board) && !skipBattlePoolUpdate) est += 2;
  return est;
}

export async function deleteSubmissionFromStore(store, r2Bucket, submissionId, opts = {}) {
  if (!store) return { ok: false, status: 503, code: "STORAGE_UNAVAILABLE", error: "KV storage unavailable" };
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const skipRollback = opts.skipLeaderboardRollback === true;
  const skipTeamIndexUpdate = opts.skipTeamIndexUpdate === true;
  const skipQueueUpdate = opts.skipQueueUpdate === true;
  const skipBattlePoolUpdate = opts.skipBattlePoolUpdate === true;
  const batchPurgeIds = opts.batchPurgeIds instanceof Set ? opts.batchPurgeIds : null;
  const maxKvOps = Number.isFinite(Number(opts.maxKvOps)) ? Math.max(8, Math.trunc(Number(opts.maxKvOps))) : 46;

  let kvOps = 0;
  let meta = opts.preloadedMeta || null;
  if (!meta) {
    meta = await kvReadJson(store, `meta:${submissionId}`);
    kvOps += 1;
  }
  if (!meta) return { ok: false, status: 404, code: "SUBMISSION_NOT_FOUND", error: "Submission not found", kvOps };

  const blobId = meta.blobId || submissionId;
  const refsKey = `blob_refs:${blobId}`;
  const refsRec = parseBlobRefsRecord(await kvReadJson(store, refsKey));
  kvOps += 1;
  let shouldDeleteBlob = true;
  if (refsRec && refsRec.refs.length > 0) {
    const otherRefs = refsRec.refs.filter((id) => id && id !== submissionId && !(batchPurgeIds && batchPurgeIds.has(id)));
    // Short-circuit as soon as 1 live other reference is found (preserving unchecked refs & monotonic permanent flag)
    let keptRefs = [];
    for (let i = 0; i < Math.min(otherRefs.length, MAX_BLOB_REFS); i += 1) {
      const refId = otherRefs[i];
      kvOps += 1;
      if (await kvReadJson(store, `meta:${refId}`)) {
        keptRefs = otherRefs.slice(i);
        break;
      }
    }
    if (keptRefs.length > 0) {
      shouldDeleteBlob = false;
      const keepPermanent = refsRec.permanent === true;
      await store.put(
        refsKey,
        JSON.stringify({ permanent: keepPermanent, refs: keptRefs }),
        keepPermanent ? undefined : { expirationTtl: RETENTION_TTL_SECONDS }
      );
      kvOps += 1;
    } else {
      await store.delete(refsKey);
      kvOps += 1;
    }
  }

  if (shouldDeleteBlob) {
    if (meta.storageBackend === "r2") {
      if (!r2Bucket || !meta.r2Key) {
        return {
          ok: false,
          status: 503,
          code: "R2_STORAGE_UNAVAILABLE",
          error: "Cannot purge R2-backed submission: ARENA_R2 binding is unavailable",
          kvOps,
        };
      }
      await r2Bucket.delete(meta.r2Key);
      kvOps += 1;
      if (meta.payloadKind !== "standard_zip") {
        await store.delete(`cipher_hdr:${blobId}`);
        kvOps += 1;
      }
    } else if (meta.storageBackend === "kv-binary") {
      const parts = Number(meta.partCount) || 1;
      const binPrefix = meta.payloadKind === "standard_zip" ? "pkg_bin" : "cipher_bin";
      for (let i = 0; i < parts; i += 1) {
        await store.delete(`${binPrefix}:${blobId}:${i}`);
        kvOps += 1;
      }
      if (meta.payloadKind !== "standard_zip") {
        await store.delete(`cipher_hdr:${blobId}`);
        kvOps += 1;
      }
    } else {
      const chunks = Number(meta.cipherChunks) || 1;
      for (let i = 0; i < chunks; i += 1) {
        await store.delete(`cipher:${blobId}:${i}`);
        kvOps += 1;
      }
    }
  }

  await store.delete(`meta:${submissionId}`);
  kvOps += 1;
  if (!skipQueueUpdate) {
    const targetQueueKey =
      meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL ? JUDGE_QUEUE_CONFIDENTIAL_KEY : JUDGE_QUEUE_STANDARD_KEY;
    await removeSubmissionFromJudgeQueue(store, submissionId, targetQueueKey);
    kvOps += 2;
  }

  let remainingTeamSubIds = [];
  if (meta.team && !skipTeamIndexUpdate) {
    const idxKey = `team_subs:${meta.team}`;
    const existing = (await kvReadJson(store, idxKey)) || [];
    kvOps += 1;
    remainingTeamSubIds = existing.filter((id) => id !== submissionId);
    // Keep team_subs index without TTL so permanently retained battle models remain purgeable
    await store.put(idxKey, JSON.stringify(remainingTeamSubIds));
    kvOps += 1;
  }

  const phase = meta.phase || "phase0_prep";
  const deletedTasTag = meta.evaluation && meta.evaluation.tasTag ? meta.evaluation.tasTag : null;
  const affectedBoards = [];
  const seenBoardKeys = new Set();
  const pushAffected = (board, trackId) => {
    const bk = `${board}:${trackId || ""}`;
    if (seenBoardKeys.has(bk)) return;
    seenBoardKeys.add(bk);
    affectedBoards.push({ board, trackId });
  };
  if (TIME_TRIAL_BOARD_IDS.has(meta.board)) {
    pushAffected(meta.board, meta.board === "single_tt" ? meta.trackId || DEFAULT_SINGLE_TT_TRACK : null);
  }
  if (meta.evaluation && Array.isArray(meta.evaluation.syncedSingleTracks)) {
    for (const tid of meta.evaluation.syncedSingleTracks) {
      if (tid) pushAffected("single_tt", tid);
    }
  }

  // Phase 1: Read only affected leaderboard docs within strict <= maxKvOps (<= 46) ceiling!
  const battleReserve = BATTLE_BOARD_IDS.has(meta.board) && !skipBattlePoolUpdate ? 2 : 0;
  const hitBoards = [];
  let deferredLeaderboardCleanups = 0;
  for (const target of affectedBoards) {
    // Reserve 1 op for this read + 1 op if this board hits + 1 op for each already-hit board write + battleReserve
    if (kvOps + hitBoards.length + 2 + battleReserve > maxKvOps) {
      deferredLeaderboardCleanups += 1;
      continue;
    }
    const lbKey = leaderboardStorageKey(phase, target.board, target.trackId);
    const lbDoc = await kvReadJson(store, lbKey);
    kvOps += 1;
    if (!lbDoc || !Array.isArray(lbDoc.entries)) continue;
    const removedRows = lbDoc.entries.filter((e) => e && e.submissionId === submissionId);
    if (removedRows.length === 0) continue;
    hitBoards.push({ target, lbKey, lbDoc, removedRows });
  }

  // Phase 2: Load candidate team metas & displayTeam ONCE across all hit boards (strictly <= maxKvOps!)
  if (hitBoards.length > 0) {
    const normTeam = String(meta.team || "").toLowerCase();
    let displayTeam = normTeam;
    const candidateMetas = [];
    if (!skipRollback && remainingTeamSubIds.length > 0) {
      const reserveForWrites = hitBoards.length + battleReserve;
      // Reserve 1 KV op for resolveTeamDisplaySlug before scanning candidate metas
      const scanBudget = Math.max(0, Math.min(20, maxKvOps - kvOps - reserveForWrites - 1));
      if (scanBudget > 0) {
        displayTeam = await resolveTeamDisplaySlug(store, normTeam, nowMs);
        kvOps += 1;
        const scanIds = remainingTeamSubIds.slice(-scanBudget).reverse();
        for (const candId of scanIds) {
          if (!candId || candId === submissionId) continue;
          const cm = await kvReadJson(store, `meta:${candId}`);
          kvOps += 1;
          if (cm) candidateMetas.push(cm);
        }
      }
    }

    for (const { target, lbKey, lbDoc, removedRows } of hitBoards) {
      const nextEntries = lbDoc.entries.filter((e) => e && e.submissionId !== submissionId);
      if (!skipRollback && candidateMetas.length > 0) {
        const targetTag = normalizeTasTag(deletedTasTag || (removedRows[0] && removedRows[0].tasTag));
        const targetDecisionStepDtMs =
          targetTag === "AI"
            ? normalizeDecisionStepDtMs(
                (meta.evaluation && (meta.evaluation.decisionStepDtMs ?? (meta.evaluation.metrics && meta.evaluation.metrics.decisionStepDtMs))) ??
                  (removedRows[0] && removedRows[0].decisionStepDtMs),
                16
              )
            : null;
        const targetEntryKey = leaderboardEntryKey(normTeam, targetTag, targetDecisionStepDtMs);
        const fallback = findBestRollbackCandidateFromMetas({
          candidateMetas,
          phase,
          board: target.board,
          trackId: target.trackId,
          normTeam,
          displayTeam,
          targetTag,
          targetDecisionStepDtMs,
        });
        if (fallback) {
          const alreadyExists = nextEntries.some(
            (e) => leaderboardEntryKey(e && (e.teamKey || e.team), e && e.tasTag, e && e.decisionStepDtMs) === targetEntryKey
          );
          if (!alreadyExists) nextEntries.push(fallback);
        }
      }
      nextEntries.sort((a, b) => {
        const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
        if (dt !== 0) return dt;
        const tagDiff = (normalizeTasTag(a.tasTag) === "AI" ? 0 : 1) - (normalizeTasTag(b.tasTag) === "AI" ? 0 : 1);
        if (tagDiff !== 0) return tagDiff;
        return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
      });
      await store.put(lbKey, JSON.stringify({ ...lbDoc, updatedAt: new Date(nowMs).toISOString(), entries: nextEntries }));
      kvOps += 1;
    }
  }

  if (BATTLE_BOARD_IDS.has(meta.board) && meta.team && !skipBattlePoolUpdate) {
    await removeTeamFromBattlePool(
      store,
      { phase, board: meta.board, team: meta.team, expectedSubmissionId: submissionId },
      nowMs
    );
    kvOps += 2;
  }

  return {
    ok: true,
    blobDeleted: shouldDeleteBlob,
    privacyMode: meta.privacyMode,
    deferredLeaderboardCleanups,
    kvOps,
  };
}
