import {
  validateArenaColorPreferenceInput,
  validateArenaDriverPreferenceInput,
} from "../../../../WebClient/public/play/arena-appearance.js";
import { assignLeaderboardTiers } from "../../../judge/tiers.mjs";
import {
  MAX_PUBLIC_HIGHLIGHTS,
  buildRankedView,
  detectBattleBoardHighlight,
  detectBoardHighlight,
  leaderboardEntryKey,
  loadPublicHighlights,
  normalizeDecisionStepDtMs,
  recordHighlightEvent,
} from "../../record-events.mjs";
import {
  BATTLE_BOARD_IDS,
  BATTLE_POOL_SCHEMA,
  DEFAULT_SINGLE_TT_TRACK,
  LEADERBOARD_SCHEMA,
  MAX_ACTIVE_BATTLE_POOL,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
  TIME_TRIAL_BOARD_IDS,
  TRACK_ID_RX,
  VALID_ENGINE_IDS_SET,
  VALID_SUB_ID_RX,
  isValidTeamSlug,
} from "../config/constants.mjs";
import {
  loadTeamsRegistryKv,
  resolveTeamDisplaySlug,
  resolveTeamProfileSnapshot,
} from "./auth-teams.mjs";
import {
  buildDeterministicBattleReplayId,
  sanitizeReplayId,
  stagePendingReplayRenderJobs,
} from "./replays.mjs";
import { sha256Hex } from "../lib/crypto.mjs";
import {
  jsonResponse,
  kvReadJson,
} from "../lib/http.mjs";
import {
  enqueueReplayRenderJobsD1,
  hydrateExistingHighlightReplayIdsD1,
  listHighlightedSingleTrackIdsD1,
  listScoredSingleTrackIdsD1,
  loadBattlePoolDocD1,
  loadLeaderboardDocD1,
  loadPublicHighlightsD1,
  loadTeamsRegistryD1,
  recordHighlightEventD1,
} from "../storage/d1-queries.mjs";
import {
  getPrimaryD1,
  recordHighlightAndOutboxD1,
  removeBattlePoolSlotD1,
  scheduleD1ShadowSync,
  scheduleKvFallbackMirror,
  syncLeaderboardDocToD1,
  upsertBattlePoolSlotD1,
} from "../storage/d1-repository.mjs";

export function battlePoolStorageKey(phase, board) {
  return `battle_pool:${String(phase || "phase0_prep").trim()}:${board}`;
}

export async function loadBattlePoolDoc(store, phase, board, env = null) {
  const primaryDb = getPrimaryD1(env);
  if (primaryDb) {
    return loadBattlePoolDocD1(primaryDb, phase, board);
  }
  if (!store || !BATTLE_BOARD_IDS.has(board)) {
    return { schema: BATTLE_POOL_SCHEMA, phase: String(phase || "phase0_prep").trim(), board, updatedAt: null, slots: {} };
  }
  const key = battlePoolStorageKey(phase, board);
  const raw = await kvReadJson(store, key);
  if (raw && typeof raw === "object" && raw.slots && typeof raw.slots === "object") {
    return {
      schema: BATTLE_POOL_SCHEMA,
      phase: String(phase || "phase0_prep").trim(),
      board,
      updatedAt: raw.updatedAt || null,
      slots: { ...raw.slots },
    };
  }
  return { schema: BATTLE_POOL_SCHEMA, phase: String(phase || "phase0_prep").trim(), board, updatedAt: null, slots: {} };
}

export async function upsertBattlePoolSlot(
  store,
  { phase, board, team, submissionId, blobId, kartId, driverId = null, officialColorId = null, privacyMode, coordinateFrame = null, qualifierTimeMs, tasTag, decisionStepDtMs = null, activatedAt },
  nowMs,
  opts = {}
) {
  const { env = null, ctx = null } = opts;
  const primaryDb = getPrimaryD1(env);
  if (!BATTLE_BOARD_IDS.has(board) || (!primaryDb && !store)) return null;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const normTeam = String(team || "").toLowerCase();
  const teamProfile = await resolveTeamProfileSnapshot(store, normTeam, nowMs, env);
  const displayTeam = teamProfile.teamDisplay;
  const doc = primaryDb
    ? await loadBattlePoolDocD1(primaryDb, cleanPhase, board)
    : await loadBattlePoolDoc(store, cleanPhase, board);
  const prev = doc.slots[normTeam] || null;
  const replacedSubmissionId = prev && prev.submissionId !== submissionId ? prev.submissionId : null;
  const cleanDecisionDt = normalizeDecisionStepDtMs(decisionStepDtMs, 16);
  const resolvedCoordinateFrame =
    coordinateFrame === "web-mirrored"
      ? "web-mirrored"
      : coordinateFrame === "native"
        ? "native"
        : null;
  const drvCheck = validateArenaDriverPreferenceInput(driverId);
  const resolvedDriverId = (drvCheck.ok && drvCheck.value) ? drvCheck.value : teamProfile.preferredDriverId;
  const colCheck = validateArenaColorPreferenceInput(officialColorId);
  const resolvedColorId = (colCheck.ok && colCheck.value !== null) ? colCheck.value : teamProfile.preferredColorId;
  const slotRecord = {
    teamKey: normTeam,
    team: displayTeam,
    submissionId,
    blobId: blobId || submissionId,
    kartId: kartId || null,
    ...(resolvedDriverId ? { driverId: resolvedDriverId } : {}),
    ...(resolvedColorId !== null ? { officialColorId: resolvedColorId } : {}),
    privacyMode: privacyMode || PRIVACY_MODE_STANDARD,
    ...(resolvedCoordinateFrame ? { coordinateFrame: resolvedCoordinateFrame } : {}),
    qualifierTimeMs: Number.isFinite(Number(qualifierTimeMs)) ? Math.round(Number(qualifierTimeMs)) : null,
    tasTag: normalizeTasTag(tasTag),
    decisionStepDtMs: cleanDecisionDt,
    activatedAt: activatedAt || new Date(nowMs).toISOString(),
  };
  doc.slots[normTeam] = slotRecord;
  doc.updatedAt = slotRecord.activatedAt;
  if (primaryDb) {
    await upsertBattlePoolSlotD1(primaryDb, { phase: cleanPhase, board, slot: slotRecord }, nowMs);
    await scheduleKvFallbackMirror(env, ctx, (kv) =>
      kv.put(battlePoolStorageKey(cleanPhase, board), JSON.stringify(doc))
    );
  } else {
    await store.put(battlePoolStorageKey(cleanPhase, board), JSON.stringify(doc));
  }
  return {
    board,
    team: displayTeam,
    submissionId,
    replacedSubmissionId,
    isNewEntrant: !prev,
    changed: !prev || replacedSubmissionId !== null,
    decisionStepDtMs: cleanDecisionDt,
    activeCount: Object.keys(doc.slots).length,
    slotRecord,
  };
}

function compareBattleSlotsByQualifier(a, b) {
  const ta = Number.isFinite(Number(a && a.qualifierTimeMs)) ? Number(a.qualifierTimeMs) : Infinity;
  const tb = Number.isFinite(Number(b && b.qualifierTimeMs)) ? Number(b && b.qualifierTimeMs) : Infinity;
  if (ta !== tb) return ta - tb;
  const actCmp = String((a && a.activatedAt) || "").localeCompare(String((b && b.activatedAt) || ""));
  if (actCmp !== 0) return actCmp;
  return String((a && (a.teamKey || a.team)) || "").localeCompare(
    String((b && (b.teamKey || b.team)) || "")
  );
}

/**
 * Enforce the 32-slot active battle pool cap (`MAX_ACTIVE_BATTLE_POOL = 32`):
 *   - While `allSlots.length <= maxSlots` (`1..32`), all qualified slots are active.
 *   - When `allSlots.length > maxSlots` (`> 32`), protect the top `maxSlots - relegationSize`
 *     (`24`) rated defenders already on the board leaderboard (`rating DESC, wins DESC`) and
 *     fill the remaining `8` contested slots with the fastest qualifiers (`qualifierTimeMs ASC`)
 *     among relegation-zone defenders and fresh challengers; overflow entrants stay in `reserveSlots`.
 */
export function selectActiveBattlePoolSlots(
  allSlots,
  boardLbDoc,
  { maxSlots = MAX_ACTIVE_BATTLE_POOL, relegationSize = 8 } = {}
) {
  const cap = Math.max(2, Math.trunc(Number(maxSlots) || MAX_ACTIVE_BATTLE_POOL));
  const relCap = Math.max(1, Math.min(cap, Math.trunc(Number(relegationSize) || 8)));
  const valid = (Array.isArray(allSlots) ? allSlots : []).filter((s) => s && s.submissionId);
  if (valid.length <= cap) {
    return {
      activeSlots: [...valid].sort(compareBattleSlotsByQualifier),
      reserveSlots: [],
    };
  }
  const slotByTeamKey = new Map();
  for (const s of valid) {
    const tk = String(s.teamKey || s.team || "").trim().toLowerCase();
    if (tk) slotByTeamKey.set(tk, s);
  }
  const lbEntries = Array.isArray(boardLbDoc && boardLbDoc.entries) ? boardLbDoc.entries : [];
  const rankedDefenders = [...lbEntries]
    .filter((row) => row && typeof row === "object")
    .sort((a, b) => {
      const ra = Number.isFinite(Number(a.ratingExact ?? a.rating)) ? Number(a.ratingExact ?? a.rating) : -Infinity;
      const rb = Number.isFinite(Number(b.ratingExact ?? b.rating)) ? Number(b.ratingExact ?? b.rating) : -Infinity;
      if (rb !== ra) return rb - ra;
      const wa = Number(a.wins) || 0;
      const wb = Number(b.wins) || 0;
      if (wb !== wa) return wb - wa;
      return String(a.teamKey || a.team || "").localeCompare(String(b.teamKey || b.team || ""));
    });

  const safeDefenderCap = Math.max(0, cap - relCap);
  const selectedKeys = new Set();
  const selected = [];
  for (const row of rankedDefenders) {
    if (selected.length >= safeDefenderCap) break;
    const tk = String(row.teamKey || row.team || "").trim().toLowerCase();
    const slot = tk ? slotByTeamKey.get(tk) : null;
    if (slot && !selectedKeys.has(tk)) {
      selectedKeys.add(tk);
      selected.push(slot);
    }
  }

  const remaining = valid
    .filter((s) => {
      const tk = String(s.teamKey || s.team || "").trim().toLowerCase();
      return !selectedKeys.has(tk);
    })
    .sort(compareBattleSlotsByQualifier);

  const openCount = Math.max(0, cap - selected.length);
  const contestedWinners = remaining.slice(0, openCount);
  const reserveSlots = remaining.slice(openCount);
  return {
    activeSlots: [...selected, ...contestedWinners].sort(compareBattleSlotsByQualifier),
    reserveSlots,
  };
}

export async function computeBattleRosterStatus(poolDoc, boardLbDoc) {
  const allSlots = Object.values((poolDoc && poolDoc.slots) || {}).filter((s) => s && s.submissionId);
  const { activeSlots, reserveSlots } = selectActiveBattlePoolSlots(allSlots, boardLbDoc);
  const lbEntries = Array.isArray(boardLbDoc && boardLbDoc.entries) ? boardLbDoc.entries : [];
  const completedBatchesCount = Array.isArray(boardLbDoc && boardLbDoc.recentBatchIds)
    ? boardLbDoc.recentBatchIds.length
    : boardLbDoc && boardLbDoc.lastBatchId
      ? 1
      : 0;
  const racedSubIds = new Set();
  const racedByTeamKey = new Map();
  for (const row of lbEntries) {
    if (!row || typeof row !== "object") continue;
    const rSubId = String(row.submissionId || "").trim();
    if (rSubId) racedSubIds.add(rSubId);
    const rTeamKey = String(row.teamKey || row.team || "").trim().toLowerCase();
    if (rTeamKey && !racedByTeamKey.has(rTeamKey)) {
      racedByTeamKey.set(rTeamKey, row);
    }
  }
  const hasSlotAlreadyRaced = (slot) => {
    const subId = String(slot.submissionId || "").trim();
    if (subId && racedSubIds.has(subId)) return true;
    const tk = String(slot.teamKey || slot.team || "").trim().toLowerCase();
    if (tk && racedByTeamKey.has(tk)) {
      const lbRow = racedByTeamKey.get(tk);
      const lbSubId = String((lbRow && lbRow.submissionId) || "").trim();
      if (lbSubId) return lbSubId === subId;
      if (lbRow && lbRow.evaluatedAt && slot.activatedAt && String(slot.activatedAt) > String(lbRow.evaluatedAt)) {
        return false;
      }
      return true;
    }
    return false;
  };
  let pendingNewModelsCount = 0;
  let confidentialModelsCount = 0;
  for (const slot of activeSlots) {
    if (!hasSlotAlreadyRaced(slot)) pendingNewModelsCount += 1;
    if (slot.privacyMode === PRIVACY_MODE_CONFIDENTIAL) confidentialModelsCount += 1;
  }
  const hasConfidentialModels = confidentialModelsCount > 0;
  const requiresConfidentialTee = activeSlots.length >= 1 && hasConfidentialModels;
  const requiredChannel = hasConfidentialModels ? PRIVACY_MODE_CONFIDENTIAL : PRIVACY_MODE_STANDARD;
  const canonicalRoster = activeSlots
    .map((s) => `${String(s.teamKey || s.team || "").trim().toLowerCase()}:${String(s.submissionId || "").trim()}`)
    .sort()
    .join("|");
  const rosterDigest = activeSlots.length >= 1 ? await sha256Hex(canonicalRoster) : null;
  const lastRacedRosterDigest =
    boardLbDoc && typeof boardLbDoc.lastRosterDigest === "string" && boardLbDoc.lastRosterDigest
      ? boardLbDoc.lastRosterDigest
      : null;
  const shouldRunBattle = activeSlots.length >= 1 && pendingNewModelsCount > 0;
  const skipReason =
    activeSlots.length < 1
      ? "INSUFFICIENT_PARTICIPANTS"
      : pendingNewModelsCount === 0
        ? "NO_NEW_MODELS_SINCE_LAST_BATCH"
        : null;
  return {
    allSlots,
    activeSlots,
    reserveSlots,
    completedBatchesCount,
    racedSubIds,
    racedByTeamKey,
    hasSlotAlreadyRaced,
    pendingNewModelsCount,
    confidentialModelsCount,
    hasConfidentialModels,
    requiresConfidentialTee,
    requiredChannel,
    rosterDigest,
    lastRacedRosterDigest,
    shouldRunBattle,
    skipReason,
  };
}

export async function removeTeamFromBattlePool(
  store,
  { phase, board, team, expectedSubmissionId = null },
  nowMs = Date.now(),
  opts = {}
) {
  const { env = null, ctx = null } = opts;
  const primaryDb = getPrimaryD1(env);
  if (!BATTLE_BOARD_IDS.has(board) || (!primaryDb && !store)) return false;
  const cleanPhase = String(phase || "phase0_prep").trim();
  const normTeam = String(team || "").toLowerCase();
  if (primaryDb) {
    const doc = await loadBattlePoolDocD1(primaryDb, cleanPhase, board);
    const existing = doc.slots[normTeam];
    if (!existing) return false;
    if (expectedSubmissionId && existing.submissionId !== expectedSubmissionId) return false;
    await removeBattlePoolSlotD1(primaryDb, {
      phase: cleanPhase,
      board,
      teamKey: normTeam,
      expectedSubmissionId,
    });
    delete doc.slots[normTeam];
    doc.updatedAt = new Date(nowMs).toISOString();
    await scheduleKvFallbackMirror(env, ctx, (kv) =>
      Object.keys(doc.slots).length > 0
        ? kv.put(battlePoolStorageKey(cleanPhase, board), JSON.stringify(doc))
        : kv.delete(battlePoolStorageKey(cleanPhase, board))
    );
    return true;
  }
  const doc = await loadBattlePoolDoc(store, cleanPhase, board);
  const existing = doc.slots[normTeam];
  if (!existing) return false;
  if (expectedSubmissionId && existing.submissionId !== expectedSubmissionId) return false;
  delete doc.slots[normTeam];
  doc.updatedAt = new Date(nowMs).toISOString();
  await store.put(battlePoolStorageKey(cleanPhase, board), JSON.stringify(doc));
  return true;
}

export function leaderboardStorageKey(phase, board, trackId) {
  const cleanPhase = String(phase || "phase0_prep").trim();
  if (board === "single_tt") {
    const cleanTrack = String(trackId || DEFAULT_SINGLE_TT_TRACK).trim();
    return `lb:${cleanPhase}:single_tt:${cleanTrack}`;
  }
  return `lb:${cleanPhase}:${board}`;
}

export function scoredTracksStorageKey(phase) {
  return `lb_scored_tracks:${String(phase || "phase0_prep").trim()}`;
}

export function normalizeTasTag(raw) {
  const s = String(raw || "AI").trim().toUpperCase();
  return s === "TAS" ? "TAS" : "AI";
}

export function sanitizeTrackTelemetry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const intKeys = ["stepsCompleted", "hostStallRecovered", "timeoutStepIndex"];
  const floatKeys = [
    "p99StepMs",
    "maxStepMs",
    "workerP99StepMs",
    "workerMaxStepMs",
    "maxHostOverrunMs",
    "timeoutLimitMs",
    "timeoutHostElapsedMs",
    "timeoutHostOverrunMs",
    "timeoutWorkerMs",
  ];
  for (const k of intKeys) {
    if (raw[k] !== undefined && raw[k] !== null && Number.isFinite(Number(raw[k])) && Number(raw[k]) >= 0) {
      out[k] = Math.trunc(Number(raw[k]));
    }
  }
  for (const k of floatKeys) {
    if (raw[k] !== undefined && raw[k] !== null && Number.isFinite(Number(raw[k])) && Number(raw[k]) >= 0) {
      out[k] = Math.round(Number(raw[k]) * 1000) / 1000;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function sanitizeJudgeAnomaly(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const severity = raw.severity === "critical" ? "critical" : raw.severity === "warning" ? "warning" : null;
  const code = typeof raw.code === "string" ? raw.code.trim().slice(0, 80) : "";
  const summary = typeof raw.summary === "string" ? raw.summary.trim().slice(0, 280) : "";
  if (!severity || !code) return null;
  return {
    anomalous: severity === "critical",
    severity,
    code,
    ...(summary ? { summary } : {}),
  };
}

export function sanitizeTrackResultsSummary(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 160).map((item) => {
    const telemetry = item && item.telemetry ? sanitizeTrackTelemetry(item.telemetry) : null;
    return {
      trackId: String((item && item.trackId) || "").slice(0, 64),
      finished: Boolean(item && item.finished === true),
      finishTimeMs:
        item && item.finished === true && Number.isFinite(Number(item.finishTimeMs)) && Number(item.finishTimeMs) > 0
          ? Math.round(Number(item.finishTimeMs))
          : null,
      attempts: Number.isFinite(Number(item && item.attempts)) ? Math.max(0, Math.trunc(Number(item.attempts))) : null,
      ...(item && item.reason ? { reason: String(item.reason).slice(0, 160) } : {}),
      ...(telemetry ? { telemetry } : {}),
    };
  });
}

export function sanitizeTasTiming(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tmRaw = typeof raw.timingMode === "string" ? raw.timingMode.trim().toLowerCase() : "";
  const timingMode = tmRaw === "fixed" || tmRaw === "variable" ? tmRaw : null;
  const stepDtMs =
    raw.stepDtMs === null
      ? null
      : (Number.isInteger(Number(raw.stepDtMs)) && Number(raw.stepDtMs) >= 1 && Number(raw.stepDtMs) <= 500
          ? Math.trunc(Number(raw.stepDtMs))
          : undefined);
  const sampleRateHz =
    Number.isFinite(Number(raw.sampleRateHz)) && Number(raw.sampleRateHz) > 0
      ? Math.round(Number(raw.sampleRateHz) * 100) / 100
      : undefined;
  const effectiveSampleRateHz =
    Number.isFinite(Number(raw.effectiveSampleRateHz)) && Number(raw.effectiveSampleRateHz) > 0
      ? Math.round(Number(raw.effectiveSampleRateHz) * 100) / 100
      : undefined;
  const hasActionEvents = typeof raw.hasActionEvents === "boolean" ? raw.hasActionEvents : undefined;
  if (!timingMode && stepDtMs === undefined && sampleRateHz === undefined && effectiveSampleRateHz === undefined) {
    return null;
  }
  return {
    ...(timingMode ? { timingMode } : {}),
    ...(stepDtMs !== undefined ? { stepDtMs } : {}),
    ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
    ...(effectiveSampleRateHz !== undefined ? { effectiveSampleRateHz } : {}),
    ...(hasActionEvents !== undefined ? { hasActionEvents } : {}),
  };
}

export function normalizeSubmissionKind(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return s === "tas" ? "tas" : "model";
}

export async function upsertTimeTrialLeaderboardEntry(store, entry, nowMs, opts = {}) {
  if (!store || !TIME_TRIAL_BOARD_IDS.has(entry.board)) return null;
  const key = leaderboardStorageKey(entry.phase, entry.board, entry.trackId);
  const existingDoc = await kvReadJson(store, key);
  const beforeEntries = existingDoc && Array.isArray(existingDoc.entries) ? existingDoc.entries.slice() : [];
  const entries = beforeEntries.slice();
  const normTeam = String(entry.team || "").toLowerCase();
  const displayTeam = opts.displayTeam || (await resolveTeamDisplaySlug(store, normTeam, nowMs));
  const candidateTag = normalizeTasTag(entry.tasTag);
  const candidateDecisionDt =
    candidateTag === "AI" ? normalizeDecisionStepDtMs(entry.decisionStepDtMs, 16) : null;
  const candidateEntryKey = leaderboardEntryKey(normTeam, candidateTag, candidateDecisionDt);
  // Key per-team best independently by `(teamKey, "AI", decisionStepDtMs)` & `(teamKey, "TAS")`
  // so different AI intervals (8ms / 16ms / 32ms ...) and TAS records never overwrite each other!
  const idx = entries.findIndex(
    (e) => leaderboardEntryKey(e && (e.teamKey || e.team), e && e.tasTag, e && e.decisionStepDtMs) === candidateEntryKey
  );

  const cleanTasTiming = candidateTag === "TAS" ? sanitizeTasTiming(entry.tasTiming) : null;
  const cleanReplayId = entry.replayId ? sanitizeReplayId(entry.replayId) : null;
  const cleanReplayCount =
    Number.isInteger(Number(entry.replayCount)) && Number(entry.replayCount) >= 1
      ? Math.min(160, Number(entry.replayCount))
      : 1;
  const candidate = {
    teamKey: normTeam,
    team: displayTeam,
    finishTimeMs: Math.round(Number(entry.finishTimeMs)),
    tasTag: candidateTag,
    ...(candidateDecisionDt !== null ? { decisionStepDtMs: candidateDecisionDt } : {}),
    ...(cleanTasTiming ? { tasTiming: cleanTasTiming } : {}),
    submissionId: entry.submissionId,
    kartId: entry.kartId || null,
    ...(cleanReplayId
      ? {
          replayId: cleanReplayId,
          ...(entry.hasKsv === false ? { hasKsv: false } : { hasKsv: true }),
          ...(cleanReplayCount > 1 ? { replayCount: cleanReplayCount } : {}),
        }
      : {}),
    evaluatedAt: entry.evaluatedAt,
  };

  let updated = false;
  let pbImproved = false;
  let supersededReplayId = null;
  let supersededSubmissionId = null;
  if (idx === -1) {
    entries.push(candidate);
    updated = true;
    pbImproved = true;
  } else {
    const prev = entries[idx];
    const prevMs = Number(prev.finishTimeMs);
    if (!Number.isFinite(prevMs) || candidate.finishTimeMs < prevMs) {
      entries[idx] = candidate;
      updated = true;
      pbImproved = true;
      if (prev.replayId && prev.replayId !== candidate.replayId) {
        supersededReplayId = String(prev.replayId);
      }
      if (prev.submissionId && prev.submissionId !== candidate.submissionId) {
        supersededSubmissionId = String(prev.submissionId);
      }
    } else if (prev.team !== displayTeam) {
      entries[idx] = { ...prev, team: displayTeam };
      updated = true;
    }
  }

  entries.sort((a, b) => {
    const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
    if (dt !== 0) return dt;
    const tagDiff = (normalizeTasTag(a.tasTag) === "AI" ? 0 : 1) - (normalizeTasTag(b.tasTag) === "AI" ? 0 : 1);
    if (tagDiff !== 0) return tagDiff;
    return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
  });

  const nextDoc = {
    schema: LEADERBOARD_SCHEMA,
    phase: entry.phase,
    board: entry.board,
    ...(entry.board === "single_tt" ? { trackId: entry.trackId || DEFAULT_SINGLE_TT_TRACK } : {}),
    updatedAt: entry.evaluatedAt,
    entries,
  };
  if (!existingDoc || updated) {
    await store.put(key, JSON.stringify(nextDoc));
  }

  if (entry.board === "single_tt" && !opts.skipScoredTracksUpdate) {
    const tKey = scoredTracksStorageKey(entry.phase);
    const existingTracks = (await kvReadJson(store, tKey)) || [];
    const set = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(existingTracks) ? existingTracks : [])]);
    set.add(entry.trackId || DEFAULT_SINGLE_TT_TRACK);
    await store.put(tKey, JSON.stringify([...set]));
  }

  // Rank independently by (teamKey, "AI", decisionStepDtMs) & (teamKey, "TAS")
  const bestPerEntry = [];
  const seenEntryKeys = new Set();
  for (const row of entries) {
    const tk = String((row && row.teamKey) || (row && row.team) || "").toLowerCase();
    const ek = leaderboardEntryKey(tk, row && row.tasTag, row && row.decisionStepDtMs);
    if (!ek || seenEntryKeys.has(ek)) continue;
    seenEntryKeys.add(ek);
    bestPerEntry.push(row);
  }
  const ranked = assignLeaderboardTiers(bestPerEntry).entries;
  const myRow =
    ranked.find(
      (r) => leaderboardEntryKey(r.teamKey || r.team, r.tasTag, r.decisionStepDtMs) === candidateEntryKey
    ) || null;
  const highlightEvent = detectBoardHighlight({
    phase: entry.phase,
    board: entry.board,
    trackId: entry.board === "single_tt" ? (entry.trackId || DEFAULT_SINGLE_TT_TRACK) : null,
    beforeEntries,
    afterEntries: entries,
    candidate,
    updated,
    isSyncedSingleTrack: Boolean(opts && opts.isSyncedSingleTrack),
    nowMs,
  });
  return {
    updated,
    pbImproved,
    supersededReplayId,
    supersededSubmissionId,
    tasTag: candidateTag,
    rank: myRow ? myRow.rank : null,
    tier: myRow ? myRow.tier : null,
    totalEntries: ranked.length,
    highlightEvent,
  };
}

function buildPublicPendingLeaderboardEntries({
  pendingMetas = [],
  isBattleBoard = false,
  tasFilter = "all",
  isWarmup = false,
  ownedSet = null,
}) {
  if (!Array.isArray(pendingMetas) || pendingMetas.length === 0) return [];
  if (isBattleBoard && tasFilter === "tas") return [];
  const sorted = pendingMetas
    .filter(
      (m) =>
        m &&
        typeof m === "object" &&
        (m.status === "running" ||
          m.status === "queued" ||
          m.status === "queued_ciphertext" ||
          m.status === "queued_qualifier_tt")
    )
    .slice()
    .sort((a, b) => {
      const aRun = a.status === "running" ? 0 : 1;
      const bRun = b.status === "running" ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      return String(b.receivedAt || "").localeCompare(String(a.receivedAt || ""));
    });

  const bySlot = new Map();
  for (const meta of sorted) {
    const teamDisplay = String(meta.teamDisplay || meta.team || "").trim();
    const teamKey = teamDisplay.toLowerCase();
    if (!teamKey) continue;
    const pendingTag = isBattleBoard
      ? "AI"
      : normalizeSubmissionKind(meta.submissionKind) === "tas"
        ? "TAS"
        : "AI";
    if (!isBattleBoard && tasFilter === "ai" && pendingTag !== "AI") continue;
    if (!isBattleBoard && tasFilter === "tas" && pendingTag !== "TAS") continue;
    const slotKey = isBattleBoard ? teamKey : `${teamKey}:${pendingTag}`;
    const existing = bySlot.get(slotKey);
    if (existing) {
      existing.pendingCount += 1;
      continue;
    }
    bySlot.set(slotKey, { meta, teamKey, teamDisplay, pendingTag, pendingCount: 1 });
  }

  const out = [];
  for (const item of bySlot.values()) {
    if (out.length >= 16) break;
    const { meta, teamKey, teamDisplay, pendingTag, pendingCount } = item;
    const isMine = Boolean(ownedSet && ownedSet.has(teamKey));
    const privacyMode =
      meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL ? PRIVACY_MODE_CONFIDENTIAL : PRIVACY_MODE_STANDARD;
    out.push({
      status: String(meta.status),
      team: teamDisplay,
      tasTag: pendingTag,
      privacyMode,
      kartId: meta.kartId || null,
      receivedAt: meta.receivedAt || null,
      ...(meta.status === "queued_ciphertext" && meta.nextBatchAtUtc8
        ? { nextBatchAtUtc8: String(meta.nextBatchAtUtc8) }
        : {}),
      ...(pendingCount > 1 ? { pendingCount } : {}),
      ...(isMine ? { isMine: true } : {}),
      ...((!isWarmup || isMine) && meta.submissionId ? { submissionId: String(meta.submissionId) } : {}),
    });
  }
  return out;
}

export function buildPublicLeaderboardPayload({
  boardDoc,
  seasonPhase,
  board,
  trackId,
  tasFilter,
  scoredSingleTrackIds,
  ownedTeamKeys = null,
  pendingMetas = [],
  replayRuntimeState = null,
}) {
  const cleanPhase = String(seasonPhase || "phase0_prep").trim();
  // Fail-closed: expose public exact times ONLY when explicitly running in `phase1_live`.
  // Before Stage 1, authenticated owners can still view their own teams' finishTimeMs.
  const isWarmup = cleanPhase !== "phase1_live";
  const ownedSet = ownedTeamKeys instanceof Set && ownedTeamKeys.size > 0 ? ownedTeamKeys : null;
  const rawEntries = boardDoc && Array.isArray(boardDoc.entries) ? boardDoc.entries : [];
  const isBattleBoard = BATTLE_BOARD_IDS.has(board);
  const pendingEntries = buildPublicPendingLeaderboardEntries({
    pendingMetas,
    isBattleBoard,
    tasFilter,
    isWarmup,
    ownedSet,
  });
  if (isBattleBoard) {
    const sortedMatches =
      tasFilter === "tas"
        ? []
        : rawEntries
            .filter((e) => e && Number.isFinite(Number(e.rating)))
            .slice()
            .sort((a, b) => {
              const dr = Number(b.rating) - Number(a.rating);
              if (dr !== 0) return dr;
              const dw = (Number(b.wins) || 0) - (Number(a.wins) || 0);
              if (dw !== 0) return dw;
              const dt = String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
              if (dt !== 0) return dt;
              return String(a.teamKey || a.team || "").localeCompare(String(b.teamKey || b.team || ""));
            });

    const filtered = [];
    const seenTeams = new Set();
    for (const row of sortedMatches) {
      const tk = String(row.teamKey || row.team || "").trim().toLowerCase();
      if (!tk || seenTeams.has(tk)) continue;
      seenTeams.add(tk);
      filtered.push(row);
    }

    const tiered = assignLeaderboardTiers(filtered).entries;
    const publicEntries = tiered.map((row) => {
      const rowTeamKey = String(row.teamKey || row.team || "").trim().toLowerCase();
      const isMine = Boolean(ownedSet && rowTeamKey && ownedSet.has(rowTeamKey));
      const ratingNum = Number(row.rating);
      const decisionDt = normalizeDecisionStepDtMs(row.decisionStepDtMs, 16);
      return {
        rank: row.rank,
        tier: row.tier,
        team: String(row.team || row.teamKey || ""),
        rating: Math.round(ratingNum),
        ratingExact: Math.round(ratingNum * 100) / 100,
        ...(Number.isFinite(Number(row.ratingDelta))
          ? { ratingDelta: Math.round(Number(row.ratingDelta) * 100) / 100 }
          : {}),
        ...(Number.isFinite(Number(row.matches)) && Number(row.matches) >= 0
          ? { matches: Math.trunc(Number(row.matches)) }
          : {}),
        ...(Number.isFinite(Number(row.wins)) && Number(row.wins) >= 0
          ? { wins: Math.trunc(Number(row.wins)) }
          : {}),
        ...(isMine ? { isMine: true } : {}),
        tasTag: "AI",
        decisionStepDtMs: decisionDt,
        kartId: row.kartId || null,
        submissionId: row.submissionId || null,
        evaluatedAt: row.evaluatedAt || null,
      };
    });

    const trackSet = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(scoredSingleTrackIds) ? scoredSingleTrackIds : [])]);
    return {
      ok: true,
      schema: LEADERBOARD_SCHEMA,
      phase: seasonPhase,
      warmupRankOnly: isWarmup,
      board,
      tasFilter,
      updatedAt: (boardDoc && boardDoc.updatedAt) || null,
      lastBatchId: (boardDoc && boardDoc.lastBatchId) || null,
      count: publicEntries.length,
      entries: publicEntries,
      pendingEntries,
      scoredSingleTrackIds: [...trackSet],
    };
  }

  const sortedMatches = rawEntries
    .filter((e) => {
      if (!e || !Number.isFinite(Number(e.finishTimeMs)) || Number(e.finishTimeMs) <= 0) return false;
      const tag = normalizeTasTag(e.tasTag);
      if (tasFilter === "ai") return tag === "AI";
      if (tasFilter === "tas") return tag === "TAS";
      return true;
    })
    .slice()
    .sort((a, b) => {
      const dt = Number(a.finishTimeMs) - Number(b.finishTimeMs);
      if (dt !== 0) return dt;
      const tagDiff = (normalizeTasTag(a.tasTag) === "AI" ? 0 : 1) - (normalizeTasTag(b.tasTag) === "AI" ? 0 : 1);
      if (tagDiff !== 0) return tagDiff;
      return String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
    });

  // Key independently by `(teamKey, "AI", decisionStepDtMs)` & `(teamKey, "TAS")` in ALL views
  // ("all", "ai", "tas") so a team's 8ms / 16ms / 32ms AI and TAS records never hide each other.
  const filtered = [];
  const seenEntryKeys = new Set();
  for (const row of sortedMatches) {
    const tk = String(row.teamKey || row.team || "").toLowerCase();
    const ek = leaderboardEntryKey(tk, row.tasTag, row.decisionStepDtMs);
    if (ek && seenEntryKeys.has(ek)) continue;
    if (ek) seenEntryKeys.add(ek);
    filtered.push(row);
  }

  const byReplayMap =
    replayRuntimeState && replayRuntimeState.byReplayId instanceof Map ? replayRuntimeState.byReplayId : null;
  const bySubMap =
    replayRuntimeState && replayRuntimeState.bySubmissionId instanceof Map ? replayRuntimeState.bySubmissionId : null;

  const tiered = assignLeaderboardTiers(filtered).entries;
  const publicEntries = tiered.map((row) => {
    const rowTeamKey = String(row.teamKey || row.team || "").toLowerCase();
    const isMine = Boolean(ownedSet && rowTeamKey && ownedSet.has(rowTeamKey));
    const rowTag = normalizeTasTag(row.tasTag);
    const rowDecisionDt = rowTag === "AI" ? normalizeDecisionStepDtMs(row.decisionStepDtMs, 16) : null;
    const rowReplayId = row.replayId ? sanitizeReplayId(row.replayId) : null;
    const rState = rowReplayId && byReplayMap ? byReplayMap.get(rowReplayId) || null : null;
    const subProg =
      board !== "single_tt" && row.submissionId && bySubMap ? bySubMap.get(String(row.submissionId)) || null : null;
    const effectiveTotalReplays =
      subProg && subProg.totalCount > 1
        ? subProg.totalCount
        : Number.isInteger(row.replayCount) && row.replayCount > 1
          ? row.replayCount
          : 1;
    let resolvedReplayStatus = rState ? rState.replayStatus : (row.replayStatus || null);
    let replayReadyCount = null;
    if (subProg && subProg.totalCount > 1) {
      if (subProg.readyCount >= subProg.totalCount) {
        resolvedReplayStatus = "ready";
      } else if (subProg.replayOnlyCount >= subProg.totalCount) {
        resolvedReplayStatus = "replay_only";
      } else if (subProg.failedCount > 0 && subProg.readyCount + subProg.failedCount >= subProg.totalCount) {
        resolvedReplayStatus = subProg.readyCount > 0 ? "ready" : "render_failed";
      } else {
        resolvedReplayStatus = "rendering";
        replayReadyCount = subProg.readyCount;
      }
    }
    const replayFields = rowReplayId
      ? {
          replayId: rowReplayId,
          ksvxUrl: `/v1/replays/${encodeURIComponent(rowReplayId)}/ksvx`,
          ksvUrl: row.hasKsv === false ? null : `/v1/replays/${encodeURIComponent(rowReplayId)}/ksv`,
          ...(effectiveTotalReplays > 1 ? { replayCount: effectiveTotalReplays } : {}),
          ...(resolvedReplayStatus ? { replayStatus: resolvedReplayStatus } : {}),
          ...(replayReadyCount !== null ? { replayReadyCount } : {}),
          ...(rState && rState.nativeVerified ? { nativeVerified: true } : {}),
          ...(rState && rState.hasNativeVideo ? { hasNativeVideo: true } : {}),
        }
      : {};
    if (isWarmup) {
      return {
        rank: row.rank,
        tier: row.tier,
        team: String(row.team || row.teamKey || ""),
        kartId: row.kartId || null,
        ...(isMine
          ? {
              finishTimeMs: Math.round(Number(row.finishTimeMs)),
              isMine: true,
              ...replayFields,
            }
          : {}),
        tasTag: rowTag,
        ...(rowDecisionDt !== null ? { decisionStepDtMs: rowDecisionDt } : {}),
        ...(rowTag === "TAS" && row.tasTiming ? { tasTiming: row.tasTiming } : {}),
        evaluatedAt: row.evaluatedAt || null,
      };
    }
    return {
      rank: row.rank,
      tier: row.tier,
      team: String(row.team || row.teamKey || ""),
      finishTimeMs: Math.round(Number(row.finishTimeMs)),
      ...(isMine ? { isMine: true } : {}),
      tasTag: rowTag,
      ...(rowDecisionDt !== null ? { decisionStepDtMs: rowDecisionDt } : {}),
      ...(rowTag === "TAS" && row.tasTiming ? { tasTiming: row.tasTiming } : {}),
      kartId: row.kartId || null,
      submissionId: row.submissionId || null,
      ...replayFields,
      evaluatedAt: row.evaluatedAt || null,
    };
  });

  const trackSet = new Set([DEFAULT_SINGLE_TT_TRACK, ...(Array.isArray(scoredSingleTrackIds) ? scoredSingleTrackIds : [])]);
  return {
    ok: true,
    schema: LEADERBOARD_SCHEMA,
    phase: seasonPhase,
    warmupRankOnly: isWarmup,
    board,
    ...(board === "single_tt" ? { trackId: trackId || DEFAULT_SINGLE_TT_TRACK } : {}),
    tasFilter,
    updatedAt: (boardDoc && boardDoc.updatedAt) || null,
    count: publicEntries.length,
    entries: publicEntries,
    pendingEntries,
    scoredSingleTrackIds: [...trackSet],
  };
}

export async function publishBattleLeaderboardResults({
  store,
  env = {},
  ctx = null,
  seasonPhase,
  board,
  body,
  nowMs,
  defaultRunnerId,
}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATTLE_RESULTS", error: "Battle results payload must be a JSON object" },
      400
    );
  }
  const rawEntries = body.entries;
  if (!Array.isArray(rawEntries) || rawEntries.length < 1 || rawEntries.length > 64) {
    return jsonResponse(
      {
        ok: false,
        code: "INVALID_BATTLE_RESULTS",
        error: "Battle results require `entries` array with 1..64 participants",
      },
      400
    );
  }
  const batchId =
    body.batchId !== undefined && body.batchId !== null && String(body.batchId).trim()
      ? String(body.batchId).trim().slice(0, 96)
      : null;
  if (batchId && !/^[A-Za-z0-9._:@/-]{1,96}$/.test(batchId)) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATCH_ID", error: "batchId contains disallowed characters" },
      400
    );
  }
  const rounds =
    body.rounds !== undefined && body.rounds !== null
      ? Number(body.rounds)
      : null;
  if (rounds !== null && (!Number.isInteger(rounds) || rounds < 0 || rounds > 1000)) {
    return jsonResponse(
      { ok: false, code: "INVALID_ROUNDS", error: "rounds must be an integer in [0, 1000]" },
      400
    );
  }
  const replaceAll = body.replaceAll === true;
  const runnerId =
    String(body.runnerId || defaultRunnerId || "judge-runner").trim().slice(0, 64) ||
    "judge-runner";
  let evaluatedAt = new Date(nowMs).toISOString();
  if (body.evaluatedAt !== undefined && body.evaluatedAt !== null && String(body.evaluatedAt).trim()) {
    const parsedMs = Date.parse(String(body.evaluatedAt).trim());
    if (!Number.isFinite(parsedMs)) {
      return jsonResponse(
        { ok: false, code: "INVALID_EVALUATED_AT", error: "evaluatedAt must be a valid ISO-8601 timestamp" },
        400
      );
    }
    evaluatedAt = new Date(parsedMs).toISOString();
  }

  const primaryDb = getPrimaryD1(env);
  const lbKey = leaderboardStorageKey(seasonPhase, board, null);
  const [poolDoc, existingDoc, registry] = primaryDb
    ? await Promise.all([
        loadBattlePoolDocD1(primaryDb, seasonPhase, board),
        loadLeaderboardDocD1(primaryDb, seasonPhase, board, null),
        loadTeamsRegistryD1(primaryDb, nowMs),
      ])
    : await Promise.all([
        loadBattlePoolDoc(store, seasonPhase, board),
        kvReadJson(store, lbKey),
        loadTeamsRegistryKv(store, nowMs),
      ]);

  const recentBatchIds = Array.isArray(existingDoc && existingDoc.recentBatchIds)
    ? existingDoc.recentBatchIds.map((x) => String(x || "").trim()).filter(Boolean)
    : existingDoc && existingDoc.lastBatchId
      ? [String(existingDoc.lastBatchId)]
      : [];
  if (batchId && recentBatchIds.includes(batchId)) {
    const replayPayload = buildPublicLeaderboardPayload({
      boardDoc: existingDoc,
      seasonPhase,
      board,
      trackId: null,
      tasFilter: "all",
      scoredSingleTrackIds: [],
    });
    return jsonResponse({
      ok: true,
      idempotent: true,
      schema: LEADERBOARD_SCHEMA,
      phase: seasonPhase,
      board,
      batchId,
      rounds: existingDoc && Number.isInteger(existingDoc.lastRounds) ? existingDoc.lastRounds : rounds,
      runnerId: (existingDoc && existingDoc.lastRunnerId) || runnerId,
      updatedAt: (existingDoc && existingDoc.updatedAt) || evaluatedAt,
      count: replayPayload.count,
      entries: replayPayload.entries,
    });
  }

  const displayByTeamKey = new Map();
  for (const t of (registry && Array.isArray(registry.teams) ? registry.teams : [])) {
    if (t && t.teamSlug) {
      displayByTeamKey.set(String(t.teamSlug).toLowerCase(), String(t.teamSlug));
    }
  }

  const existingByTeam = new Map();
  for (const row of (existingDoc && Array.isArray(existingDoc.entries) ? existingDoc.entries : [])) {
    if (!row || typeof row !== "object") continue;
    const tk = String(row.teamKey || row.team || "").trim().toLowerCase();
    if (tk) existingByTeam.set(tk, row);
  }

  const poolSlots = (poolDoc && poolDoc.slots && typeof poolDoc.slots === "object") ? poolDoc.slots : {};
  const rosterStatus = await computeBattleRosterStatus(poolDoc, existingDoc);
  const seenIncomingTeams = new Set();
  const nextByTeam = replaceAll ? new Map() : new Map(existingByTeam);
  let hasNewOrUpdatedSubmission = rosterStatus.pendingNewModelsCount > 0;

  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = rawEntries[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BATTLE_RESULTS", error: `entries[${i}] must be an object` },
        400
      );
    }
    const rawTeam = String(item.team || item.teamId || "").trim();
    if (!rawTeam || !isValidTeamSlug(rawTeam)) {
      return jsonResponse(
        { ok: false, code: "INVALID_TEAM", error: `entries[${i}] has invalid team slug "${rawTeam}"` },
        400
      );
    }
    const teamKey = rawTeam.toLowerCase();
    if (seenIncomingTeams.has(teamKey)) {
      return jsonResponse(
        { ok: false, code: "DUPLICATE_TEAM", error: `Duplicate team "${rawTeam}" in battle results` },
        400
      );
    }
    seenIncomingTeams.add(teamKey);

    const ratingVal = Number(item.rating);
    if (!Number.isFinite(ratingVal) || ratingVal < 0 || ratingVal > 10000) {
      return jsonResponse(
        { ok: false, code: "INVALID_RATING", error: `entries[${i}] rating must be a finite number in [0, 10000]` },
        400
      );
    }
    const ratingExact = Math.round(ratingVal * 100) / 100;

    let ratingDelta = null;
    if (item.ratingDelta !== undefined && item.ratingDelta !== null) {
      const d = Number(item.ratingDelta);
      if (!Number.isFinite(d) || d < -5000 || d > 5000) {
        return jsonResponse(
          { ok: false, code: "INVALID_RATING_DELTA", error: `entries[${i}] ratingDelta must be finite in [-5000, 5000]` },
          400
        );
      }
      ratingDelta = Math.round(d * 100) / 100;
    } else if (item.ratingBefore !== undefined && item.ratingBefore !== null) {
      const before = Number(item.ratingBefore);
      if (!Number.isFinite(before) || before < 0 || before > 10000) {
        return jsonResponse(
          { ok: false, code: "INVALID_RATING_BEFORE", error: `entries[${i}] ratingBefore must be finite in [0, 10000]` },
          400
        );
      }
      ratingDelta = Math.round((ratingExact - before) * 100) / 100;
    }

    const prevRow = existingByTeam.get(teamKey) || null;
    const poolSlot = poolSlots[teamKey] || null;

    let matches = prevRow && Number.isFinite(Number(prevRow.matches)) ? Math.trunc(Number(prevRow.matches)) : null;
    if (item.matches !== undefined && item.matches !== null) {
      const m = Number(item.matches);
      if (!Number.isInteger(m) || m < 0 || m > 1_000_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_MATCHES", error: `entries[${i}] matches must be an integer in [0, 1000000]` },
          400
        );
      }
      matches = m;
    } else if (item.matchesDelta !== undefined && item.matchesDelta !== null) {
      const md = Number(item.matchesDelta);
      if (!Number.isInteger(md) || md < 0 || md > 10_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_MATCHES", error: `entries[${i}] matchesDelta must be an integer in [0, 10000]` },
          400
        );
      }
      matches = (matches || 0) + md;
    }

    let wins = prevRow && Number.isFinite(Number(prevRow.wins)) ? Math.trunc(Number(prevRow.wins)) : null;
    if (item.wins !== undefined && item.wins !== null) {
      const w = Number(item.wins);
      if (!Number.isInteger(w) || w < 0 || w > 1_000_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_WINS", error: `entries[${i}] wins must be an integer in [0, 1000000]` },
          400
        );
      }
      wins = w;
    } else if (item.winsDelta !== undefined && item.winsDelta !== null) {
      const wd = Number(item.winsDelta);
      if (!Number.isInteger(wd) || wd < 0 || wd > 10_000) {
        return jsonResponse(
          { ok: false, code: "INVALID_WINS", error: `entries[${i}] winsDelta must be an integer in [0, 10000]` },
          400
        );
      }
      wins = (wins || 0) + wd;
    }
    if (matches !== null && wins !== null && wins > matches) {
      return jsonResponse(
        { ok: false, code: "INVALID_WINS", error: `entries[${i}] wins (${wins}) cannot exceed matches (${matches})` },
        400
      );
    }

    let submissionId = null;
    if (item.submissionId !== undefined && item.submissionId !== null && String(item.submissionId).trim()) {
      const sid = String(item.submissionId).trim();
      if (!VALID_SUB_ID_RX.test(sid)) {
        return jsonResponse(
          { ok: false, code: "INVALID_SUBMISSION_ID", error: `entries[${i}] has invalid submissionId "${sid}"` },
          400
        );
      }
      submissionId = sid;
    } else if (poolSlot && poolSlot.submissionId) {
      submissionId = String(poolSlot.submissionId);
    } else if (prevRow && prevRow.submissionId) {
      submissionId = String(prevRow.submissionId);
    }

    let decisionStepDtMs = null;
    if (item.decisionStepDtMs !== undefined && item.decisionStepDtMs !== null) {
      const validatedDt = normalizeDecisionStepDtMs(item.decisionStepDtMs, null);
      if (validatedDt === null) {
        return jsonResponse(
          {
            ok: false,
            code: "INVALID_DECISION_STEP_DT",
            error: `entries[${i}] decisionStepDtMs must be a positive integer multiple of 8 in [8, 496]`,
          },
          400
        );
      }
      decisionStepDtMs = validatedDt;
    } else if (poolSlot && poolSlot.decisionStepDtMs !== undefined && poolSlot.decisionStepDtMs !== null) {
      decisionStepDtMs = normalizeDecisionStepDtMs(poolSlot.decisionStepDtMs, 16);
    } else if (prevRow && prevRow.decisionStepDtMs !== undefined && prevRow.decisionStepDtMs !== null) {
      decisionStepDtMs = normalizeDecisionStepDtMs(prevRow.decisionStepDtMs, 16);
    } else {
      decisionStepDtMs = 16;
    }

    const rawKart =
      item.kartId !== undefined && item.kartId !== null && String(item.kartId).trim()
        ? String(item.kartId).trim().slice(0, 64)
        : (poolSlot && poolSlot.kartId) || (prevRow && prevRow.kartId) || null;

    const displayTeam =
      displayByTeamKey.get(teamKey) ||
      (poolSlot && poolSlot.team) ||
      (prevRow && prevRow.team) ||
      rawTeam;

    if (
      !prevRow ||
      (submissionId && String(prevRow.submissionId || "") !== submissionId)
    ) {
      hasNewOrUpdatedSubmission = true;
    }

    nextByTeam.set(teamKey, {
      teamKey,
      team: displayTeam,
      rating: ratingExact,
      ...(ratingDelta !== null ? { ratingDelta } : {}),
      ...(matches !== null ? { matches } : {}),
      ...(wins !== null ? { wins } : {}),
      tasTag: "AI",
      decisionStepDtMs,
      kartId: rawKart,
      submissionId,
      evaluatedAt,
    });
  }

  // Enforce no-rerun policy: do not re-run battles when no new or updated model entered the pool since last batch.
  if (existingByTeam.size > 0 && !hasNewOrUpdatedSubmission && body.force !== true) {
    return jsonResponse(
      {
        ok: false,
        code: "NO_NEW_BATTLE_MODELS",
        error: "Skipping battle batch: no new or updated models entered the battle pool since the last batch.",
        board,
        phase: seasonPhase,
        shouldRunBattle: false,
        skipReason: "NO_NEW_MODELS_SINCE_LAST_BATCH",
      },
      409
    );
  }

  const nextEntries = [...nextByTeam.values()].sort((a, b) => {
    const dr = Number(b.rating) - Number(a.rating);
    if (dr !== 0) return dr;
    const dw = (Number(b.wins) || 0) - (Number(a.wins) || 0);
    if (dw !== 0) return dw;
    const dt = String(a.evaluatedAt || "").localeCompare(String(b.evaluatedAt || ""));
    if (dt !== 0) return dt;
    return String(a.teamKey || "").localeCompare(String(b.teamKey || ""));
  });

  const canonicalPublishedRoster = nextEntries
    .map((e) => `${String(e.teamKey || e.team || "").trim().toLowerCase()}:${String(e.submissionId || "").trim()}`)
    .sort()
    .join("|");
  const effectiveRosterDigest = rosterStatus.rosterDigest || (await sha256Hex(canonicalPublishedRoster));

  const nextRecentBatches = batchId
    ? [...recentBatchIds, batchId].slice(-32)
    : recentBatchIds.slice(-32);

  const rawReplayArtifacts = Array.isArray(body.replayArtifacts) ? body.replayArtifacts : [];
  if (rawReplayArtifacts.length > 0 && !batchId) {
    return jsonResponse(
      { ok: false, code: "INVALID_BATCH_ID", error: "batchId is required when publishing battle replayArtifacts" },
      400
    );
  }
  const battleReplayJobs = [];
  if (rawReplayArtifacts.length > 0) {
    const seenBattleRids = new Set();
    for (const art of rawReplayArtifacts.slice(0, 64)) {
      if (!art || typeof art !== "object") continue;
      const tid = String(art.trackId || "").trim();
      const mid = String(art.matchId || "").trim();
      if (!TRACK_ID_RX.test(tid) || tid.includes("..") || !mid || mid.includes("..") || !/^[A-Za-z0-9._-]{1,48}$/.test(mid)) {
        continue;
      }
      if (art.racerCount !== undefined && art.racerCount !== null) {
        const rc = Number(art.racerCount);
        if (!Number.isInteger(rc) || rc < 2 || rc > 8) continue;
      }
      const expectedRid = await buildDeterministicBattleReplayId(board, batchId, mid, tid);
      const rid = sanitizeReplayId(art.replayId);
      if (!rid || !expectedRid || rid !== expectedRid || seenBattleRids.has(rid)) continue;
      seenBattleRids.add(rid);
      const hasBattleKsv = Boolean(art.ksvSha256 && Number(art.ksvBytes) > 0);
      battleReplayJobs.push({
        replayId: rid,
        hasKsv: hasBattleKsv,
        submissionId: null,
        board,
        trackId: tid,
        team: String(art.team || art.championTeam || "battle-field").trim().slice(0, 64) || "battle-field",
        kartId: String(art.kartId || "demo_kart").slice(0, 80),
        engineId: VALID_ENGINE_IDS_SET.has(String(art.engineId || "").trim())
          ? String(art.engineId).trim()
          : "rekart_phys",
        tasTag: "AI",
        finishTimeMs:
          Number.isFinite(Number(art.finishTimeMs)) && Number(art.finishTimeMs) > 0
            ? Math.round(Number(art.finishTimeMs))
            : null,
      });
    }
  }

  const nextDoc = {
    schema: LEADERBOARD_SCHEMA,
    phase: seasonPhase,
    board,
    updatedAt: evaluatedAt,
    lastBattleAt: evaluatedAt,
    lastRosterDigest: effectiveRosterDigest,
    ...(batchId ? { lastBatchId: batchId } : (existingDoc && existingDoc.lastBatchId ? { lastBatchId: existingDoc.lastBatchId } : {})),
    ...(rounds !== null ? { lastRounds: rounds } : {}),
    lastRunnerId: runnerId,
    ...(nextRecentBatches.length > 0 ? { recentBatchIds: nextRecentBatches } : {}),
    entries: nextEntries,
  };
  let queuedReplays = [];
  let highlightPublished = null;
  const beforeEntriesList = existingDoc && Array.isArray(existingDoc.entries) ? existingDoc.entries : [];
  const primaryBattleReplay = battleReplayJobs.length > 0 ? battleReplayJobs[0] : null;
  const battleHl = detectBattleBoardHighlight({
    phase: seasonPhase,
    board,
    beforeEntries: beforeEntriesList,
    afterEntries: nextEntries,
    replayId: primaryBattleReplay ? primaryBattleReplay.replayId : null,
    hasKsv: Boolean(primaryBattleReplay && primaryBattleReplay.hasKsv),
    replayCount: battleReplayJobs.length > 1 ? battleReplayJobs.length : null,
    evaluatedAt,
    nowMs,
  });

  if (primaryDb) {
    await syncLeaderboardDocToD1(primaryDb, {
      phase: seasonPhase,
      board,
      trackId: null,
      doc: nextDoc,
      nowMs,
    });
    if (battleReplayJobs.length > 0) {
      queuedReplays = await enqueueReplayRenderJobsD1(primaryDb, battleReplayJobs, nowMs, {
        forceRerender: true,
      });
    }
    if (battleHl) {
      const hlRes = await recordHighlightEventD1(primaryDb, seasonPhase, battleHl, env, nowMs);
      if (hlRes && hlRes.recorded) {
        highlightPublished = hlRes.event;
      }
    }
    await scheduleKvFallbackMirror(env, ctx, async (kv) => {
      await kv.put(lbKey, JSON.stringify(nextDoc));
      if (battleReplayJobs.length > 0) {
        const safeBatchKey = String(batchId).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48);
        await stagePendingReplayRenderJobs(kv, `battle_${board}_${safeBatchKey}`, battleReplayJobs, nowMs);
      }
      if (highlightPublished) {
        await recordHighlightEvent(kv, seasonPhase, highlightPublished, nowMs);
      }
    });
  } else {
    await store.put(lbKey, JSON.stringify(nextDoc));
    // X-122: Auto-enqueue verified multi-car battle replays in a single O(1) KV put.
    if (battleReplayJobs.length > 0) {
      const safeBatchKey = String(batchId).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48);
      queuedReplays = await stagePendingReplayRenderJobs(
        store,
        `battle_${board}_${safeBatchKey}`,
        battleReplayJobs,
        nowMs,
      );
    }
    if (battleHl) {
      const hlRes = await recordHighlightEvent(store, seasonPhase, battleHl, nowMs);
      if (hlRes && hlRes.recorded) {
        highlightPublished = hlRes.event;
      }
    }
    await scheduleD1ShadowSync(env, ctx, async (db) => {
      await syncLeaderboardDocToD1(db, {
        phase: seasonPhase,
        board,
        trackId: null,
        doc: nextDoc,
        nowMs,
      });
      if (highlightPublished) {
        await recordHighlightAndOutboxD1(db, { phase: seasonPhase, event: highlightPublished, nowMs });
      }
    });
  }

  const publicPayload = buildPublicLeaderboardPayload({
    boardDoc: nextDoc,
    seasonPhase,
    board,
    trackId: null,
    tasFilter: "all",
    scoredSingleTrackIds: [],
  });

  return jsonResponse({
    ok: true,
    idempotent: false,
    schema: LEADERBOARD_SCHEMA,
    phase: seasonPhase,
    board,
    batchId,
    rounds,
    runnerId,
    updatedAt: evaluatedAt,
    lastRosterDigest: effectiveRosterDigest,
    count: publicPayload.count,
    entries: publicPayload.entries,
    ...(queuedReplays.length > 0
      ? {
          queuedReplays,
          replayEntries: battleReplayJobs.map((j) => ({
            replayId: j.replayId,
            trackId: j.trackId,
            finishTimeMs: j.finishTimeMs,
          })),
        }
      : {}),
    ...(highlightPublished ? { highlight: highlightPublished } : {}),
  });
}

/**
 * Idempotently backfill missing `first_benchmark` highlights for battle boards that already
 * completed a multi-team (`>= 2` entrants) competitive battle without any settled highlight.
 */
export async function reconcileMissingBattleHighlights({
  env,
  ctx = null,
  store = null,
  seasonPhase = "phase0_prep",
  boardFilter = null,
  nowMs = Date.now(),
}) {
  const cleanPhase = String(seasonPhase || "phase0_prep").trim();
  const primaryDb = getPrimaryD1(env);
  const targetBoards = boardFilter ? [String(boardFilter).trim()] : [...BATTLE_BOARD_IDS];
  const existingHighlights = primaryDb
    ? await loadPublicHighlightsD1(primaryDb, cleanPhase, MAX_PUBLIC_HIGHLIGHTS)
    : await loadPublicHighlights(store, cleanPhase, MAX_PUBLIC_HIGHLIGHTS);
  const existingItems = Array.isArray(existingHighlights && existingHighlights.items)
    ? existingHighlights.items
    : [];

  const boards = [];
  let backfilledCount = 0;

  for (const board of targetBoards) {
    if (!BATTLE_BOARD_IDS.has(board)) {
      boards.push({ board, status: "invalid_board" });
      continue;
    }
    const lbKey = leaderboardStorageKey(cleanPhase, board, null);
    const boardDoc = primaryDb
      ? await loadLeaderboardDocD1(primaryDb, cleanPhase, board, null)
      : await kvReadJson(store, lbKey);
    const entries = Array.isArray(boardDoc && boardDoc.entries) ? boardDoc.entries : [];
    if (entries.length < 2) {
      boards.push({ board, status: "skipped", reason: "insufficient_entrants", count: entries.length });
      continue;
    }
    const hasSettledHighlight = existingItems.some(
      (it) => it && it.board === board && it.kind !== "battle_entry"
    );
    if (hasSettledHighlight) {
      boards.push({ board, status: "already_recorded", count: entries.length });
      continue;
    }

    const candidate = detectBattleBoardHighlight({
      phase: cleanPhase,
      board,
      beforeEntries: [],
      afterEntries: entries,
      evaluatedAt: (boardDoc && boardDoc.updatedAt) || new Date(nowMs).toISOString(),
      nowMs,
    });
    if (!candidate) {
      boards.push({ board, status: "skipped", reason: "no_highlight_detected", count: entries.length });
      continue;
    }

    if (primaryDb) {
      const hlRes = await recordHighlightEventD1(primaryDb, cleanPhase, candidate, env, nowMs);
      if (hlRes && hlRes.recorded) {
        backfilledCount += 1;
        existingItems.unshift(hlRes.event);
        await scheduleKvFallbackMirror(env, ctx, (kv) =>
          recordHighlightEvent(kv, cleanPhase, hlRes.event, nowMs)
        );
        boards.push({ board, status: "backfilled", count: entries.length, event: hlRes.event });
      } else {
        boards.push({ board, status: "suppressed", count: entries.length });
      }
    } else {
      const hlRes = await recordHighlightEvent(store, cleanPhase, candidate, nowMs);
      if (hlRes && hlRes.recorded) {
        backfilledCount += 1;
        existingItems.unshift(hlRes.event);
        await scheduleD1ShadowSync(env, ctx, (db) =>
          recordHighlightAndOutboxD1(db, { phase: cleanPhase, event: hlRes.event, nowMs })
        );
        boards.push({ board, status: "backfilled", count: entries.length, event: hlRes.event });
      } else {
        boards.push({ board, status: "suppressed", count: entries.length });
      }
    }
  }

  return {
    ok: true,
    phase: cleanPhase,
    backfilledCount,
    boards,
  };
}

/**
 * Idempotently backfill missing `first_benchmark` highlights for `single_tt` tracks that already
 * have `>= 1` scored leaderboard entry in `seasonPhase` without any recorded `single_tt` highlight.
 * Preserves each track leader's original `evaluatedAt` timestamp and inserts oldest-first so both
 * public `/v1/highlights` and Discord notification outbox delivery maintain exact chronology.
 */
export async function reconcileMissingSingleTrackHighlights({
  env,
  ctx = null,
  store = null,
  seasonPhase = "phase0_prep",
  trackIds = null,
  nowMs = Date.now(),
}) {
  const cleanPhase = String(seasonPhase || "phase0_prep").trim();
  const primaryDb = getPrimaryD1(env);

  let targetTracks = [];
  if (Array.isArray(trackIds) && trackIds.length > 0) {
    targetTracks = [...new Set(trackIds.map((t) => String(t || "").trim()).filter(Boolean))];
  } else if (primaryDb) {
    targetTracks = await listScoredSingleTrackIdsD1(primaryDb, cleanPhase);
  } else if (store) {
    const rawList = await kvReadJson(store, scoredTracksStorageKey(cleanPhase));
    targetTracks = Array.isArray(rawList)
      ? [...new Set(rawList.map((t) => String(t || "").trim()).filter(Boolean))]
      : [];
  }

  let highlightedSet;
  if (primaryDb) {
    highlightedSet = new Set(await listHighlightedSingleTrackIdsD1(primaryDb, cleanPhase));
  } else {
    const existingHighlights = await loadPublicHighlights(store, cleanPhase, MAX_PUBLIC_HIGHLIGHTS);
    const existingItems = Array.isArray(existingHighlights && existingHighlights.items)
      ? existingHighlights.items
      : [];
    highlightedSet = new Set(
      existingItems
        .filter((it) => it && it.board === "single_tt" && it.trackId)
        .map((it) => String(it.trackId))
    );
  }

  const tracks = [];
  const pendingBackfills = [];

  for (const trackId of targetTracks) {
    if (!TRACK_ID_RX.test(trackId) || trackId.includes("..")) {
      tracks.push({ trackId, status: "invalid_track" });
      continue;
    }
    if (highlightedSet.has(trackId)) {
      tracks.push({ trackId, status: "already_recorded" });
      continue;
    }
    const lbKey = leaderboardStorageKey(cleanPhase, "single_tt", trackId);
    const boardDoc = primaryDb
      ? await loadLeaderboardDocD1(primaryDb, cleanPhase, "single_tt", trackId)
      : await kvReadJson(store, lbKey);
    const entries = Array.isArray(boardDoc && boardDoc.entries) ? boardDoc.entries : [];
    const rankedAll = buildRankedView(entries, "all");
    const leader = rankedAll[0] || null;
    if (!leader) {
      tracks.push({ trackId, status: "skipped", reason: "empty_leaderboard", count: 0 });
      continue;
    }
    const evalIso = leader.evaluatedAt || (boardDoc && boardDoc.updatedAt) || new Date(nowMs).toISOString();
    const parsedEvalMs = Date.parse(evalIso);
    const evalMs = Number.isFinite(parsedEvalMs) && parsedEvalMs > 0 ? parsedEvalMs : nowMs;
    const leaderCandidate = {
      ...leader,
      evaluatedAt: evalIso,
    };
    const detected = detectBoardHighlight({
      phase: cleanPhase,
      board: "single_tt",
      trackId,
      beforeEntries: [],
      afterEntries: [leaderCandidate],
      candidate: leaderCandidate,
      updated: true,
      isSyncedSingleTrack: false,
      nowMs: evalMs,
    });
    if (!detected) {
      tracks.push({ trackId, status: "skipped", reason: "no_highlight_detected", count: rankedAll.length });
      continue;
    }
    const candidate =
      rankedAll.length > 1 ? { ...detected, totalEntries: rankedAll.length } : detected;
    pendingBackfills.push({ trackId, count: rankedAll.length, evalMs, candidate });
  }

  // Sort oldest -> newest so D1 outbox & KV unshift preserve exact real-world chronology
  pendingBackfills.sort((a, b) => a.evalMs - b.evalMs || a.trackId.localeCompare(b.trackId));

  let backfilledCount = 0;
  for (const item of pendingBackfills) {
    if (primaryDb) {
      const hlRes = await recordHighlightEventD1(primaryDb, cleanPhase, item.candidate, env, nowMs);
      if (hlRes && hlRes.recorded) {
        backfilledCount += 1;
        highlightedSet.add(item.trackId);
        await scheduleKvFallbackMirror(env, ctx, (kv) =>
          recordHighlightEvent(kv, cleanPhase, hlRes.event, nowMs)
        );
        tracks.push({ trackId: item.trackId, status: "backfilled", count: item.count, event: hlRes.event });
      } else {
        tracks.push({ trackId: item.trackId, status: "suppressed", count: item.count });
      }
    } else {
      const hlRes = await recordHighlightEvent(store, cleanPhase, item.candidate, nowMs);
      if (hlRes && hlRes.recorded) {
        backfilledCount += 1;
        highlightedSet.add(item.trackId);
        await scheduleD1ShadowSync(env, ctx, (db) =>
          recordHighlightAndOutboxD1(db, { phase: cleanPhase, event: hlRes.event, nowMs })
        );
        tracks.push({ trackId: item.trackId, status: "backfilled", count: item.count, event: hlRes.event });
      } else {
        tracks.push({ trackId: item.trackId, status: "suppressed", count: item.count });
      }
    }
  }

  let hydratedReplayCount = 0;
  if (primaryDb) {
    hydratedReplayCount = await hydrateExistingHighlightReplayIdsD1(primaryDb, cleanPhase);
  }

  return {
    ok: true,
    phase: cleanPhase,
    backfilledCount,
    hydratedReplayCount,
    tracks,
  };
}
