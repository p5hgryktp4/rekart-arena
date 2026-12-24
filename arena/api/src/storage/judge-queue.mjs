import {
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  MAX_JUDGE_QUEUE_LENGTH,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
} from "../config/constants.mjs";
import { kvReadJson } from "../lib/http.mjs";

export async function removeManySubmissionsFromJudgeQueue(store, idsSet, queueKey = JUDGE_QUEUE_STANDARD_KEY) {
  if (!store || !idsSet || idsSet.size === 0) return;
  const rawQueue = await kvReadJson(store, queueKey);
  if (!Array.isArray(rawQueue) || rawQueue.length === 0) return;
  const next = rawQueue.filter((item) => item && !idsSet.has(item.submissionId));
  if (next.length !== rawQueue.length) {
    await store.put(queueKey, JSON.stringify(next));
  }
}

export async function enqueueStandardJudgeJob(store, meta) {
  if (!store || !meta || meta.privacyMode !== PRIVACY_MODE_STANDARD) return;
  const rawQueue = await kvReadJson(store, JUDGE_QUEUE_STANDARD_KEY);
  const queue = Array.isArray(rawQueue) ? rawQueue : [];
  if (queue.some((item) => item && item.submissionId === meta.submissionId)) return;
  queue.push({
    submissionId: meta.submissionId,
    board: meta.board,
    trackId: meta.trackId || null,
    team: meta.team,
    phase: meta.phase || "phase0_prep",
    enqueuedAt: meta.receivedAt,
    status: "queued",
    claimedBy: null,
    claimedAt: null,
    leaseExpiresAt: 0,
    attempts: 0,
  });
  await store.put(JUDGE_QUEUE_STANDARD_KEY, JSON.stringify(queue.slice(-MAX_JUDGE_QUEUE_LENGTH)));
}

export async function enqueueConfidentialJudgeJob(store, meta) {
  if (!store || !meta || meta.privacyMode !== PRIVACY_MODE_CONFIDENTIAL) return;
  const rawQueue = await kvReadJson(store, JUDGE_QUEUE_CONFIDENTIAL_KEY);
  const queue = Array.isArray(rawQueue) ? rawQueue : [];
  if (queue.some((item) => item && item.submissionId === meta.submissionId)) return;
  queue.push({
    submissionId: meta.submissionId,
    board: meta.board,
    trackId: meta.trackId || null,
    team: meta.team,
    phase: meta.phase || "phase0_prep",
    enqueuedAt: meta.receivedAt,
    status: "queued",
    claimedBy: null,
    claimedAt: null,
    leaseExpiresAt: 0,
    attempts: 0,
  });
  await store.put(JUDGE_QUEUE_CONFIDENTIAL_KEY, JSON.stringify(queue.slice(-MAX_JUDGE_QUEUE_LENGTH)));
}

export async function removeSubmissionFromJudgeQueue(store, submissionId, queueKey = JUDGE_QUEUE_STANDARD_KEY) {
  if (!store || !submissionId) return;
  const rawQueue = await kvReadJson(store, queueKey);
  if (!Array.isArray(rawQueue) || rawQueue.length === 0) return;
  const next = rawQueue.filter((item) => item && item.submissionId !== submissionId);
  if (next.length !== rawQueue.length) {
    await store.put(queueKey, JSON.stringify(next));
  }
}
