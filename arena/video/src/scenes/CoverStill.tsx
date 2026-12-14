import React from "react";
import { Img, staticFile } from "remotion";
import { BrandMark } from "../components/BrandMark";
import { COLORS, FONTS } from "../theme";
import type { TimelineData } from "../generated/active-timeline";

type LocaleKey = "zh" | "en" | "ko";

const COVER_COPY: Record<
  LocaleKey,
  {
    badge: string;
    line1: string;
    line2: string;
    sub: string;
    cta1: string;
    cta2: string;
    titleSize: number;
  }
> = {
  zh: {
    badge: "免费开源公开赛",
    line1: "8 AI 同场竞速",
    line2: "最高 20 万倍速训车",
    sub: "141 张竞速图 · 硬件级模型加密 · 零代码也能报名人机大战",
    cta1: "10 分钟上手模板",
    cta2: "连主办方也拿不走",
    titleSize: 142,
  },
  en: {
    badge: "FREE OPEN COMPETITION",
    line1: "8 AI Live Racing",
    line2: "Up to 200,000× Speed",
    sub: "141 Speed Tracks · Hardware-Encrypted Models · Zero-Code Human vs AI",
    cta1: "10-Min Starter Kit",
    cta2: "Organizers Locked Out",
    titleSize: 120,
  },
  ko: {
    badge: "무료 오픈소스 공개 대회",
    line1: "8 AI 동시 대결 레이싱",
    line2: "최대 20만 배속 시뮬레이션",
    sub: "141개 스피드 트랙 · 하드웨어 모델 암호화 · 노코드 인간 vs AI 신청",
    cta1: "10분 시작 템플릿",
    cta2: "주최 측도 열 수 없음",
    titleSize: 118,
  },
};

export const CoverStill: React.FC<{ portal: TimelineData["portal"]; locale?: string }> = ({
  portal,
  locale,
}) => {
  const loc: LocaleKey = locale === "en" || locale === "ko" ? locale : "zh";
  const copy = COVER_COPY[loc];
  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        overflow: "hidden",
        backgroundColor: COLORS.studio,
        color: COLORS.ink,
        fontFamily: FONTS.sans,
      }}
    >
      {/* Real 1080p 8-AI gameplay backdrop */}
      <div style={{ position: "absolute", inset: 0, opacity: 0.45 }}>
        <Img
          src={staticFile("footage/cover-bg.jpg")}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      </div>

      {/* Sunlit Ceramic White Directional Scrim */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "linear-gradient(100deg, rgba(255,255,255,0.97) 0%, rgba(246,248,252,0.88) 56%, rgba(246,248,252,0.28) 100%)",
        }}
      />

      {/* Top Racing Stripe */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 10,
          background: `linear-gradient(90deg, ${COLORS.cobalt} 0%, ${COLORS.cobalt} 72%, ${COLORS.vermilion} 100%)`,
        }}
      />

      <div
        style={{
          position: "relative",
          zIndex: 5,
          height: "100%",
          padding: "64px 72px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
        }}
      >
        {/* Top Brand Row */}
        <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
          <BrandMark size={64} />
          <span style={{ fontSize: 52, fontWeight: 900, letterSpacing: "-0.025em", color: COLORS.ink }}>
            ReKart <span style={{ color: COLORS.cobalt }}>Arena</span>
          </span>
          <span
            style={{
              marginLeft: 14,
              padding: "10px 24px",
              borderRadius: 99,
              backgroundColor: COLORS.vermilion,
              color: "#ffffff",
              fontSize: 26,
              fontWeight: 900,
              letterSpacing: "0.04em",
            }}
          >
            {copy.badge}
          </span>
        </div>

        {/* Giant Thumbnail Typography */}
        <div style={{ maxWidth: 1460 }}>
          <div
            style={{
              fontSize: copy.titleSize,
              fontWeight: 900,
              lineHeight: 1.04,
              letterSpacing: "-0.035em",
              color: COLORS.ink,
            }}
          >
            {copy.line1}
            <br />
            <span style={{ color: COLORS.cobalt }}>{copy.line2}</span>
          </div>

          <div
            style={{
              marginTop: 28,
              fontSize: loc === "zh" ? 44 : 38,
              fontWeight: 800,
              color: COLORS.inkBody,
            }}
          >
            {copy.sub}
          </div>
        </div>

        {/* Bottom High-Impact Badges */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", gap: 18 }}>
            <div
              style={{
                padding: "16px 32px",
                borderRadius: 16,
                backgroundColor: COLORS.cobalt,
                color: "#ffffff",
                fontSize: 34,
                fontWeight: 900,
                boxShadow: "0 14px 32px rgba(0, 68, 255, 0.25)",
              }}
            >
              {copy.cta1}
            </div>
            <div
              style={{
                padding: "16px 32px",
                borderRadius: 16,
                backgroundColor: COLORS.ceramic,
                color: COLORS.emeraldInk,
                fontSize: 34,
                fontWeight: 900,
                border: `3px solid ${COLORS.emerald}`,
              }}
            >
              {copy.cta2}
            </div>
          </div>

          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 38,
              fontWeight: 900,
              color: COLORS.ink,
              padding: "16px 34px",
              borderRadius: 16,
              backgroundColor: COLORS.ceramic,
              border: `3px solid ${COLORS.ink}`,
              boxShadow: "0 12px 28px rgba(5, 9, 20, 0.1)",
            }}
          >
            {portal.siteHost}
          </div>
        </div>
      </div>
    </div>
  );
};
