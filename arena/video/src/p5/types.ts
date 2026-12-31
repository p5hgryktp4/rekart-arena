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
  driverId?: string;
  driverName?: string;
  officialColorId?: number;
  rigImageSrc?: string;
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
  leadSummary?: string;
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
  members: Array<{
    seed: number;
    name: string;
    kart: string;
    kartId?: string;
    driverId?: string;
    driverName?: string;
    officialColorId?: number;
    rigImageSrc?: string;
    tier?: string;
    tierLabel?: string;
  }>;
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
  selfPlayCars?: number;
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
  const safeMax = Math.max(1, Math.min(8, Math.trunc(maxPerWave) || 4));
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

export function computeP5Timeline(
  props: P5RaceOpenerProps,
  options?: { maxPerWave?: number }
): P5ComputedTimeline {
  const video = props?.video || DEFAULT_P5_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));
  const overrides = video.actDurationsSec || {};

  const isArenaSchema = props?.schema === "rekart-arena-race-opener/v1";
  const resolvedMaxPerWave =
    options?.maxPerWave !== undefined
      ? options.maxPerWave
      : isArenaSchema
        ? 8
        : 4;

  const racerList = Array.isArray(props?.racers) && props.racers.length > 0
    ? props.racers
    : DEFAULT_P5_OPENER_PROPS.racers;
  const waves = splitRacerWaves(racerList, resolvedMaxPerWave);
  const waveCount = Math.max(1, waves.length);

  const callingCardSec = Number(overrides.callingCard) > 0 ? Number(overrides.callingCard) : 3.6;
  const rulesSec = Number(overrides.rules) > 0 ? Number(overrides.rules) : 4.8;
  const rosterWaveSec =
    Number(overrides.rosterWave) > 0
      ? Number(overrides.rosterWave)
      : waveCount === 1 && racerList.length > 4
        ? 5.8
        : waveCount === 1
          ? 4.8
          : 4.6;
  // Opener countdown is removed by default (`0s`): countdown now plays natively inside
  // the recorded WebClient Replay Theater starting-grid scene (`3 -> 2 -> 1 -> GO!`).
  const countdownSec =
    Number(overrides.countdown) > 0
      ? Number(overrides.countdown)
      : 0;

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
    brandName: "睿卡公开赛 · REKART ARENA",
    siteUrl: "https://arena.rekart.racing",
    eyebrow: "OFFICIAL AI RACING LEAGUE · STAGE 01",
    title: "32强淘汰赛",
    titleSub: "本场 8 支车队同场竞速 · 单局决胜",
    roundLabel: "OFFICIAL MATCH · 常驻席位正赛",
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
    leadSummary: "八辆 AI 赛车同场实况竞速，统一物理与操控标准，按完赛名次即时结算积分。",
    boardBadge: "8 车同场对抗 · 32 强常驻席位",
    footerTicker:
      "睿卡公开赛 · REKART ARENA ★ 8MS UNIFIED PHYSICS STEP ★ LIVE CLOSED-LOOP AI ONLY ★ NO PRE-RECORDED TAS ★ 1500 ZERO-SUM RATING ★ 1-CAR-1-SANDBOX",
    rules: [
      {
        code: "01",
        title: "八车同场实时对抗",
        badge: "实时闭环 AI",
        detail: "八辆赛车同场出发，全程开启真实碰撞与尾流加速；参赛模型必须根据实时路况现场决策，严禁使用固定背板脚本。",
        accent: "red",
      },
      {
        code: "02",
        title: "统一七键公平操控",
        badge: "8ms / 125Hz",
        detail: "AI 与人类玩家使用完全相同的七个操控按键，底层物理引擎以 8 毫秒步长精密推进，不同决策频率均可同台竞技。",
        accent: "yellow",
      },
      {
        code: "03",
        title: "轮换发车零和计分",
        badge: "零和战力积分",
        detail: "多轮对局自动轮换发车顺位以消除内外道差异，每局结束后按第一至第八名完赛次序即时结算零和战力积分。",
        accent: "white",
      },
      {
        code: "04",
        title: "独立沙盒限时响应",
        badge: "单步 ≤ 5ms",
        detail: "每辆赛车均在独立断网沙盒进程中隔离运行，单次决策耗时严格限制在 5 毫秒以内，确保整场对决公平透明。",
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
      driverId: "uni",
      driverName: "小乖",
      officialColorId: 2,
      rigImageSrc: "renders/rigs/whiteknightxun__uni__c2.png",
      stepLabel: "8ms · 超人级",
      tier: "challenger",
      tierLabel: "王者",
      tierColor: "#F59E0B",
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
      driverId: "ethi",
      driverName: "葱头",
      officialColorId: 4,
      rigImageSrc: "renders/rigs/cottonxun__ethi__c4.png",
      stepLabel: "16ms · 职业级",
      tier: "challenger",
      tierLabel: "王者",
      tierColor: "#F59E0B",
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
      driverId: "dao",
      driverName: "皮蛋",
      officialColorId: 19,
      rigImageSrc: "renders/rigs/saberv1__dao__c19.png",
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
      driverId: "kephi",
      driverName: "胖墩",
      officialColorId: 8,
      rigImageSrc: "renders/rigs/plasmax_ext__kephi__c8.png",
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
      driverId: "mos",
      driverName: "小强",
      officialColorId: 1,
      rigImageSrc: "renders/rigs/burstxun__mos__c1.png",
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
      driverId: "dao",
      driverName: "皮蛋",
      officialColorId: 11,
      rigImageSrc: "renders/rigs/marathonxun__dao__c11.png",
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
      driverId: "marid",
      driverName: "蓝蓝",
      officialColorId: 10,
      rigImageSrc: "renders/rigs/paragonx__marid__c10.png",
      stepLabel: "32ms · 人类级",
      tier: "gold",
      tierLabel: "黄金",
      tierColor: "#EAB308",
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
      driverId: "dizni",
      driverName: "黑妞",
      officialColorId: 6,
      rigImageSrc: "renders/rigs/solidv1__dizni__c6.png",
      stepLabel: "16ms · 挑战者",
      tier: "gold",
      tierLabel: "黄金",
      tierColor: "#EAB308",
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
