import {
  buildHighlightsRssXml,
  loadPublicHighlights,
  normalizeDecisionStepDtMs,
} from "../../record-events.mjs";
import {
  BATTLE_BOARD_IDS,
  BATTLE_POOL_SCHEMA,
  DEFAULT_SINGLE_TT_TRACK,
  JUDGE_QUEUE_CONFIDENTIAL_KEY,
  JUDGE_QUEUE_STANDARD_KEY,
  MAX_ACTIVE_BATTLE_POOL,
  PRIVACY_MODE_CONFIDENTIAL,
  PRIVACY_MODE_STANDARD,
  TRACK_ID_RX,
  isBattleBoardsOpen,
  normalizeBoardId,
} from "../config/constants.mjs";
import { resolveOptionalLeaderboardOwnedTeams } from "../domain/auth-teams.mjs";
import {
  buildPublicLeaderboardPayload,
  computeBattleRosterStatus,
  leaderboardStorageKey,
  loadBattlePoolDoc,
  scoredTracksStorageKey,
} from "../domain/leaderboards.mjs";
import {
  buildDeterministicReplayId,
  loadReplayIndex,
} from "../domain/replays.mjs";
import {
  corsHeaders,
  jsonResponse,
  kvReadJson,
  safeDecodePathParam,
} from "../lib/http.mjs";
import {
  findReplaysForLeaderboardBackfillD1,
  listPendingLeaderboardSubmissionsD1,
  listQueuedBattleSubmissionsD1,
  loadBattlePoolDocD1,
  loadLeaderboardDocD1,
  loadLeaderboardReplayRuntimeStateD1,
  loadPublicHighlightsD1,
  loadScoredSingleTracksD1,
} from "../storage/d1-queries.mjs";
import { getPrimaryD1 } from "../storage/d1-repository.mjs";

export async function handlePublicBoardRoutes(reqCtx) {
  const { req, env, nowMs, url, pathname, store, seasonPhase } = reqCtx;

  // 8. Public Live Leaderboard (Before Stage 1, strictly strips others' finishTimeMs server-side;
  //    authenticated owners via sessionToken or team Bearer token still see their own team's finishTimeMs)
  if (req.method === "GET" && pathname === "/v1/leaderboard") {
    const rawBoard = url.searchParams.get("board") || "single_tt";
    const board = normalizeBoardId(rawBoard);
    if (!board) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid board "${rawBoard}"` },
        400
      );
    }
    let trackId = null;
    if (board === "single_tt") {
      const rawTrack = String(url.searchParams.get("track") || DEFAULT_SINGLE_TT_TRACK).trim();
      const themePrefix = rawTrack.split("_")[0].toLowerCase();
      if (!TRACK_ID_RX.test(rawTrack) || rawTrack.includes("..") || themePrefix === "transformer") {
        return jsonResponse(
          { ok: false, code: "INVALID_TRACK_ID", error: `Invalid trackId "${rawTrack}"` },
          400
        );
      }
      trackId = rawTrack;
    }
    const rawTas = String(url.searchParams.get("tas") || "all").trim().toLowerCase();
    const tasFilter = rawTas === "ai" || rawTas === "tas" ? rawTas : "all";

    const primaryDb = getPrimaryD1(env);
    const [boardDoc, scoredTracks, pendingMetas] = primaryDb
      ? await Promise.all([
          loadLeaderboardDocD1(primaryDb, seasonPhase, board, trackId),
          loadScoredSingleTracksD1(primaryDb, seasonPhase),
          listPendingLeaderboardSubmissionsD1(primaryDb, seasonPhase, board, trackId),
        ])
      : await (async () => {
          const [kvDoc, kvTracks, stdQueue, confQueue] = store
            ? await Promise.all([
                kvReadJson(store, leaderboardStorageKey(seasonPhase, board, trackId)),
                kvReadJson(store, scoredTracksStorageKey(seasonPhase)),
                kvReadJson(store, JUDGE_QUEUE_STANDARD_KEY),
                kvReadJson(store, JUDGE_QUEUE_CONFIDENTIAL_KEY),
              ])
            : [null, null, null, null];
          const kvPending = [];
          if (store) {
            const seenSubIds = new Set();
            const candidates = [];
            for (const qList of [stdQueue, confQueue]) {
              if (!Array.isArray(qList)) continue;
              for (const item of qList) {
                if (
                  !item ||
                  !item.submissionId ||
                  seenSubIds.has(item.submissionId) ||
                  item.board !== board ||
                  (item.phase || "phase0_prep") !== seasonPhase
                ) {
                  continue;
                }
                if (
                  board === "single_tt" &&
                  String(item.trackId || DEFAULT_SINGLE_TT_TRACK) !== String(trackId || DEFAULT_SINGLE_TT_TRACK)
                ) {
                  continue;
                }
                seenSubIds.add(item.submissionId);
                candidates.push(item.submissionId);
              }
            }
            for (const sid of candidates.slice(-16)) {
              const m = await kvReadJson(store, `meta:${sid}`);
              if (
                m &&
                (m.status === "queued" ||
                  m.status === "queued_ciphertext" ||
                  m.status === "queued_qualifier_tt" ||
                  m.status === "running")
              ) {
                kvPending.push(m);
              }
            }
          }
          return [kvDoc, kvTracks, kvPending];
        })();
    const hasEntries = Boolean(boardDoc && Array.isArray(boardDoc.entries) && boardDoc.entries.length > 0);
    let effectiveBoardDoc = boardDoc;
    let replayRuntimeState = null;
    if (primaryDb && !BATTLE_BOARD_IDS.has(board) && hasEntries) {
      const missingSubIds = boardDoc.entries
        .filter((e) => e && e.submissionId && !e.replayId)
        .map((e) => e.submissionId);
      if (missingSubIds.length > 0) {
        const replayMap = await findReplaysForLeaderboardBackfillD1(primaryDb, {
          board,
          trackId,
          submissionIds: missingSubIds,
        });
        if (replayMap.size > 0) {
          effectiveBoardDoc = {
            ...boardDoc,
            entries: boardDoc.entries.map((entry) => {
              if (!entry || !entry.submissionId || entry.replayId) return entry;
              const hit = replayMap.get(entry.submissionId);
              return hit ? { ...entry, replayId: hit.replayId, hasKsv: hit.hasKsv } : entry;
            }),
          };
        }
      }
      const effEntries = (effectiveBoardDoc && effectiveBoardDoc.entries) || [];
      replayRuntimeState = await loadLeaderboardReplayRuntimeStateD1(primaryDb, {
        replayIds: effEntries.map((e) => e && e.replayId).filter(Boolean),
        submissionIds: board !== "single_tt" ? effEntries.map((e) => e && e.submissionId).filter(Boolean) : [],
      });
    } else if (store && !BATTLE_BOARD_IDS.has(board) && hasEntries) {
      const needsBackfill = boardDoc.entries.some((e) => e && e.submissionId && !e.replayId);
      if (needsBackfill) {
        const indexDoc = await loadReplayIndex(store);
        const bySubId = new Map();
        for (const it of indexDoc.items) {
          if (!it || !it.submissionId || !it.replayId) continue;
          if (it.board !== board) continue;
          if (board === "single_tt" && trackId && it.trackId !== trackId) continue;
          if (!bySubId.has(it.submissionId)) bySubId.set(it.submissionId, it);
        }
        let metaLookups = 0;
        const enrichedEntries = [];
        for (const entry of boardDoc.entries) {
          if (!entry || !entry.submissionId || entry.replayId) {
            enrichedEntries.push(entry);
            continue;
          }
          const publishedHit = bySubId.get(entry.submissionId);
          if (publishedHit) {
            enrichedEntries.push({
              ...entry,
              replayId: publishedHit.replayId,
              hasKsv: Boolean(publishedHit.ksvAsset || publishedHit.ksvUrl),
            });
            continue;
          }
          if (board === "single_tt" && trackId && metaLookups < 16) {
            const candidateId = buildDeterministicReplayId(entry.submissionId, trackId);
            if (candidateId) {
              metaLookups += 1;
              const rec = await kvReadJson(store, `replay_meta:${candidateId}`);
              if (rec && (rec.videoAsset || rec.externalVideoUrl || rec.ksvxAsset || rec.externalKsvxUrl)) {
                enrichedEntries.push({
                  ...entry,
                  replayId: candidateId,
                  hasKsv: Boolean(rec.ksvAsset || rec.externalKsvUrl),
                });
                continue;
              }
            }
          }
          enrichedEntries.push(entry);
        }
        effectiveBoardDoc = { ...boardDoc, entries: enrichedEntries };
      }
    }
    const ownedTeamKeys =
      hasEntries || pendingMetas.length > 0
        ? await resolveOptionalLeaderboardOwnedTeams(req, env, store, nowMs)
        : null;
    const payload = buildPublicLeaderboardPayload({
      boardDoc: effectiveBoardDoc,
      seasonPhase,
      board,
      trackId,
      tasFilter,
      scoredSingleTrackIds: scoredTracks,
      ownedTeamKeys,
      pendingMetas,
      replayRuntimeState,
    });
    return jsonResponse(payload, 200, { "Cache-Control": "no-store", Vary: "Authorization" });
  }

  // 8b. Public Upcoming Battle Models (only models that entered / queued for this board and have NOT raced onto the leaderboard yet; strictly hides qualifierTimeMs before Stage 1)
  const publicBattlePoolMatch = pathname.match(/^\/v1\/battle-pool\/([^/]+)$/);
  if (req.method === "GET" && publicBattlePoolMatch) {
    const rawBoard = safeDecodePathParam(publicBattlePoolMatch[1]);
    const board = normalizeBoardId(rawBoard);
    if (!board || !BATTLE_BOARD_IDS.has(board)) {
      return jsonResponse(
        { ok: false, code: "INVALID_BOARD", error: `Invalid battle board "${rawBoard}"` },
        400
      );
    }
    const primaryDb = getPrimaryD1(env);
    const [poolDoc, boardLbDoc] = primaryDb
      ? await Promise.all([
          loadBattlePoolDocD1(primaryDb, seasonPhase, board),
          loadLeaderboardDocD1(primaryDb, seasonPhase, board, null),
        ])
      : [
          store ? await loadBattlePoolDoc(store, seasonPhase, board) : null,
          store ? await kvReadJson(store, leaderboardStorageKey(seasonPhase, board, null)) : null,
        ];
    const lbEntries = Array.isArray(boardLbDoc && boardLbDoc.entries) ? boardLbDoc.entries : [];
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

    const hideQualifierTimes = seasonPhase !== "phase1_live";
    const allSlots = Object.values((poolDoc && poolDoc.slots) || {}).filter((s) => s && s.submissionId);
    const upcomingByTeam = new Map();

    for (const s of allSlots) {
      if (hasSlotAlreadyRaced(s)) continue;
      const tk = String(s.teamKey || s.team || "").trim().toLowerCase();
      if (!tk) continue;
      const entry = {
        team: String(s.team || s.teamKey || ""),
        kartId: s.kartId || null,
        ...(s.driverId ? { driverId: s.driverId } : {}),
        ...(Number.isInteger(s.officialColorId) ? { officialColorId: s.officialColorId } : {}),
        privacyMode:
          s.privacyMode === PRIVACY_MODE_CONFIDENTIAL
            ? PRIVACY_MODE_CONFIDENTIAL
            : PRIVACY_MODE_STANDARD,
        decisionStepDtMs: normalizeDecisionStepDtMs(s.decisionStepDtMs, 16),
        activatedAt: s.activatedAt || null,
      };
      if (!hideQualifierTimes) {
        entry.submissionId = s.submissionId;
        if (Number.isFinite(Number(s.qualifierTimeMs)) && Number(s.qualifierTimeMs) > 0) {
          entry.qualifierTimeMs = Math.round(Number(s.qualifierTimeMs));
        }
      }
      upcomingByTeam.set(tk, entry);
    }

    // Include newly submitted battle models still queued for qualifier / 20:00 UTC+8 confidential batch
    if (primaryDb) {
      const queuedMetas = await listQueuedBattleSubmissionsD1(primaryDb, seasonPhase, board, MAX_ACTIVE_BATTLE_POOL);
      const latestQueuedByTeam = new Map();
      for (const meta of queuedMetas) {
        if (!meta || !meta.submissionId || racedSubIds.has(String(meta.submissionId))) continue;
        const tk = String(meta.team || "").trim().toLowerCase();
        if (!tk || upcomingByTeam.has(tk)) continue;
        latestQueuedByTeam.set(tk, meta);
      }
      for (const [tk, meta] of [...latestQueuedByTeam.entries()].slice(-MAX_ACTIVE_BATTLE_POOL)) {
        const entry = {
          team: String(meta.teamDisplay || meta.team || ""),
          kartId: meta.kartId || null,
          ...(meta.driverId ? { driverId: meta.driverId } : {}),
          ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
          privacyMode:
            meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL
              ? PRIVACY_MODE_CONFIDENTIAL
              : PRIVACY_MODE_STANDARD,
          decisionStepDtMs: null,
          activatedAt: meta.receivedAt || null,
        };
        if (!hideQualifierTimes) {
          entry.submissionId = meta.submissionId;
        }
        upcomingByTeam.set(tk, entry);
      }
    } else if (store) {
      const [stdQueue, confQueue] = await Promise.all([
        kvReadJson(store, JUDGE_QUEUE_STANDARD_KEY),
        kvReadJson(store, JUDGE_QUEUE_CONFIDENTIAL_KEY),
      ]);
      const latestQueuedByTeam = new Map();
      for (const qList of [stdQueue, confQueue]) {
        if (!Array.isArray(qList)) continue;
        for (const item of qList) {
          if (
            !item ||
            item.board !== board ||
            (item.phase || "phase0_prep") !== seasonPhase ||
            !item.submissionId
          ) {
            continue;
          }
          if (racedSubIds.has(String(item.submissionId))) continue;
          const tk = String(item.team || "").trim().toLowerCase();
          if (!tk || upcomingByTeam.has(tk)) continue;
          latestQueuedByTeam.set(tk, item);
        }
      }
      // Cap metadata reads strictly at MAX_ACTIVE_BATTLE_POOL (4 base reads + <=32 metas = <=36 < 50 limit)
      const queuedCandidates = [...latestQueuedByTeam.entries()].slice(-MAX_ACTIVE_BATTLE_POOL);
      for (const [tk, qItem] of queuedCandidates) {
        const meta = await kvReadJson(store, `meta:${qItem.submissionId}`);
        if (
          !meta ||
          meta.board !== board ||
          (meta.phase || "phase0_prep") !== seasonPhase ||
          meta.status === "scored" ||
          meta.status === "failed"
        ) {
          continue;
        }
        const entry = {
          team: String(meta.teamDisplay || meta.team || ""),
          kartId: meta.kartId || null,
          ...(meta.driverId ? { driverId: meta.driverId } : {}),
          ...(Number.isInteger(meta.officialColorId) ? { officialColorId: meta.officialColorId } : {}),
          privacyMode:
            meta.privacyMode === PRIVACY_MODE_CONFIDENTIAL
              ? PRIVACY_MODE_CONFIDENTIAL
              : PRIVACY_MODE_STANDARD,
          decisionStepDtMs: null,
          activatedAt: meta.receivedAt || qItem.enqueuedAt || null,
        };
        if (!hideQualifierTimes) {
          entry.submissionId = meta.submissionId;
        }
        upcomingByTeam.set(tk, entry);
      }
    }

    const entries = [...upcomingByTeam.values()].sort((a, b) => {
      if (!hideQualifierTimes) {
        const ta = Number.isFinite(Number(a.qualifierTimeMs)) ? Number(a.qualifierTimeMs) : Infinity;
        const tb = Number.isFinite(Number(b.qualifierTimeMs)) ? Number(b.qualifierTimeMs) : Infinity;
        if (ta !== tb) return ta - tb;
      }
      const timeCmp = String(a.activatedAt || "").localeCompare(String(b.activatedAt || ""));
      if (timeCmp !== 0) return timeCmp;
      return String(a.team || "").localeCompare(String(b.team || ""));
    });
    const rosterStatus = await computeBattleRosterStatus(poolDoc, boardLbDoc);
    return jsonResponse(
      {
        ok: true,
        schema: BATTLE_POOL_SCHEMA,
        phase: seasonPhase,
        board,
        battleBoardsOpen: isBattleBoardsOpen(env),
        qualifierTimesHidden: hideQualifierTimes,
        maxSlots: MAX_ACTIVE_BATTLE_POOL,
        totalActiveSlots: rosterStatus.activeSlots.length,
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
        updatedAt: poolDoc ? poolDoc.updatedAt || null : null,
        count: entries.length,
        entries,
      },
      200,
      { "Cache-Control": "no-store" }
    );
  }

  // 8a. Public Objective Leaderboard Highlights Feed (JSON + RSS 2.0, strictly honoring Warmup Strategy A)
  if (req.method === "GET" && pathname === "/v1/highlights") {
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 20;
    const primaryDb = getPrimaryD1(env);
    const payload = primaryDb
      ? await loadPublicHighlightsD1(primaryDb, seasonPhase, limit)
      : await loadPublicHighlights(store, seasonPhase, limit);
    return jsonResponse(payload, 200, { "Cache-Control": "public, max-age=15" });
  }

  if (req.method === "GET" && pathname === "/v1/highlights.xml") {
    const rawLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 20;
    const primaryDb = getPrimaryD1(env);
    const payload = primaryDb
      ? await loadPublicHighlightsD1(primaryDb, seasonPhase, limit)
      : await loadPublicHighlights(store, seasonPhase, limit);
    const xml = buildHighlightsRssXml(payload, {
      portalBaseUrl: env.PORTAL_BASE_URL || "https://arena.rekart.racing",
    });
    return new Response(xml, {
      status: 200,
      headers: corsHeaders({
        "Content-Type": "application/rss+xml; charset=utf-8",
        "Cache-Control": "public, max-age=60",
      }),
    });
  }

  return null;
}
