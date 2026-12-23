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
  ArenaVermilionDot,
  ensureHttpsUrl,
} from "./ArenaPrimitives";

/**
 * Official ReKart Arena Website Style 16:9 Cover Poster (`Still` id: `ArenaRacePoster`).
 *
 * Combines the portal's Sunlit Ceramic lightfield (`#f6f8fc -> #ffffff`), Anodized Obsidian
 * telemetry consoles (`#050914` + `border-top: 4px solid #0044ff`), prominent top-left
 * Match Date card, explicit top-right `https://arena.rekart.racing` pill, full-density
 * official telemetry spec cards, and adaptive 2–8 car OR 2–4 group bottom roster strip.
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
        : "OFFICIAL MATCH DATE"
      : props.locale === "ko"
        ? year
          ? `${year} · 매치 일자`
          : "OFFICIAL MATCH DATE · 매치 일자"
        : year
          ? `${year} · 比赛日期`
          : "OFFICIAL MATCH DATE · 比赛日期";

  const hasMultiGroups =
    Array.isArray(props.tournamentGroups) && props.tournamentGroups.length >= 2;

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
          {/* Giant Obsidian + Cobalt Date Slab */}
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
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 16,
                letterSpacing: "0.06em",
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

          {/* Stacked Weekday & Broadcast Time Architectural Pills */}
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
              padding: "9px 20px",
              fontFamily: FONTS.sans,
              fontWeight: 800,
              fontSize: 21,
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
                padding: "9px 20px",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 20,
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

        {/* Left Full-Density Hero Block (`y = 216..704`) */}
        <div
          style={{
            position: "absolute",
            left: 56,
            top: 216,
            width: 1016,
            height: 488,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            zIndex: 35,
          }}
        >
          <div>
            {/* Portal Brand Row */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 14,
                marginBottom: 12,
              }}
            >
              <BrandMark size={44} />
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 38,
                  letterSpacing: "-0.03em",
                  color: COLORS.ink,
                }}
              >
                ReKart <span style={{ color: COLORS.cobalt }}>Arena</span>
              </span>
              <span
                style={{
                  marginLeft: 8,
                  padding: "4px 15px",
                  borderRadius: 999,
                  backgroundColor: COLORS.emeraldSoft,
                  border: `1px solid ${COLORS.emeraldBorder}`,
                  color: COLORS.emeraldInk,
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 17,
                }}
              >
                LIVE AI RACING · 实时闭环竞技
              </span>
            </div>

            {/* Giant Official Portal Headline + Vermilion Skewed Square */}
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 118,
                lineHeight: 1.03,
                letterSpacing: "-0.038em",
                color: COLORS.ink,
              }}
            >
              {props.event.title}
              <ArenaVermilionDot size={22} />
            </div>

            {/* Joined Track & Official Portal URL Console */}
            <div
              style={{
                marginTop: 18,
                display: "flex",
                alignItems: "stretch",
                gap: 14,
              }}
            >
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 16,
                  backgroundColor: COLORS.ceramic,
                  border: `1.5px solid ${COLORS.ruleStrong}`,
                  borderLeft: `5px solid ${COLORS.cobalt}`,
                  padding: "11px 22px",
                  boxShadow: ARENA_SHADOWS.card,
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 32,
                    color: COLORS.ink,
                  }}
                >
                  {props.track.name}
                </span>
                <span
                  style={{
                    backgroundColor: COLORS.cobaltSoft,
                    border: `1px solid ${COLORS.cobaltBorder}`,
                    color: COLORS.cobalt,
                    padding: "4px 12px",
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 19,
                  }}
                >
                  {props.track.laps} LAPS
                </span>
              </div>

              {siteUrl ? (
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    backgroundColor: COLORS.obsidian,
                    color: "#FFFFFF",
                    borderLeft: `5px solid ${COLORS.emerald}`,
                    padding: "11px 22px",
                    boxShadow: ARENA_SHADOWS.card,
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 18,
                      color: "#6EE7B7",
                    }}
                  >
                    赛事官网
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 24,
                      color: "#FFFFFF",
                    }}
                  >
                    {siteUrl}
                  </span>
                </div>
              ) : null}
            </div>
          </div>

          {/* 4-Card Official Portal Telemetry Spec Strip (eliminates middle whitespace) */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(4, 1fr)",
              gap: 12,
            }}
          >
            {[
              {
                code: "PHYSICS STEP",
                val: `8ms / ${props.track.physicsHz || 125}Hz`,
                sub: "确定性竞速物理",
                accent: COLORS.cobalt,
              },
              {
                code: "ACTION SPACE",
                val: "7 KEYS",
                sub: "人机同源零背板",
                accent: COLORS.emerald,
              },
              {
                code: "THROUGHPUT",
                val: "200,000×",
                sub: "极速无头并行训车",
                accent: COLORS.vermilion,
              },
              {
                code: "OPEN REPLAY",
                val: ".KSVX 24列",
                sub: "逐帧遥测公开审计",
                accent: COLORS.amber,
              },
            ].map((item) => (
              <div
                key={item.code}
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `1px solid ${COLORS.ruleStrong}`,
                  borderTop: `4px solid ${item.accent}`,
                  padding: "12px 14px",
                  boxShadow: ARENA_SHADOWS.card,
                }}
              >
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 12,
                    letterSpacing: "0.07em",
                    color: COLORS.inkMuted,
                  }}
                >
                  {item.code}
                </div>
                <div
                  style={{
                    marginTop: 4,
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 23,
                    color: COLORS.ink,
                  }}
                >
                  {item.val}
                </div>
                <div
                  style={{
                    marginTop: 3,
                    fontFamily: FONTS.sans,
                    fontWeight: 700,
                    fontSize: 15,
                    color: COLORS.inkBody,
                  }}
                >
                  {item.sub}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Right Top-Down Track Console (Matches `.workbench-shell` on `arena.rekart.racing`) */}
        <div
          style={{
            position: "absolute",
            right: 56,
            top: 108,
            width: 726,
            height: 596,
            backgroundColor: COLORS.obsidian,
            border: `1px solid rgba(5, 9, 20, 0.28)`,
            borderTop: `4px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.obsidian,
            display: "flex",
            flexDirection: "column",
            zIndex: 34,
          }}
        >
          <div
            style={{
              padding: "12px 20px",
              backgroundColor: COLORS.obsidian2,
              borderBottom: `1px solid ${COLORS.ruleDark}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 18,
                letterSpacing: "0.06em",
                color: "#93C5FD",
              }}
            >
              TARGET CIRCUIT // {props.track.id}
            </span>
            <span
              style={{
                backgroundColor: "rgba(0, 196, 122, 0.16)",
                border: "1px solid rgba(52, 211, 153, 0.38)",
                color: "#6EE7B7",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 16,
                padding: "3px 12px",
              }}
            >
              2D PURE-PHYSICS SPLINE
            </span>
          </div>

          <div
            style={{
              flex: 1,
              position: "relative",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 16,
              overflow: "hidden",
            }}
          >
            <Img
              src={resolveAssetSrc(minimapSrc)}
              style={{
                width: "95%",
                height: "95%",
                objectFit: "contain",
              }}
            />
          </div>

          <div
            style={{
              padding: "10px 20px",
              backgroundColor: COLORS.obsidian2,
              borderTop: `1px solid ${COLORS.ruleDarkStrong}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 14,
              color: "#93C5FD",
            }}
          >
            <span>SPLINE ΔS = 2.00M · OVERPASS Z-SORTED</span>
            <span style={{ color: "#6EE7B7" }}>COLLISION + SLIPSTREAM: ON</span>
          </div>
        </div>

        {/* Bottom Adaptive Roster Strip: Multi-Group Bracket (9..32 entrants, kart omitted for large readable names) OR 2..8 Contender Cards */}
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
        ) : (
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
