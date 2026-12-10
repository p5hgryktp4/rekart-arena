/*
 * ReKart Arena — Hardest-First Fail-Fast Time Trial Scheduler (`D-REKART-ARENA-V2`).
 *
 * Orders multi-track time trial pools (classic_speed 12-track / all-track) by descending
 * historical DNF rate and immediately aborts remaining tracks on the very first
 * DNF / timeout / sandbox violation — cutting wasted cloud TEE time by >90%.
 *
 * Zero external dependencies.
 */

/**
 * Sort tracks by descending `historicalDnfRate` (hardest tracks first),
 * with deterministic ascending `trackId` tie-breaker. Does not mutate input.
 */
export function sortTracksHardestFirst(tracks) {
  if (!Array.isArray(tracks)) {
    throw new Error("scheduler: tracks must be an array");
  }
  return tracks.slice().sort((a, b) => {
    const rateA = Number.isFinite(Number(a && a.historicalDnfRate)) ? Number(a.historicalDnfRate) : 0;
    const rateB = Number.isFinite(Number(b && b.historicalDnfRate)) ? Number(b.historicalDnfRate) : 0;
    if (rateB !== rateA) return rateB - rateA;
    const idA = String((a && a.trackId) || "");
    const idB = String((b && b.trackId) || "");
    return idA.localeCompare(idB);
  });
}

/**
 * Execute a multi-track Time Trial evaluation using Hardest-First Fail-Fast.
 *
 * `evaluateTrack(track, orderIndex)` must resolve to:
 *   `{ finished: boolean, dnf?: boolean, finishTimeMs?: number | null, reason?: string, ... }`
 *
 * Any 1 DNF, timeout, unfinished run, or thrown error immediately aborts all
 * remaining tracks and marks the entire submission failed (`passed: false`).
 */
export async function runFailFastTimeTrial({ tracks, evaluateTrack, concurrency = 1 }) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new Error("scheduler: at least one track is required");
  }
  if (typeof evaluateTrack !== "function") {
    throw new Error("scheduler: evaluateTrack callback is required");
  }

  const ordered = sortTracksHardestFirst(tracks);
  const maxConcurrency = Math.max(1, Math.min(ordered.length, Math.trunc(Number(concurrency) || 1)));
  const orderedTrackIds = ordered.map((t, idx) => String(t.trackId || `track_${idx}`));

  // Fast sequential path (exact deterministic Fail-Fast)
  if (maxConcurrency === 1) {
    const evaluatedTrackIds = [];
    const trackResults = [];
    let totalTimeMs = 0;

    for (let i = 0; i < ordered.length; i += 1) {
      const track = ordered[i];
      const trackId = orderedTrackIds[i];
      evaluatedTrackIds.push(trackId);

      let res;
      try {
        res = await evaluateTrack(track, i);
      } catch (err) {
        const reason = (err && err.code) || (err && err.message) || "EVALUATION_ERROR";
        trackResults.push({
          trackId,
          historicalDnfRate: Number(track.historicalDnfRate) || 0,
          finished: false,
          dnf: true,
          finishTimeMs: null,
          reason,
        });
        return {
          passed: false,
          failedTrackId: trackId,
          failureReason: reason,
          orderedTrackIds,
          evaluatedTrackIds,
          skippedTrackIds: orderedTrackIds.slice(i + 1),
          totalTimeMs: null,
          trackResults,
          concurrency: 1,
        };
      }

      const finished = Boolean(res && res.finished === true && res.dnf !== true);
      const finishTimeMs =
        finished && Number.isFinite(Number(res.finishTimeMs)) && Number(res.finishTimeMs) > 0
          ? Math.round(Number(res.finishTimeMs))
          : null;

      if (!finished || finishTimeMs === null) {
        const reason = String((res && res.reason) || "DNF");
        trackResults.push({
          trackId,
          historicalDnfRate: Number(track.historicalDnfRate) || 0,
          finished: false,
          dnf: true,
          finishTimeMs: null,
          reason,
          rawResult: res || null,
        });
        return {
          passed: false,
          failedTrackId: trackId,
          failureReason: reason,
          orderedTrackIds,
          evaluatedTrackIds,
          skippedTrackIds: orderedTrackIds.slice(i + 1),
          totalTimeMs: null,
          trackResults,
          concurrency: 1,
        };
      }

      totalTimeMs += finishTimeMs;
      trackResults.push({
        trackId,
        historicalDnfRate: Number(track.historicalDnfRate) || 0,
        finished: true,
        dnf: false,
        finishTimeMs,
        reason: null,
        rawResult: res,
      });
    }

    return {
      passed: true,
      failedTrackId: null,
      failureReason: null,
      orderedTrackIds,
      evaluatedTrackIds,
      skippedTrackIds: [],
      totalTimeMs,
      trackResults,
      concurrency: 1,
    };
  }

  // Multi-core bounded worker pool (Route A 32-64 vCPU fan-out) preserving Hardest-First + Fail-Fast.
  // Phase A: Probe the single hardest track (ordered[0]) first so broken/DNF submissions abort
  //          immediately with ZERO wasted compute on remaining tracks (its 10 attempts still fan out).
  // Phase B: Fan out ordered[1..N-1] across `maxConcurrency` workers; any failure sets `aborted = true`
  //          so zero additional tracks are dispatched while in-flight workers settle cleanly.
  const resultsByIdx = new Array(ordered.length).fill(null);
  const startedIndices = new Set();
  const abortCtrl = typeof AbortController === "function" ? new AbortController() : null;
  let aborted = false;

  async function runOne(idx) {
    startedIndices.add(idx);
    const track = ordered[idx];
    const trackId = orderedTrackIds[idx];
    try {
      const res = await evaluateTrack(track, idx, {
        signal: abortCtrl ? abortCtrl.signal : null,
        isAborted: () => aborted,
      });
      const finished = Boolean(res && res.finished === true && res.dnf !== true);
      const finishTimeMs =
        finished && Number.isFinite(Number(res.finishTimeMs)) && Number(res.finishTimeMs) > 0
          ? Math.round(Number(res.finishTimeMs))
          : null;
      if (!finished || finishTimeMs === null) {
        aborted = true;
        if (abortCtrl) abortCtrl.abort();
        resultsByIdx[idx] = {
          trackId,
          historicalDnfRate: Number(track.historicalDnfRate) || 0,
          finished: false,
          dnf: true,
          finishTimeMs: null,
          reason: String((res && res.reason) || "DNF"),
          rawResult: res || null,
        };
        return false;
      }
      resultsByIdx[idx] = {
        trackId,
        historicalDnfRate: Number(track.historicalDnfRate) || 0,
        finished: true,
        dnf: false,
        finishTimeMs,
        reason: null,
        rawResult: res,
      };
      return true;
    } catch (err) {
      aborted = true;
      if (abortCtrl) abortCtrl.abort();
      resultsByIdx[idx] = {
        trackId,
        historicalDnfRate: Number(track.historicalDnfRate) || 0,
        finished: false,
        dnf: true,
        finishTimeMs: null,
        reason: (err && err.code) || (err && err.message) || "EVALUATION_ERROR",
      };
      return false;
    }
  }

  // Phase A: hardest-track Fail-Fast gate
  const probeOk = await runOne(0);

  // Phase B: parallel fan-out over remaining tracks
  if (probeOk && ordered.length > 1) {
    let nextIdx = 1;
    async function workerLoop() {
      while (!aborted) {
        const idx = nextIdx;
        if (idx >= ordered.length) return;
        nextIdx += 1;
        await runOne(idx);
      }
    }
    const poolSize = Math.min(maxConcurrency, ordered.length - 1);
    const workers = Array.from({ length: poolSize }, () => workerLoop());
    await Promise.all(workers);
  }

  const evaluatedTrackIds = [];
  const skippedTrackIds = [];
  const trackResults = [];
  let firstFailure = null;
  let totalTimeMs = 0;

  for (let i = 0; i < ordered.length; i += 1) {
    if (startedIndices.has(i) && resultsByIdx[i]) {
      const r = resultsByIdx[i];
      evaluatedTrackIds.push(orderedTrackIds[i]);
      trackResults.push(r);
      if (!r.finished || r.dnf) {
        if (!firstFailure) firstFailure = r;
      } else {
        totalTimeMs += r.finishTimeMs;
      }
    } else {
      skippedTrackIds.push(orderedTrackIds[i]);
    }
  }

  if (firstFailure) {
    return {
      passed: false,
      failedTrackId: firstFailure.trackId,
      failureReason: firstFailure.reason,
      orderedTrackIds,
      evaluatedTrackIds,
      skippedTrackIds,
      totalTimeMs: null,
      trackResults,
      concurrency: maxConcurrency,
    };
  }

  return {
    passed: true,
    failedTrackId: null,
    failureReason: null,
    orderedTrackIds,
    evaluatedTrackIds,
    skippedTrackIds: [],
    totalTimeMs,
    trackResults,
    concurrency: maxConcurrency,
  };
}
