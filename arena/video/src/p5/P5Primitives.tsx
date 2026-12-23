import React from "react";
import {
  AbsoluteFill,
  Img,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { BrandMark } from "../components/BrandMark";
import { P5_COLORS, P5_FONTS } from "./types";

function hashChar(seed: string, index: number): number {
  let h = 2166136261 ^ index;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function resolveAssetSrc(src: string): string {
  if (!src) return "";
  if (/^(https?:|data:|blob:|file:)/i.test(src)) return src;
  return staticFile(src.replace(/^\/+/, ""));
}

/**
 * Iconic Persona 5 jagged 5-point asymmetric comic star.
 */
export const P5Star: React.FC<{
  size?: number;
  fill?: string;
  stroke?: string;
  rotateDeg?: number;
  style?: React.CSSProperties;
}> = ({
  size = 56,
  fill = P5_COLORS.paper,
  stroke = P5_COLORS.ink,
  rotateDeg = 0,
  style,
}) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      style={{
        transform: `rotate(${rotateDeg}deg)`,
        overflow: "visible",
        ...style,
      }}
    >
      <polygon
        points="52,2 65,34 99,30 72,55 86,94 50,72 15,93 27,56 2,33 37,35"
        fill={stroke}
        transform="translate(5, 6)"
      />
      <polygon
        points="52,2 65,34 99,30 72,55 86,94 50,72 15,93 27,56 2,33 37,35"
        fill={fill}
        stroke={stroke}
        strokeWidth="6"
        strokeLinejoin="miter"
      />
    </svg>
  );
};

/**
 * Prominent REKART ARENA Tournament Brand Crest in Persona 5 Jagged Cutout Style.
 */
export const P5TournamentBrandPlaque: React.FC<{
  brandName?: string;
  size?: "sm" | "md" | "lg";
  rotateDeg?: number;
  style?: React.CSSProperties;
}> = ({
  brandName = "REKART ARENA",
  size = "lg",
  rotateDeg = -2.4,
  style,
}) => {
  const fontSize = size === "lg" ? 72 : size === "md" ? 46 : 30;
  const iconSize = size === "lg" ? 60 : size === "md" ? 40 : 28;
  const pad = size === "lg" ? "12px 30px" : size === "md" ? "8px 22px" : "5px 16px";
  const borderW = size === "lg" ? 6 : 4;
  const shadow = size === "lg" ? 12 : 8;

  return (
    <div
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: size === "lg" ? 18 : 12,
        backgroundColor: P5_COLORS.ink,
        border: `${borderW}px solid ${P5_COLORS.paper}`,
        padding: pad,
        clipPath: "polygon(0 4%, 99% 0, 100% 96%, 1.5% 100%)",
        transform: `rotate(${rotateDeg}deg)`,
        boxShadow: `${shadow}px ${shadow}px 0 ${P5_COLORS.crimsonBright}`,
        ...style,
      }}
    >
      <div
        style={{
          backgroundColor: P5_COLORS.yellow,
          border: `3px solid ${P5_COLORS.ink}`,
          padding: size === "lg" ? 6 : 4,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transform: "skewX(-10deg)",
          boxShadow: `4px 4px 0 ${P5_COLORS.crimsonBright}`,
        }}
      >
        <BrandMark size={iconSize} />
      </div>
      <span
        style={{
          fontFamily: P5_FONTS.display,
          fontWeight: 900,
          fontSize,
          lineHeight: 0.96,
          letterSpacing: "0.06em",
          color: P5_COLORS.paper,
          textShadow: `4px 4px 0 ${P5_COLORS.crimsonBright}`,
        }}
      >
        {brandName}
      </span>
    </div>
  );
};

/**
 * Persona 5 Background:
 * Crimson + Ink split canvas, scrolling halftone Ben-Day dots,
 * rotating irregular concentric rings, and comic speed lines.
 */
export const P5HalftoneBackground: React.FC<{
  variant?: "crimson" | "obsidian" | "split" | "invert";
  focalX?: number;
  focalY?: number;
}> = ({
  variant = "crimson",
  focalX = 960,
  focalY = 540,
}) => {
  const frame = useCurrentFrame();

  const baseBg =
    variant === "obsidian"
      ? P5_COLORS.ink
      : variant === "invert"
        ? P5_COLORS.paper
        : P5_COLORS.crimson;

  const ringColor =
    variant === "obsidian"
      ? "rgba(217, 4, 22, 0.36)"
      : variant === "invert"
        ? "rgba(7, 7, 10, 0.15)"
        : "rgba(7, 7, 10, 0.34)";

  const dotColor =
    variant === "obsidian"
      ? "rgba(217, 4, 22, 0.26)"
      : variant === "invert"
        ? "rgba(217, 4, 22, 0.22)"
        : "rgba(7, 7, 10, 0.28)";

  const dotShiftX = (frame * 1.4) % 30;
  const dotShiftY = (frame * 0.9) % 30;

  return (
    <AbsoluteFill style={{ backgroundColor: baseBg, overflow: "hidden" }}>

      {variant === "split" && (
        <div
          style={{
            position: "absolute",
            inset: "-10%",
            backgroundColor: P5_COLORS.ink,
            clipPath: "polygon(0 0, 55% 0, 42% 100%, 0 100%)",
          }}
        />
      )}

      <svg
        width="100%"
        height="100%"
        style={{
          position: "absolute",
          inset: 0,
          pointerEvents: "none",
        }}
      >
        <defs>
          <pattern
            id={`p5-dots-${variant}`}
            x={dotShiftX}
            y={dotShiftY}
            width="30"
            height="30"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(-16)"
          >
            <circle cx="8" cy="8" r="4.6" fill={dotColor} />
            <circle cx="23" cy="23" r="3.0" fill={dotColor} />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#p5-dots-${variant})`} />
      </svg>

      <svg
        viewBox="0 0 1920 1080"
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
        }}
      >
        {[200, 340, 490, 660, 860, 1080].map((r, idx) => {
          const rot = (idx % 2 === 0 ? 1 : -1) * frame * (0.28 + idx * 0.04) + idx * 23;
          const dash = idx % 2 === 0 ? `${r * 0.42} ${r * 0.14} ${r * 0.85} ${r * 0.18}` : undefined;
          return (
            <g
              key={r}
              transform={`translate(${focalX}, ${focalY}) rotate(${rot.toFixed(2)})`}
            >
              <ellipse
                cx={0}
                cy={0}
                rx={r}
                ry={r * (idx % 2 === 0 ? 0.91 : 1.06)}
                fill="none"
                stroke={ringColor}
                strokeWidth={idx % 2 === 0 ? 20 : 10}
                strokeDasharray={dash}
              />
            </g>
          );
        })}

        {Array.from({ length: 24 }).map((_, i) => {
          const angle = (i / 24) * Math.PI * 2 + Math.floor(frame / 3) * 0.09;
          const innerR = 450 + ((i * 73) % 190);
          const outerR = 1360;
          const spread = 0.013 + (i % 3) * 0.007;
          const x1 = focalX + Math.cos(angle) * innerR;
          const y1 = focalY + Math.sin(angle) * innerR;
          const x2 = focalX + Math.cos(angle - spread) * outerR;
          const y2 = focalY + Math.sin(angle - spread) * outerR;
          const x3 = focalX + Math.cos(angle + spread) * outerR;
          const y3 = focalY + Math.sin(angle + spread) * outerR;
          return (
            <polygon
              key={i}
              points={`${x1.toFixed(1)},${y1.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)} ${x3.toFixed(1)},${y3.toFixed(1)}`}
              fill={
                i % 5 === 0
                  ? "rgba(250, 250, 250, 0.13)"
                  : "rgba(7, 7, 10, 0.25)"
              }
            />
          );
        })}
      </svg>

      {/* Top & bottom torn comic border teeth */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 28,
          backgroundColor: P5_COLORS.ink,
          clipPath:
            "polygon(0 0, 100% 0, 100% 52%, 94% 100%, 88% 45%, 81% 95%, 73% 40%, 65% 100%, 56% 48%, 48% 96%, 39% 42%, 31% 100%, 22% 46%, 14% 92%, 6% 44%, 0 90%)",
        }}
      />
      <div
        style={{
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          height: 30,
          backgroundColor: P5_COLORS.ink,
          clipPath:
            "polygon(0 100%, 100% 100%, 100% 15%, 93% 58%, 85% 8%, 77% 60%, 69% 12%, 60% 62%, 51% 6%, 42% 56%, 33% 10%, 24% 62%, 15% 14%, 7% 58%, 0 18%)",
        }}
      />
    </AbsoluteFill>
  );
};

/**
 * Persona 5 Ransom-Note Cutout Text:
 * Renders each character (or word token for long Latin strings) inside its own skewed,
 * rotated, high-contrast jagged tile with staggered spring impact.
 */
export const P5RansomText: React.FC<{
  text: string;
  fontSize?: number;
  startFrame?: number;
  staggerFrames?: number;
  accentFirst?: boolean;
  highlightColor?: string;
  mode?: "char" | "auto";
  maxPerRow?: number;
  noWrap?: boolean;
  style?: React.CSSProperties;
}> = ({
  text,
  fontSize = 96,
  startFrame = 0,
  staggerFrames = 2,
  accentFirst = true,
  highlightColor = P5_COLORS.crimson,
  mode = "auto",
  maxPerRow,
  noWrap = false,
  style,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const clean = String(text || "");
  const isMultiWordAscii =
    mode === "auto" && /^[\x20-\x7E]+$/.test(clean) && clean.trim().includes(" ");
  const tokens = isMultiWordAscii
    ? clean.split(/\s+/).filter(Boolean)
    : Array.from(clean);

  const clipVariants = [
    "polygon(4% 2%, 98% 0%, 95% 96%, 0% 100%)",
    "polygon(0% 5%, 96% 0%, 100% 94%, 5% 98%)",
    "polygon(3% 0%, 100% 6%, 96% 100%, 0% 93%)",
    "polygon(0% 0%, 95% 4%, 100% 98%, 4% 95%)",
  ];

  const tileGap = isMultiWordAscii
    ? Math.round(fontSize * 0.22)
    : Math.round(fontSize * 0.085);

  const renderToken = (tok: string, idx: number) => {
    if (tok === " ") {
      return <span key={`sp-${idx}`} style={{ width: Math.round(fontSize * 0.34) }} />;
    }
    const h = hashChar(clean, idx);
    const angle = ((h % 15) - 7) * (isMultiWordAscii ? 0.48 : 0.85);
    const pop = spring({
      frame: frame - (startFrame + idx * staggerFrames),
      fps,
      config: { damping: 12, stiffness: 230, mass: 0.65 },
    });

    const scale = interpolate(pop, [0, 1], [2.1, 1]);
    const opacity = interpolate(pop, [0, 0.25, 1], [0, 1, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });

    const isAccent =
      (accentFirst && idx === 0) || (!accentFirst && idx === tokens.length - 1);
    const invertTile = idx % 2 === 1;

    const bg = isAccent
      ? highlightColor
      : invertTile
        ? P5_COLORS.paper
        : P5_COLORS.ink;
    const fg = isAccent
      ? highlightColor === P5_COLORS.yellow
        ? P5_COLORS.ink
        : P5_COLORS.paper
      : invertTile
        ? P5_COLORS.ink
        : P5_COLORS.paper;
    const outlineColor = bg === P5_COLORS.paper ? P5_COLORS.ink : P5_COLORS.paper;

    return (
      <span
        key={`${tok}-${idx}`}
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          position: "relative",
          opacity,
          transform: `rotate(${angle.toFixed(1)}deg) scale(${scale.toFixed(3)})`,
          transformOrigin: "center center",
          padding: isMultiWordAscii
            ? `${Math.round(fontSize * 0.08)}px ${Math.round(fontSize * 0.22)}px`
            : `${Math.round(fontSize * 0.065)}px ${Math.round(fontSize * 0.165)}px`,
          backgroundColor: bg,
          color: fg,
          fontFamily: P5_FONTS.display,
          fontWeight: 900,
          fontSize,
          lineHeight: 1.04,
          letterSpacing: isMultiWordAscii ? "0.03em" : "-0.02em",
          clipPath: clipVariants[h % clipVariants.length],
          boxShadow: `7px 8px 0px ${outlineColor}`,
          border: `3.5px solid ${outlineColor}`,
          userSelect: "none",
        }}
      >
        {tok}
      </span>
    );
  };

  if (Number.isInteger(maxPerRow) && Number(maxPerRow) > 0 && tokens.length > Number(maxPerRow)) {
    const step = Number(maxPerRow);
    const rows: Array<Array<{ tok: string; idx: number }>> = [];
    for (let i = 0; i < tokens.length; i += step) {
      rows.push(
        tokens.slice(i, i + step).map((tok, local) => ({ tok, idx: i + local }))
      );
    }
    return (
      <div
        style={{
          display: "inline-flex",
          flexDirection: "column",
          alignItems: "flex-start",
          gap: Math.round(fontSize * 0.14),
          ...style,
        }}
      >
        {rows.map((row, rIdx) => (
          <div
            key={`row-${rIdx}`}
            style={{
              display: "inline-flex",
              flexWrap: "nowrap",
              alignItems: "center",
              gap: tileGap,
            }}
          >
            {row.map((item) => renderToken(item.tok, item.idx))}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      style={{
        display: "inline-flex",
        flexWrap: noWrap ? "nowrap" : "wrap",
        alignItems: "center",
        gap: tileGap,
        ...style,
      }}
    >
      {tokens.map((tok, idx) => renderToken(tok, idx))}
    </div>
  );
};

export function parseP5DateStamp(rawDateStamp: string): {
  year?: string;
  month: string;
  day: string;
} {
  const tokens = String(rawDateStamp || "12/22")
    .trim()
    .split(/[/. -]+/)
    .filter(Boolean);
  if (tokens.length >= 3) {
    return {
      year: tokens[0],
      month: tokens[1] || "12",
      day: tokens[2] || "22",
    };
  }
  return {
    month: tokens[0] || "12",
    day: tokens[1] || "22",
  };
}

/**
 * Enlarged Persona 5 Top-Left Calendar & REKART ARENA HUD
 */
export const P5CalendarHud: React.FC<{
  dateStamp: string;
  dayOfWeek: string;
  timeOfDay: string;
  brandName?: string;
  eyebrow?: string;
  staticPose?: boolean;
}> = ({
  dateStamp,
  dayOfWeek,
  timeOfDay,
  brandName = "REKART ARENA",
  eyebrow,
  staticPose = false,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const slide = staticPose
    ? 1
    : spring({
        frame,
        fps,
        config: { damping: 15, stiffness: 180, mass: 0.8 },
      });

  const { year, month, day } = parseP5DateStamp(dateStamp);

  return (
    <div
      style={{
        position: "absolute",
        top: 26,
        left: 36,
        zIndex: 80,
        transform: `translateX(${interpolate(slide, [0, 1], [-320, 0]).toFixed(1)}px) rotate(-3.8deg)`,
        transformOrigin: "top left",
        pointerEvents: "none",
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-end", gap: 12 }}>
        <div
          style={{
            backgroundColor: P5_COLORS.ink,
            border: `5px solid ${P5_COLORS.paper}`,
            padding: "8px 22px 10px 20px",
            clipPath: "polygon(0 6%, 97% 0, 100% 93%, 4% 100%)",
            boxShadow: `8px 8px 0 ${P5_COLORS.crimson}`,
            display: "flex",
            alignItems: "baseline",
            gap: 5,
          }}
        >
          <span
            style={{
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 66,
              lineHeight: 0.94,
              color: P5_COLORS.paper,
              letterSpacing: "-0.04em",
            }}
          >
            {month}
          </span>
          <span
            style={{
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 58,
              lineHeight: 0.94,
              color: P5_COLORS.crimsonBright,
              transform: "rotate(10deg)",
              display: "inline-block",
              margin: "0 2px",
            }}
          >
            /
          </span>
          <span
            style={{
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 78,
              lineHeight: 0.9,
              color: P5_COLORS.paper,
              letterSpacing: "-0.04em",
            }}
          >
            {day}
          </span>
        </div>

        {/* Day-of-week skewed pill */}
        <div
          style={{
            backgroundColor: P5_COLORS.paper,
            color: P5_COLORS.ink,
            border: `4px solid ${P5_COLORS.ink}`,
            padding: "6px 18px",
            fontFamily: P5_FONTS.display,
            fontWeight: 900,
            fontSize: 32,
            letterSpacing: "0.06em",
            transform: "skewX(-14deg) translateY(-10px)",
            boxShadow: `6px 6px 0 ${P5_COLORS.ink}`,
          }}
        >
          {dayOfWeek}
        </div>

        <P5Star
          size={48}
          fill={P5_COLORS.yellow}
          stroke={P5_COLORS.ink}
          rotateDeg={frame * 2.4}
          style={{ marginBottom: 12 }}
        />
      </div>

      {/* Sub-ribbon: Bold REKART ARENA Brand + Optional Year + Time */}
      <div
        style={{
          marginTop: 10,
          marginLeft: 8,
          display: "inline-flex",
          alignItems: "center",
          gap: 12,
          backgroundColor: P5_COLORS.paper,
          color: P5_COLORS.ink,
          border: `3.5px solid ${P5_COLORS.ink}`,
          padding: "5px 18px",
          clipPath: "polygon(0 0, 100% 6%, 97% 100%, 2% 94%)",
          boxShadow: `6px 6px 0 ${P5_COLORS.ink}`,
        }}
      >
        <span
          style={{
            backgroundColor: P5_COLORS.crimsonBright,
            color: P5_COLORS.paper,
            fontFamily: P5_FONTS.display,
            fontWeight: 900,
            fontSize: 21,
            padding: "2px 12px",
            letterSpacing: "0.07em",
          }}
        >
          {brandName}
        </span>
        {year ? (
          <span
            style={{
              backgroundColor: P5_COLORS.yellow,
              color: P5_COLORS.ink,
              border: `2px solid ${P5_COLORS.ink}`,
              fontFamily: P5_FONTS.mono,
              fontWeight: 900,
              fontSize: 18,
              padding: "1px 9px",
              letterSpacing: "0.05em",
            }}
          >
            {year}
          </span>
        ) : null}
        <span
          style={{
            backgroundColor: P5_COLORS.ink,
            color: P5_COLORS.yellow,
            fontFamily: P5_FONTS.mono,
            fontWeight: 900,
            fontSize: 18,
            padding: "2px 10px",
            letterSpacing: "0.04em",
          }}
        >
          {timeOfDay}
        </span>
        {eyebrow ? (
          <span
            style={{
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 18,
              letterSpacing: "0.05em",
            }}
          >
            {eyebrow}
          </span>
        ) : null}
      </div>
    </div>
  );
};

/**
 * Procedural Persona 5 Phantom Thief Racing Mask / Cyber-Visor Avatar:
 * Generates 8 distinct sharp comic-ink silhouettes when no custom `avatarSrc` is supplied.
 */
export const P5PhantomEmblem: React.FC<{
  seed: string;
  slot: number;
  division: "AI" | "HUMAN" | "TAS";
  accentColor?: string;
  avatarSrc?: string;
  size?: number;
  eyeGleamProgress?: number;
}> = ({
  seed,
  slot,
  division,
  accentColor = P5_COLORS.crimsonBright,
  avatarSrc,
  size = 180,
  eyeGleamProgress = 1,
}) => {
  const archetypeIdx = (Math.max(1, slot) - 1 + hashChar(seed, 0)) % 8;
  const eyeColor =
    division === "HUMAN"
      ? P5_COLORS.yellow
      : division === "TAS"
        ? P5_COLORS.cyan
        : P5_COLORS.crimsonBright;

  if (avatarSrc) {
    return (
      <div
        style={{
          width: size,
          height: size,
          position: "relative",
          backgroundColor: P5_COLORS.ink,
          border: `4.5px solid ${P5_COLORS.paper}`,
          clipPath: "polygon(8% 0, 100% 5%, 92% 100%, 0 94%)",
          overflow: "hidden",
          boxShadow: `7px 7px 0 ${accentColor}`,
          flexShrink: 0,
        }}
      >
        <Img
          src={resolveAssetSrc(avatarSrc)}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "cover",
            filter: "contrast(1.35) saturate(1.15)",
          }}
        />
      </div>
    );
  }

  const maskPaths = [
    "M14,52 L34,26 L50,40 L66,26 L86,52 L76,72 L58,63 L50,74 L42,63 L24,72 Z",
    "M18,34 L50,16 L82,34 L86,66 L66,84 L34,84 L14,66 Z",
    "M20,16 L38,36 L62,36 L80,16 L84,60 L50,86 L16,60 Z",
    "M16,24 L36,34 L50,28 L64,34 L84,24 L82,64 L50,82 L18,64 Z",
    "M16,44 L50,18 L84,44 L66,62 L50,90 L34,62 Z",
    "M20,28 L80,28 L86,54 L72,82 L60,72 L50,84 L40,72 L28,82 L14,54 Z",
    "M12,42 L34,24 L66,24 L88,42 L80,74 L20,74 Z",
    "M14,30 L42,20 L50,34 L58,20 L86,30 L78,76 L58,66 L50,84 L42,66 L22,76 Z",
  ];

  const gleamWidth = interpolate(eyeGleamProgress, [0, 1], [0, 44], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <div
      style={{
        width: size,
        height: size,
        position: "relative",
        backgroundColor: P5_COLORS.ink,
        border: `4.5px solid ${P5_COLORS.paper}`,
        clipPath: "polygon(8% 0, 100% 6%, 92% 100%, 0 94%)",
        boxShadow: `7px 7px 0 ${accentColor}`,
        flexShrink: 0,
        overflow: "hidden",
      }}
    >
      <svg viewBox="0 0 100 100" width="100%" height="100%">
        <polygon points="-10,72 110,18 110,48 -10,96" fill={accentColor} opacity="0.88" />
        <polygon points="-10,20 45,0 25,100 -10,100" fill={P5_COLORS.paper} opacity="0.10" />
        <path
          d={maskPaths[archetypeIdx]}
          fill={P5_COLORS.ink}
          transform="translate(4, 5)"
        />
        <path
          d={maskPaths[archetypeIdx]}
          fill={P5_COLORS.paper}
          stroke={P5_COLORS.ink}
          strokeWidth="4.5"
          strokeLinejoin="miter"
        />
        <polygon points="24,48 44,53 41,60 22,55" fill={P5_COLORS.ink} />
        <polygon points="76,48 56,53 59,60 78,55" fill={P5_COLORS.ink} />
        <polygon points="27,50 42,54 40,58 25,54" fill={eyeColor} />
        <polygon points="73,50 58,54 60,58 75,54" fill={eyeColor} />
        {gleamWidth > 2 && (
          <g transform="translate(65, 53) rotate(-14)">
            <polygon
              points={`${-gleamWidth},0 0,-3.2 ${gleamWidth},0 0,3.2`}
              fill={P5_COLORS.yellow}
            />
            <polygon
              points={`0,${-gleamWidth * 0.45} 2.4,0 0,${gleamWidth * 0.45} -2.4,0`}
              fill={P5_COLORS.paper}
            />
          </g>
        )}
      </svg>
    </div>
  );
};

/**
 * Persona 5 Diagonal Sawtooth Slash Transition Overlay:
 * Slashes across the entire frame at the end/start of an act with a 2-frame impact invert flash.
 */
export const P5SlashWipeOverlay: React.FC<{
  triggerFrames: number[];
  durationFrames?: number;
}> = ({ triggerFrames, durationFrames = 14 }) => {
  const frame = useCurrentFrame();

  for (const trig of triggerFrames) {
    const local = frame - (trig - Math.floor(durationFrames / 2));
    if (local >= 0 && local <= durationFrames) {
      const p = local / durationFrames;
      const isFlashFrame = local === Math.floor(durationFrames / 2);

      const center = interpolate(p, [0, 1], [-45, 145]);
      const halfSpan = interpolate(
        p,
        [0, 0.45, 0.55, 1],
        [4, 62, 62, 4],
        { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
      );
      const a1 = center - halfSpan;
      const a2 = center + halfSpan;

      return (
        <AbsoluteFill style={{ zIndex: 120, pointerEvents: "none" }}>
          {isFlashFrame && (
            <AbsoluteFill
              style={{
                backgroundColor: P5_COLORS.paper,
                mixBlendMode: "difference",
              }}
            />
          )}
          <div
            style={{
              position: "absolute",
              inset: "-12%",
              backgroundColor: P5_COLORS.ink,
              clipPath: `polygon(${a1 - 14}% 0%, ${a2 - 6}% 0%, ${a2 + 14}% 100%, ${a1 + 6}% 100%)`,
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: "-12%",
              backgroundColor: P5_COLORS.crimsonBright,
              clipPath: `polygon(${a1 - 6}% 0%, ${a2 - 14}% 0%, ${a2 + 6}% 100%, ${a1 + 14}% 100%)`,
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: "-12%",
              backgroundColor: P5_COLORS.paper,
              clipPath: `polygon(${center - 2}% 0%, ${center + 1.5}% 0%, ${center + 18}% 100%, ${center + 14.5}% 100%)`,
            }}
          />
        </AbsoluteFill>
      );
    }
  }

  return null;
};
