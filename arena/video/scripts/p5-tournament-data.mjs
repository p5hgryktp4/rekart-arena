/**
 * Adaptive Multi-Entrant Tournament Pipeline Data Builder (`2..32` Entrants).
 *
 * Single-Source-of-Truth (`H7`) alignment:
 *   - Uses `planEliminationHeats` & `MAX_BATTLE_SLOTS` directly from `arena/judge/matchmaker.mjs`:
 *       * `2..8` entrants  -> `single_final` (1 Final race: `P5RaceOpener` -> `[Race MP4]` -> `P5TournamentPodium`)
 *       * `9..16` entrants -> `two_round_2group` (Groups A & B -> Grand Final = 3 races)
 *       * `17..24` entrants -> `two_round_3group` (Groups A, B, C -> Grand Final = 4 races)
 *       * `25..32` entrants -> `two_round_4group` (Groups A, B, C, D -> Grand Final = 5 races)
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
  buildDefaultFormatRules,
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

function defaultTournamentTitle(totalEntrants, locale = "zh", { selfPlayCars = 0 } = {}) {
  if (totalEntrants === 1) {
    if (selfPlayCars > 1) {
      if (locale === "en") return "8-CAR SELF-PLAY";
      if (locale === "ko") return "8대 자가 대결";
      return "单人自博弈赛";
    }
    if (locale === "en") return "SOLO SHOWCASE";
    if (locale === "ko") return "단독 쇼케이스";
    return "单人对抗首秀";
  }
  if (totalEntrants <= MAX_BATTLE_SLOTS) {
    if (locale === "en") return `${totalEntrants}-CAR FINAL`;
    if (locale === "ko") return `${totalEntrants}인 결승전`;
    return `${totalEntrants}车总决赛`;
  }
  if (locale === "en") return `TOP ${totalEntrants} TOURNAMENT`;
  if (locale === "ko") return `${totalEntrants}강 토너먼트`;
  return `${totalEntrants}强淘汰赛`;
}

function defaultRoundLabel(
  totalEntrants,
  groupCount,
  finalistCount,
  locale = "zh",
  { selfPlayCars = 0 } = {}
) {
  if (totalEntrants === 1) {
    if (selfPlayCars > 1) {
      return locale === "en"
        ? `SOLO CONTENDER · P1–P${selfPlayCars} SELF-PLAY BATTLE`
        : locale === "ko"
          ? `단독 참가 · P1–P${selfPlayCars} 자가 대결`
          : `单人守擂 · P1–P${selfPlayCars} 克隆同场实测`;
    }
    return locale === "en"
      ? "SOLO CONTENDER · OFFICIAL BENCHMARK RUN"
      : locale === "ko"
        ? "단독 참가 · 공식 기준 주행"
        : "单人守擂 · 官方赛道基准实测";
  }
  if (totalEntrants <= MAX_BATTLE_SLOTS) {
    return locale === "en"
      ? `DIRECT GRAND FINAL · ${totalEntrants} CONTENDERS`
      : locale === "ko"
        ? `단판 결승전 · ${totalEntrants}인 출전`
        : `单场决胜 · ${totalEntrants} 强巅峰对决`;
  }
  return locale === "en"
    ? `${totalEntrants} ENTRANTS · ${groupCount} GROUPS → TOP ${finalistCount} FINAL`
    : locale === "ko"
      ? `${totalEntrants}강 · ${groupCount}개 조 예선 → ${finalistCount}인 결승`
      : `${totalEntrants} 强集结 · ${groupCount} 组初赛直通 ${finalistCount} 人总决赛`;
}

function buildAdaptiveTournamentRules({
  baseFormat,
  totalEntrants,
  groupCount,
  advanceCounts,
  finalistCount,
  totalMatches,
  locale = "zh",
}) {
  if (totalEntrants <= MAX_BATTLE_SLOTS) {
    return baseFormat;
  }
  const uniqueAdv = Array.from(new Set(advanceCounts));
  const advDescZh =
    uniqueAdv.length === 1
      ? `每组前 ${uniqueAdv[0]} 名直接晋级`
      : `各组前 ${advanceCounts.join("/")} 名晋级`;
  const advDescEn =
    uniqueAdv.length === 1
      ? `the top ${uniqueAdv[0]} per group advance`
      : `the top ${advanceCounts.join("/")} per group advance`;

  const rule01 =
    locale === "en"
      ? {
          code: "01",
          title: `${totalEntrants} Entrants · ${groupCount}-Group Knockout`,
          badge: `${totalMatches} MATCHES`,
          detail: `All contenders are snake-seeded evenly into ${groupCount} qualifier heats, and ${advDescEn} to the ${finalistCount}-car Grand Final.`,
          accent: "red",
        }
      : locale === "ko"
        ? {
            code: "01",
            title: `${totalEntrants}강 스네이크 ${groupCount}개 조 예선`,
            badge: `총 ${totalMatches}경기`,
            detail: `전체 참가자를 시드 순으로 ${groupCount}개 예선 조에 균등 배분하며, 상위 ${finalistCount}인이 결승전에 직행해 최종 우승자를 가립니다.`,
            accent: "red",
          }
        : {
            code: "01",
            title: `${totalEntrants} 强蛇形分 ${groupCount} 组淘汰`,
            badge: `共 ${totalMatches} 局决胜`,
            detail: `全部参赛选手按战力种子蛇形均分为 ${groupCount} 个初赛小组，${advDescZh} ${finalistCount} 人总决赛，最终一局决出总冠军。`,
            accent: "red",
          };

  const leadSummary =
    locale === "en"
      ? `${totalEntrants} contenders battle across ${groupCount} snake-seeded heats to claim ${finalistCount} Grand Final berths.`
      : locale === "ko"
        ? `${totalEntrants}명의 선수가 ${groupCount}개 조 예선을 거쳐 단 ${finalistCount}장의 결승 티켓을 놓고 승부를 펼칩니다.`
        : `${totalEntrants} 名参赛选手蛇形均分为 ${groupCount} 个初赛组，优胜者会师 ${finalistCount} 人总决赛，最终一战决出总冠军。`;

  return {
    ...baseFormat,
    leadSummary,
    boardBadge:
      locale === "en"
        ? `TOP ${totalEntrants} KNOCKOUT · ${groupCount} GROUPS → ${finalistCount} FINAL`
        : locale === "ko"
          ? `${totalEntrants}강 토너먼트 · ${groupCount}개 조 → ${finalistCount}인 결승`
          : `${totalEntrants} 强淘汰赛 · ${groupCount} 组初赛 → ${finalistCount} 人总决赛`,
    rules: [rule01, ...(baseFormat.rules || []).slice(1, 4)],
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
    const displayName = selfPlay.isSelfPlay
      ? `${selfPlay.primaryTeam} (P${slot})`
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

function pickChampionHeroRacer(standings, gridRacers) {
  const topStanding = Array.isArray(standings) && standings.length > 0 ? standings[0] : null;
  const racers = Array.isArray(gridRacers) ? gridRacers : [];
  if (!topStanding) return racers[0] || undefined;
  const matched =
    racers.find((r) => r.name === topStanding.name) ||
    racers.find((r) => r.slot === topStanding.slot) ||
    racers[0];
  if (!matched) return undefined;
  return {
    ...matched,
    ...(topStanding.rigImageSrc ? { rigImageSrc: topStanding.rigImageSrc } : {}),
    ...(topStanding.driverId ? { driverId: topStanding.driverId } : {}),
    ...(topStanding.driverName ? { driverName: topStanding.driverName } : {}),
    ...(topStanding.officialColorId ? { officialColorId: topStanding.officialColorId } : {}),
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

  const isSingleFinal =
    (totalEntrants === 1 && rawHeats.length <= 1) ||
    (totalEntrants <= MAX_BATTLE_SLOTS &&
      rawHeats.filter((h) => !h.isFinal).length <= 1 &&
      rawHeats.length <= 1);

  const distinctTrackIds = new Set([baseOpener.track.id]);

  if (isSingleFinal) {
    const singleHeat = rawHeats[0] || {};
    const ksvxData = preloadedKsvxByHeatIdx.get(0) || null;
    const finalTrackId =
      options.track ||
      singleHeat.trackId ||
      singleHeat.track?.id ||
      ksvxData?.trackId ||
      baseOpener.track.id;
    const finalTrack = resolveTrackMetadata(finalTrackId, locale, style);
    distinctTrackIds.add(finalTrack.id);

    const selfPlayCars =
      totalEntrants === 1
        ? ksvxData?.isSelfPlay
          ? ksvxData.selfPlayCars
          : Number.isFinite(Number(options.selfPlayCars ?? rawInput.selfPlayCars)) &&
              Number(options.selfPlayCars ?? rawInput.selfPlayCars) > 1
            ? Math.trunc(Number(options.selfPlayCars ?? rawInput.selfPlayCars))
            : 0
        : 0;

    const selfPlayBadge =
      selfPlayCars > 1
        ? locale === "en"
          ? `P1–P${selfPlayCars} ${selfPlayCars}-CAR SELF-PLAY`
          : locale === "ko"
            ? `P1–P${selfPlayCars} ${selfPlayCars}대 자가 대결`
            : `P1–P${selfPlayCars} 八车同场自博弈`
        : undefined;

    const gridSource =
      selfPlayCars > 1 && ksvxData?.racers?.length > 1
        ? ksvxData.racers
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
        : entrants.map((e, idx) => ({
            ...e,
            slot: idx + 1,
            ...(selfPlayBadge ? { originBadge: selfPlayBadge } : {}),
            highlight: idx === 0,
          }));

    const gridRacers = enrichRacersWithArenaAppearances(gridSource, {
      locale,
      trackId: finalTrack.id,
      replayId: ksvxData?.replayId || rawInput.replayId || "",
    });

    const finalResultsSource = ksvxData
      ? ksvxData.racers
      : Array.isArray(singleHeat.results)
        ? singleHeat.results
        : Array.isArray(rawInput.results)
          ? rawInput.results
          : null;

    const standings = buildFinisherRows(
      gridRacers,
      finalResultsSource,
      selfPlayCars > 1 ? selfPlayCars : gridRacers.length,
      baseDir
    );

    const hasCustomFormat =
      rawInput.format &&
      Array.isArray(rawInput.format.rules) &&
      rawInput.format.rules.length > 0;
    const singleFormat =
      totalEntrants === 1 && !hasCustomFormat
        ? buildDefaultFormatRules(
            selfPlayCars > 1 ? "self_play_battle" : "solo_battle",
            locale
          )
        : baseOpener.format;

    const eventInfo = {
      ...baseOpener.event,
      title:
        options.title ||
        rawInput?.event?.title ||
        defaultTournamentTitle(totalEntrants, locale, { selfPlayCars }),
      roundLabel:
        options.round ||
        rawInput?.event?.roundLabel ||
        defaultRoundLabel(totalEntrants, 1, totalEntrants, locale, { selfPlayCars }),
    };

    const openerProps = {
      ...baseOpener,
      locale,
      event: eventInfo,
      track: finalTrack,
      format: singleFormat,
      racers: gridRacers,
      totalEntrants,
      ...(selfPlayCars > 1 ? { selfPlayCars } : {}),
    };

    const raceVideoPath = resolveOptionalPath(
      options.raceVideoPath || singleHeat.videoSrc || singleHeat.mp4Path || rawInput.videoSrc,
      baseDir
    );
    const singleKsvxPath =
      ksvxData?.filePath ||
      resolveOptionalPath(singleHeat.ksvxPath || rawInput.ksvxPath, baseDir);

    const podiumProps = {
      locale,
      event: eventInfo,
      track: finalTrack,
      totalEntrants,
      totalMatches: 1,
      ...(selfPlayCars > 1 ? { selfPlayCars } : {}),
      standings: standings.map(({ _baseEntrant, _configDir, ...clean }) => clean),
      progressNodes: [{ id: "FINAL", shortLabel: finalTitleForLocale(locale), status: "done" }],
      audio: baseOpener.audio,
      video: baseOpener.video,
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
    if (raceVideoPath || (options.recordReplay && singleKsvxPath)) {
      chapters.push({
        id: "02-final-race",
        kind: "race_video",
        chapterTitle:
          locale === "en"
            ? `${finalTrack.name} · Final Race`
            : `正赛实录 · ${finalTrack.name}`,
        videoPath: raceVideoPath || "",
        ...(singleKsvxPath ? { ksvxPath: singleKsvxPath } : {}),
      });
    }
    chapters.push({
      id: "03-podium",
      kind: "remotion",
      compositionId: compIds.podium,
      chapterTitle:
        totalEntrants === 1
          ? locale === "en"
            ? selfPlayCars > 1
              ? "8-Car Self-Play Results"
              : "Solo Benchmark Results"
            : selfPlayCars > 1
              ? "单人 8 车自博弈完赛战报"
              : "单人守擂完赛战报"
          : locale === "en"
            ? "Champion & Final Standings"
            : "总冠军加冕与完赛总榜",
      props: podiumProps,
    });
    if (includeOutro) {
      chapters.push({
        id: "04-outro",
        kind: "remotion",
        compositionId: compIds.outro,
        chapterTitle: outroChapterTitleForLocale(locale),
        props: buildBroadcastOutroProps(
          {
            ...openerProps,
            outro: rawInput.outro,
          },
          {
            ...options,
            style,
            locale,
            heroRacer: pickChampionHeroRacer(standings, gridRacers),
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
      structureMode: "single_final",
      locale,
      totalEntrants,
      groupCount: 1,
      finalistCount: totalEntrants,
      totalMatches: 1,
      trackIds: Array.from(distinctTrackIds),
      posterProps: openerProps,
      chapters,
    };
  }

  // Multi-Track Solo / Self-Play Series (`totalEntrants === 1` across `rawHeats.length >= 2` tracks)
  if (totalEntrants === 1 && rawHeats.length >= 2) {
    const firstKsvx = preloadedKsvxByHeatIdx.get(0) || null;
    const selfPlayCars = firstKsvx?.isSelfPlay ? firstKsvx.selfPlayCars : 0;
    const soloFormat = buildDefaultFormatRules(
      selfPlayCars > 1 ? "self_play_battle" : "solo_battle",
      locale
    );
    const totalMatches = rawHeats.length;
    const eventInfo = {
      ...baseOpener.event,
      title:
        options.title ||
        rawInput?.event?.title ||
        defaultTournamentTitle(1, locale, { selfPlayCars }),
      roundLabel:
        options.round ||
        rawInput?.event?.roundLabel ||
        defaultRoundLabel(1, 1, 1, locale, { selfPlayCars }),
    };
    const selfPlayBadge =
      selfPlayCars > 1
        ? locale === "en"
          ? `P1–P${selfPlayCars} ${selfPlayCars}-CAR SELF-PLAY`
          : locale === "ko"
            ? `P1–P${selfPlayCars} ${selfPlayCars}대 자가 대결`
            : `P1–P${selfPlayCars} 八车同场自博弈`
        : undefined;

    const soloTracks = rawHeats.map((h, hIdx) => {
      const kd = preloadedKsvxByHeatIdx.get(hIdx) || null;
      const tid = options.track || h.trackId || h.track?.id || kd?.trackId || baseOpener.track.id;
      const tr = resolveTrackMetadata(tid, locale, style);
      distinctTrackIds.add(tr.id);
      return tr;
    });

    const expandSoloHeatRacers = (kd) =>
      kd?.isSelfPlay && Array.isArray(kd.racers) && kd.racers.length > 1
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
        : [{ ...entrants[0], slot: 1, ...(selfPlayBadge ? { originBadge: selfPlayBadge } : {}), highlight: true }];

    const heroRacers = enrichRacersWithArenaAppearances(
      expandSoloHeatRacers(firstKsvx),
      { locale, trackId: soloTracks[0].id, replayId: firstKsvx?.replayId || "" }
    );
    const openerProps = {
      ...baseOpener,
      locale,
      event: eventInfo,
      track: soloTracks[0],
      format: soloFormat,
      racers: heroRacers,
      totalEntrants: 1,
      ...(selfPlayCars > 1 ? { selfPlayCars } : {}),
    };

    const chapters = [
      {
        id: "00-opener",
        kind: "remotion",
        compositionId: compIds.opener,
        chapterTitle: locale === "en" ? "Solo Battle Opener" : "单人自博弈赛制与主角亮相",
        props: openerProps,
      },
    ];

    let lastStandings = [];
    rawHeats.forEach((h, hIdx) => {
      const kd = preloadedKsvxByHeatIdx.get(hIdx) || null;
      const tr = soloTracks[hIdx];
      const matchNo = hIdx + 1;
      const heatRacers = enrichRacersWithArenaAppearances(
        expandSoloHeatRacers(kd),
        { locale, trackId: tr.id, replayId: kd?.replayId || `solo-${hIdx}` }
      );
      if (hIdx > 0) {
        chapters.push({
          id: `${String(matchNo).padStart(2, "0")}a-track-${hIdx + 1}-intro`,
          kind: "remotion",
          compositionId: compIds.heatIntro,
          chapterTitle: `第 ${matchNo} 局 · ${tr.name}`,
          props: {
            locale,
            event: eventInfo,
            track: tr,
            stageCode: `MATCH ${matchNo}`,
            stageTitle: `第 ${matchNo} 局`,
            matchNumber: matchNo,
            totalMatches,
            advanceRuleLabel:
              selfPlayCars > 1 ? `P1–P${selfPlayCars} 八车同场自博弈` : "单人守擂基准实测",
            isFinal: hIdx === rawHeats.length - 1,
            racers: heatRacers,
            cta: baseOpener.cta,
            progressNodes: soloTracks.map((st, sIdx) => ({
              id: `M${sIdx + 1}`,
              shortLabel: `第${sIdx + 1}局`,
              status: sIdx < hIdx ? "done" : sIdx === hIdx ? "active" : "upcoming",
            })),
            audio: baseOpener.audio,
            video: baseOpener.video,
          },
        });
      }
      const vp = resolveOptionalPath(h.videoSrc || h.mp4Path, baseDir);
      const kp = kd?.filePath || resolveOptionalPath(h.ksvxPath, baseDir);
      if (vp || (options.recordReplay && kp)) {
        chapters.push({
          id: `${String(matchNo).padStart(2, "0")}b-track-${hIdx + 1}-race`,
          kind: "race_video",
          chapterTitle: `第 ${matchNo} 局实录 · ${tr.name}`,
          videoPath: vp || "",
          ...(kp ? { ksvxPath: kp } : {}),
        });
      }
      lastStandings = buildFinisherRows(
        heatRacers,
        kd ? kd.racers : Array.isArray(h.results) ? h.results : null,
        selfPlayCars > 1 ? selfPlayCars : 1,
        baseDir
      );
    });

    const lastTrack = soloTracks[soloTracks.length - 1];
    chapters.push({
      id: `${String(totalMatches).padStart(2, "0")}c-podium`,
      kind: "remotion",
      compositionId: compIds.podium,
      chapterTitle: locale === "en" ? "Final Standings" : "完赛战报与成绩总榜",
      props: {
        locale,
        event: eventInfo,
        track: lastTrack,
        totalEntrants: 1,
        totalMatches,
        ...(selfPlayCars > 1 ? { selfPlayCars } : {}),
        standings: lastStandings.map(({ _baseEntrant, _configDir, ...clean }) => clean),
        progressNodes: soloTracks.map((_, sIdx) => ({
          id: `M${sIdx + 1}`,
          shortLabel: `第${sIdx + 1}局`,
          status: "done",
        })),
        audio: baseOpener.audio,
        video: baseOpener.video,
      },
    });
    if (includeOutro) {
      chapters.push({
        id: `${String(totalMatches).padStart(2, "0")}d-outro`,
        kind: "remotion",
        compositionId: compIds.outro,
        chapterTitle: outroChapterTitleForLocale(locale),
        props: buildBroadcastOutroProps(
          {
            ...openerProps,
            track: lastTrack,
            outro: rawInput.outro,
          },
          {
            ...options,
            style,
            locale,
            heroRacer: pickChampionHeroRacer(lastStandings, heroRacers),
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
      structureMode: "solo_series",
      locale,
      totalEntrants: 1,
      groupCount: 1,
      finalistCount: 1,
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

  const eventInfo = {
    ...baseOpener.event,
    title:
      options.title ||
      rawInput?.event?.title ||
      defaultTournamentTitle(totalEntrants, locale),
    roundLabel:
      options.round ||
      rawInput?.event?.roundLabel ||
      defaultRoundLabel(totalEntrants, groupCount, finalistCount, locale),
  };

  const adaptiveFormat = buildAdaptiveTournamentRules({
    baseFormat: baseOpener.format,
    totalEntrants,
    groupCount,
    advanceCounts,
    finalistCount,
    totalMatches,
    locale,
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
      stepLabel: e.stepLabel,
      statPrimary: e.statPrimary,
    })),
  }));

  const allEntrantRatings = entrants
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
      ...(g.avgRating !== undefined ? { avgRating: g.avgRating } : {}),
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
    tournamentGroups: initialGroupsSummary.map((g) => ({
      groupCode: g.groupCode,
      groupTitle: g.groupTitle,
      advanceCount: g.advanceCount,
      members: g.members.map((m) => ({
        seed: m.seed,
        name: m.name,
        kart: m.kart,
      })),
    })),
  };

  const masterOpenerProps = {
    locale,
    event: eventInfo,
    track: baseOpener.track,
    format: adaptiveFormat,
    totalEntrants,
    totalMatches,
    finalistCount,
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
      chapterTitle:
        locale === "en"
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
  chapters.push({
    id: `${finalMatchTag}a-grand-final-intro`,
    kind: "remotion",
    compositionId: compIds.heatIntro,
    chapterTitle: `${finalTitleForLocale(locale)} · 晋级八强巅峰发车`,
    props: finalIntroProps,
  });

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
          locale,
          event: eventInfo,
          track: finalTrack,
          racers: finalGridRacers,
          outro: rawInput.outro,
        },
        {
          ...options,
          style,
          locale,
          heroRacer: pickChampionHeroRacer(finalStandings, finalGridRacers),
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
    structureMode,
    locale,
    totalEntrants,
    groupCount,
    finalistCount,
    totalMatches,
    trackIds: Array.from(distinctTrackIds),
    posterProps,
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

  if (parsedItems.length === 1) {
    const single = parsedItems[0];
    const singleEntrants = single.parsed.isSelfPlay
      ? [
          {
            ...single.parsed.racers[0],
            name: single.parsed.primaryTeam,
            teamId: single.parsed.primaryTeam,
            originBadge: undefined,
          },
        ]
      : single.parsed.racers;
    return buildP5TournamentPlan(
      {
        replayId: single.parsed.replayId,
        track: { id: single.parsed.trackId },
        ...(single.parsed.isSelfPlay
          ? { selfPlayCars: single.parsed.selfPlayCars }
          : {}),
        entrants: singleEntrants,
        heats: [
          {
            isFinal: true,
            trackId: single.parsed.trackId,
            ksvxPath: single.ksvxPath,
            ...(single.videoSrc ? { videoSrc: single.videoSrc } : {}),
          },
        ],
      },
      options
    );
  }

  if (globalUniqueTeams.size === 1) {
    const soloTeam = Array.from(globalUniqueTeams)[0];
    const firstRacer = parsedItems[0].parsed.racers[0] || { name: soloTeam };
    return buildP5TournamentPlan(
      {
        track: { id: parsedItems[0].parsed.trackId },
        ...(parsedItems[0].parsed.isSelfPlay
          ? { selfPlayCars: parsedItems[0].parsed.selfPlayCars }
          : {}),
        entrants: [
          {
            ...firstRacer,
            name: soloTeam,
            teamId: soloTeam,
            originBadge: undefined,
          },
        ],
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
