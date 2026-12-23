import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import {
  P5HalftoneBackground,
  P5PhantomEmblem,
  P5SlashWipeOverlay,
  resolveAssetSrc,
} from "./P5Primitives";
import { TournamentHeaderBar } from "./scenes/TournamentHeaderBar";
import {
  DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS,
  P5TournamentAdvancementProps,
  computeAdvancementTimeline,
} from "./tournament-types";
import { P5_COLORS, P5_FONTS } from "./types";

/**
 * Beat 1 (`0..4.4s`): Post-Heat Finish Order + Animated Qualification Cutoff & Stamps!
 */
const HeatStampBoardScene: React.FC<{
  props: P5TournamentAdvancementProps;
}> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const rows = props.standings.slice(0, 8);
  const count = Math.max(1, rows.length);
  const rowGap = count >= 7 ? 10 : 14;

  return (
    <AbsoluteFill>
      <P5HalftoneBackground variant="obsidian" focalX={960} focalY={520} />

      <div
        style={{
          position: "absolute",
          top: 130,
          bottom: 36,
          left: 68,
          right: 68,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          gap: rowGap,
          zIndex: 35,
        }}
      >
        {rows.map((row, idx) => {
          const slide = spring({
            frame: frame - Math.round(fps * (0.04 + idx * 0.055)),
            fps,
            config: { damping: 14, stiffness: 220, mass: 0.7 },
          });

          const stampStart = Math.round(fps * (0.72 + idx * 0.11));
          const stampPop = spring({
            frame: frame - stampStart,
            fps,
            config: { damping: 11, stiffness: 260, mass: 0.6 },
          });
          const stamped = frame >= stampStart;

          const isQual = Boolean(row.qualified);
          const dimProgress = !isQual
            ? interpolate(stampPop, [0, 1], [1, 0.54], {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
              })
            : 1;

          const rowBg = isQual
            ? stamped
              ? idx === 0
                ? P5_COLORS.yellow
                : P5_COLORS.ink
              : P5_COLORS.ink
            : "#121218";
          const rowFg =
            isQual && stamped && idx === 0
              ? P5_COLORS.ink
              : isQual
                ? P5_COLORS.paper
                : "#D1D5DB";
          const borderCol = isQual
            ? idx === 0 && stamped
              ? P5_COLORS.ink
              : P5_COLORS.yellow
            : "rgba(250,250,250,0.28)";

          const showCutoffAfter = idx + 1 === props.advanceCount && idx < rows.length - 1;

          return (
            <React.Fragment key={`${row.rank}-${row.name}`}>
              <div
                style={{
                  flex: 1,
                  maxHeight: 108,
                  minHeight: 74,
                  backgroundColor: rowBg,
                  color: rowFg,
                  border: `4.5px solid ${borderCol}`,
                  boxShadow: isQual
                    ? `10px 10px 0 ${P5_COLORS.crimsonBright}`
                    : `6px 6px 0 ${P5_COLORS.ink}`,
                  padding: "0 26px",
                  display: "flex",
                  alignItems: "center",
                  gap: 20,
                  opacity: dimProgress,
                  transform: `translateX(${interpolate(
                    slide,
                    [0, 1],
                    [idx % 2 === 0 ? -1600 : 1600, 0]
                  ).toFixed(1)}px) rotate(${idx % 2 === 0 ? -0.45 : 0.45}deg)`,
                }}
              >
                {/* Finish Rank Pill */}
                <div
                  style={{
                    width: 88,
                    backgroundColor: isQual
                      ? P5_COLORS.crimsonBright
                      : "rgba(255,255,255,0.12)",
                    color: P5_COLORS.paper,
                    border: `3.5px solid ${
                      isQual ? P5_COLORS.paper : "rgba(255,255,255,0.25)"
                    }`,
                    padding: "6px 0",
                    textAlign: "center",
                    fontFamily: P5_FONTS.display,
                    fontWeight: 900,
                    fontSize: 36,
                    lineHeight: 1,
                    transform: "skewX(-12deg)",
                    flexShrink: 0,
                  }}
                >
                  #{row.rank}
                </div>

                <P5PhantomEmblem
                  seed={row.name}
                  slot={row.slot || row.rank}
                  division={row.division}
                  avatarSrc={row.avatarSrc}
                  accentColor={isQual ? P5_COLORS.yellow : P5_COLORS.ash}
                  size={66}
                />

                {/* Contender Name & Kart */}
                <div
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: "flex",
                    alignItems: "center",
                    gap: 16,
                  }}
                >
                  <span
                    style={{
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: 38,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {row.name}
                  </span>

                  <span
                    style={{
                      backgroundColor:
                        isQual && stamped && idx === 0
                          ? P5_COLORS.ink
                          : "rgba(255,255,255,0.11)",
                      color:
                        isQual && stamped && idx === 0
                          ? P5_COLORS.yellow
                          : isQual
                            ? P5_COLORS.yellow
                            : P5_COLORS.ash,
                      border: `2px solid ${
                        isQual ? P5_COLORS.yellow : "rgba(255,255,255,0.22)"
                      }`,
                      padding: "3px 14px",
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 20,
                      transform: "skewX(-8deg)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {row.kart}
                  </span>

                  <span
                    style={{
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: 18,
                      opacity: 0.84,
                      flexShrink: 0,
                    }}
                  >
                    {row.stepLabel}
                  </span>
                </div>

                {/* Finish Time & Gap */}
                <div
                  style={{
                    textAlign: "right",
                    minWidth: 210,
                    flexShrink: 0,
                  }}
                >
                  <div
                    style={{
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: 31,
                      color: row.dnf
                        ? P5_COLORS.crimsonBright
                        : isQual && stamped && idx === 0
                          ? P5_COLORS.ink
                          : P5_COLORS.paper,
                    }}
                  >
                    {row.timeText}
                  </div>
                  {row.gapText ? (
                    <div
                      style={{
                        fontFamily: P5_FONTS.mono,
                        fontWeight: 900,
                        fontSize: 16,
                        opacity: 0.8,
                      }}
                    >
                      {row.gapText}
                    </div>
                  ) : null}
                </div>

                {/* Animated Qualification / Elimination Stamp */}
                <div
                  style={{
                    width: 248,
                    display: "flex",
                    justifyContent: "flex-end",
                    flexShrink: 0,
                  }}
                >
                  {stamped ? (
                    <div
                      style={{
                        backgroundColor: isQual
                          ? P5_COLORS.crimsonBright
                          : "#1F2937",
                        color: isQual ? P5_COLORS.paper : "#9CA3AF",
                        border: `4px solid ${
                          isQual ? P5_COLORS.paper : "#6B7280"
                        }`,
                        boxShadow: isQual
                          ? `6px 6px 0 ${P5_COLORS.ink}`
                          : "none",
                        padding: "6px 18px",
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: 23,
                        letterSpacing: "0.05em",
                        transform: `scale(${interpolate(
                          stampPop,
                          [0, 1],
                          [2.1, 1]
                        ).toFixed(3)}) rotate(${isQual ? -4.5 : -2.0}deg)`,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {isQual ? "★ 晋级决赛 · ADVANCE" : "止步初赛 · OUT"}
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Explicit Qualification Cutoff Divider Line */}
              {showCutoffAfter ? (
                <div
                  style={{
                    height: 32,
                    display: "flex",
                    alignItems: "center",
                    gap: 16,
                    margin: "2px 0",
                  }}
                >
                  <div
                    style={{
                      flex: 1,
                      height: 5,
                      backgroundColor: P5_COLORS.yellow,
                      boxShadow: `0 3px 0 ${P5_COLORS.crimsonBright}`,
                    }}
                  />
                  <span
                    style={{
                      backgroundColor: P5_COLORS.yellow,
                      color: P5_COLORS.ink,
                      border: `3.5px solid ${P5_COLORS.ink}`,
                      padding: "2px 20px",
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 19,
                      letterSpacing: "0.08em",
                      transform: "skewX(-12deg)",
                      boxShadow: `5px 5px 0 ${P5_COLORS.crimsonBright}`,
                    }}
                  >
                    ▲ 晋级分界线 · 本组前 {props.advanceCount} 名直通总决赛 ▲
                  </span>
                  <div
                    style={{
                      flex: 1,
                      height: 5,
                      backgroundColor: P5_COLORS.yellow,
                      boxShadow: `0 3px 0 ${P5_COLORS.crimsonBright}`,
                    }}
                  />
                </div>
              ) : null}
            </React.Fragment>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

/**
 * Beat 2 (`4.4..8.8s`): Full Tournament Live Bracket & Grand Final Slot Fly-In!
 */
const LiveBracketUpdateScene: React.FC<{
  props: P5TournamentAdvancementProps;
}> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const gCount = Math.max(1, props.groups.length);
  const isFourGroupGrid = gCount >= 4;
  const gridCols = isFourGroupGrid ? "1fr 1fr" : `repeat(${gCount}, 1fr)`;
  const gridRows = isFourGroupGrid ? "1fr 1fr" : "1fr";

  let newlyIdxCounter = 0;

  return (
    <AbsoluteFill>
      <P5HalftoneBackground variant="split" focalX={1380} focalY={540} />

      <div
        style={{
          position: "absolute",
          top: 132,
          bottom: 38,
          left: 42,
          right: 42,
          display: "flex",
          alignItems: "stretch",
          gap: 24,
          zIndex: 35,
        }}
      >
        {/* Left: Live Qualifier Groups Status (`2`, `3`, or `4` groups) */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "grid",
            gridTemplateColumns: gridCols,
            gridTemplateRows: gridRows,
            gap: isFourGroupGrid ? "16px 20px" : "20px",
          }}
        >
          {props.groups.map((grp, gIdx) => {
            const isJustFinished = grp.status === "just_finished";
            const isCompleted = grp.status === "completed" || isJustFinished;
            const pop = spring({
              frame: frame - Math.round(fps * (0.04 + gIdx * 0.07)),
              fps,
              config: { damping: 14, stiffness: 205, mass: 0.74 },
            });

            return (
              <div
                key={grp.groupId}
                style={{
                  backgroundColor: P5_COLORS.ink,
                  border: `${isJustFinished ? 6 : 4.5}px solid ${
                    isJustFinished
                      ? P5_COLORS.yellow
                      : isCompleted
                        ? P5_COLORS.paper
                        : "rgba(250,250,250,0.34)"
                  }`,
                  boxShadow: isJustFinished
                    ? `12px 12px 0 ${P5_COLORS.crimsonBright}`
                    : `9px 9px 0 ${P5_COLORS.ink}`,
                  padding: isFourGroupGrid ? "12px 14px" : "16px 18px",
                  display: "flex",
                  flexDirection: "column",
                  transform: `scale(${interpolate(pop, [0, 1], [0.9, 1]).toFixed(3)})`,
                  overflow: "hidden",
                }}
              >
                {/* Group Title + Status Pill */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: isFourGroupGrid ? 9 : 12,
                    paddingBottom: 7,
                    borderBottom: "2.5px solid rgba(255,255,255,0.2)",
                  }}
                >
                  <span
                    style={{
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: isFourGroupGrid ? 24 : 26,
                      color: isJustFinished ? P5_COLORS.yellow : P5_COLORS.paper,
                    }}
                  >
                    {grp.groupTitle}
                  </span>

                  <span
                    style={{
                      backgroundColor: isJustFinished
                        ? P5_COLORS.yellow
                        : isCompleted
                          ? P5_COLORS.paper
                          : "#1F2937",
                      color:
                        isJustFinished || isCompleted
                          ? P5_COLORS.ink
                          : P5_COLORS.ash,
                      border: `2.5px solid ${P5_COLORS.ink}`,
                      padding: "2px 12px",
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 16,
                      transform: "skewX(-10deg)",
                    }}
                  >
                    {isJustFinished
                      ? "★ 本场晋级揭晓"
                      : isCompleted
                        ? "✓ 已完赛锁定"
                        : `待开赛 · 取前${grp.advanceCount}`}
                  </span>
                </div>

                {/* Members */}
                <div
                  style={{
                    flex: 1,
                    display: "grid",
                    gridTemplateColumns: isFourGroupGrid ? "1fr 1fr" : "1fr",
                    gap: isFourGroupGrid ? "7px 10px" : "8px",
                    alignContent: "space-between",
                  }}
                >
                  {grp.members.slice(0, 8).map((m) => {
                    const qual = Boolean(m.qualified);
                    const elim = Boolean(m.eliminated);
                    return (
                      <div
                        key={`${grp.groupId}-${m.name}`}
                        style={{
                          backgroundColor: qual
                            ? P5_COLORS.yellow
                            : elim
                              ? "rgba(255,255,255,0.04)"
                              : "rgba(255,255,255,0.08)",
                          color: qual
                            ? P5_COLORS.ink
                            : elim
                              ? "#6B7280"
                              : P5_COLORS.paper,
                          border: `2.5px solid ${
                            qual
                              ? P5_COLORS.ink
                              : elim
                                ? "rgba(255,255,255,0.12)"
                                : "rgba(255,255,255,0.28)"
                          }`,
                          boxShadow: qual
                            ? `4px 4px 0 ${P5_COLORS.crimsonBright}`
                            : "none",
                          padding: isFourGroupGrid ? "8px 11px" : "10px 14px",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          minWidth: 0,
                        }}
                      >
                        <div
                          style={{
                            minWidth: 0,
                            flex: 1,
                            fontFamily: P5_FONTS.display,
                            fontWeight: 900,
                            fontSize: isFourGroupGrid ? 23 : 27,
                            lineHeight: 1.15,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            textDecoration: elim ? "line-through" : "none",
                          }}
                        >
                          {m.rank ? `#${m.rank} ` : `#${m.seed} `}
                          {m.name}
                        </div>

                        {qual ? (
                          <span
                            style={{
                              backgroundColor: P5_COLORS.crimsonBright,
                              color: P5_COLORS.paper,
                              fontFamily: P5_FONTS.sans,
                              fontWeight: 900,
                              fontSize: 14,
                              padding: "2px 8px",
                              flexShrink: 0,
                            }}
                          >
                            晋级★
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

        {/* Center Pulsing Feed Arrow */}
        <div
          style={{
            width: 44,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 14,
            flexShrink: 0,
          }}
        >
          {[0, 1, 2].map((aIdx) => {
            const pulse = 0.45 + 0.55 * Math.sin(frame * 0.2 - aIdx * 0.8);
            return (
              <div
                key={aIdx}
                style={{
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 44,
                  color: P5_COLORS.yellow,
                  textShadow: `4px 4px 0 ${P5_COLORS.ink}`,
                  opacity: pulse,
                }}
              >
                ➤
              </div>
            );
          })}
        </div>

        {/* Right: GRAND FINALISTS BOARD (`width = 620px`) */}
        <div
          style={{
            width: 620,
            flexShrink: 0,
            backgroundColor: P5_COLORS.ink,
            border: `6px solid ${P5_COLORS.paper}`,
            boxShadow: `16px 16px 0 ${P5_COLORS.crimsonBright}`,
            padding: "18px 22px",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 14,
            }}
          >
            <span
              style={{
                backgroundColor: P5_COLORS.yellow,
                color: P5_COLORS.ink,
                border: `4px solid ${P5_COLORS.ink}`,
                padding: "6px 18px",
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 30,
                transform: "skewX(-10deg)",
              }}
            >
              ★ 总决赛晋级名单
            </span>

            <span
              style={{
                backgroundColor: P5_COLORS.crimsonBright,
                color: P5_COLORS.paper,
                border: `3px solid ${P5_COLORS.paper}`,
                padding: "5px 14px",
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 22,
              }}
            >
              已锁定 {props.lockedFinalistCount} / {props.totalFinalistSlots} 席
            </span>
          </div>

          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 9,
            }}
          >
            {props.finalistSlots.slice(0, 8).map((slot) => {
              const isNew = Boolean(slot.newlyLocked && slot.locked);
              const myNewOrder = isNew ? newlyIdxCounter++ : 0;
              const flyIn = isNew
                ? spring({
                    frame: frame - Math.round(fps * (0.38 + myNewOrder * 0.22)),
                    fps,
                    config: { damping: 12, stiffness: 230, mass: 0.68 },
                  })
                : 1;

              if (!slot.locked) {
                return (
                  <div
                    key={`final-slot-${slot.finalSlot}`}
                    style={{
                      flex: 1,
                      backgroundColor: "rgba(255,255,255,0.04)",
                      border: "2.5px dashed rgba(255,230,0,0.45)",
                      padding: "0 18px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <span
                      style={{
                        fontFamily: P5_FONTS.mono,
                        fontWeight: 900,
                        fontSize: 20,
                        color: P5_COLORS.ash,
                      }}
                    >
                      FINAL P{slot.finalSlot}
                    </span>
                    <span
                      style={{
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 800,
                        fontSize: 19,
                        color: P5_COLORS.yellow,
                        opacity: 0.82,
                      }}
                    >
                      {slot.sourceLabel}
                    </span>
                  </div>
                );
              }

              const shortKart = String(slot.kart || "").replace(
                /\s*\([^)]*\)\s*$/,
                ""
              );

              return (
                <div
                  key={`final-slot-${slot.finalSlot}`}
                  style={{
                    flex: 1,
                    backgroundColor: isNew ? P5_COLORS.yellow : P5_COLORS.paper,
                    color: P5_COLORS.ink,
                    border: `4px solid ${P5_COLORS.ink}`,
                    boxShadow: `7px 7px 0 ${
                      isNew ? P5_COLORS.crimsonBright : "rgba(255,255,255,0.28)"
                    }`,
                    padding: "0 16px",
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    transform: `translateX(${interpolate(
                      flyIn,
                      [0, 1],
                      [-560, 0]
                    ).toFixed(1)}px) scale(${interpolate(
                      flyIn,
                      [0, 0.7, 1],
                      [1.15, 1.03, 1]
                    ).toFixed(3)})`,
                    opacity: interpolate(flyIn, [0, 0.2, 1], [0, 1, 1], {
                      extrapolateLeft: "clamp",
                      extrapolateRight: "clamp",
                    }),
                  }}
                >
                  <span
                    style={{
                      backgroundColor: P5_COLORS.ink,
                      color: P5_COLORS.yellow,
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: 24,
                      padding: "4px 11px",
                      transform: "skewX(-10deg)",
                      flexShrink: 0,
                    }}
                  >
                    P{slot.finalSlot}
                  </span>

                  <P5PhantomEmblem
                    seed={slot.name || `Slot${slot.finalSlot}`}
                    slot={slot.finalSlot}
                    division={slot.division || "AI"}
                    avatarSrc={slot.avatarSrc}
                    size={54}
                  />

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontFamily: P5_FONTS.display,
                        fontWeight: 900,
                        fontSize: 25,
                        lineHeight: 1.05,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {slot.name}
                    </div>
                    <div
                      style={{
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: 15,
                        color: P5_COLORS.crimson,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {shortKart} · {slot.sourceLabel}
                    </div>
                  </div>

                  {isNew ? (
                    <span
                      style={{
                        backgroundColor: P5_COLORS.crimsonBright,
                        color: P5_COLORS.paper,
                        border: `2.5px solid ${P5_COLORS.ink}`,
                        padding: "3px 10px",
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: 15,
                        transform: "skewX(-10deg)",
                        flexShrink: 0,
                      }}
                    >
                      ★ 新晋级
                    </span>
                  ) : (
                    <span
                      style={{
                        fontFamily: P5_FONTS.mono,
                        fontWeight: 900,
                        fontSize: 16,
                        color: P5_COLORS.ink,
                        flexShrink: 0,
                      }}
                    >
                      ✓ LOCKED
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

/**
 * Post-Heat Advancement & Live Bracket Update Segment (`P5TournamentAdvancement`).
 */
export const P5TournamentAdvancement: React.FC<P5TournamentAdvancementProps> = (
  rawProps
) => {
  const props: P5TournamentAdvancementProps = {
    ...DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS,
    ...rawProps,
    event: {
      ...DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.event,
      ...(rawProps?.event || {}),
    },
    track: {
      ...DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.track,
      ...(rawProps?.track || {}),
    },
    standings:
      Array.isArray(rawProps?.standings) && rawProps.standings.length > 0
        ? rawProps.standings
        : DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.standings,
    groups:
      Array.isArray(rawProps?.groups) && rawProps.groups.length > 0
        ? rawProps.groups
        : DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.groups,
    finalistSlots:
      Array.isArray(rawProps?.finalistSlots) && rawProps.finalistSlots.length > 0
        ? rawProps.finalistSlots
        : DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.finalistSlots,
    progressNodes: Array.isArray(rawProps?.progressNodes)
      ? rawProps.progressNodes
      : DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.progressNodes,
    audio: {
      ...DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.audio,
      ...(rawProps?.audio || {}),
    },
    video: {
      ...DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();

  const tl = useMemo(
    () =>
      computeAdvancementTimeline({
        ...props,
        video: { ...props.video, width, height, fps },
      }),
    [props, width, height, fps]
  );

  const slashTriggers = useMemo(() => [tl.bracketLockStart], [tl.bracketLockStart]);
  const scaleX = width / 1920;
  const scaleY = height / 1080;

  const newSlotCount = props.finalistSlots.filter(
    (s) => s.locked && s.newlyLocked
  ).length;

  return (
    <AbsoluteFill style={{ backgroundColor: P5_COLORS.ink, overflow: "hidden" }}>
      {props.audio.enableBgm && props.audio.bgmSrc ? (
        <Audio
          src={resolveAssetSrc(props.audio.bgmSrc)}
          loop
          volume={(f) => {
            const fadeIn = interpolate(f, [0, Math.round(fps * 0.25)], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
            const fadeOut = interpolate(
              f,
              [durationInFrames - Math.round(fps * 0.35), durationInFrames],
              [1, 0],
              { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
            );
            return props.audio.bgmVolume * fadeIn * fadeOut;
          }}
        />
      ) : null}

      {props.audio.enableSfx ? (
        <>
          {[0, ...slashTriggers].map((sf) => (
            <Sequence
              key={`sfx-slash-${sf}`}
              from={Math.max(0, sf - 3)}
              durationInFrames={Math.round(fps * 0.8)}
            >
              <Audio
                src={resolveAssetSrc("audio/p5/sfx-slash.wav")}
                volume={props.audio.sfxVolume}
              />
            </Sequence>
          ))}

          {/* Qualification stamp slam SFX for advancing rows */}
          {Array.from({ length: Math.min(4, props.advanceCount) }).map((_, idx) => (
            <Sequence
              key={`sfx-stamp-${idx}`}
              from={Math.round(fps * (0.72 + idx * 0.11))}
              durationInFrames={Math.round(fps * 0.45)}
            >
              <Audio
                src={resolveAssetSrc("audio/p5/sfx-slam.wav")}
                volume={props.audio.sfxVolume * 0.85}
              />
            </Sequence>
          ))}

          {/* Finalist slot fly-in SFX */}
          {Array.from({ length: Math.min(4, newSlotCount) }).map((_, idx) => (
            <Sequence
              key={`sfx-lock-${idx}`}
              from={tl.bracketLockStart + Math.round(fps * (0.38 + idx * 0.22))}
              durationInFrames={Math.round(fps * 0.5)}
            >
              <Audio
                src={resolveAssetSrc("audio/p5/sfx-cutin.wav")}
                volume={props.audio.sfxVolume * 0.82}
              />
            </Sequence>
          ))}
        </>
      ) : null}

      <div
        style={{
          width: 1920,
          height: 1080,
          position: "absolute",
          top: 0,
          left: 0,
          transform: `scale(${scaleX}, ${scaleY})`,
          transformOrigin: "top left",
          overflow: "hidden",
        }}
      >
        <Sequence from={tl.stampBoardStart} durationInFrames={tl.stampBoardFrames}>
          <HeatStampBoardScene props={props} />
        </Sequence>

        <Sequence from={tl.bracketLockStart} durationInFrames={tl.bracketLockFrames}>
          <LiveBracketUpdateScene props={props} />
        </Sequence>

        <TournamentHeaderBar
          event={props.event}
          stageBadge={
            frame < tl.bracketLockStart
              ? `${props.stageTitle} · 完赛晋级榜`
              : `晋级形势 · 决赛已锁 ${props.lockedFinalistCount}/${props.totalFinalistSlots} 席`
          }
          subBadge={`前 ${props.advanceCount} 名晋级`}
          progressNodes={props.progressNodes}
        />

        <P5SlashWipeOverlay
          triggerFrames={slashTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.24))}
        />
      </div>
    </AbsoluteFill>
  );
};
