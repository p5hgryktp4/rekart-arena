import {
  buildBattleEntryHighlight,
  mergeSubmissionHighlights,
  normalizeDecisionStepDtMs,
  recordHighlightEvent,
} from "../../record-events.mjs";
import {
  BATTLE_BOARD_IDS,
  DAILY_DISPATCH_KV_TTL_SEC,
  DAILY_DISPATCH_SCHEDULES_UTC8,
  DEFAULT_SINGLE_TT_TRACK,
  GITHUB_REPO_SLUG_RX,
  MAX_JUDGE_ATTEMPTS,
  PRIVACY_MODE_CONFIDENTIAL,
  RETENTION_TTL_SECONDS,
  TIME_TRIAL_BOARD_IDS,
  TRACK_ID_RX,
  resolveSubmissionCoordinateFrame,
  resolveSyncSingleTracks,
} from "../config/constants.mjs";
import { sanitizeTeeAttestationSummary } from "./attestation.mjs";
import { resolveTeamDisplaySlug } from "./auth-teams.mjs";
import {
  leaderboardStorageKey,
  normalizeTasTag,
  sanitizeJudgeAnomaly,
  sanitizeTasTiming,
  sanitizeTrackResultsSummary,
  scoredTracksStorageKey,
  upsertBattlePoolSlot,
  upsertTimeTrialLeaderboardEntry,
} from "./leaderboards.mjs";
import {
  buildDeterministicReplayId,
  collectReplayRenderJobsForSubmission,
  markReplaysReplayOnlyKv,
  pruneReplayVideoMediaAssets,
  sanitizeReplayId,
  stagePendingReplayRenderJobs,
} from "./replays.mjs";
import {
  jsonResponse,
  kvReadJson,
} from "../lib/http.mjs";
import {
  acquireDistributedLockD1,
  buildEnqueueReplayRenderJobStatementsD1,
  countJudgeQueueRemainingD1,
  deleteEphemeralLockD1,
  hydrateSubmissionMetaRowD1,
  putEphemeralLockD1,
  recordHighlightEventD1,
  scoreTimeTrialSubmissionD1,
} from "../storage/d1-queries.mjs";
import {
  buildBlobAndSubmissionUpsertStatements,
  buildTimeTrialLeaderboardUpsertStatement,
  claimNextJudgeJobD1,
  getPrimaryD1,
  recordHighlightAndOutboxD1,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  upsertBattlePoolSlotD1,
  upsertBlobAndSubmissionD1,
} from "../storage/d1-repository.mjs";
import {
  buildSubmissionEvalOpsAlert,
  enqueueOpsAlert,
} from "./ops-alerts.mjs";
import { removeSubmissionFromJudgeQueue } from "../storage/judge-queue.mjs";

export async function dispatchDailyScheduledJobs({ store, env, fetchImpl, nowMs }) {
  const primaryDb = getPrimaryD1(env);
  const repo = String((env && env.JUDGE_DISPATCH_REPO) || "").trim();
  const token = String((env && env.GITHUB_DISPATCH_TOKEN) || "").trim();
  if ((!store && !primaryDb) || !repo || !token || !GITHUB_REPO_SLUG_RX.test(repo)) {
    return { skipped: true, dispatched: [], alreadySent: [], failed: [] };
  }
  const shifted = new Date(nowMs + 8 * 3600 * 1000);
  const dateUtc8 = `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
  const minuteOfDayUtc8 = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const url = `https://api.github.com/repos/${repo}/dispatches`;
  const dispatched = [];
  const alreadySent = [];
  const failed = [];

  for (const job of DAILY_DISPATCH_SCHEDULES_UTC8) {
    const startMin = job.hourUtc8 * 60 + job.minuteUtc8;
    const endMin = startMin + job.windowMinutes;
    if (minuteOfDayUtc8 < startMin || minuteOfDayUtc8 >= endMin) continue;

    const dedupKey = `daily_dispatch:${job.id}:${dateUtc8}`;
    if (primaryDb) {
      // Acquire atomic distributed D1 lock BEFORE invoking GitHub API so concurrent Cron isolates never double-dispatch!
      const lockRes = await acquireDistributedLockD1(primaryDb, {
        lockKey: dedupKey,
        payload: {
          scheduleId: job.id,
          eventType: job.eventType,
          dateUtc8,
          status: "in_flight",
          startedAt: new Date(nowMs).toISOString(),
        },
        ttlMs: DAILY_DISPATCH_KV_TTL_SEC * 1000,
        nowMs,
      });
      if (!lockRes.acquired) {
        alreadySent.push(job.id);
        continue;
      }
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "rekart-arena-api",
          },
          body: JSON.stringify({
            event_type: job.eventType,
            client_payload: {
              scheduleId: job.id,
              dateUtc8,
              triggeredAt: new Date(nowMs).toISOString(),
              source: "cloudflare_worker_cron",
            },
          }),
        });
        if (res && res.ok) {
          const donePayload = {
            scheduleId: job.id,
            eventType: job.eventType,
            dateUtc8,
            dispatchedAt: new Date(nowMs).toISOString(),
          };
          await putEphemeralLockD1(primaryDb, {
            lockKey: dedupKey,
            payload: donePayload,
            attempts: 1,
            expiresAtMs: nowMs + DAILY_DISPATCH_KV_TTL_SEC * 1000,
            nowMs,
          });
          await scheduleKvFallbackMirror(env, null, (kv) =>
            kv.put(dedupKey, JSON.stringify(donePayload), { expirationTtl: DAILY_DISPATCH_KV_TTL_SEC })
          );
          dispatched.push(job.id);
        } else {
          await deleteEphemeralLockD1(primaryDb, dedupKey);
          failed.push({ id: job.id, status: res ? res.status : 0 });
        }
      } catch {
        await deleteEphemeralLockD1(primaryDb, dedupKey);
        failed.push({ id: job.id, status: 0 });
      }
      continue;
    }

    const existing = await kvReadJson(store, dedupKey);
    if (existing && existing.dispatchedAt) {
      alreadySent.push(job.id);
      continue;
    }

    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          event_type: job.eventType,
          client_payload: {
            scheduleId: job.id,
            dateUtc8,
            triggeredAt: new Date(nowMs).toISOString(),
            source: "cloudflare_worker_cron",
          },
        }),
      });
      if (res && res.ok) {
        await store.put(
          dedupKey,
          JSON.stringify({
            scheduleId: job.id,
            eventType: job.eventType,
            dateUtc8,
            dispatchedAt: new Date(nowMs).toISOString(),
          }),
          { expirationTtl: DAILY_DISPATCH_KV_TTL_SEC }
        );
        dispatched.push(job.id);
      } else {
        failed.push({ id: job.id, status: res ? res.status : 0 });
      }
    } catch {
      failed.push({ id: job.id, status: 0 });
    }
  }

  return { skipped: false, dateUtc8, dispatched, alreadySent, failed };
}

export function triggerJudgeRepositoryDispatch(env, fetchImpl, ctx, payload) {
  const repo = String(env.JUDGE_DISPATCH_REPO || "").trim();
  const token = String(env.GITHUB_DISPATCH_TOKEN || "").trim();
  if (!repo || !token || !GITHUB_REPO_SLUG_RX.test(repo)) return;
  const eventType = String(env.JUDGE_DISPATCH_EVENT || "standard_submission_queued").trim() || "standard_submission_queued";
  const url = `https://api.github.com/repos/${repo}/dispatches`;
  const promise = Promise.resolve()
    .then(() =>
      fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "rekart-arena-api",
        },
        body: JSON.stringify({
          event_type: eventType,
          client_payload: {
            submissionId: payload.submissionId,
            board: payload.board,
            trackId: payload.trackId || null,
            team: payload.team,
          },
        }),
      })
    )
    .catch(() => {
      // Non-fatal: cron fallback on the private ops runner will still drain judge_queue:standard.
    });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(promise);
  }
}

export async function claimNextJudgeQueueJob({
  store,
  env = null,
  ctx = null,
  queueKey,
  expectedPrivacyMode,
  expectedPayloadKind,
  runnerId,
  leaseMs,
  boardFilter,
  nowMs,
  seasonPhase,
  buildJob,
}) {
  const primaryDb = getPrimaryD1(env);
  if (primaryDb) {
    const claimedRow = await claimNextJudgeJobD1(primaryDb, {
      privacyMode: expectedPrivacyMode,
      expectedPayloadKind,
      runnerId,
      leaseMs,
      boards: boardFilter ? [...boardFilter] : null,
      maxAttempts: MAX_JUDGE_ATTEMPTS,
      nowMs,
    });
    const queueRemaining = await countJudgeQueueRemainingD1(primaryDb, expectedPrivacyMode);
    if (!claimedRow) {
      return { ok: true, job: null, queueRemaining };
    }
    const hydratedMeta = hydrateSubmissionMetaRowD1(claimedRow);
    const leaseExpiresAt = Number(claimedRow.lease_expires_at_ms) || nowMs + leaseMs;
    const updatedEntry = {
      submissionId: hydratedMeta.submissionId,
      board: hydratedMeta.board,
      trackId: hydratedMeta.trackId || null,
      team: hydratedMeta.team,
      phase: hydratedMeta.phase || seasonPhase,
      status: "running",
      claimedBy: runnerId,
      claimedAt: hydratedMeta.claimedAt || new Date(nowMs).toISOString(),
      leaseExpiresAt,
      attempts: Number(claimedRow.attempts) || 1,
    };
    await scheduleKvFallbackMirror(env, ctx, async (kv) => {
      const metaPutOpts = BATTLE_BOARD_IDS.has(hydratedMeta.board)
        ? undefined
        : { expirationTtl: RETENTION_TTL_SECONDS };
      await kv.put(`meta:${hydratedMeta.submissionId}`, JSON.stringify(hydratedMeta), metaPutOpts);
    });
    return {
      ok: true,
      job: buildJob(hydratedMeta, updatedEntry, leaseExpiresAt, seasonPhase),
      queueRemaining,
    };
  }

  const rawQueue = await kvReadJson(store, queueKey);
  const queue = Array.isArray(rawQueue) ? rawQueue.slice() : [];
  const nextQueue = [];
  const d1TouchedMetas = [];
  let claimedJob = null;
  let queueMutated = false;
  // Cap per-claim KV scan ops strictly below Cloudflare Free-tier 50 subrequest limit
  // so stale/expired backlogs drain incrementally without ever wedging the queue.
  const MAX_CLAIM_SCAN_KV_OPS = 20;
  let scanKvOps = 0;

  for (let i = 0; i < queue.length; i += 1) {
    const entry = queue[i];
    if (!entry || !entry.submissionId) {
      queueMutated = true;
      continue;
    }
    if (claimedJob || scanKvOps >= MAX_CLAIM_SCAN_KV_OPS) {
      nextQueue.push(entry);
      continue;
    }
    if (boardFilter && !boardFilter.has(entry.board)) {
      nextQueue.push(entry);
      continue;
    }
    const isAvailable =
      entry.status === "queued" ||
      (entry.status === "running" &&
        Number(entry.leaseExpiresAt || 0) <= nowMs &&
        (Number(entry.attempts) || 0) < MAX_JUDGE_ATTEMPTS);
    if (!isAvailable) {
      if (
        entry.status === "running" &&
        Number(entry.leaseExpiresAt || 0) <= nowMs &&
        (Number(entry.attempts) || 0) >= MAX_JUDGE_ATTEMPTS
      ) {
        scanKvOps += 1;
        const staleMeta = await kvReadJson(store, `meta:${entry.submissionId}`);
        if (
          staleMeta &&
          staleMeta.privacyMode === expectedPrivacyMode &&
          staleMeta.status !== "scored" &&
          staleMeta.status !== "failed"
        ) {
          staleMeta.status = "failed";
          staleMeta.evaluation = {
            passed: false,
            failureCode: "JUDGE_MAX_RETRIES_EXCEEDED",
            failureReason: "Judge worker lease expired after maximum retry attempts",
            evaluatedAt: new Date(nowMs).toISOString(),
          };
          const stalePutOpts = BATTLE_BOARD_IDS.has(staleMeta.board)
            ? undefined
            : { expirationTtl: RETENTION_TTL_SECONDS };
          scanKvOps += 1;
          await store.put(`meta:${entry.submissionId}`, JSON.stringify(staleMeta), stalePutOpts);
          d1TouchedMetas.push({ ...staleMeta, attempts: Number(entry.attempts) || MAX_JUDGE_ATTEMPTS });
        }
        queueMutated = true;
        continue;
      }
      nextQueue.push(entry);
      continue;
    }

    scanKvOps += 1;
    const meta = await kvReadJson(store, `meta:${entry.submissionId}`);
    if (
      !meta ||
      meta.privacyMode !== expectedPrivacyMode ||
      meta.payloadKind !== expectedPayloadKind ||
      meta.status === "scored" ||
      meta.status === "failed"
    ) {
      queueMutated = true;
      continue;
    }

    const leaseExpiresAt = nowMs + leaseMs;
    const updatedEntry = {
      ...entry,
      status: "running",
      claimedBy: runnerId,
      claimedAt: new Date(nowMs).toISOString(),
      leaseExpiresAt,
      attempts: (Number(entry.attempts) || 0) + 1,
    };
    nextQueue.push(updatedEntry);
    queueMutated = true;

    const updatedMeta = {
      ...meta,
      status: "running",
      runnerId,
      claimedBy: runnerId,
      claimedAt: updatedEntry.claimedAt,
      leaseExpiresAt,
      attempts: updatedEntry.attempts,
    };
    const metaPutOpts = BATTLE_BOARD_IDS.has(meta.board)
      ? undefined
      : { expirationTtl: RETENTION_TTL_SECONDS };
    scanKvOps += 1;
    await store.put(`meta:${entry.submissionId}`, JSON.stringify(updatedMeta), metaPutOpts);
    d1TouchedMetas.push(updatedMeta);

    claimedJob = buildJob(meta, updatedEntry, leaseExpiresAt, seasonPhase);
  }

  if (queueMutated) {
    await store.put(queueKey, JSON.stringify(nextQueue));
  }
  if (d1TouchedMetas.length > 0) {
    await scheduleD1ShadowSync(env, ctx, async (db) => {
      for (const touched of d1TouchedMetas) {
        await upsertBlobAndSubmissionD1(db, touched, { nowMs });
      }
    });
  }
  return { ok: true, job: claimedJob, queueRemaining: nextQueue.length };
}

export async function finalizeJudgeSubmissionResult({
  store,
  env = null,
  ctx = null,
  fetchImpl = fetch,
  meta,
  submissionId,
  body,
  nowMs,
  seasonPhase,
  queueKey,
  defaultRunnerId,
  requireRunnerIdOnRunningLease = false,
}) {
  const reqRunnerId = String(body.runnerId || "").trim().slice(0, 64);
  if (
    meta.status === "running" &&
    meta.runnerId &&
    ((requireRunnerIdOnRunningLease && reqRunnerId !== meta.runnerId) ||
      (!requireRunnerIdOnRunningLease && reqRunnerId && reqRunnerId !== meta.runnerId))
  ) {
    return jsonResponse(
      {
        ok: false,
        code: "JUDGE_LEASE_LOST",
        error: `Submission lease is currently held by "${meta.runnerId}", not "${reqRunnerId || "(missing)"}"`,
      },
      409
    );
  }

  const passed = body.passed === true;
  const finishTimeMs =
    passed && Number.isFinite(Number(body.finishTimeMs)) && Number(body.finishTimeMs) > 0
      ? Math.round(Number(body.finishTimeMs))
      : null;
  if (passed && finishTimeMs === null) {
    return jsonResponse(
      { ok: false, code: "INVALID_FINISH_TIME", error: "Passed evaluation requires positive finishTimeMs" },
      400
    );
  }

  const tasTag = normalizeTasTag(body.tasTag);
  const evaluatedAt = new Date(nowMs).toISOString();
  const runnerId = String(body.runnerId || meta.runnerId || defaultRunnerId).trim().slice(0, 64);
  const failureCode = passed ? null : String(body.failureCode || "EVALUATION_FAILED").trim().slice(0, 80);
  const failureReason = passed ? null : String(body.failureReason || "Did not finish").trim().slice(0, 300);
  const trackResults = sanitizeTrackResultsSummary(body.trackResults);
  const rawTasTiming = tasTag === "TAS" ? sanitizeTasTiming(body.metrics || body.tasTiming) : null;
  const isNativeTas =
    meta.submissionKind === "tas" ||
    Boolean(body.metrics && typeof body.metrics === "object" && body.metrics.submissionKind === "tas");
  const explicitDecisionDt =
    body.decisionStepDtMs !== undefined
      ? body.decisionStepDtMs
      : (body.metrics && typeof body.metrics === "object" && body.metrics.decisionStepDtMs !== undefined
          ? body.metrics.decisionStepDtMs
          : undefined);
  const rawModelStepDt =
    explicitDecisionDt !== undefined
      ? explicitDecisionDt
      : (!isNativeTas && tasTag === "AI" && body.metrics && typeof body.metrics === "object" && body.metrics.stepDtMs !== undefined
          ? body.metrics.stepDtMs
          : undefined);
  let decisionStepDtMs = null;
  if (!isNativeTas) {
    if (rawModelStepDt !== undefined && rawModelStepDt !== null) {
      const validatedDecisionDt = normalizeDecisionStepDtMs(rawModelStepDt, null);
      if (validatedDecisionDt === null) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_DECISION_STEP_DT",
            error: `Invalid decisionStepDtMs (${rawModelStepDt}): must be a positive integer multiple of 8 in [8, 496]`,
          },
          400
        );
      }
      decisionStepDtMs = validatedDecisionDt;
    } else {
      decisionStepDtMs = 16;
    }
  }
  const ttDecisionStepDtMs = tasTag === "AI" ? decisionStepDtMs : null;
  const metrics =
    body.metrics && typeof body.metrics === "object"
      ? {
          ...(body.metrics.submissionKind === "tas" ? { submissionKind: "tas" } : {}),
          ...(decisionStepDtMs !== null ? { decisionStepDtMs } : {}),
          ...(rawTasTiming || {}),
          ...(Number.isFinite(Number(body.metrics.samplerP99Ms)) ? { samplerP99Ms: Number(body.metrics.samplerP99Ms) } : {}),
          ...(Number.isFinite(Number(body.metrics.e2eP99Ms)) ? { e2eP99Ms: Number(body.metrics.e2eP99Ms) } : {}),
          ...(Number.isFinite(Number(body.metrics.macs)) ? { macs: Math.trunc(Number(body.metrics.macs)) } : {}),
          ...(Number.isFinite(Number(body.metrics.obsBytes)) ? { obsBytes: Math.trunc(Number(body.metrics.obsBytes)) } : {}),
        }
      : null;
  const teeAttestationSummary =
    meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL
      ? sanitizeTeeAttestationSummary(body.teeAttestationSummary)
      : null;
  const judgeAnomaly = sanitizeJudgeAnomaly(body.judgeAnomaly);
  if (judgeAnomaly && judgeAnomaly.severity === "critical") {
    console.error(
      "[JUDGE_ANOMALY]",
      JSON.stringify({
        submissionId,
        board: meta.board,
        team: meta.team,
        runnerId,
        ...judgeAnomaly,
      })
    );
  }

  const updatedMeta = {
    ...meta,
    status: passed ? "scored" : "failed",
    runnerId,
    evaluation: {
      passed,
      finishTimeMs,
      tasTag,
      ...(decisionStepDtMs !== null ? { decisionStepDtMs } : {}),
      failureCode,
      failureReason,
      evaluatedAt,
      runnerId,
      trackResults,
      ...(metrics ? { metrics } : {}),
      ...(judgeAnomaly ? { judgeAnomaly } : {}),
      ...(teeAttestationSummary ? { teeAttestationSummary } : {}),
    },
  };
  const primaryDb = getPrimaryD1(env);
  const metaPutOpts = BATTLE_BOARD_IDS.has(meta.board)
    ? undefined
    : { expirationTtl: RETENTION_TTL_SECONDS };
  if (!primaryDb) {
    await removeSubmissionFromJudgeQueue(store, submissionId, queueKey);
  }

  let leaderboardUpdate = null;
  const syncedSingleTracks = [];
  const syncedHighlights = [];
  const d1TtLeaderboardUpserts = [];
  let d1ReplayJobs = [];
  let queuedRenderReplayIds = [];
  let replayOnlyReplayIds = [];
  let d1BattleSlot = null;
  let highlightPublished = null;
  let battleSlotUpdate = null;
  const effectivePhase = meta.phase || seasonPhase;
  const mediaR2 = env && env.ARENA_MEDIA_R2 ? env.ARENA_MEDIA_R2 : null;

  if (passed && TIME_TRIAL_BOARD_IDS.has(meta.board)) {
    // Hoist displayTeam resolution ONCE (0 KV ops when persisted on `meta.teamDisplay` at intake;
    // keeps 19-track hard_tt + syncSingleTracks + highlight + replays strictly < 50 KV ops!).
    const displayTeam =
      typeof meta.teamDisplay === "string" && meta.teamDisplay.trim()
        ? meta.teamDisplay.trim()
        : await resolveTeamDisplaySlug(store, String(meta.team || "").toLowerCase(), nowMs, env);

    // Pre-index verified replayArtifacts in memory (0 KV ops) so leaderboard rows carry
    // deterministic replayId / KSVX / KSV links immediately upon scoring.
    const replayInfoByTrack = new Map();
    if (Array.isArray(body.replayArtifacts) && body.replayArtifacts.length > 0) {
      for (const art of body.replayArtifacts.slice(0, 160)) {
        if (!art || typeof art !== "object") continue;
        const tid = String(art.trackId || "").trim();
        if (!TRACK_ID_RX.test(tid) || tid.includes("..") || replayInfoByTrack.has(tid)) continue;
        const expectedRid = buildDeterministicReplayId(submissionId, tid);
        const rid = sanitizeReplayId(art.replayId);
        if (!rid || !expectedRid || rid !== expectedRid) continue;
        const hasKsv =
          art.ksvSha256 === null && Number(art.ksvBytes || 0) === 0
            ? false
            : true;
        replayInfoByTrack.set(tid, { replayId: rid, hasKsv });
      }
    }
    const primaryTrackId = meta.trackId || (meta.board === "single_tt" ? DEFAULT_SINGLE_TT_TRACK : null);
    const primaryReplayInfo =
      (primaryTrackId && replayInfoByTrack.get(primaryTrackId)) ||
      (replayInfoByTrack.size > 0 ? replayInfoByTrack.values().next().value : null);

    const primaryLbRow = {
      teamKey: String(meta.team || "").toLowerCase(),
      team: displayTeam || meta.team,
      finishTimeMs,
      tasTag,
      ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
      ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
      submissionId,
      kartId: meta.kartId || null,
      ...(primaryReplayInfo
        ? {
            replayId: primaryReplayInfo.replayId,
            hasKsv: primaryReplayInfo.hasKsv,
            replayCount: replayInfoByTrack.size,
          }
        : {}),
      evaluatedAt,
    };
    const shouldSyncSingle = resolveSyncSingleTracks(meta.board, meta.syncSingleTracks, {
      d1Primary: Boolean(primaryDb),
    });
    const syncedRowSpecs = [];
    if (shouldSyncSingle && trackResults.length > 0) {
      const bestByTrack = new Map();
      for (const tr of trackResults) {
        if (
          !tr ||
          tr.finished !== true ||
          !Number.isFinite(Number(tr.finishTimeMs)) ||
          Number(tr.finishTimeMs) <= 0 ||
          !TRACK_ID_RX.test(String(tr.trackId || "")) ||
          String(tr.trackId || "").includes("..") ||
          String(tr.trackId || "").split("_")[0].toLowerCase() === "transformer"
        ) {
          continue;
        }
        const ms = Math.round(Number(tr.finishTimeMs));
        const prevMs = bestByTrack.get(tr.trackId);
        if (prevMs === undefined || ms < prevMs) {
          bestByTrack.set(tr.trackId, ms);
        }
      }
      // D1 primary collapses all tracks into 2 db.batch() calls (supports full 141-track all_tt);
      // KV mode caps at 19 to stay strictly below Cloudflare's 50 KV subrequest ceiling.
      const maxSyncCap = primaryDb ? 141 : 19;
      const dedupedSyncRows = [...bestByTrack.entries()].slice(0, maxSyncCap);
      for (const [tid, bestMs] of dedupedSyncRows) {
        const trackReplayInfo = replayInfoByTrack.get(tid) || null;
        const syncedRow = {
          teamKey: String(meta.team || "").toLowerCase(),
          team: displayTeam || meta.team,
          finishTimeMs: bestMs,
          tasTag,
          ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
          ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
          submissionId,
          kartId: meta.kartId || null,
          ...(trackReplayInfo
            ? {
                replayId: trackReplayInfo.replayId,
                hasKsv: trackReplayInfo.hasKsv,
                replayCount: 1,
              }
            : {}),
          evaluatedAt,
        };
        syncedRowSpecs.push({ trackId: tid, bestMs, trackReplayInfo, row: syncedRow });
        syncedSingleTracks.push(tid);
      }
      if (syncedSingleTracks.length > 0) {
        updatedMeta.evaluation.syncedSingleTracks = syncedSingleTracks;
      }
    }

    d1ReplayJobs = collectReplayRenderJobsForSubmission({
      submissionId,
      meta,
      replayArtifacts: body.replayArtifacts,
      team: displayTeam || meta.team,
      tasTag,
      finishTimeMs,
    });

    if (primaryDb) {
      const d1Scored = await scoreTimeTrialSubmissionD1(primaryDb, {
        phase: effectivePhase,
        updatedMeta,
        primaryBoard: meta.board,
        primaryTrackId,
        primaryRow: primaryLbRow,
        syncedRows: syncedRowSpecs.map((s) => ({ trackId: s.trackId, row: s.row })),
        replayJobsToEnqueue: d1ReplayJobs,
        env,
        nowMs,
      });
      leaderboardUpdate = d1Scored.leaderboardUpdate;
      highlightPublished = d1Scored.highlightPublished;
      queuedRenderReplayIds = Array.isArray(d1Scored.enqueuedReplayIds) ? d1Scored.enqueuedReplayIds : [];
      replayOnlyReplayIds = Array.isArray(d1Scored.replayOnlyIds) ? d1Scored.replayOnlyIds : [];

      if (Array.isArray(d1Scored.supersededReplayIdsToPrune) && d1Scored.supersededReplayIdsToPrune.length > 0) {
        for (const oldRid of d1Scored.supersededReplayIdsToPrune) {
          try {
            await pruneReplayVideoMediaAssets({
              env,
              ctx,
              store,
              primaryDb,
              mediaR2,
              replayId: oldRid,
              nowMs,
            });
          } catch (pruneErr) {
            console.warn("[REPLAY_PRUNE_WARN]", oldRid, pruneErr?.message || pruneErr);
          }
        }
      }

      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        await removeSubmissionFromJudgeQueue(kv, submissionId, queueKey);
        await upsertTimeTrialLeaderboardEntry(
          kv,
          {
            phase: effectivePhase,
            board: meta.board,
            trackId: primaryTrackId,
            team: meta.team,
            finishTimeMs,
            tasTag,
            ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
            ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
            submissionId,
            kartId: meta.kartId || null,
            ...(primaryReplayInfo
              ? {
                  replayId: primaryReplayInfo.replayId,
                  hasKsv: primaryReplayInfo.hasKsv,
                  replayCount: replayInfoByTrack.size,
                }
              : {}),
            evaluatedAt,
            trackResults,
          },
          nowMs,
          { displayTeam }
        );
        for (const spec of syncedRowSpecs.slice(0, 19)) {
          await upsertTimeTrialLeaderboardEntry(
            kv,
            {
              phase: effectivePhase,
              board: "single_tt",
              trackId: spec.trackId,
              team: meta.team,
              finishTimeMs: spec.bestMs,
              tasTag,
              ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
              ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
              submissionId,
              kartId: meta.kartId || null,
              ...(spec.trackReplayInfo
                ? {
                    replayId: spec.trackReplayInfo.replayId,
                    hasKsv: spec.trackReplayInfo.hasKsv,
                    replayCount: 1,
                  }
                : {}),
              evaluatedAt,
            },
            nowMs,
            { skipScoredTracksUpdate: true, isSyncedSingleTrack: true, displayTeam }
          );
        }
        if (syncedSingleTracks.length > 0) {
          const tKey = scoredTracksStorageKey(effectivePhase);
          const existingTracks = (await kvReadJson(kv, tKey)) || [];
          const set = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(existingTracks) ? existingTracks : []), ...syncedSingleTracks]);
          await kv.put(tKey, JSON.stringify([...set]));
        }
        if (highlightPublished) {
          await recordHighlightEvent(kv, effectivePhase, highlightPublished, nowMs);
        }
        if (replayOnlyReplayIds.length > 0) {
          const replayOnlyJobs = d1ReplayJobs.filter((j) => replayOnlyReplayIds.includes(j.replayId));
          await markReplaysReplayOnlyKv(kv, replayOnlyJobs, nowMs);
        }
        await kv.put(`meta:${submissionId}`, JSON.stringify(updatedMeta), metaPutOpts);
      });
    } else {
      leaderboardUpdate = await upsertTimeTrialLeaderboardEntry(
        store,
        {
          phase: effectivePhase,
          board: meta.board,
          trackId: primaryTrackId,
          team: meta.team,
          finishTimeMs,
          tasTag,
          ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
          ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
          submissionId,
          kartId: meta.kartId || null,
          ...(primaryReplayInfo
            ? {
                replayId: primaryReplayInfo.replayId,
                hasKsv: primaryReplayInfo.hasKsv,
                replayCount: replayInfoByTrack.size,
              }
            : {}),
          evaluatedAt,
          trackResults,
        },
        nowMs,
        { displayTeam }
      );
      d1TtLeaderboardUpserts.push({
        phase: effectivePhase,
        board: meta.board,
        trackId: primaryTrackId,
        row: primaryLbRow,
      });

      const improvedSingleTrackSet = new Set();
      const supersededReplayIdsKv = new Set();
      if (leaderboardUpdate && leaderboardUpdate.pbImproved && leaderboardUpdate.supersededReplayId) {
        supersededReplayIdsKv.add(String(leaderboardUpdate.supersededReplayId));
      }

      for (const spec of syncedRowSpecs) {
        const syncRes = await upsertTimeTrialLeaderboardEntry(
          store,
          {
            phase: effectivePhase,
            board: "single_tt",
            trackId: spec.trackId,
            team: meta.team,
            finishTimeMs: spec.bestMs,
            tasTag,
            ...(ttDecisionStepDtMs !== null ? { decisionStepDtMs: ttDecisionStepDtMs } : {}),
            ...(rawTasTiming ? { tasTiming: rawTasTiming } : {}),
            submissionId,
            kartId: meta.kartId || null,
            ...(spec.trackReplayInfo
              ? {
                  replayId: spec.trackReplayInfo.replayId,
                  hasKsv: spec.trackReplayInfo.hasKsv,
                  replayCount: 1,
                }
              : {}),
            evaluatedAt,
          },
          nowMs,
          { skipScoredTracksUpdate: true, isSyncedSingleTrack: true, displayTeam }
        );
        d1TtLeaderboardUpserts.push({
          phase: effectivePhase,
          board: "single_tt",
          trackId: spec.trackId,
          row: spec.row,
        });
        if (syncRes && syncRes.highlightEvent) {
          syncedHighlights.push(syncRes.highlightEvent);
        }
        if (syncRes && syncRes.pbImproved) {
          improvedSingleTrackSet.add(String(spec.trackId));
          if (syncRes.supersededReplayId) {
            supersededReplayIdsKv.add(String(syncRes.supersededReplayId));
          }
        }
      }
      if (syncedSingleTracks.length > 0) {
        const tKey = scoredTracksStorageKey(effectivePhase);
        const existingTracks = (await kvReadJson(store, tKey)) || [];
        const prevList = Array.isArray(existingTracks) ? existingTracks : [];
        const set = new Set([DEFAULT_SINGLE_TT_TRACK, ...prevList]);
        const beforeSize = set.size;
        for (const tid of syncedSingleTracks) set.add(tid);
        if (!Array.isArray(existingTracks) || set.size !== beforeSize || !prevList.includes(DEFAULT_SINGLE_TT_TRACK)) {
          await store.put(tKey, JSON.stringify([...set]));
        }
      }

      const mergedHighlight = mergeSubmissionHighlights(
        leaderboardUpdate && leaderboardUpdate.highlightEvent,
        syncedHighlights,
        effectivePhase
      );
      if (mergedHighlight) {
        const hlRes = await recordHighlightEvent(store, effectivePhase, mergedHighlight, nowMs);
        if (hlRes && hlRes.recorded) {
          highlightPublished = hlRes.event;
        }
      }

      const kvJobsToRender = [];
      const kvJobsReplayOnly = [];
      const primaryPbImproved = Boolean(leaderboardUpdate && leaderboardUpdate.pbImproved);
      for (const job of d1ReplayJobs) {
        if (!job || !job.replayId) continue;
        if (primaryPbImproved || improvedSingleTrackSet.has(String(job.trackId || ""))) {
          kvJobsToRender.push(job);
        } else {
          kvJobsReplayOnly.push(job);
        }
      }
      if (d1ReplayJobs.length > 0) {
        updatedMeta.evaluation.replayIds = d1ReplayJobs.map((j) => j.replayId);
        updatedMeta.evaluation.replayEntries = d1ReplayJobs.map((j) => ({
          replayId: j.replayId,
          trackId: j.trackId,
          finishTimeMs: j.finishTimeMs,
        }));
      }
      if (kvJobsToRender.length > 0) {
        queuedRenderReplayIds = await stagePendingReplayRenderJobs(
          store,
          submissionId,
          kvJobsToRender,
          nowMs,
          { setDirtyMarker: syncedSingleTracks.length < 16 },
        );
      }
      if (kvJobsReplayOnly.length > 0) {
        replayOnlyReplayIds = await markReplaysReplayOnlyKv(store, kvJobsReplayOnly, nowMs);
      }
      // Best-effort prune of superseded old TT replay videos (keeping `.ksvx`/`.ksv` intact).
      // Only prune when we stay well under KV subrequest limits (skip on large multi-track sync).
      if (supersededReplayIdsKv.size > 0 && syncedSingleTracks.length <= 2) {
        const newReplayIdSet = new Set(d1ReplayJobs.map((j) => String(j.replayId)));
        for (const oldRid of supersededReplayIdsKv) {
          if (!oldRid || newReplayIdSet.has(oldRid)) continue;
          try {
            const oldMeta = await kvReadJson(store, `replay_meta:${oldRid}`);
            if (!oldMeta) continue;
            let stillReferenced = false;
            if (oldMeta.board && oldMeta.board !== "single_tt" && oldMeta.submissionId) {
              const multiDoc = await kvReadJson(store, leaderboardStorageKey(effectivePhase, oldMeta.board, null));
              const multiEntries = multiDoc && Array.isArray(multiDoc.entries) ? multiDoc.entries : [];
              stillReferenced = multiEntries.some((e) => e && e.submissionId === oldMeta.submissionId);
            } else if (oldMeta.board === "single_tt" && oldMeta.trackId) {
              const singleDoc = await kvReadJson(store, leaderboardStorageKey(effectivePhase, "single_tt", oldMeta.trackId));
              const singleEntries = singleDoc && Array.isArray(singleDoc.entries) ? singleDoc.entries : [];
              stillReferenced = singleEntries.some((e) => e && e.replayId === oldRid);
            }
            if (!stillReferenced) {
              await pruneReplayVideoMediaAssets({
                env,
                ctx,
                store,
                primaryDb: null,
                mediaR2,
                replayId: oldRid,
                nowMs,
              });
            }
          } catch (pruneErr) {
            console.warn("[REPLAY_PRUNE_KV_WARN]", oldRid, pruneErr?.message || pruneErr);
          }
        }
      }
      d1ReplayJobs = kvJobsToRender;
    }
  } else if (passed && BATTLE_BOARD_IDS.has(meta.board) && meta.submissionKind !== "tas" && !(metrics && metrics.submissionKind === "tas")) {
    const slotCoordinateFrame = resolveSubmissionCoordinateFrame(meta);
    battleSlotUpdate = await upsertBattlePoolSlot(
      store,
      {
        phase: effectivePhase,
        board: meta.board,
        team: meta.team,
        submissionId,
        blobId: meta.blobId || submissionId,
        kartId: meta.kartId || null,
        driverId: meta.driverId || null,
        officialColorId: Number.isInteger(meta.officialColorId) ? meta.officialColorId : null,
        privacyMode: meta.privacyMode,
        coordinateFrame: slotCoordinateFrame,
        qualifierTimeMs: finishTimeMs,
        tasTag,
        ...(decisionStepDtMs !== null ? { decisionStepDtMs } : {}),
        activatedAt: evaluatedAt,
      },
      nowMs,
      { env, ctx }
    );
    if (battleSlotUpdate) {
      d1BattleSlot = battleSlotUpdate.slotRecord || {
        teamKey: String(meta.team || "").toLowerCase(),
        team: battleSlotUpdate.team,
        submissionId,
        blobId: meta.blobId || submissionId,
        kartId: meta.kartId || null,
        ...(meta.driverId ? { driverId: meta.driverId } : {}),
        ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
        privacyMode: meta.privacyMode,
        coordinateFrame: slotCoordinateFrame,
        qualifierTimeMs: finishTimeMs,
        tasTag,
        decisionStepDtMs: battleSlotUpdate.decisionStepDtMs,
        activatedAt: evaluatedAt,
      };
      delete battleSlotUpdate.slotRecord;
    }
    if (battleSlotUpdate && battleSlotUpdate.changed) {
      const entryHl = buildBattleEntryHighlight({
        phase: effectivePhase,
        board: meta.board,
        team: battleSlotUpdate.team,
        kartId: meta.kartId || null,
        decisionStepDtMs: battleSlotUpdate.decisionStepDtMs,
        activeCount: battleSlotUpdate.activeCount,
        isUpdate: !battleSlotUpdate.isNewEntrant,
        evaluatedAt,
        nowMs,
      });
      if (entryHl) {
        const hlRes = primaryDb
          ? await recordHighlightEventD1(primaryDb, effectivePhase, entryHl, env, nowMs)
          : await recordHighlightEvent(store, effectivePhase, entryHl, nowMs);
        if (hlRes && hlRes.recorded) {
          highlightPublished = hlRes.event;
        }
      }
    }
    if (primaryDb) {
      await upsertBlobAndSubmissionD1(primaryDb, updatedMeta, { nowMs });
      await scheduleKvFallbackMirror(env, ctx, async (kv) => {
        await removeSubmissionFromJudgeQueue(kv, submissionId, queueKey);
        await kv.put(`meta:${submissionId}`, JSON.stringify(updatedMeta), metaPutOpts);
        if (highlightPublished) {
          await recordHighlightEvent(kv, effectivePhase, highlightPublished, nowMs);
        }
      });
    }
  } else if (primaryDb) {
    await upsertBlobAndSubmissionD1(primaryDb, updatedMeta, { nowMs });
    await scheduleKvFallbackMirror(env, ctx, async (kv) => {
      await removeSubmissionFromJudgeQueue(kv, submissionId, queueKey);
      await kv.put(`meta:${submissionId}`, JSON.stringify(updatedMeta), metaPutOpts);
    });
  }

  if (!primaryDb) {
    await store.put(`meta:${submissionId}`, JSON.stringify(updatedMeta), metaPutOpts);

    await scheduleD1ShadowSync(env, ctx, async (db) => {
      const batchStmts = [
        ...buildBlobAndSubmissionUpsertStatements(db, updatedMeta, null, nowMs),
        ...d1TtLeaderboardUpserts.map((u) => buildTimeTrialLeaderboardUpsertStatement(db, { ...u, nowMs })),
        ...buildEnqueueReplayRenderJobStatementsD1(
          db,
          d1ReplayJobs.map((j) => ({ ...j, forceRerender: true })),
          nowMs
        ),
      ];
      await db.batch(batchStmts);
      if (d1BattleSlot) {
        await upsertBattlePoolSlotD1(db, { phase: effectivePhase, board: meta.board, slot: d1BattleSlot }, nowMs);
      }
      if (highlightPublished) {
        await recordHighlightAndOutboxD1(db, { phase: effectivePhase, event: highlightPublished, nowMs });
      }
    });
  }

  const opsAlert = buildSubmissionEvalOpsAlert({
    submissionId,
    meta: updatedMeta,
    evaluation: updatedMeta.evaluation,
    env,
    nowMs,
  });
  if (opsAlert) {
    await enqueueOpsAlert({
      env,
      ctx,
      db: primaryDb,
      fetchImpl,
      nowMs,
      alert: opsAlert,
    });
  }

  // When a live Stage 1 Time Trial submission sets a new single_tt PB or breaks a single-track #1 record
  // with a downloadable .ksv, trigger Windows real-client verification & recording workflow asynchronously.
  const shouldDispatchNativeKsvVerify =
    passed &&
    effectivePhase === "phase1_live" &&
    TIME_TRIAL_BOARD_IDS.has(meta.board) &&
    Array.isArray(body.replayArtifacts) &&
    body.replayArtifacts.some(
      (a) =>
        a &&
        ((a.ksvxSha256 !== null && a.ksvxSha256 !== undefined && Number(a.ksvxBytes || 0) > 0) ||
          (a.ksvSha256 !== null && a.ksvSha256 !== undefined && Number(a.ksvBytes || 0) > 0))
    ) &&
    Boolean(
      (meta.board === "single_tt" && leaderboardUpdate && leaderboardUpdate.updated) ||
        syncedHighlights.length > 0
    );
  if (shouldDispatchNativeKsvVerify && env && env.JUDGE_DISPATCH_REPO && env.GITHUB_DISPATCH_TOKEN) {
    const repo = String(env.JUDGE_DISPATCH_REPO).trim();
    const token = String(env.GITHUB_DISPATCH_TOKEN).trim();
    if (GITHUB_REPO_SLUG_RX.test(repo)) {
      const dispatchTask = Promise.resolve()
        .then(() =>
          fetchImpl(`https://api.github.com/repos/${repo}/dispatches`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "User-Agent": "rekart-arena-api",
            },
            body: JSON.stringify({
              event_type: "arena_native_ksv_verify",
              client_payload: {
                submissionId,
                board: meta.board,
                trackId: meta.trackId || null,
                team: updatedMeta.teamDisplay || updatedMeta.team,
                triggeredAt: evaluatedAt,
              },
            }),
          })
        )
        .catch(() => null);
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(dispatchTask);
      }
    }
  }

  const publicLeaderboardSummary = leaderboardUpdate
    ? {
        updated: leaderboardUpdate.updated,
        tasTag: leaderboardUpdate.tasTag,
        rank: leaderboardUpdate.rank,
        tier: leaderboardUpdate.tier,
        totalEntries: leaderboardUpdate.totalEntries,
      }
    : null;

  return jsonResponse({
    ok: true,
    submissionId,
    status: updatedMeta.status,
    passed,
    tasTag,
    finishTimeMs,
    evaluatedAt,
    leaderboard: publicLeaderboardSummary,
    ...(highlightPublished ? { highlight: highlightPublished } : {}),
    ...(syncedSingleTracks.length > 0 ? { syncedSingleTracks } : {}),
    ...(queuedRenderReplayIds.length > 0 ? { queuedReplays: queuedRenderReplayIds } : {}),
    ...(replayOnlyReplayIds.length > 0 ? { replayOnlyReplays: replayOnlyReplayIds } : {}),
    ...(battleSlotUpdate ? { battleSlot: battleSlotUpdate } : {}),
  });
}
