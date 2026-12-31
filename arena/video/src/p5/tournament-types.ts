import {
  DEFAULT_P5_OPENER_PROPS,
  splitRacerWaves,
  type P5AudioConfig,
  type P5CtaInfo,
  type P5EventInfo,
  type P5FormatInfo,
  type P5Locale,
  type P5RacerItem,
  type P5TrackInfo,
  type P5VideoConfig,
} from "./types.ts";

export interface P5TournamentGroupMemberChip {
  seed: number;
  name: string;
  kart: string;
  kartId?: string;
  driverId?: string;
  driverName?: string;
  officialColorId?: number;
  rigImageSrc?: string;
  tier?: "challenger" | "diamond" | "platinum" | "gold" | "silver" | "bronze";
  tierLabel?: string;
  stepLabel?: string;
  statPrimary?: string;
  qualified?: boolean;
  eliminated?: boolean;
  rank?: number;
}

export interface P5TournamentGroupSummary {
  groupId: string;
  groupCode: string; // "A" | "B" | "C" | "D"
  groupTitle: string; // e.g. "初赛 A 组"
  advanceCount: number;
  status: "upcoming" | "just_finished" | "completed";
  trackName?: string;
  avgRating?: number;
  members: P5TournamentGroupMemberChip[];
}

export interface P5TournamentMatchScheduleItem {
  matchNumber: number;
  stageCode: string; // "GROUP A" | "GRAND FINAL"
  stageTitle: string; // "初赛 A 组" | "总决赛"
  isFinal: boolean;
  entrantCount: number;
  advanceCount?: number;
  ruleBadge: string; // e.g. "前 2 名晋级" | "冠军决胜局"
  avgRating?: number;
  track: P5TrackInfo;
}

export interface P5TournamentTierCountItem {
  tier: "challenger" | "diamond" | "platinum" | "gold" | "silver" | "bronze";
  tierLabel: string;
  count: number;
  minRating?: number;
  maxRating?: number;
}

export interface P5TournamentTopSeedItem extends P5RacerItem {
  seed: number;
  groupCode: string;
  groupTitle: string;
}

export interface P5TournamentProgressNode {
  id: string;
  shortLabel: string; // "A" | "B" | "C" | "D" | "FINAL"
  status: "done" | "active" | "upcoming";
}

export interface P5TournamentMasterOpenerProps {
  locale: P5Locale;
  event: P5EventInfo;
  track: P5TrackInfo;
  format: P5FormatInfo;
  totalEntrants: number;
  totalMatches: number;
  finalistCount: number;
  groups: P5TournamentGroupSummary[];
  matchSchedule?: P5TournamentMatchScheduleItem[];
  tierDistribution?: P5TournamentTierCountItem[];
  topSeeds?: P5TournamentTopSeedItem[];
  avgRating?: number;
  skipBracketAct?: boolean;
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

export interface P5TournamentHeatIntroProps {
  locale: P5Locale;
  event: P5EventInfo;
  track: P5TrackInfo;
  stageCode: string; // e.g. "GROUP A" | "GRAND FINAL"
  stageTitle: string; // e.g. "初赛 A 组" | "总决赛"
  matchNumber: number;
  totalMatches: number;
  advanceRuleLabel: string; // e.g. "本组前 2 名直通总决赛" | "8 强会师总决赛 · 一战决出总冠军"
  isFinal: boolean;
  racers: P5RacerItem[];
  cta: P5CtaInfo;
  progressNodes: P5TournamentProgressNode[];
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

export interface P5TournamentFinisherRow {
  rank: number;
  slot: number;
  name: string;
  division: "AI" | "HUMAN" | "TAS";
  kart: string;
  stepLabel: string;
  timeText: string; // e.g. "01:51.842" or "DNF"
  gapText?: string; // e.g. "WINNER" or "+0.34s"
  dnf?: boolean;
  qualified: boolean;
  originBadge?: string;
  avatarSrc?: string;
  kartId?: string;
  driverId?: string;
  driverName?: string;
  officialColorId?: number;
  rigImageSrc?: string;
  nameColorHex?: string;
  nameStrokeHex?: string;
  tier?: "challenger" | "diamond" | "platinum" | "gold" | "silver" | "bronze";
  tierLabel?: string;
}

export interface P5TournamentFinalistSlot {
  finalSlot: number; // 1..8
  locked: boolean;
  newlyLocked?: boolean;
  sourceLabel: string; // e.g. "A组 #1" or "等待 C 组 #1"
  name?: string;
  kart?: string;
  kartId?: string;
  driverId?: string;
  driverName?: string;
  officialColorId?: number;
  rigImageSrc?: string;
  tier?: "challenger" | "diamond" | "platinum" | "gold" | "silver" | "bronze";
  tierLabel?: string;
  division?: "AI" | "HUMAN" | "TAS";
  stepLabel?: string;
  timeText?: string;
  avatarSrc?: string;
}

export interface P5TournamentAdvancementProps {
  locale: P5Locale;
  event: P5EventInfo;
  track: P5TrackInfo;
  groupCode: string; // "A" | "B" | "C" | "D"
  stageTitle: string; // "初赛 A 组"
  matchNumber: number;
  totalMatches: number;
  advanceCount: number;
  lockedFinalistCount: number;
  totalFinalistSlots: number;
  standings: P5TournamentFinisherRow[];
  groups: P5TournamentGroupSummary[];
  finalistSlots: P5TournamentFinalistSlot[];
  progressNodes: P5TournamentProgressNode[];
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

export interface P5TournamentPodiumProps {
  locale: P5Locale;
  event: P5EventInfo;
  track: P5TrackInfo;
  totalEntrants: number;
  totalMatches: number;
  selfPlayCars?: number;
  standings: P5TournamentFinisherRow[];
  progressNodes: P5TournamentProgressNode[];
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

export function computeMasterOpenerTimeline(props: P5TournamentMasterOpenerProps) {
  const video = props?.video || DEFAULT_P5_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));

  const callingCardFrames = Math.round(3.6 * fps);
  const rulesFrames = Math.round(4.8 * fps);
  const bracketFrames = props?.skipBracketAct ? 0 : Math.round(5.8 * fps);

  const callingCardStart = 0;
  const rulesStart = callingCardStart + callingCardFrames;
  const bracketStart = rulesStart + rulesFrames;
  const totalFrames = bracketStart + bracketFrames;

  return {
    fps,
    width,
    height,
    callingCardStart,
    callingCardFrames,
    rulesStart,
    rulesFrames,
    bracketStart,
    bracketFrames,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export function computeHeatIntroTimeline(
  props: P5TournamentHeatIntroProps,
  options?: { maxPerWave?: number; singlePage?: boolean }
) {
  const video = props?.video || DEFAULT_P5_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));

  const maxPerWave = options?.maxPerWave ?? 4;
  const singlePage = Boolean(options?.singlePage);
  const racerList = props?.racers || [];
  const waves = splitRacerWaves(racerList, maxPerWave);
  const waveCount = Math.max(1, waves.length);

  const overrides = video.actDurationsSec || {};
  const bannerFrames = singlePage ? 0 : Math.round(2.3 * fps);
  const waveSec = singlePage
    ? waveCount === 1 && racerList.length > 4
      ? 5.8
      : 5.0
    : waveCount === 1 && racerList.length > 4
      ? 5.4
      : waveCount === 1
        ? 4.6
        : 4.4;
  const waveFrames = Math.round(waveSec * fps);
  const rosterTotalFrames = waveFrames * waveCount;
  const countdownFrames =
    Number(overrides.countdown) > 0
      ? Math.round(Number(overrides.countdown) * fps)
      : 0;

  const bannerStart = 0;
  const rosterStart = bannerStart + bannerFrames;
  const countdownStart = rosterStart + rosterTotalFrames;
  const totalFrames = countdownStart + countdownFrames;

  return {
    fps,
    width,
    height,
    waves,
    waveCount,
    bannerStart,
    bannerFrames,
    rosterStart,
    waveFrames,
    rosterTotalFrames,
    countdownStart,
    countdownFrames,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export function computeAdvancementTimeline(props: P5TournamentAdvancementProps) {
  const video = props?.video || DEFAULT_P5_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));

  const stampBoardFrames = Math.round(4.4 * fps);
  const bracketLockFrames = Math.round(4.4 * fps);
  const stampBoardStart = 0;
  const bracketLockStart = stampBoardStart + stampBoardFrames;
  const totalFrames = bracketLockStart + bracketLockFrames;

  return {
    fps,
    width,
    height,
    stampBoardStart,
    stampBoardFrames,
    bracketLockStart,
    bracketLockFrames,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export function computePodiumTimeline(props: P5TournamentPodiumProps) {
  const video = props?.video || DEFAULT_P5_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));
  const totalFrames = Math.round(7.0 * fps);

  return {
    fps,
    width,
    height,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export const DEFAULT_TOURNAMENT_GROUPS_PREVIEW: P5TournamentGroupSummary[] = [
  {
    groupId: "group-a",
    groupCode: "A",
    groupTitle: "初赛 A 组",
    advanceCount: 2,
    status: "just_finished",
    trackName: "城镇 高速公路",
    avgRating: 1582,
    members: [
      { seed: 1, name: "veloce_rl", kart: "光明骑士 迅", statPrimary: "1768 PTS", qualified: true, rank: 1 },
      { seed: 8, name: "RuleBot_Zero", kart: "合金 V1", statPrimary: "1632 PTS", qualified: true, rank: 2 },
      { seed: 9, name: "DriftPulse", kart: "尖锋 V1", statPrimary: "1618 PTS", eliminated: true, rank: 3 },
      { seed: 16, name: "KuroLine", kart: "马拉松 迅", statPrimary: "1559 PTS", eliminated: true, rank: 4 },
      { seed: 17, name: "VectorApex", kart: "棉花糖 迅", statPrimary: "1551 PTS", eliminated: true, rank: 5 },
      { seed: 24, name: "NeonClutch", kart: "尖锋 V1", statPrimary: "1509 PTS", eliminated: true, rank: 6 },
      { seed: 25, name: "SlipZero", kart: "马拉松 迅", statPrimary: "1505 PTS", eliminated: true, rank: 7 },
      { seed: 32, name: "RookiePPO", kart: "演示原型车 S1", statPrimary: "1484 PTS", eliminated: true, rank: 8 },
    ],
  },
  {
    groupId: "group-b",
    groupCode: "B",
    groupTitle: "初赛 B 组",
    advanceCount: 2,
    status: "upcoming",
    trackName: "沙漠 旋转工地",
    avgRating: 1579,
    members: [
      { seed: 2, name: "ZeroBrake99", kart: "棉花糖 迅", statPrimary: "1735 PTS" },
      { seed: 7, name: "NitroValkyrie", kart: "游侠 X", statPrimary: "1645 PTS" },
      { seed: 10, name: "PhantomSAC", kart: "等离子 X EXT", statPrimary: "1609 PTS" },
      { seed: 15, name: "TurboMamba", kart: "光明骑士 迅", statPrimary: "1566 PTS" },
      { seed: 18, name: "CyberHairpin", kart: "尖锋 V1", statPrimary: "1544 PTS" },
      { seed: 23, name: "OmegaTire", kart: "棉花糖 迅", statPrimary: "1514 PTS" },
      { seed: 26, name: "RailRider", kart: "合金 V1", statPrimary: "1502 PTS" },
      { seed: 31, name: "GridGhost", kart: "马拉松 迅", statPrimary: "1487 PTS" },
    ],
  },
  {
    groupId: "group-c",
    groupCode: "C",
    groupTitle: "初赛 C 组",
    advanceCount: 2,
    status: "upcoming",
    trackName: "森林 发夹",
    avgRating: 1579,
    members: [
      { seed: 3, name: "ApexPhantom", kart: "尖锋 V1", statPrimary: "1712 PTS" },
      { seed: 6, name: "BoomhillMPC", kart: "马拉松 迅", statPrimary: "1660 PTS" },
      { seed: 11, name: "RedlineGRU", kart: "光明骑士 迅", statPrimary: "1598 PTS" },
      { seed: 14, name: "ExceedKing", kart: "游侠 X", statPrimary: "1574 PTS" },
      { seed: 19, name: "ShadowSteer", kart: "等离子 X EXT", statPrimary: "1538 PTS" },
      { seed: 22, name: "LateBraker", kart: "游侠 X", statPrimary: "1519 PTS" },
      { seed: 27, name: "CurbHopper", kart: "爆烈 迅", statPrimary: "1499 PTS" },
      { seed: 30, name: "DeltaBot", kart: "演示原型车 S1", statPrimary: "1490 PTS" },
    ],
  },
  {
    groupId: "group-d",
    groupCode: "D",
    groupTitle: "初赛 D 组",
    advanceCount: 2,
    status: "upcoming",
    trackName: "海盗 绝壁海湾",
    avgRating: 1579,
    members: [
      { seed: 4, name: "KuroDrift_AI", kart: "等离子 X EXT", statPrimary: "1694 PTS" },
      { seed: 5, name: "SlipstreamX", kart: "爆烈 迅", statPrimary: "1678 PTS" },
      { seed: 12, name: "MiragePPO", kart: "棉花糖 迅", statPrimary: "1590 PTS" },
      { seed: 13, name: "VortexLidar", kart: "爆烈 迅", statPrimary: "1581 PTS" },
      { seed: 20, name: "TrackHawk", kart: "合金 V1", statPrimary: "1531 PTS" },
      { seed: 21, name: "SparkNitro", kart: "爆烈 迅", statPrimary: "1525 PTS" },
      { seed: 28, name: "ZenithBC", kart: "游侠 X", statPrimary: "1496 PTS" },
      { seed: 29, name: "PulseZero", kart: "合金 V1", statPrimary: "1493 PTS" },
    ],
  },
];

export const DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS: P5TournamentMasterOpenerProps = {
  locale: "zh",
  event: {
    ...DEFAULT_P5_OPENER_PROPS.event,
    title: "32强淘汰赛",
    titleSub: "32 强满席集结 · 4 组初赛决出 8 强总决赛",
    roundLabel: "CHAMPIONSHIP · 分组晋级淘汰赛",
  },
  track: DEFAULT_P5_OPENER_PROPS.track,
  format: {
    ...DEFAULT_P5_OPENER_PROPS.format,
    leadSummary: "三十二强按战力种子蛇形均分四组，各组前两名会师总决赛，一战决出总冠军。",
    boardBadge: "32 强淘汰赛 · 4 组初赛 → 8 人总决赛",
  },
  totalEntrants: 32,
  totalMatches: 5,
  finalistCount: 8,
  avgRating: 1580,
  groups: DEFAULT_TOURNAMENT_GROUPS_PREVIEW.map((g) => ({ ...g, status: "upcoming" })),
  matchSchedule: [
    {
      matchNumber: 1,
      stageCode: "GROUP A",
      stageTitle: "初赛 A 组",
      isFinal: false,
      entrantCount: 8,
      advanceCount: 2,
      ruleBadge: "前 2 名晋级",
      avgRating: 1582,
      track: {
        ...DEFAULT_P5_OPENER_PROPS.track,
        id: "village_R01",
        name: "城镇 高速公路",
        laps: 2,
        difficulty: 2,
        minimapSrc: "minimaps/arena/village_R01.svg",
      },
    },
    {
      matchNumber: 2,
      stageCode: "GROUP B",
      stageTitle: "初赛 B 组",
      isFinal: false,
      entrantCount: 8,
      advanceCount: 2,
      ruleBadge: "前 2 名晋级",
      avgRating: 1579,
      track: {
        ...DEFAULT_P5_OPENER_PROPS.track,
        id: "desert_R01",
        name: "沙漠 旋转工地",
        laps: 2,
        difficulty: 4,
        minimapSrc: "minimaps/arena/desert_R01.svg",
      },
    },
    {
      matchNumber: 3,
      stageCode: "GROUP C",
      stageTitle: "初赛 C 组",
      isFinal: false,
      entrantCount: 8,
      advanceCount: 2,
      ruleBadge: "前 2 名晋级",
      avgRating: 1579,
      track: {
        ...DEFAULT_P5_OPENER_PROPS.track,
        id: "forest_R02",
        name: "森林 发夹",
        laps: 2,
        difficulty: 4,
        minimapSrc: "minimaps/arena/forest_R02.svg",
      },
    },
    {
      matchNumber: 4,
      stageCode: "GROUP D",
      stageTitle: "初赛 D 组",
      isFinal: false,
      entrantCount: 8,
      advanceCount: 2,
      ruleBadge: "前 2 名晋级",
      avgRating: 1579,
      track: {
        ...DEFAULT_P5_OPENER_PROPS.track,
        id: "pirate_R01",
        name: "海盗 绝壁海湾",
        laps: 2,
        difficulty: 4,
        minimapSrc: "minimaps/arena/pirate_R01.svg",
      },
    },
    {
      matchNumber: 5,
      stageCode: "GRAND FINAL",
      stageTitle: "总决赛",
      isFinal: true,
      entrantCount: 8,
      ruleBadge: "冠军决胜局",
      track: {
        ...DEFAULT_P5_OPENER_PROPS.track,
        id: "northeu_R01",
        name: "太空 蜿蜒跑道",
        laps: 1,
        difficulty: 5,
        minimapSrc: "minimaps/arena/northeu_R01.svg",
      },
    },
  ],
  tierDistribution: [
    { tier: "challenger", tierLabel: "王者", count: 2, minRating: 1735, maxRating: 1768 },
    { tier: "diamond", tierLabel: "钻石", count: 4, minRating: 1660, maxRating: 1712 },
    { tier: "platinum", tierLabel: "铂金", count: 6, minRating: 1590, maxRating: 1645 },
    { tier: "gold", tierLabel: "黄金", count: 8, minRating: 1531, maxRating: 1581 },
    { tier: "silver", tierLabel: "白银", count: 6, minRating: 1502, maxRating: 1525 },
    { tier: "bronze", tierLabel: "青铜", count: 6, minRating: 1484, maxRating: 1499 },
  ],
  topSeeds: DEFAULT_P5_OPENER_PROPS.racers.slice(0, 4).map((r, idx) => ({
    ...r,
    seed: idx + 1,
    groupCode: ["A", "B", "C", "D"][idx],
    groupTitle: `初赛 ${["A", "B", "C", "D"][idx]} 组`,
  })),
  audio: DEFAULT_P5_OPENER_PROPS.audio,
  video: DEFAULT_P5_OPENER_PROPS.video,
};

export const DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS: P5TournamentHeatIntroProps = {
  locale: "zh",
  event: DEFAULT_P5_OPENER_PROPS.event,
  track: DEFAULT_P5_OPENER_PROPS.track,
  stageCode: "GROUP A",
  stageTitle: "初赛 A 组",
  matchNumber: 1,
  totalMatches: 5,
  advanceRuleLabel: "本组前 2 名直通总决赛",
  isFinal: false,
  racers: DEFAULT_P5_OPENER_PROPS.racers,
  cta: DEFAULT_P5_OPENER_PROPS.cta,
  progressNodes: [
    { id: "A", shortLabel: "A组", status: "active" },
    { id: "B", shortLabel: "B组", status: "upcoming" },
    { id: "C", shortLabel: "C组", status: "upcoming" },
    { id: "D", shortLabel: "D组", status: "upcoming" },
    { id: "FINAL", shortLabel: "总决赛", status: "upcoming" },
  ],
  audio: DEFAULT_P5_OPENER_PROPS.audio,
  video: DEFAULT_P5_OPENER_PROPS.video,
};

export const DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS: P5TournamentAdvancementProps = {
  locale: "zh",
  event: DEFAULT_P5_OPENER_PROPS.event,
  track: DEFAULT_P5_OPENER_PROPS.track,
  groupCode: "A",
  stageTitle: "初赛 A 组",
  matchNumber: 1,
  totalMatches: 5,
  advanceCount: 2,
  lockedFinalistCount: 2,
  totalFinalistSlots: 8,
  standings: DEFAULT_P5_OPENER_PROPS.racers.map((r, idx) => ({
    rank: idx + 1,
    slot: r.slot,
    name: r.name,
    division: r.division,
    kart: r.kart,
    kartId: r.kartId,
    driverId: r.driverId,
    driverName: r.driverName,
    officialColorId: r.officialColorId,
    rigImageSrc: r.rigImageSrc,
    tier: r.tier as P5TournamentFinisherRow["tier"],
    tierLabel: r.tierLabel,
    stepLabel: r.stepLabel,
    timeText: `01:${51 + Math.floor(idx * 0.65)}.${String(120 + idx * 108).slice(0, 3)}`,
    gapText: idx === 0 ? "WINNER" : `+${(idx * 0.42).toFixed(2)}s`,
    qualified: idx < 2,
  })),
  groups: DEFAULT_TOURNAMENT_GROUPS_PREVIEW,
  finalistSlots: Array.from({ length: 8 }, (_, idx) => {
    if (idx < 2) {
      const r = DEFAULT_P5_OPENER_PROPS.racers[idx];
      return {
        finalSlot: idx + 1,
        locked: true,
        newlyLocked: true,
        sourceLabel: `A组 #${idx + 1}`,
        name: r.name,
        kart: r.kart,
        kartId: r.kartId,
        driverId: r.driverId,
        driverName: r.driverName,
        officialColorId: r.officialColorId,
        rigImageSrc: r.rigImageSrc,
        tier: r.tier as P5TournamentFinalistSlot["tier"],
        tierLabel: r.tierLabel,
        division: r.division,
        stepLabel: r.stepLabel,
        timeText: idx === 0 ? "01:51.120" : "01:51.540",
      };
    }
    const gCode = ["A", "B", "C", "D"][Math.floor(idx / 2)];
    const gRank = (idx % 2) + 1;
    return {
      finalSlot: idx + 1,
      locked: false,
      newlyLocked: false,
      sourceLabel: `等待 ${gCode}组 #${gRank}`,
    };
  }),
  progressNodes: [
    { id: "A", shortLabel: "A组", status: "done" },
    { id: "B", shortLabel: "B组", status: "upcoming" },
    { id: "C", shortLabel: "C组", status: "upcoming" },
    { id: "D", shortLabel: "D组", status: "upcoming" },
    { id: "FINAL", shortLabel: "总决赛", status: "upcoming" },
  ],
  audio: DEFAULT_P5_OPENER_PROPS.audio,
  video: DEFAULT_P5_OPENER_PROPS.video,
};

export const DEFAULT_TOURNAMENT_PODIUM_PROPS: P5TournamentPodiumProps = {
  locale: "zh",
  event: {
    ...DEFAULT_P5_OPENER_PROPS.event,
    title: "32强淘汰赛",
  },
  track: DEFAULT_P5_OPENER_PROPS.track,
  totalEntrants: 32,
  totalMatches: 5,
  standings: DEFAULT_P5_OPENER_PROPS.racers.map((r, idx) => ({
    rank: idx + 1,
    slot: r.slot,
    name: r.name,
    division: r.division,
    kart: r.kart,
    kartId: r.kartId,
    driverId: r.driverId,
    driverName: r.driverName,
    officialColorId: r.officialColorId,
    rigImageSrc: r.rigImageSrc,
    tier: r.tier as P5TournamentFinisherRow["tier"],
    tierLabel: r.tierLabel,
    stepLabel: r.stepLabel,
    timeText: `01:${50 + Math.floor(idx * 0.55)}.${String(840 - idx * 73).padStart(3, "0")}`,
    gapText: idx === 0 ? "CHAMPION" : `+${(idx * 0.37).toFixed(2)}s`,
    qualified: true,
    originBadge: `${["A", "B", "C", "D"][idx % 4]}组 #${idx < 4 ? 1 : 2}`,
  })),
  progressNodes: [
    { id: "A", shortLabel: "A组", status: "done" },
    { id: "B", shortLabel: "B组", status: "done" },
    { id: "C", shortLabel: "C组", status: "done" },
    { id: "D", shortLabel: "D组", status: "done" },
    { id: "FINAL", shortLabel: "总决赛", status: "done" },
  ],
  audio: DEFAULT_P5_OPENER_PROPS.audio,
  video: DEFAULT_P5_OPENER_PROPS.video,
};

export interface P5BroadcastOutroCardItem {
  code: string;
  badge: string;
  title: string;
  detail: string;
  footnote: string;
  accent?: "cobalt" | "emerald" | "vermilion";
}

export interface P5BroadcastOutroProps {
  locale: P5Locale;
  brandName: string;
  siteUrl: string;
  seasonBadge: string;
  cadenceBadge: string;
  eyebrow: string;
  headlineLine1: string;
  headlineLine2: string;
  lead: string;
  siteLabel: string;
  siteStatusBadge: string;
  qrBadge: string;
  qrTitle: string;
  qrPoints: string[];
  cards: P5BroadcastOutroCardItem[];
  durationSec?: number;
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

export function computeOutroTimeline(props: P5BroadcastOutroProps) {
  const video = props?.video || DEFAULT_P5_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));
  const sec =
    Number.isFinite(Number(props?.durationSec)) && Number(props?.durationSec) > 1.5
      ? Number(props.durationSec)
      : 5.5;
  const totalFrames = Math.round(sec * fps);

  return {
    fps,
    width,
    height,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export const DEFAULT_BROADCAST_OUTRO_PROPS: P5BroadcastOutroProps = {
  locale: "zh",
  brandName: "睿卡公开赛 · REKART ARENA",
  siteUrl: "https://arena.rekart.racing",
  seasonBadge: "常驻开放赛季进行中",
  cadenceBadge: "每月末 24:00 (UTC+8) 定榜存档",
  eyebrow: "NEXT RACE · 精彩对决持续上演",
  headlineLine1: "好戏每日上演，",
  headlineLine2: "下一席等你发车",
  lead:
    "前往官网免费观看每日高光与网页 3D 回放，零代码报名人机大战，或用普通电脑训练专属 AI 上榜。",
  siteLabel: "赛事官网",
  siteStatusBadge: "免费参赛 & 在线观赛",
  qrBadge: "SCAN TO VISIT",
  qrTitle: "扫码直达官网",
  qrPoints: [
    "看实时榜单与 3D 回放",
    "复制提示词 10 分钟训车",
    "10 秒匿名报名人机大战",
  ],
  cards: [
    {
      code: "01",
      badge: "每日 20:00 (UTC+8)",
      title: "常驻开战 · 每日回放",
      detail:
        "32 强对抗席位有新模型入池即于每日 20:00 连打四轮，官网每日更新高光对局与 141 图网页 3D 多视角回放。",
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
      detail:
        "不会写代码也能亲自上场，开赛第 60 天举办线上实时人机对决，与人类级至超人级最强 AI 同场较量。",
      footnote: "欢迎报名上阵，或分享给喜欢的主播踢馆",
      accent: "vermilion",
    },
  ],
  durationSec: 5.5,
  audio: DEFAULT_P5_OPENER_PROPS.audio,
  video: DEFAULT_P5_OPENER_PROPS.video,
};
