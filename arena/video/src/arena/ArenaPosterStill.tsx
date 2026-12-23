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
 *   - Top-Left Prominent Match Date & Broadcast Time (`12/22 TUE 20:00 UTC+8`)
 *   - Top-Right Stage Badge & `https://arena.rekart.racing`
 *   - Monumental Event Title + Official Website Bar
 *   - Right Target Track Name + Laps + Full-Height 2D Track Map
 *   - Bottom Adaptive 2–8 Contender Cards OR 2–4 Group Bracket (kart omitted for large entrant names)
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
  const soloRacer =
    !hasMultiGroups && props.racers.length === 1 ? props.racers[0] : null;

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
            top: 28,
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
              padding: "12px 30px 14px",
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
                  fontSize: 108,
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
                  fontSize: 92,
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
                  fontSize: 120,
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
                fontSize: 42,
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
                padding: "10px 22px",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 24,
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
            top: 30,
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

        {/* Left Monumental Hero Title & Official URL Block (`y = 224..704`) */}
        <div
          style={{
            position: "absolute",
            left: 56,
            top: 224,
            width: 1016,
            height: 480,
            backgroundColor: "rgba(255, 255, 255, 0.90)",
            border: `1.5px solid ${COLORS.ruleStrong}`,
            borderTop: `6px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: "34px 44px",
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
                marginBottom: 18,
              }}
            >
              <BrandMark size={46} />
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 42,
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
                fontSize: 152,
                ...(titleVisualEms > 5.4 ? { fontSize: 132 } : {}),
                lineHeight: 1.02,
                letterSpacing: "-0.04em",
                color: COLORS.ink,
              }}
            >
              {props.event.title}
              <ArenaVermilionDot size={26} />
            </div>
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
                padding: "14px 26px",
              }}
            >
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 36,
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
                  padding: "14px 24px",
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

        {/* Right Top-Down Track Console (`y = 108..704`) */}
        <div
          style={{
            position: "absolute",
            right: 56,
            top: 108,
            width: 726,
            height: 596,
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
              padding: "18px 26px",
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
              padding: 20,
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

        {/* Bottom Adaptive Roster Strip: Multi-Group Bracket (9..32 entrants) OR 2..8 Contender Cards */}
        {hasMultiGroups ? (
          <div
            style={{
              position: "absolute",
              left: 56,
              right: 56,
              bottom: 28,
              height: 318,
              display: "grid",
              gridTemplateColumns: `repeat(${props.tournamentGroups!.length}, 1fr)`,
              gap: 16,
              zIndex: 40,
            }}
          >
            {props.tournamentGroups!.map((grp, gIdx) => (
              <div
                key={`arena-poster-grp-${grp.groupCode}`}
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `1px solid ${COLORS.ruleStrong}`,
                  borderTop: `3.5px solid ${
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
                      fontSize: 19,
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
                      fontSize: 14,
                      padding: "2px 9px",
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
                          padding: "7px 9px",
                          display: "flex",
                          alignItems: "center",
                          gap: 7,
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
                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: FONTS.sans,
                            fontWeight: 800,
                            fontSize: 18,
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
        ) : soloRacer ? (() => {
          const soloTierVis = resolveArenaTierVisual(
            soloRacer.tier,
            soloRacer.tierLabel
          );
          const soloModeBadge =
            soloRacer.originBadge ||
            (props.selfPlayCars && props.selfPlayCars > 1
              ? `P1–P${props.selfPlayCars} 八车同场自博弈`
              : "单人守擂首发");
          return (
            <div
              style={{
                position: "absolute",
                left: 56,
                right: 56,
                bottom: 28,
                height: 316,
                backgroundColor: COLORS.ceramic,
                border: `1.5px solid ${COLORS.ruleStrong}`,
                borderTop: `5px solid ${soloTierVis.accent}`,
                boxShadow: ARENA_SHADOWS.card,
                display: "flex",
                alignItems: "stretch",
                overflow: "hidden",
                zIndex: 40,
              }}
            >
              {/* Left 3D Character + Painted-Kart Studio Render */}
              <div
                style={{
                  width: 580,
                  flexShrink: 0,
                  position: "relative",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  background: `radial-gradient(ellipse 80% 70% at 50% 58%, ${soloTierVis.glow}, rgba(238, 243, 251, 0.76) 58%, rgba(255, 255, 255, 0.98) 100%)`,
                  borderRight: `1.5px solid ${COLORS.ruleStrong}`,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    position: "absolute",
                    bottom: 18,
                    left: "14%",
                    right: "14%",
                    height: 30,
                    borderRadius: "50%",
                    background:
                      "radial-gradient(ellipse at center, rgba(5, 9, 20, 0.25) 0%, rgba(5, 9, 20, 0.08) 52%, rgba(5, 9, 20, 0) 76%)",
                  }}
                />
                {soloRacer.rigImageSrc ? (
                  <Img
                    src={resolveAssetSrc(soloRacer.rigImageSrc)}
                    style={{
                      width: "94%",
                      height: "92%",
                      objectFit: "contain",
                      position: "relative",
                      zIndex: 2,
                      filter: "drop-shadow(0 14px 18px rgba(5, 9, 20, 0.20))",
                    }}
                  />
                ) : (
                  <ArenaDriverBadge
                    seed={soloRacer.name}
                    slot={soloRacer.slot}
                    division={soloRacer.division}
                    accentColor={soloTierVis.accent}
                    avatarSrc={soloRacer.avatarSrc}
                    size={168}
                  />
                )}
              </div>

              {/* Right Contender Handle, Official Tier & Racing Kart Banner */}
              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: "26px 38px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 16,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                    <span
                      style={{
                        backgroundColor: COLORS.cobalt,
                        color: "#FFFFFF",
                        padding: "6px 18px",
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 22,
                      }}
                    >
                      P{soloRacer.slot} · 首发主角
                    </span>
                    <span
                      style={{
                        backgroundColor: COLORS.emeraldSoft,
                        border: `1.5px solid ${COLORS.emeraldBorder}`,
                        color: COLORS.emeraldInk,
                        padding: "5px 18px",
                        borderRadius: 999,
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 19,
                      }}
                    >
                      ★ {soloModeBadge}
                    </span>
                    <span
                      style={{
                        backgroundColor: COLORS.cobaltSoft,
                        border: `1.5px solid ${COLORS.cobaltBorder}`,
                        color: COLORS.cobalt,
                        padding: "5px 16px",
                        borderRadius: 999,
                        fontFamily: FONTS.mono,
                        fontWeight: 800,
                        fontSize: 19,
                      }}
                    >
                      {soloRacer.division} · {soloRacer.stepLabel}
                    </span>
                  </div>

                  <ArenaTierPill
                    tier={soloRacer.tier}
                    tierLabel={soloRacer.tierLabel}
                    fontSize={22}
                  />
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: 20,
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 68,
                      lineHeight: 1.04,
                      letterSpacing: "-0.03em",
                      color: COLORS.ink,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {soloRacer.name}
                    <ArenaVermilionDot size={16} />
                  </div>

                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 48,
                      color: COLORS.cobalt,
                      flexShrink: 0,
                    }}
                  >
                    {soloRacer.statPrimary}
                  </span>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  {soloRacer.driverName ? (
                    <span
                      style={{
                        backgroundColor: COLORS.studio,
                        border: `1.5px solid ${COLORS.ruleStrong}`,
                        borderLeft: `5px solid ${COLORS.emerald}`,
                        padding: "10px 20px",
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 24,
                        color: COLORS.ink,
                        flexShrink: 0,
                      }}
                    >
                      角色 · {soloRacer.driverName}
                    </span>
                  ) : null}

                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      backgroundColor: COLORS.obsidian,
                      color: "#FFFFFF",
                      borderLeft: `5px solid ${soloTierVis.accent}`,
                      padding: "10px 24px",
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 25,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    赛车 · {soloRacer.kart}
                  </span>
                </div>
              </div>
            </div>
          );
        })() : (
          <div
            style={{
              position: "absolute",
              left: 56,
              right: 56,
              bottom: 32,
              display: "grid",
              gridTemplateColumns: `repeat(${Math.min(8, Math.max(2, props.racers.length))}, 1fr)`,
              gap: 14,
              zIndex: 40,
            }}
          >
            {props.racers.slice(0, 8).map((r, idx) => {
              const shortKart = String(r.kart || "").replace(
                /\s*\([^)]*\)\s*$/,
                ""
              );
              return (
                <div
                  key={`${r.slot}-${r.name}`}
                  style={{
                    backgroundColor: COLORS.ceramic,
                    border: `1px solid ${COLORS.ruleStrong}`,
                    borderTop: `3.5px solid ${
                      idx === 0 ? COLORS.cobalt : COLORS.ink
                    }`,
                    boxShadow: ARENA_SHADOWS.card,
                    padding: "12px 10px",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 7,
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 800,
                      fontSize: 17,
                      color: idx === 0 ? COLORS.cobalt : COLORS.inkBody,
                    }}
                  >
                    P{r.slot} · {r.stepLabel.split(" ")[0]}
                  </div>
                  <ArenaDriverBadge
                    seed={r.name}
                    slot={r.slot}
                    division={r.division}
                    accentColor={idx === 0 ? COLORS.cobalt : COLORS.emerald}
                    avatarSrc={r.avatarSrc}
                    size={96}
                  />
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 21,
                      color: COLORS.ink,
                      maxWidth: "100%",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.name}
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 700,
                      fontSize: 15,
                      color: COLORS.cobalt,
                      maxWidth: "100%",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {shortKart}
                  </div>
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 800,
                      fontSize: 16,
                      color: COLORS.inkMuted,
                    }}
                  >
                    {r.statPrimary}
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
