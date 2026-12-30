import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  spring,
  useVideoConfig,
  useCurrentFrame,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import {
  DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS,
  P5TournamentAdvancementProps,
  computeAdvancementTimeline,
} from "../p5/tournament-types";
import { COLORS, FONTS, SPRING_POP } from "../theme";
import {
  ARENA_SHADOWS,
  ArenaDriverBadge,
  ArenaLaserWipeOverlay,
  ArenaStudioBackground,
  ArenaTopbar,
} from "./ArenaPrimitives";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

/**
 * Beat 1 (`0..4.4s`): Official Portal `.lb-stage` / `.lb-table` Heat Finish Standings
 * + Animated Emerald Qualification Badges & Cutoff Divider!
 */
const ArenaHeatLeaderboardScene: React.FC<{
  props: P5TournamentAdvancementProps;
}> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const rows = props.standings.slice(0, 8);
  const count = Math.max(1, rows.length);
  const rowGap = count >= 7 ? 8 : 12;

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={props.event}
        stageBadge={`${props.stageTitle} · 完赛晋级榜`}
        subBadge={`前 ${props.advanceCount} 名直通总决赛`}
        progressNodes={props.progressNodes}
      />

      <div
        style={{
          position: "absolute",
          top: 112,
          bottom: 30,
          left: 56,
          right: 56,
          backgroundColor: COLORS.ceramic,
          border: `1px solid ${COLORS.ruleStrong}`,
          borderTop: `5px solid ${COLORS.cobalt}`,
          boxShadow: ARENA_SHADOWS.card,
          padding: "16px 24px",
          display: "flex",
          flexDirection: "column",
          zIndex: 35,
        }}
      >
        {/* Portal `.lb-table` Header Bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            padding: "6px 18px 12px",
            borderBottom: `1.5px solid ${COLORS.ruleStrong}`,
            fontFamily: FONTS.mono,
            fontWeight: 800,
            fontSize: 15,
            letterSpacing: "0.08em",
            color: COLORS.inkMuted,
          }}
        >
          <div style={{ width: 92 }}>RANK</div>
          <div style={{ flex: 1 }}>CONTENDER & KART</div>
          <div style={{ width: 220, textAlign: "right", paddingRight: 24 }}>
            FINISH TIME
          </div>
          <div style={{ width: 248, textAlign: "right" }}>QUALIFICATION</div>
        </div>

        {/* Rows + Qualification Cutoff Bar */}
        <div
          style={{
            flex: 1,
            marginTop: 10,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            gap: rowGap,
          }}
        >
          {rows.map((row, idx) => {
            const slide = spring({
              frame: frame - Math.round(fps * (0.04 + idx * 0.05)),
              fps,
              config: SPRING_POP,
            });
            const badgeStart = Math.round(fps * (0.68 + idx * 0.1));
            const badgePop = spring({
              frame: frame - badgeStart,
              fps,
              config: { damping: 13, stiffness: 240, mass: 0.65 },
            });
            const revealed = frame >= badgeStart;
            const isQual = Boolean(row.qualified);
            const showCutoffAfter =
              idx + 1 === props.advanceCount && idx < rows.length - 1;

            const rowOpacity = !isQual && revealed
              ? interpolate(badgePop, [0, 1], [1, 0.58], {
                  extrapolateLeft: "clamp",
                  extrapolateRight: "clamp",
                })
              : 1;

            return (
              <React.Fragment key={`${row.rank}-${row.name}`}>
                <div
                  style={{
                    flex: 1,
                    backgroundColor:
                      isQual && revealed
                        ? idx === 0
                          ? "rgba(0, 68, 255, 0.07)"
                          : "rgba(0, 196, 122, 0.07)"
                        : COLORS.studio,
                    border: `1px solid ${
                      isQual
                        ? idx === 0
                          ? COLORS.cobaltBorder
                          : COLORS.emeraldBorder
                        : COLORS.rule
                    }`,
                    borderLeft: `5px solid ${
                      isQual
                        ? idx === 0
                          ? COLORS.cobalt
                          : COLORS.emerald
                        : COLORS.inkMuted
                    }`,
                    padding: "0 18px",
                    display: "flex",
                    alignItems: "center",
                    gap: 16,
                    opacity: interpolate(slide, [0, 1], [0, 1]) * rowOpacity,
                    transform: `translateX(${interpolate(
                      slide,
                      [0, 1],
                      [60, 0]
                    ).toFixed(1)}px)`,
                  }}
                >
                  {/* Rank Pill (`.lb-rank-num`) */}
                  <div style={{ width: 76, flexShrink: 0 }}>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: 58,
                        height: 44,
                        borderRadius: 999,
                        backgroundColor:
                          row.rank === 1
                            ? COLORS.cobalt
                            : isQual
                              ? COLORS.emerald
                              : COLORS.ceramic,
                        color: isQual ? "#FFFFFF" : COLORS.inkBody,
                        border: isQual
                          ? "none"
                          : `1px solid ${COLORS.ruleStrong}`,
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 23,
                      }}
                    >
                      #{row.rank}
                    </span>
                  </div>

                  {row.rigImageSrc ? (
                    <div
                      style={{
                        width: 112,
                        height: 68,
                        flexShrink: 0,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Img
                        src={resolveAssetSrc(row.rigImageSrc)}
                        style={{
                          maxWidth: "100%",
                          maxHeight: "100%",
                          objectFit: "contain",
                        }}
                      />
                    </div>
                  ) : (
                    <ArenaDriverBadge
                      seed={row.name}
                      slot={row.slot || row.rank}
                      division={row.division}
                      avatarSrc={row.avatarSrc}
                      accentColor={isQual ? COLORS.emerald : COLORS.inkMuted}
                      size={58}
                    />
                  )}

                  {/* Name + Driver + Kart + Cadence */}
                  <div
                    style={{
                      flex: 1,
                      minWidth: 0,
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                    }}
                  >
                    <span
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 30,
                        color: COLORS.ink,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {row.name}
                    </span>

                    {row.driverName ? (
                      <span
                        style={{
                          backgroundColor: COLORS.obsidian,
                          color: "#FFFFFF",
                          padding: "3px 10px",
                          borderRadius: 999,
                          fontFamily: FONTS.sans,
                          fontWeight: 800,
                          fontSize: 16,
                          whiteSpace: "nowrap",
                          flexShrink: 0,
                        }}
                      >
                        {row.driverName}
                      </span>
                    ) : null}

                    <span
                      style={{
                        backgroundColor: COLORS.ceramic,
                        border: `1px solid ${COLORS.ruleStrong}`,
                        color: COLORS.inkBody,
                        padding: "3px 12px",
                        fontFamily: FONTS.sans,
                        fontWeight: 700,
                        fontSize: 18,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {String(row.kart || "").replace(/\s*\([^)]*\)\s*$/, "")}
                    </span>

                    <span
                      style={{
                        backgroundColor: COLORS.cobaltSoft,
                        border: `1px solid ${COLORS.cobaltBorder}`,
                        color: COLORS.cobalt,
                        padding: "3px 11px",
                        borderRadius: 999,
                        fontFamily: FONTS.mono,
                        fontWeight: 800,
                        fontSize: 16,
                        flexShrink: 0,
                      }}
                    >
                      {row.stepLabel}
                    </span>
                  </div>

                  {/* Finish Time & Gap */}
                  <div
                    style={{
                      width: 220,
                      textAlign: "right",
                      paddingRight: 20,
                      flexShrink: 0,
                    }}
                  >
                    <div
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 27,
                        color: row.dnf ? COLORS.vermilion : COLORS.ink,
                      }}
                    >
                      {row.timeText}
                    </div>
                    {row.gapText ? (
                      <div
                        style={{
                          fontFamily: FONTS.mono,
                          fontWeight: 700,
                          fontSize: 14,
                          color: idx === 0 ? COLORS.cobalt : COLORS.inkMuted,
                        }}
                      >
                        {row.gapText}
                      </div>
                    ) : null}
                  </div>

                  {/* Animated Qualification Status Pill (`.my-sub-status-pill.is-ok`) */}
                  <div
                    style={{
                      width: 248,
                      display: "flex",
                      justifyContent: "flex-end",
                      flexShrink: 0,
                    }}
                  >
                    {revealed ? (
                      <div
                        style={{
                          backgroundColor: isQual
                            ? COLORS.emerald
                            : COLORS.ceramicSubtle,
                          color: isQual ? "#FFFFFF" : COLORS.inkMuted,
                          border: `1.5px solid ${
                            isQual ? COLORS.emeraldInk : COLORS.ruleStrong
                          }`,
                          padding: "7px 18px",
                          borderRadius: 999,
                          fontFamily: FONTS.sans,
                          fontWeight: 900,
                          fontSize: 19,
                          boxShadow: isQual
                            ? "0 8px 20px -6px rgba(0, 196, 122, 0.45)"
                            : "none",
                          transform: `scale(${interpolate(
                            badgePop,
                            [0, 1],
                            [1.45, 1]
                          ).toFixed(3)})`,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {isQual ? "✓ 晋级总决赛 · QUALIFIED" : "止步初赛 · ELIMINATED"}
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* Explicit Qualification Cutoff Bar */}
                {showCutoffAfter ? (
                  <div
                    style={{
                      height: 26,
                      display: "flex",
                      alignItems: "center",
                      gap: 14,
                    }}
                  >
                    <div
                      style={{
                        flex: 1,
                        height: 2,
                        background: `linear-gradient(90deg, ${COLORS.cobalt}, ${COLORS.emerald})`,
                      }}
                    />
                    <span
                      style={{
                        backgroundColor: COLORS.obsidian,
                        color: "#6EE7B7",
                        borderLeft: `4px solid ${COLORS.emerald}`,
                        padding: "3px 16px",
                        fontFamily: FONTS.sans,
                        fontWeight: 800,
                        fontSize: 16,
                        letterSpacing: "0.06em",
                      }}
                    >
                      ▲ 晋级分界线 · 本组前 {props.advanceCount} 名直通总决赛 ▲
                    </span>
                    <div
                      style={{
                        flex: 1,
                        height: 2,
                        background: `linear-gradient(90deg, ${COLORS.emerald}, ${COLORS.cobalt})`,
                      }}
                    />
                  </div>
                ) : null}
              </React.Fragment>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};

/**
 * Beat 2 (`4.4..8.8s`): Full Live Tournament Bracket (omitting kart labels in group cells for large entrant names)
 * + Right Anodized Obsidian Grand Finalists Console with Slot Fly-In Lock!
 */
const ArenaLiveBracketScene: React.FC<{
  props: P5TournamentAdvancementProps;
}> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const gCount = Math.max(1, props.groups.length);
  const isFourGroupGrid = gCount >= 4;
  let newlyIdxCounter = 0;

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={props.event}
        stageBadge={`晋级总览 · 决赛已锁 ${props.lockedFinalistCount}/${props.totalFinalistSlots} 席`}
        subBadge={`MATCH ${props.matchNumber}/${props.totalMatches}`}
        progressNodes={props.progressNodes}
      />

      <div
        style={{
          position: "absolute",
          top: 108,
          bottom: 26,
          left: 40,
          right: 40,
          display: "flex",
          alignItems: "stretch",
          gap: 16,
          zIndex: 35,
        }}
      >
        {/* Left Compact Live Qualifier Group Status (`width = 524px`) */}
        <div
          style={{
            width: 524,
            flexShrink: 0,
            display: "grid",
            gridTemplateColumns: isFourGroupGrid ? "1fr 1fr" : "1fr",
            gridTemplateRows: isFourGroupGrid ? "1fr 1fr" : `repeat(${gCount}, 1fr)`,
            gap: 12,
          }}
        >
          {props.groups.map((grp, gIdx) => {
            const isJustFinished = grp.status === "just_finished";
            const isCompleted = grp.status === "completed" || isJustFinished;
            const pop = spring({
              frame: frame - Math.round(fps * (0.04 + gIdx * 0.06)),
              fps,
              config: SPRING_POP,
            });

            return (
              <div
                key={grp.groupId}
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `${isJustFinished ? 2 : 1}px solid ${
                    isJustFinished ? COLORS.cobalt : COLORS.ruleStrong
                  }`,
                  borderTop: `4px solid ${
                    isJustFinished
                      ? COLORS.cobalt
                      : isCompleted
                        ? COLORS.emerald
                        : COLORS.inkMuted
                  }`,
                  boxShadow: isJustFinished
                    ? ARENA_SHADOWS.cobalt
                    : ARENA_SHADOWS.card,
                  padding: "10px 12px",
                  display: "flex",
                  flexDirection: "column",
                  opacity: interpolate(pop, [0, 1], [0, 1]),
                  transform: `scale(${interpolate(pop, [0, 1], [0.95, 1]).toFixed(3)})`,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    marginBottom: 8,
                    paddingBottom: 6,
                    borderBottom: `1px solid ${COLORS.rule}`,
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 19,
                      color: isJustFinished ? COLORS.cobalt : COLORS.ink,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {grp.groupTitle}
                  </span>

                  <span
                    style={{
                      backgroundColor: isJustFinished
                        ? COLORS.cobalt
                        : isCompleted
                          ? COLORS.emeraldSoft
                          : COLORS.studio,
                      color: isJustFinished
                        ? "#FFFFFF"
                        : isCompleted
                          ? COLORS.emeraldInk
                          : COLORS.inkMuted,
                      border: isJustFinished
                        ? "none"
                        : `1px solid ${
                            isCompleted ? COLORS.emeraldBorder : COLORS.ruleStrong
                          }`,
                      padding: "2px 8px",
                      borderRadius: 999,
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 12.5,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {isJustFinished
                      ? "● 本场揭晓"
                      : isCompleted
                        ? "✓ 已锁定"
                        : `待赛·前${grp.advanceCount}`}
                  </span>
                </div>

                {/* Compact Group Roster List */}
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: 4,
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
                            ? COLORS.emeraldSoft
                            : elim
                              ? "rgba(5, 9, 20, 0.025)"
                              : COLORS.studio,
                          border: `1px solid ${
                            qual
                              ? COLORS.emeraldBorder
                              : elim
                                ? "rgba(5, 9, 20, 0.06)"
                                : COLORS.rule
                          }`,
                          borderLeft: `3px solid ${
                            qual
                              ? COLORS.emerald
                              : elim
                                ? "rgba(100, 116, 148, 0.3)"
                                : COLORS.cobalt
                          }`,
                          padding: "4px 8px",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          minWidth: 0,
                        }}
                      >
                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: FONTS.sans,
                            fontWeight: qual ? 900 : 700,
                            fontSize: 15.5,
                            color: elim ? COLORS.inkMuted : COLORS.ink,
                            opacity: elim ? 0.58 : 1,
                            textDecoration: elim ? "line-through" : "none",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          <span
                            style={{
                              fontFamily: FONTS.mono,
                              fontSize: 13,
                              color: qual ? COLORS.emeraldInk : COLORS.inkMuted,
                              marginRight: 5,
                            }}
                          >
                            #{m.rank || m.seed}
                          </span>
                          {m.name}
                        </div>

                        {qual ? (
                          <span
                            style={{
                              backgroundColor: COLORS.emerald,
                              color: "#FFFFFF",
                              fontFamily: FONTS.sans,
                              fontWeight: 900,
                              fontSize: 11.5,
                              padding: "1px 6px",
                              borderRadius: 999,
                              flexShrink: 0,
                            }}
                          >
                            晋级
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

        {/* Center Animated Telemetry Flow Chevrons */}
        <div
          style={{
            width: 24,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 14,
            flexShrink: 0,
          }}
        >
          {[0, 1, 2].map((aIdx) => {
            const pulse = 0.35 + 0.65 * Math.sin(frame * 0.18 - aIdx * 0.8);
            return (
              <div
                key={aIdx}
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 28,
                  color: COLORS.cobalt,
                  opacity: pulse,
                }}
              >
                →
              </div>
            );
          })}
        </div>

        {/* Right HERO Panel: 4×2 Large 3D Grand Finalist Portrait Showcase Grid (`flex: 1`, `~1260px`) */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            backgroundColor: COLORS.obsidian,
            borderTop: `5px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.obsidian,
            padding: "16px 20px 18px",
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
              paddingBottom: 10,
              borderBottom: `1px solid ${COLORS.ruleDarkStrong}`,
              flexShrink: 0,
            }}
          >
            <div>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 14,
                  letterSpacing: "0.08em",
                  color: "#93C5FD",
                }}
              >
                GRAND FINAL GRID
              </div>
              <div
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 30,
                  color: "#FFFFFF",
                }}
              >
                总决赛晋级席位
              </div>
            </div>

            <span
              style={{
                backgroundColor: "rgba(0, 196, 122, 0.18)",
                border: "1px solid rgba(52, 211, 153, 0.42)",
                color: "#6EE7B7",
                padding: "7px 18px",
                borderRadius: 999,
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 21,
              }}
            >
              已锁定 {props.lockedFinalistCount} / {props.totalFinalistSlots}
            </span>
          </div>

          <div
            style={{
              flex: 1,
              minHeight: 0,
              display: "grid",
              gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
              gridTemplateRows: "repeat(2, minmax(0, 1fr))",
              gap: 14,
            }}
          >
            {props.finalistSlots.slice(0, 8).map((slot) => {
              const isNew = Boolean(slot.newlyLocked && slot.locked);
              const myNewOrder = isNew ? newlyIdxCounter++ : 0;
              const flyIn = isNew
                ? spring({
                    frame: frame - Math.round(fps * (0.36 + myNewOrder * 0.2)),
                    fps,
                    config: { damping: 13, stiffness: 225, mass: 0.68 },
                  })
                : 1;

              if (!slot.locked) {
                return (
                  <div
                    key={`arena-final-slot-${slot.finalSlot}`}
                    style={{
                      backgroundColor: "rgba(255, 255, 255, 0.03)",
                      border: `1.5px dashed ${COLORS.ruleDarkStrong}`,
                      padding: "16px",
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 10,
                    }}
                  >
                    <span
                      style={{
                        backgroundColor: "rgba(56, 189, 248, 0.12)",
                        border: "1px solid rgba(56, 189, 248, 0.3)",
                        color: "#93C5FD",
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 24,
                        padding: "5px 16px",
                        letterSpacing: "0.04em",
                      }}
                    >
                      FINAL P{slot.finalSlot}
                    </span>
                    <span
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 700,
                        fontSize: 18,
                        color: "#94A3B8",
                        textAlign: "center",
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
                  key={`arena-final-slot-${slot.finalSlot}`}
                  style={{
                    backgroundColor: isNew ? COLORS.ceramic : COLORS.obsidian2,
                    color: isNew ? COLORS.ink : "#FFFFFF",
                    border: `2px solid ${
                      isNew ? COLORS.emerald : "rgba(56, 189, 248, 0.36)"
                    }`,
                    borderTop: `5px solid ${
                      isNew ? COLORS.emerald : COLORS.cobalt
                    }`,
                    boxShadow: isNew ? ARENA_SHADOWS.cobalt : "none",
                    display: "flex",
                    flexDirection: "column",
                    minWidth: 0,
                    minHeight: 0,
                    overflow: "hidden",
                    transform: `translateY(${interpolate(
                      flyIn,
                      [0, 1],
                      [42, 0]
                    ).toFixed(1)}px) scale(${interpolate(
                      flyIn,
                      [0, 0.7, 1],
                      [0.92, 1.03, 1]
                    ).toFixed(3)})`,
                    opacity: interpolate(flyIn, [0, 0.2, 1], [0, 1, 1], {
                      extrapolateLeft: "clamp",
                      extrapolateRight: "clamp",
                    }),
                  }}
                >
                  {/* Card Top Header: Slot + Origin + Status Pill */}
                  <div
                    style={{
                      padding: "8px 10px",
                      backgroundColor: isNew
                        ? "rgba(255, 255, 255, 0.96)"
                        : "rgba(5, 9, 20, 0.45)",
                      borderBottom: `1px solid ${
                        isNew ? COLORS.rule : COLORS.ruleDarkStrong
                      }`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span
                        style={{
                          backgroundColor: isNew ? COLORS.cobalt : COLORS.obsidian3,
                          color: "#FFFFFF",
                          fontFamily: FONTS.mono,
                          fontWeight: 900,
                          fontSize: 17,
                          padding: "2px 8px",
                        }}
                      >
                        P{slot.finalSlot}
                      </span>
                      <span
                        style={{
                          fontFamily: FONTS.sans,
                          fontWeight: 800,
                          fontSize: 14,
                          color: isNew ? COLORS.inkMuted : "#93C5FD",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {slot.sourceLabel}
                      </span>
                    </div>

                    {isNew ? (
                      <span
                        style={{
                          backgroundColor: COLORS.emerald,
                          color: "#FFFFFF",
                          padding: "2px 9px",
                          borderRadius: 999,
                          fontFamily: FONTS.sans,
                          fontWeight: 900,
                          fontSize: 13,
                          flexShrink: 0,
                        }}
                      >
                        ★ 新晋级
                      </span>
                    ) : (
                      <span
                        style={{
                          fontFamily: FONTS.mono,
                          fontWeight: 800,
                          fontSize: 13,
                          color: "#6EE7B7",
                          flexShrink: 0,
                        }}
                      >
                        ✓ LOCKED
                      </span>
                    )}
                  </div>

                  {/* HUGE Central 3D Seated-Character + Painted-Kart Showroom Stage */}
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      position: "relative",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: "6px 8px",
                      background: isNew
                        ? "radial-gradient(ellipse 84% 72% at 50% 56%, rgba(0, 196, 122, 0.20), rgba(238, 243, 251, 0.72) 58%, rgba(255, 255, 255, 0.98) 100%)"
                        : "radial-gradient(ellipse 84% 72% at 50% 56%, rgba(56, 189, 248, 0.22), rgba(15, 23, 42, 0.82) 62%, rgba(9, 14, 28, 0.98) 100%)",
                      overflow: "hidden",
                    }}
                  >
                    {slot.rigImageSrc ? (
                      <Img
                        src={resolveAssetSrc(slot.rigImageSrc)}
                        style={{
                          width: "96%",
                          height: "96%",
                          objectFit: "contain",
                        }}
                      />
                    ) : (
                      <ArenaDriverBadge
                        seed={slot.name || `Slot${slot.finalSlot}`}
                        slot={slot.finalSlot}
                        division={slot.division || "AI"}
                        avatarSrc={slot.avatarSrc}
                        accentColor={isNew ? COLORS.emerald : COLORS.cobalt}
                        size={128}
                      />
                    )}
                  </div>

                  {/* Bold Driver + Kart Footer */}
                  <div
                    style={{
                      padding: "8px 12px 10px",
                      backgroundColor: isNew ? COLORS.ceramic : COLORS.obsidian2,
                      borderTop: `1px solid ${
                        isNew ? COLORS.ruleStrong : COLORS.ruleDarkStrong
                      }`,
                      flexShrink: 0,
                    }}
                  >
                    <div
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 25,
                        lineHeight: 1.12,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {slot.name}
                    </div>
                    <div
                      style={{
                        marginTop: 3,
                        fontFamily: FONTS.sans,
                        fontWeight: 800,
                        fontSize: 15.5,
                        color: isNew ? COLORS.cobalt : "#93C5FD",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {shortKart}
                    </div>
                  </div>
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
 * Official ReKart Arena Website Style Post-Heat Advancement & Live Bracket Update (`ArenaTournamentAdvancement`).
 */
export const ArenaTournamentAdvancement: React.FC<
  P5TournamentAdvancementProps
> = (rawProps) => {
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
      bgmSrc: resolveArenaBgmSrc(rawProps?.audio?.bgmSrc),
    },
    video: {
      ...DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const { width, height, fps, durationInFrames } = useVideoConfig();

  const tl = useMemo(
    () =>
      computeAdvancementTimeline({
        ...props,
        video: { ...props.video, width, height, fps },
      }),
    [props, width, height, fps]
  );

  const wipeTriggers = useMemo(() => [tl.bracketLockStart], [tl.bracketLockStart]);
  const scaleX = width / 1920;
  const scaleY = height / 1080;
  const newSlotCount = props.finalistSlots.filter(
    (s) => s.locked && s.newlyLocked
  ).length;

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, overflow: "hidden" }}>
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
          {[0, ...wipeTriggers].map((wf) => (
            <Sequence
              key={`arena-adv-tr-${wf}`}
              from={Math.max(0, wf - 3)}
              durationInFrames={Math.round(fps * 0.7)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
                volume={props.audio.sfxVolume}
              />
            </Sequence>
          ))}

          {Array.from({ length: Math.min(4, props.advanceCount) }).map((_, idx) => (
            <Sequence
              key={`arena-adv-qual-${idx}`}
              from={Math.round(fps * (0.68 + idx * 0.1))}
              durationInFrames={Math.round(fps * 0.4)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                volume={props.audio.sfxVolume * 0.85}
              />
            </Sequence>
          ))}

          {Array.from({ length: Math.min(4, newSlotCount) }).map((_, idx) => (
            <Sequence
              key={`arena-adv-lock-${idx}`}
              from={tl.bracketLockStart + Math.round(fps * (0.36 + idx * 0.2))}
              durationInFrames={Math.round(fps * 0.4)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                volume={props.audio.sfxVolume * 0.85}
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
          <ArenaHeatLeaderboardScene props={props} />
        </Sequence>

        <Sequence from={tl.bracketLockStart} durationInFrames={tl.bracketLockFrames}>
          <ArenaLiveBracketScene props={props} />
        </Sequence>

        <ArenaLaserWipeOverlay
          triggerFrames={wipeTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.22))}
        />
      </div>
    </AbsoluteFill>
  );
};
