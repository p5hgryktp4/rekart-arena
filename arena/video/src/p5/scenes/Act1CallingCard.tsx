import React from "react";
import {
  AbsoluteFill,
  Img,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import {
  P5HalftoneBackground,
  P5RansomText,
  P5Star,
  P5TournamentBrandPlaque,
  resolveAssetSrc,
} from "../P5Primitives";
import { P5EventInfo, P5TrackInfo, P5_COLORS, P5_FONTS } from "../types";

export const Act1CallingCard: React.FC<{
  event: P5EventInfo;
  track: P5TrackInfo;
}> = ({ event, track }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const openFlash = frame < 3 ? 1 : 0;

  const ribbonIn = spring({
    frame: frame - 3,
    fps,
    config: { damping: 14, stiffness: 190, mass: 0.75 },
  });

  const dossierIn = spring({
    frame: frame - Math.round(fps * 0.24),
    fps,
    config: { damping: 13, stiffness: 175, mass: 0.85 },
  });

  const mapPop = spring({
    frame: frame - Math.round(fps * 0.36),
    fps,
    config: { damping: 14, stiffness: 165, mass: 0.8 },
  });

  const maxStars = 5;
  const filledStars = Math.max(1, Math.min(6, Math.round(track.difficulty || 3)));
  const brandName = event.brandName || "REKART ARENA";
  const siteUrl =
    event.siteUrl !== undefined ? event.siteUrl : "https://arena.rekart.racing";
  const minimapSrc = track.minimapSrc || `minimaps/${track.id}.svg`;

  return (
    <AbsoluteFill>
      <P5HalftoneBackground
        variant="split"
        focalX={1320}
        focalY={520}
      />

      {/* Giant diagonal Calling Card ink banner across canvas */}
      <div
        style={{
          position: "absolute",
          left: -140,
          right: -140,
          top: 310,
          height: 360,
          backgroundColor: P5_COLORS.ink,
          borderTop: `10px solid ${P5_COLORS.paper}`,
          borderBottom: `10px solid ${P5_COLORS.paper}`,
          transform: `rotate(-4.2deg) translateX(${interpolate(ribbonIn, [0, 1], [-1900, 0]).toFixed(1)}px)`,
          boxShadow: `0 26px 0 ${P5_COLORS.crimsonDeep}`,
        }}
      />

      {/* Left Hero Column: Top Title Group -> Middle Hero Website Plaque -> Bottom Tactical Specs */}
      <div
        style={{
          position: "absolute",
          left: 52,
          top: 206,
          width: 980,
          bottom: 44,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          zIndex: 25,
        }}
      >
        <div>
          {/* Primary Tournament Brand Lockup: REKART ARENA */}
          <div
            style={{
              transform: `scale(${interpolate(ribbonIn, [0, 1], [0.4, 1]).toFixed(3)})`,
              transformOrigin: "left center",
              marginBottom: 18,
            }}
          >
            <P5TournamentBrandPlaque brandName={brandName} size="lg" rotateDeg={-2.6} />
          </div>

          {/* Round Calling Card Ribbon */}
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 14,
              backgroundColor: P5_COLORS.yellow,
              color: P5_COLORS.ink,
              border: `5px solid ${P5_COLORS.ink}`,
              padding: "9px 24px",
              transform: "rotate(-1.8deg)",
              boxShadow: `9px 9px 0 ${P5_COLORS.ink}`,
              marginBottom: 20,
            }}
          >
            <span
              style={{
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 30,
                letterSpacing: "0.07em",
              }}
            >
              ★ {event.roundLabel}
            </span>
          </div>

          {/* Enlarged Main Ransom Headline */}
          <div style={{ marginTop: 2 }}>
            <P5RansomText
              text={event.title}
              fontSize={134}
              startFrame={5}
              staggerFrames={2}
              noWrap
              highlightColor={P5_COLORS.crimsonBright}
            />
          </div>

          {/* Secondary Subtitle Banner (if distinct from brandName) */}
          {event.titleSub && event.titleSub.toUpperCase() !== brandName.toUpperCase() ? (
            <div
              style={{
                marginTop: 18,
                display: "inline-flex",
                alignItems: "center",
                gap: 16,
                backgroundColor: P5_COLORS.paper,
                color: P5_COLORS.ink,
                border: `5px solid ${P5_COLORS.ink}`,
                padding: "8px 26px",
                clipPath: "polygon(0 0, 100% 6%, 97% 100%, 2% 94%)",
                transform: "rotate(-1.8deg)",
                boxShadow: `10px 10px 0 ${P5_COLORS.crimsonBright}`,
              }}
            >
              <span
                style={{
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 34,
                  letterSpacing: "0.08em",
                }}
              >
                {event.titleSub}
              </span>
            </div>
          ) : null}
        </div>

        {/* Center-Lower Hero Slot: Prominent Official Arena Website Calling Card */}
        {siteUrl ? (
          <div
            style={{
              alignSelf: "flex-start",
              marginLeft: 6,
              transform: `rotate(-2.1deg) translateX(${interpolate(ribbonIn, [0, 1], [-520, 0]).toFixed(1)}px)`,
            }}
          >
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                backgroundColor: P5_COLORS.yellow,
                color: P5_COLORS.ink,
                border: `4px solid ${P5_COLORS.ink}`,
                padding: "4px 18px",
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 22,
                letterSpacing: "0.08em",
                transform: "skewX(-12deg) translate(14px, 6px)",
                boxShadow: `6px 6px 0 ${P5_COLORS.ink}`,
                position: "relative",
                zIndex: 2,
              }}
            >
              ★ OFFICIAL ARENA · 官方网站
            </div>
            <div
              style={{
                backgroundColor: P5_COLORS.ink,
                border: `6px solid ${P5_COLORS.paper}`,
                padding: "16px 36px",
                clipPath: "polygon(0 4%, 100% 0, 98.6% 100%, 1.2% 96%)",
                boxShadow: `14px 14px 0 ${P5_COLORS.crimsonBright}`,
              }}
            >
              <span
                style={{
                  fontFamily: P5_FONTS.mono,
                  fontWeight: 900,
                  fontSize: 44,
                  lineHeight: 1.08,
                  color: P5_COLORS.yellow,
                  letterSpacing: "0.02em",
                  textShadow: `4px 4px 0 ${P5_COLORS.crimson}`,
                }}
              >
                {siteUrl}
              </span>
            </div>
          </div>
        ) : null}

        {/* Bottom-Left Tactical Match Spec Strip (eliminates empty lower-left canvas) */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 16,
            flexWrap: "wrap",
            transform: `translateY(${interpolate(ribbonIn, [0, 1], [140, 0]).toFixed(1)}px) rotate(-1.5deg)`,
          }}
        >
          <div
            style={{
              backgroundColor: P5_COLORS.paper,
              color: P5_COLORS.ink,
              border: `4.5px solid ${P5_COLORS.ink}`,
              padding: "10px 22px",
              boxShadow: `8px 8px 0 ${P5_COLORS.crimsonBright}`,
              transform: "skewX(-10deg)",
            }}
          >
            <div style={{ fontFamily: P5_FONTS.mono, fontWeight: 900, fontSize: 15 }}>
              ENGINE CORE
            </div>
            <div style={{ fontFamily: P5_FONTS.display, fontWeight: 900, fontSize: 30 }}>
              8ms · {track.physicsHz || 125}Hz 物理同步
            </div>
          </div>

          <div
            style={{
              backgroundColor: P5_COLORS.ink,
              color: P5_COLORS.yellow,
              border: `4.5px solid ${P5_COLORS.paper}`,
              padding: "10px 22px",
              boxShadow: `8px 8px 0 ${P5_COLORS.ink}`,
              transform: "skewX(-10deg)",
            }}
          >
            <div
              style={{
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 15,
                color: P5_COLORS.paper,
              }}
            >
              FAIR CONTROL
            </div>
            <div style={{ fontFamily: P5_FONTS.display, fontWeight: 900, fontSize: 30 }}>
              统一 7 键 · 严禁背板 TAS
            </div>
          </div>

          <P5Star
            size={60}
            fill={P5_COLORS.yellow}
            stroke={P5_COLORS.ink}
            rotateDeg={-frame * 2.5}
          />
        </div>
      </div>

      {/* Right Column: Enlarged Full-Height TARGET TRACK DOSSIER with Real Top-Down Minimap */}
      <div
        style={{
          position: "absolute",
          right: 42,
          top: 48,
          width: 856,
          zIndex: 35,
          transform: `translateX(${interpolate(dossierIn, [0, 1], [950, 0]).toFixed(1)}px) rotate(1.8deg)`,
        }}
      >
        <div
          style={{
            backgroundColor: P5_COLORS.ink,
            border: `7px solid ${P5_COLORS.paper}`,
            padding: "28px 34px 32px",
            clipPath: "polygon(2% 0, 100% 1.5%, 98% 100%, 0 98%)",
            boxShadow: `20px 20px 0 ${P5_COLORS.ink}`,
            position: "relative",
          }}
        >
          {/* Top Dossier Stamp */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 14,
            }}
          >
            <span
              style={{
                backgroundColor: P5_COLORS.crimsonBright,
                color: P5_COLORS.paper,
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 25,
                letterSpacing: "0.09em",
                padding: "6px 18px",
                border: `3.5px solid ${P5_COLORS.paper}`,
                transform: "skewX(-12deg)",
              }}
            >
              TARGET CIRCUIT · 决战赛道
            </span>
            <span
              style={{
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 23,
                color: P5_COLORS.yellow,
                letterSpacing: "0.05em",
                backgroundColor: P5_COLORS.inkPanel,
                padding: "4px 14px",
                border: `2px solid ${P5_COLORS.yellow}`,
              }}
            >
              ID // {track.id}
            </span>
          </div>

          {/* Enlarged Track Chinese & English Name */}
          <div
            style={{
              fontFamily: P5_FONTS.sans,
              fontWeight: 900,
              fontSize: 64,
              lineHeight: 1.06,
              color: P5_COLORS.paper,
              textShadow: `5px 5px 0 ${P5_COLORS.crimson}`,
            }}
          >
            {track.name}
          </div>
          {track.subName ? (
            <div
              style={{
                fontFamily: P5_FONTS.display,
                fontWeight: 900,
                fontSize: 26,
                color: P5_COLORS.ash,
                letterSpacing: "0.07em",
                marginTop: 4,
              }}
            >
              {track.subName}
            </div>
          ) : null}

          {/* Real Top-Down Track Minimap Viewport (488px tall!) */}
          <div
            style={{
              marginTop: 18,
              height: 488,
              backgroundColor: "#0C0C12",
              border: `4px solid ${P5_COLORS.paper}`,
              boxShadow: `inset 0 0 0 3px ${P5_COLORS.crimson}`,
              clipPath: "polygon(0 2.5%, 99.2% 0, 100% 97.5%, 0.8% 100%)",
              position: "relative",
              overflow: "hidden",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {/* Subtle background tactical telemetry grid */}
            <svg
              viewBox="0 0 800 488"
              width="100%"
              height="100%"
              style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
            >
              {Array.from({ length: 14 }).map((_, gx) => (
                <line
                  key={`gx-${gx}`}
                  x1={gx * 60}
                  y1={0}
                  x2={gx * 60}
                  y2={488}
                  stroke="rgba(255,255,255,0.06)"
                  strokeWidth="1.2"
                />
              ))}
              {Array.from({ length: 9 }).map((_, gy) => (
                <line
                  key={`gy-${gy}`}
                  x1={0}
                  y1={gy * 60}
                  x2={800}
                  y2={gy * 60}
                  stroke="rgba(255,255,255,0.06)"
                  strokeWidth="1.2"
                />
              ))}
            </svg>

            {/* Authoritative Top-Down Track Minimap PNG */}
            <Img
              src={resolveAssetSrc(minimapSrc)}
              style={{
                width: "96%",
                height: "95%",
                objectFit: "contain",
                transform: `scale(${interpolate(mapPop, [0, 1], [0.78, 1]).toFixed(3)})`,
                opacity: interpolate(mapPop, [0, 0.35, 1], [0, 1, 1], {
                  extrapolateLeft: "clamp",
                  extrapolateRight: "clamp",
                }),
              }}
            />

            {/* Top-left tactical legend */}
            <div
              style={{
                position: "absolute",
                top: 12,
                left: 14,
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 15,
                color: P5_COLORS.yellow,
                backgroundColor: "rgba(7,7,10,0.86)",
                padding: "4px 12px",
                border: `2px solid ${P5_COLORS.yellow}`,
              }}
            >
              2D TOP-DOWN CIRCUIT · 黄格起终点 ➤
            </div>

            {/* Bottom-right theme badge */}
            <div
              style={{
                position: "absolute",
                bottom: 12,
                right: 14,
                fontFamily: P5_FONTS.mono,
                fontWeight: 900,
                fontSize: 17,
                color: P5_COLORS.paper,
                backgroundColor: "rgba(7,7,10,0.9)",
                padding: "5px 14px",
                border: `2.5px solid ${P5_COLORS.crimsonBright}`,
              }}
            >
              {track.theme || "OFFICIAL PURE-PHYSICS GEOMETRY"}
            </div>
          </div>

          {/* Enlarged Bottom 3 Telemetry Pills: Laps, Difficulty Stars, Physics Step */}
          <div
            style={{
              marginTop: 22,
              display: "grid",
              gridTemplateColumns: "1fr 1.3fr 1.1fr",
              gap: 16,
            }}
          >
            <div
              style={{
                backgroundColor: P5_COLORS.paper,
                color: P5_COLORS.ink,
                padding: "12px 18px",
                border: `4px solid ${P5_COLORS.ink}`,
                transform: "skewX(-8deg)",
              }}
            >
              <div style={{ fontFamily: P5_FONTS.mono, fontSize: 16, fontWeight: 900 }}>
                LAPS / 圈数
              </div>
              <div style={{ fontFamily: P5_FONTS.display, fontSize: 40, fontWeight: 900 }}>
                {track.laps} LAPS
              </div>
            </div>

            <div
              style={{
                backgroundColor: P5_COLORS.crimson,
                color: P5_COLORS.paper,
                padding: "12px 18px",
                border: `4px solid ${P5_COLORS.paper}`,
                transform: "skewX(-8deg)",
              }}
            >
              <div style={{ fontFamily: P5_FONTS.mono, fontSize: 16, fontWeight: 900 }}>
                DIFFICULTY / 难度
              </div>
              <div
                style={{
                  fontFamily: P5_FONTS.display,
                  fontSize: 33,
                  fontWeight: 900,
                  color: P5_COLORS.yellow,
                  letterSpacing: "0.06em",
                }}
              >
                {"★".repeat(Math.min(filledStars, 6))}
                {"☆".repeat(Math.max(0, maxStars - filledStars))}
              </div>
            </div>

            <div
              style={{
                backgroundColor: P5_COLORS.yellow,
                color: P5_COLORS.ink,
                padding: "12px 18px",
                border: `4px solid ${P5_COLORS.ink}`,
                transform: "skewX(-8deg)",
              }}
            >
              <div style={{ fontFamily: P5_FONTS.mono, fontSize: 16, fontWeight: 900 }}>
                LOCKSTEP / 物理
              </div>
              <div style={{ fontFamily: P5_FONTS.display, fontSize: 38, fontWeight: 900 }}>
                {track.physicsHz || 125} Hz
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Cold-open stark white impact flash */}
      {openFlash > 0 && (
        <AbsoluteFill
          style={{
            backgroundColor: P5_COLORS.paper,
            zIndex: 100,
          }}
        />
      )}
    </AbsoluteFill>
  );
};
