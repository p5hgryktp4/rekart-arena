import React from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import {
  DEFAULT_BROADCAST_OUTRO_PROPS,
  P5BroadcastOutroProps,
} from "../p5/tournament-types";
import { COLORS, FONTS, SPRING_POP, SPRING_SNAPPY } from "../theme";
import { QrCodeSvg } from "../utils/qrCode";
import {
  ARENA_SHADOWS,
  ArenaDriverBadge,
  ArenaLaserWipeOverlay,
  ArenaStudioBackground,
  ArenaTopbar,
  ArenaVermilionDot,
  ensureHttpsUrl,
  resolveArenaTierVisual,
} from "./ArenaPrimitives";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

/**
 * Official ReKart Arena Website Style Broadcast Outro (`ArenaBroadcastOutro`, default `5.5s`).
 *
 * Promotes `https://arena.rekart.racing` with a genuine scannable ISO QR code, 3D seated-character
 * + painted-kart hero showcase, and 3 crisp spectator/competitor invitation cards grounded 100%
 * in `arena/portal/i18n.js` (`H7 Single truth`, `H9 Zero meaningless filler`).
 */
export const ArenaBroadcastOutro: React.FC<P5BroadcastOutroProps> = (
  rawProps
) => {
  const props: P5BroadcastOutroProps = {
    ...DEFAULT_BROADCAST_OUTRO_PROPS,
    ...rawProps,
    event: {
      ...DEFAULT_BROADCAST_OUTRO_PROPS.event,
      ...(rawProps?.event || {}),
    },
    qrPoints:
      Array.isArray(rawProps?.qrPoints) && rawProps.qrPoints.length > 0
        ? rawProps.qrPoints
        : DEFAULT_BROADCAST_OUTRO_PROPS.qrPoints,
    cards:
      Array.isArray(rawProps?.cards) && rawProps.cards.length > 0
        ? rawProps.cards
        : DEFAULT_BROADCAST_OUTRO_PROPS.cards,
    heroRacer: rawProps?.heroRacer || DEFAULT_BROADCAST_OUTRO_PROPS.heroRacer,
    audio: {
      ...DEFAULT_BROADCAST_OUTRO_PROPS.audio,
      ...(rawProps?.audio || {}),
      bgmSrc: resolveArenaBgmSrc(rawProps?.audio?.bgmSrc),
    },
    video: {
      ...DEFAULT_BROADCAST_OUTRO_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();

  const scaleX = width / 1920;
  const scaleY = height / 1080;

  const siteUrl = ensureHttpsUrl(
    props.event.siteUrl !== undefined
      ? props.event.siteUrl
      : "https://arena.rekart.racing"
  );

  const heroIn = spring({
    frame: frame - 3,
    fps,
    config: SPRING_SNAPPY,
  });
  const qrIn = spring({
    frame: frame - Math.round(fps * 0.1),
    fps,
    config: SPRING_POP,
  });

  const heroRacer = props.heroRacer;
  const heroTierVis = resolveArenaTierVisual(
    heroRacer?.tier,
    heroRacer?.tierLabel
  );

  const cardThemes = {
    cobalt: {
      accent: COLORS.cobalt,
      pillBg: COLORS.cobaltSoft,
      pillBorder: COLORS.cobaltBorder,
      pillFg: COLORS.cobalt,
    },
    emerald: {
      accent: COLORS.emerald,
      pillBg: COLORS.emeraldSoft,
      pillBorder: COLORS.emeraldBorder,
      pillFg: COLORS.emeraldInk,
    },
    vermilion: {
      accent: COLORS.vermilion,
      pillBg: COLORS.vermilionSoft,
      pillBorder: COLORS.vermilionBorder,
      pillFg: COLORS.vermilion,
    },
  };

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, overflow: "hidden" }}>
      {props.audio.enableBgm && props.audio.bgmSrc ? (
        <Audio
          src={resolveAssetSrc(props.audio.bgmSrc)}
          loop
          volume={(f) => {
            const fadeIn = interpolate(f, [0, Math.round(fps * 0.22)], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
            const fadeOut = interpolate(
              f,
              [durationInFrames - Math.round(fps * 0.85), durationInFrames],
              [1, 0],
              { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
            );
            return props.audio.bgmVolume * fadeIn * fadeOut;
          }}
        />
      ) : null}

      {props.audio.enableSfx ? (
        <>
          <Sequence from={0} durationInFrames={Math.round(fps * 0.7)}>
            <Audio
              src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
              volume={props.audio.sfxVolume}
            />
          </Sequence>
          {props.cards.slice(0, 3).map((_, idx) => (
            <Sequence
              key={`arena-outro-sfx-${idx}`}
              from={Math.round(fps * (0.14 + idx * 0.08))}
              durationInFrames={Math.round(fps * 0.4)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                volume={props.audio.sfxVolume * 0.72}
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
        <ArenaStudioBackground variant="ceramic" />
        <ArenaTopbar
          event={props.event}
          stageBadge={props.seasonBadge}
          subBadge={props.cadenceBadge}
        />

        {/* Upper Band (`y = 108..524`, `height = 416px`): Left Hero + URL Console & Right Scannable QR Portal */}
        <div
          style={{
            position: "absolute",
            top: 108,
            height: 416,
            left: 52,
            right: 52,
            display: "flex",
            alignItems: "stretch",
            gap: 22,
            zIndex: 35,
          }}
        >
          {/* Left Hero Invitation & Official Website Console (`flex: 1`) */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: "rgba(255, 255, 255, 0.95)",
              border: `1.5px solid ${COLORS.ruleStrong}`,
              borderTop: `6px solid ${COLORS.cobalt}`,
              boxShadow: ARENA_SHADOWS.card,
              padding: "26px 38px 26px 40px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              opacity: interpolate(heroIn, [0, 1], [0, 1]),
              transform: `translateY(${interpolate(
                heroIn,
                [0, 1],
                [24, 0]
              ).toFixed(1)}px)`,
            }}
          >
            {/* Upper Row: Headline & Lead on Left + 3D Seated-Character & Kart Studio Portrait on Right */}
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 22,
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "6px 18px",
                    backgroundColor: COLORS.cobaltSoft,
                    border: `1.5px solid ${COLORS.cobaltBorder}`,
                    color: COLORS.cobalt,
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 20,
                    letterSpacing: "0.02em",
                  }}
                >
                  <span
                    style={{
                      width: 9,
                      height: 9,
                      borderRadius: "50%",
                      backgroundColor: COLORS.vermilion,
                    }}
                  />
                  {props.eyebrow}
                </div>

                <div
                  style={{
                    marginTop: 14,
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 66,
                    lineHeight: 1.08,
                    letterSpacing: "-0.03em",
                    color: COLORS.ink,
                  }}
                >
                  <div>{props.headlineLine1}</div>
                  <div>
                    {props.headlineLine2}
                    <ArenaVermilionDot size={20} />
                  </div>
                </div>

                <div
                  style={{
                    marginTop: 14,
                    fontFamily: FONTS.sans,
                    fontWeight: 700,
                    fontSize: 23,
                    lineHeight: 1.46,
                    color: COLORS.inkBody,
                  }}
                >
                  {props.lead}
                </div>
              </div>

              {/* 3D Character + Painted-Kart Studio Render Accent (`width = 388px`) */}
              {heroRacer ? (
                <div
                  style={{
                    width: 388,
                    height: 266,
                    flexShrink: 0,
                    position: "relative",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: `radial-gradient(ellipse 76% 68% at 52% 58%, ${heroTierVis.glow}, rgba(238, 243, 251, 0.65) 60%, rgba(255, 255, 255, 0) 100%)`,
                  }}
                >
                  <div
                    style={{
                      position: "absolute",
                      bottom: 10,
                      left: "12%",
                      right: "12%",
                      height: 28,
                      borderRadius: "50%",
                      background:
                        "radial-gradient(ellipse at center, rgba(5, 9, 20, 0.25) 0%, rgba(5, 9, 20, 0.08) 54%, rgba(5, 9, 20, 0) 78%)",
                    }}
                  />
                  {heroRacer.rigImageSrc ? (
                    <Img
                      src={resolveAssetSrc(heroRacer.rigImageSrc)}
                      style={{
                        width: "96%",
                        height: "96%",
                        objectFit: "contain",
                        position: "relative",
                        zIndex: 2,
                        filter: "drop-shadow(0 14px 18px rgba(5, 9, 20, 0.20))",
                      }}
                    />
                  ) : (
                    <ArenaDriverBadge
                      seed={heroRacer.name}
                      slot={1}
                      division={heroRacer.division}
                      accentColor={heroTierVis.accent}
                      size={168}
                    />
                  )}
                </div>
              ) : null}
            </div>

            {/* Bottom Prominent Official Website URL Console Bar (`https://arena.rekart.racing`) */}
            <div
              style={{
                marginTop: 14,
                display: "flex",
                alignItems: "stretch",
                boxShadow: ARENA_SHADOWS.card,
              }}
            >
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  backgroundColor: COLORS.cobalt,
                  color: "#FFFFFF",
                  padding: "14px 26px",
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 24,
                  letterSpacing: "0.02em",
                  flexShrink: 0,
                }}
              >
                {props.siteLabel}
              </div>

              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  backgroundColor: COLORS.obsidian,
                  padding: "14px 28px",
                  gap: 18,
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 34,
                    color: "#FFFFFF",
                    letterSpacing: "0.01em",
                  }}
                >
                  {siteUrl}
                </span>

                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 9,
                    backgroundColor: "rgba(0, 196, 122, 0.16)",
                    border: "1.5px solid rgba(52, 211, 153, 0.44)",
                    color: "#6EE7B7",
                    padding: "6px 18px",
                    borderRadius: 999,
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 19,
                    whiteSpace: "nowrap",
                    flexShrink: 0,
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
                  {props.siteStatusBadge}
                </span>
              </div>
            </div>
          </div>

          {/* Right Scannable ISO QR Portal Card (`width = 556px`) */}
          <div
            style={{
              width: 556,
              flexShrink: 0,
              backgroundColor: COLORS.obsidian,
              borderTop: `6px solid ${COLORS.emerald}`,
              boxShadow: ARENA_SHADOWS.obsidian,
              padding: "28px 30px",
              display: "flex",
              alignItems: "center",
              gap: 26,
              opacity: interpolate(qrIn, [0, 1], [0, 1]),
              transform: `translateX(${interpolate(
                qrIn,
                [0, 1],
                [36, 0]
              ).toFixed(1)}px)`,
            }}
          >
            {/* High-Contrast Ceramic QR Plate */}
            <div
              style={{
                backgroundColor: "#FFFFFF",
                border: `3px solid ${COLORS.cobalt}`,
                padding: 12,
                boxShadow: "0 14px 30px rgba(0, 0, 0, 0.36)",
                flexShrink: 0,
              }}
            >
              <QrCodeSvg
                value={siteUrl || "https://arena.rekart.racing"}
                size={224}
                fgColor="#050914"
                bgColor="#FFFFFF"
                quietZoneModules={2}
              />
            </div>

            <div
              style={{
                flex: 1,
                minWidth: 0,
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
              }}
            >
              <span
                style={{
                  alignSelf: "flex-start",
                  backgroundColor: "rgba(0, 196, 122, 0.18)",
                  border: "1px solid rgba(52, 211, 153, 0.46)",
                  color: "#6EE7B7",
                  padding: "4px 14px",
                  borderRadius: 999,
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 16,
                  letterSpacing: "0.06em",
                }}
              >
                {props.qrBadge}
              </span>

              <div
                style={{
                  marginTop: 14,
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 38,
                  lineHeight: 1.12,
                  color: "#FFFFFF",
                }}
              >
                {props.qrTitle}
              </div>

              <div
                style={{
                  marginTop: 18,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                {props.qrPoints.slice(0, 3).map((pt, idx) => (
                  <div
                    key={`qr-pt-${idx}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 20.5,
                      lineHeight: 1.25,
                      color: "#E2E8F0",
                    }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: "50%",
                        backgroundColor:
                          idx === 0
                            ? COLORS.sky
                            : idx === 1
                              ? COLORS.emerald
                              : COLORS.vermilion,
                        flexShrink: 0,
                      }}
                    />
                    <span>{pt}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Lower Band (`y = 544..1044`, `height = 500px`): 3 Spectator & Competitor CTA Cards */}
        <div
          style={{
            position: "absolute",
            top: 544,
            bottom: 36,
            left: 52,
            right: 52,
            display: "grid",
            gridTemplateColumns: "1fr 1fr 1fr",
            gap: 22,
            zIndex: 35,
          }}
        >
          {props.cards.slice(0, 3).map((card, idx) => {
            const cardPop = spring({
              frame: frame - Math.round(fps * (0.14 + idx * 0.08)),
              fps,
              config: SPRING_POP,
            });
            const toneKey =
              card.accent && card.accent in cardThemes
                ? card.accent
                : (["cobalt", "emerald", "vermilion"][idx % 3] as
                    | "cobalt"
                    | "emerald"
                    | "vermilion");
            const theme = cardThemes[toneKey];

            return (
              <div
                key={`${card.code}-${idx}`}
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `1.5px solid ${COLORS.ruleStrong}`,
                  borderTop: `6px solid ${theme.accent}`,
                  boxShadow: ARENA_SHADOWS.card,
                  padding: "26px 32px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  opacity: interpolate(cardPop, [0, 1], [0, 1]),
                  transform: `translateY(${interpolate(
                    cardPop,
                    [0, 1],
                    [34, 0]
                  ).toFixed(1)}px)`,
                }}
              >
                {/* Card Top Index + Highlight Pill */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingBottom: 16,
                    borderBottom: `1.5px solid ${COLORS.rule}`,
                    gap: 10,
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontStyle: "italic",
                      fontWeight: 900,
                      fontSize: 54,
                      lineHeight: 0.95,
                      color: theme.accent,
                    }}
                  >
                    {card.code}
                  </span>

                  <span
                    style={{
                      backgroundColor: theme.pillBg,
                      border: `1.5px solid ${theme.pillBorder}`,
                      color: theme.pillFg,
                      padding: "6px 18px",
                      borderRadius: 999,
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 20,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {card.badge}
                  </span>
                </div>

                {/* Card Headline & Fluent Prose Body */}
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "center",
                    gap: 14,
                    padding: "8px 0",
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 42,
                      lineHeight: 1.15,
                      letterSpacing: "-0.02em",
                      color: COLORS.ink,
                    }}
                  >
                    {card.title}
                  </div>

                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 700,
                      fontSize: 26.5,
                      lineHeight: 1.5,
                      color: COLORS.inkBody,
                    }}
                  >
                    {card.detail}
                  </div>
                </div>

                {/* Bottom Action Footnote Strip */}
                <div
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1px solid ${COLORS.ruleStrong}`,
                    borderLeft: `5px solid ${theme.accent}`,
                    padding: "12px 18px",
                    fontFamily: FONTS.sans,
                    fontWeight: 800,
                    fontSize: 20.5,
                    color: COLORS.ink,
                  }}
                >
                  {card.footnote}
                </div>
              </div>
            );
          })}
        </div>

        <ArenaLaserWipeOverlay
          triggerFrames={[0]}
          durationFrames={Math.max(10, Math.round(fps * 0.22))}
        />
      </div>
    </AbsoluteFill>
  );
};
