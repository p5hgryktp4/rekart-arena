import React from "react";
import { AbsoluteFill, Img, useVideoConfig } from "remotion";
import {
  P5HalftoneBackground,
  P5PhantomEmblem,
  P5RansomText,
  P5Star,
  P5TournamentBrandPlaque,
  parseP5DateStamp,
  resolveAssetSrc,
} from "./P5Primitives";
import {
  DEFAULT_P5_OPENER_PROPS,
  P5RaceOpenerProps,
  P5_COLORS,
  P5_FONTS,
} from "./types";

const DATE_SLAB_CLIP = "polygon(0 5%, 98.5% 0, 100% 95%, 2% 100%)";

/**
 * Persona 5 16:9 Match Poster / Video Cover Thumbnail (`Still` composition `P5RacePoster`).
 *
 * Designed specifically for static frame = 0 thumbnail legibility with an oversized,
 * unclipped Persona 5 Match Date Tear-Off Stamp in the top-left hero focal zone.
 */
export const P5PosterStill: React.FC<P5RaceOpenerProps> = (rawProps) => {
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
  const brandName = props.event.brandName || "REKART ARENA";
  const siteUrl =
    props.event.siteUrl !== undefined
      ? props.event.siteUrl
      : "https://arena.rekart.racing";
  const minimapSrc = props.track.minimapSrc || `minimaps/${props.track.id}.svg`;
  const { year, month, day } = parseP5DateStamp(props.event.dateStamp);
  const dateTagText =
    props.locale === "en"
      ? year
        ? `★ ${year} · MATCH DATE`
        : "★ MATCH DATE"
      : props.locale === "ko"
        ? year
          ? `★ ${year} · 매치 일자`
          : "★ MATCH DATE · 매치 일자"
        : year
          ? `★ ${year} · 比赛日期`
          : "★ MATCH DATE · 比赛日期";

  return (
    <AbsoluteFill style={{ backgroundColor: P5_COLORS.ink, overflow: "hidden" }}>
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
        <P5HalftoneBackground variant="split" focalX={1260} focalY={450} />

        {/* TOP-LEFT HERO FOCAL POINT: Oversized Persona 5 Match Date Tear-Off Stamp */}
        <div
          style={{
            position: "absolute",
            top: 34,
            left: 46,
            zIndex: 80,
            display: "flex",
            alignItems: "center",
            gap: 24,
            transform: "rotate(-3.0deg)",
            transformOrigin: "top left",
          }}
        >
          {/* Unclipped outer wrapper so both crimson jagged shadow & top callout pill stay 100% visible */}
          <div style={{ position: "relative" }}>
            {/* Razor-sharp crimson offset backing plate */}
            <div
              style={{
                position: "absolute",
                inset: 0,
                transform: "translate(14px, 14px)",
                backgroundColor: P5_COLORS.crimsonBright,
                border: `4px solid ${P5_COLORS.paper}`,
                clipPath: DATE_SLAB_CLIP,
              }}
            />

            {/* Top overlapping MATCH DATE / YEAR callout ribbon */}
            <div
              style={{
                position: "absolute",
                top: -18,
                left: 14,
                zIndex: 4,
                backgroundColor: P5_COLORS.crimsonBright,
                color: P5_COLORS.paper,
                border: `3.5px solid ${P5_COLORS.paper}`,
                boxShadow: `5px 5px 0 ${P5_COLORS.ink}`,
                padding: "3px 16px",
                fontFamily: P5_FONTS.sans,
                fontWeight: 900,
                fontSize: 19,
                lineHeight: 1.1,
                letterSpacing: "0.08em",
                transform: "skewX(-12deg)",
                whiteSpace: "nowrap",
              }}
            >
              {dateTagText}
            </div>

            {/* Giant Electric-Yellow Month / Day Tear-Off Slab */}
            <div
              style={{
                position: "relative",
                zIndex: 2,
                backgroundColor: P5_COLORS.yellow,
                border: `7px solid ${P5_COLORS.ink}`,
                padding: "16px 34px 14px 30px",
                clipPath: DATE_SLAB_CLIP,
                display: "flex",
                alignItems: "baseline",
                gap: 6,
              }}
            >
              <span
                style={{
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 124,
                  lineHeight: 0.86,
                  color: P5_COLORS.ink,
                  letterSpacing: "-0.04em",
                  textShadow: `4px 4px 0 ${P5_COLORS.paper}`,
                }}
              >
                {month}
              </span>
              <span
                style={{
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 108,
                  lineHeight: 0.86,
                  color: P5_COLORS.crimsonBright,
                  transform: "rotate(10deg)",
                  display: "inline-block",
                  margin: "0 4px",
                  textShadow: `4px 4px 0 ${P5_COLORS.ink}`,
                }}
              >
                /
              </span>
              <span
                style={{
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 142,
                  lineHeight: 0.84,
                  color: P5_COLORS.ink,
                  letterSpacing: "-0.04em",
                  textShadow: `5px 5px 0 ${P5_COLORS.paper}`,
                }}
              >
                {day}
              </span>
            </div>
          </div>

          {/* Stacked Day-of-Week & Broadcast Time Badges */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <div
                style={{
                  backgroundColor: P5_COLORS.paper,
                  color: P5_COLORS.ink,
                  border: `5.5px solid ${P5_COLORS.ink}`,
                  padding: "7px 24px",
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 48,
                  lineHeight: 1,
                  letterSpacing: "0.08em",
                  transform: "skewX(-12deg)",
                  boxShadow: `9px 9px 0 ${P5_COLORS.crimsonBright}`,
                }}
              >
                {props.event.dayOfWeek}
              </div>
              <P5Star
                size={58}
                fill={P5_COLORS.yellow}
                stroke={P5_COLORS.ink}
                rotateDeg={-12}
              />
            </div>

            <div
              style={{
                backgroundColor: P5_COLORS.ink,
                color: P5_COLORS.yellow,
                border: `4.5px solid ${P5_COLORS.paper}`,
                padding: "7px 22px",
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 30,
                lineHeight: 1.05,
                letterSpacing: "0.04em",
                transform: "skewX(-10deg)",
                boxShadow: `9px 9px 0 ${P5_COLORS.crimsonBright}`,
              }}
            >
              {props.event.timeOfDay}
            </div>
          </div>
        </div>

        {/* Top-Right Round Stamp */}
        <div
          style={{
            position: "absolute",
            top: 34,
            right: 46,
            display: "flex",
            alignItems: "center",
            gap: 14,
            transform: "rotate(2deg)",
            zIndex: 40,
          }}
        >
          <div
            style={{
              backgroundColor: P5_COLORS.ink,
              color: P5_COLORS.yellow,
              border: `5px solid ${P5_COLORS.paper}`,
              padding: "10px 26px",
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 30,
              letterSpacing: "0.06em",
              boxShadow: `9px 9px 0 ${P5_COLORS.ink}`,
            }}
          >
            ★ {props.event.roundLabel}
          </div>
          <P5Star size={54} fill={P5_COLORS.yellow} stroke={P5_COLORS.ink} rotateDeg={14} />
        </div>

        {/* Left Hero Block: REKART ARENA Plaque + Giant Ransom Headline + Track & Official URL */}
        <div
          style={{
            position: "absolute",
            left: 52,
            top: 246,
            width: 1030,
            zIndex: 35,
          }}
        >
          <div style={{ marginBottom: 18 }}>
            <P5TournamentBrandPlaque brandName={brandName} size="md" rotateDeg={-2.2} />
          </div>

          <P5RansomText
            text={props.event.title}
            fontSize={128}
            startFrame={-30}
            noWrap
            highlightColor={P5_COLORS.crimsonBright}
          />

          <div
            style={{
              marginTop: 22,
              display: "inline-flex",
              alignItems: "center",
              gap: 18,
              backgroundColor: P5_COLORS.ink,
              color: P5_COLORS.paper,
              border: `5.5px solid ${P5_COLORS.paper}`,
              padding: "11px 28px",
              transform: "rotate(-1.8deg)",
              boxShadow: `11px 11px 0 ${P5_COLORS.yellow}`,
            }}
          >
            <span
              style={{
                fontFamily: P5_FONTS.sans,
                fontWeight: 900,
                fontSize: 42,
              }}
            >
              {props.track.name}
            </span>
            <span
              style={{
                backgroundColor: P5_COLORS.crimsonBright,
                padding: "4px 14px",
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 23,
              }}
            >
              {props.track.laps} LAPS · {props.track.physicsHz || 125}Hz
            </span>
          </div>

          {siteUrl ? (
            <div style={{ marginTop: 18 }}>
              <span
                style={{
                  display: "inline-block",
                  backgroundColor: P5_COLORS.ink,
                  color: P5_COLORS.yellow,
                  border: `4.5px solid ${P5_COLORS.paper}`,
                  padding: "8px 24px",
                  fontFamily: P5_FONTS.mono,
                  fontWeight: 900,
                  fontSize: 28,
                  letterSpacing: "0.02em",
                  transform: "rotate(-1.4deg)",
                  boxShadow: `9px 9px 0 ${P5_COLORS.crimsonBright}`,
                }}
              >
                ★ {siteUrl}
              </span>
            </div>
          ) : null}
        </div>

        {/* Right Top-Down Track Minimap Card */}
        <div
          style={{
            position: "absolute",
            right: 46,
            top: 126,
            width: 724,
            height: 556,
            backgroundColor: P5_COLORS.ink,
            border: `6px solid ${P5_COLORS.paper}`,
            boxShadow: `16px 16px 0 ${P5_COLORS.ink}`,
            transform: "rotate(2.1deg)",
            padding: "16px 20px",
            display: "flex",
            flexDirection: "column",
            zIndex: 34,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 10,
            }}
          >
            <span
              style={{
                backgroundColor: P5_COLORS.crimsonBright,
                color: P5_COLORS.paper,
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 22,
                padding: "4px 16px",
                border: `2.5px solid ${P5_COLORS.paper}`,
                transform: "skewX(-10deg)",
              }}
            >
              TARGET CIRCUIT · {props.track.name}
            </span>
            <span
              style={{
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 20,
                color: P5_COLORS.yellow,
              }}
            >
              {props.track.id}
            </span>
          </div>
          <div
            style={{
              flex: 1,
              backgroundColor: "#0C0C12",
              border: "3px solid rgba(255,255,255,0.28)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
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

        {/* Adaptive Bottom Strip: Multi-Group Tournament Bracket (9..32 entrants) OR 8-Contender Portrait Cards (2..8 entrants) */}
        {Array.isArray(props.tournamentGroups) &&
        props.tournamentGroups.length >= 2 ? (
          <div
            style={{
              position: "absolute",
              left: 38,
              right: 38,
              bottom: 26,
              height: 318,
              display: "grid",
              gridTemplateColumns: `repeat(${props.tournamentGroups.length}, 1fr)`,
              gap: 14,
              zIndex: 40,
            }}
          >
            {props.tournamentGroups.map((grp, gIdx) => (
              <div
                key={`poster-grp-${grp.groupCode}`}
                style={{
                  backgroundColor: P5_COLORS.ink,
                  color: P5_COLORS.paper,
                  border: `4.5px solid ${
                    gIdx === 0 ? P5_COLORS.yellow : P5_COLORS.paper
                  }`,
                  boxShadow: `9px 9px 0 ${
                    gIdx === 0 ? P5_COLORS.crimsonBright : P5_COLORS.ink
                  }`,
                  padding: "10px 12px",
                  transform: `rotate(${gIdx % 2 === 0 ? -1.0 : 1.0}deg)`,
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
                    paddingBottom: 5,
                    borderBottom: "2px solid rgba(255,255,255,0.22)",
                  }}
                >
                  <span
                    style={{
                      backgroundColor: P5_COLORS.crimsonBright,
                      color: P5_COLORS.paper,
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 18,
                      padding: "2px 10px",
                      transform: "skewX(-10deg)",
                    }}
                  >
                    {grp.groupTitle}
                  </span>
                  <span
                    style={{
                      backgroundColor: P5_COLORS.yellow,
                      color: P5_COLORS.ink,
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 15,
                      padding: "2px 8px",
                      transform: "skewX(-10deg)",
                    }}
                  >
                    前{grp.advanceCount}晋级★
                  </span>
                </div>

                <div
                  style={{
                    flex: 1,
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "5px 8px",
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
                            ? "rgba(255,230,0,0.14)"
                            : "rgba(255,255,255,0.06)",
                          border: `2px solid ${
                            topSeed
                              ? P5_COLORS.yellow
                              : "rgba(255,255,255,0.22)"
                          }`,
                          padding: "7px 9px",
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            backgroundColor: topSeed
                              ? P5_COLORS.yellow
                              : P5_COLORS.crimsonBright,
                            color: topSeed ? P5_COLORS.ink : P5_COLORS.paper,
                            fontFamily: P5_FONTS.mono,
                            fontWeight: 900,
                            fontSize: 13,
                            padding: "1px 5px",
                            flexShrink: 0,
                          }}
                        >
                          #{m.seed}
                        </span>
                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: P5_FONTS.display,
                            fontWeight: 900,
                            fontSize: 19,
                            lineHeight: 1.12,
                            color: P5_COLORS.paper,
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
        ) : props.racers.length === 1 ? (
          (() => {
            const r = props.racers[0];
            return (
              <div
                style={{
                  position: "absolute",
                  left: 38,
                  right: 38,
                  bottom: 34,
                  backgroundColor: P5_COLORS.yellow,
                  color: P5_COLORS.ink,
                  border: `6px solid ${P5_COLORS.ink}`,
                  boxShadow: `14px 14px 0 ${P5_COLORS.crimsonBright}`,
                  padding: "20px 36px",
                  transform: "rotate(-1.1deg)",
                  display: "flex",
                  alignItems: "center",
                  gap: 32,
                  zIndex: 40,
                }}
              >
                <P5PhantomEmblem
                  seed={r.name}
                  slot={r.slot}
                  division={r.division}
                  avatarSrc={r.avatarSrc}
                  size={168}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                    <span
                      style={{
                        backgroundColor: P5_COLORS.ink,
                        color: P5_COLORS.yellow,
                        padding: "4px 16px",
                        fontFamily: P5_FONTS.display,
                        fontWeight: 900,
                        fontSize: 28,
                        transform: "skewX(-10deg)",
                      }}
                    >
                      P{r.slot} · {r.division} · {r.stepLabel}
                    </span>
                    <span
                      style={{
                        backgroundColor: P5_COLORS.crimsonBright,
                        color: P5_COLORS.paper,
                        border: `3px solid ${P5_COLORS.ink}`,
                        padding: "4px 16px",
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: 22,
                        transform: "skewX(-10deg)",
                      }}
                    >
                      ★ {r.originBadge || "单人守擂首发"}
                    </span>
                  </div>
                  <div
                    style={{
                      marginTop: 8,
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: 64,
                      lineHeight: 1.04,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.name}
                  </div>
                  <div
                    style={{
                      marginTop: 8,
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 26,
                      color: P5_COLORS.crimson,
                    }}
                  >
                    赛车 · {r.kart}
                  </div>
                </div>
                <div
                  style={{
                    fontFamily: P5_FONTS.display,
                    fontWeight: 900,
                    fontSize: 58,
                    flexShrink: 0,
                  }}
                >
                  {r.statPrimary}
                </div>
              </div>
            );
          })()
        ) : (
          <div
            style={{
              position: "absolute",
              left: 38,
              right: 38,
              bottom: 34,
              display: "grid",
              gridTemplateColumns: `repeat(${Math.min(8, Math.max(2, props.racers.length))}, 1fr)`,
              gap: 14,
              zIndex: 40,
            }}
          >
            {props.racers.slice(0, 8).map((r, idx) => {
              const shortKart = String(r.kart || "").replace(/\s*\([^)]*\)\s*$/, "");
              return (
                <div
                  key={`${r.slot}-${r.name}`}
                  style={{
                    backgroundColor: idx === 0 ? P5_COLORS.yellow : P5_COLORS.ink,
                    color: idx === 0 ? P5_COLORS.ink : P5_COLORS.paper,
                    border: `4.5px solid ${idx === 0 ? P5_COLORS.ink : P5_COLORS.paper}`,
                    boxShadow: `8px 8px 0 ${idx === 0 ? P5_COLORS.crimsonBright : P5_COLORS.ink}`,
                    padding: "12px 10px",
                    transform: `rotate(${idx % 2 === 0 ? -1.6 : 1.6}deg)`,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 7,
                  }}
                >
                  <div
                    style={{
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: 25,
                    }}
                  >
                    P{r.slot} · {r.stepLabel.split(" ")[0]}
                  </div>
                  <P5PhantomEmblem
                    seed={r.name}
                    slot={r.slot}
                    division={r.division}
                    avatarSrc={r.avatarSrc}
                    size={110}
                  />
                  <div
                    style={{
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: 23,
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
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 16,
                      color: idx === 0 ? P5_COLORS.crimson : P5_COLORS.yellow,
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
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: 18,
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
