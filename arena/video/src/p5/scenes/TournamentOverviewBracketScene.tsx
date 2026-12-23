import React from "react";
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import {
  P5HalftoneBackground,
  P5PhantomEmblem,
  P5Star,
  P5TournamentBrandPlaque,
} from "../P5Primitives";
import { P5TournamentGroupSummary } from "../tournament-types";
import { P5EventInfo, P5_COLORS, P5_FONTS } from "../types";

/**
 * Master Opener Act 3: Adaptive Full-Tournament Seeding & Bracket Overview (`9..32` entrants).
 * Automatically adapts grid layout to 2 groups (9..16), 3 groups (17..24), or 4 groups (25..32).
 */
export const TournamentOverviewBracketScene: React.FC<{
  groups: P5TournamentGroupSummary[];
  totalEntrants: number;
  finalistCount: number;
  totalMatches: number;
  event: P5EventInfo;
}> = ({ groups, totalEntrants, finalistCount, totalMatches, event }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const gCount = Math.max(1, groups.length);
  const brandName = event.brandName || "REKART ARENA";

  const rightIn = spring({
    frame: frame - Math.round(fps * 0.36),
    fps,
    config: { damping: 14, stiffness: 185, mass: 0.8 },
  });

  const isFourGroupGrid = gCount >= 4;
  const gridCols = isFourGroupGrid ? "1fr 1fr" : `repeat(${gCount}, 1fr)`;
  const gridRows = isFourGroupGrid ? "1fr 1fr" : "1fr";

  return (
    <AbsoluteFill>
      <P5HalftoneBackground variant="crimson" focalX={1240} focalY={540} />

      {/* Top-Right Overview Ribbon */}
      <div
        style={{
          position: "absolute",
          top: 28,
          right: 42,
          zIndex: 65,
          display: "flex",
          alignItems: "center",
          gap: 14,
          transform: "rotate(1.6deg)",
        }}
      >
        <P5TournamentBrandPlaque brandName={brandName} size="sm" rotateDeg={0} />
        <div
          style={{
            backgroundColor: P5_COLORS.yellow,
            color: P5_COLORS.ink,
            border: `4.5px solid ${P5_COLORS.ink}`,
            padding: "8px 24px",
            fontFamily: P5_FONTS.sans,
            fontWeight: 900,
            fontSize: 30,
            letterSpacing: "0.04em",
            boxShadow: `8px 8px 0 ${P5_COLORS.ink}`,
          }}
        >
          ★ {totalEntrants} 强分组对阵 · 共 {totalMatches} 局决胜
        </div>
        <P5Star
          size={50}
          fill={P5_COLORS.paper}
          stroke={P5_COLORS.ink}
          rotateDeg={frame * 2.5}
        />
      </div>

      {/* Main Split Stage (`y = 178..1034`) */}
      <div
        style={{
          position: "absolute",
          top: 178,
          bottom: 44,
          left: 44,
          right: 44,
          display: "flex",
          alignItems: "stretch",
          gap: 28,
          zIndex: 35,
        }}
      >
        {/* Left: Adaptive 2 / 3 / 4 Group Cards */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "grid",
            gridTemplateColumns: gridCols,
            gridTemplateRows: gridRows,
            gap: isFourGroupGrid ? "18px 22px" : "22px",
          }}
        >
          {groups.map((grp, gIdx) => {
            const pop = spring({
              frame: frame - Math.round(fps * (0.06 + gIdx * 0.1)),
              fps,
              config: { damping: 14, stiffness: 205, mass: 0.75 },
            });
            const accent =
              gIdx % 2 === 0 ? P5_COLORS.yellow : P5_COLORS.cyan;

            return (
              <div
                key={grp.groupId}
                style={{
                  backgroundColor: P5_COLORS.ink,
                  border: `5.5px solid ${P5_COLORS.paper}`,
                  boxShadow: `12px 12px 0 ${P5_COLORS.ink}`,
                  padding: isFourGroupGrid ? "12px 16px" : "16px 18px",
                  display: "flex",
                  flexDirection: "column",
                  transform: `scale(${interpolate(pop, [0, 1], [0.86, 1]).toFixed(3)}) rotate(${gIdx % 2 === 0 ? -0.9 : 0.9}deg)`,
                  opacity: interpolate(pop, [0, 0.3, 1], [0, 1, 1], {
                    extrapolateLeft: "clamp",
                    extrapolateRight: "clamp",
                  }),
                  overflow: "hidden",
                }}
              >
                {/* Group Header Bar */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: isFourGroupGrid ? 10 : 14,
                    paddingBottom: 8,
                    borderBottom: `3px solid rgba(250,250,250,0.22)`,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span
                      style={{
                        backgroundColor: P5_COLORS.crimsonBright,
                        color: P5_COLORS.paper,
                        border: `3px solid ${P5_COLORS.paper}`,
                        padding: "3px 14px",
                        fontFamily: P5_FONTS.display,
                        fontWeight: 900,
                        fontSize: isFourGroupGrid ? 25 : 28,
                        transform: "skewX(-12deg)",
                      }}
                    >
                      GROUP {grp.groupCode}
                    </span>
                    <span
                      style={{
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: isFourGroupGrid ? 24 : 26,
                        color: P5_COLORS.paper,
                      }}
                    >
                      {grp.groupTitle}
                    </span>
                  </div>

                  <span
                    style={{
                      backgroundColor: accent,
                      color: P5_COLORS.ink,
                      border: `3px solid ${P5_COLORS.ink}`,
                      padding: "3px 12px",
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: isFourGroupGrid ? 18 : 20,
                      transform: "skewX(-10deg)",
                    }}
                  >
                    前 {grp.advanceCount} 晋级 ★
                  </span>
                </div>

                {/* Group Members Grid (2x4 compact in 4-group mode, 1-col tall rows in 2/3-group mode) */}
                <div
                  style={{
                    flex: 1,
                    display: "grid",
                    gridTemplateColumns: isFourGroupGrid ? "1fr 1fr" : "1fr",
                    gap: isFourGroupGrid ? "8px 10px" : "9px",
                    alignContent: "space-between",
                  }}
                >
                  {grp.members.slice(0, 8).map((m, mIdx) => {
                    const isTopSeed = mIdx < grp.advanceCount;
                    return (
                      <div
                        key={`${m.seed}-${m.name}`}
                        style={{
                          backgroundColor: isTopSeed
                            ? "rgba(255, 230, 0, 0.14)"
                            : "rgba(250, 250, 250, 0.07)",
                          border: `2.5px solid ${
                            isTopSeed ? P5_COLORS.yellow : "rgba(250,250,250,0.26)"
                          }`,
                          padding: isFourGroupGrid ? "10px 12px" : "12px 14px",
                          display: "flex",
                          alignItems: "center",
                          gap: 11,
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            backgroundColor: isTopSeed
                              ? P5_COLORS.yellow
                              : P5_COLORS.crimsonBright,
                            color: isTopSeed ? P5_COLORS.ink : P5_COLORS.paper,
                            fontFamily: P5_FONTS.mono,
                            fontWeight: 900,
                            fontSize: isFourGroupGrid ? 17 : 19,
                            padding: "3px 8px",
                            flexShrink: 0,
                          }}
                        >
                          #{m.seed}
                        </span>

                        {!isFourGroupGrid ? (
                          <P5PhantomEmblem
                            seed={m.name}
                            slot={mIdx + 1}
                            division="AI"
                            size={46}
                          />
                        ) : null}

                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: P5_FONTS.display,
                            fontWeight: 900,
                            fontSize: isFourGroupGrid ? 26 : 30,
                            lineHeight: 1.15,
                            color: P5_COLORS.paper,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {m.name}
                        </div>

                        {!isFourGroupGrid && m.statPrimary ? (
                          <span
                            style={{
                              fontFamily: P5_FONTS.mono,
                              fontWeight: 900,
                              fontSize: 17,
                              color: P5_COLORS.ash,
                              flexShrink: 0,
                            }}
                          >
                            {m.statPrimary}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {/* Right: Convergence Column -> GRAND FINAL (`width = 436px`) */}
        <div
          style={{
            width: 436,
            flexShrink: 0,
            backgroundColor: P5_COLORS.ink,
            border: `6px solid ${P5_COLORS.yellow}`,
            boxShadow: `16px 16px 0 ${P5_COLORS.ink}`,
            padding: "20px 22px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            transform: `translateX(${interpolate(rightIn, [0, 1], [520, 0]).toFixed(1)}px) rotate(1.3deg)`,
          }}
        >
          <div>
            <div
              style={{
                backgroundColor: P5_COLORS.yellow,
                color: P5_COLORS.ink,
                border: `4px solid ${P5_COLORS.ink}`,
                padding: "8px 18px",
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 32,
                letterSpacing: "0.06em",
                transform: "skewX(-10deg)",
                textAlign: "center",
              }}
            >
              ★ GRAND FINAL · 总决赛
            </div>

            <div
              style={{
                marginTop: 12,
                fontFamily: P5_FONTS.sans,
                fontWeight: 900,
                fontSize: 22,
                color: P5_COLORS.paper,
                textAlign: "center",
              }}
            >
              各组前茅汇聚 · {finalistCount} 席决战巅峰
            </div>
          </div>

          <div
            style={{
              flex: 1,
              marginTop: 16,
              marginBottom: 16,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            {(() => {
              const slots: Array<{ slotNum: number; label: string }> = [];
              groups.forEach((g) => {
                for (let k = 1; k <= g.advanceCount; k += 1) {
                  slots.push({
                    slotNum: slots.length + 1,
                    label: `${g.groupTitle} 第 ${k} 名`,
                  });
                }
              });
              return slots.slice(0, 8).map((sl) => (
                <div
                  key={sl.slotNum}
                  style={{
                    backgroundColor: "rgba(255,255,255,0.06)",
                    border: `2.5px dashed ${P5_COLORS.yellow}`,
                    padding: "9px 14px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <span
                    style={{
                      backgroundColor: P5_COLORS.crimsonBright,
                      color: P5_COLORS.paper,
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: 17,
                      padding: "2px 10px",
                    }}
                  >
                    FINAL P{sl.slotNum}
                  </span>
                  <span
                    style={{
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 20,
                      color: P5_COLORS.yellow,
                    }}
                  >
                    ← {sl.label}
                  </span>
                </div>
              ));
            })()}
          </div>

          <div
            style={{
              backgroundColor: P5_COLORS.paper,
              color: P5_COLORS.ink,
              border: `4px solid ${P5_COLORS.ink}`,
              padding: "10px 14px",
              fontFamily: P5_FONTS.mono,
              fontWeight: 900,
              fontSize: 18,
              textAlign: "center",
              transform: "skewX(-8deg)",
            }}
          >
            SNAKE SEEDED · 蛇形均分公平对阵
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};
