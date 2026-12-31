import React from "react";
import {
  AbsoluteFill,
  Img,
  interpolate,
  useCurrentFrame,
} from "remotion";
import { BrandMark } from "../components/BrandMark";
import { parseP5DateStamp, resolveAssetSrc } from "../p5/P5Primitives";
import { P5TournamentProgressNode } from "../p5/tournament-types";
import { P5EventInfo } from "../p5/types";
import { COLORS, FONTS } from "../theme";

export const ARENA_SHADOWS = {
  card: "0 18px 40px -22px rgba(5, 9, 20, 0.16), 0 2px 8px rgba(5, 9, 20, 0.05)",
  obsidian: "0 24px 52px -24px rgba(5, 9, 20, 0.48)",
  cobalt: "0 14px 32px -12px rgba(0, 68, 255, 0.36)",
} as const;

export interface ArenaTierVisual {
  id: "challenger" | "diamond" | "platinum" | "gold" | "silver" | "bronze";
  /** Official hex from `arena/portal/i18n.js` `TIERS` */
  officialHex: string;
  accent: string;
  bg: string;
  border: string;
  fg: string;
  dot: string;
  glow: string;
  shadow?: string;
  defaultLabelZh: string;
}

const ARENA_TIER_VISUALS: Record<ArenaTierVisual["id"], ArenaTierVisual> = {
  challenger: {
    id: "challenger",
    officialHex: "#f59e0b",
    accent: "#F59E0B",
    bg: "linear-gradient(135deg, #F59E0B 0%, #D97706 58%, #EA580C 100%)",
    border: "#B45309",
    fg: "#FFFFFF",
    dot: "#FEF3C7",
    glow: "rgba(245, 158, 11, 0.24)",
    shadow: "0 4px 12px rgba(245, 158, 11, 0.30)",
    defaultLabelZh: "王者",
  },
  diamond: {
    id: "diamond",
    officialHex: "#38bdf8",
    accent: "#38BDF8",
    bg: "rgba(56, 189, 248, 0.20)",
    border: "#0284C7",
    fg: "#0369A1",
    dot: "#0284C7",
    glow: "rgba(56, 189, 248, 0.22)",
    defaultLabelZh: "钻石",
  },
  platinum: {
    id: "platinum",
    officialHex: "#2dd4bf",
    accent: "#2DD4BF",
    bg: "rgba(45, 212, 191, 0.20)",
    border: "#0D9488",
    fg: "#0F766E",
    dot: "#0D9488",
    glow: "rgba(45, 212, 191, 0.22)",
    defaultLabelZh: "铂金",
  },
  gold: {
    id: "gold",
    officialHex: "#eab308",
    accent: "#EAB308",
    bg: "rgba(234, 179, 8, 0.22)",
    border: "#CA8A04",
    fg: "#854D0E",
    dot: "#CA8A04",
    glow: "rgba(234, 179, 8, 0.20)",
    defaultLabelZh: "黄金",
  },
  silver: {
    id: "silver",
    officialHex: "#94a3b8",
    accent: "#94A3B8",
    bg: "rgba(148, 163, 184, 0.26)",
    border: "#64748B",
    fg: "#334155",
    dot: "#64748B",
    glow: "rgba(148, 163, 184, 0.22)",
    defaultLabelZh: "白银",
  },
  bronze: {
    id: "bronze",
    officialHex: "#b45309",
    accent: "#B45309",
    bg: "rgba(180, 83, 9, 0.18)",
    border: "#B45309",
    fg: "#7C2D12",
    dot: "#B45309",
    glow: "rgba(180, 83, 9, 0.18)",
    defaultLabelZh: "青铜",
  },
};

/**
 * Resolve official Arena 6-tier color palette (`arena/portal/i18n.js` `TIERS`)
 * from either `tier` ID or localized `tierLabel`.
 */
export function resolveArenaTierVisual(
  tier?: string,
  tierLabel?: string
): ArenaTierVisual {
  const rawId = String(tier ?? "").trim().toLowerCase();
  if (rawId in ARENA_TIER_VISUALS) {
    return ARENA_TIER_VISUALS[rawId as ArenaTierVisual["id"]];
  }
  const label = String(tierLabel ?? "").trim().toLowerCase();
  if (label.includes("王者") || label.includes("challenger") || label.includes("챌린저")) {
    return ARENA_TIER_VISUALS.challenger;
  }
  if (label.includes("钻石") || label.includes("diamond") || label.includes("다이아")) {
    return ARENA_TIER_VISUALS.diamond;
  }
  if (label.includes("铂金") || label.includes("platinum") || label.includes("플래티넘")) {
    return ARENA_TIER_VISUALS.platinum;
  }
  if (label.includes("黄金") || label.includes("gold") || label.includes("골드")) {
    return ARENA_TIER_VISUALS.gold;
  }
  if (label.includes("青铜") || label.includes("bronze") || label.includes("브론즈")) {
    return ARENA_TIER_VISUALS.bronze;
  }
  return ARENA_TIER_VISUALS.silver;
}

/**
 * Colored Official Arena Tier Badge (`王者` / `钻石` / `铂金` / `黄金` / `白银` / `青铜`).
 */
export const ArenaTierPill: React.FC<{
  tier?: string;
  tierLabel?: string;
  fontSize?: number;
}> = ({ tier, tierLabel, fontSize = 18 }) => {
  const vis = resolveArenaTierVisual(tier, tierLabel);
  const text = String(tierLabel || vis.defaultLabelZh).trim();
  if (!text) return null;

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 7,
        background: vis.bg,
        border: `1.5px solid ${vis.border}`,
        color: vis.fg,
        boxShadow: vis.shadow || "none",
        padding: "4px 13px",
        borderRadius: 999,
        fontFamily: FONTS.sans,
        fontWeight: 900,
        fontSize,
        lineHeight: 1.1,
        letterSpacing: "0.02em",
        flexShrink: 0,
      }}
    >
      <span
        style={{
          width: Math.max(7, Math.round(fontSize * 0.44)),
          height: Math.max(7, Math.round(fontSize * 0.44)),
          borderRadius: vis.id === "challenger" ? 2 : "50%",
          transform: vis.id === "challenger" ? "rotate(45deg)" : "none",
          backgroundColor: vis.dot,
          flexShrink: 0,
        }}
      />
      {text}
    </span>
  );
};

/**
 * Normalize official website URLs so the explicit `https://` scheme prefix is always preserved.
 */
export function ensureHttpsUrl(raw?: string): string {
  const clean = String(raw ?? "").trim();
  if (!clean) return "";
  return /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
}

/**
 * Official ReKart Arena "APEX Sunlit Ceramic Motorsport" Background Canvas.
 * Matches `#glStage` diagonal Cobalt/Sky/Vermilion lightfield ribbons + `.hero-stage`
 * (`#f6f8fc -> #ffffff`) and `.band-obsidian` (`#050914`) from `arena/portal/styles.css` & `app.js`.
 */
export const ArenaStudioBackground: React.FC<{
  variant?: "ceramic" | "obsidian";
}> = ({ variant = "ceramic" }) => {
  const frame = useCurrentFrame();
  const isDark = variant === "obsidian";
  const gridShift = (frame * 0.45) % 64;
  const ribbonDrift = Math.sin(frame * 0.025) * 28;

  return (
    <AbsoluteFill
      style={{
        background: isDark
          ? `radial-gradient(960px circle at 76% 24%, rgba(0, 68, 255, 0.22), transparent 64%), radial-gradient(680px circle at 18% 82%, rgba(255, 38, 18, 0.12), transparent 65%), ${COLORS.obsidian}`
          : `radial-gradient(ellipse 78% 62% at 84% 16%, rgba(0, 68, 255, 0.12), transparent 65%), radial-gradient(ellipse 58% 48% at 14% 88%, rgba(0, 196, 122, 0.08), transparent 65%), linear-gradient(180deg, #eff4fc 0%, ${COLORS.studio} 45%, ${COLORS.ceramic} 92%)`,
        overflow: "hidden",
      }}
    >
      {/* Portal `#glStage`-inspired diagonal aerodynamic lightfield ribbons */}
      {!isDark ? (
        <svg
          viewBox="0 0 1920 1080"
          width="100%"
          height="100%"
          style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
        >
          <defs>
            <linearGradient id="arena-ribbon-cobalt" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#0044FF" stopOpacity="0.09" />
              <stop offset="55%" stopColor="#38BDF8" stopOpacity="0.07" />
              <stop offset="100%" stopColor="#0044FF" stopOpacity="0.0" />
            </linearGradient>
            <linearGradient id="arena-ribbon-vermilion" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0%" stopColor="#FF2612" stopOpacity="0.06" />
              <stop offset="65%" stopColor="#0044FF" stopOpacity="0.04" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.0" />
            </linearGradient>
          </defs>
          <polygon
            points={`${-120 + ribbonDrift},210 ${1060 + ribbonDrift},-80 ${1360 + ribbonDrift},-80 ${180 + ribbonDrift},360`}
            fill="url(#arena-ribbon-cobalt)"
          />
          <polygon
            points={`${640 - ribbonDrift},1140 ${1980 - ribbonDrift},320 ${2120 - ribbonDrift},520 ${860 - ribbonDrift},1140`}
            fill="url(#arena-ribbon-vermilion)"
          />
        </svg>
      ) : null}

      {/* Dual-scale 64px / 16px architectural telemetry grid */}
      <svg
        width="100%"
        height="100%"
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      >
        <defs>
          <pattern
            id={`arena-grid-${variant}`}
            x={gridShift}
            y={0}
            width="64"
            height="64"
            patternUnits="userSpaceOnUse"
          >
            <path
              d="M 64 0 L 0 0 0 64"
              fill="none"
              stroke={
                isDark
                  ? "rgba(255, 255, 255, 0.055)"
                  : "rgba(5, 9, 20, 0.055)"
              }
              strokeWidth="1"
            />
            <path
              d="M 32 0 L 32 64 M 0 32 L 64 32"
              fill="none"
              stroke={
                isDark
                  ? "rgba(255, 255, 255, 0.022)"
                  : "rgba(5, 9, 20, 0.024)"
              }
              strokeWidth="1"
            />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#arena-grid-${variant})`} />
      </svg>

      {/* Top Scroll Progress / Racing Laser Bar (`.scroll-laser` in `styles.css`) */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 8,
          background: `linear-gradient(90deg, ${COLORS.cobalt} 0%, ${COLORS.cobalt} 76%, ${COLORS.vermilion} 100%)`,
          zIndex: 95,
        }}
      />
    </AbsoluteFill>
  );
};

/**
 * Signature skewed Vermilion square title accent (`.hero-title-line::after` in `styles.css`).
 */
export const ArenaVermilionDot: React.FC<{ size?: number }> = ({ size = 18 }) => (
  <span
    style={{
      display: "inline-block",
      width: size,
      height: size,
      marginLeft: Math.round(size * 0.75),
      backgroundColor: COLORS.vermilion,
      transform: "skewX(-14deg)",
      verticalAlign: "baseline",
    }}
  />
);

export const ArenaBrandText: React.FC<{
  brandName?: string;
  dark?: boolean;
  fontSize?: number;
  bilingualFontSize?: number;
}> = ({ brandName, dark = false, fontSize = 30, bilingualFontSize }) => {
  const rawBrand = String(brandName || "").trim();
  const isDefaultEn = !rawBrand || /^REKART\s+ARENA$/i.test(rawBrand);
  const sepIdx = rawBrand.indexOf(" · ");
  const accentColor = dark ? "#63A4FF" : COLORS.cobalt;
  const resolvedSize = isDefaultEn
    ? fontSize
    : bilingualFontSize ?? Math.round(fontSize * 0.84);

  return (
    <span
      style={{
        fontFamily: FONTS.sans,
        fontWeight: 900,
        fontSize: resolvedSize,
        letterSpacing: isDefaultEn ? "-0.03em" : "-0.01em",
        color: dark ? "#FFFFFF" : COLORS.ink,
        whiteSpace: "nowrap",
      }}
    >
      {isDefaultEn ? (
        <>
          ReKart <span style={{ color: accentColor }}>Arena</span>
        </>
      ) : sepIdx > 0 ? (
        <>
          <span style={{ color: accentColor }}>{rawBrand.slice(0, sepIdx)}</span>
          {" · "}
          {rawBrand.slice(sepIdx + 3)}
        </>
      ) : (
        rawBrand
      )}
    </span>
  );
};

/**
 * Official ReKart Arena Glass Topbar (`y = 8..90`), matching `.topbar` & `.segmented`
 * on `https://arena.rekart.racing`. Preserves full `https://` prefix on top-right URL.
 */
export const ArenaTopbar: React.FC<{
  event: Pick<P5EventInfo, "siteUrl"> & Partial<P5EventInfo>;
  stageBadge?: string;
  subBadge?: string;
  progressNodes?: P5TournamentProgressNode[];
  dark?: boolean;
  hideDateChip?: boolean;
}> = ({
  event,
  stageBadge,
  subBadge,
  progressNodes = [],
  dark = false,
  hideDateChip = false,
}) => {
  const { year, month, day } = parseP5DateStamp(event.dateStamp || "01/01");
  const fullSiteUrl = ensureHttpsUrl(
    event.siteUrl !== undefined ? event.siteUrl : "https://arena.rekart.racing"
  );

  return (
    <div
      style={{
        position: "absolute",
        top: 8,
        left: 0,
        right: 0,
        height: 82,
        padding: "0 52px",
        backgroundColor: dark
          ? "rgba(5, 9, 20, 0.90)"
          : "rgba(255, 255, 255, 0.92)",
        borderBottom: `1px solid ${
          dark ? COLORS.ruleDarkStrong : COLORS.ruleStrong
        }`,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        zIndex: 90,
      }}
    >
      {/* Left: BrandMark + Brand Name + Optional Date Chip + Active Stage */}
      <div style={{ display: "flex", alignItems: "center", gap: 16, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
          <BrandMark size={40} />
          <ArenaBrandText
            brandName={event.brandName}
            dark={dark}
            fontSize={30}
            bilingualFontSize={25}
          />
        </div>

        <div
          style={{
            width: 1,
            height: 28,
            flexShrink: 0,
            backgroundColor: dark ? COLORS.ruleDarkStrong : COLORS.ruleStrong,
          }}
        />

        {/* Prominent Match Date Chip (date only; hidden on evergreen reusable scenes) */}
        {!hideDateChip ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              backgroundColor: dark ? COLORS.obsidian3 : COLORS.obsidian,
              color: "#FFFFFF",
              borderLeft: `4px solid ${COLORS.cobalt}`,
              padding: "6px 16px",
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 20,
              letterSpacing: "0.02em",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            <span style={{ color: COLORS.sky }}>
              {year ? `${year}/` : ""}
              {month}/{day}
            </span>
          </div>
        ) : null}

        {stageBadge ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              backgroundColor: COLORS.cobaltSoft,
              border: `1.5px solid ${COLORS.cobaltBorder}`,
              color: dark ? "#93C5FD" : COLORS.cobalt,
              padding: "6px 16px",
              fontFamily: FONTS.sans,
              fontWeight: 800,
              fontSize: 20,
              whiteSpace: "nowrap",
              flexShrink: 0,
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
            {stageBadge}
          </div>
        ) : null}

        {subBadge ? (
          <span
            style={{
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 18,
              color: dark ? "#94A3B8" : COLORS.inkMuted,
              padding: "5px 12px",
              borderRadius: 999,
              backgroundColor: dark ? "rgba(255,255,255,0.06)" : COLORS.studio,
              border: `1px solid ${dark ? COLORS.ruleDark : COLORS.ruleStrong}`,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {subBadge}
          </span>
        ) : null}
      </div>

      {/* Right: Portal `.segmented` Rounded Progress Chain OR Full `https://` Official URL */}
      {progressNodes.length > 0 ? (
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: 5,
            borderRadius: 999,
            backgroundColor: dark ? COLORS.obsidian2 : COLORS.ceramicSubtle,
            border: `1px solid ${dark ? COLORS.ruleDarkStrong : COLORS.ruleStrong}`,
            flexShrink: 0,
          }}
        >
          {progressNodes.map((node) => {
            const isActive = node.status === "active";
            const isDone = node.status === "done";
            return (
              <div
                key={node.id}
                style={{
                  padding: "6px 16px",
                  borderRadius: 999,
                  fontFamily: FONTS.sans,
                  fontWeight: 800,
                  fontSize: 18,
                  whiteSpace: "nowrap",
                  backgroundColor: isActive
                    ? COLORS.cobalt
                    : isDone
                      ? COLORS.emeraldSoft
                      : "transparent",
                  color: isActive
                    ? "#FFFFFF"
                    : isDone
                      ? dark
                        ? "#6EE7B7"
                        : COLORS.emeraldInk
                      : dark
                        ? "#94A3B8"
                        : COLORS.inkMuted,
                  border: isDone
                    ? `1px solid ${COLORS.emeraldBorder}`
                    : "1px solid transparent",
                  boxShadow: isActive
                    ? "0 4px 12px rgba(0, 68, 255, 0.28)"
                    : "none",
                }}
              >
                {isDone ? "✓ " : isActive ? "● " : ""}
                {node.shortLabel}
              </div>
            );
          })}
        </div>
      ) : fullSiteUrl ? (
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 10,
            fontFamily: FONTS.mono,
            fontWeight: 800,
            fontSize: 20,
            color: dark ? "#E2E8F0" : COLORS.cobalt,
            backgroundColor: dark ? "rgba(0,68,255,0.18)" : COLORS.cobaltSoft,
            border: `1.5px solid ${COLORS.cobaltBorder}`,
            padding: "7px 20px",
            borderRadius: 999,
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
          {fullSiteUrl}
        </div>
      ) : null}
    </div>
  );
};

/**
 * Architectural AI / Driver Telemetry Avatar Chip (fallback when 3D rig image is absent).
 */
export const ArenaDriverBadge: React.FC<{
  seed: string;
  slot: number;
  division?: "AI" | "HUMAN" | "TAS";
  accentColor?: string;
  avatarSrc?: string;
  size?: number;
}> = ({
  seed,
  slot,
  division = "AI",
  accentColor = COLORS.cobalt,
  avatarSrc,
  size = 96,
}) => {
  if (avatarSrc) {
    return (
      <div
        style={{
          width: size,
          height: size,
          backgroundColor: COLORS.obsidian,
          border: `1.5px solid ${COLORS.ruleStrong}`,
          borderTop: `4px solid ${accentColor}`,
          overflow: "hidden",
          flexShrink: 0,
        }}
      >
        <Img
          src={resolveAssetSrc(avatarSrc)}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      </div>
    );
  }

  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const ringColor =
    division === "HUMAN"
      ? COLORS.vermilion
      : division === "TAS"
        ? COLORS.amber
        : accentColor;

  return (
    <div
      style={{
        width: size,
        height: size,
        backgroundColor: COLORS.obsidian,
        border: `1px solid ${COLORS.ruleStrong}`,
        borderTop: `4px solid ${ringColor}`,
        position: "relative",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        overflow: "hidden",
      }}
    >
      <svg viewBox="0 0 100 100" width="100%" height="100%">
        <circle
          cx="50"
          cy="50"
          r="36"
          fill="none"
          stroke={ringColor}
          strokeWidth="2.5"
          strokeDasharray={hash % 2 === 0 ? "18 8 42 8" : "28 10"}
          opacity="0.55"
        />
        <circle
          cx="50"
          cy="50"
          r="24"
          fill="rgba(0, 68, 255, 0.14)"
          stroke="rgba(255, 255, 255, 0.22)"
          strokeWidth="1.8"
        />
        <path
          d="M28,50 L40,38 L60,38 L72,50 L60,62 L40,62 Z"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="3.2"
        />
        <line x1="14" y1="50" x2="26" y2="50" stroke={ringColor} strokeWidth="3" />
        <line x1="74" y1="50" x2="86" y2="50" stroke={ringColor} strokeWidth="3" />
      </svg>
      <span
        style={{
          position: "absolute",
          fontFamily: FONTS.mono,
          fontWeight: 900,
          fontSize: Math.max(15, Math.round(size * 0.24)),
          color: "#FFFFFF",
          letterSpacing: "-0.02em",
        }}
      >
        P{slot}
      </span>
    </div>
  );
};

/**
 * Clean Optical Cobalt-to-Ceramic Shutter Sweep Transition between chapters/acts.
 */
export const ArenaLaserWipeOverlay: React.FC<{
  triggerFrames: number[];
  durationFrames?: number;
}> = ({ triggerFrames, durationFrames = 14 }) => {
  const frame = useCurrentFrame();

  for (const trig of triggerFrames) {
    const local = frame - (trig - Math.floor(durationFrames / 2));
    if (local >= 0 && local <= durationFrames) {
      const p = local / durationFrames;
      const lead = interpolate(p, [0, 1], [-20, 130]);
      const tail = interpolate(p, [0, 1], [-58, 102]);
      return (
        <AbsoluteFill style={{ zIndex: 130, pointerEvents: "none" }}>
          <div
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: COLORS.obsidian,
              clipPath: `polygon(${tail}% 0%, ${lead}% 0%, ${lead - 8}% 100%, ${tail - 8}% 100%)`,
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: COLORS.cobalt,
              clipPath: `polygon(${lead - 5}% 0%, ${lead}% 0%, ${lead - 8}% 100%, ${lead - 13}% 100%)`,
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: COLORS.vermilion,
              clipPath: `polygon(${lead - 1.4}% 0%, ${lead + 0.8}% 0%, ${lead - 7.2}% 100%, ${lead - 9.4}% 100%)`,
            }}
          />
        </AbsoluteFill>
      );
    }
  }
  return null;
};
