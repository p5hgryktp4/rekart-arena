export type P5Locale = "zh" | "en" | "ko";

export const P5_COLORS = {
  crimson: "#D90416",
  crimsonBright: "#FF0F22",
  crimsonDeep: "#8E000C",
  ink: "#07070A",
  inkPanel: "#101016",
  paper: "#FAFAFA",
  paperWarm: "#F2EFE9",
  yellow: "#FFE600",
  cyan: "#00E5FF",
  ash: "#9CA3AF",
} as const;

export const P5_FONTS = {
  display:
    '"Impact", "Arial Black", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif',
  sans:
    '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", "Segoe UI", sans-serif',
  mono:
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "SF Mono", monospace',
} as const;

export interface P5RuleItem {
  code: string;
  title: string;
  badge: string;
  detail: string;
  accent?: "red" | "yellow" | "white" | "cyan";
}

export interface P5RacerItem {
  slot: number;
  name: string;
  codename?: string;
  division: "AI" | "HUMAN" | "TAS";
  kart: string;
  kartId?: string;
  stepLabel: string;
  tier?: string;
  tierLabel?: string;
  tierColor?: string;
  statPrimary: string;
  statSecondary?: string;
  archetype?: string;
  originBadge?: string;
  avatarSrc?: string;
  highlight?: boolean;
}

export interface P5TrackInfo {
  id: string;
  name: string;
  subName?: string;
  theme?: string;
  difficulty: number;
  laps: number;
  physicsHz?: number;
  minimapSrc?: string;
}

export interface P5EventInfo {
  brandName?: string;
  siteUrl?: string;
  eyebrow: string;
  title: string;
  titleSub: string;
  roundLabel: string;
  dateStamp: string;
  dayOfWeek: string;
  timeOfDay: string;
}

export interface P5FormatInfo {
  heading: string;
  subheading: string;
  boardBadge: string;
  footerTicker: string;
  rules: P5RuleItem[];
}

export interface P5CtaInfo {
  countdownWords: [string, string, string];
}

export interface P5AudioConfig {
  enableBgm: boolean;
  bgmSrc: string;
  bgmVolume: number;
  enableSfx: boolean;
  sfxVolume: number;
}

export interface P5VideoConfig {
  width: number;
  height: number;
  fps: number;
  actDurationsSec?: {
    callingCard?: number;
    rules?: number;
    rosterWave?: number;
    countdown?: number;
  };
}

export interface P5PosterGroupPreview {
  groupCode: string;
  groupTitle: string;
  advanceCount: number;
  members: Array<{ seed: number; name: string; kart: string }>;
}

export interface P5RaceOpenerProps {
  schema?: string;
  locale: P5Locale;
  event: P5EventInfo;
  track: P5TrackInfo;
  format: P5FormatInfo;
  racers: P5RacerItem[];
  tournamentGroups?: P5PosterGroupPreview[];
  totalEntrants?: number;
  cta: P5CtaInfo;
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

export interface P5ComputedTimeline {
  fps: number;
  width: number;
  height: number;
  waveCount: number;
  waves: P5RacerItem[][];
  callingCardStart: number;
  callingCardFrames: number;
  rulesStart: number;
  rulesFrames: number;
  rosterStart: number;
  rosterWaveFrames: number;
  rosterCutInFrames: number;
  countdownStart: number;
  countdownFrames: number;
  totalFrames: number;
  totalSec: number;
}

export function splitRacerWaves(racers: P5RacerItem[], maxPerWave = 4): P5RacerItem[][] {
  const list = Array.isArray(racers) && racers.length > 0 ? racers : DEFAULT_P5_OPENER_PROPS.racers;
  const safeMax = Math.max(1, Math.min(4, Math.trunc(maxPerWave) || 4));
  const waves: P5RacerItem[][] = [];
  for (let i = 0; i < list.length; i += safeMax) {
    waves.push(list.slice(i, i + safeMax));
  }
  return waves;
}

export const P5_COUNTDOWN_BEAT_SEC = 0.9;

export function computeP5CountdownStepFrames(
  fps: number,
  countdownFrames?: number
): number {
  const safeFps = Math.max(24, Math.min(120, Math.round(Number(fps) || 60)));
  if (Number.isFinite(countdownFrames) && Number(countdownFrames) > 0) {
    return Math.max(12, Math.floor(Number(countdownFrames) / 3));
  }
  return Math.max(18, Math.round(safeFps * P5_COUNTDOWN_BEAT_SEC));
}

export function computeP5Timeline(props: P5RaceOpenerProps): P5ComputedTimeline {
  const video = props?.video || DEFAULT_P5_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));
  const overrides = video.actDurationsSec || {};

  const waves = splitRacerWaves(props?.racers || [], 4);
  const waveCount = Math.max(1, waves.length);

  const callingCardSec = Number(overrides.callingCard) > 0 ? Number(overrides.callingCard) : 3.6;
  const rulesSec = Number(overrides.rules) > 0 ? Number(overrides.rules) : 4.5;
  const rosterWaveSec =
    Number(overrides.rosterWave) > 0
      ? Number(overrides.rosterWave)
      : waveCount === 1
        ? 4.8
        : 4.6;
  const countdownSec =
    Number(overrides.countdown) > 0
      ? Number(overrides.countdown)
      : P5_COUNTDOWN_BEAT_SEC * 3;

  const callingCardFrames = Math.round(callingCardSec * fps);
  const rulesFrames = Math.round(rulesSec * fps);
  const rosterWaveFrames = Math.round(rosterWaveSec * fps);
  const rosterCutInFrames = rosterWaveFrames * waveCount;
  const countdownFrames = Math.round(countdownSec * fps);

  const callingCardStart = 0;
  const rulesStart = callingCardStart + callingCardFrames;
  const rosterStart = rulesStart + rulesFrames;
  const countdownStart = rosterStart + rosterCutInFrames;
  const totalFrames = countdownStart + countdownFrames;

  return {
    fps,
    width,
    height,
    waveCount,
    waves,
    callingCardStart,
    callingCardFrames,
    rulesStart,
    rulesFrames,
    rosterStart,
    rosterWaveFrames,
    rosterCutInFrames,
    countdownStart,
    countdownFrames,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export const DEFAULT_P5_OPENER_PROPS: P5RaceOpenerProps = {
  schema: "rekart-p5-race-opener/v1",
  locale: "zh",
  event: {
    brandName: "REKART ARENA",
    siteUrl: "https://arena.rekart.racing",
    eyebrow: "OFFICIAL AI RACING LEAGUE · STAGE 01",
    title: "8车对抗赛",
    titleSub: "REKART ARENA",
    roundLabel: "ROUND 04 · 32强常驻席位战",
    dateStamp: "12/22",
    dayOfWeek: "TUE",
    timeOfDay: "20:00 UTC+8",
  },
  track: {
    id: "village_R01",
    name: "城镇 高速公路",
    subName: "VILLAGE EXPRESSWAY",
    theme: "城镇 · SPEED CIRCUIT",
    difficulty: 2,
    laps: 2,
    physicsHz: 125,
    minimapSrc: "minimaps/village_R01.svg",
  },
  format: {
    heading: "赛制法则",
    subheading: "RULES OF ENGAGEMENT",
    boardBadge: "8-CAR BATTLE · 32强常驻席位",
    footerTicker:
      "REKART ARENA ★ 8MS UNIFIED PHYSICS STEP ★ LIVE CLOSED-LOOP AI ONLY ★ NO PRE-RECORDED TAS ★ 1500 ZERO-SUM RATING ★ 1-CAR-1-SANDBOX",
    rules: [
      {
        code: "01",
        title: "8 车同场实时混战",
        badge: "LIVE AI ONLY",
        detail: "真实多车碰撞与尾流博弈 · 仅限实时看路况决策 AI，禁止背板 TAS",
        accent: "red",
      },
      {
        code: "02",
        title: "统一 7 键 · 毫秒级响应",
        badge: "8ms / 125Hz",
        detail: "与人类完全一致的 7 个按键 · 8ms 物理步长，自由选择决策间隔",
        accent: "yellow",
      },
      {
        code: "03",
        title: "32 强常驻 · 连战 4 轮",
        badge: "1500 ZERO-SUM",
        detail: "发车位轮换抵消内外道差距 · 按 1–8 名完赛先后当场零和结算战力分",
        accent: "white",
      },
      {
        code: "04",
        title: "断网沙盒 · 零泄露托管",
        badge: "TEE / SANDBOX",
        detail: "每辆车独立断网进程隔离运行 · 单次决策 P99 ≤ 5ms",
        accent: "cyan",
      },
    ],
  },
  racers: [
    {
      slot: 1,
      name: "veloce_rl",
      codename: "JOKER-APEX",
      division: "AI",
      kartId: "whiteknightxun",
      kart: "光明骑士 迅 (whiteknightxun)",
      stepLabel: "8ms · 超人级",
      tier: "challenger",
      tierLabel: "王者",
      tierColor: "#FFE600",
      statPrimary: "1742 PTS",
      statSecondary: "WIN 68%",
      archetype: "PPO · 1D-LiDAR",
      highlight: true,
    },
    {
      slot: 2,
      name: "ZeroBrake99",
      codename: "REDLINE",
      division: "AI",
      kartId: "cottonxun",
      kart: "棉花糖 迅 (cottonxun)",
      stepLabel: "16ms · 职业级",
      tier: "challenger",
      tierLabel: "王者",
      tierColor: "#FFE600",
      statPrimary: "1708 PTS",
      statSecondary: "WIN 54%",
      archetype: "SAC + GRU · 64KB",
    },
    {
      slot: 3,
      name: "ApexPhantom",
      codename: "SHADOW-DRIFT",
      division: "AI",
      kartId: "saberv1",
      kart: "尖锋 V1 (saberv1)",
      stepLabel: "8ms · 超人级",
      tier: "diamond",
      tierLabel: "钻石",
      tierColor: "#38BDF8",
      statPrimary: "1655 PTS",
      statSecondary: "PB 01:51.84",
      archetype: "RL · TopDown Grid",
    },
    {
      slot: 4,
      name: "KuroDrift_AI",
      codename: "NIGHT-CROW",
      division: "AI",
      kartId: "plasmax_ext",
      kart: "等离子 X EXT (plasmax_ext)",
      stepLabel: "16ms · 职业级",
      tier: "diamond",
      tierLabel: "钻石",
      tierColor: "#38BDF8",
      statPrimary: "1629 PTS",
      statSecondary: "PB 01:52.10",
      archetype: "BC + RL FineTune",
    },
    {
      slot: 5,
      name: "SlipstreamX",
      codename: "DRAFT-HUNTER",
      division: "AI",
      kartId: "burstxun",
      kart: "爆烈 迅 (burstxun)",
      stepLabel: "16ms · 职业级",
      tier: "platinum",
      tierLabel: "铂金",
      tierColor: "#2DD4BF",
      statPrimary: "1594 PTS",
      statSecondary: "PB 01:52.66",
      archetype: "Multi-Agent PPO",
    },
    {
      slot: 6,
      name: "BoomhillMPC",
      codename: "ORACLE-LINE",
      division: "AI",
      kartId: "marathonxun",
      kart: "马拉松 迅 (marathonxun)",
      stepLabel: "24ms · 高手级",
      tier: "platinum",
      tierLabel: "铂金",
      tierColor: "#2DD4BF",
      statPrimary: "1561 PTS",
      statSecondary: "PB 01:53.12",
      archetype: "Spline + Neural",
    },
    {
      slot: 7,
      name: "NitroValkyrie",
      codename: "EXCEED-07",
      division: "AI",
      kartId: "paragonx",
      kart: "游侠 X (paragonx)",
      stepLabel: "32ms · 人类级",
      tier: "gold",
      tierLabel: "黄金",
      tierColor: "#FACC15",
      statPrimary: "1538 PTS",
      statSecondary: "PB 01:53.88",
      archetype: "BC · Waypoints",
    },
    {
      slot: 8,
      name: "RuleBot_Zero",
      codename: "WILDCARD",
      division: "AI",
      kartId: "solidv1",
      kart: "合金 V1 (solidv1)",
      stepLabel: "16ms · 挑战者",
      tier: "gold",
      tierLabel: "黄金",
      tierColor: "#FACC15",
      statPrimary: "1500 PTS",
      statSecondary: "QUAL #01",
      archetype: "Pure Rule + BVH",
    },
  ],
  cta: {
    countdownWords: ["3", "2", "1"],
  },
  audio: {
    enableBgm: true,
    bgmSrc: "audio/p5/p5-acid-jazz-bgm.wav",
    bgmVolume: 0.56,
    enableSfx: true,
    sfxVolume: 0.72,
  },
  video: {
    width: 1920,
    height: 1080,
    fps: 60,
  },
};
