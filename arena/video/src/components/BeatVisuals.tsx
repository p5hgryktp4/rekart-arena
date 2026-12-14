import React from "react";
import {
  AbsoluteFill,
  OffthreadVideo,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { evaluateDrivingDemoFrame } from "../../../portal/driving-demo-3d.js";
import { BrandMark } from "./BrandMark";
import { DrivingDemo3DCanvas } from "./DrivingDemo3DCanvas";
import { COLORS, FONTS, SPRING_POP, SPRING_SMOOTH, SPRING_SNAPPY } from "../theme";

export interface BeatVisualSpec {
  kind: "clip" | "bumper" | "demo" | "card";
  clipSrc?: string;
  clipStartSec?: number;
  badge?: string;
  eyebrow?: string;
  giant?: string;
  giantSub?: string;
  unit?: string;
  sub?: string;
  accent?: "cobalt" | "vermilion" | "emerald";
  variant?: string;
  strikeText?: string;
  pills?: string[];
  wipe?: number;
  leftLabel?: string;
  rightLabel?: string;
  leftTitle?: string;
  leftSub?: string;
  rightTitle?: string;
  rightSub?: string;
  activeStage?: number;
  targetVal?: number;
  barPct?: number;
}

const ACCENT_MAP = {
  cobalt: { main: COLORS.cobalt, ink: COLORS.cobalt, soft: COLORS.cobaltSoft, border: COLORS.cobaltBorder },
  vermilion: { main: COLORS.vermilion, ink: COLORS.vermilion, soft: COLORS.vermilionSoft, border: COLORS.vermilionBorder },
  emerald: { main: COLORS.emerald, ink: COLORS.emeraldInk, soft: COLORS.emeraldSoft, border: COLORS.emeraldBorder },
};

type LocaleKey = "zh" | "en" | "ko";

const UI_STRINGS: Record<
  LocaleKey,
  {
    humanTitle: string;
    humanSub: string;
    aiTitle: string;
    aiSub: string;
    keys: {
      shift: string;
      ctrl: string;
      alt: string;
      up: string;
      left: string;
      down: string;
      right: string;
    };
    sharedKeysFooter: string;
    liveKeysFooter: string;
    yourPc: string;
    aiModel: string;
    judgeServer: string;
    lockStep1: string;
    lockStep2: string;
    inviteTags: string[];
    tiersTitle: string;
    tiers: Array<{ label: string; color: string; ink: string }>;
    calendarHeader: string;
    gpuRows: Array<{ label: string; val: string; pct: number; color: string }>;
    tracksUnit: string;
    pathA: string;
    pathB: string;
    copyPromptPill: (eyebrow?: string) => string;
    stage0Title: string;
    stage0Sub: string;
    stage1Title: string;
    stage1Sub: string;
  }
> = {
  zh: {
    humanTitle: "人",
    humanSub: "看画面开车",
    aiTitle: "AI",
    aiSub: "读数据开车",
    keys: { shift: "漂移", ctrl: "氮气", alt: "超载", up: "油门", left: "左", down: "刹", right: "右" },
    sharedKeysFooter: "共享完全相同的 7 个按键",
    liveKeysFooter: "实时按键同步演示",
    yourPc: "你的电脑",
    aiModel: "AI 模型",
    judgeServer: "评测服务器",
    lockStep1: "① 本地加密后再上传",
    lockStep2: "② 钥匙锁在第三方公正云端芯片 · 主办方也打不开",
    inviteTags: ["@ 职业车手来踢馆", "@ 竞速区主播", "@ 卡丁车老玩家", "@ 车队天花板"],
    tiersTitle: "青铜 → 王者 · 6 档段位",
    tiers: [
      { label: "青铜", color: "#b45309", ink: "#9a3412" },
      { label: "白银", color: "#94a3b8", ink: "#475569" },
      { label: "黄金", color: "#eab308", ink: "#a16207" },
      { label: "铂金", color: "#2dd4bf", ink: "#0d9488" },
      { label: "钻石", color: "#38bdf8", ink: "#0284c7" },
      { label: "王者", color: "#f59e0b", ink: "#b45309" },
    ],
    calendarHeader: "每月最后一天",
    gpuRows: [
      { label: "原版实时", val: "1×", pct: 2, color: COLORS.inkMuted },
      { label: "CPU 多核并行", val: "~20,000×", pct: 18, color: COLORS.emerald },
      { label: "GPU 超级并行", val: "~200,000×", pct: 100, color: COLORS.vermilion },
    ],
    tracksUnit: "张图",
    pathA: "路线 A",
    pathB: "路线 B",
    copyPromptPill: (eyebrow) => `${eyebrow || ""}提示词 → 丢给 AI 编程助手`,
    stage0Title: "阶段 0 · 10 天",
    stage0Sub: "匿名热身计时榜",
    stage1Title: "阶段 1 · 常驻开放",
    stage1Sub: "8 车对抗 + 硬件加密提交",
  },
  en: {
    humanTitle: "Human",
    humanSub: "Drives by sight",
    aiTitle: "AI",
    aiSub: "Drives by data",
    keys: { shift: "Drift", ctrl: "Nitro", alt: "Exceed", up: "Gas", left: "L", down: "Brk", right: "R" },
    sharedKeysFooter: "Both share the exact same 7 keys",
    liveKeysFooter: "Live 7-key input telemetry",
    yourPc: "Your PC",
    aiModel: "AI Model",
    judgeServer: "Judging Server",
    lockStep1: "1. Encrypted locally before upload",
    lockStep2: "2. Key sealed in neutral third-party cloud chip · Organizers locked out",
    inviteTags: ["@ Pro Racers", "@ Racing Streamers", "@ Kart Veterans", "@ Team Aces"],
    tiersTitle: "Bronze → Challenger · 6 Tiers",
    tiers: [
      { label: "Bronze", color: "#b45309", ink: "#9a3412" },
      { label: "Silver", color: "#94a3b8", ink: "#475569" },
      { label: "Gold", color: "#eab308", ink: "#a16207" },
      { label: "Platinum", color: "#2dd4bf", ink: "#0d9488" },
      { label: "Diamond", color: "#38bdf8", ink: "#0284c7" },
      { label: "Challenger", color: "#f59e0b", ink: "#b45309" },
    ],
    calendarHeader: "Last Day of Month",
    gpuRows: [
      { label: "Original Real-Time", val: "1×", pct: 2, color: COLORS.inkMuted },
      { label: "CPU Multi-Core", val: "~20,000×", pct: 18, color: COLORS.emerald },
      { label: "GPU Massive Parallel", val: "~200,000×", pct: 100, color: COLORS.vermilion },
    ],
    tracksUnit: "Tracks",
    pathA: "Path A",
    pathB: "Path B",
    copyPromptPill: (eyebrow) => `${eyebrow || "One-Click Copy"} → Paste into AI Coding Assistant`,
    stage0Title: "Stage 0 · 10 Days",
    stage0Sub: "Anonymous Warm-Up Time Trials",
    stage1Title: "Stage 1 · Always Open",
    stage1Sub: "8-Car Battles + Hardware-Encrypted Uploads",
  },
  ko: {
    humanTitle: "인간",
    humanSub: "화면을 보고 주행",
    aiTitle: "AI",
    aiSub: "데이터를 읽고 주행",
    keys: { shift: "드리프트", ctrl: "부스터", alt: "익시드", up: "가속", left: "좌", down: "브", right: "우" },
    sharedKeysFooter: "완전히 똑같은 7개 키를 공유",
    liveKeysFooter: "실시간 7키 입력 동기화 데모",
    yourPc: "내 컴퓨터",
    aiModel: "AI 모델",
    judgeServer: "심판 서버",
    lockStep1: "① 로컬에서 암호화 후 업로드",
    lockStep2: "② 열쇠는 제3자 공정 클라우드 칩 안 · 주최 측도 열 수 없음",
    inviteTags: ["@ 프로 선수 도전장", "@ 레이싱 스트리머", "@ 카트 고인물", "@ 팀 에이스"],
    tiersTitle: "브론즈 → 챌린저 · 6단계 티어",
    tiers: [
      { label: "브론즈", color: "#b45309", ink: "#9a3412" },
      { label: "실버", color: "#94a3b8", ink: "#475569" },
      { label: "골드", color: "#eab308", ink: "#a16207" },
      { label: "플래티넘", color: "#2dd4bf", ink: "#0d9488" },
      { label: "다이아", color: "#38bdf8", ink: "#0284c7" },
      { label: "챌린저", color: "#f59e0b", ink: "#b45309" },
    ],
    calendarHeader: "매달 마지막 날",
    gpuRows: [
      { label: "원본 실시간", val: "1×", pct: 2, color: COLORS.inkMuted },
      { label: "CPU 멀티코어 병렬", val: "~20,000×", pct: 18, color: COLORS.emerald },
      { label: "GPU 대규모 병렬", val: "~200,000×", pct: 100, color: COLORS.vermilion },
    ],
    tracksUnit: "개 트랙",
    pathA: "루트 A",
    pathB: "루트 B",
    copyPromptPill: (eyebrow) => `${eyebrow || "원클릭 복사"} → AI 코딩 어시스턴트에 붙여넣기`,
    stage0Title: "단계 0 · 10일",
    stage0Sub: "익명 워밍업 타임어택",
    stage1Title: "단계 1 · 상시 오픈",
    stage1Sub: "8인 대결 + 하드웨어 암호화 제출",
  },
};

function resolveLocale(locale?: string): LocaleKey {
  if (locale === "en" || locale === "ko") return locale;
  return "zh";
}

const CeramicGridBg: React.FC = () => (
  <>
    <div
      style={{
        position: "absolute",
        inset: 0,
        backgroundColor: COLORS.studio,
        backgroundImage: `linear-gradient(to right, rgba(5,9,20,0.04) 1px, transparent 1px),
           linear-gradient(to bottom, rgba(5,9,20,0.04) 1px, transparent 1px)`,
        backgroundSize: "72px 72px",
      }}
    />
    <div
      style={{
        position: "absolute",
        top: -260,
        right: -120,
        width: 900,
        height: 900,
        borderRadius: "50%",
        background: "radial-gradient(circle, rgba(0,68,255,0.09) 0%, rgba(0,68,255,0) 68%)",
      }}
    />
    <div
      style={{
        position: "absolute",
        bottom: -280,
        left: -140,
        width: 820,
        height: 820,
        borderRadius: "50%",
        background: "radial-gradient(circle, rgba(255,38,18,0.06) 0%, rgba(255,38,18,0) 68%)",
      }}
    />
  </>
);

const MinimalBrandCorner: React.FC = () => (
  <div
    style={{
      position: "absolute",
      top: 22,
      left: 34,
      display: "flex",
      alignItems: "center",
      gap: 14,
      zIndex: 15,
    }}
  >
    <BrandMark size={38} />
    <span style={{ fontSize: 30, fontWeight: 900, letterSpacing: "-0.025em", color: COLORS.ink }}>
      ReKart <span style={{ color: COLORS.cobalt }}>Arena</span>
    </span>
  </div>
);

const MiniKeyCap: React.FC<{
  label: string;
  sub?: string;
  active: boolean;
  tone?: "cobalt" | "vermilion" | "emerald" | "amber";
  wide?: boolean;
}> = ({ label, sub, active, tone = "cobalt", wide = false }) => {
  const bg = {
    cobalt: COLORS.cobalt,
    vermilion: COLORS.vermilion,
    emerald: COLORS.emerald,
    amber: COLORS.amber,
  }[tone];

  return (
    <div
      style={{
        minWidth: wide ? 196 : 126,
        height: 112,
        padding: "0 18px",
        borderRadius: 18,
        backgroundColor: active ? bg : COLORS.studio,
        border: active ? `2px solid ${bg}` : `2px solid ${COLORS.ruleStrong}`,
        boxShadow: active ? "0 10px 24px rgba(0, 68, 255, 0.25)" : "0 4px 0 rgba(5,9,20,0.08)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        transform: active ? "translateY(3px) scale(0.97)" : "none",
      }}
    >
      <div
        style={{
          fontFamily: FONTS.mono,
          fontSize: wide ? 34 : 44,
          fontWeight: 900,
          color: active ? "#ffffff" : COLORS.ink,
          lineHeight: 1.05,
        }}
      >
        {label}
      </div>
      {sub && (
        <div
          style={{
            fontSize: 26,
            fontWeight: 800,
            color: active ? "#ffffff" : COLORS.inkMuted,
            marginTop: 4,
          }}
        >
          {sub}
        </div>
      )}
    </div>
  );
};

export const BeatVisualCanvas: React.FC<{
  visual: BeatVisualSpec;
  beatDurationFrames: number;
  locale?: string;
}> = ({ visual, beatDurationFrames, locale }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const loc = resolveLocale(locale);
  const ui = UI_STRINGS[loc];

  const pop = spring({ fps, frame, config: SPRING_POP });
  const enter = spring({ fps, frame, config: SPRING_SNAPPY });
  const smooth = spring({ fps, frame, config: SPRING_SMOOTH });
  const accent = ACCENT_MAP[visual.accent || "cobalt"];

  // 1. FULL-SCREEN BRAND BUMPER (`intro-light.mp4` / `outro-light.mp4`)
  if (visual.kind === "bumper" && visual.clipSrc) {
    const srcSec = visual.clipSrc.includes("intro-light") ? 3.55 : 4.78;
    const beatSec = beatDurationFrames / fps;
    const rate = beatSec > srcSec ? Math.max(0.65, srcSec / beatSec) : 1;
    return (
      <AbsoluteFill style={{ backgroundColor: COLORS.studio }}>
        <OffthreadVideo
          src={staticFile(visual.clipSrc)}
          muted
          playbackRate={rate}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      </AbsoluteFill>
    );
  }

  // 2. REAL USER-CURATED 8-AI GAMEPLAY CLIP (`clip-1..6.mp4`) WITH GIANT LIGHT-GLASS OVERLAY
  if (visual.kind === "clip" && visual.clipSrc) {
    // Keep motion smooth with zero freeze-frame when beat exceeds shorter source clips (e.g., clip-2 = 2.67s)
    const clipDurations: Record<string, number> = {
      "footage/clip-1.mp4": 11.5,
      "footage/clip-2.mp4": 2.62,
      "footage/clip-3.mp4": 5.35,
      "footage/clip-4.mp4": 7.05,
      "footage/clip-5.mp4": 15.1,
      "footage/clip-6.mp4": 13.7,
    };
    const srcSec = clipDurations[visual.clipSrc] ?? 10;
    const startSec = visual.clipStartSec ?? 0;
    const availSec = Math.max(2.0, srcSec - startSec);
    const beatSec = beatDurationFrames / fps;
    const clipRate = beatSec > availSec ? Math.max(0.65, availSec / beatSec) : 1;
    return (
      <AbsoluteFill style={{ backgroundColor: COLORS.studio }}>
        <OffthreadVideo
          src={staticFile(visual.clipSrc)}
          startFrom={Math.round(startSec * fps)}
          muted
          playbackRate={clipRate}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />

        {/* Soft bottom lift for crisp light-theme typography legibility */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            background:
              "linear-gradient(180deg, rgba(255,255,255,0.12) 0%, rgba(255,255,255,0) 42%, rgba(246,248,252,0.72) 100%)",
          }}
        />

        {visual.badge && (
          <div
            style={{
              position: "absolute",
              top: 28,
              left: 34,
              padding: "16px 32px",
              borderRadius: 16,
              backgroundColor: "rgba(255, 255, 255, 0.95)",
              border: `3px solid ${accent.main}`,
              boxShadow: "0 12px 28px rgba(5, 9, 20, 0.16)",
              display: "flex",
              alignItems: "center",
              gap: 16,
              opacity: enter,
              transform: `translateY(${interpolate(enter, [0, 1], [-18, 0])}px)`,
            }}
          >
            <span
              style={{
                width: 16,
                height: 16,
                borderRadius: "50%",
                backgroundColor: accent.main,
              }}
            />
            <span style={{ fontSize: 36, fontWeight: 900, color: COLORS.ink }}>{visual.badge}</span>
          </div>
        )}

        {visual.giant && (
          <div
            style={{
              position: "absolute",
              left: 34,
              bottom: 36,
              maxWidth: "calc(100% - 68px)",
              padding: "28px 50px",
              borderRadius: 28,
              backgroundColor: "rgba(255, 255, 255, 0.96)",
              border: `4px solid ${accent.main}`,
              boxShadow: "0 20px 52px rgba(5, 9, 20, 0.22)",
              display: "flex",
              alignItems: "baseline",
              flexWrap: "wrap",
              gap: 26,
              opacity: pop,
              transform: `scale(${interpolate(pop, [0, 1], [0.88, 1])})`,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: (visual.giant?.length ?? 0) > 6 ? 104 : 172,
                fontWeight: 900,
                lineHeight: 0.95,
                letterSpacing: "-0.04em",
                color: accent.ink,
              }}
            >
              {visual.giant}
            </span>
            {(visual.giantSub || visual.sub) && (
              <span
                style={{
                  fontSize: ((visual.giantSub || visual.sub)?.length ?? 0) > 20 ? 46 : 64,
                  fontWeight: 900,
                  color: COLORS.ink,
                  letterSpacing: "-0.02em",
                }}
              >
                {visual.giantSub || visual.sub}
              </span>
            )}
          </div>
        )}
      </AbsoluteFill>
    );
  }

  // 3. LIVE PROCEDURAL 3D KART + 7-KEY DEMO BEATS
  if (visual.kind === "demo") {
    const startPhase = visual.variant === "first_car" ? 0.02 : visual.variant === "tt_x10" ? 0.22 : 0.14;
    const loopSeconds = 11.5;
    const u = (startPhase + frame / fps / loopSeconds) % 1;
    const simFrame = evaluateDrivingDemoFrame(u);
    const wipe = visual.wipe ?? 0.5;

    return (
      <AbsoluteFill style={{ fontFamily: FONTS.sans }}>
        <CeramicGridBg />
        <MinimalBrandCorner />

        <div
          style={{
            position: "relative",
            zIndex: 5,
            width: "100%",
            height: "100%",
            padding: "82px 30px 28px",
            display: "grid",
            gridTemplateColumns:
              visual.variant === "keys_focus" || visual.variant === "human_and_ai"
                ? "1.08fr 1fr"
                : "1fr",
            gap: 24,
          }}
        >
          {/* 3D Canvas Viewport */}
          <div
            style={{
              borderRadius: 28,
              overflow: "hidden",
              border: `3px solid ${COLORS.cobalt}`,
              boxShadow: "0 20px 52px rgba(0, 68, 255, 0.14)",
              position: "relative",
              backgroundColor: "#eef3fa",
            }}
          >
            <DrivingDemo3DCanvas
              width={1080}
              height={760}
              wipe={wipe}
              startPhase={startPhase}
              loopSeconds={loopSeconds}
            />

            {/* Variant Overlays on Top of 3D Viewport */}
            {visual.variant === "vs_split" && (
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "0 56px",
                }}
              >
                <div
                  style={{
                    padding: "38px 54px",
                    borderRadius: 28,
                    backgroundColor: "rgba(255,255,255,0.97)",
                    border: `4px solid ${COLORS.emerald}`,
                    boxShadow: "0 18px 46px rgba(5,9,20,0.16)",
                    fontSize: loc === "zh" ? 88 : 62,
                    fontWeight: 900,
                    color: COLORS.ink,
                    transform: `translateX(${interpolate(enter, [0, 1], [-40, 0])}px)`,
                  }}
                >
                  {visual.leftLabel}
                </div>
                <div
                  style={{
                    padding: "22px 42px",
                    borderRadius: 99,
                    backgroundColor: COLORS.vermilion,
                    color: "#ffffff",
                    fontFamily: FONTS.mono,
                    fontSize: 68,
                    fontWeight: 900,
                    transform: `scale(${pop})`,
                  }}
                >
                  VS
                </div>
                <div
                  style={{
                    padding: "38px 54px",
                    borderRadius: 28,
                    backgroundColor: "rgba(255,255,255,0.97)",
                    border: `4px solid ${COLORS.cobalt}`,
                    boxShadow: "0 18px 46px rgba(5,9,20,0.16)",
                    fontSize: loc === "zh" ? 88 : 62,
                    fontWeight: 900,
                    color: COLORS.cobalt,
                    transform: `translateX(${interpolate(enter, [0, 1], [40, 0])}px)`,
                  }}
                >
                  {visual.rightLabel}
                </div>
              </div>
            )}

            {(visual.variant === "cap_banner" || visual.variant === "tt_x10" || visual.variant === "first_car") && (
              <div
                style={{
                  position: "absolute",
                  left: 44,
                  bottom: 36,
                  padding: "28px 46px",
                  borderRadius: 26,
                  backgroundColor: "rgba(255,255,255,0.96)",
                  border: `4px solid ${
                    visual.variant === "cap_banner"
                      ? COLORS.vermilion
                      : visual.variant === "first_car"
                        ? COLORS.emerald
                        : COLORS.cobalt
                  }`,
                  boxShadow: "0 20px 52px rgba(5,9,20,0.18)",
                  transform: `scale(${interpolate(pop, [0, 1], [0.9, 1])})`,
                }}
              >
                <div
                  style={{
                    fontFamily: visual.variant === "tt_x10" ? FONTS.mono : FONTS.sans,
                    fontSize: 138,
                    fontWeight: 900,
                    lineHeight: 1,
                    color:
                      visual.variant === "cap_banner"
                        ? COLORS.vermilion
                        : visual.variant === "first_car"
                          ? COLORS.emeraldInk
                          : COLORS.cobalt,
                  }}
                >
                  {visual.giant}
                </div>
                {visual.sub && (
                  <div style={{ marginTop: 14, fontSize: 48, fontWeight: 800, color: COLORS.ink }}>
                    {visual.sub}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right Panel for 7-Key Focus or Human+AI Split */}
          {(visual.variant === "keys_focus" || visual.variant === "human_and_ai") && (
            <div
              style={{
                backgroundColor: COLORS.ceramic,
                borderRadius: 28,
                border: `3px solid ${COLORS.cobalt}`,
                boxShadow: "0 18px 46px rgba(5,9,20,0.08)",
                padding: "36px 34px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
              }}
            >
              {visual.variant === "human_and_ai" ? (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18 }}>
                  <div
                    style={{
                      padding: "26px 24px",
                      borderRadius: 22,
                      backgroundColor: COLORS.vermilionSoft,
                      border: `3px solid ${COLORS.vermilion}`,
                      textAlign: "center",
                    }}
                  >
                    <div style={{ fontSize: loc === "zh" ? 66 : 48, fontWeight: 900, color: COLORS.vermilion }}>
                      {ui.humanTitle}
                    </div>
                    <div style={{ fontSize: loc === "zh" ? 34 : 26, fontWeight: 800, color: COLORS.ink }}>
                      {ui.humanSub}
                    </div>
                  </div>
                  <div
                    style={{
                      padding: "26px 24px",
                      borderRadius: 22,
                      backgroundColor: COLORS.cobaltSoft,
                      border: `3px solid ${COLORS.cobalt}`,
                      textAlign: "center",
                    }}
                  >
                    <div style={{ fontSize: loc === "zh" ? 66 : 48, fontWeight: 900, color: COLORS.cobalt }}>
                      {ui.aiTitle}
                    </div>
                    <div style={{ fontSize: loc === "zh" ? 34 : 26, fontWeight: 800, color: COLORS.ink }}>
                      {ui.aiSub}
                    </div>
                  </div>
                </div>
              ) : (
                <div style={{ display: "flex", alignItems: "baseline", gap: 22 }}>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: 164,
                      fontWeight: 900,
                      lineHeight: 0.9,
                      color: COLORS.cobalt,
                    }}
                  >
                    {visual.giant}
                  </span>
                  <span style={{ fontSize: loc === "zh" ? 52 : 38, fontWeight: 900, color: COLORS.ink }}>
                    {visual.sub}
                  </span>
                </div>
              )}

              <div style={{ display: "flex", flexDirection: "column", gap: 20, alignItems: "center" }}>
                <div style={{ display: "flex", gap: 16 }}>
                  <MiniKeyCap label="SHIFT" sub={ui.keys.shift} active={Boolean(simFrame.keys.shift)} tone="amber" wide />
                  <MiniKeyCap label="CTRL" sub={ui.keys.ctrl} active={Boolean(simFrame.keys.ctrl)} tone="vermilion" wide />
                  <MiniKeyCap label="ALT" sub={ui.keys.alt} active={Boolean(simFrame.keys.exceed)} tone="emerald" wide />
                </div>
                <MiniKeyCap label="↑" sub={ui.keys.up} active={Boolean(simFrame.keys.up)} tone="cobalt" />
                <div style={{ display: "flex", gap: 16 }}>
                  <MiniKeyCap label="←" sub={ui.keys.left} active={Boolean(simFrame.keys.left)} tone="cobalt" />
                  <MiniKeyCap label="↓" sub={ui.keys.down} active={Boolean(simFrame.keys.down)} tone="cobalt" />
                  <MiniKeyCap label="→" sub={ui.keys.right} active={Boolean(simFrame.keys.right)} tone="cobalt" />
                </div>
              </div>

              <div
                style={{
                  textAlign: "center",
                  fontSize: loc === "zh" ? 38 : 30,
                  fontWeight: 900,
                  color: COLORS.cobalt,
                  padding: "18px 22px",
                  borderRadius: 16,
                  backgroundColor: COLORS.cobaltSoft,
                }}
              >
                {visual.variant === "human_and_ai" ? ui.sharedKeysFooter : ui.liveKeysFooter}
              </div>
            </div>
          )}
        </div>
      </AbsoluteFill>
    );
  }

  // 4. 200% ZOOMED SINGLE-FOCUS LIGHT CERAMIC MOTION GRAPHIC CARDS
  return (
    <AbsoluteFill style={{ fontFamily: FONTS.sans }}>
      <CeramicGridBg />
      <MinimalBrandCorner />

      <div
        style={{
          position: "relative",
          zIndex: 5,
          width: "100%",
          height: "100%",
          padding: "82px 32px 28px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        {/* VARIANT: HUMAN_AI_KEYS (Clean ceramic Human vs AI + live 7-key keyboard, zero 3D render) */}
        {visual.variant === "human_ai_keys" && (() => {
          const simFrame = evaluateDrivingDemoFrame((0.14 + frame / fps / 11.5) % 1);
          return (
            <div
              style={{
                width: "100%",
                height: "100%",
                backgroundColor: COLORS.ceramic,
                borderRadius: 34,
                border: `4px solid ${COLORS.cobalt}`,
                borderTop: `16px solid ${COLORS.cobalt}`,
                boxShadow: "0 22px 58px rgba(5, 9, 20, 0.08)",
                padding: "44px 56px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr auto 1fr", gap: 36, width: "100%", alignItems: "center" }}>
                <div
                  style={{
                    padding: "30px 36px",
                    borderRadius: 26,
                    backgroundColor: COLORS.vermilionSoft,
                    border: `4px solid ${COLORS.vermilion}`,
                    textAlign: "center",
                    transform: `translateX(${interpolate(enter, [0, 1], [-30, 0])}px)`,
                  }}
                >
                  <div style={{ fontSize: loc === "zh" ? 84 : 58, fontWeight: 900, color: COLORS.vermilion, lineHeight: 1.05 }}>
                    {ui.humanTitle}
                  </div>
                  <div style={{ marginTop: 8, fontSize: loc === "zh" ? 42 : 30, fontWeight: 800, color: COLORS.ink }}>
                    {ui.humanSub}
                  </div>
                </div>
                <div
                  style={{
                    padding: "20px 38px",
                    borderRadius: 99,
                    backgroundColor: COLORS.vermilion,
                    color: "#ffffff",
                    fontFamily: FONTS.mono,
                    fontSize: 60,
                    fontWeight: 900,
                    transform: `scale(${pop})`,
                  }}
                >
                  VS
                </div>
                <div
                  style={{
                    padding: "30px 36px",
                    borderRadius: 26,
                    backgroundColor: COLORS.cobaltSoft,
                    border: `4px solid ${COLORS.cobalt}`,
                    textAlign: "center",
                    transform: `translateX(${interpolate(enter, [0, 1], [30, 0])}px)`,
                  }}
                >
                  <div style={{ fontSize: loc === "zh" ? 84 : 58, fontWeight: 900, color: COLORS.cobalt, lineHeight: 1.05 }}>
                    {ui.aiTitle}
                  </div>
                  <div style={{ marginTop: 8, fontSize: loc === "zh" ? 42 : 30, fontWeight: 800, color: COLORS.ink }}>
                    {ui.aiSub}
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 20, alignItems: "center" }}>
                <div style={{ display: "flex", gap: 20 }}>
                  <MiniKeyCap label="SHIFT" sub={ui.keys.shift} active={Boolean(simFrame.keys.shift)} tone="amber" wide />
                  <MiniKeyCap label="CTRL" sub={ui.keys.ctrl} active={Boolean(simFrame.keys.ctrl)} tone="vermilion" wide />
                  <MiniKeyCap label="ALT" sub={ui.keys.alt} active={Boolean(simFrame.keys.exceed)} tone="emerald" wide />
                </div>
                <MiniKeyCap label="↑" sub={ui.keys.up} active={Boolean(simFrame.keys.up)} tone="cobalt" />
                <div style={{ display: "flex", gap: 20 }}>
                  <MiniKeyCap label="←" sub={ui.keys.left} active={Boolean(simFrame.keys.left)} tone="cobalt" />
                  <MiniKeyCap label="↓" sub={ui.keys.down} active={Boolean(simFrame.keys.down)} tone="cobalt" />
                  <MiniKeyCap label="→" sub={ui.keys.right} active={Boolean(simFrame.keys.right)} tone="cobalt" />
                </div>
              </div>

              <div
                style={{
                  width: "100%",
                  textAlign: "center",
                  fontSize: loc === "zh" ? 44 : 34,
                  fontWeight: 900,
                  color: COLORS.cobalt,
                  padding: "20px 28px",
                  borderRadius: 20,
                  backgroundColor: COLORS.cobaltSoft,
                }}
              >
                {visual.sub || ui.sharedKeysFooter}
              </div>
            </div>
          );
        })()}

        {/* VARIANT: VS_CARDS (Bold sunlit ceramic VS comparison, zero 3D render) */}
        {visual.variant === "vs_cards" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              display: "grid",
              gridTemplateColumns: "1fr auto 1fr",
              gap: 32,
              alignItems: "center",
            }}
          >
            <div
              style={{
                height: "100%",
                backgroundColor: COLORS.ceramic,
                borderRadius: 34,
                border: `4px solid ${COLORS.emerald}`,
                borderTop: `16px solid ${COLORS.emerald}`,
                boxShadow: "0 22px 58px rgba(5, 9, 20, 0.08)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 28,
                padding: "48px 44px",
                textAlign: "center",
                transform: `translateX(${interpolate(enter, [0, 1], [-40, 0])}px)`,
              }}
            >
              <div style={{ fontSize: loc === "zh" ? 128 : 82, fontWeight: 900, color: COLORS.ink, lineHeight: 1.08 }}>
                {visual.leftLabel}
              </div>
            </div>

            <div
              style={{
                padding: "26px 46px",
                borderRadius: 99,
                backgroundColor: COLORS.vermilion,
                color: "#ffffff",
                fontFamily: FONTS.mono,
                fontSize: 78,
                fontWeight: 900,
                boxShadow: "0 18px 46px rgba(255, 38, 18, 0.28)",
                transform: `scale(${pop})`,
              }}
            >
              VS
            </div>

            <div
              style={{
                height: "100%",
                backgroundColor: COLORS.ceramic,
                borderRadius: 34,
                border: `4px solid ${COLORS.cobalt}`,
                borderTop: `16px solid ${COLORS.cobalt}`,
                boxShadow: "0 22px 58px rgba(5, 9, 20, 0.08)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 28,
                padding: "48px 44px",
                textAlign: "center",
                transform: `translateX(${interpolate(enter, [0, 1], [40, 0])}px)`,
              }}
            >
              <div style={{ fontSize: loc === "zh" ? 128 : 82, fontWeight: 900, color: COLORS.cobalt, lineHeight: 1.08 }}>
                {visual.rightLabel}
              </div>
            </div>
          </div>
        )}

        {/* VARIANT: HERO */}
        {visual.variant === "hero" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${accent.main}`,
              borderTop: `16px solid ${accent.main}`,
              boxShadow: "0 22px 58px rgba(5, 9, 20, 0.08)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 44,
              textAlign: "center",
              padding: "48px 56px",
              opacity: enter,
              transform: `scale(${interpolate(enter, [0, 1], [0.96, 1])})`,
            }}
          >
            {visual.eyebrow && (
              <div
                style={{
                  padding: "16px 40px",
                  borderRadius: 99,
                  backgroundColor: accent.soft,
                  border: `3px solid ${accent.border}`,
                  fontSize: 46,
                  fontWeight: 900,
                  color: accent.ink,
                }}
              >
                {visual.eyebrow}
              </div>
            )}
            <div
              style={{
                fontSize: (visual.giant?.length ?? 0) > 10 ? 132 : (visual.giant?.length ?? 0) > 6 ? 168 : 204,
                fontWeight: 900,
                lineHeight: 1.05,
                letterSpacing: "-0.035em",
                color: COLORS.ink,
              }}
            >
              {visual.giant}
            </div>
            {visual.sub && (
              <div style={{ fontSize: 58, fontWeight: 800, color: COLORS.inkBody, lineHeight: 1.28 }}>
                {visual.sub}
              </div>
            )}
          </div>
        )}

        {/* VARIANT: GIANT_NUM */}
        {visual.variant === "giant_num" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${accent.main}`,
              borderTop: `16px solid ${accent.main}`,
              boxShadow: "0 22px 58px rgba(5, 9, 20, 0.08)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 36,
              textAlign: "center",
              padding: "40px 56px",
            }}
          >
            {visual.eyebrow && (
              <div
                style={{
                  padding: "16px 40px",
                  borderRadius: 99,
                  backgroundColor: accent.soft,
                  border: `3px solid ${accent.border}`,
                  fontSize: 46,
                  fontWeight: 900,
                  color: accent.ink,
                }}
              >
                {visual.eyebrow}
              </div>
            )}
            <div
              style={{
                display: "flex",
                alignItems: "baseline",
                gap: 22,
                transform: `scale(${interpolate(pop, [0, 1], [0.84, 1])})`,
              }}
            >
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 300,
                  fontWeight: 900,
                  lineHeight: 0.9,
                  letterSpacing: "-0.05em",
                  color: accent.ink,
                }}
              >
                {visual.giant}
              </span>
              {visual.unit && (
                <span style={{ fontSize: 108, fontWeight: 900, color: COLORS.ink }}>
                  {visual.unit}
                </span>
              )}
            </div>
            {visual.sub && (
              <div style={{ fontSize: 58, fontWeight: 800, color: COLORS.inkBody, lineHeight: 1.25 }}>
                {visual.sub}
              </div>
            )}
          </div>
        )}

        {/* VARIANT: STRIKE (Slash-out old way -> reveal core truth) */}
        {visual.variant === "strike" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${accent.main}`,
              borderTop: `16px solid ${accent.main}`,
              boxShadow: "0 22px 58px rgba(5, 9, 20, 0.08)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 54,
              padding: "44px 56px",
            }}
          >
            <div style={{ position: "relative", display: "inline-block" }}>
              <span style={{ fontSize: 92, fontWeight: 900, color: COLORS.inkMuted }}>
                {visual.strikeText}
              </span>
              <div
                style={{
                  position: "absolute",
                  left: -24,
                  right: -24,
                  top: "50%",
                  height: 16,
                  borderRadius: 99,
                  backgroundColor: COLORS.vermilion,
                  transform: `scaleX(${interpolate(frame, [4, 18], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}) rotate(-2deg)`,
                  transformOrigin: "left center",
                }}
              />
            </div>

            <div
              style={{
                fontSize: (visual.giant?.length ?? 0) > 14 ? 116 : (visual.giant?.length ?? 0) > 7 ? 148 : 196,
                fontWeight: 900,
                lineHeight: 1.04,
                letterSpacing: "-0.035em",
                color: accent.ink,
                textAlign: "center",
                transform: `scale(${interpolate(pop, [0, 1], [0.88, 1])})`,
              }}
            >
              {visual.giant}
            </div>

            {visual.sub && (
              <div style={{ fontSize: 56, fontWeight: 800, color: COLORS.inkBody, textAlign: "center" }}>
                {visual.sub}
              </div>
            )}
          </div>
        )}

        {/* VARIANT: THREE_TROUBLES / THREE_FILES */}
        {(visual.variant === "three_troubles" || visual.variant === "three_files") && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${accent.main}`,
              borderTop: `16px solid ${accent.main}`,
              boxShadow: "0 22px 58px rgba(5, 9, 20, 0.08)",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 36,
              padding: "46px 54px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 142, fontWeight: 900, color: COLORS.ink, letterSpacing: "-0.03em", lineHeight: 1 }}>
                {visual.giant}
              </div>
              {visual.eyebrow && (
                <span
                  style={{
                    padding: "16px 34px",
                    borderRadius: 99,
                    backgroundColor: accent.soft,
                    fontSize: 42,
                    fontWeight: 900,
                    color: accent.ink,
                  }}
                >
                  {visual.eyebrow}
                </span>
              )}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 28, flex: 1 }}>
              {(visual.pills || []).map((p, idx) => {
                const stagger = Math.round((beatDurationFrames * (idx + 0.12)) / 3.4);
                const pillPop = spring({
                  fps,
                  frame: Math.max(0, frame - (visual.variant === "three_troubles" ? stagger : idx * 6)),
                  config: SPRING_POP,
                });
                const colors = [COLORS.cobalt, COLORS.vermilion, COLORS.emeraldInk];
                const c = colors[idx] || COLORS.cobalt;
                const lines = p.split("\n").map((s) => s.trim()).filter(Boolean);
                return (
                  <div
                    key={p}
                    style={{
                      opacity: Math.max(0.22, pillPop),
                      transform: `translateY(${interpolate(pillPop, [0, 1], [32, 0])}px)`,
                      borderRadius: 28,
                      backgroundColor: COLORS.studio,
                      border: `4px solid ${c}`,
                      borderTop: `16px solid ${c}`,
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 20,
                      padding: "32px 28px",
                      textAlign: "center",
                    }}
                  >
                    <div
                      style={{
                        fontFamily: visual.variant === "three_files" ? FONTS.mono : FONTS.sans,
                        fontSize:
                          visual.variant === "three_files"
                            ? loc === "zh" ? 50 : 40
                            : lines.length > 1
                              ? loc === "zh" ? 68 : 50
                              : loc === "zh" ? 66 : 52,
                        fontWeight: 900,
                        lineHeight: 1.18,
                        color: lines.length > 1 ? c : COLORS.ink,
                        wordBreak: "break-word",
                      }}
                    >
                      {lines[0]}
                    </div>
                    {lines.slice(1).map((subLine) => (
                      <div
                        key={subLine}
                        style={{
                          fontSize: loc === "zh" ? 44 : 36,
                          fontWeight: 800,
                          lineHeight: 1.25,
                          color: COLORS.inkBody,
                          wordBreak: "break-word",
                        }}
                      >
                        {subLine}
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* VARIANT: GRID_32 */}
        {visual.variant === "grid_32" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.cobalt}`,
              borderTop: `16px solid ${COLORS.cobalt}`,
              padding: "44px 52px",
              display: "grid",
              gridTemplateColumns: "0.82fr 1.18fr",
              gap: 44,
              alignItems: "center",
            }}
          >
            <div>
              <div style={{ fontSize: 42, fontWeight: 900, color: COLORS.cobalt, marginBottom: 14 }}>
                {visual.eyebrow}
              </div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontSize: 276,
                  fontWeight: 900,
                  lineHeight: 0.88,
                  color: COLORS.cobalt,
                }}
              >
                32
              </div>
              <div style={{ marginTop: 26, fontSize: 50, fontWeight: 800, color: COLORS.ink, lineHeight: 1.28 }}>
                {visual.sub}
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(8, 1fr)", gap: 16 }}>
              {Array.from({ length: 32 }).map((_, i) => {
                const lit = frame >= i * 1.4;
                return (
                  <div
                    key={i}
                    style={{
                      height: 146,
                      borderRadius: 18,
                      backgroundColor: lit ? COLORS.cobalt : COLORS.studio,
                      border: `3px solid ${lit ? COLORS.cobalt : COLORS.ruleStrong}`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontFamily: FONTS.mono,
                      fontSize: 34,
                      fontWeight: 900,
                      color: lit ? "#ffffff" : COLORS.inkMuted,
                    }}
                  >
                    {String(i + 1).padStart(2, "0")}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* VARIANT: TRANSFER_ASK */}
        {visual.variant === "transfer_ask" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.vermilion}`,
              borderTop: `16px solid ${COLORS.vermilion}`,
              padding: "52px 56px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div style={{ fontSize: 46, fontWeight: 900, color: COLORS.vermilion }}>{visual.eyebrow}</div>

            <div style={{ display: "flex", alignItems: "center", gap: 48, width: "100%", justifyContent: "center" }}>
              <div
                style={{
                  padding: "40px 58px",
                  borderRadius: 28,
                  backgroundColor: COLORS.studio,
                  border: `4px solid ${COLORS.ink}`,
                  fontSize: 56,
                  fontWeight: 900,
                }}
              >
                {ui.yourPc}
              </div>
              <div style={{ position: "relative", width: 420, height: 16, backgroundColor: COLORS.ceramicSubtle, borderRadius: 99 }}>
                <div
                  style={{
                    position: "absolute",
                    left: `${interpolate(frame, [4, 40], [0, 68], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}%`,
                    top: -32,
                    padding: "14px 28px",
                    borderRadius: 14,
                    backgroundColor: COLORS.cobalt,
                    color: "#ffffff",
                    fontFamily: FONTS.mono,
                    fontSize: 36,
                    fontWeight: 900,
                    whiteSpace: "nowrap",
                  }}
                >
                  {ui.aiModel}
                </div>
              </div>
              <div
                style={{
                  padding: "40px 58px",
                  borderRadius: 28,
                  backgroundColor: COLORS.vermilionSoft,
                  border: `4px solid ${COLORS.vermilion}`,
                  fontSize: 56,
                  fontWeight: 900,
                  color: COLORS.vermilion,
                }}
              >
                {ui.judgeServer}
              </div>
            </div>

            <div
              style={{
                fontSize: (visual.giant?.length ?? 0) > 12 ? 124 : 176,
                fontWeight: 900,
                color: COLORS.vermilion,
                textAlign: "center",
                lineHeight: 1.02,
                transform: `scale(${interpolate(pop, [0, 1], [0.88, 1])})`,
              }}
            >
              {visual.giant}
            </div>
          </div>
        )}

        {/* VARIANT: LOCK_CHIP */}
        {visual.variant === "lock_chip" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.emerald}`,
              borderTop: `16px solid ${COLORS.emerald}`,
              padding: "52px 56px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "space-between",
              textAlign: "center",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 44, marginTop: 24 }}>
              <div
                style={{
                  width: 176,
                  height: 176,
                  borderRadius: 36,
                  backgroundColor: COLORS.emeraldSoft,
                  border: `5px solid ${COLORS.emerald}`,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transform: `scale(${pop})`,
                }}
              >
                <svg width="98" height="98" viewBox="0 0 24 24" fill="none" stroke="#047857" strokeWidth="2.4">
                  <rect x="4" y="11" width="16" height="10" rx="2.5" />
                  <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                </svg>
              </div>
              <div style={{ fontSize: (visual.giant?.length ?? 0) > 8 ? 136 : 192, fontWeight: 900, color: COLORS.emeraldInk, lineHeight: 1 }}>
                {visual.giant}
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 28, width: "100%" }}>
              <div
                style={{
                  padding: "48px 42px",
                  borderRadius: 28,
                  backgroundColor: COLORS.studio,
                  border: `3px solid ${COLORS.emeraldBorder}`,
                  fontSize: loc === "zh" ? 48 : 38,
                  fontWeight: 900,
                  color: COLORS.ink,
                }}
              >
                {ui.lockStep1}
              </div>
              <div
                style={{
                  padding: "48px 42px",
                  borderRadius: 28,
                  backgroundColor: "#ecfdf5",
                  border: `4px solid ${COLORS.emerald}`,
                  fontSize: loc === "zh" ? 48 : 38,
                  fontWeight: 900,
                  color: COLORS.emeraldInk,
                }}
              >
                {ui.lockStep2}
              </div>
            </div>
          </div>
        )}

        {/* VARIANT: AT_INVITE */}
        {visual.variant === "at_invite" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.vermilion}`,
              borderTop: `16px solid ${COLORS.vermilion}`,
              padding: "52px 56px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              alignItems: "center",
              overflow: "hidden",
              position: "relative",
            }}
          >
            <div style={{ display: "flex", gap: 24, transform: `translateX(${interpolate(frame, [0, 90], [60, -80])}px)` }}>
              {ui.inviteTags.map((tag) => (
                <div
                  key={tag}
                  style={{
                    padding: "20px 38px",
                    borderRadius: 99,
                    backgroundColor: COLORS.studio,
                    border: `3px solid ${COLORS.ruleStrong}`,
                    fontSize: 42,
                    fontWeight: 800,
                    color: COLORS.inkBody,
                    whiteSpace: "nowrap",
                  }}
                >
                  {tag}
                </div>
              ))}
            </div>

            <div
              style={{
                fontSize: (visual.giant?.length ?? 0) > 8 ? 142 : 204,
                fontWeight: 900,
                color: COLORS.vermilion,
                letterSpacing: "-0.03em",
                textAlign: "center",
                transform: `scale(${interpolate(pop, [0, 1], [0.86, 1])})`,
              }}
            >
              {visual.giant}
            </div>

            <div style={{ fontSize: 56, fontWeight: 800, color: COLORS.ink, textAlign: "center" }}>
              {visual.sub}
            </div>
          </div>
        )}

        {/* VARIANT: TIERS_6 */}
        {visual.variant === "tiers_6" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.ruleStrong}`,
              borderTop: `16px solid ${COLORS.cobalt}`,
              padding: "44px 50px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div style={{ fontSize: loc === "zh" ? 96 : 76, fontWeight: 900, color: COLORS.ink, lineHeight: 1.05 }}>
              {ui.tiersTitle}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 22, alignItems: "end", height: 610 }}>
              {ui.tiers.map((tier, idx) => {
                const rise = spring({ fps, frame: Math.max(0, frame - idx * 3), config: SPRING_SNAPPY });
                const h = 230 + idx * 72;
                return (
                  <div
                    key={tier.label}
                    style={{
                      height: h * rise,
                      borderRadius: 24,
                      backgroundColor: COLORS.studio,
                      border: `4px solid ${tier.color}`,
                      borderTop: `18px solid ${tier.color}`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      overflow: "hidden",
                      padding: "0 10px",
                    }}
                  >
                    <span style={{ fontSize: loc === "en" ? 38 : loc === "ko" ? 46 : 60, fontWeight: 900, color: tier.ink }}>
                      {tier.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* VARIANT: CALENDAR_END */}
        {visual.variant === "calendar_end" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.cobalt}`,
              borderTop: `16px solid ${COLORS.cobalt}`,
              padding: "48px 60px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 72,
            }}
          >
            <div
              style={{
                width: 420,
                borderRadius: 32,
                overflow: "hidden",
                border: `5px solid ${COLORS.cobalt}`,
                boxShadow: "0 20px 50px rgba(0, 68, 255, 0.16)",
                textAlign: "center",
                transform: `scale(${pop})`,
                flexShrink: 0,
              }}
            >
              <div style={{ backgroundColor: COLORS.cobalt, color: "#fff", padding: "24px 12px", fontSize: loc === "en" ? 34 : 44, fontWeight: 900 }}>
                {ui.calendarHeader}
              </div>
              <div style={{ backgroundColor: COLORS.ceramic, padding: "52px 0", fontFamily: FONTS.mono, fontSize: 204, fontWeight: 900, color: COLORS.ink, lineHeight: 1 }}>
                31
              </div>
            </div>
            <div>
              <div style={{ fontSize: 164, fontWeight: 900, color: COLORS.ink, lineHeight: 1.04 }}>
                {visual.giant}
              </div>
              <div style={{ marginTop: 28, fontSize: 56, fontWeight: 800, color: COLORS.cobalt, lineHeight: 1.25 }}>
                {visual.sub}
              </div>
            </div>
          </div>
        )}

        {/* VARIANT: SPEED_ROLL (Odometer to ~20,000x CPU Multi-Core) */}
        {visual.variant === "speed_roll" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.emerald}`,
              borderTop: `16px solid ${COLORS.emerald}`,
              padding: "52px 60px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div style={{ fontSize: 48, fontWeight: 900, color: COLORS.emeraldInk }}>{visual.eyebrow}</div>
            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: 256,
                fontWeight: 900,
                lineHeight: 0.92,
                letterSpacing: "-0.04em",
                color: COLORS.emeraldInk,
              }}
            >
              ~{Math.round(interpolate(smooth, [0, 1], [1, visual.targetVal ?? 20000])).toLocaleString("en-US")}×
            </div>
            <div>
              <div style={{ height: 52, borderRadius: 99, backgroundColor: COLORS.ceramicSubtle, overflow: "hidden" }}>
                <div
                  style={{
                    width: `${Math.round(smooth * (visual.barPct ?? 100))}%`,
                    height: "100%",
                    background: `linear-gradient(90deg, ${COLORS.cobalt}, ${COLORS.emerald})`,
                  }}
                />
              </div>
              <div style={{ marginTop: 26, fontSize: 54, fontWeight: 800, color: COLORS.inkBody }}>
                {visual.sub}
              </div>
            </div>
          </div>
        )}

        {/* VARIANT: SPEED_GPU_COMPARE (200,000x GPU Massive Parallel vs CPU vs Original) */}
        {visual.variant === "speed_gpu_compare" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.amber}`,
              borderTop: `16px solid ${COLORS.vermilion}`,
              padding: "46px 56px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 20 }}>
              <div style={{ fontSize: 48, fontWeight: 900, color: COLORS.vermilion }}>{visual.eyebrow}</div>
              <div style={{ fontFamily: FONTS.mono, fontSize: 48, fontWeight: 900, color: COLORS.ink }}>
                {visual.sub}
              </div>
            </div>

            <div
              style={{
                fontFamily: FONTS.mono,
                fontSize: 236,
                fontWeight: 900,
                lineHeight: 0.9,
                letterSpacing: "-0.045em",
                color: COLORS.vermilion,
              }}
            >
              ~{Math.round(interpolate(smooth, [0, 1], [20000, 200000])).toLocaleString("en-US")}×
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
              {ui.gpuRows.map((row, idx) => (
                <div key={row.label} style={{ display: "grid", gridTemplateColumns: loc === "en" ? "360px 1fr 280px" : "310px 1fr 260px", alignItems: "center", gap: 24 }}>
                  <span style={{ fontSize: loc === "en" ? 34 : 38, fontWeight: 900, color: idx === 2 ? COLORS.ink : COLORS.inkBody }}>
                    {row.label}
                  </span>
                  <div style={{ height: idx === 2 ? 48 : 30, borderRadius: 99, backgroundColor: COLORS.ceramicSubtle, overflow: "hidden" }}>
                    <div
                      style={{
                        width: `${Math.round(row.pct * (idx === 2 ? smooth : 1))}%`,
                        height: "100%",
                        borderRadius: 99,
                        background:
                          idx === 2
                            ? `linear-gradient(90deg, ${COLORS.amber}, ${COLORS.vermilion})`
                            : row.color,
                      }}
                    />
                  </div>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontSize: idx === 2 ? (loc === "en" ? 32 : 38) : 34,
                      fontWeight: 900,
                      color: idx === 2 ? COLORS.vermilion : idx === 1 ? COLORS.emeraldInk : COLORS.inkMuted,
                      textAlign: "right",
                    }}
                  >
                    {row.val}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* VARIANT: GRID_141 */}
        {visual.variant === "grid_141" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.cobalt}`,
              borderTop: `16px solid ${COLORS.cobalt}`,
              padding: "46px 52px",
              display: "grid",
              gridTemplateColumns: "0.88fr 1.12fr",
              gap: 44,
              alignItems: "center",
            }}
          >
            <div>
              <div style={{ fontSize: 42, fontWeight: 900, color: COLORS.cobalt }}>{visual.eyebrow}</div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 14, marginTop: 14 }}>
                <span style={{ fontFamily: FONTS.mono, fontSize: 256, fontWeight: 900, lineHeight: 0.88, color: COLORS.cobalt }}>
                  141
                </span>
                <span style={{ fontSize: loc === "zh" ? 82 : 60, fontWeight: 900, color: COLORS.ink }}>
                  {visual.unit || ui.tracksUnit}
                </span>
              </div>
              <div style={{ marginTop: 26, fontSize: 46, fontWeight: 800, color: COLORS.inkBody, lineHeight: 1.32 }}>
                {visual.sub}
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(15, 1fr)", gap: 10 }}>
              {Array.from({ length: 141 }).map((_, i) => {
                const lit = frame >= (i / 141) * 32;
                return (
                  <div
                    key={i}
                    style={{
                      height: 46,
                      borderRadius: 8,
                      backgroundColor: lit ? (i % 7 === 0 ? COLORS.emerald : COLORS.cobalt) : COLORS.ceramicSubtle,
                    }}
                  />
                );
              })}
            </div>
          </div>
        )}

        {/* VARIANT: TWO_PATHS */}
        {visual.variant === "two_paths" && (
          <div style={{ width: "100%", height: "100%", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 28 }}>
            <div
              style={{
                backgroundColor: COLORS.ceramic,
                borderRadius: 34,
                border: `4px solid ${COLORS.cobalt}`,
                borderTop: `16px solid ${COLORS.cobalt}`,
                padding: "56px 52px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                gap: 32,
              }}
            >
              <div style={{ fontSize: 42, fontWeight: 900, color: COLORS.cobalt }}>{ui.pathA}</div>
              <div style={{ fontSize: loc === "zh" ? 112 : 76, fontWeight: 900, color: COLORS.ink, lineHeight: 1.08 }}>
                {visual.leftTitle}
              </div>
              <div style={{ fontSize: 48, fontWeight: 700, color: COLORS.inkBody, lineHeight: 1.3 }}>
                {visual.leftSub}
              </div>
            </div>

            <div
              style={{
                backgroundColor: COLORS.ceramic,
                borderRadius: 34,
                border: `4px solid ${COLORS.emerald}`,
                borderTop: `16px solid ${COLORS.emerald}`,
                padding: "56px 52px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                gap: 32,
              }}
            >
              <div style={{ fontSize: 42, fontWeight: 900, color: COLORS.emeraldInk }}>{ui.pathB}</div>
              <div style={{ fontSize: loc === "zh" ? 112 : 76, fontWeight: 900, color: COLORS.ink, lineHeight: 1.08 }}>
                {visual.rightTitle}
              </div>
              <div style={{ fontSize: 48, fontWeight: 700, color: COLORS.inkBody, lineHeight: 1.3 }}>
                {visual.rightSub}
              </div>
            </div>
          </div>
        )}

        {/* VARIANT: COPY_PROMPT */}
        {visual.variant === "copy_prompt" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              backgroundColor: COLORS.ceramic,
              borderRadius: 34,
              border: `4px solid ${COLORS.cobalt}`,
              borderTop: `16px solid ${COLORS.cobalt}`,
              padding: "54px 56px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              alignItems: "center",
              textAlign: "center",
            }}
          >
            <div style={{ padding: "18px 44px", borderRadius: 99, backgroundColor: COLORS.cobalt, color: "#fff", fontSize: loc === "zh" ? 44 : 34, fontWeight: 900 }}>
              {ui.copyPromptPill(visual.eyebrow)}
            </div>
            <div style={{ fontSize: (visual.giant?.length ?? 0) > 8 ? 148 : 204, fontWeight: 900, color: COLORS.ink, transform: `scale(${pop})` }}>
              {visual.giant}
            </div>
            <div style={{ display: "flex", gap: 24 }}>
              {["Cursor", "Claude Code", "Codex", "Antigravity"].map((tool) => (
                <div
                  key={tool}
                  style={{
                    padding: "26px 42px",
                    borderRadius: 20,
                    backgroundColor: COLORS.studio,
                    border: `4px solid ${COLORS.cobaltBorder}`,
                    fontFamily: FONTS.mono,
                    fontSize: 46,
                    fontWeight: 900,
                    color: COLORS.ink,
                  }}
                >
                  {tool}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* VARIANT: STAGE_BAR */}
        {visual.variant === "stage_bar" && (
          <div
            style={{
              width: "100%",
              height: "100%",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 28,
            }}
          >
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1.35fr", gap: 26, height: 290 }}>
              <div
                style={{
                  borderRadius: 28,
                  padding: "36px 44px",
                  backgroundColor: visual.activeStage === 0 ? COLORS.cobalt : COLORS.ceramic,
                  color: visual.activeStage === 0 ? "#ffffff" : COLORS.inkMuted,
                  border: `4px solid ${COLORS.cobalt}`,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "center",
                }}
              >
                <div style={{ fontSize: loc === "zh" ? 68 : 52, fontWeight: 900 }}>{ui.stage0Title}</div>
                <div style={{ marginTop: 10, fontSize: loc === "zh" ? 40 : 32, fontWeight: 700 }}>{ui.stage0Sub}</div>
              </div>
              <div
                style={{
                  borderRadius: 28,
                  padding: "36px 44px",
                  backgroundColor: visual.activeStage === 1 ? COLORS.emerald : COLORS.ceramic,
                  color: visual.activeStage === 1 ? "#ffffff" : COLORS.inkMuted,
                  border: `4px solid ${COLORS.emerald}`,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "center",
                }}
              >
                <div style={{ fontSize: loc === "zh" ? 68 : 52, fontWeight: 900 }}>{ui.stage1Title}</div>
                <div style={{ marginTop: 10, fontSize: loc === "zh" ? 40 : 32, fontWeight: 700 }}>{ui.stage1Sub}</div>
              </div>
            </div>

            <div
              style={{
                flex: 1,
                backgroundColor: COLORS.ceramic,
                borderRadius: 34,
                border: `4px solid ${accent.main}`,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 28,
                padding: "32px 48px",
                textAlign: "center",
              }}
            >
              <div style={{ fontSize: 180, fontWeight: 900, color: accent.ink, lineHeight: 1 }}>{visual.giant}</div>
              <div style={{ fontSize: 56, fontWeight: 800, color: COLORS.ink, lineHeight: 1.25 }}>{visual.sub}</div>
            </div>
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};
