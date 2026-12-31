import {
  DEFAULT_P5_OPENER_PROPS,
  type P5AudioConfig,
  type P5EventInfo,
  type P5FormatInfo,
  type P5Locale,
  type P5RacerItem,
  type P5TrackInfo,
  type P5VideoConfig,
} from "../p5/types.ts";

export interface ArenaTimeTrialLapSplit {
  lap: number;
  durationMs: number;
  timeText: string;
  deltaToFastestMs?: number | null;
  isFastest?: boolean;
}

export interface ArenaTimeTrialTelemetry {
  finishTimeMs: number | null;
  finishTimeText: string;
  dnf?: boolean;
  maxSpeedKmh?: number | null;
  avgSpeedKmh?: number | null;
  lapSplits: ArenaTimeTrialLapSplit[];
  decisionStepDtMs: number;
  stepLabel: string;
  engineId?: string;
}

export interface ArenaTimeTrialBroadcastProps {
  schema?: "rekart-arena-time-trial/v1";
  locale: P5Locale;
  board: string;
  boardLabel: string;
  division: "AI" | "TAS" | "HUMAN";
  event: P5EventInfo;
  track: P5TrackInfo;
  racer: P5RacerItem;
  telemetry: ArenaTimeTrialTelemetry;
  coverIntroDurationSec?: number;
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

/**
 * Evergreen reusable Time Trial Rules Opener props (`ArenaTimeTrialRulesOpener`, default `4.8s`).
 * Deliberately excludes match-specific dynamic fields (date, track, team, kart) so the rendered
 * canonical MP4 can be disk-cached and stream-copied identically across every Time Trial video.
 */
export interface ArenaTimeTrialRulesOpenerProps {
  locale: P5Locale;
  brandName: string;
  siteUrl: string;
  format: P5FormatInfo;
  durationSec?: number;
  audio: P5AudioConfig;
  video: P5VideoConfig;
}

export function computeTimeTrialPosterSpec(
  props: ArenaTimeTrialBroadcastProps
) {
  const video = props?.video || DEFAULT_TIME_TRIAL_BROADCAST_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));
  return { fps, width, height };
}

export function computeTimeTrialCoverIntroTimeline(
  props: ArenaTimeTrialBroadcastProps
) {
  const { fps, width, height } = computeTimeTrialPosterSpec(props);
  const sec =
    Number.isFinite(Number(props?.coverIntroDurationSec)) &&
    Number(props?.coverIntroDurationSec) >= 1.0
      ? Number(props.coverIntroDurationSec)
      : 2.0;
  const totalFrames = Math.round(sec * fps);

  return {
    fps,
    width,
    height,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export function computeTimeTrialRulesOpenerTimeline(
  props: ArenaTimeTrialRulesOpenerProps
) {
  const video = props?.video || DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS.video;
  const fps = Math.max(24, Math.min(120, Math.round(Number(video.fps) || 60)));
  const width = Math.max(640, Math.round(Number(video.width) || 1920));
  const height = Math.max(360, Math.round(Number(video.height) || 1080));
  const sec =
    Number.isFinite(Number(props?.durationSec)) &&
    Number(props?.durationSec) >= 2.0
      ? Number(props.durationSec)
      : 4.8;
  const totalFrames = Math.round(sec * fps);

  return {
    fps,
    width,
    height,
    totalFrames,
    totalSec: Number((totalFrames / fps).toFixed(3)),
  };
}

export interface TimeTrialLocalizedCopy {
  stageHeader: string;
  finishBadge: string;
  dnfTitle: string;
  lapsUnit: (n: number) => string;
  divisionFull: (div: "AI" | "TAS" | "HUMAN") => string;
  stepDesc: (stepLabel: string) => string;
  trackSectionLabel: string;
}

export function getTimeTrialCopy(locale: P5Locale = "zh"): TimeTrialLocalizedCopy {
  if (locale === "en") {
    return {
      stageHeader: "OFFICIAL TIME TRIAL",
      finishBadge: "OFFICIAL TIME",
      dnfTitle: "DID NOT FINISH",
      lapsUnit: (n) => `${n} ${n === 1 ? "LAP" : "LAPS"}`,
      divisionFull: (div) =>
        div === "TAS"
          ? "TAS OPEN-LOOP"
          : div === "HUMAN"
            ? "HUMAN DRIVER"
            : "LIVE CLOSED-LOOP AI",
      stepDesc: (stepLabel) => `${stepLabel} STEP`,
      trackSectionLabel: "TARGET CIRCUIT",
    };
  }
  if (locale === "ko") {
    return {
      stageHeader: "공식 타임어택",
      finishBadge: "공식 완주 기록",
      dnfTitle: "미완주 · DID NOT FINISH",
      lapsUnit: (n) => `${n}랩`,
      divisionFull: (div) =>
        div === "TAS"
          ? "TAS 오픈루프 스크립트"
          : div === "HUMAN"
            ? "인간 드라이버"
            : "실시간 폐루프 AI",
      stepDesc: (stepLabel) => `${stepLabel} 결정 주기`,
      trackSectionLabel: "도전 트랙 · CIRCUIT",
    };
  }
  return {
    stageHeader: "TIME TRIAL · 官方计时赛",
    finishBadge: "完赛成绩 · FINISH TIME",
    dnfTitle: "DID NOT FINISH · 未完赛",
    lapsUnit: (n) => `${n} 圈`,
    divisionFull: (div) =>
      div === "TAS"
        ? "TAS 开环脚本"
        : div === "HUMAN"
          ? "人类车手"
          : "AI 实时闭环",
    stepDesc: (stepLabel) => `${stepLabel} 决策周期`,
    trackSectionLabel: "计时赛道 · CIRCUIT",
  };
}

export function resolveArenaTimeTrialProps(
  rawProps?: Partial<ArenaTimeTrialBroadcastProps>
): ArenaTimeTrialBroadcastProps {
  const audioBgm = rawProps?.audio?.bgmSrc;
  const resolvedBgm =
    !audioBgm || audioBgm === "audio/p5/p5-acid-jazz-bgm.wav"
      ? "audio/arena/arena-telemetry-bgm.wav"
      : audioBgm;

  return {
    ...DEFAULT_TIME_TRIAL_BROADCAST_PROPS,
    ...rawProps,
    event: {
      ...DEFAULT_TIME_TRIAL_BROADCAST_PROPS.event,
      ...(rawProps?.event || {}),
    },
    track: {
      ...DEFAULT_TIME_TRIAL_BROADCAST_PROPS.track,
      ...(rawProps?.track || {}),
    },
    racer: {
      ...DEFAULT_TIME_TRIAL_BROADCAST_PROPS.racer,
      ...(rawProps?.racer || {}),
    },
    telemetry: {
      ...DEFAULT_TIME_TRIAL_BROADCAST_PROPS.telemetry,
      ...(rawProps?.telemetry || {}),
      lapSplits: Array.isArray(rawProps?.telemetry?.lapSplits)
        ? rawProps.telemetry.lapSplits
        : DEFAULT_TIME_TRIAL_BROADCAST_PROPS.telemetry.lapSplits,
    },
    audio: {
      ...DEFAULT_TIME_TRIAL_BROADCAST_PROPS.audio,
      ...(rawProps?.audio || {}),
      bgmSrc: resolvedBgm,
    },
    video: {
      ...DEFAULT_TIME_TRIAL_BROADCAST_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };
}

export const DEFAULT_TIME_TRIAL_BROADCAST_PROPS: ArenaTimeTrialBroadcastProps = {
  schema: "rekart-arena-time-trial/v1",
  locale: "zh",
  board: "single_tt",
  boardLabel: "单图计时",
  division: "AI",
  event: {
    brandName: "睿卡公开赛 · REKART ARENA",
    siteUrl: "https://arena.rekart.racing",
    eyebrow: "OFFICIAL TIME TRIAL · DETERMINISTIC LOCKSTEP",
    title: "极限计时赛",
    titleSub: "单图计时 · AI 实时闭环 · 16ms 决策",
    roundLabel: "TIME TRIAL · 单图计时",
    dateStamp: "2026-12-25",
    dayOfWeek: "FRI",
    timeOfDay: "",
  },
  track: {
    ...DEFAULT_P5_OPENER_PROPS.track,
    id: "village_R01",
    name: "城镇 高速公路",
    subName: "VILLAGE EXPRESSWAY",
    difficulty: 2,
    laps: 2,
    physicsHz: 125,
    minimapSrc: "minimaps/arena/village_R01.svg",
  },
  racer: {
    slot: 1,
    name: "veloce_rl",
    division: "AI",
    kartId: "whiteknightxun",
    kart: "光明骑士 迅 (whiteknightxun)",
    driverId: "uni",
    driverName: "小乖",
    officialColorId: 2,
    rigImageSrc: "renders/rigs/whiteknightxun__uni__c2.png",
    stepLabel: "16ms",
    statPrimary: "01:44.824",
    highlight: true,
  },
  telemetry: {
    finishTimeMs: 104824,
    finishTimeText: "01:44.824",
    dnf: false,
    maxSpeedKmh: 294.6,
    avgSpeedKmh: 214.3,
    lapSplits: [
      {
        lap: 1,
        durationMs: 53412,
        timeText: "00:53.412",
        deltaToFastestMs: 2000,
        isFastest: false,
      },
      {
        lap: 2,
        durationMs: 51412,
        timeText: "00:51.412",
        deltaToFastestMs: 0,
        isFastest: true,
      },
    ],
    decisionStepDtMs: 16,
    stepLabel: "16ms",
    engineId: "rekart_phys",
  },
  coverIntroDurationSec: 2.0,
  audio: {
    ...DEFAULT_P5_OPENER_PROPS.audio,
    bgmSrc: "audio/arena/arena-telemetry-bgm.wav",
  },
  video: {
    width: 1920,
    height: 1080,
    fps: 60,
  },
};

export const DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS: ArenaTimeTrialRulesOpenerProps =
  {
    locale: "zh",
    brandName: "睿卡公开赛 · REKART ARENA",
    siteUrl: "https://arena.rekart.racing",
    format: {
      heading: "计时赛制",
      subheading: "DETERMINISTIC TIME ATTACK",
      leadSummary:
        "单车在零随机干扰的确定性物理环境中极限刷圈，以最快完赛成绩冲击六档官方段位。",
      boardBadge: "极限计时赛 · 六档官方段位",
      footerTicker:
        "睿卡公开赛 · REKART ARENA ★ 8MS DETERMINISTIC LOCKSTEP ★ 7-KEY INPUTS ★ AUTO PERTURBATION TAS AUDIT ★ FULL .KSVX REPLAY",
      rules: [
        {
          code: "01",
          title: "单车极限确定性刷圈",
          badge: "零随机干扰",
          detail:
            "全程排除一切随机干扰，在完全一致的物理条件下凭纯粹走线与控车实力冲击青铜至王者六档段位。",
          accent: "red",
        },
        {
          code: "02",
          title: "统一七键与自选周期",
          badge: "8ms / 16ms / 32ms",
          detail:
            "赛车以 8 毫秒步长推进，选手可自由选择 8 毫秒整数倍的决策间隔，各间隔最佳成绩独立计入榜单。",
          accent: "yellow",
        },
        {
          code: "03",
          title: "发车微扰自动识别脚本",
          badge: "AI / TAS 分流",
          detail:
            "裁判系统自动在发车阶段施加微小位置与角度偏移，根据纠偏完赛表现自动区分实时闭环 AI 与背板脚本。",
          accent: "white",
        },
        {
          code: "04",
          title: "全量遥测回放公开可查",
          badge: "OPEN KSVX",
          detail:
            "每局完整导出逐帧位姿、三维速度、集气状态与按键序列，所有玩家均可随时在回放剧场复盘核验。",
          accent: "cyan",
        },
      ],
    },
    durationSec: 4.8,
    audio: {
      ...DEFAULT_P5_OPENER_PROPS.audio,
      bgmSrc: "audio/arena/arena-telemetry-bgm.wav",
    },
    video: {
      width: 1920,
      height: 1080,
      fps: 60,
    },
  };
