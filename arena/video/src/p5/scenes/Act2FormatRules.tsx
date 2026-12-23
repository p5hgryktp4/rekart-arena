import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import {
  P5HalftoneBackground,
  P5RansomText,
  P5Star,
  P5TournamentBrandPlaque,
} from "../P5Primitives";
import { P5EventInfo, P5FormatInfo, P5_COLORS, P5_FONTS } from "../types";

export const Act2FormatRules: React.FC<{
  format: P5FormatInfo;
  event?: P5EventInfo;
}> = ({ format, event }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const rules = Array.isArray(format.rules) ? format.rules.slice(0, 4) : [];
  const brandName = event?.brandName || "REKART ARENA";

  const headerSpring = spring({
    frame,
    fps,
    config: { damping: 13, stiffness: 190, mass: 0.75 },
  });

  const tickerOffset = (frame * 4.2) % 1800;

  return (
    <AbsoluteFill>
      <P5HalftoneBackground variant="obsidian" focalX={480} focalY={540} />

      {/* Crimson angled slash column on left */}
      <div
        style={{
          position: "absolute",
          top: -80,
          bottom: -80,
          left: -100,
          width: 810,
          backgroundColor: P5_COLORS.crimson,
          clipPath: "polygon(0 0, 100% 0, 79% 100%, 0 100%)",
          borderRight: `12px solid ${P5_COLORS.paper}`,
          boxShadow: "20px 0 0 rgba(255, 230, 0, 0.88)",
        }}
      />

      {/* Left Column: Tournament Crest + Enlarged Ransom Section Title + Core Specs */}
      <div
        style={{
          position: "absolute",
          left: 48,
          top: 210,
          bottom: 108,
          width: 590,
          zIndex: 25,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          transform: `translateX(${interpolate(headerSpring, [0, 1], [-460, 0]).toFixed(1)}px)`,
        }}
      >
        <div>
          <div style={{ marginBottom: 18 }}>
            <P5TournamentBrandPlaque brandName={brandName} size="md" rotateDeg={-2.8} />
          </div>

          <div
            style={{
              display: "inline-block",
              backgroundColor: P5_COLORS.yellow,
              color: P5_COLORS.ink,
              border: `4.5px solid ${P5_COLORS.ink}`,
              padding: "8px 22px",
              fontFamily: P5_FONTS.mono,
              fontWeight: 900,
              fontSize: 23,
              letterSpacing: "0.06em",
              transform: "rotate(-2.5deg)",
              boxShadow: `7px 7px 0 ${P5_COLORS.ink}`,
              marginBottom: 24,
            }}
          >
            {format.boardBadge}
          </div>

          <div>
            <P5RansomText
              text={format.heading}
              fontSize={128}
              startFrame={2}
              staggerFrames={2}
              maxPerRow={
                !/^[\x20-\x7E]+$/.test(String(format.heading || "")) &&
                Array.from(String(format.heading || "")).length === 4
                  ? 2
                  : undefined
              }
              highlightColor={P5_COLORS.yellow}
            />
          </div>

          <div
            style={{
              marginTop: 24,
              display: "inline-flex",
              alignItems: "center",
              gap: 14,
              backgroundColor: P5_COLORS.paper,
              color: P5_COLORS.ink,
              border: `4.5px solid ${P5_COLORS.ink}`,
              padding: "10px 24px",
              transform: "rotate(-2deg)",
              boxShadow: `9px 9px 0 ${P5_COLORS.ink}`,
            }}
          >
            <span
              style={{
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 31,
                letterSpacing: "0.08em",
              }}
            >
              {format.subheading}
            </span>
            <P5Star
              size={36}
              fill={P5_COLORS.crimsonBright}
              stroke={P5_COLORS.ink}
              rotateDeg={frame * 2.5}
            />
          </div>
        </div>

        {/* Lower-left Sandbox Verification Stamp */}
        <div
          style={{
            backgroundColor: P5_COLORS.ink,
            color: P5_COLORS.paper,
            border: `4.5px solid ${P5_COLORS.paper}`,
            padding: "14px 22px",
            transform: "rotate(-2.2deg)",
            boxShadow: `10px 10px 0 ${P5_COLORS.ink}`,
            maxWidth: 500,
          }}
        >
          <div
            style={{
              fontFamily: P5_FONTS.mono,
              fontWeight: 900,
              fontSize: 16,
              color: P5_COLORS.yellow,
              letterSpacing: "0.08em",
            }}
          >
            VERIFIED DETERMINISTIC ARENA
          </div>
          <div
            style={{
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 29,
              marginTop: 4,
            }}
          >
            7-KEY ACTION · P99 ≤ 5ms · ZERO TAS
          </div>
        </div>
      </div>

      {/* Right Column: 4 Enlarged Staggered Jagged Rule Blades */}
      <div
        style={{
          position: "absolute",
          right: 40,
          top: 58,
          width: 1216,
          display: "flex",
          flexDirection: "column",
          gap: 22,
          zIndex: 30,
        }}
      >
        {rules.map((rule, idx) => {
          const delay = Math.round(fps * (0.14 + idx * 0.16));
          const pop = spring({
            frame: frame - delay,
            fps,
            config: { damping: 13, stiffness: 200, mass: 0.78 },
          });

          const xShift = interpolate(pop, [0, 1], [1250, (3 - idx) * 16]);
          const tilt = idx % 2 === 0 ? -1.2 : 1.0;

          const accentBg =
            rule.accent === "yellow"
              ? P5_COLORS.yellow
              : rule.accent === "cyan"
                ? P5_COLORS.cyan
                : rule.accent === "white"
                  ? P5_COLORS.paper
                  : P5_COLORS.crimsonBright;

          const accentFg =
            rule.accent === "red" || !rule.accent ? P5_COLORS.paper : P5_COLORS.ink;

          const isLightCard = idx % 2 === 1;

          return (
            <div
              key={`${rule.code}-${idx}`}
              style={{
                transform: `translateX(${xShift.toFixed(1)}px) rotate(${tilt}deg)`,
                backgroundColor: isLightCard ? P5_COLORS.paper : P5_COLORS.ink,
                color: isLightCard ? P5_COLORS.ink : P5_COLORS.paper,
                border: `5.5px solid ${isLightCard ? P5_COLORS.ink : P5_COLORS.paper}`,
                boxShadow: `14px 14px 0 ${accentBg}`,
                clipPath:
                  idx % 2 === 0
                    ? "polygon(1.2% 0, 100% 3.5%, 98.8% 100%, 0 96.5%)"
                    : "polygon(0 4%, 98.8% 0, 100% 96%, 1.2% 100%)",
                padding: "24px 34px",
                display: "flex",
                alignItems: "center",
                gap: 28,
              }}
            >
              {/* Enlarged skewed rule code stamp */}
              <div
                style={{
                  backgroundColor: accentBg,
                  color: accentFg,
                  border: `4.5px solid ${P5_COLORS.ink}`,
                  width: 108,
                  height: 102,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 58,
                  transform: "skewX(-12deg)",
                  flexShrink: 0,
                  boxShadow: `6px 6px 0 ${isLightCard ? P5_COLORS.ink : "rgba(0,0,0,0.68)"}`,
                }}
              >
                {rule.code}
              </div>

              {/* Enlarged Rule Title + Detail */}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 18,
                    flexWrap: "wrap",
                  }}
                >
                  <span
                    style={{
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 44,
                      lineHeight: 1.1,
                      letterSpacing: "-0.01em",
                    }}
                  >
                    {rule.title}
                  </span>
                  <span
                    style={{
                      backgroundColor: accentBg,
                      color: accentFg,
                      border: `3.5px solid ${P5_COLORS.ink}`,
                      padding: "4px 16px",
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: 22,
                      letterSpacing: "0.06em",
                      transform: "skewX(-12deg)",
                    }}
                  >
                    {rule.badge}
                  </span>
                </div>

                <div
                  style={{
                    marginTop: 10,
                    fontFamily: P5_FONTS.sans,
                    fontWeight: 800,
                    fontSize: 26,
                    lineHeight: 1.32,
                    color: isLightCard ? "#111827" : "#F3F4F6",
                  }}
                >
                  {rule.detail}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Enlarged Bottom Caution Ticker Strip */}
      <div
        style={{
          position: "absolute",
          left: -40,
          right: -40,
          bottom: 24,
          height: 58,
          backgroundColor: P5_COLORS.yellow,
          borderTop: `5px solid ${P5_COLORS.ink}`,
          borderBottom: `5px solid ${P5_COLORS.ink}`,
          transform: "rotate(-1.1deg)",
          display: "flex",
          alignItems: "center",
          overflow: "hidden",
          zIndex: 40,
          boxShadow: `0 7px 0 ${P5_COLORS.ink}`,
        }}
      >
        <div
          style={{
            whiteSpace: "nowrap",
            fontFamily: P5_FONTS.display,
            fontWeight: 900,
            fontSize: 27,
            color: P5_COLORS.ink,
            letterSpacing: "0.09em",
            transform: `translateX(${-tickerOffset}px)`,
          }}
        >
          {`${format.footerTicker}   ★   ${format.footerTicker}   ★   ${format.footerTicker}`}
        </div>
      </div>
    </AbsoluteFill>
  );
};
