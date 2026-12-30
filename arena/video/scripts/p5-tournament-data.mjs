/**
 * Unified Adaptive Multi-Entrant Tournament Pipeline Data Builder (`1..32` Entrants).
 *
 * Single-Source-of-Truth (`H7`) alignment:
 *   - Keeps main Battle event title unified as `32强淘汰赛` (`TOP 32 TOURNAMENT`) across `1..32`
 *     entrants while adapting `event.titleSub` and Rule `01` concisely to actual field status.
 *   - Collapses all non-elimination scales (`1..8` entrants, `1..M` heats, including 1-entrant
 *     8-car self-play) into ONE direct series/final pipeline alongside `planEliminationHeats`
 *     from `arena/judge/matchmaker.mjs` (`9..32` entrants -> 2/3/4 qualifier groups + Grand Final).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import {
  isKsvxBinary,
  parseKsvxBytes,
} from "../../../WebClient/public/play/ksvx-bin.js";
import {
  MAX_BATTLE_SLOTS,
  planEliminationHeats,
} from "../../judge/matchmaker.mjs";
import { normalizeLocale } from "../../portal/i18n.js";
import {
  enrichRacersWithArenaAppearances,
  resolveKsvxDocAppearances,
} from "./generate-kart-driver-renders.mjs";
import {
  buildBroadcastOutroProps,
  buildDefaultBattleTitle,
  buildDefaultFormatRules,
  buildDynamicBattleSubtitle,
  buildP5OpenerProps,
  detectSelfPlayKsvxCars,
  formatKartDisplayName,
  formatStopwatchMs,
  resolveCanonicalCarTeamName,
  resolveCanonicalKartId,
  resolveCarDecisionStepDtMs,
  resolveTierVisual,
  resolveTrackMetadata,
} from "./p5-opener-data.mjs";

const GROUP_CODES = ["A", "B", "C", "D", "E", "F", "G", "H"];

function groupTitleForLocale(code, locale = "zh") {
  if (locale === "en") return `GROUP ${code}`;
  if (locale === "ko") return `예선 ${code}조`;
  return `初赛 ${code} 组`;
}

function finalTitleForLocale(locale = "zh") {
  if (locale === "en") return "GRAND FINAL";
  if (locale === "ko") return "결승전";
  return "总决赛";
}

function shortGroupNodeLabel(code, locale = "zh") {
  if (locale === "en") return `GRP ${code}`;
  if (locale === "ko") return `${code}조`;
  return `${code}组`;
}

function originBadgeForLocale(code, rank, locale = "zh") {
  if (locale === "en") return `GRP ${code} #${rank}`;
  if (locale === "ko") return `${code}조 #${rank}`;
  return `${code}组 #${rank}`;
}

function waitingSlotLabelForLocale(code, rank, locale = "zh") {
  if (locale === "en") return `Awaiting GRP ${code} #${rank}`;
  if (locale === "ko") return `${code}조 #${rank} 대기`;
  return `等待 ${code}组 #${rank}`;
}

function defaultRoundLabel(
  totalEntrants,
  groupCount,
  locale = "zh",
  { totalMatches = 1, eventMode = "official" } = {}
) {
  if (String(eventMode || "official").trim().toLowerCase() === "exhibition") {
    return locale === "en"
      ? "EXHIBITION · UNRANKED AI SHOWDOWN"
      : locale === "ko"
        ? "EXHIBITION · 비랭킹 AI 이벤트 매치"
        : "EXHIBITION · 不记分娱乐赛";
  }
  if (groupCount > 1 || totalEntrants > MAX_BATTLE_SLOTS) {
    return locale === "en"
      ? "CHAMPIONSHIP · GROUPSTAGE & FINAL"
      : locale === "ko"
        ? "CHAMPIONSHIP · 조별 예선 & 결승"
        : "CHAMPIONSHIP · 分组晋级淘汰赛";
  }
  if (totalMatches > 1) {
    return locale === "en"
      ? "OFFICIAL SERIES · MULTI-MATCH"
      : locale === "ko"
        ? "OFFICIAL SERIES · 연속 매치"
        : "OFFICIAL SERIES · 多局连战正赛";
  }
  return locale === "en"
    ? "OFFICIAL MATCH · LIVE BATTLE"
    : locale === "ko"
      ? "OFFICIAL MATCH · 공식 상시 매치"
      : "OFFICIAL MATCH · 常驻席位正赛";
}

function resolveBattleEventInfo({
  baseEvent,
  rawEvent = {},
  options = {},
  locale = "zh",
  eventMode = "official",
  totalEntrants = 8,
  selfPlayCars = 0,
  groupCount = 1,
  finalistCount = 8,
  totalMatches = 1,
}) {
  const brandName = String(baseEvent?.brandName || rawEvent?.brandName || "REKART ARENA").trim();
  const hasExplicitCustomSubtitle =
    Boolean(rawEvent?.titleSub) &&
    String(rawEvent.titleSub).trim().toUpperCase() !== brandName.toUpperCase();

  return {
    ...baseEvent,
    title:
      options.title ||
      rawEvent?.title ||
      buildDefaultBattleTitle(locale, { eventMode }),
    titleSub:
      options.subtitle ||
      (hasExplicitCustomSubtitle
        ? String(rawEvent.titleSub).trim()
        : buildDynamicBattleSubtitle(
            {
              eventMode,
              totalEntrants,
              selfPlayCars,
              groupCount,
              finalistCount,
              totalMatches,
            },
            locale
          )),
    roundLabel:
      options.round ||
      rawEvent?.roundLabel ||
      defaultRoundLabel(totalEntrants, groupCount, locale, { totalMatches, eventMode }),
  };
}

/**
 * Parse a single `.ksvx` / `.ksvx.gz` / binary `KXB1` file or buffer into ordered finish results.
 */
export function extractRaceResultFromKsvx(ksvxPathOrBuffer) {
  const filePath = Buffer.isBuffer(ksvxPathOrBuffer)
    ? ""
    : path.resolve(String(ksvxPathOrBuffer));
  const rawBuf = Buffer.isBuffer(ksvxPathOrBuffer)
    ? ksvxPathOrBuffer
    : fs.readFileSync(filePath);
  const unpacked =
    rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
      ? zlib.gunzipSync(rawBuf)
      : rawBuf;

  let doc;
  if (isKsvxBinary(unpacked)) {
    const parsed = parseKsvxBytes(unpacked);
    if (!parsed.ok || !parsed.doc) {
      throw new Error(
        `Invalid binary .ksvx (${filePath}): ${(parsed.errors || []).join("; ")}`
      );
    }
    doc = parsed.doc;
  } else {
    doc = JSON.parse(unpacked.toString("utf8"));
  }

  const stampedDoc = resolveKsvxDocAppearances(doc);
  const cars = Array.isArray(stampedDoc.cars) ? stampedDoc.cars : [];
  const selfPlay = detectSelfPlayKsvxCars(cars);
  const rows = cars.map((car, idx) => {
    const slot = Number.isInteger(car.slotIndex)
      ? car.slotIndex + 1
      : Number.isInteger(car.carIndex)
        ? car.carIndex + 1
        : idx + 1;
    const canonicalTeam = resolveCanonicalCarTeamName(car, slot);
    const cleanCharacterLabel = String(car.label || car.racerId || "")
      .replace(/\s*·\s*[a-z0-9_]+$/i, "")
      .replace(/^AI[·・]\s*/i, "")
      .trim();
    const isInternalExhibitionTeamId = /^(?:exh32|exhibition)_\d+_/i.test(canonicalTeam);
    const displayName = selfPlay.isSelfPlay
      ? `${selfPlay.primaryTeam} (P${slot})`
      : isInternalExhibitionTeamId && cleanCharacterLabel
        ? cleanCharacterLabel
        : canonicalTeam;
    const rawKart = String(car.kartId || "demo_kart").trim();
    const isHashed = rawKart.length > 24 && /^[0-9a-f]{32,}$/i.test(rawKart);
    const kartId = isHashed ? "" : resolveCanonicalKartId(rawKart);
    const kart = isHashed
      ? `VERIFIED #${rawKart.slice(0, 6).toUpperCase()}`
      : formatKartDisplayName(rawKart);
    const stepDtMs = resolveCarDecisionStepDtMs(car, doc);
    const finishTimeMs = Number(car.finishMs ?? car.finishTimeMs);
    const hasValidFinish =
      car.finished !== false &&
      Number.isFinite(finishTimeMs) &&
      finishTimeMs > 0;
    const dnf = Boolean(car.dnf) || !hasValidFinish;
    const explicitRank = Number(car.rank);
    const rating = Number(car.ratingBefore ?? car.rating);
    const tasTag = String(car.tasTag || doc.meta?.tasTag || doc.tasTag || "AI").toUpperCase();
    const division =
      tasTag === "TAS" ? "TAS" : tasTag === "HUMAN" ? "HUMAN" : "AI";

    return {
      slot,
      name: displayName,
      teamId: canonicalTeam,
      ...(selfPlay.isSelfPlay ? { originBadge: `P${slot} 发车位` } : {}),
      division,
      kartId,
      ...(car.driverId && car.driverId !== "demo_driver"
        ? { driverId: String(car.driverId).trim() }
        : {}),
      ...(Number.isInteger(Number(car.officialColorId)) && Number(car.officialColorId) > 0
        ? { officialColorId: Math.trunc(Number(car.officialColorId)) }
        : {}),
      kart,
      stepDtMs,
      stepLabel: `${stepDtMs}ms`,
      rating: Number.isFinite(rating) && rating > 0 ? Math.round(rating) : null,
      explicitRank:
        Number.isFinite(explicitRank) && explicitRank > 0 ? explicitRank : null,
      finishTimeMs: hasValidFinish ? finishTimeMs : null,
      dnf,
      finalLap: Number(car.finalLap) || 0,
      finalLapProgress: Number(car.finalLapProgress) || 0,
      totalDistance: Number(car.totalDistance) || 0,
      origIdx: idx,
    };
  });

  rows.sort((a, b) => {
    if (a.explicitRank !== null && b.explicitRank !== null && a.explicitRank !== b.explicitRank) {
      return a.explicitRank - b.explicitRank;
    }
    if (a.dnf !== b.dnf) return a.dnf ? 1 : -1;
    if (!a.dnf && !b.dnf && a.finishTimeMs !== b.finishTimeMs) {
      return a.finishTimeMs - b.finishTimeMs;
    }
    if (b.finalLap !== a.finalLap) return b.finalLap - a.finalLap;
    if (b.finalLapProgress !== a.finalLapProgress) {
      return b.finalLapProgress - a.finalLapProgress;
    }
    if (b.totalDistance !== a.totalDistance) {
      return b.totalDistance - a.totalDistance;
    }
    return a.origIdx - b.origIdx;
  });

  const ranked = rows.map((r, i) => ({
    ...r,
    rank: i + 1,
  }));

  return {
    filePath,
    replayId: String(doc.replayId || path.basename(filePath)),
    trackId: String(doc.trackId || "village_R01"),
    laps: Number(doc.laps) || 0,
    engineId: String(doc.engineId || "rekart_phys"),
    createdAt: doc.createdAt || null,
    isSelfPlay: selfPlay.isSelfPlay,
    selfPlayCars: selfPlay.isSelfPlay ? cars.length : 0,
    primaryTeam: selfPlay.primaryTeam,
    racers: ranked,
  };
}

function normalizeEntrantRecord(raw, idx, locale = "zh", style = "p5") {
  const seed =
    Number.isInteger(raw?.seed) && raw.seed > 0
      ? raw.seed
      : Number.isInteger(raw?.slot) && raw.slot > 0
        ? raw.slot
        : idx + 1;
  const name = String(raw?.name || raw?.teamId || raw?.team || `Contender_${seed}`).trim();
  const divisionRaw = String(raw?.division || "AI").toUpperCase();
  const division =
    divisionRaw === "HUMAN" ? "HUMAN" : divisionRaw === "TAS" ? "TAS" : "AI";
  const kartId = resolveCanonicalKartId(raw?.kart, raw?.kartId);
  const kart = formatKartDisplayName(raw?.kart || raw?.kartId || "demo_kart", raw?.kartId);
  const stepLabel = String(
    raw?.stepLabel ||
      (raw?.stepDtMs
        ? `${raw.stepDtMs}ms`
        : division === "HUMAN"
          ? "LIVE INPUT"
          : "16ms")
  );
  const ratingNum = Number(raw?.rating);
  const ratingFromStat =
    typeof raw?.statPrimary === "string"
      ? Number((raw.statPrimary.match(/(\d+)\s*PTS/i) || [])[1])
      : NaN;
  const ratingValue =
    Number.isFinite(ratingNum) && ratingNum > 0
      ? Math.round(ratingNum)
      : Number.isFinite(ratingFromStat) && ratingFromStat > 0
        ? Math.round(ratingFromStat)
        : undefined;
  const statPrimary = String(
    raw?.statPrimary ||
      (ratingValue !== undefined
        ? `${ratingValue} PTS`
        : `SEED #${String(seed).padStart(2, "0")}`)
  );

  const defaultTier =
    seed <= 4
      ? "challenger"
      : seed <= 10
        ? "diamond"
        : seed <= 18
          ? "platinum"
          : seed <= 24
            ? "gold"
            : seed <= 28
              ? "silver"
              : "bronze";

  const tierId = String(raw?.tier || defaultTier).toLowerCase();
  const tierVis = resolveTierVisual(tierId, locale, style);

  return {
    seed,
    slot: seed,
    teamId: name,
    name,
    codename: raw?.codename ? String(raw.codename) : undefined,
    division,
    ...(ratingValue !== undefined ? { rating: ratingValue } : {}),
    ...(kartId ? { kartId } : {}),
    ...(raw?.driverId ? { driverId: String(raw.driverId).trim() } : {}),
    ...(raw?.driverName ? { driverName: String(raw.driverName).trim() } : {}),
    ...(Number.isInteger(Number(raw?.officialColorId)) && Number(raw?.officialColorId) > 0
      ? { officialColorId: Math.trunc(Number(raw.officialColorId)) }
      : {}),
    ...(raw?.rigImageSrc ? { rigImageSrc: String(raw.rigImageSrc).trim() } : {}),
    kart,
    stepLabel,
    tier: tierVis.tier,
    tierLabel:
      raw?.tierLabel !== undefined ? String(raw.tierLabel) : tierVis.tierLabel,
    tierColor: raw?.tierColor || tierVis.tierColor,
    statPrimary,
    statSecondary: raw?.statSecondary ? String(raw.statSecondary) : undefined,
    archetype: raw?.archetype ? String(raw.archetype) : undefined,
    avatarSrc: raw?.avatarSrc ? String(raw.avatarSrc) : undefined,
  };
}

function buildFinisherRows(heatEntries, rawResults, advanceCount, configDir = "") {
  let orderedRows = [];

  if (Array.isArray(rawResults) && rawResults.length > 0) {
    const byName = new Map(heatEntries.map((e) => [e.name, e]));
    const normalized = rawResults.map((item, idx) => {
      if (typeof item === "string") {
        const base = byName.get(item.trim()) || heatEntries[idx] || {};
        return {
          ...base,
          name: item.trim(),
          rank: idx + 1,
          finishTimeMs: null,
          timeText: "",
          dnf: false,
          origIdx: idx,
        };
      }
      const name = String(item.name || item.teamId || item.team || "").trim();
      const base = byName.get(name) || heatEntries[idx] || {};
      const finishTimeMs = Number(item.finishTimeMs ?? item.finishMs);
      const dnf = Boolean(item.dnf);
      return {
        ...base,
        ...item,
        name: name || base.name || `Racer_${idx + 1}`,
        kart: formatKartDisplayName(
          item.kart || item.kartId || base.kart || base.kartId || "demo_kart",
          item.kartId || base.kartId
        ),
        stepLabel: String(
          item.stepLabel ||
            (item.stepDtMs ? `${item.stepDtMs}ms` : base.stepLabel || "16ms")
        ),
        division: base.division || item.division || "AI",
        rank:
          Number.isFinite(Number(item.rank)) && Number(item.rank) > 0
            ? Number(item.rank)
            : idx + 1,
        finishTimeMs:
          !dnf && Number.isFinite(finishTimeMs) && finishTimeMs > 0
            ? finishTimeMs
            : null,
        timeText: item.timeText ? String(item.timeText) : "",
        dnf,
        origIdx: idx,
      };
    });

    normalized.sort((a, b) =>
      a.rank !== b.rank
        ? a.rank - b.rank
        : (a.finishTimeMs ?? Infinity) - (b.finishTimeMs ?? Infinity) ||
          a.origIdx - b.origIdx
    );
    orderedRows = normalized.map((r, i) => ({ ...r, rank: i + 1 }));
  } else {
    orderedRows = heatEntries.map((e, i) => ({
      ...e,
      rank: i + 1,
      finishTimeMs: 110800 + i * 430,
      timeText: "",
      dnf: false,
    }));
  }

  const winnerMs =
    orderedRows.length > 0 && Number.isFinite(orderedRows[0].finishTimeMs)
      ? orderedRows[0].finishTimeMs
      : null;

  return orderedRows.map((row, idx) => {
    const rank = idx + 1;
    const dnf = Boolean(row.dnf);
    const timeText = dnf
      ? "DNF"
      : row.timeText
        ? row.timeText
        : Number.isFinite(row.finishTimeMs)
          ? formatStopwatchMs(row.finishTimeMs)
          : `RANK #${rank}`;

    let gapText = "";
    if (dnf) {
      gapText = "DID NOT FINISH";
    } else if (idx === 0) {
      gapText = "P1 · WINNER";
    } else if (winnerMs !== null && Number.isFinite(row.finishTimeMs)) {
      gapText = `+${((row.finishTimeMs - winnerMs) / 1000).toFixed(3)}s`;
    }

    return {
      rank,
      slot: Number(row.slot) || rank,
      name: row.name,
      division: row.division || "AI",
      ...(row.kartId ? { kartId: row.kartId } : {}),
      ...(row.driverId ? { driverId: row.driverId } : {}),
      ...(row.driverName ? { driverName: row.driverName } : {}),
      ...(Number.isInteger(Number(row.officialColorId)) && Number(row.officialColorId) > 0
        ? { officialColorId: Math.trunc(Number(row.officialColorId)) }
        : {}),
      ...(row.rigImageSrc ? { rigImageSrc: row.rigImageSrc } : {}),
      ...(row.nameColorHex ? { nameColorHex: row.nameColorHex } : {}),
      ...(row.nameStrokeHex ? { nameStrokeHex: row.nameStrokeHex } : {}),
      ...(row.tier ? { tier: row.tier } : {}),
      ...(row.tierLabel ? { tierLabel: row.tierLabel } : {}),
      kart: row.kart,
      stepLabel: row.stepLabel || "16ms",
      timeText,
      gapText,
      dnf,
      qualified: rank <= advanceCount,
      originBadge: row.originBadge,
      avatarSrc: row.avatarSrc,
      _baseEntrant: row,
      _configDir: configDir,
    };
  });
}

function resolveOptionalPath(rawPath, baseDir = process.cwd()) {
  if (!rawPath) return "";
  const s = String(rawPath).trim();
  if (!s) return "";
  return path.isAbsolute(s) ? s : path.resolve(baseDir, s);
}

export function resolvePipelineCompositionIds(style = "p5") {
  const prefix = String(style || "p5").trim().toLowerCase() === "arena" ? "Arena" : "P5";
  return {
    poster: `${prefix}RacePoster`,
    opener: `${prefix}RaceOpener`,
    masterOpener: `${prefix}TournamentMasterOpener`,
    heatIntro: `${prefix}TournamentHeatIntro`,
    advancement: `${prefix}TournamentAdvancement`,
    podium: `${prefix}TournamentPodium`,
    outro: `${prefix}BroadcastOutro`,
  };
}

function outroChapterTitleForLocale(locale = "zh") {
  if (locale === "en") return "Official Website & How to Join";
  if (locale === "ko") return "공식 웹사이트 안내 및 참가 초대";
  return "片尾 · 官网观赛与参赛邀请";
}

export function buildP5TournamentPlan(rawInput = {}, options = {}) {
  const style =
    String(options.style || rawInput.style || "p5").trim().toLowerCase() === "arena"
      ? "arena"
      : "p5";
  const compIds = resolvePipelineCompositionIds(style);
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : process.cwd();
  const locale = normalizeLocale(options.locale || rawInput.locale || "zh") || "zh";
  const includeOutro = options.includeOutro !== false && rawInput.includeOutro !== false;

  const baseOpener = buildP5OpenerProps(
    {
      ...rawInput,
      racers:
        Array.isArray(rawInput.entrants) && rawInput.entrants.length > 0
          ? rawInput.entrants.slice(0, 8)
          : Array.isArray(rawInput.racers) && rawInput.racers.length > 0
            ? rawInput.racers.slice(0, 8)
            : undefined,
    },
    { ...options, style }
  );

  const rawHeats = Array.isArray(rawInput.heats) ? rawInput.heats : [];
  let rawEntrants = Array.isArray(rawInput.entrants)
    ? rawInput.entrants
    : Array.isArray(rawInput.racers)
      ? rawInput.racers
      : [];

  const preloadedKsvxByHeatIdx = new Map();
  rawHeats.forEach((h, idx) => {
    if (h && h.ksvxPath) {
      const absKsvx = resolveOptionalPath(h.ksvxPath, baseDir);
      preloadedKsvxByHeatIdx.set(idx, extractRaceResultFromKsvx(absKsvx));
    }
  });

  if (rawEntrants.length === 0 && rawHeats.length > 0) {
    const seen = new Set();
    const collected = [];
    const qualSourceHeats =
      rawHeats.length === 1
        ? rawHeats
        : rawHeats.filter((h, idx) =>
            h.isFinal !== undefined ? !h.isFinal : idx < rawHeats.length - 1
          );
    qualSourceHeats.forEach((h) => {
      const hIdx = rawHeats.indexOf(h);
      const ksvxParsed = preloadedKsvxByHeatIdx.get(hIdx);
      const list = ksvxParsed
        ? ksvxParsed.racers
        : Array.isArray(h.racers)
          ? h.racers
          : Array.isArray(h.results)
            ? h.results
            : [];
      for (const item of list) {
        const canonicalTeam =
          typeof item === "string"
            ? item.trim()
            : String(item?.teamId || item?.team || item?.name || "").trim();
        if (!canonicalTeam || seen.has(canonicalTeam)) continue;
        seen.add(canonicalTeam);
        collected.push(
          typeof item === "string"
            ? { name: canonicalTeam }
            : { ...item, name: canonicalTeam, teamId: canonicalTeam, originBadge: undefined }
        );
      }
    });
    rawEntrants = collected;
  }

  if (rawEntrants.length < 1) {
    throw new Error(
      `buildP5TournamentPlan requires at least 1 entrant (got ${rawEntrants.length})`
    );
  }
  if (rawEntrants.length > 32) {
    rawEntrants = rawEntrants.slice(0, 32);
  }

  const entrants = rawEntrants.map((e, i) => normalizeEntrantRecord(e, i, locale, style));
  const entrantByName = new Map(entrants.map((e) => [e.name, e]));
  const totalEntrants = entrants.length;
  const distinctTrackIds = new Set([baseOpener.track.id]);
  const hasCustomFormat =
    rawInput.format &&
    Array.isArray(rawInput.format.rules) &&
    rawInput.format.rules.length > 0;

  // Unified Direct Match / Multi-Track Series Branch (`1..8` entrants, `1..M` heats;
  // seamlessly covers 1-entrant 8-car self-play, 1-entrant solo, and 2..8-team battles without forking)
  if (totalEntrants <= MAX_BATTLE_SLOTS) {
    const heatsToRun = rawHeats.length > 0 ? rawHeats : [{}];
    const totalMatches = heatsToRun.length;
    const firstKsvx = preloadedKsvxByHeatIdx.get(0) || null;
    const selfPlayCars =
      totalEntrants === 1
        ? firstKsvx?.isSelfPlay
          ? firstKsvx.selfPlayCars
          : Number.isFinite(Number(options.selfPlayCars ?? rawInput.selfPlayCars)) &&
              Number(options.selfPlayCars ?? rawInput.selfPlayCars) > 1
            ? Math.trunc(Number(options.selfPlayCars ?? rawInput.selfPlayCars))
            : 0
        : 0;

    const heatTracks = heatsToRun.map((h, hIdx) => {
      const kd = preloadedKsvxByHeatIdx.get(hIdx) || null;
      const tid =
        options.track ||
        h.trackId ||
        h.track?.id ||
        kd?.trackId ||
        baseOpener.track.id;
      const tr = resolveTrackMetadata(tid, locale, style);
      distinctTrackIds.add(tr.id);
      return tr;
    });

    const buildDirectHeatRacers = (kd, trackObj, hIdx) => {
      const rawGrid =
        selfPlayCars > 1 && kd?.racers?.length > 1
          ? kd.racers
              .slice()
              .sort((a, b) => a.slot - b.slot)
              .map((kr) => ({
                ...entrants[0],
                ...kr,
                slot: kr.slot,
                name: kr.name,
                originBadge: kr.originBadge || `P${kr.slot} 发车位`,
                tier: kr.tier || entrants[0].tier,
                tierLabel: kr.tierLabel || entrants[0].tierLabel,
                statPrimary:
                  entrants[0].statPrimary ||
                  (kr.rating ? `${kr.rating} PTS` : `GRID #0${kr.slot}`),
                highlight: kr.slot === 1,
              }))
          : kd?.racers?.length > 0 && totalEntrants > 1
            ? kd.racers
                .slice()
                .sort((a, b) => a.slot - b.slot)
                .map((kr, idx) => {
                  const existing = entrantByName.get(kr.teamId || kr.name) || entrants[idx] || {};
                  return {
                    ...existing,
                    ...kr,
                    slot: kr.slot || idx + 1,
                    highlight: (kr.slot || idx + 1) === 1,
                  };
                })
            : entrants.map((e, idx) => ({
                ...e,
                slot: idx + 1,
                highlight: idx === 0,
              }));

      return enrichRacersWithArenaAppearances(rawGrid, {
        locale,
        trackId: trackObj.id,
        replayId: kd?.replayId || rawInput.replayId || (totalMatches > 1 ? `match-${hIdx + 1}` : ""),
      });
    };

    const directEventMode = String(options.eventMode || rawInput.eventMode || "official").trim().toLowerCase();
    const directIsExhibition = directEventMode === "exhibition";
    const directFormat = hasCustomFormat
      ? baseOpener.format
      : buildDefaultFormatRules(directIsExhibition ? "exhibition" : "battle", locale, {
          totalEntrants,
          selfPlayCars,
          groupCount: 1,
          finalistCount: totalEntrants,
          totalMatches,
        });

    const eventInfo = resolveBattleEventInfo({
      baseEvent: baseOpener.event,
      rawEvent: rawInput.event,
      options,
      locale,
      eventMode: directEventMode,
      totalEntrants,
      selfPlayCars,
      groupCount: 1,
      finalistCount: totalEntrants,
      totalMatches,
    });

    const firstGridRacers = buildDirectHeatRacers(firstKsvx, heatTracks[0], 0);
    const openerProps = {
      ...baseOpener,
      locale,
      event: eventInfo,
      track: heatTracks[0],
      format: directFormat,
      racers: firstGridRacers,
      totalEntrants,
      ...(selfPlayCars > 1 ? { selfPlayCars } : {}),
    };

    const chapters = [
      {
        id: "01-opener",
        kind: "remotion",
        compositionId: compIds.opener,
        chapterTitle:
          locale === "en" ? "Match Opener & Starting Grid" : "赛制与参赛阵容介绍",
        props: openerProps,
      },
    ];

    let lastStandings = [];
    heatsToRun.forEach((h, hIdx) => {
      const kd = preloadedKsvxByHeatIdx.get(hIdx) || null;
      const tr = heatTracks[hIdx];
      const matchNo = hIdx + 1;
      const heatRacers =
        hIdx === 0 ? firstGridRacers : buildDirectHeatRacers(kd, tr, hIdx);

      if (hIdx > 0) {
        chapters.push({
          id: `${String(matchNo).padStart(2, "0")}a-match-${matchNo}-intro`,
          kind: "remotion",
          compositionId: compIds.heatIntro,
          chapterTitle:
            locale === "en"
              ? `Match ${matchNo} · ${tr.name}`
              : `第 ${matchNo} 局 · ${tr.name}`,
          props: {
            locale,
            event: eventInfo,
            track: tr,
            stageCode: `MATCH ${String(matchNo).padStart(2, "0")}`,
            stageTitle: locale === "en" ? `MATCH ${matchNo}` : `第 ${matchNo} 局`,
            matchNumber: matchNo,
            totalMatches,
            advanceRuleLabel: eventInfo.titleSub,
            isFinal: hIdx === totalMatches - 1,
            racers: heatRacers,
            cta: baseOpener.cta,
            progressNodes: heatTracks.map((_, sIdx) => ({
              id: `M${sIdx + 1}`,
              shortLabel: locale === "en" ? `M${sIdx + 1}` : `第${sIdx + 1}局`,
              status: sIdx < hIdx ? "done" : sIdx === hIdx ? "active" : "upcoming",
            })),
            audio: baseOpener.audio,
            video: baseOpener.video,
          },
        });
      }

      const raceVideoPath = resolveOptionalPath(
        (hIdx === 0 ? options.raceVideoPath : "") ||
          h.videoSrc ||
          h.mp4Path ||
          (totalMatches === 1 ? rawInput.videoSrc : ""),
        baseDir
      );
      const heatKsvxPath =
        kd?.filePath ||
        resolveOptionalPath(
          h.ksvxPath || (totalMatches === 1 ? rawInput.ksvxPath : ""),
          baseDir
        );

      if (raceVideoPath || (options.recordReplay && heatKsvxPath)) {
        chapters.push({
          id:
            totalMatches === 1
              ? "02-final-race"
              : `${String(matchNo).padStart(2, "0")}b-match-${matchNo}-race`,
          kind: "race_video",
          chapterTitle:
            locale === "en"
              ? `${tr.name} · Race ${matchNo}`
              : totalMatches === 1
                ? `正赛实录 · ${tr.name}`
                : `第 ${matchNo} 局实录 · ${tr.name}`,
          videoPath: raceVideoPath || "",
          ...(heatKsvxPath ? { ksvxPath: heatKsvxPath } : {}),
        });
      }

      const resultsSource = kd
        ? kd.racers
        : Array.isArray(h.results)
          ? h.results
          : totalMatches === 1 && Array.isArray(rawInput.results)
            ? rawInput.results
            : null;

      lastStandings = buildFinisherRows(
        heatRacers,
        resultsSource,
        heatRacers.length,
        baseDir
      );
    });

    const lastTrack = heatTracks[heatTracks.length - 1];
    const progressNodes =
      totalMatches === 1
        ? [{ id: "FINAL", shortLabel: finalTitleForLocale(locale), status: "done" }]
        : heatTracks.map((_, sIdx) => ({
            id: `M${sIdx + 1}`,
            shortLabel: locale === "en" ? `M${sIdx + 1}` : `第${sIdx + 1}局`,
            status: "done",
          }));

    chapters.push({
      id:
        totalMatches === 1
          ? "03-podium"
          : `${String(totalMatches).padStart(2, "0")}c-podium`,
      kind: "remotion",
      compositionId: compIds.podium,
      chapterTitle:
        locale === "en" ? "Champion & Final Standings" : "总冠军加冕与完赛总榜",
      props: {
        locale,
        event: eventInfo,
        track: lastTrack,
        totalEntrants,
        totalMatches,
        ...(selfPlayCars > 1 ? { selfPlayCars } : {}),
        standings: lastStandings.map(({ _baseEntrant, _configDir, ...clean }) => clean),
        progressNodes,
        audio: baseOpener.audio,
        video: baseOpener.video,
      },
    });

    if (includeOutro) {
      chapters.push({
        id:
          totalMatches === 1
            ? "04-outro"
            : `${String(totalMatches).padStart(2, "0")}d-outro`,
        kind: "remotion",
        compositionId: compIds.outro,
        chapterTitle: outroChapterTitleForLocale(locale),
        props: buildBroadcastOutroProps(
          {
            ...baseOpener,
            outro: rawInput.outro,
          },
          {
            ...options,
            style,
            locale,
          }
        ),
      });
    }

    return {
      schema:
        style === "arena"
          ? "rekart-arena-tournament-plan/v1"
          : "rekart-p5-tournament-plan/v1",
      style,
      posterCompositionId: compIds.poster,
      structureMode: totalMatches > 1 ? "direct_series" : "single_final",
      locale,
      totalEntrants,
      groupCount: 1,
      finalistCount: totalEntrants,
      totalMatches,
      trackIds: Array.from(distinctTrackIds),
      posterProps: openerProps,
      chapters,
    };
  }

  // Multi-Group Two-Round Tournament (`9..32` entrants) aligned with `planEliminationHeats`!
  const plannedHeats = planEliminationHeats(entrants, {
    maxCarsPerHeat: MAX_BATTLE_SLOTS,
    seedOffset: Number(rawInput.seedOffset) || 0,
  });

  const explicitQualHeats =
    rawHeats.length >= 2
      ? rawHeats.filter((h, idx) =>
          h.isFinal !== undefined ? !h.isFinal : idx < rawHeats.length - 1
        )
      : [];
  const explicitFinalHeat =
    rawHeats.find((h) => h.isFinal === true) ||
    (rawHeats.length >= plannedHeats.length + 1
      ? rawHeats[rawHeats.length - 1]
      : null);

  const scheduleTracks = Array.isArray(rawInput.trackSchedule)
    ? rawInput.trackSchedule.map((t) => String(t || "").trim()).filter(Boolean)
    : [];

  const groupCount =
    explicitQualHeats.length >= 2 ? explicitQualHeats.length : plannedHeats.length;

  const qualGroups = Array.from({ length: groupCount }, (_, gIdx) => {
    const code = GROUP_CODES[gIdx] || String(gIdx + 1);
    const expHeat = explicitQualHeats[gIdx] || {};
    const expHeatOrigIdx = rawHeats.indexOf(expHeat);
    const ksvxData =
      expHeatOrigIdx >= 0 ? preloadedKsvxByHeatIdx.get(expHeatOrigIdx) : null;
    const planned = plannedHeats[gIdx] || {
      entries: [],
      advanceCount: 2,
    };

    const heatTrackId =
      options.track ||
      expHeat.trackId ||
      expHeat.track?.id ||
      ksvxData?.trackId ||
      scheduleTracks[gIdx] ||
      baseOpener.track.id;
    const heatTrack = resolveTrackMetadata(heatTrackId, locale, style);
    distinctTrackIds.add(heatTrack.id);

    let rawGroupEntries;
    if (ksvxData && ksvxData.racers.length > 0) {
      rawGroupEntries = ksvxData.racers.map((kr, idx) => {
        const existing = entrantByName.get(kr.name);
        return existing
          ? { ...existing, ...kr, slot: idx + 1 }
          : normalizeEntrantRecord({ ...kr, slot: idx + 1 }, idx, locale, style);
      });
    } else if (Array.isArray(expHeat.racers) && expHeat.racers.length > 0) {
      rawGroupEntries = expHeat.racers.map((hr, idx) => {
        const nm =
          typeof hr === "string"
            ? hr.trim()
            : String(hr?.name || hr?.teamId || hr?.team || "").trim();
        const existing = entrantByName.get(nm);
        return existing
          ? { ...existing, slot: idx + 1 }
          : normalizeEntrantRecord(
              typeof hr === "string" ? { name: nm } : hr,
              idx,
              locale,
              style
            );
      });
    } else {
      rawGroupEntries = planned.entries.map((pe, idx) => ({
        ...pe,
        slot: idx + 1,
      }));
    }

    const groupEntries = enrichRacersWithArenaAppearances(rawGroupEntries, {
      locale,
      trackId: heatTrack.id,
      replayId: ksvxData?.replayId || `group-${code.toLowerCase()}-${heatTrack.id}`,
    });

    const advanceCount =
      Number.isInteger(expHeat.advanceCount) && expHeat.advanceCount > 0
        ? expHeat.advanceCount
        : planned.advanceCount || Math.max(1, Math.floor(MAX_BATTLE_SLOTS / groupCount));

    const resultsSource = ksvxData
      ? ksvxData.racers
      : Array.isArray(expHeat.results)
        ? expHeat.results
        : null;

    const standings = buildFinisherRows(
      groupEntries,
      resultsSource,
      advanceCount,
      baseDir
    );

    const videoPath = resolveOptionalPath(
      expHeat.videoSrc || expHeat.mp4Path,
      baseDir
    );
    const ksvxPath =
      ksvxData?.filePath || resolveOptionalPath(expHeat.ksvxPath, baseDir);

    const groupRatings = groupEntries
      .map((e) => Number(e.rating))
      .filter((n) => Number.isFinite(n) && n > 0);
    const groupAvgRating =
      groupRatings.length > 0
        ? Math.round(
            groupRatings.reduce((acc, n) => acc + n, 0) / groupRatings.length
          )
        : undefined;

    return {
      groupIndex: gIdx,
      groupId: `group-${code.toLowerCase()}`,
      groupCode: code,
      groupTitle: expHeat.label || groupTitleForLocale(code, locale),
      advanceCount,
      ...(groupAvgRating !== undefined ? { avgRating: groupAvgRating } : {}),
      track: heatTrack,
      entries: groupEntries,
      standings,
      videoPath,
      ksvxPath,
    };
  });

  const advanceCounts = qualGroups.map((g) => g.advanceCount);
  const finalistCount = advanceCounts.reduce((acc, n) => acc + n, 0);
  const totalMatches = groupCount + 1;

  const structureMode =
    groupCount === 2
      ? "two_round_2group"
      : groupCount === 3
        ? "two_round_3group"
        : `two_round_${groupCount}group`;

  const eventMode = String(options.eventMode || rawInput.eventMode || "official").trim().toLowerCase();
  const isExhibition = eventMode === "exhibition";

  const eventInfo = resolveBattleEventInfo({
    baseEvent: baseOpener.event,
    rawEvent: rawInput.event,
    options,
    locale,
    eventMode,
    totalEntrants,
    groupCount,
    finalistCount,
    totalMatches,
  });

  const adaptiveFormat = hasCustomFormat
    ? baseOpener.format
    : buildDefaultFormatRules(isExhibition ? "exhibition" : "battle", locale, {
        totalEntrants,
        groupCount,
        advanceCounts,
        finalistCount,
        totalMatches,
      });

  const buildProgressNodes = (completedGroupCount, activeId = "") => {
    const nodes = qualGroups.map((g, idx) => ({
      id: g.groupCode,
      shortLabel: shortGroupNodeLabel(g.groupCode, locale),
      status:
        activeId === g.groupCode
          ? "active"
          : idx < completedGroupCount
            ? "done"
            : "upcoming",
    }));
    nodes.push({
      id: "FINAL",
      shortLabel: finalTitleForLocale(locale),
      status:
        activeId === "FINAL"
          ? "active"
          : completedGroupCount > groupCount
            ? "done"
            : "upcoming",
    });
    return nodes;
  };

  const expFinalOrigIdx = explicitFinalHeat
    ? rawHeats.indexOf(explicitFinalHeat)
    : -1;
  const finalKsvxData =
    expFinalOrigIdx >= 0 ? preloadedKsvxByHeatIdx.get(expFinalOrigIdx) : null;

  const finalTrackId =
    options.track ||
    explicitFinalHeat?.trackId ||
    explicitFinalHeat?.track?.id ||
    finalKsvxData?.trackId ||
    (scheduleTracks.length > groupCount
      ? scheduleTracks[scheduleTracks.length - 1]
      : "") ||
    baseOpener.track.id;
  const finalTrack = resolveTrackMetadata(finalTrackId, locale, style);
  distinctTrackIds.add(finalTrack.id);

  const initialGroupsSummary = qualGroups.map((g) => ({
    groupId: g.groupId,
    groupCode: g.groupCode,
    groupTitle: g.groupTitle,
    advanceCount: g.advanceCount,
    status: "upcoming",
    trackName: g.track.name,
    ...(g.avgRating !== undefined ? { avgRating: g.avgRating } : {}),
    members: g.entries.map((e) => ({
      seed: e.seed,
      name: e.name,
      kart: e.kart,
      ...(e.kartId ? { kartId: e.kartId } : {}),
      ...(e.driverId ? { driverId: e.driverId } : {}),
      ...(e.driverName ? { driverName: e.driverName } : {}),
      ...(Number.isInteger(e.officialColorId) && e.officialColorId > 0
        ? { officialColorId: e.officialColorId }
        : {}),
      ...(e.rigImageSrc ? { rigImageSrc: e.rigImageSrc } : {}),
      ...(e.tier ? { tier: e.tier } : {}),
      ...(e.tierLabel ? { tierLabel: e.tierLabel } : {}),
      stepLabel: e.stepLabel,
      statPrimary: e.statPrimary,
    })),
  }));

  const allEntrantRatings = isExhibition
    ? []
    : entrants
        .map((e) => Number(e.rating))
        .filter((n) => Number.isFinite(n) && n > 0);
  const tournamentAvgRating =
    allEntrantRatings.length > 0
      ? Math.round(
          allEntrantRatings.reduce((acc, n) => acc + n, 0) /
            allEntrantRatings.length
        )
      : undefined;

  const matchSchedule = [
    ...qualGroups.map((g) => ({
      matchNumber: g.groupIndex + 1,
      stageCode: `GROUP ${g.groupCode}`,
      stageTitle: g.groupTitle,
      isFinal: false,
      entrantCount: g.entries.length,
      advanceCount: g.advanceCount,
      ruleBadge:
        locale === "en"
          ? `TOP ${g.advanceCount} ADVANCE`
          : locale === "ko"
            ? `상위 ${g.advanceCount}인 진출`
            : `前 ${g.advanceCount} 名晋级`,
      ...(!isExhibition && g.avgRating !== undefined ? { avgRating: g.avgRating } : {}),
      track: g.track,
    })),
    {
      matchNumber: totalMatches,
      stageCode: "GRAND FINAL",
      stageTitle: explicitFinalHeat?.label || finalTitleForLocale(locale),
      isFinal: true,
      entrantCount: finalistCount,
      ruleBadge:
        locale === "en"
          ? "CHAMPION DECIDER"
          : locale === "ko"
            ? "챔피언 결정전"
            : "冠军决胜局",
      track: finalTrack,
    },
  ];

  const TIER_ORDER = [
    "challenger",
    "diamond",
    "platinum",
    "gold",
    "silver",
    "bronze",
  ];
  const tierDistribution = TIER_ORDER.map((tierKey) => {
    const matched = entrants.filter((e) => e.tier === tierKey);
    if (matched.length === 0) return null;
    const tierVis = resolveTierVisual(tierKey, locale, style);
    const ratings = matched
      .map((e) => Number(e.rating))
      .filter((n) => Number.isFinite(n) && n > 0);
    return {
      tier: tierKey,
      tierLabel: tierVis.tierLabel,
      count: matched.length,
      ...(ratings.length > 0
        ? {
            minRating: Math.min(...ratings),
            maxRating: Math.max(...ratings),
          }
        : {}),
    };
  }).filter(Boolean);

  const topSeeds = qualGroups
    .map((g) => {
      const leader = [...g.entries].sort(
        (a, b) => (a.seed || 999) - (b.seed || 999)
      )[0];
      if (!leader) return null;
      return {
        ...leader,
        seed: leader.seed || g.groupIndex + 1,
        groupCode: g.groupCode,
        groupTitle: g.groupTitle,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.seed - b.seed)
    .slice(0, 4);

  const posterProps = {
    ...baseOpener,
    locale,
    event: eventInfo,
    track: baseOpener.track,
    format: adaptiveFormat,
    totalEntrants,
    racers: isExhibition
      ? qualGroups.slice(0, 4).map((g, gIdx) => {
          const lead = g.entries[0] || {};
          return {
            ...lead,
            slot: gIdx + 1,
            highlight: gIdx === 0,
            tier: undefined,
            tierLabel: "",
            statPrimary:
              locale === "en"
                ? `GROUP ${g.groupCode}`
                : locale === "ko"
                  ? `${g.groupCode}조 대표`
                  : `${g.groupCode}组焦点`,
          };
        })
      : qualGroups
          .flatMap((g) => g.entries)
          .sort((a, b) => (a.seed || 999) - (b.seed || 999))
          .slice(0, 8)
          .map((e, idx) => ({
            ...e,
            slot: idx + 1,
            highlight: idx === 0,
          })),
    ...(!isExhibition
      ? {
          tournamentGroups: initialGroupsSummary.map((g) => ({
            groupCode: g.groupCode,
            groupTitle: g.groupTitle,
            advanceCount: g.advanceCount,
            members: g.members.map((m) => ({
              seed: m.seed,
              name: m.name,
              kart: m.kart,
              ...(m.kartId ? { kartId: m.kartId } : {}),
              ...(m.driverId ? { driverId: m.driverId } : {}),
              ...(m.driverName ? { driverName: m.driverName } : {}),
              ...(Number.isInteger(m.officialColorId) && m.officialColorId > 0
                ? { officialColorId: m.officialColorId }
                : {}),
              ...(m.rigImageSrc ? { rigImageSrc: m.rigImageSrc } : {}),
              ...(m.tier ? { tier: m.tier } : {}),
              ...(m.tierLabel ? { tierLabel: m.tierLabel } : {}),
            })),
          })),
        }
      : {}),
  };

  const masterOpenerProps = {
    locale,
    event: eventInfo,
    track: baseOpener.track,
    format: adaptiveFormat,
    totalEntrants,
    totalMatches,
    finalistCount,
    ...(isExhibition ? { skipBracketAct: true } : {}),
    ...(tournamentAvgRating !== undefined
      ? { avgRating: tournamentAvgRating }
      : {}),
    groups: initialGroupsSummary,
    matchSchedule,
    tierDistribution,
    topSeeds,
    audio: baseOpener.audio,
    video: baseOpener.video,
  };

  const chapters = [
    {
      id: "00-master-opener",
      kind: "remotion",
      compositionId: compIds.masterOpener,
      chapterTitle: isExhibition
        ? locale === "en"
          ? `${totalEntrants}-Car Exhibition Opener & Groups`
          : `${totalEntrants}车娱乐赛总片头与分组对阵`
        : locale === "en"
          ? `Tournament Opener & ${totalEntrants}-Entrant Bracket`
          : `赛事总片头与 ${totalEntrants} 强分组对阵`,
      props: masterOpenerProps,
    },
  ];

  const slotBlueprint = [];
  qualGroups.forEach((g) => {
    for (let k = 1; k <= g.advanceCount; k += 1) {
      slotBlueprint.push({
        finalSlot: slotBlueprint.length + 1,
        groupIndex: g.groupIndex,
        groupCode: g.groupCode,
        groupRank: k,
        waitingLabel: waitingSlotLabelForLocale(g.groupCode, k, locale),
        originLabel: originBadgeForLocale(g.groupCode, k, locale),
      });
    }
  });

  qualGroups.forEach((g, gIdx) => {
    const matchNumber = gIdx + 1;
    const advanceRuleLabel =
      locale === "en"
        ? `TOP ${g.advanceCount} ADVANCE TO GRAND FINAL`
        : locale === "ko"
          ? `상위 ${g.advanceCount}인 결승 직행`
          : `本组前 ${g.advanceCount} 名直通总决赛`;

    const heatIntroProps = {
      locale,
      event: eventInfo,
      track: g.track,
      stageCode: `GROUP ${g.groupCode}`,
      stageTitle: g.groupTitle,
      matchNumber,
      totalMatches,
      advanceRuleLabel,
      isFinal: false,
      racers: g.entries.map((e, idx) => ({
        ...e,
        slot: idx + 1,
        highlight: idx === 0,
      })),
      cta: baseOpener.cta,
      progressNodes: buildProgressNodes(gIdx, g.groupCode),
      audio: baseOpener.audio,
      video: baseOpener.video,
    };

    chapters.push({
      id: `${String(matchNumber).padStart(2, "0")}a-group-${g.groupCode.toLowerCase()}-intro`,
      kind: "remotion",
      compositionId: compIds.heatIntro,
      chapterTitle: `${g.groupTitle} · 发车阵容`,
      props: heatIntroProps,
    });

    if (g.videoPath || (options.recordReplay && g.ksvxPath)) {
      chapters.push({
        id: `${String(matchNumber).padStart(2, "0")}b-group-${g.groupCode.toLowerCase()}-race`,
        kind: "race_video",
        chapterTitle: `${g.groupTitle} · 比赛实录 (${g.track.name})`,
        videoPath: g.videoPath || "",
        ...(g.ksvxPath ? { ksvxPath: g.ksvxPath } : {}),
      });
    }

    const snapshotGroups = qualGroups.map((og, oIdx) => {
      if (oIdx > gIdx) {
        return {
          groupId: og.groupId,
          groupCode: og.groupCode,
          groupTitle: og.groupTitle,
          advanceCount: og.advanceCount,
          status: "upcoming",
          trackName: og.track.name,
          members: og.entries.map((e) => ({
            seed: e.seed,
            name: e.name,
            kart: e.kart,
            ...(e.kartId ? { kartId: e.kartId } : {}),
            ...(e.driverId ? { driverId: e.driverId } : {}),
            ...(e.driverName ? { driverName: e.driverName } : {}),
            ...(Number.isInteger(e.officialColorId) && e.officialColorId > 0
              ? { officialColorId: e.officialColorId }
              : {}),
            ...(e.rigImageSrc ? { rigImageSrc: e.rigImageSrc } : {}),
            ...(e.tier ? { tier: e.tier } : {}),
            ...(e.tierLabel ? { tierLabel: e.tierLabel } : {}),
            stepLabel: e.stepLabel,
            statPrimary: e.statPrimary,
          })),
        };
      }
      return {
        groupId: og.groupId,
        groupCode: og.groupCode,
        groupTitle: og.groupTitle,
        advanceCount: og.advanceCount,
        status: oIdx === gIdx ? "just_finished" : "completed",
        trackName: og.track.name,
        members: og.standings.map((st) => ({
          seed: st.slot,
          rank: st.rank,
          name: st.name,
          kart: st.kart,
          ...(st.kartId ? { kartId: st.kartId } : {}),
          ...(st.driverId ? { driverId: st.driverId } : {}),
          ...(st.driverName ? { driverName: st.driverName } : {}),
          ...(Number.isInteger(st.officialColorId) && st.officialColorId > 0
            ? { officialColorId: st.officialColorId }
            : {}),
          ...(st.rigImageSrc ? { rigImageSrc: st.rigImageSrc } : {}),
          ...(st.tier ? { tier: st.tier } : {}),
          ...(st.tierLabel ? { tierLabel: st.tierLabel } : {}),
          stepLabel: st.stepLabel,
          qualified: st.qualified,
          eliminated: !st.qualified,
        })),
      };
    });

    const finalistSlots = slotBlueprint.map((bp) => {
      if (bp.groupIndex > gIdx) {
        return {
          finalSlot: bp.finalSlot,
          locked: false,
          newlyLocked: false,
          sourceLabel: bp.waitingLabel,
        };
      }
      const grp = qualGroups[bp.groupIndex];
      const winnerRow = grp.standings[bp.groupRank - 1];
      return {
        finalSlot: bp.finalSlot,
        locked: Boolean(winnerRow),
        newlyLocked: bp.groupIndex === gIdx,
        sourceLabel: bp.originLabel,
        name: winnerRow?.name || "TBD",
        kart: winnerRow?.kart || "",
        ...(winnerRow?.kartId ? { kartId: winnerRow.kartId } : {}),
        ...(winnerRow?.driverId ? { driverId: winnerRow.driverId } : {}),
        ...(winnerRow?.driverName ? { driverName: winnerRow.driverName } : {}),
        ...(Number.isInteger(winnerRow?.officialColorId) && winnerRow.officialColorId > 0
          ? { officialColorId: winnerRow.officialColorId }
          : {}),
        ...(winnerRow?.rigImageSrc ? { rigImageSrc: winnerRow.rigImageSrc } : {}),
        ...(winnerRow?.tier ? { tier: winnerRow.tier } : {}),
        ...(winnerRow?.tierLabel ? { tierLabel: winnerRow.tierLabel } : {}),
        division: winnerRow?.division || "AI",
        stepLabel: winnerRow?.stepLabel || "16ms",
        timeText: winnerRow?.timeText || "",
        avatarSrc: winnerRow?.avatarSrc,
      };
    });

    const lockedFinalistCount = finalistSlots.filter((s) => s.locked).length;

    const advancementProps = {
      locale,
      event: eventInfo,
      track: g.track,
      groupCode: g.groupCode,
      stageTitle: g.groupTitle,
      matchNumber,
      totalMatches,
      advanceCount: g.advanceCount,
      lockedFinalistCount,
      totalFinalistSlots: finalistCount,
      standings: g.standings.map(({ _baseEntrant, _configDir, ...clean }) => clean),
      groups: snapshotGroups,
      finalistSlots,
      progressNodes: buildProgressNodes(gIdx + 1, ""),
      audio: baseOpener.audio,
      video: baseOpener.video,
    };

    chapters.push({
      id: `${String(matchNumber).padStart(2, "0")}c-group-${g.groupCode.toLowerCase()}-advancement`,
      kind: "remotion",
      compositionId: compIds.advancement,
      chapterTitle: `${g.groupTitle} · 晋级揭晓与对阵图 (${lockedFinalistCount}/${finalistCount})`,
      props: advancementProps,
    });
  });

  // Grand Final Chapter (`[Final Intro] -> [Final Race Video] -> [Grand Podium]`)
  const qualifiedByOrigin = new Map();
  const qualifiedEntrantByName = new Map();
  const autoFinalists = [];
  qualGroups.forEach((g) => {
    g.standings.slice(0, g.advanceCount).forEach((st, idx) => {
      const originBadge = originBadgeForLocale(g.groupCode, idx + 1, locale);
      const baseEnt = st._baseEntrant || entrantByName.get(st.name) || {};
      const entry = {
        ...baseEnt,
        slot: autoFinalists.length + 1,
        name: st.name,
        kart: st.kart,
        division: st.division,
        stepLabel: st.stepLabel,
        originBadge,
        highlight: idx === 0,
      };
      qualifiedByOrigin.set(st.name, originBadge);
      qualifiedEntrantByName.set(st.name, entry);
      autoFinalists.push(entry);
    });
  });

  let rawFinalGridRacers = autoFinalists;
  if (finalKsvxData && finalKsvxData.racers.length > 0) {
    rawFinalGridRacers = finalKsvxData.racers.map((kr, idx) => {
      const existing = qualifiedEntrantByName.get(kr.name) || entrantByName.get(kr.name) || {};
      return {
        ...normalizeEntrantRecord({ ...existing, ...kr }, idx, locale, style),
        slot: idx + 1,
        originBadge: qualifiedByOrigin.get(kr.name),
        highlight: idx < 2,
      };
    });
  } else if (
    Array.isArray(explicitFinalHeat?.racers) &&
    explicitFinalHeat.racers.length > 0
  ) {
    rawFinalGridRacers = explicitFinalHeat.racers.map((fr, idx) => {
      const nm =
        typeof fr === "string"
          ? fr.trim()
          : String(fr?.name || fr?.teamId || fr?.team || "").trim();
      const existing = qualifiedEntrantByName.get(nm) || entrantByName.get(nm) || {};
      return {
        ...normalizeEntrantRecord(
          typeof fr === "string" ? { ...existing, name: nm } : { ...existing, ...fr },
          idx,
          locale,
          style
        ),
        slot: idx + 1,
        originBadge: fr?.originBadge || qualifiedByOrigin.get(nm),
        highlight: idx < 2,
      };
    });
  }

  const finalGridRacers = enrichRacersWithArenaAppearances(rawFinalGridRacers, {
    locale,
    trackId: finalTrack.id,
    replayId: finalKsvxData?.replayId || `grand-final-${finalTrack.id}`,
  });

  const finalResultsSource = finalKsvxData
    ? finalKsvxData.racers
    : Array.isArray(explicitFinalHeat?.results)
      ? explicitFinalHeat.results
      : Array.isArray(rawInput.finalResults)
        ? rawInput.finalResults
        : null;

  const finalStandings = buildFinisherRows(
    finalGridRacers,
    finalResultsSource,
    finalGridRacers.length,
    baseDir
  ).map((st) => ({
    ...st,
    originBadge: st.originBadge || qualifiedByOrigin.get(st.name),
  }));

  const finalIntroProps = {
    locale,
    event: eventInfo,
    track: finalTrack,
    stageCode: "GRAND FINAL",
    stageTitle: explicitFinalHeat?.label || finalTitleForLocale(locale),
    matchNumber: totalMatches,
    totalMatches,
    advanceRuleLabel:
      locale === "en"
        ? `${finalGridRacers.length} FINALISTS · CHAMPIONSHIP DECIDER`
        : locale === "ko"
          ? `최종 ${finalGridRacers.length}인 결승 · 챔피언 결정전`
          : `${finalGridRacers.length} 强会师总决赛 · 一战决出总冠军`,
    isFinal: true,
    racers: finalGridRacers,
    cta: baseOpener.cta,
    progressNodes: buildProgressNodes(groupCount, "FINAL"),
    audio: baseOpener.audio,
    video: baseOpener.video,
  };

  const finalMatchTag = String(totalMatches).padStart(2, "0");
  // In exhibition mode, Heat D's 8/8 full-portrait Advancement bracket lock already
  // showcases all 8 finalists at large scale, so skip the redundant Final Intro card.
  if (!isExhibition) {
    chapters.push({
      id: `${finalMatchTag}a-grand-final-intro`,
      kind: "remotion",
      compositionId: compIds.heatIntro,
      chapterTitle: `${finalTitleForLocale(locale)} · 晋级八强巅峰发车`,
      props: finalIntroProps,
    });
  }

  const finalVideoPath = resolveOptionalPath(
    explicitFinalHeat?.videoSrc || explicitFinalHeat?.mp4Path,
    baseDir
  );
  const finalKsvxPath =
    finalKsvxData?.filePath ||
    resolveOptionalPath(explicitFinalHeat?.ksvxPath, baseDir);
  if (finalVideoPath || (options.recordReplay && finalKsvxPath)) {
    chapters.push({
      id: `${finalMatchTag}b-grand-final-race`,
      kind: "race_video",
      chapterTitle: `${finalTitleForLocale(locale)} · 决战实录 (${finalTrack.name})`,
      videoPath: finalVideoPath || "",
      ...(finalKsvxPath ? { ksvxPath: finalKsvxPath } : {}),
    });
  }

  const podiumProps = {
    locale,
    event: eventInfo,
    track: finalTrack,
    totalEntrants,
    totalMatches,
    standings: finalStandings.map(({ _baseEntrant, _configDir, ...clean }) => clean),
    progressNodes: buildProgressNodes(groupCount + 1, ""),
    audio: baseOpener.audio,
    video: baseOpener.video,
  };

  chapters.push({
    id: `${finalMatchTag}c-grand-podium`,
    kind: "remotion",
    compositionId: compIds.podium,
    chapterTitle:
      locale === "en"
        ? "Grand Champion Coronation & Final Standings"
        : "总冠军加冕与终局荣誉榜",
    props: podiumProps,
  });
  if (includeOutro) {
    chapters.push({
      id: `${finalMatchTag}d-outro`,
      kind: "remotion",
      compositionId: compIds.outro,
      chapterTitle: outroChapterTitleForLocale(locale),
      props: buildBroadcastOutroProps(
        {
          ...baseOpener,
          outro: rawInput.outro,
        },
        {
          ...options,
          style,
          locale,
        }
      ),
    });
  }

  const posterFps = Math.max(24, Math.round(Number(baseOpener.video?.fps) || 60));
  return {
    schema:
      style === "arena"
        ? "rekart-arena-tournament-plan/v1"
        : "rekart-p5-tournament-plan/v1",
    style,
    posterCompositionId: isExhibition ? compIds.masterOpener : compIds.poster,
    posterFrame: isExhibition ? Math.round(2.0 * posterFps) : 0,
    structureMode,
    locale,
    totalEntrants,
    groupCount,
    finalistCount,
    totalMatches,
    trackIds: Array.from(distinctTrackIds),
    posterProps: isExhibition ? masterOpenerProps : posterProps,
    chapters,
  };
}

function findCompanionMp4(ksvxFilePath) {
  const dir = path.dirname(ksvxFilePath);
  const base = path.basename(ksvxFilePath);
  const stem = base.replace(/\.ksvx(\.gz)?$/i, "");
  const candidates = [
    `${stem}.mp4`,
    `${stem}-smart.mp4`,
    `${stem}_smart.mp4`,
    `${stem}-chase.mp4`,
    `${stem}_chase.mp4`,
  ];
  for (const c of candidates) {
    const abs = path.join(dir, c);
    if (fs.existsSync(abs)) return abs;
  }
  return "";
}

export function buildP5TournamentPlanFromKsvxFiles(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("buildP5TournamentPlanFromKsvxFiles: no .ksvx files provided");
  }

  const parsedItems = items.map((item) => {
    const ksvxPath =
      typeof item === "string" ? path.resolve(item) : path.resolve(item.ksvxPath);
    const videoSrc =
      typeof item === "object" && item.videoSrc
        ? path.resolve(item.videoSrc)
        : findCompanionMp4(ksvxPath);
    const parsed = extractRaceResultFromKsvx(ksvxPath);
    return {
      ksvxPath,
      videoSrc,
      baseName: path.basename(ksvxPath),
      parsed,
      teamSet: new Set(parsed.racers.map((r) => r.teamId || r.name)),
    };
  });

  parsedItems.sort((a, b) =>
    a.baseName.localeCompare(b.baseName, undefined, { numeric: true })
  );

  const globalUniqueTeams = new Set();
  parsedItems.forEach((p) => p.teamSet.forEach((t) => globalUniqueTeams.add(t)));

  // Unified direct path for <= 8 unique teams across 1..M `.ksvx` files (including 1-entrant 8-car self-play)
  if (parsedItems.length === 1 || globalUniqueTeams.size <= MAX_BATTLE_SLOTS) {
    let entrants;
    if (globalUniqueTeams.size === 1) {
      const soloTeam = Array.from(globalUniqueTeams)[0];
      const firstRacer = parsedItems[0].parsed.racers[0] || { name: soloTeam };
      entrants = [
        {
          ...firstRacer,
          name: soloTeam,
          teamId: soloTeam,
          originBadge: undefined,
        },
      ];
    } else {
      const seen = new Set();
      entrants = [];
      parsedItems.forEach((p) => {
        p.parsed.racers.forEach((r) => {
          const team = r.teamId || r.name;
          if (!team || seen.has(team)) return;
          seen.add(team);
          entrants.push({ ...r, name: team, teamId: team, originBadge: undefined });
        });
      });
    }

    return buildP5TournamentPlan(
      {
        replayId: parsedItems.length === 1 ? parsedItems[0].parsed.replayId : "",
        track: { id: parsedItems[0].parsed.trackId },
        ...(parsedItems[0].parsed.isSelfPlay
          ? { selfPlayCars: parsedItems[0].parsed.selfPlayCars }
          : {}),
        entrants,
        heats: parsedItems.map((p, idx) => ({
          isFinal: idx === parsedItems.length - 1,
          trackId: p.parsed.trackId,
          ksvxPath: p.ksvxPath,
          ...(p.videoSrc ? { videoSrc: p.videoSrc } : {}),
        })),
      },
      options
    );
  }

  let finalIdx = -1;
  let bestOverlapScore = -1;

  parsedItems.forEach((cand, idx) => {
    const otherTeams = new Set();
    parsedItems.forEach((other, oIdx) => {
      if (oIdx === idx) return;
      other.teamSet.forEach((t) => otherTeams.add(t));
    });
    let overlapCount = 0;
    cand.teamSet.forEach((t) => {
      if (otherTeams.has(t)) overlapCount += 1;
    });
    const overlapRatio = cand.teamSet.size > 0 ? overlapCount / cand.teamSet.size : 0;
    const nameHint = /(final|决|r2|round[_-]?2)/i.test(cand.baseName) ? 0.25 : 0;
    const score = overlapRatio + nameHint + idx * 0.001;
    if (overlapRatio >= 0.75 && score > bestOverlapScore) {
      bestOverlapScore = score;
      finalIdx = idx;
    }
  });

  if (finalIdx < 0) {
    finalIdx = parsedItems.findIndex((x) => /final|决/i.test(x.baseName));
    if (finalIdx < 0) finalIdx = parsedItems.length - 1;
  }

  const finalItem = parsedItems[finalIdx];
  const qualItems = parsedItems.filter((_, idx) => idx !== finalIdx);

  const entrants = [];
  const seenEntrants = new Set();
  const heats = qualItems.map((q) => {
    let overlapWithFinal = 0;
    q.parsed.racers.forEach((r) => {
      if (finalItem.teamSet.has(r.name)) overlapWithFinal += 1;
      if (!seenEntrants.has(r.name)) {
        seenEntrants.add(r.name);
        entrants.push(r);
      }
    });
    return {
      isFinal: false,
      trackId: q.parsed.trackId,
      advanceCount:
        overlapWithFinal > 0
          ? overlapWithFinal
          : Math.max(1, Math.floor(MAX_BATTLE_SLOTS / qualItems.length)),
      ksvxPath: q.ksvxPath,
      ...(q.videoSrc ? { videoSrc: q.videoSrc } : {}),
    };
  });

  heats.push({
    isFinal: true,
    trackId: finalItem.parsed.trackId,
    ksvxPath: finalItem.ksvxPath,
    ...(finalItem.videoSrc ? { videoSrc: finalItem.videoSrc } : {}),
  });

  return buildP5TournamentPlan(
    {
      track: { id: finalItem.parsed.trackId || qualItems[0].parsed.trackId },
      entrants,
      heats,
    },
    options
  );
}

export function buildP5TournamentPlanFromDirectory(dirPath, options = {}) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir)) {
    throw new Error(`Tournament replay directory not found: ${absDir}`);
  }
  const files = fs
    .readdirSync(absDir)
    .filter((f) => /\.ksvx(\.gz)?$/i.test(f))
    .map((f) => path.join(absDir, f));

  if (files.length === 0) {
    throw new Error(`No .ksvx or .ksvx.gz files found in directory: ${absDir}`);
  }
  return buildP5TournamentPlanFromKsvxFiles(files, {
    ...options,
    baseDir: absDir,
  });
}
