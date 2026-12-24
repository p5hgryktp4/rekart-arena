import React from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { QrCodeSvg } from "../utils/qrCode";
import {
  P5HalftoneBackground,
  P5RansomText,
  P5SlashWipeOverlay,
  P5Star,
  resolveAssetSrc,
} from "./P5Primitives";
import { TournamentHeaderBar } from "./scenes/TournamentHeaderBar";
import {
  DEFAULT_BROADCAST_OUTRO_PROPS,
  P5BroadcastOutroProps,
} from "./tournament-types";
import { P5_COLORS, P5_FONTS } from "./types";

/**
 * Persona 5 Style Broadcast Outro (`P5BroadcastOutro`, default `5.5s`).
 * Shares 100% of `P5BroadcastOutroProps` with `ArenaBroadcastOutro` (`H7 Single truth`).
 */
export const P5BroadcastOutro: React.FC<P5BroadcastOutroProps> = (rawProps) => {
  const legacyEvent = (rawProps as { event?: { brandName?: string; siteUrl?: string } })?.event;
  const props: P5BroadcastOutroProps = {
    ...DEFAULT_BROADCAST_OUTRO_PROPS,
    ...rawProps,
    brandName:
      rawProps?.brandName ||
      legacyEvent?.brandName ||
      DEFAULT_BROADCAST_OUTRO_PROPS.brandName,
    siteUrl:
      rawProps?.siteUrl ||
      legacyEvent?.siteUrl ||
      DEFAULT_BROADCAST_OUTRO_PROPS.siteUrl,
    qrPoints:
      Array.isArray(rawProps?.qrPoints) && rawProps.qrPoints.length > 0
        ? rawProps.qrPoints
        : DEFAULT_BROADCAST_OUTRO_PROPS.qrPoints,
    cards:
      Array.isArray(rawProps?.cards) && rawProps.cards.length > 0
        ? rawProps.cards
        : DEFAULT_BROADCAST_OUTRO_PROPS.cards,
    audio: {
      ...DEFAULT_BROADCAST_OUTRO_PROPS.audio,
      ...(rawProps?.audio || {}),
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

  const rawSite = props.siteUrl || "https://arena.rekart.racing";
  const siteUrl = /^https?:\/\//i.test(rawSite) ? rawSite : `https://${rawSite}`;

  const heroSlam = spring({
    frame: frame - 3,
    fps,
    config: { damping: 12, stiffness: 210, mass: 0.75 },
  });

  const qrSlam = spring({
    frame: frame - Math.round(fps * 0.1),
    fps,
    config: { damping: 13, stiffness: 200, mass: 0.75 },
  });

  return (
    <AbsoluteFill style={{ backgroundColor: P5_COLORS.ink, overflow: "hidden" }}>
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
          <Sequence from={0} durationInFrames={Math.round(fps * 0.8)}>
            <Audio
              src={resolveAssetSrc("audio/p5/sfx-slash.wav")}
              volume={props.audio.sfxVolume}
            />
          </Sequence>
          <Sequence from={5} durationInFrames={Math.round(fps * 0.6)}>
            <Audio
              src={resolveAssetSrc("audio/p5/sfx-slam.wav")}
              volume={props.audio.sfxVolume * 0.9}
            />
          </Sequence>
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
        <P5HalftoneBackground variant="split" focalX={680} focalY={420} />

        <TournamentHeaderBar
          event={{ brandName: props.brandName, siteUrl }}
          stageBadge={props.seasonBadge}
          subBadge={props.cadenceBadge}
          hideDateChip
        />

        {/* Upper Band: Left P5 Invitation Slab + Right QR Stamp */}
        <div
          style={{
            position: "absolute",
            top: 128,
            height: 396,
            left: 48,
            right: 48,
            display: "flex",
            alignItems: "stretch",
            gap: 26,
            zIndex: 35,
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: P5_COLORS.ink,
              color: P5_COLORS.paper,
              border: `6px solid ${P5_COLORS.paper}`,
              boxShadow: `16px 16px 0 ${P5_COLORS.crimsonBright}`,
              padding: "24px 36px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              transform: `scale(${interpolate(heroSlam, [0, 1], [0.9, 1]).toFixed(
                3
              )}) rotate(-1.0deg)`,
            }}
          >
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                <span
                  style={{
                    backgroundColor: P5_COLORS.yellow,
                    color: P5_COLORS.ink,
                    border: `3px solid ${P5_COLORS.ink}`,
                    padding: "4px 16px",
                    fontFamily: P5_FONTS.sans,
                    fontWeight: 900,
                    fontSize: 21,
                    transform: "skewX(-12deg)",
                  }}
                >
                  ★ {props.eyebrow}
                </span>
                <P5Star
                  size={44}
                  fill={P5_COLORS.yellow}
                  stroke={P5_COLORS.ink}
                  rotateDeg={frame * 2.2}
                />
              </div>

              <div style={{ marginTop: 16 }}>
                <P5RansomText
                  text={`${props.headlineLine1.replace(/[，,]$/, "")} · ${props.headlineLine2}`}
                  fontSize={62}
                  startFrame={4}
                  noWrap
                  highlightColor={P5_COLORS.crimsonBright}
                />
              </div>

              <div
                style={{
                  marginTop: 16,
                  fontFamily: P5_FONTS.sans,
                  fontWeight: 800,
                  fontSize: 24,
                  lineHeight: 1.45,
                  color: P5_COLORS.paper,
                }}
              >
                {props.lead}
              </div>
            </div>

            <div
              style={{
                backgroundColor: P5_COLORS.yellow,
                color: P5_COLORS.ink,
                border: `5px solid ${P5_COLORS.ink}`,
                padding: "12px 24px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                transform: "skewX(-8deg)",
                boxShadow: `8px 8px 0 ${P5_COLORS.crimsonBright}`,
              }}
            >
              <span
                style={{
                  fontFamily: P5_FONTS.mono,
                  fontWeight: 900,
                  fontSize: 34,
                }}
              >
                ★ {siteUrl}
              </span>
              <span
                style={{
                  backgroundColor: P5_COLORS.ink,
                  color: P5_COLORS.yellow,
                  padding: "5px 16px",
                  fontFamily: P5_FONTS.sans,
                  fontWeight: 900,
                  fontSize: 20,
                }}
              >
                {props.siteStatusBadge}
              </span>
            </div>
          </div>

          <div
            style={{
              width: 548,
              flexShrink: 0,
              backgroundColor: P5_COLORS.yellow,
              color: P5_COLORS.ink,
              border: `6px solid ${P5_COLORS.ink}`,
              boxShadow: `16px 16px 0 ${P5_COLORS.ink}`,
              padding: "24px 26px",
              display: "flex",
              alignItems: "center",
              gap: 22,
              transform: `translateX(${interpolate(
                qrSlam,
                [0, 1],
                [120, 0]
              ).toFixed(1)}px) rotate(1.3deg)`,
            }}
          >
            <div
              style={{
                backgroundColor: "#FFFFFF",
                border: `5px solid ${P5_COLORS.ink}`,
                padding: 8,
                flexShrink: 0,
              }}
            >
              <QrCodeSvg
                value={siteUrl}
                size={162}
                fgColor="#07070A"
                bgColor="#FFFFFF"
                quietZoneModules={2}
              />
            </div>

            <div style={{ flex: 1, minWidth: 0 }}>
              <span
                style={{
                  display: "inline-block",
                  backgroundColor: P5_COLORS.crimsonBright,
                  color: P5_COLORS.paper,
                  border: `3px solid ${P5_COLORS.ink}`,
                  padding: "3px 12px",
                  fontFamily: P5_FONTS.mono,
                  fontWeight: 900,
                  fontSize: 17,
                  transform: "skewX(-10deg)",
                  whiteSpace: "nowrap",
                }}
              >
                {props.qrBadge}
              </span>
              <div
                style={{
                  marginTop: 12,
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: props.locale === "zh" ? 38 : 25,
                  lineHeight: 1.1,
                  whiteSpace: "nowrap",
                }}
              >
                {props.qrTitle}
              </div>
              <div
                style={{
                  marginTop: 14,
                  display: "flex",
                  flexDirection: "column",
                  gap: 9,
                }}
              >
                {props.qrPoints.slice(0, 3).map((pt, idx) => (
                  <div
                    key={`p5-qr-pt-${idx}`}
                    style={{
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize:
                        props.locale === "zh"
                          ? 20
                          : props.locale === "ko"
                            ? 17.5
                            : 16.5,
                      whiteSpace: "nowrap",
                    }}
                  >
                    ★ {pt}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Lower Band: 3 Skewed Persona 5 Invitation Blades */}
        <div
          style={{
            position: "absolute",
            top: 552,
            bottom: 36,
            left: 48,
            right: 48,
            display: "grid",
            gridTemplateColumns: "1fr 1fr 1fr",
            gap: 24,
            zIndex: 35,
          }}
        >
          {props.cards.slice(0, 3).map((card, idx) => {
            const cardIn = spring({
              frame: frame - Math.round(fps * (0.14 + idx * 0.08)),
              fps,
              config: { damping: 13, stiffness: 210, mass: 0.72 },
            });
            const isDark = idx !== 1;
            const accent =
              idx === 0
                ? P5_COLORS.yellow
                : idx === 1
                  ? P5_COLORS.crimsonBright
                  : P5_COLORS.cyan;

            return (
              <div
                key={`p5-outro-card-${card.code}`}
                style={{
                  backgroundColor: isDark ? P5_COLORS.ink : P5_COLORS.paper,
                  color: isDark ? P5_COLORS.paper : P5_COLORS.ink,
                  border: `5.5px solid ${isDark ? P5_COLORS.paper : P5_COLORS.ink}`,
                  boxShadow: `13px 13px 0 ${accent}`,
                  padding: "24px 28px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  transform: `translateY(${interpolate(
                    cardIn,
                    [0, 1],
                    [110, 0]
                  ).toFixed(1)}px) rotate(${idx % 2 === 0 ? -1.1 : 1.1}deg)`,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingBottom: 12,
                    borderBottom: `3px solid ${
                      isDark ? "rgba(255,255,255,0.24)" : "rgba(7,7,10,0.2)"
                    }`,
                  }}
                >
                  <span
                    style={{
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: 52,
                      lineHeight: 0.95,
                      color: accent,
                    }}
                  >
                    {card.code}
                  </span>
                  <span
                    style={{
                      backgroundColor: accent,
                      color:
                        accent === P5_COLORS.crimsonBright
                          ? P5_COLORS.paper
                          : P5_COLORS.ink,
                      border: `3px solid ${P5_COLORS.ink}`,
                      padding: "4px 14px",
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 900,
                      fontSize: 19,
                      transform: "skewX(-10deg)",
                    }}
                  >
                    {card.badge}
                  </span>
                </div>

                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "center",
                    gap: 12,
                  }}
                >
                  <div
                    style={{
                      fontFamily: P5_FONTS.display,
                      fontWeight: 900,
                      fontSize: 40,
                      lineHeight: 1.12,
                    }}
                  >
                    {card.title}
                  </div>
                  <div
                    style={{
                      fontFamily: P5_FONTS.sans,
                      fontWeight: 800,
                      fontSize: 25,
                      lineHeight: 1.48,
                    }}
                  >
                    {card.detail}
                  </div>
                </div>

                <div
                  style={{
                    backgroundColor: isDark ? P5_COLORS.paper : P5_COLORS.ink,
                    color: isDark ? P5_COLORS.ink : P5_COLORS.yellow,
                    border: `3px solid ${P5_COLORS.ink}`,
                    padding: "10px 14px",
                    fontFamily: P5_FONTS.sans,
                    fontWeight: 900,
                    fontSize: 19.5,
                    transform: "skewX(-6deg)",
                  }}
                >
                  ★ {card.footnote}
                </div>
              </div>
            );
          })}
        </div>

        <P5SlashWipeOverlay triggerFrames={[0]} />
      </div>
    </AbsoluteFill>
  );
};
