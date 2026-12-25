import React from "react";
import { AbsoluteFill, Img, useVideoConfig } from "remotion";
import { BrandMark } from "../components/BrandMark";
import { resolveAssetSrc } from "../p5/P5Primitives";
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
import {
  ArenaTimeTrialBroadcastProps,
  getTimeTrialCopy,
  resolveArenaTimeTrialProps,
} from "./time-trial-types";

/**
 * Official ReKart Arena Website Style 16:9 Time Trial Cover Poster (`Still` id: `ArenaTimeTrialPoster`).
 *
 * Spectator-first Time Trial thumbnail:
 *   - Top-Left Track Name Slab (bounded to left column with ellipsis overflow protection) + `AI/TAS · step` & Board Label
 *   - Top-Right Time Trial Stage Pill & `https://arena.rekart.racing`
 *   - Left Monumental `极限计时赛` Title + Dynamic Subtitle + Clean High-Contrast Obsidian `FINISH TIME` Stopwatch Bar
 *   - Right Anodized Obsidian Track Title + Laps + Difficulty Stars + Full-Height 2D Vector Track Map
 *   - Bottom Full-Width Single-Car 3D Seated-Character + Painted-Kart Showroom Strip (zero empty margins, zero fake tier badges)
 */
export const ArenaTimeTrialPoster: React.FC<
  Partial<ArenaTimeTrialBroadcastProps>
> = (rawProps) => {
  const props = resolveArenaTimeTrialProps(rawProps);
  const copy = getTimeTrialCopy(props.locale);
  const { width, height } = useVideoConfig();
  const scaleX = width / 1920;
  const scaleY = height / 1080;

  const { racer, track, telemetry, event, division } = props;
  const isTas = division === "TAS";
  const isHuman = division === "HUMAN";
  const accentColor = isTas
    ? COLORS.amber
    : isHuman
      ? COLORS.vermilion
      : COLORS.cobalt;
  const divPillStyle = isTas
    ? {
        bg: "rgba(245, 158, 11, 0.16)",
        border: "rgba(217, 119, 6, 0.45)",
        fg: "#B45309",
      }
    : isHuman
      ? {
          bg: COLORS.vermilionSoft,
          border: COLORS.vermilionBorder,
          fg: COLORS.vermilion,
        }
      : {
          bg: COLORS.cobaltSoft,
          border: COLORS.cobaltBorder,
          fg: COLORS.cobalt,
        };

  const hasVerifiedTier = Boolean(racer.tier && String(racer.tier).trim());
  const tierVisual = hasVerifiedTier
    ? resolveArenaTierVisual(racer.tier, racer.tierLabel)
    : null;
  const cardTopAccent = tierVisual ? tierVisual.accent : accentColor;
  const studioGlow = tierVisual
    ? tierVisual.glow
    : isTas
      ? "rgba(245, 158, 11, 0.22)"
      : "rgba(0, 68, 255, 0.18)";

  const brandName =
    String(event.brandName || "REKART ARENA").trim() || "REKART ARENA";
  const rawSubtitle = String(event.titleSub || "").trim();
  const showTitleSub =
    Boolean(rawSubtitle) &&
    rawSubtitle.toUpperCase() !== brandName.toUpperCase();
  const siteUrl = ensureHttpsUrl(
    event.siteUrl !== undefined ? event.siteUrl : "https://arena.rekart.racing"
  );
  const minimapSrc = track.minimapSrc || `minimaps/arena/${track.id}.svg`;
  const starsCount = Math.max(1, Math.min(6, Math.round(track.difficulty || 3)));
  const titleVisualEms = Array.from(String(event.title || "")).reduce(
    (sum, ch) => sum + (/[\x20-\x7E]/.test(ch) ? 0.58 : 1),
    0
  );

  const lapSplits = Array.isArray(telemetry.lapSplits) ? telemetry.lapSplits : [];
  const showLapSplitsBar = lapSplits.length >= 2;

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

        {/* TOP-LEFT CONSOLE (`x = 56..1072`, bounded strictly to left column width=1016):
            Prominent Track Name Slab (ellipsis if long) + Division/Cadence + Board Label */}
        <div
          style={{
            position: "absolute",
            top: 24,
            left: 56,
            width: 1016,
            height: 146,
            zIndex: 60,
            display: "flex",
            alignItems: "stretch",
            gap: 16,
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: COLORS.obsidian,
              borderTop: `5px solid ${accentColor}`,
              boxShadow: ARENA_SHADOWS.obsidian,
              padding: "12px 26px 14px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              overflow: "hidden",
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
              }}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  backgroundColor: COLORS.vermilion,
                  flexShrink: 0,
                }}
              />
              {copy.trackSectionLabel}
            </div>

            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 60,
                lineHeight: 1.05,
                letterSpacing: "-0.03em",
                color: "#FFFFFF",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {track.name}
            </div>

            {track.subName ? (
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 700,
                  fontSize: 16,
                  letterSpacing: "0.06em",
                  color: "#94A3B8",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {track.subName}
              </div>
            ) : null}
          </div>

          <div
            style={{
              flexShrink: 0,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <div
              style={{
                flex: 1,
                backgroundColor: isTas ? COLORS.amber : accentColor,
                color: isTas ? COLORS.obsidian : "#FFFFFF",
                padding: "0 28px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 36,
                letterSpacing: "0.04em",
                boxShadow: isTas ? ARENA_SHADOWS.card : ARENA_SHADOWS.cobalt,
                whiteSpace: "nowrap",
              }}
            >
              {`${division} · ${telemetry.stepLabel}`}
            </div>

            <div
              style={{
                backgroundColor: COLORS.ceramic,
                color: COLORS.ink,
                border: `1.5px solid ${COLORS.ruleStrong}`,
                borderLeft: `5px solid ${COLORS.emerald}`,
                padding: "9px 24px",
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 25,
                letterSpacing: "0.02em",
                boxShadow: ARENA_SHADOWS.card,
                whiteSpace: "nowrap",
              }}
            >
              {props.boardLabel}
            </div>
          </div>
        </div>

        {/* TOP-RIGHT BADGES: Stage Pill + Official Website */}
        <div
          style={{
            position: "absolute",
            top: 24,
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
            {copy.stageHeader}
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

        {/* LEFT MONUMENTAL HERO & OFFICIAL STOPWATCH CARD (`y = 188..606`, `height = 418px`) */}
        <div
          style={{
            position: "absolute",
            left: 56,
            top: 188,
            width: 1016,
            height: 418,
            backgroundColor: "rgba(255, 255, 255, 0.94)",
            border: `1.5px solid ${COLORS.ruleStrong}`,
            borderTop: `6px solid ${accentColor}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: "18px 40px 20px",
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
                marginBottom: 6,
              }}
            >
              <BrandMark size={40} />
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 36,
                  letterSpacing: "-0.03em",
                  color: COLORS.ink,
                }}
              >
                ReKart <span style={{ color: COLORS.cobalt }}>Arena</span>
              </span>
            </div>

            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: titleVisualEms > 5.4 ? 106 : 116,
                lineHeight: 1.02,
                letterSpacing: "-0.04em",
                color: COLORS.ink,
                whiteSpace: "nowrap",
              }}
            >
              {event.title}
              <ArenaVermilionDot size={22} />
            </div>

            {showTitleSub ? (
              <div
                style={{
                  marginTop: 10,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 12,
                  backgroundColor: COLORS.studio,
                  border: `1.5px solid ${COLORS.ruleStrong}`,
                  borderLeft: `5px solid ${accentColor}`,
                  padding: "6px 18px",
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 24,
                  lineHeight: 1.2,
                  color: COLORS.inkBody,
                  whiteSpace: "nowrap",
                }}
              >
                {rawSubtitle}
              </div>
            ) : null}
          </div>

          {/* Monumental Official Finish Time Plaque (Clean Stopwatch Only — Zero Duplicate Peak/Laps) */}
          <div
            style={{
              backgroundColor: COLORS.obsidian,
              borderLeft: `7px solid ${telemetry.dnf ? COLORS.vermilion : accentColor}`,
              boxShadow: ARENA_SHADOWS.obsidian,
              padding: "14px 28px 16px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
            }}
          >
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 800,
                fontSize: 18,
                letterSpacing: "0.04em",
                color: telemetry.dnf ? "#FDA4AF" : "#93C5FD",
                marginBottom: 4,
              }}
            >
              {telemetry.dnf ? copy.dnfTitle : copy.finishBadge}
            </div>
            <div
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 80,
                lineHeight: 0.96,
                letterSpacing: "-0.03em",
                color: telemetry.dnf ? "#FDA4AF" : "#FFFFFF",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {telemetry.finishTimeText}
            </div>
          </div>
        </div>

        {/* RIGHT ANODIZED OBSIDIAN 2D TRACK CONSOLE (`y = 94..606`, `height = 512px`) */}
        <div
          style={{
            position: "absolute",
            right: 56,
            top: 94,
            width: 726,
            height: 512,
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
              gap: 14,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 34,
                  color: "#FFFFFF",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {track.name}
              </div>
              {track.subName ? (
                <div
                  style={{
                    marginTop: 2,
                    fontFamily: FONTS.mono,
                    fontWeight: 700,
                    fontSize: 16,
                    letterSpacing: "0.06em",
                    color: "#94A3B8",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {track.subName}
                </div>
              ) : null}
            </div>

            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-end",
                gap: 4,
                flexShrink: 0,
              }}
            >
              <span
                style={{
                  backgroundColor: COLORS.cobalt,
                  color: "#FFFFFF",
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 22,
                  padding: "4px 16px",
                }}
              >
                {copy.lapsUnit(track.laps)}
              </span>
              <span
                style={{
                  color: COLORS.amber,
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 20,
                  letterSpacing: "0.06em",
                }}
              >
                {"★".repeat(starsCount)}
              </span>
            </div>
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

        {/* BOTTOM FULL-WIDTH SINGLE-RACER 3D STUDIO SHOWROOM HERO STRIP (`y = 624..1056`, `height = 432px`) */}
        <div
          style={{
            position: "absolute",
            left: 56,
            right: 56,
            top: 624,
            bottom: 24,
            backgroundColor: COLORS.ceramic,
            border: `1.5px solid ${COLORS.ruleStrong}`,
            borderTop: `6px solid ${cardTopAccent}`,
            boxShadow: ARENA_SHADOWS.card,
            display: "flex",
            alignItems: "stretch",
            overflow: "hidden",
            zIndex: 40,
          }}
        >
          {/* Left 3D Seated-Character + Painted-Kart Studio Stage (`width = 472px`, tight square framing) */}
          <div
            style={{
              width: 472,
              flexShrink: 0,
              position: "relative",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: `radial-gradient(ellipse 84% 78% at 50% 54%, ${studioGlow}, rgba(238, 243, 251, 0.78) 60%, rgba(255, 255, 255, 0.98) 100%)`,
              borderRight: `1.5px solid ${COLORS.rule}`,
              padding: "4px 6px",
              overflow: "hidden",
            }}
          >
            {racer.rigImageSrc ? (
              <Img
                src={resolveAssetSrc(racer.rigImageSrc)}
                style={{
                  width: "99%",
                  height: "99%",
                  objectFit: "contain",
                  position: "relative",
                  zIndex: 2,
                }}
              />
            ) : (
              <ArenaDriverBadge
                seed={racer.name}
                slot={1}
                division={division}
                accentColor={cardTopAccent}
                avatarSrc={racer.avatarSrc}
                size={220}
              />
            )}
          </div>

          {/* Right Racer Identity & Machine Strip (`flex: 1`) */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              padding: showLapSplitsBar ? "26px 44px" : "36px 48px",
              display: "flex",
              flexDirection: "column",
              justifyContent: showLapSplitsBar ? "space-between" : "center",
              gap: showLapSplitsBar ? 0 : 30,
            }}
          >
            {/* Top Tag Row (Verified Badges Only — Zero Fake Tier) */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <span
                  style={{
                    backgroundColor: divPillStyle.bg,
                    border: `1.5px solid ${divPillStyle.border}`,
                    color: divPillStyle.fg,
                    padding: "6px 18px",
                    borderRadius: 999,
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 21,
                    whiteSpace: "nowrap",
                  }}
                >
                  {copy.divisionFull(division)}
                </span>

                <span
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1.5px solid ${COLORS.ruleStrong}`,
                    color: COLORS.ink,
                    padding: "6px 18px",
                    borderRadius: 999,
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 21,
                    whiteSpace: "nowrap",
                  }}
                >
                  {copy.stepDesc(telemetry.stepLabel)}
                </span>
              </div>

              {hasVerifiedTier ? (
                <ArenaTierPill
                  tier={racer.tier}
                  tierLabel={racer.tierLabel}
                  fontSize={22}
                />
              ) : null}
            </div>

            {/* Giant Team Name & Seated Driver + Chinese Kart Name */}
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 78,
                  lineHeight: 1.06,
                  letterSpacing: "-0.03em",
                  color: COLORS.ink,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {racer.name}
              </div>

              <div
                style={{
                  marginTop: 16,
                  display: "flex",
                  alignItems: "center",
                  gap: 14,
                  minWidth: 0,
                }}
              >
                {racer.driverName ? (
                  <span
                    style={{
                      backgroundColor: COLORS.obsidian,
                      color: "#FFFFFF",
                      borderLeft: `4px solid ${cardTopAccent}`,
                      padding: "7px 20px",
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 27,
                      flexShrink: 0,
                    }}
                  >
                    {racer.driverName}
                  </span>
                ) : null}

                <span
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 34,
                    color: COLORS.cobalt,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {racer.kart}
                </span>
              </div>
            </div>

            {/* Optional Lap Splits Strip (shown only for multi-lap runs; zero speed/Hz clutter) */}
            {showLapSplitsBar ? (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  paddingTop: 14,
                  borderTop: `1.5px solid ${COLORS.rule}`,
                  flexWrap: "nowrap",
                  minWidth: 0,
                  overflow: "hidden",
                }}
              >
                {lapSplits.slice(0, 3).map((sp) => (
                  <div
                    key={`poster-lap-${sp.lap}`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 9,
                      backgroundColor: sp.isFastest
                        ? COLORS.emeraldSoft
                        : COLORS.studio,
                      border: `1.5px solid ${
                        sp.isFastest ? COLORS.emeraldBorder : COLORS.ruleStrong
                      }`,
                      padding: "6px 16px",
                      flexShrink: 0,
                    }}
                  >
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 17,
                        color: sp.isFastest
                          ? COLORS.emeraldInk
                          : COLORS.inkMuted,
                      }}
                    >
                      {`L${sp.lap}`}
                    </span>
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 22,
                        color: COLORS.ink,
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {sp.timeText}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};
