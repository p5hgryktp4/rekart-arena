/**
 * Programmatic Data Bridge & `.ksvx` Replay Extractor for Persona 5 Race Opener (`P5RaceOpener`).
 *
 * Allows generating complete `P5RaceOpenerProps` from:
 *   1. Partial or custom user JSON config (`buildP5OpenerProps`)
 *   2. Any `.ksvx` / `.ksvx.gz` match replay file (`buildP5OpenerPropsFromKsvx`)
 *   3. Built-in presets (`battle-8car`, `star-invitational`, `time-trial`)
 *
 * Single-Source-of-Truth (`H7`) auto-enrichment:
 *   - Track names, themes, difficulty stars & laps from `arena/byoa/track-pools.json`
 *   - Kart Chinese display names (`<中文名> (<kartId>)`) from `arena/portal/kart-names.json`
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
} from "../../portal/portal-data.js";
import { getLocaleBundle, normalizeLocale } from "../../portal/i18n.js";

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

  // Check if input is already formatted like `光明骑士 迅 (whiteknightxun)`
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
 * Build localized default format rules for Battle, Time Trial, or Human-vs-AI Star Invitational.
 */
export function buildDefaultFormatRules(mode = "battle", locale = "zh") {
  const loc = normalizeLocale(locale) || "zh";
  const kind = String(mode || "battle").toLowerCase();

  if (kind === "star_invitational" || kind === "human_vs_ai" || kind === "duel") {
    if (loc === "en") {
      return {
        heading: "SHOWDOWN RULES",
        subheading: "HUMAN VS AI · LIVE MATCH",
        boardBadge: "CELEBRITY INVITATIONAL · LIVE",
        footerTicker: `REKART ARENA ★ SAME 7-KEY CONTROLS ★ ${ARENA_PHYSICS_STEP_MS}MS (${ARENA_PHYSICS_STEP_HZ}HZ) PHYSICS ★ HUMAN PROS VS TOP AI TIERS ★ ZERO TAS`,
        rules: [
          {
            code: "01",
            title: "Live Human vs AI Showdown",
            badge: "REAL-TIME",
            detail: "Human drivers face top closed-loop AI across human-level to superhuman tiers",
            accent: "red",
          },
          {
            code: "02",
            title: "Identical 7-Key Action Space",
            badge: "7 KEYS",
            detail: "Humans read the 3D screen; AI reads physics state—both press the exact same 7 keys",
            accent: "yellow",
          },
          {
            code: "03",
            title: `${ARENA_PHYSICS_STEP_MS}ms Deterministic Physics`,
            badge: `${ARENA_PHYSICS_STEP_HZ}Hz CORE`,
            detail: "Full multi-kart collision, slipstream draft, drift charge & Nitro Exceed active",
            accent: "white",
          },
          {
            code: "04",
            title: "Strict Real-Time Latency Gate",
            badge: "P99 <= 5ms",
            detail: "Zero pre-scripted TAS allowed · Every AI runs isolated in an offline sandbox",
            accent: "cyan",
          },
        ],
      };
    }
    return {
      heading: loc === "ko" ? "대결 규칙" : "对决法则",
      subheading: "HUMAN VS AI · SHOWDOWN",
      boardBadge: "STAR INVITATIONAL · 人机大战",
      footerTicker: `REKART ARENA ★ SAME 7-KEY CONTROLS ★ ${ARENA_PHYSICS_STEP_MS}MS (${ARENA_PHYSICS_STEP_HZ}HZ) LOCKSTEP ★ HUMAN PRO VS SUPERHUMAN AI ★ ZERO TAS`,
      rules: [
        {
          code: "01",
          title: loc === "ko" ? "인간 vs 최강 AI 실시간 대결" : "人类车手 vs 各级最强 AI",
          badge: "HUMAN VS AI",
          detail:
            loc === "ko"
              ? "인간급부터 초인급까지 각 주기별 최강 실시간 AI와 동시 출발"
              : "人类选手亲自上场，与 8ms / 16ms / 32ms 各级别最强实时 AI 同场竞速",
          accent: "red",
        },
        {
          code: "02",
          title: loc === "ko" ? "완전히 동일한 7키 조작" : "同一条赛道 · 同一套 7 键",
          badge: "7-KEY FAIR PLAY",
          detail:
            loc === "ko"
              ? "사람은 화면으로, AI는 물리 수치로 동일한 7개 키를 조작"
              : "人类看画面凭手感，AI 读物理状态毫秒决策——双方操控完全一致的 7 个按键",
          accent: "yellow",
        },
        {
          code: "03",
          title: loc === "ko" ? "실시간 충돌 · 슬립스트림" : "真实碰撞 · 尾流与超载全开",
          badge: `${ARENA_PHYSICS_STEP_MS}ms / ${ARENA_PHYSICS_STEP_HZ}Hz`,
          detail:
            loc === "ko"
              ? "8ms 물리 스텝 · 드리프트 게이지 · 순부 및 니트로 익시드 적용"
              : "统一 8ms (125Hz) 竞速物理、多车对抗碰撞、尾流加速与氮气超载系统",
          accent: "white",
        },
        {
          code: "04",
          title: loc === "ko" ? "사전 녹화 TAS 출전 금지" : "严禁背板脚本 · 实时硬核较量",
          badge: "LIVE ONLY",
          detail:
            loc === "ko"
              ? "도로 상황에 실시간 반응하는 클로즈드루프 AI만 출전 가능"
              : "禁止固定按键 TAS 入场 · AI 须在独立断网沙盒内满足 P99 ≤ 5ms 实时响应",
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
        boardBadge: "TIME TRIAL · 6 TIERS",
        footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS UNIFIED PHYSICS ★ DETERMINISTIC EVALUATION ★ AUTO TAS TAGGING ★ OPEN .KSVX TELEMETRY`,
        rules: [
          {
            code: "01",
            title: "Deterministic Solo Time Attack",
            badge: "SOLO RUN",
            detail: "Zero-variance physics evaluation on official client geometry",
            accent: "red",
          },
          {
            code: "02",
            title: "Unified 7-Key Control & Step Freedom",
            badge: `${ARENA_PHYSICS_STEP_MS}ms..496ms`,
            detail: "Choose any multiple of 8ms as decision interval; best runs per interval rank separately",
            accent: "yellow",
          },
          {
            code: "03",
            title: "Automatic Perturbation TAS Audit",
            badge: "AI / TAS TAG",
            detail: "+0.45m / +2.5° start nudge verifies closed-loop road recovery vs memorized TAS",
            accent: "white",
          },
          {
            code: "04",
            title: "24-Column Open .ksvx Verification",
            badge: "KSVX v1.1",
            detail: "Full pose, 3D velocity, 7-key mask & boost windows exported for public audit",
            accent: "cyan",
          },
        ],
      };
    }
    return {
      heading: loc === "ko" ? "타임어택 규칙" : "计时赛制",
      subheading: "DETERMINISTIC TIME ATTACK",
      boardBadge: "TIME TRIAL · 6 档段位",
      footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS DETERMINISTIC LOCKSTEP ★ 7-KEY INPUTS ★ AUTO PERTURBATION TAS AUDIT ★ FULL .KSVX REPLAY`,
      rules: [
        {
          code: "01",
          title: loc === "ko" ? "단일 결정론적 최속 평가" : "单车极限计时 · 确定性评测",
          badge: "SOLO ATTACK",
          detail:
            loc === "ko"
              ? "동일 초기 조건에서 0 오차 결정론적 주행 기록 측정"
              : "零随机干扰纯实力刷圈 · 以最快完赛总用时冲击青铜至王者 6 档段位",
          accent: "red",
        },
        {
          code: "02",
          title: loc === "ko" ? "7키 입력 · 자유 결정 주기" : "统一 7 键 · 决策间隔自由选",
          badge: "8ms / 16ms / 32ms",
          detail:
            loc === "ko"
              ? "8ms 정수배 주기 자유 선택 · 주기별 최고 기록 독립 등재"
              : "8ms 物理步长推进，支持 8ms 至 496ms 决策间隔，不同间隔最佳成绩独立上榜",
          accent: "yellow",
        },
        {
          code: "03",
          title: loc === "ko" ? "출발 섭동 TAS 자동 판별" : "发车微扰测试 · AI / TAS 分流",
          badge: "AUTO AUDIT",
          detail:
            loc === "ko"
              ? "+0.45m / +2.5° 오프셋 복원 여부로 실시간 AI와 TAS 자동 분류"
              : "评测机自动施加 +0.45m / +2.5° 发车微扰，精准区分实时纠偏 AI 与背板 TAS",
          accent: "white",
        },
        {
          code: "04",
          title: loc === "ko" ? "24필드 .ksvx 투명 검증" : "开放 .ksvx 24 列全量遥测",
          badge: "OPEN KSVX",
          detail:
            loc === "ko"
              ? "위치·속도·7키·게이지 전 프레임 기록 및 고스트 대조 지원"
              : "完整导出逐帧位姿、3D 速度、集气氮气与按键序列，支持公开复盘对拍",
          accent: "cyan",
        },
      ],
    };
  }

  // Default: 8-Car Battle
  if (loc === "en") {
    return {
      heading: "BATTLE RULES",
      subheading: "8-KART LIVE COLLISION",
      boardBadge: `8-CAR BATTLE · ${MAX_ACTIVE_BATTLE_POOL}-SLOT POOL`,
      footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS UNIFIED PHYSICS ★ LIVE AI ONLY (NO TAS) ★ 1500 ZERO-SUM RATING ★ 1-CAR-1-SANDBOX`,
      rules: [
        {
          code: "01",
          title: "8-Kart Full-Contact Collision & Draft",
          badge: "LIVE AI ONLY",
          detail: "Real multi-car collision & slipstream battles · Pre-scripted TAS strictly barred",
          accent: "red",
        },
        {
          code: "02",
          title: "Same 7 Keys · Free Decision Cadence",
          badge: `${ARENA_PHYSICS_STEP_MS}ms / ${ARENA_PHYSICS_STEP_HZ}Hz`,
          detail: "8ms physics tick; 8ms, 16ms & 32ms AI models clash on the exact same circuit",
          accent: "yellow",
        },
        {
          code: "03",
          title: `${MAX_ACTIVE_BATTLE_POOL}-Slot Pool · 4 Rounds @ 20:00`,
          badge: "1500 ZERO-SUM",
          detail: "Rotating start grid cancels lane bias · Instant zero-sum Plackett-Luce rating",
          accent: "white",
        },
        {
          code: "04",
          title: "1-Car-1-Sandbox Offline Isolation",
          badge: "P99 <= 5ms",
          detail: "Every kart runs in a separate air-gapped process with optional hardware TEE",
          accent: "cyan",
        },
      ],
    };
  }

  return {
    heading: loc === "ko" ? "8인 대결 규칙" : "赛制法则",
    subheading: "RULES OF ENGAGEMENT",
    boardBadge: `8-CAR BATTLE · ${MAX_ACTIVE_BATTLE_POOL}强常驻席位`,
    footerTicker: `REKART ARENA ★ ${ARENA_PHYSICS_STEP_MS}MS UNIFIED PHYSICS STEP ★ LIVE CLOSED-LOOP AI ONLY ★ NO PRE-RECORDED TAS ★ 1500 ZERO-SUM RATING ★ 1-CAR-1-SANDBOX`,
    rules: [
      {
        code: "01",
        title: loc === "ko" ? "8대 AI 실시간 충돌 · 혼전" : "8 车同场实时混战",
        badge: "LIVE AI ONLY",
        detail:
          loc === "ko"
            ? "실제 다중 차량 충돌 및 슬립스트림 · 사전 암기 TAS 출전 금지"
            : "真实多车碰撞与尾流博弈 · 仅限实时看路况决策 AI，禁止背板 TAS",
        accent: "red",
      },
      {
        code: "02",
        title: loc === "ko" ? "동일 7키 · 밀리초 반응" : "统一 7 键 · 毫秒级响应",
        badge: `${ARENA_PHYSICS_STEP_MS}ms / ${ARENA_PHYSICS_STEP_HZ}Hz`,
        detail:
          loc === "ko"
            ? "사람과 똑같은 7개 키 · 8ms 물리 스텝, 자유로운 결정 주기"
            : "与人类完全一致的 7 个按键 · 8ms 物理步长，不同决策周期同台较量",
        accent: "yellow",
      },
      {
        code: "03",
        title: loc === "ko" ? "32강 상시 시트 · 4라운드" : "32 强常驻 · 连战 4 轮",
        badge: "1500 ZERO-SUM",
        detail:
          loc === "ko"
            ? "그리드 순환으로 유불리 상쇄 · 1~8위 완주 순 제로섬 레이팅 정산"
            : "发车位轮换抵消内外道差距 · 按 1–8 名完赛先后当场零和结算战力分",
        accent: "white",
      },
      {
        code: "04",
        title: loc === "ko" ? "차량별 오프라인 격리 샌드박스" : "断网沙盒 · 零泄露托管",
        badge: "TEE / SANDBOX",
        detail:
          loc === "ko"
            ? "1차량 1격리 프로세스 실행 · 결정 지연 P99 ≤ 5ms"
            : "每辆车独立断网进程隔离运行 · 单次决策 P99 ≤ 5ms，支持硬件加密托管",
        accent: "cyan",
      },
    ],
  };
}

function resolveTierVisual(tierId, locale = "zh") {
  const bundle = getLocaleBundle(locale);
  const clean = String(tierId || "").trim().toLowerCase();
  const matched = Array.isArray(bundle.tiers)
    ? bundle.tiers.find((t) => t.id === clean)
    : null;
  if (matched) {
    return {
      tier: matched.id,
      tierLabel: matched.label,
      tierColor: matched.id === "challenger" ? "#FFE600" : matched.color,
    };
  }
  return {
    tier: clean || "challenger",
    tierLabel: tierId ? String(tierId) : "",
    tierColor: "#FFE600",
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
  const now = options.now instanceof Date ? options.now : new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const dow = WEEKDAYS_EN[now.getDay()] || "TUE";

  const track = resolveTrackMetadata(
    options.track ? { ...(input.track || {}), id: options.track } : input.track || input.trackId || "village_R01",
    locale,
    style
  );

  const defaultFormat = buildDefaultFormatRules(mode, locale);
  const rawFormat = input.format || {};
  const format = {
    heading: rawFormat.heading || defaultFormat.heading,
    subheading: rawFormat.subheading || defaultFormat.subheading,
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
      : mode === "star_invitational" || mode === "human_vs_ai"
        ? locale === "en"
          ? "HUMAN VS AI"
          : locale === "ko"
            ? "스타 인비테이셔널"
            : "明星邀请赛"
        : locale === "en"
          ? "8-CAR BATTLE"
          : locale === "ko"
            ? "8인 대결"
            : "8车对抗赛";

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
  const event = {
    brandName,
    siteUrl,
    eyebrow: rawEvent.eyebrow || "OFFICIAL AI RACING LEAGUE · STAGE 01",
    title: options.title || rawEvent.title || defaultTitle,
    titleSub: options.subtitle || rawEvent.titleSub || brandName,
    roundLabel:
      options.round ||
      rawEvent.roundLabel ||
      (locale === "en"
        ? "OFFICIAL MATCH SHOWCASE"
        : locale === "ko"
          ? "공식 매치 쇼케이스"
          : "ROUND 01 · 官方正赛对局"),
    dateStamp: resolvedDateStamp,
    dayOfWeek: String(options.day || derivedDayFromDate || rawEvent.dayOfWeek || dow).trim(),
    timeOfDay: String(options.time || rawEvent.timeOfDay || "20:00 UTC+8").trim(),
  };

  const rawRacers = Array.isArray(input.racers) && input.racers.length > 0 ? input.racers : [];
  const racers = rawRacers.map((r, idx) => {
    const slot = Number.isInteger(r.slot) && r.slot > 0 ? r.slot : idx + 1;
    const divisionRaw = String(r.division || "AI").toUpperCase();
    const division =
      divisionRaw === "HUMAN" ? "HUMAN" : divisionRaw === "TAS" ? "TAS" : "AI";
    const tierVis = resolveTierVisual(
      r.tier || (idx < 2 ? "challenger" : idx < 4 ? "diamond" : "platinum"),
      locale
    );
    const kartId = resolveCanonicalKartId(r.kart, r.kartId);
    const kartDisplay = formatKartDisplayName(r.kart, r.kartId);

    return {
      slot,
      name: String(r.name || r.team || `Racer_${slot}`),
      codename: r.codename ? String(r.codename) : undefined,
      division,
      ...(kartId ? { kartId } : {}),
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
      avatarSrc: r.avatarSrc ? String(r.avatarSrc) : undefined,
      highlight: r.highlight !== undefined ? Boolean(r.highlight) : slot === 1,
    };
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
    cta,
    audio,
    video,
  };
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

  const cars = Array.isArray(doc.cars) ? doc.cars : [];
  const isBattle =
    cars.length >= 2 &&
    String(doc.mode || "").toLowerCase() !== "ghost" &&
    String(doc.mode || "").toLowerCase() !== "vs_ghost";
  const inferredMode = options.mode || (isBattle ? "battle" : "tt");
  const fields = Array.isArray(doc.frameFields) ? doc.frameFields : [];
  const vxIdx = fields.indexOf("vx");
  const vyIdx = fields.indexOf("vy");
  const vzIdx = fields.indexOf("vz");
  const speedIdx = fields.indexOf("speed");

  const racers = cars.slice(0, 8).map((car, idx) => {
    const slot = Number.isInteger(car.slotIndex) ? car.slotIndex + 1 : idx + 1;
    const name = String(car.team || car.label || car.racerId || `Contender_${slot}`).slice(0, 40);
    const kartRaw = String(car.kartId || "demo_kart");
    const isHashedKart = kartRaw.length > 24 && /^[0-9a-f]{32,}$/i.test(kartRaw);
    const kart = isHashedKart
      ? `VERIFIED #${kartRaw.slice(0, 6).toUpperCase()}`
      : formatKartDisplayName(kartRaw);
    const stepMs = Number(car.decisionStepDtMs || doc.stepDtMs || 16);
    const tasTag = String(car.tasTag || doc.tasTag || "AI").toUpperCase();
    const division = tasTag === "TAS" ? "TAS" : tasTag === "HUMAN" ? "HUMAN" : "AI";

    // Compute peak speed from telemetry frames if present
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

    // Spoiler-safe pre-race opener stats: show pre-race rating / engine / top telemetry without leaking finish times!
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
      ...(!isHashedKart ? { kartId: resolveCanonicalKartId(kartRaw) } : {}),
      kart,
      stepLabel: `${stepMs}ms`,
      tier: idx === 0 ? "challenger" : idx < 3 ? "diamond" : idx < 6 ? "platinum" : "gold",
      statPrimary,
      statSecondary,
      archetype: `${String(doc.engineId || "rekart_phys").toUpperCase()}`,
      highlight: idx === 0,
    };
  });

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
      locale: options.locale || "zh",
      mode: inferredMode,
      track: {
        id: doc.trackId || "village_R01",
        ...(Number(doc.laps) > 0 ? { laps: Number(doc.laps) } : {}),
      },
      racers,
    },
    options
  );
}
