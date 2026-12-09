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
export async function runFailFastTimeTrial({ tracks, evaluateTrack }) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new Error("scheduler: at least one track is required");
  }
  if (typeof evaluateTrack !== "function") {
    throw new Error("scheduler: evaluateTrack callback is required");
  }

  const ordered = sortTracksHardestFirst(tracks);
  const evaluatedTrackIds = [];
  const trackResults = [];
  let totalTimeMs = 0;

  for (let i = 0; i < ordered.length; i += 1) {
    const track = ordered[i];
    const trackId = String(track.trackId || `track_${i}`);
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
      const skippedTrackIds = ordered.slice(i + 1).map((t, idx) => String(t.trackId || `track_${i + 1 + idx}`));
      return {
        passed: false,
        failedTrackId: trackId,
        failureReason: reason,
        orderedTrackIds: ordered.map((t, idx) => String(t.trackId || `track_${idx}`)),
        evaluatedTrackIds,
        skippedTrackIds,
        totalTimeMs: null,
        trackResults,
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
      const skippedTrackIds = ordered.slice(i + 1).map((t, idx) => String(t.trackId || `track_${i + 1 + idx}`));
      return {
        passed: false,
        failedTrackId: trackId,
        failureReason: reason,
        orderedTrackIds: ordered.map((t, idx) => String(t.trackId || `track_${idx}`)),
        evaluatedTrackIds,
        skippedTrackIds,
        totalTimeMs: null,
        trackResults,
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
    orderedTrackIds: ordered.map((t, idx) => String(t.trackId || `track_${idx}`)),
    evaluatedTrackIds,
    skippedTrackIds: [],
    totalTimeMs,
    trackResults,
  };
}
