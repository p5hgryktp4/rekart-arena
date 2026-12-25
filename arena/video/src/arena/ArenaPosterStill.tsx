import React from "react";
import { AbsoluteFill, Img, useVideoConfig } from "remotion";
import { BrandMark } from "../components/BrandMark";
import { parseP5DateStamp, resolveAssetSrc } from "../p5/P5Primitives";
import {
  DEFAULT_P5_OPENER_PROPS,
  P5RaceOpenerProps,
} from "../p5/types";
import { COLORS, FONTS } from "../theme";
import {
  ARENA_SHADOWS,
  ArenaDriverBadge,
  ArenaStudioBackground,
  ArenaTierPill,
  ArenaVermilionDot,
  ensureHttpsUrl,
  resolveArenaTierVisual,
} from "./ArenaPrimitives";

/**
 * Official ReKart Arena Website Style 16:9 Cover Poster (`Still` id: `ArenaRacePoster`).
 *
 * Pure spectator essentials at monumental scale:
 *   - Top-Left Prominent Match Date & Broadcast Time (`12/24 THU 20:00 UTC+8`)
 *   - Top-Right Stage Badge & `https://arena.rekart.racing`
 *   - Monumental Event Title (`32强淘汰赛`) + Dynamic Subtitle (`event.titleSub`) + Official Website Bar
 *   - Right Target Track Name + Laps + Full-Height 2D Track Map
 *   - Bottom Adaptive 1–8 Contender 3D Seated-Character + Painted-Kart Showroom Cards
 *     OR 2–4 Group Seeding Bracket with 3D Racer Thumbnails
 */
export const ArenaPosterStill: React.FC<P5RaceOpenerProps> = (rawProps) => {
  const props: P5RaceOpenerProps = {
    ...DEFAULT_P5_OPENER_PROPS,
    ...rawProps,
    event: { ...DEFAULT_P5_OPENER_PROPS.event, ...(rawProps?.event || {}) },
    track: { ...DEFAULT_P5_OPENER_PROPS.track, ...(rawProps?.track || {}) },
    racers:
      Array.isArray(rawProps?.racers) && rawProps.racers.length > 0
        ? rawProps.racers
        : DEFAULT_P5_OPENER_PROPS.racers,
  };

  const { width, height } = useVideoConfig();
  const scaleX = width / 1920;
  const scaleY = height / 1080;
  const brandName = String(props.event.brandName || "REKART ARENA").trim() || "REKART ARENA";
  const rawSubtitle = String(props.event.titleSub || "").trim();
  const showTitleSub =
    Boolean(rawSubtitle) && rawSubtitle.toUpperCase() !== brandName.toUpperCase();
  const siteUrl = ensureHttpsUrl(
    props.event.siteUrl !== undefined
      ? props.event.siteUrl
      : "https://arena.rekart.racing"
  );
  const minimapSrc =
    props.track.minimapSrc || `minimaps/arena/${props.track.id}.svg`;
  const { year, month, day } = parseP5DateStamp(props.event.dateStamp);
  const dateHeader =
    props.locale === "en"
      ? year
        ? `${year} · MATCH DATE`
        : "MATCH DATE"
      : props.locale === "ko"
        ? year
          ? `${year} · 매치 일자`
          : "매치 일자"
        : year
          ? `${year} · 比赛日期`
          : "比赛日期";

  const titleVisualEms = Array.from(String(props.event.title || "")).reduce(
    (sum, ch) => sum + (/[\x20-\x7E]/.test(ch) ? 0.58 : 1),
    0
  );
  const hasMultiGroups =
    Array.isArray(props.tournamentGroups) && props.tournamentGroups.length >= 2;
  const posterRacers = props.racers.slice(0, 8);
  const isWideCards = posterRacers.length <= 4;

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, overflow: "hidden" }}>
      <div
        style={{
          width: 1920,
          height: 1080,
          position: "absolute",
          top: 0,
          left: 0,
          transform: `scale(${scaleX}, ${scaleY})`,
          transformOrigin: "top left",
        }}
      >
        <ArenaStudioBackground variant="ceramic" />

        {/* TOP-LEFT HERO FOCAL POINT: Prominent Architectural Match Date Console */}
        <div
          style={{
            position: "absolute",
            top: 26,
            left: 56,
            zIndex: 60,
            display: "flex",
            alignItems: "stretch",
            gap: 16,
          }}
        >
          <div
            style={{
              backgroundColor: COLORS.obsidian,
              borderTop: `5px solid ${COLORS.cobalt}`,
              boxShadow: ARENA_SHADOWS.obsidian,
              padding: "11px 28px 13px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontFamily: FONTS.sans,
                fontWeight: 800,
                fontSize: 17,
                letterSpacing: "0.04em",
                color: "#93C5FD",
                marginBottom: 4,
              }}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  backgroundColor: COLORS.vermilion,
                }}
              />
              {dateHeader}
            </div>

            <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 104,
                  lineHeight: 0.9,
                  letterSpacing: "-0.04em",
                  color: "#FFFFFF",
                }}
              >
                {month}
              </span>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 88,
                  lineHeight: 0.9,
                  color: COLORS.sky,
                  margin: "0 4px",
                }}
              >
                /
              </span>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 114,
                  lineHeight: 0.88,
                  letterSpacing: "-0.04em",
                  color: "#FFFFFF",
                }}
              >
                {day}
              </span>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <div
              style={{
                flex: 1,
                backgroundColor: COLORS.cobalt,
                color: "#FFFFFF",
                padding: "0 26px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 40,
                letterSpacing: "0.06em",
                boxShadow: ARENA_SHADOWS.cobalt,
              }}
            >
              {props.event.dayOfWeek}
            </div>

            <div
              style={{
                backgroundColor: COLORS.ceramic,
                color: COLORS.ink,
                border: `1.5px solid ${COLORS.ruleStrong}`,
                borderLeft: `4px solid ${COLORS.emerald}`,
                padding: "9px 22px",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 23,
                letterSpacing: "0.02em",
                boxShadow: ARENA_SHADOWS.card,
              }}
            >
              {props.event.timeOfDay}
            </div>
          </div>
        </div>

        {/* Top-Right Round / Stage Architectural Badge + Official `https://` Portal URL */}
        <div
          style={{
            position: "absolute",
            top: 28,
            right: 56,
            zIndex: 45,
            display: "flex",
            alignItems: "center",
            gap: 12,
          }}
        >
          <div
            style={{
              backgroundColor: COLORS.ceramic,
              border: `1.5px solid ${COLORS.cobaltBorder}`,
              borderTop: `3px solid ${COLORS.cobalt}`,
              color: COLORS.cobalt,
              padding: "9px 22px",
              fontFamily: FONTS.sans,
              fontWeight: 800,
              fontSize: 22,
              boxShadow: ARENA_SHADOWS.card,
            }}
          >
            {props.event.roundLabel}
          </div>

          {siteUrl ? (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                backgroundColor: COLORS.obsidian,
                borderTop: `3px solid ${COLORS.emerald}`,
                color: "#FFFFFF",
                padding: "9px 22px",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 21,
                boxShadow: ARENA_SHADOWS.card,
              }}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  backgroundColor: COLORS.emerald,
                }}
              />
              {siteUrl}
            </div>
          ) : null}
        </div>

        {/* Left Monumental Hero Title, Dynamic Subtitle & Official URL Block (`y = 216..678`) */}
        <div
          style={{
            position: "absolute",
            left: 56,
            top: 216,
            width: 1016,
            height: 462,
            backgroundColor: "rgba(255, 255, 255, 0.92)",
            border: `1.5px solid ${COLORS.ruleStrong}`,
            borderTop: `6px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: showTitleSub ? "26px 42px 26px" : "32px 42px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            zIndex: 35,
          }}
        >
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 14,
                marginBottom: showTitleSub ? 10 : 16,
              }}
            >
              <BrandMark size={44} />
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 40,
                  letterSpacing: "-0.03em",
                  color: COLORS.ink,
                }}
              >
                ReKart <span style={{ color: COLORS.cobalt }}>Arena</span>
              </span>
            </div>

            {/* Monumental Event Title */}
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: showTitleSub ? 136 : 148,
                ...(titleVisualEms > 5.4
                  ? { fontSize: showTitleSub ? 120 : 130 }
                  : {}),
                lineHeight: 1.02,
                letterSpacing: "-0.04em",
                color: COLORS.ink,
                whiteSpace: "nowrap",
              }}
            >
              {props.event.title}
              <ArenaVermilionDot size={26} />
            </div>

            {/* Dynamic Field & Stage Subtitle */}
            {showTitleSub ? (
              <div
                style={{
                  marginTop: 12,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 12,
                  backgroundColor: COLORS.studio,
                  border: `1.5px solid ${COLORS.ruleStrong}`,
                  borderLeft: `5px solid ${COLORS.cobalt}`,
                  padding: "8px 22px",
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 27,
                  lineHeight: 1.2,
                  color: COLORS.inkBody,
                  whiteSpace: "nowrap",
                }}
              >
                {rawSubtitle}
              </div>
            ) : null}
          </div>

          {/* Large Track & Website Console Row */}
          <div
            style={{
              display: "flex",
              alignItems: "stretch",
              gap: 16,
            }}
          >
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 16,
                backgroundColor: COLORS.studio,
                border: `1.5px solid ${COLORS.ruleStrong}`,
                borderLeft: `6px solid ${COLORS.cobalt}`,
                padding: "13px 26px",
              }}
            >
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 35,
                  color: COLORS.ink,
                }}
              >
                {props.track.name}
              </span>
              <span
                style={{
                  backgroundColor: COLORS.cobalt,
                  color: "#FFFFFF",
                  padding: "5px 16px",
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 22,
                }}
              >
                {props.track.laps} 圈
              </span>
            </div>

            {siteUrl ? (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: COLORS.obsidian,
                  color: "#FFFFFF",
                  borderLeft: `6px solid ${COLORS.emerald}`,
                  padding: "13px 24px",
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 27,
                }}
              >
                {siteUrl}
              </div>
            ) : null}
          </div>
        </div>

        {/* Right Top-Down Track Console (`y = 104..678`) */}
        <div
          style={{
            position: "absolute",
            right: 56,
            top: 104,
            width: 726,
            height: 574,
            backgroundColor: COLORS.obsidian,
            border: "1px solid rgba(5, 9, 20, 0.28)",
            borderTop: `5px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.obsidian,
            display: "flex",
            flexDirection: "column",
            zIndex: 34,
          }}
        >
          <div
            style={{
              padding: "16px 26px",
              backgroundColor: COLORS.obsidian2,
              borderBottom: `1px solid ${COLORS.ruleDarkStrong}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 32,
                color: "#FFFFFF",
              }}
            >
              {props.track.name}
            </span>
            <span
              style={{
                backgroundColor: COLORS.cobalt,
                color: "#FFFFFF",
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 22,
                padding: "5px 16px",
              }}
            >
              {props.track.laps} 圈
            </span>
          </div>

          <div
            style={{
              flex: 1,
              position: "relative",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 18,
              overflow: "hidden",
            }}
          >
            <Img
              src={resolveAssetSrc(minimapSrc)}
              style={{
                width: "96%",
                height: "96%",
                objectFit: "contain",
              }}
            />
          </div>
        </div>

        {/* Bottom Adaptive Roster Strip (`y = 698..1056`, `height = 358px`):
            Multi-Group Bracket (`9..32` entrants) OR Unified `1..8` 3D Showroom Contender Cards */}
        {hasMultiGroups ? (
          <div
            style={{
              position: "absolute",
              left: 56,
              right: 56,
              top: 698,
              bottom: 24,
              display: "grid",
              gridTemplateColumns: `repeat(${props.tournamentGroups!.length}, 1fr)`,
              gap: 14,
              zIndex: 40,
            }}
          >
            {props.tournamentGroups!.map((grp, gIdx) => (
              <div
                key={`arena-poster-grp-${grp.groupCode}`}
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `1.5px solid ${COLORS.ruleStrong}`,
                  borderTop: `4px solid ${
                    gIdx === 0 ? COLORS.cobalt : COLORS.ink
                  }`,
                  boxShadow: ARENA_SHADOWS.card,
                  padding: "10px 14px",
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 8,
                    paddingBottom: 6,
                    borderBottom: `1px solid ${COLORS.rule}`,
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 20,
                      color: COLORS.ink,
                    }}
                  >
                    {grp.groupTitle}
                  </span>
                  <span
                    style={{
                      backgroundColor: COLORS.emeraldSoft,
                      border: `1px solid ${COLORS.emeraldBorder}`,
                      color: COLORS.emeraldInk,
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 14.5,
                      padding: "2px 10px",
                      borderRadius: 999,
                    }}
                  >
                    前 {grp.advanceCount} 晋级
                  </span>
                </div>

                <div
                  style={{
                    flex: 1,
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "6px 8px",
                    alignContent: "space-between",
                  }}
                >
                  {grp.members.slice(0, 8).map((m, mIdx) => {
                    const topSeed = mIdx < grp.advanceCount;
                    return (
                      <div
                        key={`${grp.groupCode}-${m.seed}-${m.name}`}
                        style={{
                          backgroundColor: topSeed
                            ? COLORS.cobaltSoft
                            : COLORS.studio,
                          border: `1px solid ${
                            topSeed ? COLORS.cobaltBorder : COLORS.rule
                          }`,
                          padding: "4px 8px",
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            fontFamily: FONTS.mono,
                            fontWeight: 800,
                            fontSize: 13,
                            color: topSeed ? COLORS.cobalt : COLORS.inkMuted,
                            flexShrink: 0,
                          }}
                        >
                          #{m.seed}
                        </span>
                        {m.rigImageSrc ? (
                          <div
                            style={{
                              width: 52,
                              height: 36,
                              flexShrink: 0,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Img
                              src={resolveAssetSrc(m.rigImageSrc)}
                              style={{
                                width: "100%",
                                height: "100%",
                                objectFit: "contain",
                                filter: "drop-shadow(0 3px 5px rgba(5, 9, 20, 0.22))",
                              }}
                            />
                          </div>
                        ) : null}
                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: FONTS.sans,
                            fontWeight: 800,
                            fontSize: 17.5,
                            color: COLORS.ink,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {m.name}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div
            style={{
              position: "absolute",
              left: 56,
              right: 56,
              top: 698,
              bottom: 24,
              display: "grid",
              gridTemplateColumns:
                posterRacers.length === 1
                  ? "minmax(0, 480px)"
                  : `repeat(${Math.min(8, posterRacers.length)}, minmax(0, 1fr))`,
              justifyContent: "center",
              gap: 12,
              zIndex: 40,
            }}
          >
            {posterRacers.map((r) => {
              const tierVisual = resolveArenaTierVisual(r.tier, r.tierLabel);
              const shortKart = String(r.kart || "").replace(
                /\s*\([^)]*\)\s*$/,
                ""
              );
              const shortStep = String(r.stepLabel || "16ms").split(" ")[0];

              return (
                <div
                  key={`${r.slot}-${r.name}`}
                  style={{
                    backgroundColor: COLORS.ceramic,
                    border: `1.5px solid ${COLORS.ruleStrong}`,
                    borderTop: `4.5px solid ${tierVisual.accent}`,
                    boxShadow: ARENA_SHADOWS.card,
                    display: "flex",
                    flexDirection: "column",
                    minWidth: 0,
                    minHeight: 0,
                    overflow: "hidden",
                  }}
                >
                  {/* Card Header: Grid Slot + Step Cadence + Official Colored Tier Pill */}
                  <div
                    style={{
                      padding: "7px 10px 6px",
                      backgroundColor: "rgba(255, 255, 255, 0.96)",
                      borderBottom: `1px solid ${COLORS.rule}`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 5,
                      flexShrink: 0,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 5,
                        minWidth: 0,
                      }}
                    >
                      <span
                        style={{
                          backgroundColor:
                            r.slot === 1 ? COLORS.cobalt : COLORS.obsidian,
                          color: "#FFFFFF",
                          fontFamily: FONTS.mono,
                          fontWeight: 900,
                          fontSize: 16,
                          lineHeight: 1.05,
                          padding: "3px 8px",
                          letterSpacing: "-0.02em",
                          flexShrink: 0,
                        }}
                      >
                        P{r.slot}
                      </span>
                      <span
                        style={{
                          backgroundColor: COLORS.cobaltSoft,
                          border: `1px solid ${COLORS.cobaltBorder}`,
                          color: COLORS.cobalt,
                          padding: "2px 7px",
                          borderRadius: 999,
                          fontFamily: FONTS.mono,
                          fontWeight: 800,
                          fontSize: 13.5,
                          whiteSpace: "nowrap",
                          flexShrink: 0,
                        }}
                      >
                        {shortStep}
                      </span>
                    </div>

                    <ArenaTierPill
                      tier={r.tier}
                      tierLabel={r.tierLabel}
                      fontSize={14}
                    />
                  </div>

                  {/* Central 3D Seated-Character + Painted-Kart Studio Showroom Stage */}
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      position: "relative",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      background: `radial-gradient(ellipse 80% 68% at 50% 56%, ${tierVisual.glow}, rgba(238, 243, 251, 0.74) 58%, rgba(255, 255, 255, 0.98) 100%)`,
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        position: "absolute",
                        bottom: 8,
                        left: "12%",
                        right: "12%",
                        height: 20,
                        borderRadius: "50%",
                        background:
                          "radial-gradient(ellipse at center, rgba(5, 9, 20, 0.24) 0%, rgba(5, 9, 20, 0.08) 52%, rgba(5, 9, 20, 0) 76%)",
                        pointerEvents: "none",
                      }}
                    />

                    {r.rigImageSrc ? (
                      <Img
                        src={resolveAssetSrc(r.rigImageSrc)}
                        style={{
                          width: "96%",
                          height: "94%",
                          objectFit: "contain",
                          position: "relative",
                          zIndex: 2,
                          filter: "drop-shadow(0 10px 14px rgba(5, 9, 20, 0.20))",
                        }}
                      />
                    ) : (
                      <ArenaDriverBadge
                        seed={r.name}
                        slot={r.slot}
                        division={r.division}
                        accentColor={tierVisual.accent}
                        avatarSrc={r.avatarSrc}
                        size={108}
                      />
                    )}
                  </div>

                  {/* Card Identity Footer: Team/Slot Name + Rating + Character Pill + Chinese Kart */}
                  <div
                    style={{
                      padding: "8px 10px 9px",
                      backgroundColor: COLORS.ceramic,
                      borderTop: `1px solid ${COLORS.ruleStrong}`,
                      flexShrink: 0,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          fontFamily: FONTS.sans,
                          fontWeight: 900,
                          fontSize: isWideCards ? 24 : 19.5,
                          lineHeight: 1.12,
                          letterSpacing: "-0.025em",
                          color: COLORS.ink,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {r.name}
                      </span>

                      <span
                        style={{
                          fontFamily: FONTS.mono,
                          fontWeight: 900,
                          fontSize: isWideCards ? 18 : 14.5,
                          letterSpacing: "-0.02em",
                          color: r.slot === 1 ? COLORS.cobalt : COLORS.inkMuted,
                          flexShrink: 0,
                        }}
                      >
                        {r.statPrimary}
                      </span>
                    </div>

                    <div
                      style={{
                        marginTop: 5,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        minWidth: 0,
                      }}
                    >
                      {r.driverName ? (
                        <span
                          style={{
                            backgroundColor: COLORS.obsidian,
                            color: "#FFFFFF",
                            borderLeft: `3px solid ${tierVisual.accent}`,
                            padding: "1px 7px",
                            fontFamily: FONTS.sans,
                            fontWeight: 800,
                            fontSize: isWideCards ? 16 : 14,
                            lineHeight: 1.25,
                            flexShrink: 0,
                          }}
                        >
                          {r.driverName}
                        </span>
                      ) : null}

                      <span
                        style={{
                          fontFamily: FONTS.sans,
                          fontWeight: 800,
                          fontSize: isWideCards ? 17 : 14.5,
                          lineHeight: 1.25,
                          color: COLORS.cobalt,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {shortKart}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};
