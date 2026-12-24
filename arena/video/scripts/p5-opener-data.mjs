/**
 * Programmatic Data Bridge & `.ksvx` Replay Extractor for Persona 5 & Official Arena Race Opener.
 *
 * Allows generating complete `P5RaceOpenerProps` from:
 *   1. Partial or custom user JSON config (`buildP5OpenerProps`)
 *   2. Any `.ksvx` / `.ksvx.gz` match replay file (`buildP5OpenerPropsFromKsvx`)
 *   3. Built-in presets (`battle-8car`, `star-invitational`, `time-trial`)
 *
 * Single-Source-of-Truth (`H7`) auto-enrichment:
 *   - Track names, themes, difficulty stars & laps from `arena/byoa/track-pools.json`
 *   - Kart Chinese display names (`<中文名> (<kartId>)`) from `arena/portal/kart-names.json`
 *   - Deterministic 3D character & official paint assignment (`applyArenaAppearancesToKsvxDoc`)
 *   - Official 6-tier colors (`王者`..`青铜`) from `arena/portal/i18n.js`
 *   - Physics timing & pool constants from `arena/portal/portal-data.js` (`zh` / `en` / `ko`)
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { isKsvxBinary, parseKsvxBytes } from "../../../WebClient/public/play/ksvx-bin.js";
import {
  ARENA_PHYSICS_STEP_HZ,
  ARENA_PHYSICS_STEP_MS,
  MAX_ACTIVE_BATTLE_POOL,
  STAR_INVITATIONAL_DELAY_DAYS,
} from "../../portal/portal-data.js";
import { getLocaleBundle, normalizeLocale } from "../../portal/i18n.js";
import {
  enrichRacersWithArenaAppearances,
  resolveKsvxDocAppearances,
} from "./generate-kart-driver-renders.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const TRACK_POOLS_PATH = path.join(REPO_ROOT, "arena", "byoa", "track-pools.json");
const KART_NAMES_PATH = path.join(REPO_ROOT, "arena", "portal", "kart-names.json");

let cachedTrackCatalog = null;
function loadTrackCatalog() {
  if (cachedTrackCatalog) return cachedTrackCatalog;
  if (!fs.existsSync(TRACK_POOLS_PATH)) {
    cachedTrackCatalog = { byId: new Map(), themes: {} };
    return cachedTrackCatalog;
  }
  const raw = JSON.parse(fs.readFileSync(TRACK_POOLS_PATH, "utf8"));
  const byId = new Map();
  const pools = [
    raw.allNormalRaceTracks?.details,
    raw.classicRandomPool?.details,
    raw.hardRandomPool?.details,
    raw.popularPool?.details,
    raw.singleTrack ? [raw.singleTrack] : null,
  ];
  for (const list of pools) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && item.id && !byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
  }
  cachedTrackCatalog = { byId, themes: raw.themes || {} };
  return cachedTrackCatalog;
}

function compactKey(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

let cachedKartCatalog = null;
function loadKartCatalog() {
  if (cachedKartCatalog) return cachedKartCatalog;
  if (!fs.existsSync(KART_NAMES_PATH)) {
    cachedKartCatalog = {
      byId: new Map(),
      byAlias: new Map(),
      excluded: new Set(),
    };
    return cachedKartCatalog;
  }
  const raw = JSON.parse(fs.readFileSync(KART_NAMES_PATH, "utf8"));
  const excluded = new Set(
    Array.isArray(raw.excludedThirdPartyIds)
      ? raw.excludedThirdPartyIds.map((x) => String(x).trim().toLowerCase())
      : []
  );
  const byId = new Map();
  const byAlias = new Map();
  const namesObj = raw.names || {};
  for (const [rawId, val] of Object.entries(namesObj)) {
    const id = String(rawId).trim().toLowerCase();
    if (!id || !val || typeof val !== "object") continue;
    const entry = {
      id,
      zh: typeof val.zh === "string" ? val.zh.trim() : "",
      en: typeof val.en === "string" ? val.en.trim() : "",
    };
    byId.set(id, entry);
    byAlias.set(compactKey(id), entry);
    if (entry.en && !byAlias.has(compactKey(entry.en))) {
      byAlias.set(compactKey(entry.en), entry);
    }
    if (entry.zh && !byAlias.has(compactKey(entry.zh))) {
      byAlias.set(compactKey(entry.zh), entry);
    }
  }
  cachedKartCatalog = { byId, byAlias, excluded };
  return cachedKartCatalog;
}

/**
 * Format kart display label as `<中文名> (<kartId>)` using `arena/portal/kart-names.json` (`H7`).
 * Falls back to raw ID if third-party excluded or unmapped.
 */
export function formatKartDisplayName(kartInput, explicitKartId = "") {
  const catalog = loadKartCatalog();
  const rawStr = String(explicitKartId || kartInput || "").trim();
  if (!rawStr) return "demo_kart";

  const parenMatch = rawStr.match(/^(.+?)\s*\(([a-zA-Z0-9_.-]+)\)$/);
  const candidateId = parenMatch ? parenMatch[2].trim().toLowerCase() : rawStr.toLowerCase();

  if (catalog.excluded.has(candidateId)) {
    return candidateId;
  }

  const entry =
    catalog.byId.get(candidateId) ||
    catalog.byAlias.get(compactKey(candidateId)) ||
    null;

  if (entry) {
    if (catalog.excluded.has(entry.id)) {
      return entry.id;
    }
    const hasDistinctZh =
      Boolean(entry.zh) &&
      entry.zh.toLowerCase() !== entry.id.toLowerCase() &&
      compactKey(entry.zh) !== compactKey(entry.id);
    if (hasDistinctZh) {
      return `${entry.zh} (${entry.id})`;
    }
    return entry.id;
  }

  if (parenMatch) {
    return `${parenMatch[1].trim()} (${parenMatch[2].trim()})`;
  }
  return rawStr;
}

export function resolveCanonicalKartId(kartInput, explicitKartId = "") {
  const catalog = loadKartCatalog();
  const rawStr = String(explicitKartId || kartInput || "").trim();
  if (!rawStr) return "";
  const parenMatch = rawStr.match(/^(.+?)\s*\(([a-zA-Z0-9_.-]+)\)$/);
  const candidateId = parenMatch ? parenMatch[2].trim().toLowerCase() : rawStr.toLowerCase();
  const entry =
    catalog.byId.get(candidateId) ||
    catalog.byAlias.get(compactKey(candidateId)) ||
    null;
  return entry ? entry.id : candidateId;
}

const WEEKDAYS_EN = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

export function formatStopwatchMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "--:--.---";
  const totalMs = Math.round(n);
  const mins = Math.floor(totalMs / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const rem = totalMs % 1000;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(rem).padStart(3, "0")}`;
}

export function resolveTrackMetadata(trackInput = {}, locale = "zh", style = "p5") {
  const loc = normalizeLocale(locale) || "zh";
  const isArena = String(style || "p5").trim().toLowerCase() === "arena";
  const catalog = loadTrackCatalog();
  const id = String(
    typeof trackInput === "string" ? trackInput : trackInput?.id || "village_R01"
  ).trim() || "village_R01";
  const found = catalog.byId.get(id) || null;
  const obj = typeof trackInput === "object" && trackInput ? trackInput : {};

  const localizedName =
    obj.name ||
    (found && found.names && found.names[loc]) ||
    (found && found.display) ||
    id;

  const enName =
    obj.subName ||
    (found && found.names && (loc === "en" ? found.names.zh : found.names.en)) ||
    id.toUpperCase();

  const themeKey = obj.theme || (found && found.theme) || "";
  const themeEntry = catalog.themes[themeKey];
  const resolvedTheme =
    obj.theme && !themeEntry
      ? String(obj.theme)
      : themeEntry
        ? `${themeEntry[loc] || themeKey} · SPEED CIRCUIT`
        : "OFFICIAL PURE-PHYSICS CIRCUIT";

  const defaultMinimap = isArena ? `minimaps/arena/${id}.svg` : `minimaps/${id}.svg`;
  const explicitMinimap = obj.minimapSrc ? String(obj.minimapSrc) : "";
  const minimapSrc =
    isArena && explicitMinimap === `minimaps/${id}.svg`
      ? defaultMinimap
      : explicitMinimap || defaultMinimap;

  return {
    id,
    name: String(localizedName),
    subName: String(enName).toUpperCase(),
    theme: resolvedTheme,
    difficulty: Math.max(1, Math.min(6, Number(obj.difficulty || found?.difficulty || 3))),
    laps: Math.max(1, Math.round(Number(obj.laps || found?.laps || 2))),
    physicsHz: Number(obj.physicsHz) || ARENA_PHYSICS_STEP_HZ,
    minimapSrc,
  };
}

/**
 * Extract canonical team name from a `.ksvx` car entry (stripping `_c1.._c8` clone suffixes
 * when `car.team` is absent) and detect 1-entrant multi-car self-play `.ksvx` files
 * (`battle-runner-cli.mjs` `isSelfPlay = activeTeamEntries.length === 1`).
 */
export function resolveCanonicalCarTeamName(car, fallbackSlot = 1) {
  const explicitTeam = String(car?.team || "").trim();
  if (explicitTeam) return explicitTeam;
  const rawLabel = String(car?.label || car?.racerId || `Contender_${fallbackSlot}`).trim();
  const cloneMatch = rawLabel.match(/^(.+)_c([1-8])$/i);
  return cloneMatch && cloneMatch[1].trim() ? cloneMatch[1].trim() : rawLabel;
}

export function detectSelfPlayKsvxCars(cars) {
  const list = Array.isArray(cars) ? cars : [];
  if (list.length <= 1) {
    return {
      isSelfPlay: false,
      primaryTeam: list.length === 1 ? resolveCanonicalCarTeamName(list[0], 1) : "",
      cloneCount: list.length,
    };
  }
  const teamNames = list
    .map((c, idx) => resolveCanonicalCarTeamName(c, idx + 1))
    .filter(Boolean);
  const uniqueLower = new Set(teamNames.map((t) => t.toLowerCase()));
  const isSelfPlay = uniqueLower.size === 1 && teamNames.length === list.length;
  return {
    isSelfPlay,
    primaryTeam: isSelfPlay ? teamNames[0] : "",
    cloneCount: isSelfPlay ? list.length : 0,
  };
}

export function isBattleModeKind(mode = "battle") {
  const kind = String(mode || "battle").trim().toLowerCase();
  if (
    kind === "tt" ||
    kind === "time_trial" ||
    kind.endsWith("_tt") ||
    kind === "star_invitational" ||
    kind === "human_vs_ai" ||
    kind === "duel"
  ) {
    return false;
  }
  return true;
}

/**
 * Fixed canonical main headline for all Battle / Top-32 Tournament broadcasts (`H7`),
 * regardless of how many teams (`1..32`) are currently active in the pool.
 */
export function buildDefaultBattleTitle(locale = "zh") {
  const loc = normalizeLocale(locale) || "zh";
  if (loc === "en") return `TOP ${MAX_ACTIVE_BATTLE_POOL} TOURNAMENT`;
  if (loc === "ko") return `${MAX_ACTIVE_BATTLE_POOL}강 토너먼트`;
  return `${MAX_ACTIVE_BATTLE_POOL}强淘汰赛`;
}

/**
 * Concise dynamic subtitle (`event.titleSub`) rendered directly below `32强淘汰赛`
 * to reflect the real-time participant count & match structure without forking the main title.
 */
export function buildDynamicBattleSubtitle(context = {}, locale = "zh") {
  const loc = normalizeLocale(locale) || "zh";
  const totalEntrants = Math.max(1, Math.trunc(Number(context.totalEntrants) || 8));
  const selfPlayCars =
    Number.isFinite(Number(context.selfPlayCars)) && Number(context.selfPlayCars) > 1
      ? Math.trunc(Number(context.selfPlayCars))
      : 0;
  const groupCount = Math.max(1, Math.trunc(Number(context.groupCount) || 1));
  const finalistCount = Math.max(
    1,
    Math.trunc(Number(context.finalistCount) || Math.min(8, totalEntrants))
  );
  const totalMatches = Math.max(1, Math.trunc(Number(context.totalMatches) || 1));

  if (totalEntrants === 1) {
    if (selfPlayCars > 1) {
      if (loc === "en") {
        return `1 Team in Pool · P1–P${selfPlayCars} ${selfPlayCars}-Car Self-Play`;
      }
      if (loc === "ko") {
        return `현재 1개 팀 참가 · P1–P${selfPlayCars} ${selfPlayCars}대 복제 실전 주행`;
      }
      const carsWord = selfPlayCars === 8 ? "八" : String(selfPlayCars);
      return `当前 1 支车队在池 · P1–P${selfPlayCars} ${carsWord}车克隆同场实战`;
    }
    if (loc === "en") return "1 Team in Pool · Solo Circuit Benchmark";
    if (loc === "ko") return "현재 1개 팀 참가 · 단독 기준 주행";
    return "当前 1 支车队在池 · 单车赛道基准实测";
  }

  if (groupCount <= 1) {
    if (totalMatches > 1) {
      if (loc === "en") return `${totalEntrants} Teams on Grid · ${totalMatches}-Match Series`;
      if (loc === "ko") return `${totalEntrants}개 팀 동시 출전 · ${totalMatches}라운드 연속 대결`;
      return `本场 ${totalEntrants} 支车队同场竞速 · 共 ${totalMatches} 局连战`;
    }
    if (loc === "en") return `${totalEntrants} Teams on Grid · Single-Match Decider`;
    if (loc === "ko") return `${totalEntrants}개 팀 동시 출전 · 단판 승부`;
    return `本场 ${totalEntrants} 支车队同场竞速 · 单局决胜`;
  }

  if (totalEntrants >= MAX_ACTIVE_BATTLE_POOL) {
    if (loc === "en") {
      return `Full ${totalEntrants}-Team Field · ${groupCount} Heats → ${finalistCount}-Car Grand Final`;
    }
    if (loc === "ko") {
      return `${totalEntrants}강 풀 시드 집결 · ${groupCount}개 조 예선 → ${finalistCount}인 결승`;
    }
    return `${totalEntrants} 强满席集结 · ${groupCount} 组初赛决出 ${finalistCount} 强总决赛`;
  }

  if (loc === "en") {
    return `${totalEntrants} Teams Entered · ${groupCount} Heats → ${finalistCount}-Car Grand Final`;
  }
  if (loc === "ko") {
    return `${totalEntrants}개 팀 출전 · ${groupCount}개 조 예선 → ${finalistCount}인 결승`;
  }
  return `当前 ${totalEntrants} 支车队集结 · ${groupCount} 组初赛决出 ${finalistCount} 强总决赛`;
}

/**
 * Build localized format rules for Battle / Top-32 Tournament (single unified 4-card template
 * across `1..32` entrants), Time Trial, or Human-vs-AI Star Invitational.
 * Chinese copy uses complete, natural, fluent prose sentences without choppy `" · "` fragments.
 */
export function buildDefaultFormatRules(mode = "battle", locale = "zh", context = {}) {
  const loc = normalizeLocale(locale) || "zh";
  const kind = String(mode || "battle").toLowerCase();

  if (kind === "star_invitational" || kind === "human_vs_ai" || kind === "duel") {
    if (loc === "en") {
      return {
        heading: "SHOWDOWN RULES",
        subheading: "HUMAN VS AI · LIVE MATCH",
        leadSummary:
          "Human drivers face top real-time closed-loop AI models head-to-head on the exact same circuit and 7-key controls.",
        boardBadge: "CELEBRITY INVITATIONAL · LIVE",
        footerTicker: `REKART ARENA ★ SAME 7-KEY CONTROLS ★ ${ARENA_PHYSICS_STEP_MS}MS (${ARENA_PHYSICS_STEP_HZ}HZ) PHYSICS ★ HUMAN PROS VS TOP AI TIERS ★ ZERO TAS`,
        rules: [
          {
            code: "01",
            title: "Live Human vs AI Showdown",
            badge: "REAL-TIME",
            detail:
              "Human drivers race head-to-head against top closed-loop AI models across human-level to superhuman decision tiers.",
            accent: "red",
          },
          {
            code: "02",
            title: "Identical 7-Key Action Space",
            badge: "7 KEYS",
            detail:
              "Humans read the 3D screen while AI reads live physics state, and both operate the exact same seven driving keys.",
            accent: "yellow",
          },
          {
            code: "03",
            title: `${ARENA_PHYSICS_STEP_MS}ms Deterministic Physics`,
            badge: `${ARENA_PHYSICS_STEP_HZ}Hz CORE`,
            detail:
              "Full multi-kart body collision, slipstream draft, drift boost charging, and Nitro Exceed systems remain active throughout.",
            accent: "white",
          },
          {
            code: "04",
            title: "Strict Real-Time Latency Gate",
            badge: "P99 <= 5ms",
            detail:
              "Pre-scripted TAS inputs are barred; every AI runs isolated inside an offline sandbox within a 5ms per-step budget.",
            accent: "cyan",
          },
        ],
      };
    }
    return {
      heading: loc === "ko" ? "대결 규칙" : "对决法则",
      subheading: "HUMAN VS AI · SHOWDOWN",
      leadSummary:
        loc === "ko"
          ? "인간 드라이버와 각 등급 최강 실시간 AI가 동일한 트랙과 조작 조건에서 정면 승부를 펼칩니다."
          : "人类车手与各级别顶尖实时 AI 同场竞速，在同一物理与按键规则下展开正面对决。",
      boardBadge: loc === "ko" ? "스타 인비테이셔널 · 인간 vs AI" : "明星邀请赛 · 人机正面较量",
      footerTicker: `REKART ARENA ★ SAME 7-KEY CONTROLS ★ ${ARENA_PHYSICS_STEP_MS}MS (${ARENA_PHYSICS_STEP_HZ}HZ) LOCKSTEP ★ HUMAN PRO VS SUPERHUMAN AI ★ ZERO TAS`,
      rules: [
        {
          code: "01",
          title: loc === "ko" ? "인간 vs 최강 AI 실시간 대결" : "人类车手对阵顶尖 AI",
          badge: loc === "ko" ? "실시간 대결" : "人机同场竞技",
          detail:
            loc === "ko"
              ? "인간 선수가 직접 출전하여 8ms부터 32ms까지 각 결정 주기의 최강 실시간 AI와 동시에 출발합니다."
              : "人类车手亲自上阵，与 8 毫秒至 32 毫秒不同决策周期的最强实时 AI 同场发车竞速。",
          accent: "red",
        },
        {
          code: "02",
          title: loc === "ko" ? "완전히 동일한 7키 조작" : "同一赛道与同一套七键",
          badge: loc === "ko" ? "7키 공정 조작" : "七键公平操控",
          detail:
            loc === "ko"
              ? "사람은 화면을 보고 AI는 실시간 물리 상태를 읽으며, 양측 모두 완전히 동일한 7개 키만 조작합니다."
              : "人类车手观察画面凭手感控车，AI 读取实时物理状态现场计算，双方操控完全一致的七个按键。",
          accent: "yellow",
        },
        {
          code: "03",
          title: loc === "ko" ? "실시간 충돌과 슬립스트림" : "真实碰撞与尾流全开",
          badge: `${ARENA_PHYSICS_STEP_MS}ms / ${ARENA_PHYSICS_STEP_HZ}Hz`,
          detail:
            loc === "ko"
              ? "8ms(125Hz) 물리 엔진 위에서 다중 차량 충돌, 슬립스트림 가속, 드리프트 부스터 시스템이 그대로 적용됩니다."
              : "全场基于 8 毫秒（125Hz）物理步长运行，完整保留多车碰撞对抗、尾流提速与集气氮气机制。",
          accent: "white",
        },
        {
          code: "04",
          title: loc === "ko" ? "사전 녹화 TAS 출전 금지" : "严禁背板脚本入场",
          badge: loc === "ko" ? "실시간 응답" : "单步 ≤ 5ms",
          detail:
            loc === "ko"
              ? "사전 암기형 TAS 스크립트는 금지되며, 모든 AI는 독립된 오프라인 샌드박스에서 5ms 이내에 응답해야 합니다."
              : "严禁预先录制的固定背板脚本参赛，所有 AI 必须在独立断网沙盒中于 5 毫秒内完成实时决策。",
          accent: "cyan",
        },
      ],
    };
  }

  if (kind === "tt" || kind === "time_trial" || kind.endsWith("_tt")) {
    if (loc === "en") {
      return {
        heading: "TIME TRIAL",
        subheading: "SOLO DETERMINISTIC ATTACK",
        leadSummary:
          "Solo time attack under zero-variance physics, challenging six official rank tiers from Bronze to Challenger.",
        boardBadge: "TIME TRIAL · 6 TIERS",
        footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS UNIFIED PHYSICS ★ DETERMINISTIC EVALUATION ★ AUTO TAS TAGGING ★ OPEN .KSVX TELEMETRY`,
        rules: [
          {
            code: "01",
            title: "Deterministic Solo Time Attack",
            badge: "SOLO RUN",
            detail:
              "Every run is evaluated under deterministic, zero-randomness physics to challenge six tiers from Bronze to Challenger.",
            accent: "red",
          },
          {
            code: "02",
            title: "Unified 7-Key Control & Step Freedom",
            badge: `${ARENA_PHYSICS_STEP_MS}ms..496ms`,
            detail:
              "Models choose any 8ms multiple as their decision cadence, and top records for each cadence rank independently.",
            accent: "yellow",
          },
          {
            code: "03",
            title: "Automatic Perturbation TAS Audit",
            badge: "AI / TAS TAG",
            detail:
              "An automatic +0.45m and +2.5° start perturbation separates genuine closed-loop AI from memorized TAS scripts.",
            accent: "white",
          },
          {
            code: "04",
            title: "Open .ksvx Replay Verification",
            badge: "OPEN KSVX",
            detail:
              "Full per-frame pose, 3D velocity, boost gauges, and 7-key input streams are exported for public replay inspection.",
            accent: "cyan",
          },
        ],
      };
    }
    return {
      heading: loc === "ko" ? "타임어택 규칙" : "计时赛制",
      subheading: "DETERMINISTIC TIME ATTACK",
      leadSummary:
        loc === "ko"
          ? "무작위 요소 없는 결정론적 물리 환경에서 최단 완주 기록으로 브론즈부터 챌린저까지 6단계 티어에 도전합니다."
          : "单车在零随机干扰的确定性物理环境中极限刷圈，以最快完赛成绩冲击六档官方段位。",
      boardBadge: loc === "ko" ? "타임어택 · 6단계 공식 티어" : "极限计时赛 · 六档官方段位",
      footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS DETERMINISTIC LOCKSTEP ★ 7-KEY INPUTS ★ AUTO PERTURBATION TAS AUDIT ★ FULL .KSVX REPLAY`,
      rules: [
        {
          code: "01",
          title: loc === "ko" ? "단일 결정론적 최속 평가" : "单车极限确定性刷圈",
          badge: loc === "ko" ? "단독 주행" : "零随机干扰",
          detail:
            loc === "ko"
              ? "동일한 초기 조건과 0 오차 물리 환경에서 순수 주행 실력만으로 브론즈부터 챌린저까지 6단계 티어에 도전합니다."
              : "全程排除一切随机干扰，在完全一致的物理条件下凭纯粹走线与控车实力冲击青铜至王者六档段位。",
          accent: "red",
        },
        {
          code: "02",
          title: loc === "ko" ? "7키 입력과 자유 결정 주기" : "统一七键与自选周期",
          badge: "8ms / 16ms / 32ms",
          detail:
            loc === "ko"
              ? "8ms의 정수배 결정 주기를 자유롭게 선택할 수 있으며, 각 결정 주기별 최고 기록이 독립적으로 집계됩니다."
              : "赛车以 8 毫秒步长推进，选手可自由选择 8 毫秒整数倍的决策间隔，各间隔最佳成绩独立计入榜单。",
          accent: "yellow",
        },
        {
          code: "03",
          title: loc === "ko" ? "출발 섭동 TAS 자동 판별" : "发车微扰自动识别脚本",
          badge: loc === "ko" ? "자동 검증" : "AI / TAS 分流",
          detail:
            loc === "ko"
              ? "심판 엔진이 출발 시 미세 오프셋을 부여해 도로 복원 능력을 검증함으로써 실시간 AI와 암기형 TAS를 자동 구분합니다."
              : "裁判系统自动在发车阶段施加微小位置与角度偏移，根据纠偏完赛表现自动区分实时闭环 AI 与背板脚本。",
          accent: "white",
        },
        {
          code: "04",
          title: loc === "ko" ? "투명한 .ksvx 리플레이 공개" : "全量遥测回放公开可查",
          badge: "OPEN KSVX",
          detail:
            loc === "ko"
              ? "모든 프레임의 위치, 3D 속도, 부스터 게이지와 키 입력을 .ksvx 리플레이로 내보내 누구나 대조할 수 있습니다."
              : "每局完整导出逐帧位姿、三维速度、集气状态与按键序列，所有玩家均可随时在回放剧场复盘核验。",
          accent: "cyan",
        },
      ],
    };
  }

  // Unified Battle / Top-32 Tournament 4-Card Rulebook (`1..32` entrants share Rules 02..04;
  // only `leadSummary`, `boardBadge`, and Rule `01` adapt concisely to field size & stage).
  const totalEntrants = Math.max(
    1,
    Math.trunc(
      Number(context.totalEntrants) ||
        (kind === "self_play_battle" || kind === "solo_battle" ? 1 : 8)
    )
  );
  const selfPlayCars =
    Number.isFinite(Number(context.selfPlayCars)) && Number(context.selfPlayCars) > 1
      ? Math.trunc(Number(context.selfPlayCars))
      : kind === "self_play_battle" || kind === "self_play"
        ? 8
        : 0;
  const groupCount = Math.max(1, Math.trunc(Number(context.groupCount) || 1));
  const advanceCounts = Array.isArray(context.advanceCounts) ? context.advanceCounts : [];
  const finalistCount = Math.max(
    1,
    Math.trunc(Number(context.finalistCount) || Math.min(8, totalEntrants))
  );
  const totalMatches = Math.max(
    1,
    Math.trunc(Number(context.totalMatches) || (groupCount > 1 ? groupCount + 1 : 1))
  );
  const uniqueAdv = Array.from(new Set(advanceCounts));

  if (loc === "en") {
    let leadSummary =
      "Live closed-loop AI racers compete simultaneously under unified 8ms physics with instant zero-sum rating settlement.";
    let boardBadge = `TOP ${MAX_ACTIVE_BATTLE_POOL} · ${totalEntrants}-TEAM DIRECT MATCH`;
    let rule01 = {
      code: "01",
      title: "Multi-Kart Live Contact Race",
      badge: "LIVE AI ONLY",
      detail:
        "Contending karts launch together with full collision and slipstream drafting; only live closed-loop AI is permitted.",
      accent: "red",
    };

    if (totalEntrants === 1 && selfPlayCars > 1) {
      leadSummary = `With one active team currently in the ${MAX_ACTIVE_BATTLE_POOL}-team pool, ${selfPlayCars} clones launch together under full collision and slipstream physics.`;
      boardBadge = `TOP ${MAX_ACTIVE_BATTLE_POOL} · ${selfPlayCars}-CAR SELF-PLAY`;
      rule01 = {
        code: "01",
        title: `${selfPlayCars}-Slot Self-Play Collision Run`,
        badge: `P1–P${selfPlayCars} CLONES`,
        detail: `The active contender drives slots P1 through P${selfPlayCars} simultaneously under full collision and slipstream physics until challengers join.`,
        accent: "red",
      };
    } else if (totalEntrants === 1) {
      leadSummary = `The opening contender in the ${MAX_ACTIVE_BATTLE_POOL}-team pool takes the circuit first to set an official live-AI benchmark.`;
      boardBadge = `TOP ${MAX_ACTIVE_BATTLE_POOL} · SOLO BENCHMARK`;
      rule01 = {
        code: "01",
        title: "Opening Contender Benchmark",
        badge: "SOLO DEFENDER",
        detail:
          "The first entrant in the pool completes the official circuit distance and automatically enters multi-car heats once challengers join.",
        accent: "red",
      };
    } else if (groupCount > 1) {
      const advDescEn =
        uniqueAdv.length === 1
          ? `the top ${uniqueAdv[0]} per group advance`
          : advanceCounts.length > 0
            ? `the top ${advanceCounts.join("/")} per group advance`
            : "group winners advance";
      leadSummary = `${totalEntrants} teams battle across ${groupCount} snake-seeded heats to claim ${finalistCount} Grand Final berths.`;
      boardBadge = `TOP ${MAX_ACTIVE_BATTLE_POOL} · ${groupCount} HEATS → ${finalistCount} FINAL`;
      rule01 = {
        code: "01",
        title: `${groupCount}-Group Snake Elimination`,
        badge: `${totalMatches} MATCHES`,
        detail: `All ${totalEntrants} teams are snake-seeded evenly into ${groupCount} qualifier heats, and ${advDescEn} to the ${finalistCount}-car Grand Final.`,
        accent: "red",
      };
    }

    return {
      heading: "BATTLE RULES",
      subheading: "RULES OF ENGAGEMENT",
      leadSummary,
      boardBadge,
      footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS UNIFIED PHYSICS ★ LIVE AI ONLY (NO TAS) ★ 1500 ZERO-SUM RATING ★ 1-CAR-1-SANDBOX`,
      rules: [
        rule01,
        {
          code: "02",
          title: "Unified 7-Key Fair Controls",
          badge: `${ARENA_PHYSICS_STEP_MS}ms / ${ARENA_PHYSICS_STEP_HZ}Hz`,
          detail:
            "AI models press the exact same seven keys as human players on an 8ms physics clock across all decision cadences.",
          accent: "yellow",
        },
        {
          code: "03",
          title: "Rotating Grid & Zero-Sum Rating",
          badge: "ZERO-SUM PTS",
          detail:
            "Starting slots rotate across rounds to cancel lane bias; multi-team finishes settle zero-sum ratings while self-play holds rating steady.",
          accent: "white",
        },
        {
          code: "04",
          title: "Isolated Sandbox & 5ms Budget",
          badge: "STEP <= 5ms",
          detail:
            "Each kart runs in its own air-gapped sandbox process with a strict 5ms per-step budget to guarantee fair play.",
          accent: "cyan",
        },
      ],
    };
  }

  let leadSummary =
    loc === "ko"
      ? "실시간 AI 레이서들이 동일한 물리 규칙과 7키 조작으로 동시 출발하여 완주 순위에 따라 레이팅을 겨룹니다."
      : "参赛赛车在统一物理与操控规则下同场实况竞速，全程开启真实碰撞与尾流对抗，按完赛名次即时结算战力积分。";
  let boardBadge =
    loc === "ko"
      ? `${MAX_ACTIVE_BATTLE_POOL}강 토너먼트 · ${totalEntrants}개 팀 단판 승부`
      : `${MAX_ACTIVE_BATTLE_POOL} 强淘汰赛 · 本场 ${totalEntrants} 队同场决胜`;
  let rule01 = {
    code: "01",
    title: loc === "ko" ? "다중 차량 실시간 충돌 대결" : "多车同场实时对抗",
    badge: loc === "ko" ? "실시간 AI 전용" : "实时闭环 AI",
    detail:
      loc === "ko"
        ? "출전 레이싱카가 동시에 출발하여 실제 충돌과 슬립스트림 경합을 펼치며, 사전 암기형 TAS 스크립트는 엄격히 금지됩니다."
        : "参赛赛车同场并排发车，全程开启真实碰撞与尾流加速；所有模型必须根据实时路况现场决策，严禁使用固定背板脚本。",
    accent: "red",
  };

  if (totalEntrants === 1 && selfPlayCars > 1) {
    leadSummary =
      loc === "ko"
        ? `현재 ${MAX_ACTIVE_BATTLE_POOL}강 풀의 단독 참가 팀을 1번부터 ${selfPlayCars}번 그리드까지 복제하여 실제 충돌과 슬립스트림 주행을 검증합니다.`
        : `当前 ${MAX_ACTIVE_BATTLE_POOL} 强赛池由单支车队守擂，系统自动克隆八辆同款 AI 同场发车，在真实碰撞与尾流对抗中检验多车实战稳定性。`;
    boardBadge =
      loc === "ko"
        ? `${MAX_ACTIVE_BATTLE_POOL}강 토너먼트 · ${selfPlayCars}대 복제 실전`
        : `${MAX_ACTIVE_BATTLE_POOL} 强淘汰赛 · 单队 ${selfPlayCars} 车克隆实战`;
    rule01 = {
      code: "01",
      title: loc === "ko" ? "8그리드 복제 동시 실전" : "八车克隆同场实战",
      badge: loc === "ko" ? `P1–P${selfPlayCars} 전원 복제` : `P1–P${selfPlayCars} 全发车位`,
      detail:
        loc === "ko"
          ? `단독 참가 모델이 1번부터 ${selfPlayCars}번 출발 슬롯을 모두 맡아 다중 차량 충돌 경합을 수행하며 신규 도전자 합류 시 즉시 다자 대결로 전환됩니다.`
          : "当前赛池单支在池车队同时接管一号至八号发车位，在完整多车碰撞与尾流加速环境中展开实战对抗，新挑战者入池后自动切换多人对决。",
      accent: "red",
    };
  } else if (totalEntrants === 1) {
    leadSummary =
      loc === "ko"
        ? `현재 ${MAX_ACTIVE_BATTLE_POOL}강 풀의 첫 참가 팀이 공식 트랙과 동일한 물리 조건에서 단독 기준 주행을 선보입니다.`
        : `当前 ${MAX_ACTIVE_BATTLE_POOL} 强赛池首支车队率先登场，在官方标准赛道与统一物理规则下完成守擂实测并公开基准成绩。`;
    boardBadge =
      loc === "ko"
        ? `${MAX_ACTIVE_BATTLE_POOL}강 토너먼트 · 단독 기준 주행`
        : `${MAX_ACTIVE_BATTLE_POOL} 强淘汰赛 · 单车守擂基准实测`;
    rule01 = {
      code: "01",
      title: loc === "ko" ? "첫 참가 팀 단독 기준 주행" : "首支车队守擂实测",
      badge: loc === "ko" ? "단독 수성" : "单车基准首秀",
      detail:
        loc === "ko"
          ? "현재 배틀 풀의 첫 참가 팀이 표준 주행을 완수하며 추가 도전자 합류 시 즉시 다중 차량 대결로 전환됩니다."
          : "当前赛池首支参赛车队率先完成标准圈数实测并建立赛道基准成绩，待新挑战者入池后自动升级为多车同场对抗。",
      accent: "red",
    };
  } else if (groupCount > 1) {
    const advDescZh =
      uniqueAdv.length === 1
        ? `每组前 ${uniqueAdv[0]} 名直接晋级`
        : advanceCounts.length > 0
          ? `各组前 ${advanceCounts.join("/")} 名晋级`
          : "各组优胜车队晋级";
    leadSummary =
      loc === "ko"
        ? `${totalEntrants}개 팀이 ${groupCount}개 조 예선을 거쳐 단 ${finalistCount}장의 결승 티켓을 놓고 승부를 펼칩니다.`
        : `本场共 ${totalEntrants} 支参赛车队按战力种子蛇形均分为 ${groupCount} 个初赛组，优胜车队会师 ${finalistCount} 强总决赛，一战决出总冠军。`;
    boardBadge =
      loc === "ko"
        ? `${MAX_ACTIVE_BATTLE_POOL}강 토너먼트 · ${groupCount}개 조 → ${finalistCount}인 결승`
        : `${MAX_ACTIVE_BATTLE_POOL} 强淘汰赛 · ${groupCount} 组初赛 → ${finalistCount} 强总决赛`;
    rule01 = {
      code: "01",
      title: loc === "ko" ? `스네이크 ${groupCount}개 조 예선 토너먼트` : "蛇形分组晋级淘汰",
      badge: loc === "ko" ? `총 ${totalMatches}경기` : `共 ${totalMatches} 局决胜`,
      detail:
        loc === "ko"
          ? `전체 ${totalEntrants}개 참가 팀을 시드 순으로 ${groupCount}개 예선 조에 균등 배분하며 상위 ${finalistCount}개 팀이 결승전에 직행해 최종 우승자를 가립니다.`
          : `全部 ${totalEntrants} 支参赛车队按战力种子蛇形均分为 ${groupCount} 个初赛小组，${advDescZh} ${finalistCount} 强总决赛，最终一局决出总冠军。`,
      accent: "red",
    };
  }

  return {
    heading: loc === "ko" ? "토너먼트 규칙" : "赛制法则",
    subheading: "RULES OF ENGAGEMENT",
    leadSummary,
    boardBadge,
    footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS UNIFIED PHYSICS STEP ★ LIVE CLOSED-LOOP AI ONLY ★ NO PRE-RECORDED TAS ★ 1500 ZERO-SUM RATING ★ 1-CAR-1-SANDBOX`,
    rules: [
      rule01,
      {
        code: "02",
        title: loc === "ko" ? "동일한 7키 공정 조작" : "统一七键公平操控",
        badge: `${ARENA_PHYSICS_STEP_MS}ms / ${ARENA_PHYSICS_STEP_HZ}Hz`,
        detail:
          loc === "ko"
            ? "인간 플레이어와 완전히 똑같은 7개 조작 키를 사용하며, 8ms 물리 스텝 위에서 서로 다른 결정 주기의 모델이 함께 경쟁합니다."
            : "AI 与人类玩家使用完全相同的七个操控按键，底层物理引擎以 8 毫秒步长精密推进，不同决策频率均可同台竞技。",
        accent: "yellow",
      },
      {
        code: "03",
        title: loc === "ko" ? "그리드 순환 및 제로섬 정산" : "轮换发车零和计分",
        badge: loc === "ko" ? "제로섬 레이팅" : "零和战力积分",
        detail:
          loc === "ko"
            ? "다회전 대결 시 출발 그리드를 순환해 코스 유불리를 없애며, 다자 대결은 완주 순서대로 제로섬 정산하고 단독 자가 대결은 기존 레이팅을 유지합니다."
            : "多轮对局自动轮换发车顺位以消除内外道差异，多人对抗按完赛次序即时结算零和积分，单人自博弈则保持原分不变。",
        accent: "white",
      },
      {
        code: "04",
        title: loc === "ko" ? "오프라인 격리 및 5ms 제한" : "独立沙盒限时响应",
        badge: loc === "ko" ? "단일 스텝 ≤ 5ms" : "单步 ≤ 5ms",
        detail:
          loc === "ko"
            ? "모든 차량은 네트워크가 차단된 독립 샌드박스 프로세스에서 실행되며, 1회 결정 시간을 5ms 이내로 제한해 공정성을 보장합니다."
            : "每辆赛车均在独立断网沙盒进程中隔离运行，单次决策耗时严格限制在 5 毫秒以内，确保整场对决公平透明。",
        accent: "cyan",
      },
    ],
  };
}

export function resolveTierVisual(tierId, locale = "zh", style = "p5") {
  const bundle = getLocaleBundle(locale);
  const isArena = String(style || "p5").trim().toLowerCase() === "arena";
  const clean = String(tierId || "").trim().toLowerCase();
  const matched = Array.isArray(bundle.tiers)
    ? bundle.tiers.find((t) => t.id === clean)
    : null;
  if (matched) {
    return {
      tier: matched.id,
      tierLabel: matched.label,
      tierColor:
        !isArena && matched.id === "challenger"
          ? "#FFE600"
          : matched.color,
    };
  }
  return {
    tier: clean || "challenger",
    tierLabel: tierId ? String(tierId) : "",
    tierColor: isArena ? "#F59E0B" : "#FFE600",
  };
}

/**
 * Normalize & enrich user-supplied or preset JSON into complete `P5RaceOpenerProps`.
 */
export function buildP5OpenerProps(input = {}, options = {}) {
  const style =
    String(options.style || input.style || "p5").trim().toLowerCase() === "arena"
      ? "arena"
      : "p5";
  const locale = normalizeLocale(options.locale || input.locale || "zh") || "zh";
  const mode = String(options.mode || input.mode || input.board || "battle").toLowerCase();
  const rawRacersInput = Array.isArray(input.racers) ? input.racers : [];
  const selfPlayCars =
    Number.isFinite(Number(options.selfPlayCars ?? input.selfPlayCars)) &&
    Number(options.selfPlayCars ?? input.selfPlayCars) > 1
      ? Math.trunc(Number(options.selfPlayCars ?? input.selfPlayCars))
      : 0;
  const totalEntrants =
    Number(input.totalEntrants) > 0
      ? Math.trunc(Number(input.totalEntrants))
      : selfPlayCars > 1
        ? 1
        : Math.max(1, rawRacersInput.length || 8);
  const isBattleLike = isBattleModeKind(mode);

  const now = options.now instanceof Date ? options.now : new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const dow = WEEKDAYS_EN[now.getDay()] || "TUE";

  const track = resolveTrackMetadata(
    options.track ? { ...(input.track || {}), id: options.track } : input.track || input.trackId || "village_R01",
    locale,
    style
  );

  const defaultFormat = buildDefaultFormatRules(mode, locale, {
    totalEntrants,
    selfPlayCars,
    groupCount: 1,
    finalistCount: Math.min(8, totalEntrants),
    totalMatches: 1,
  });
  const rawFormat = input.format || {};
  const format = {
    heading: rawFormat.heading || defaultFormat.heading,
    subheading: rawFormat.subheading || defaultFormat.subheading,
    leadSummary: rawFormat.leadSummary || defaultFormat.leadSummary,
    boardBadge: rawFormat.boardBadge || defaultFormat.boardBadge,
    footerTicker: rawFormat.footerTicker || defaultFormat.footerTicker,
    rules:
      Array.isArray(rawFormat.rules) && rawFormat.rules.length > 0
        ? rawFormat.rules
        : defaultFormat.rules,
  };

  const defaultTitle =
    mode === "tt" || mode === "time_trial" || mode.endsWith("_tt")
      ? locale === "en"
        ? "TIME TRIAL"
        : locale === "ko"
          ? "타임어택"
          : "极限计时赛"
      : mode === "star_invitational" || mode === "human_vs_ai" || mode === "duel"
        ? locale === "en"
          ? "HUMAN VS AI"
          : locale === "ko"
            ? "스타 인비테이셔널"
            : "明星邀请赛"
        : buildDefaultBattleTitle(locale);

  const rawEvent = input.event || {};
  const brandName = String(rawEvent.brandName || "REKART ARENA").trim() || "REKART ARENA";
  const siteUrl =
    options.siteUrl !== undefined
      ? String(options.siteUrl).trim()
      : rawEvent.siteUrl !== undefined
        ? String(rawEvent.siteUrl).trim()
        : "https://arena.rekart.racing";
  const resolvedDateStamp = String(options.date || rawEvent.dateStamp || `${mm}/${dd}`).trim();
  let derivedDayFromDate = "";
  if (options.date && !options.day) {
    const isoMatch = resolvedDateStamp.match(/^(\d{4})[/. -](\d{1,2})[/. -](\d{1,2})$/);
    if (isoMatch) {
      const parsedUtc = new Date(
        Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]))
      );
      if (!Number.isNaN(parsedUtc.getTime())) {
        derivedDayFromDate = WEEKDAYS_EN[parsedUtc.getUTCDay()] || "";
      }
    }
  }
  const hasExplicitCustomSubtitle =
    Boolean(rawEvent.titleSub) &&
    String(rawEvent.titleSub).trim().toUpperCase() !== brandName.toUpperCase();
  const resolvedTitleSub =
    options.subtitle ||
    (hasExplicitCustomSubtitle
      ? String(rawEvent.titleSub).trim()
      : isBattleLike
        ? buildDynamicBattleSubtitle(
            {
              totalEntrants,
              selfPlayCars,
              groupCount: 1,
              finalistCount: Math.min(8, totalEntrants),
              totalMatches: 1,
            },
            locale
          )
        : rawEvent.titleSub || brandName);

  const event = {
    brandName,
    siteUrl,
    eyebrow: rawEvent.eyebrow || "OFFICIAL AI RACING LEAGUE · STAGE 01",
    title: options.title || rawEvent.title || defaultTitle,
    titleSub: resolvedTitleSub,
    roundLabel:
      options.round ||
      rawEvent.roundLabel ||
      (locale === "en"
        ? "OFFICIAL MATCH · LIVE BATTLE"
        : locale === "ko"
          ? "OFFICIAL MATCH · 공식 상시 매치"
          : "OFFICIAL MATCH · 常驻席位正赛"),
    dateStamp: resolvedDateStamp,
    dayOfWeek: String(options.day || derivedDayFromDate || rawEvent.dayOfWeek || dow).trim(),
    timeOfDay: String(options.time || rawEvent.timeOfDay || "20:00 UTC+8").trim(),
  };

  const rawRacers = Array.isArray(input.racers) && input.racers.length > 0 ? input.racers : [];
  const baseRacers = rawRacers.map((r, idx) => {
    const slot = Number.isInteger(r.slot) && r.slot > 0 ? r.slot : idx + 1;
    const divisionRaw = String(r.division || "AI").toUpperCase();
    const division =
      divisionRaw === "HUMAN" ? "HUMAN" : divisionRaw === "TAS" ? "TAS" : "AI";
    const tierVis = resolveTierVisual(
      r.tier || (idx < 2 ? "challenger" : idx < 4 ? "diamond" : "platinum"),
      locale,
      style
    );
    const kartId = resolveCanonicalKartId(r.kart, r.kartId);
    const kartDisplay = formatKartDisplayName(r.kart, r.kartId);

    return {
      slot,
      name: String(r.name || r.team || `Racer_${slot}`),
      codename: r.codename ? String(r.codename) : undefined,
      division,
      ...(kartId ? { kartId } : {}),
      ...(r.driverId ? { driverId: String(r.driverId).trim() } : {}),
      ...(r.driverName ? { driverName: String(r.driverName).trim() } : {}),
      ...(Number.isInteger(Number(r.officialColorId)) && Number(r.officialColorId) > 0
        ? { officialColorId: Math.trunc(Number(r.officialColorId)) }
        : {}),
      ...(r.rigImageSrc ? { rigImageSrc: String(r.rigImageSrc).trim() } : {}),
      kart: kartDisplay,
      stepLabel: String(
        r.stepLabel ||
          (r.stepDtMs ? `${r.stepDtMs}ms` : division === "HUMAN" ? "LIVE INPUT" : "16ms")
      ),
      tier: tierVis.tier,
      tierLabel: r.tierLabel !== undefined ? String(r.tierLabel) : tierVis.tierLabel,
      tierColor: r.tierColor || tierVis.tierColor,
      statPrimary: String(r.statPrimary || r.rating || "1500 PTS"),
      statSecondary: r.statSecondary ? String(r.statSecondary) : undefined,
      archetype: r.archetype ? String(r.archetype) : undefined,
      ...(r.originBadge ? { originBadge: String(r.originBadge) } : {}),
      avatarSrc: r.avatarSrc ? String(r.avatarSrc) : undefined,
      highlight: r.highlight !== undefined ? Boolean(r.highlight) : slot === 1,
    };
  });

  const racers = enrichRacersWithArenaAppearances(baseRacers, {
    locale,
    trackId: track.id,
    replayId: String(options.replayId || input.replayId || ""),
    seed: String(options.seed || input.seed || ""),
  });

  const rawCta = input.cta || {};
  const cta = {
    countdownWords:
      Array.isArray(rawCta.countdownWords) && rawCta.countdownWords.length === 3
        ? rawCta.countdownWords
        : ["3", "2", "1"],
  };

  const rawAudio = input.audio || {};
  const defaultBgm =
    style === "arena"
      ? "audio/arena/arena-telemetry-bgm.wav"
      : "audio/p5/p5-acid-jazz-bgm.wav";
  const inheritedBgm =
    style === "arena" && rawAudio.bgmSrc === "audio/p5/p5-acid-jazz-bgm.wav"
      ? ""
      : rawAudio.bgmSrc;
  const audio = {
    enableBgm: options.enableBgm !== undefined ? Boolean(options.enableBgm) : rawAudio.enableBgm !== false,
    bgmSrc: options.bgmSrc || inheritedBgm || defaultBgm,
    bgmVolume: Number.isFinite(Number(rawAudio.bgmVolume)) ? Number(rawAudio.bgmVolume) : 0.56,
    enableSfx: options.enableSfx !== undefined ? Boolean(options.enableSfx) : rawAudio.enableSfx !== false,
    sfxVolume: Number.isFinite(Number(rawAudio.sfxVolume)) ? Number(rawAudio.sfxVolume) : 0.72,
  };

  const rawVideo = input.video || {};
  const video = {
    width: Math.max(640, Math.round(Number(options.width || rawVideo.width || 1920))),
    height: Math.max(360, Math.round(Number(options.height || rawVideo.height || 1080))),
    fps: Math.max(24, Math.min(120, Math.round(Number(options.fps || rawVideo.fps || 60)))),
    ...(rawVideo.actDurationsSec ? { actDurationsSec: rawVideo.actDurationsSec } : {}),
  };

  return {
    schema:
      style === "arena"
        ? "rekart-arena-race-opener/v1"
        : "rekart-p5-race-opener/v1",
    locale,
    event,
    track,
    format,
    racers,
    totalEntrants:
      Number(input.totalEntrants) || (selfPlayCars > 1 ? 1 : racers.length),
    ...(selfPlayCars > 1 ? { selfPlayCars } : {}),
    cta,
    audio,
    video,
  };
}

function gcdInt(a, b) {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/**
 * Resolve a car's model decision step interval (ms) from explicit `.ksvx` metadata,
 * or infer exact cadence from `mask` transition timestamps when physics ticks (`doc.stepDtMs`,
 * e.g. 8ms) are finer than the model's decision step (e.g. 16ms).
 */
export function resolveCarDecisionStepDtMs(car, doc) {
  const explicit = Number(
    car?.decisionStepDtMs ??
      car?.meta?.decisionStepDtMs ??
      doc?.meta?.decisionStepDtMs
  );
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.round(explicit);
  }
  const fields = Array.isArray(doc?.frameFields) ? doc.frameFields : [];
  const tIdx = fields.indexOf("tMs");
  const maskIdx = fields.indexOf("mask");
  const frames = Array.isArray(car?.frames) ? car.frames : [];
  if (tIdx >= 0 && maskIdx >= 0 && frames.length >= 4) {
    let prevMask = null;
    let prevChangeT = null;
    let g = 0;
    let transitionCount = 0;
    for (let i = 0; i < frames.length; i += 1) {
      const f = frames[i];
      const m = f?.[maskIdx];
      const t = Number(f?.[tIdx]);
      if (!Number.isFinite(t)) continue;
      if (prevMask !== null && m !== prevMask) {
        if (prevChangeT !== null && t > prevChangeT) {
          const dt = Math.round(t - prevChangeT);
          g = g === 0 ? dt : gcdInt(g, dt);
          transitionCount += 1;
        }
        prevChangeT = t;
      }
      prevMask = m;
    }
    const baseStep = Math.max(1, Math.round(Number(doc?.stepDtMs) || 8));
    if (transitionCount >= 2 && g >= baseStep && g <= 64 && g % baseStep === 0) {
      return g;
    }
  }
  return Math.round(Number(doc?.stepDtMs) || 16);
}

/**
 * Parse a `.ksvx` or `.ksvx.gz` buffer/file and automatically generate `P5RaceOpenerProps`!
 */
export function buildP5OpenerPropsFromKsvx(ksvxPathOrBuffer, options = {}) {
  const rawBuf = Buffer.isBuffer(ksvxPathOrBuffer)
    ? ksvxPathOrBuffer
    : fs.readFileSync(path.resolve(String(ksvxPathOrBuffer)));
  const unpacked =
    rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
      ? zlib.gunzipSync(rawBuf)
      : rawBuf;

  let doc;
  if (isKsvxBinary(unpacked)) {
    const parsed = parseKsvxBytes(unpacked);
    if (!parsed.ok || !parsed.doc) {
      throw new Error(`Invalid binary .ksvx: ${(parsed.errors || []).join("; ")}`);
    }
    doc = parsed.doc;
  } else {
    doc = JSON.parse(unpacked.toString("utf8"));
  }

  const stampedDoc = resolveKsvxDocAppearances(doc);
  const cars = Array.isArray(stampedDoc.cars) ? stampedDoc.cars : [];
  const loc = normalizeLocale(options.locale || "zh") || "zh";
  const selfPlay = detectSelfPlayKsvxCars(cars);
  const docMode = String(doc.mode || "").toLowerCase();
  const isBattleBoard = /^battle_/i.test(String(doc.meta?.boardKey || options.board || ""));
  const isBattle =
    selfPlay.isSelfPlay ||
    (cars.length === 1 && (docMode === "battle" || isBattleBoard)) ||
    (cars.length >= 2 && docMode !== "ghost" && docMode !== "vs_ghost");
  const inferredMode = options.mode || (isBattle ? "battle" : "tt");
  const fields = Array.isArray(doc.frameFields) ? doc.frameFields : [];
  const vxIdx = fields.indexOf("vx");
  const vyIdx = fields.indexOf("vy");
  const vzIdx = fields.indexOf("vz");
  const speedIdx = fields.indexOf("speed");

  const mappedCars = cars.slice(0, 8).map((car, idx) => {
    const slot = Number.isInteger(car.slotIndex) ? car.slotIndex + 1 : idx + 1;
    const name = resolveCanonicalCarTeamName(car, slot).slice(0, 40);
    const kartRaw = String(car.kartId || "demo_kart");
    const isHashedKart = kartRaw.length > 24 && /^[0-9a-f]{32,}$/i.test(kartRaw);
    const kart = isHashedKart
      ? `VERIFIED #${kartRaw.slice(0, 6).toUpperCase()}`
      : formatKartDisplayName(kartRaw);
    const stepMs = resolveCarDecisionStepDtMs(car, doc);
    const tasTag = String(car.tasTag || doc.meta?.tasTag || doc.tasTag || "AI").toUpperCase();
    const division = tasTag === "TAS" ? "TAS" : tasTag === "HUMAN" ? "HUMAN" : "AI";

    let maxKmh = Number(car.maxSpeedKmh) || 0;
    if (!maxKmh && Array.isArray(car.frames) && car.frames.length > 0) {
      for (let f = 0; f < car.frames.length; f += 4) {
        const row = car.frames[f];
        if (!Array.isArray(row)) continue;
        if (speedIdx >= 0 && Number.isFinite(Number(row[speedIdx]))) {
          maxKmh = Math.max(maxKmh, Number(row[speedIdx]) * 3.6);
        } else if (vxIdx >= 0 && vyIdx >= 0 && vzIdx >= 0) {
          const v = Math.hypot(
            Number(row[vxIdx]) || 0,
            Number(row[vyIdx]) || 0,
            Number(row[vzIdx]) || 0
          );
          maxKmh = Math.max(maxKmh, v * 3.6);
        }
      }
    }

    const preRating = Number(car.ratingBefore || car.rating);
    const statPrimary =
      Number.isFinite(preRating) && preRating > 0
        ? `${Math.round(preRating)} PTS`
        : `GRID #0${slot}`;

    const statSecondary =
      maxKmh > 40 ? `PEAK ${Math.round(maxKmh)} KM/H` : `ENGINE ${doc.engineId || "rekart_phys"}`;

    return {
      slot,
      name,
      codename: `SLOT-0${slot}`,
      division,
      maxKmh,
      ...(!isHashedKart ? { kartId: resolveCanonicalKartId(kartRaw) } : {}),
      ...(car.driverId && car.driverId !== "demo_driver"
        ? { driverId: String(car.driverId).trim() }
        : {}),
      ...(Number.isInteger(Number(car.officialColorId)) && Number(car.officialColorId) > 0
        ? { officialColorId: Math.trunc(Number(car.officialColorId)) }
        : {}),
      kart,
      stepLabel: `${stepMs}ms`,
      tier: idx === 0 ? "challenger" : idx < 3 ? "diamond" : idx < 6 ? "platinum" : "gold",
      statPrimary,
      statSecondary,
      archetype: `${String(doc.engineId || "rekart_phys").toUpperCase()}`,
      highlight: idx === 0,
    };
  });

  let racers;
  if (selfPlay.isSelfPlay && mappedCars.length > 0) {
    racers = mappedCars
      .slice()
      .sort((a, b) => a.slot - b.slot)
      .map(({ maxKmh: _mk, ...clean }) => ({
        ...clean,
        name: `${selfPlay.primaryTeam} (P${clean.slot})`,
        originBadge:
          loc === "en"
            ? `GRID P${clean.slot}`
            : loc === "ko"
              ? `P${clean.slot} 그리드`
              : `P${clean.slot} 发车位`,
        highlight: clean.slot === 1,
      }));
  } else {
    racers = mappedCars.map(({ maxKmh: _mk, ...clean }) => clean);
  }

  if (racers.length === 0) {
    racers.push({
      slot: 1,
      name: "Challenger_01",
      codename: "SOLO-APEX",
      division: "AI",
      kartId: "demo_kart",
      kart: formatKartDisplayName("demo_kart"),
      stepLabel: `${Number(doc.stepDtMs) || 16}ms`,
      tier: "challenger",
      statPrimary: "SEED #01",
      statSecondary: String(doc.engineId || "rekart_phys").toUpperCase(),
      highlight: true,
    });
  }

  return buildP5OpenerProps(
    {
      replayId: doc.replayId || "",
      locale: options.locale || "zh",
      mode: inferredMode,
      ...(selfPlay.isSelfPlay
        ? { totalEntrants: 1, selfPlayCars: cars.length }
        : isBattle && cars.length === 1
          ? { totalEntrants: 1 }
          : {}),
      track: {
        id: doc.trackId || "village_R01",
        ...(Number(doc.laps) > 0 ? { laps: Number(doc.laps) } : {}),
      },
      racers,
    },
    options
  );
}

function ensureHttpsSiteUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "https://arena.rekart.racing";
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/^http:\/\//i, "https://");
  }
  return `https://${trimmed.replace(/^\/+/, "")}`;
}

/**
 * Build evergreen reusable 5.5s Broadcast Outro props (`P5BroadcastOutroProps`) grounded in
 * `arena/portal/portal-data.js` (`MAX_ACTIVE_BATTLE_POOL`, `STAR_INVITATIONAL_DELAY_DAYS`).
 *
 * Deliberately excludes match-specific dynamic fields (date, weekday, broadcast time, track,
 * entrant count, or champion character/kart rig) so the rendered MP4 is 100% reusable across matches.
 */
export function buildBroadcastOutroProps(baseOpenerOrInput = {}, options = {}) {
  const isResolvedOpener =
    Boolean(baseOpenerOrInput?.event) &&
    Boolean(baseOpenerOrInput?.audio) &&
    Boolean(baseOpenerOrInput?.video);
  const base = isResolvedOpener
    ? baseOpenerOrInput
    : buildP5OpenerProps(baseOpenerOrInput, options);
  const loc = normalizeLocale(options.locale || base.locale || "zh") || "zh";
  const rawOutro = baseOpenerOrInput?.outro || {};
  const brandName =
    String(
      rawOutro.brandName ||
        baseOpenerOrInput?.brandName ||
        base.event?.brandName ||
        "REKART ARENA"
    ).trim() || "REKART ARENA";
  const siteUrl = ensureHttpsSiteUrl(
    options.siteUrl ??
      rawOutro.siteUrl ??
      baseOpenerOrInput?.siteUrl ??
      base.event?.siteUrl
  );
  const durationSec =
    Number.isFinite(Number(options.outroDurationSec ?? rawOutro.durationSec)) &&
    Number(options.outroDurationSec ?? rawOutro.durationSec) > 1.5
      ? Number(options.outroDurationSec ?? rawOutro.durationSec)
      : 5.5;

  if (loc === "en") {
    return {
      locale: "en",
      brandName,
      siteUrl,
      seasonBadge: rawOutro.seasonBadge || "OPEN ONGOING SEASON LIVE",
      cadenceBadge:
        rawOutro.cadenceBadge || "MONTHLY STANDINGS ARCHIVE · 24:00 (UTC+8)",
      eyebrow: rawOutro.eyebrow || "NEXT RACE · DAILY MATCHES & OPEN ENTRY",
      headlineLine1: rawOutro.headlineLine1 || "New Battles Every Day,",
      headlineLine2: rawOutro.headlineLine2 || "Your Grid Slot Awaits",
      lead:
        rawOutro.lead ||
        "Watch daily 3D multi-angle replays on the official portal, register in 10 seconds for Human vs AI, or train your own racing AI for free.",
      siteLabel: rawOutro.siteLabel || "OFFICIAL PORTAL",
      siteStatusBadge: rawOutro.siteStatusBadge || "FREE ENTRY & 3D REPLAYS",
      qrBadge: rawOutro.qrBadge || "SCAN TO VISIT",
      qrTitle: rawOutro.qrTitle || "Open Official Portal",
      qrPoints: Array.isArray(rawOutro.qrPoints) && rawOutro.qrPoints.length > 0
        ? rawOutro.qrPoints
        : [
            "Watch live rankings & 3D replays",
            "Copy AI prompt & race in 10 min",
            "10s sign-up for Human vs AI",
          ],
      cards:
        Array.isArray(rawOutro.cards) && rawOutro.cards.length === 3
          ? rawOutro.cards
          : [
              {
                code: "01",
                badge: "DAILY 20:00 (UTC+8)",
                title: "Daily Battles & 3D Replays",
                detail: `Whenever new models enter the ${MAX_ACTIVE_BATTLE_POOL}-slot battle pool, four automated rounds run at 20:00 (UTC+8) with daily web 3D replays across 141 circuits.`,
                footnote: "Auto-follow & champion chase cameras",
                accent: "cobalt",
              },
              {
                code: "02",
                badge: "FREE ENTRY · LAPTOP READY",
                title: "AI Model League · 10-Min Start",
                detail:
                  "Rule bots, imitation learning, and reinforcement learning are all welcome; copy the portal prompt into your local AI coding assistant to launch in ten minutes.",
                footnote: "Instant scoring or encrypted upload",
                accent: "emerald",
              },
              {
                code: "03",
                badge: "ZERO CODE · 10S SIGN-UP",
                title: "Star Invitational · Human vs AI",
                detail: `No coding required—join the live online Human vs AI showdown on Day ${STAR_INVITATIONAL_DELAY_DAYS} against top real-time AI models across every decision cadence.`,
                footnote: "Race yourself or invite your favorite streamer",
                accent: "vermilion",
              },
            ],
      durationSec,
      audio: base.audio,
      video: base.video,
    };
  }

  if (loc === "ko") {
    return {
      locale: "ko",
      brandName,
      siteUrl,
      seasonBadge: rawOutro.seasonBadge || "상시 오픈 시즌 진행 중",
      cadenceBadge:
        rawOutro.cadenceBadge || "매월 말일 24:00 (UTC+8) 순위 확정 및 아카이브",
      eyebrow: rawOutro.eyebrow || "NEXT RACE · 매일 펼쳐지는 레이스",
      headlineLine1: rawOutro.headlineLine1 || "매일 펼쳐지는 명승부,",
      headlineLine2: rawOutro.headlineLine2 || "다음 그리드의 주인공은 당신",
      lead:
        rawOutro.lead ||
        "공식 웹사이트에서 매일 업데이트되는 하이라이트와 웹 3D 리플레이를 무료로 감상하고 인간 대 AI 대결이나 AI 모델 리그에 바로 도전하세요.",
      siteLabel: rawOutro.siteLabel || "공식 웹사이트",
      siteStatusBadge: rawOutro.siteStatusBadge || "무료 참가 & 3D 리플레이",
      qrBadge: rawOutro.qrBadge || "SCAN TO VISIT",
      qrTitle: rawOutro.qrTitle || "QR 스캔으로 바로 이동",
      qrPoints: Array.isArray(rawOutro.qrPoints) && rawOutro.qrPoints.length > 0
        ? rawOutro.qrPoints
        : [
            "실시간 순위표 및 3D 리플레이",
            "프롬프트 복사로 10분 만에 출전",
            "10초 신청 인간 vs AI 대결",
          ],
      cards:
        Array.isArray(rawOutro.cards) && rawOutro.cards.length === 3
          ? rawOutro.cards
          : [
              {
                code: "01",
                badge: "매일 20:00 (UTC+8)",
                title: "상시 대결 · 데일리 리플레이",
                detail: `${MAX_ACTIVE_BATTLE_POOL}강 배틀 풀에 신규 모델이 합류하면 매일 20:00에 4라운드 대결이 자동 진행되며 141개 트랙 웹 3D 리플레이가 공개됩니다.`,
                footnote: "자동 추적 및 챔피언 시점 자유 전환",
                accent: "cobalt",
              },
              {
                code: "02",
                badge: "무료 참가 · 일반 PC 가능",
                title: "AI 모델 리그 · 10분 첫 주행",
                detail:
                  "규칙 스크립트부터 모방학습과 강화학습까지 모두 허용되며 공식 프롬프트를 로컬 AI 코딩 도우미에 붙여넣어 10분 만에 첫 차량을 완주시킬 수 있습니다.",
                footnote: "즉시 채점 또는 암호화 제출 지원",
                accent: "emerald",
              },
              {
                code: "03",
                badge: "코딩 불필요 · 10초 신청",
                title: "스타 인비테이셔널 · 인간 vs AI",
                detail: `코딩 없이도 직접 출전할 수 있으며 개막 ${STAR_INVITATIONAL_DELAY_DAYS}일차에 각 결정 주기 최강 실시간 AI와 온라인 정면 승부를 펼칩니다.`,
                footnote: "직접 출전하거나 좋아하는 스트리머에게 공유",
                accent: "vermilion",
              },
            ],
      durationSec,
      audio: base.audio,
      video: base.video,
    };
  }

  return {
    locale: "zh",
    brandName,
    siteUrl,
    seasonBadge: rawOutro.seasonBadge || "常驻开放赛季进行中",
    cadenceBadge:
      rawOutro.cadenceBadge || "每月末 24:00 (UTC+8) 定榜存档",
    eyebrow: rawOutro.eyebrow || "NEXT RACE · 精彩对决持续上演",
    headlineLine1: rawOutro.headlineLine1 || "好戏每日上演，",
    headlineLine2: rawOutro.headlineLine2 || "下一席等你发车",
    lead:
      rawOutro.lead ||
      "前往官网免费观看每日高光与网页 3D 回放，零代码报名人机大战，或用普通电脑训练专属 AI 上榜。",
    siteLabel: rawOutro.siteLabel || "赛事官网",
    siteStatusBadge: rawOutro.siteStatusBadge || "免费参赛 & 在线观赛",
    qrBadge: rawOutro.qrBadge || "SCAN TO VISIT",
    qrTitle: rawOutro.qrTitle || "扫码直达官网",
    qrPoints:
      Array.isArray(rawOutro.qrPoints) && rawOutro.qrPoints.length > 0
        ? rawOutro.qrPoints
        : [
            "看实时榜单与 3D 回放",
            "复制提示词 10 分钟训车",
            "10 秒匿名报名人机大战",
          ],
    cards:
      Array.isArray(rawOutro.cards) && rawOutro.cards.length === 3
        ? rawOutro.cards
        : [
            {
              code: "01",
              badge: "每日 20:00 (UTC+8)",
              title: "常驻开战 · 每日回放",
              detail: `${MAX_ACTIVE_BATTLE_POOL} 强对抗席位有新模型入池即于每日 20:00 连打四轮，官网每日更新高光对局与 141 图网页 3D 多视角回放。`,
              footnote: "追尾自动跟拍 & 冠军视角自由切换",
              accent: "cobalt",
            },
            {
              code: "02",
              badge: "免费参赛 · 普通电脑可跑",
              title: "AI 模型赛 · 10 分钟起步",
              detail:
                "规则脚本、模仿学习或强化学习均不限；复制官网现成提示词交给本地 AI 助手，十分钟跑通第一辆参赛车。",
              footnote: "支持即时出分或硬件加密保护 · 随时销毁",
              accent: "emerald",
            },
            {
              code: "03",
              badge: "无需编程 · 10 秒报名",
              title: "明星邀请赛 · 人机大战",
              detail: `不会写代码也能亲自上场，开赛第 ${STAR_INVITATIONAL_DELAY_DAYS} 天举办线上实时人机对决，与人类级至超人级最强 AI 同场较量。`,
              footnote: "欢迎报名上阵，或分享给喜欢的主播踢馆",
              accent: "vermilion",
            },
          ],
    durationSec,
    audio: base.audio,
    video: base.video,
  };
}
