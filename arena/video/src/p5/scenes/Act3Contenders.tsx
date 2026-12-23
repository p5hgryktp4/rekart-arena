import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import {
  P5HalftoneBackground,
  P5PhantomEmblem,
  P5Star,
  P5TournamentBrandPlaque,
} from "../P5Primitives";
import { P5EventInfo, P5RacerItem, P5_COLORS, P5_FONTS } from "../types";

/**
 * Act 3: Persona 5 "All-Out Attack" Diagonal Cut-In Wave (1 to 4 contenders per wave).
 * Note: Redundant starting-grid lock page removed per user feedback.
 */
export const Act3RacerWaveCutIn: React.FC<{
  waveRacers: P5RacerItem[];
  waveIndex: number;
  totalWaves: number;
  event?: P5EventInfo;
  stageLabel?: string;
  hideTopBadge?: boolean;
}> = ({ waveRacers, waveIndex, totalWaves, event, stageLabel, hideTopBadge = false }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const count = Math.max(1, waveRacers.length);
  const rowHeight = count === 1 ? 470 : count === 2 ? 388 : count === 3 ? 270 : 204;
  const topStart = count === 1 ? 300 : count === 2 ? 204 : count === 3 ? 186 : 182;
  const gap = count <= 2 ? 34 : count === 3 ? 22 : 16;
  const brandName = event?.brandName || "REKART ARENA";

  return (
    <AbsoluteFill>
      <P5HalftoneBackground
        variant={waveIndex % 2 === 0 ? "crimson" : "obsidian"}
        focalX={960}
        focalY={540}
      />

      {/* Top-Right Tournament Brand + Wave Stamp */}
      {!hideTopBadge ? (
        <div
          style={{
            position: "absolute",
            top: 30,
            right: 40,
            zIndex: 60,
            display: "flex",
            alignItems: "center",
            gap: 16,
            transform: "rotate(2deg)",
          }}
        >
          <P5TournamentBrandPlaque brandName={brandName} size="sm" rotateDeg={0} />
          <div
            style={{
              backgroundColor: P5_COLORS.yellow,
              color: P5_COLORS.ink,
              border: `4.5px solid ${P5_COLORS.ink}`,
              padding: "8px 24px",
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 34,
              letterSpacing: "0.06em",
              boxShadow: `8px 8px 0 ${P5_COLORS.ink}`,
            }}
          >
            {stageLabel || "选手参战"} {totalWaves > 1 ? `· WAVE ${waveIndex + 1}/${totalWaves}` : ""}
          </div>
          <P5Star
            size={52}
            fill={P5_COLORS.paper}
            stroke={P5_COLORS.ink}
            rotateDeg={frame * 3}
          />
        </div>
      ) : null}

      {/* Enlarged Full-Bleed Diagonal Cut-In Blades */}
      <div
        style={{
          position: "absolute",
          left: 28,
          right: 28,
          top: topStart,
          display: "flex",
          flexDirection: "column",
          gap,
          zIndex: 35,
        }}
      >
        {waveRacers.map((racer, idx) => {
          const fromLeft = idx % 2 === 0;
          const delay = Math.round(fps * (0.05 + idx * 0.1));
          const slam = spring({
            frame: frame - delay,
            fps,
            config: { damping: 13, stiffness: 220, mass: 0.72 },
          });

          const gleam = spring({
            frame: frame - (delay + 8),
            fps,
            config: { damping: 16, stiffness: 180, mass: 0.6 },
          });

          const slideX = interpolate(
            slam,
            [0, 1],
            [fromLeft ? -1980 : 1980, fromLeft ? -8 : 8]
          );

          const isHighlight = Boolean(racer.highlight || racer.slot === 1);
          const tierAccent =
            racer.tierColor ||
            (isHighlight
              ? P5_COLORS.yellow
              : racer.division === "HUMAN"
                ? P5_COLORS.cyan
                : P5_COLORS.crimsonBright);

          const isDarkCard = idx % 2 === 0;
          const cardBg = isDarkCard ? P5_COLORS.ink : P5_COLORS.paper;
          const cardFg = isDarkCard ? P5_COLORS.paper : P5_COLORS.ink;
          const borderCol = isDarkCard ? P5_COLORS.paper : P5_COLORS.ink;

          return (
            <div
              key={`${racer.slot}-${racer.name}`}
              style={{
                height: rowHeight,
                transform: `translateX(${slideX.toFixed(1)}px) rotate(${fromLeft ? -1.3 : 1.1}deg)`,
                backgroundColor: cardBg,
                color: cardFg,
                border: `5.5px solid ${borderCol}`,
                boxShadow: `14px 14px 0 ${tierAccent}`,
                clipPath: fromLeft
                  ? "polygon(0 0, 98.8% 3.5%, 100% 100%, 1.2% 96.5%)"
                  : "polygon(1.2% 3.5%, 100% 0, 98.8% 96.5%, 0 100%)",
                display: "flex",
                alignItems: "center",
                padding: "0 34px",
                gap: 28,
                position: "relative",
                overflow: "hidden",
              }}
            >
              {/* Background diagonal speed stripe inside blade */}
              <div
                style={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  right: "22%",
                  width: 210,
                  backgroundColor: tierAccent,
                  opacity: isDarkCard ? 0.15 : 0.22,
                  transform: "skewX(-24deg)",
                  pointerEvents: "none",
                }}
              />

              {/* Enlarged Slot Number Pill */}
              <div
                style={{
                  backgroundColor: isHighlight ? P5_COLORS.yellow : P5_COLORS.crimsonBright,
                  color: isHighlight ? P5_COLORS.ink : P5_COLORS.paper,
                  border: `4.5px solid ${P5_COLORS.ink}`,
                  padding: "12px 22px",
                  transform: "skewX(-14deg)",
                  boxShadow: `7px 7px 0 ${P5_COLORS.ink}`,
                  flexShrink: 0,
                  textAlign: "center",
                  minWidth: 118,
                }}
              >
                <div
                  style={{
                    fontFamily: P5_FONTS.mono,
                    fontWeight: 900,
                    fontSize: 16,
                    letterSpacing: "0.08em",
                  }}
                >
                  GRID
                </div>
                <div
                  style={{
                    fontFamily: P5_FONTS.display,
                    fontWeight: 900,
                    fontSize: count <= 2 ? 72 : 54,
                    lineHeight: 0.94,
                  }}
                >
                  P{racer.slot}
                </div>
              </div>

              {/* Enlarged Phantom Mask / Avatar Cut-In Portrait */}
              <P5PhantomEmblem
                seed={racer.name}
                slot={racer.slot}
                division={racer.division}
                accentColor={tierAccent}
                avatarSrc={racer.avatarSrc}
                size={count <= 2 ? 248 : Math.min(rowHeight - 24, 180)}
                eyeGleamProgress={gleam}
              />

              {/* Main Identity: Handle, Codename, Chinese Kart Name (with ID) & Archetype */}
              <div style={{ flex: 1, minWidth: 0, zIndex: 2 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 16,
                    flexWrap: "wrap",
                  }}
                >
                  <span
                    style={{
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: count <= 2 ? 70 : 54,
                      lineHeight: 1.02,
                      letterSpacing: "0.01em",
                      textShadow: isDarkCard ? `4px 4px 0 ${P5_COLORS.crimson}` : "none",
                    }}
                  >
                    {racer.name}
                  </span>

                  <span
                    style={{
                      backgroundColor:
                        racer.division === "HUMAN"
                          ? P5_COLORS.cyan
                          : racer.division === "TAS"
                            ? P5_COLORS.yellow
                            : P5_COLORS.crimsonBright,
                      color: racer.division === "AI" ? P5_COLORS.paper : P5_COLORS.ink,
                      border: `3.5px solid ${P5_COLORS.ink}`,
                      padding: "4px 16px",
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: count <= 2 ? 24 : 21,
                      transform: "skewX(-12deg)",
                    }}
                  >
                    {racer.division} · {racer.stepLabel}
                  </span>

                  {racer.originBadge ? (
                    <span
                      style={{
                        backgroundColor: P5_COLORS.yellow,
                        color: P5_COLORS.ink,
                        border: `3.5px solid ${P5_COLORS.ink}`,
                        padding: "4px 16px",
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: count <= 2 ? 23 : 20,
                        letterSpacing: "0.04em",
                        transform: "skewX(-12deg)",
                        boxShadow: `4px 4px 0 ${P5_COLORS.crimsonBright}`,
                      }}
                    >
                      ★ {racer.originBadge}
                    </span>
                  ) : racer.codename ? (
                    <span
                      style={{
                        backgroundColor: P5_COLORS.ink,
                        color: P5_COLORS.yellow,
                        border: `2.5px solid ${P5_COLORS.yellow}`,
                        padding: "4px 14px",
                        fontFamily: P5_FONTS.mono,
                        fontWeight: 900,
                        fontSize: count <= 2 ? 22 : 19,
                        letterSpacing: "0.06em",
                        transform: "skewX(-12deg)",
                      }}
                    >
                      {racer.codename}
                    </span>
                  ) : null}
                </div>

                {/* Prominent Chinese Kart Name + Raw ID Row */}
                <div
                  style={{
                    marginTop: 14,
                    display: "flex",
                    alignItems: "center",
                    gap: 16,
                    flexWrap: "wrap",
                  }}
                >
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 10,
                      backgroundColor: isDarkCard ? P5_COLORS.paper : P5_COLORS.ink,
                      color: isDarkCard ? P5_COLORS.ink : P5_COLORS.paper,
                      border: `3px solid ${isDarkCard ? P5_COLORS.crimsonBright : P5_COLORS.ink}`,
                      padding: "5px 18px",
                      transform: "skewX(-8deg)",
                      boxShadow: `5px 5px 0 ${P5_COLORS.crimsonBright}`,
                    }}
                  >
                    <span
                      style={{
                        fontFamily: P5_FONTS.mono,
                        fontWeight: 900,
                        fontSize: count <= 2 ? 22 : 18,
                        color: isDarkCard ? P5_COLORS.crimson : P5_COLORS.yellow,
                      }}
                    >
                      赛车
                    </span>
                    <span
                      style={{
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: count <= 2 ? 32 : 27,
                        lineHeight: 1.15,
                      }}
                    >
                      {racer.kart}
                    </span>
                  </div>

                  {racer.archetype ? (
                    <span
                      style={{
                        fontFamily: P5_FONTS.mono,
                        fontWeight: 900,
                        fontSize: count <= 2 ? 24 : 21,
                        padding: "5px 14px",
                        border: `2px solid ${isDarkCard ? "rgba(255,255,255,0.3)" : "rgba(7,7,10,0.3)"}`,
                        backgroundColor: isDarkCard
                          ? "rgba(255,255,255,0.12)"
                          : "rgba(7,7,10,0.09)",
                      }}
                    >
                      {racer.archetype}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* Enlarged Right Telemetry & Tier Stat Block */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-end",
                  gap: 8,
                  flexShrink: 0,
                  zIndex: 2,
                }}
              >
                {racer.tierLabel ? (
                  <div
                    style={{
                      backgroundColor: tierAccent,
                      color: P5_COLORS.ink,
                      border: `3.5px solid ${P5_COLORS.ink}`,
                      padding: "4px 18px",
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: count <= 2 ? 26 : 23,
                      transform: "skewX(-12deg)",
                    }}
                  >
                    ★ {racer.tierLabel}
                  </div>
                ) : null}

                <div
                  style={{
                    fontFamily: P5_FONTS.display,
                    fontWeight: 900,
                    fontSize: count <= 2 ? 64 : 50,
                    lineHeight: 1,
                    letterSpacing: "0.02em",
                  }}
                >
                  {racer.statPrimary}
                </div>

                {racer.statSecondary ? (
                  <div
                    style={{
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: count <= 2 ? 24 : 21,
                      opacity: 0.88,
                    }}
                  >
                    {racer.statSecondary}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};
