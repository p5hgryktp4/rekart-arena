import React from "react";
import {
  AbsoluteFill,
  Img,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { parseP5DateStamp, resolveAssetSrc } from "../p5/P5Primitives";
import {
  P5TournamentGroupSummary,
  P5TournamentMatchScheduleItem,
  P5TournamentProgressNode,
  P5TournamentTierCountItem,
  P5TournamentTopSeedItem,
} from "../p5/tournament-types";
import {
  P5EventInfo,
  P5FormatInfo,
  P5RacerItem,
  P5TrackInfo,
} from "../p5/types";
import { COLORS, FONTS, SPRING_POP, SPRING_SMOOTH, SPRING_SNAPPY } from "../theme";
import {
  ARENA_SHADOWS,
  ArenaDriverBadge,
  ArenaStudioBackground,
  ArenaTierPill,
  ArenaTopbar,
  ArenaVermilionDot,
  ensureHttpsUrl,
  resolveArenaTierVisual,
} from "./ArenaPrimitives";

/**
 * Act 1 (Official Arena Portal Style): Bold, Spectator-First Hero & Target Track Map.
 *
 * Strictly zero meaningless technical/marketing filler: fills the 1920x1080 canvas
 * cleanly by scaling up ONLY essential spectator information (Round/Stage, huge Event
 * Title, Official Website URL with `https://`, Match Date & Broadcast Time, Contender
 * Scale & Laps, and Target Track Name + full-bleed 2D Track Map).
 */
export const ArenaAct1CallingCard: React.FC<{
  event: P5EventInfo;
  track: P5TrackInfo;
  totalEntrants?: number;
  totalMatches?: number;
  selfPlayCars?: number;
  progressNodes?: P5TournamentProgressNode[];
}> = ({
  event,
  track,
  totalEntrants = 8,
  totalMatches = 1,
  selfPlayCars,
  progressNodes,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const leftIn = spring({
    frame,
    fps,
    config: SPRING_SNAPPY,
  });
  const bottomIn = spring({
    frame: frame - Math.round(fps * 0.12),
    fps,
    config: SPRING_SNAPPY,
  });
  const rightIn = spring({
    frame: frame - Math.round(fps * 0.08),
    fps,
    config: SPRING_SMOOTH,
  });

  const siteUrl = ensureHttpsUrl(
    event.siteUrl !== undefined ? event.siteUrl : "https://arena.rekart.racing"
  );
  const minimapSrc = track.minimapSrc || `minimaps/arena/${track.id}.svg`;
  const starsCount = Math.max(1, Math.min(6, Math.round(track.difficulty || 3)));
  const { year, month, day } = parseP5DateStamp(event.dateStamp);
  const titleVisualEms = Array.from(String(event.title || "")).reduce(
    (sum, ch) => sum + (/[\x20-\x7E]/.test(ch) ? 0.58 : 1),
    0
  );

  const matchFormatSub =
    totalEntrants === 1
      ? selfPlayCars && selfPlayCars > 1
        ? `${selfPlayCars} 车克隆自博弈 · ${track.laps} 圈`
        : totalMatches > 1
          ? `共 ${totalMatches} 局赛道实测 · ${track.laps} 圈`
          : `单人守擂实测 · ${track.laps} 圈`
      : totalMatches > 1
        ? `共 ${totalMatches} 局淘汰决胜 · ${track.laps} 圈`
        : `单局决胜 · ${track.laps} 圈`;

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={event.roundLabel}
        progressNodes={progressNodes}
      />

      {/* Left Column (`x = 56..1036`, `width = 980`, `y = 116..1038`): Monumental Essential Match Info */}
      <div
        style={{
          position: "absolute",
          left: 56,
          top: 116,
          width: 980,
          bottom: 42,
          display: "flex",
          flexDirection: "column",
          gap: 24,
          zIndex: 35,
        }}
      >
        {/* Top Hero Masthead Card (`flex: 1`) */}
        <div
          style={{
            flex: 1,
            backgroundColor: "rgba(255, 255, 255, 0.92)",
            border: `1.5px solid ${COLORS.ruleStrong}`,
            borderTop: `6px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: "42px 48px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            opacity: interpolate(leftIn, [0, 1], [0, 1]),
            transform: `translateY(${interpolate(leftIn, [0, 1], [24, 0]).toFixed(1)}px)`,
          }}
        >
          <div>
            {/* Round / Stage Pill */}
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 12,
                padding: "10px 24px",
                backgroundColor: COLORS.cobaltSoft,
                border: `1.5px solid ${COLORS.cobaltBorder}`,
                color: COLORS.cobalt,
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 28,
                letterSpacing: "0.02em",
              }}
            >
              <span
                style={{
                  width: 11,
                  height: 11,
                  borderRadius: "50%",
                  backgroundColor: COLORS.vermilion,
                }}
              />
              {event.roundLabel}
            </div>

            {/* Monumental Event Title */}
            <div
              style={{
                marginTop: 34,
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 162,
                ...(titleVisualEms > 5.4 ? { fontSize: 132 } : {}),
                lineHeight: 1.02,
                letterSpacing: "-0.04em",
                color: COLORS.ink,
              }}
            >
              {event.title}
              <ArenaVermilionDot size={28} />
            </div>
          </div>

          {/* Prominent Official Website Console Bar */}
          {siteUrl ? (
            <div
              style={{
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
                  padding: "18px 28px",
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 26,
                  letterSpacing: "0.02em",
                }}
              >
                赛事官网
              </div>

              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  backgroundColor: COLORS.obsidian,
                  padding: "18px 32px",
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
              </div>
            </div>
          ) : null}
        </div>

        {/* Bottom Essential Schedule & Scale Row (`height = 296px`) */}
        <div
          style={{
            height: 296,
            display: "grid",
            gridTemplateColumns: "1.08fr 0.92fr",
            gap: 24,
            opacity: interpolate(bottomIn, [0, 1], [0, 1]),
            transform: `translateY(${interpolate(bottomIn, [0, 1], [22, 0]).toFixed(1)}px)`,
          }}
        >
          {/* Match Date & Broadcast Time Block */}
          <div
            style={{
              backgroundColor: COLORS.obsidian,
              borderTop: `6px solid ${COLORS.cobalt}`,
              boxShadow: ARENA_SHADOWS.obsidian,
              padding: "28px 36px",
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
              }}
            >
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 800,
                  fontSize: 24,
                  color: "#93C5FD",
                }}
              >
                {year ? `${year} · 比赛时间` : "比赛时间"}
              </span>

              <span
                style={{
                  backgroundColor: COLORS.cobalt,
                  color: "#FFFFFF",
                  padding: "6px 18px",
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 26,
                  letterSpacing: "0.06em",
                }}
              >
                {event.dayOfWeek}
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 108,
                  lineHeight: 0.92,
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
                  lineHeight: 0.92,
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
                  fontSize: 112,
                  lineHeight: 0.92,
                  letterSpacing: "-0.04em",
                  color: "#FFFFFF",
                }}
              >
                {day}
              </span>
            </div>

            <div
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 30,
                color: "#E2E8F0",
                letterSpacing: "0.03em",
              }}
            >
              {event.timeOfDay}
            </div>
          </div>

          {/* Contender Scale & Laps Block */}
          <div
            style={{
              backgroundColor: COLORS.ceramic,
              border: `1.5px solid ${COLORS.ruleStrong}`,
              borderTop: `6px solid ${COLORS.emerald}`,
              boxShadow: ARENA_SHADOWS.card,
              padding: "28px 36px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 800,
                fontSize: 24,
                color: COLORS.emeraldInk,
              }}
            >
              参赛规模
            </div>

            <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 108,
                  lineHeight: 0.92,
                  letterSpacing: "-0.04em",
                  color: COLORS.ink,
                }}
              >
                {totalEntrants}
              </span>
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 40,
                  color: COLORS.ink,
                }}
              >
                名选手
              </span>
            </div>

            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 800,
                fontSize: 28,
                color: COLORS.inkBody,
              }}
            >
              {matchFormatSub}
            </div>
          </div>
        </div>
      </div>

      {/* Right Column (`x = 1068..1864`, `width = 796`, `y = 116..1038`): Large Track Title + Full-Height 2D Map */}
      <div
        style={{
          position: "absolute",
          right: 56,
          top: 116,
          width: 796,
          bottom: 42,
          backgroundColor: COLORS.obsidian,
          border: "1px solid rgba(5, 9, 20, 0.32)",
          borderTop: `6px solid ${COLORS.cobalt}`,
          boxShadow: ARENA_SHADOWS.obsidian,
          display: "flex",
          flexDirection: "column",
          zIndex: 34,
          opacity: interpolate(rightIn, [0, 1], [0, 1]),
          transform: `translateX(${interpolate(rightIn, [0, 1], [64, 0]).toFixed(1)}px)`,
        }}
      >
        {/* Clean Large Track Header */}
        <div
          style={{
            padding: "28px 34px 24px",
            backgroundColor: COLORS.obsidian2,
            borderBottom: `1px solid ${COLORS.ruleDarkStrong}`,
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: 20,
          }}
        >
          <div>
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 800,
                fontSize: 22,
                color: "#93C5FD",
                marginBottom: 8,
              }}
            >
              比赛赛道
            </div>
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 58,
                lineHeight: 1.06,
                color: "#FFFFFF",
              }}
            >
              {track.name}
            </div>
            {track.subName ? (
              <div
                style={{
                  marginTop: 8,
                  fontFamily: FONTS.mono,
                  fontWeight: 700,
                  fontSize: 19,
                  letterSpacing: "0.06em",
                  color: "#94A3B8",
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
              gap: 10,
              flexShrink: 0,
            }}
          >
            <span
              style={{
                backgroundColor: COLORS.cobalt,
                color: "#FFFFFF",
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 28,
                padding: "8px 22px",
              }}
            >
              {track.laps} 圈
            </span>
            <span
              style={{
                color: COLORS.amber,
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 26,
                letterSpacing: "0.08em",
              }}
            >
              {"★".repeat(starsCount)}
            </span>
          </div>
        </div>

        {/* Full-Height Pure-Vector 2D Top-Down Track Map */}
        <div
          style={{
            flex: 1,
            position: "relative",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 28,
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
    </AbsoluteFill>
  );
};

/**
 * Act 2 (Official Arena Portal Style): Bold, High-Legibility 2x2 Rule Cards
 * + Full-Height Left Intro Slab with Neat 2-Char-Per-Row "赛制 / 法则" & Fluent Chinese Prose.
 */
export const ArenaAct2FormatRules: React.FC<{
  format: P5FormatInfo;
  event: P5EventInfo;
  progressNodes?: P5TournamentProgressNode[];
}> = ({ format, event, progressNodes }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const introIn = spring({
    frame,
    fps,
    config: SPRING_SNAPPY,
  });

  const cleanHeading = String(format.heading || "赛制法则").trim();
  const isFourCjk =
    Array.from(cleanHeading).length === 4 && !/^[\x20-\x7E]+$/.test(cleanHeading);
  const headingChars = Array.from(cleanHeading);
  const leadSummary = String(
    format.leadSummary ||
      "所有参赛选手在统一物理环境中同场竞速，全程以完赛成绩公开裁决名次。"
  ).trim();

  const ruleThemes = [
    {
      accent: COLORS.cobalt,
      pillBg: COLORS.cobaltSoft,
      pillBorder: COLORS.cobaltBorder,
      pillFg: COLORS.cobalt,
    },
    {
      accent: COLORS.vermilion,
      pillBg: COLORS.vermilionSoft,
      pillBorder: COLORS.vermilionBorder,
      pillFg: COLORS.vermilion,
    },
    {
      accent: COLORS.emerald,
      pillBg: COLORS.emeraldSoft,
      pillBorder: COLORS.emeraldBorder,
      pillFg: COLORS.emeraldInk,
    },
    {
      accent: COLORS.amber,
      pillBg: "rgba(245, 158, 11, 0.16)",
      pillBorder: "rgba(217, 119, 6, 0.44)",
      pillFg: "#B45309",
    },
  ];

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={format.boardBadge}
        progressNodes={progressNodes}
      />

      {/* Left Full-Height Intro Card (`x = 52..526`, `width = 474`, `y = 112..1044`) */}
      <div
        style={{
          position: "absolute",
          left: 52,
          top: 112,
          width: 474,
          bottom: 36,
          backgroundColor: "rgba(255, 255, 255, 0.94)",
          border: `1.5px solid ${COLORS.ruleStrong}`,
          borderTop: `6px solid ${COLORS.cobalt}`,
          boxShadow: ARENA_SHADOWS.card,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          zIndex: 35,
          opacity: interpolate(introIn, [0, 1], [0, 1]),
          transform: `translateX(${interpolate(introIn, [0, 1], [-36, 0]).toFixed(1)}px)`,
        }}
      >
        <div style={{ padding: "36px 38px 24px" }}>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 10,
              padding: "7px 18px",
              backgroundColor: COLORS.cobaltSoft,
              border: `1.5px solid ${COLORS.cobaltBorder}`,
              fontFamily: FONTS.mono,
              fontWeight: 900,
              fontSize: 20,
              letterSpacing: "0.06em",
              color: COLORS.cobalt,
              marginBottom: 24,
            }}
          >
            02 // {format.subheading}
          </div>

          {/* Neat 2x2 Layout for 4-char Chinese Heading ("赛制" / "法则") */}
          {isFourCjk ? (
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 156,
                lineHeight: 1.03,
                letterSpacing: "-0.02em",
                color: COLORS.ink,
              }}
            >
              <div>{headingChars.slice(0, 2).join("")}</div>
              <div>
                {headingChars.slice(2, 4).join("")}
                <ArenaVermilionDot size={28} />
              </div>
            </div>
          ) : (
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 112,
                lineHeight: 1.06,
                letterSpacing: "-0.03em",
                color: COLORS.ink,
              }}
            >
              {cleanHeading}
              <ArenaVermilionDot size={24} />
            </div>
          )}

          <div
            style={{
              width: 96,
              height: 4,
              backgroundColor: COLORS.cobalt,
              marginTop: 28,
              marginBottom: 24,
            }}
          />

          {/* Large, Fluent Overview Paragraph Filling Left Column Cleanly */}
          <div
            style={{
              fontFamily: FONTS.sans,
              fontWeight: 700,
              fontSize: 30,
              lineHeight: 1.56,
              color: COLORS.inkBody,
            }}
          >
            {leadSummary}
          </div>
        </div>

        <div
          style={{
            backgroundColor: COLORS.obsidian,
            borderTop: `5px solid ${COLORS.cobalt}`,
            padding: "26px 38px",
          }}
        >
          <div
            style={{
              fontFamily: FONTS.sans,
              fontWeight: 800,
              fontSize: 19,
              color: "#93C5FD",
              marginBottom: 8,
            }}
          >
            本场竞赛模式
          </div>
          <div
            style={{
              fontFamily: FONTS.sans,
              fontWeight: 900,
              fontSize: 30,
              color: "#FFFFFF",
              letterSpacing: "0.01em",
            }}
          >
            {format.boardBadge}
          </div>
        </div>
      </div>

      {/* Right 2x2 Architectural Rule Cards (`x = 550..1868`, `y = 112..1044`) */}
      <div
        style={{
          position: "absolute",
          left: 550,
          right: 52,
          top: 112,
          bottom: 36,
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gridTemplateRows: "1fr 1fr",
          gap: 22,
          zIndex: 35,
        }}
      >
        {format.rules.slice(0, 4).map((rule, idx) => {
          const cardIn = spring({
            frame: frame - Math.round(fps * (0.08 + idx * 0.09)),
            fps,
            config: SPRING_POP,
          });
          const theme = ruleThemes[idx % ruleThemes.length];

          return (
            <div
              key={rule.code || idx}
              style={{
                backgroundColor: COLORS.ceramic,
                border: `1.5px solid ${COLORS.ruleStrong}`,
                borderTop: `6px solid ${theme.accent}`,
                boxShadow: ARENA_SHADOWS.card,
                padding: "30px 38px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                opacity: interpolate(cardIn, [0, 1], [0, 1]),
                transform: `translateY(${interpolate(cardIn, [0, 1], [36, 0]).toFixed(1)}px)`,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingBottom: 18,
                  borderBottom: `1.5px solid ${COLORS.rule}`,
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontStyle: "italic",
                    fontWeight: 900,
                    fontSize: 62,
                    lineHeight: 0.95,
                    color: theme.accent,
                  }}
                >
                  {rule.code}
                </span>

                <span
                  style={{
                    backgroundColor: theme.pillBg,
                    border: `1.5px solid ${theme.pillBorder}`,
                    color: theme.pillFg,
                    padding: "7px 20px",
                    borderRadius: 999,
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 23,
                  }}
                >
                  {rule.badge}
                </span>
              </div>

              <div
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "center",
                  gap: 16,
                  paddingTop: 10,
                }}
              >
                <div
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 48,
                    lineHeight: 1.15,
                    letterSpacing: "-0.02em",
                    color: COLORS.ink,
                  }}
                >
                  {rule.title}
                </div>
                <div
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 700,
                    fontSize: 30,
                    lineHeight: 1.52,
                    color: COLORS.inkBody,
                  }}
                >
                  {rule.detail}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

/**
 * Multi-Group Seeding Bracket Overview (`9..32` entrants, used in `ArenaTournamentMasterOpener`).
 * Strictly omits kart labels inside group cells so entrant `#seed` + `name` are large & crisp!
 */
export const ArenaOverviewBracketScene: React.FC<{
  groups: P5TournamentGroupSummary[];
  totalEntrants: number;
  finalistCount: number;
  totalMatches: number;
  event: P5EventInfo;
}> = ({ groups, totalEntrants, finalistCount, totalMatches, event }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const gCount = Math.max(1, groups.length);
  const isFourGroupGrid = gCount >= 4;

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={`${totalEntrants} 强蛇形分组总览`}
        subBadge={`共 ${totalMatches} 局决胜`}
      />

      <div
        style={{
          position: "absolute",
          top: 118,
          bottom: 36,
          left: 48,
          right: 48,
          display: "flex",
          alignItems: "stretch",
          gap: 22,
          zIndex: 35,
        }}
      >
        {/* Left Adaptive 2/3/4-Group Ceramic Cards (Kart labels omitted -> large entrant names!) */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "grid",
            gridTemplateColumns: isFourGroupGrid ? "1fr 1fr" : `repeat(${gCount}, 1fr)`,
            gridTemplateRows: isFourGroupGrid ? "1fr 1fr" : "1fr",
            gap: isFourGroupGrid ? "16px 20px" : "20px",
          }}
        >
          {groups.map((grp, gIdx) => {
            const cardIn = spring({
              frame: frame - Math.round(fps * (0.05 + gIdx * 0.08)),
              fps,
              config: SPRING_POP,
            });
            const accent = [COLORS.cobalt, COLORS.ink, COLORS.emerald, COLORS.vermilion][
              gIdx % 4
            ];

            return (
              <div
                key={grp.groupId}
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `1px solid ${COLORS.ruleStrong}`,
                  borderTop: `4px solid ${accent}`,
                  boxShadow: ARENA_SHADOWS.card,
                  padding: isFourGroupGrid ? "14px 18px" : "18px 22px",
                  display: "flex",
                  flexDirection: "column",
                  opacity: interpolate(cardIn, [0, 1], [0, 1]),
                  transform: `translateY(${interpolate(cardIn, [0, 1], [28, 0]).toFixed(1)}px)`,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: isFourGroupGrid ? 10 : 14,
                    paddingBottom: 8,
                    borderBottom: `1px solid ${COLORS.ruleStrong}`,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span
                      style={{
                        backgroundColor: COLORS.obsidian,
                        color: "#FFFFFF",
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 18,
                        padding: "3px 10px",
                      }}
                    >
                      GROUP {grp.groupCode}
                    </span>
                    <span
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: isFourGroupGrid ? 25 : 28,
                        color: COLORS.ink,
                      }}
                    >
                      {grp.groupTitle}
                    </span>
                  </div>

                  <span
                    style={{
                      backgroundColor: COLORS.emeraldSoft,
                      border: `1px solid ${COLORS.emeraldBorder}`,
                      color: COLORS.emeraldInk,
                      padding: "4px 14px",
                      borderRadius: 999,
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 17,
                    }}
                  >
                    前 {grp.advanceCount} 名晋级决赛
                  </span>
                </div>

                {/* Group Entrants Grid: Kart omitted so entrant names stand out clearly */}
                <div
                  style={{
                    flex: 1,
                    display: "grid",
                    gridTemplateColumns: isFourGroupGrid ? "1fr 1fr" : "1fr",
                    gap: isFourGroupGrid ? "8px 12px" : "10px",
                    alignContent: "space-between",
                  }}
                >
                  {grp.members.slice(0, 8).map((m, mIdx) => {
                    const isTopSeed = mIdx < grp.advanceCount;
                    return (
                      <div
                        key={`${grp.groupId}-${m.seed}-${m.name}`}
                        style={{
                          backgroundColor: isTopSeed ? COLORS.cobaltSoft : COLORS.studio,
                          border: `1px solid ${
                            isTopSeed ? COLORS.cobaltBorder : COLORS.rule
                          }`,
                          borderLeft: `4px solid ${
                            isTopSeed ? COLORS.cobalt : COLORS.inkMuted
                          }`,
                          padding: isFourGroupGrid ? "9px 12px" : "12px 16px",
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            fontFamily: FONTS.mono,
                            fontWeight: 800,
                            fontSize: isFourGroupGrid ? 16 : 18,
                            color: isTopSeed ? COLORS.cobalt : COLORS.inkMuted,
                            flexShrink: 0,
                          }}
                        >
                          #{String(m.seed).padStart(2, "0")}
                        </span>
                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: FONTS.sans,
                            fontWeight: 900,
                            fontSize: isFourGroupGrid ? 24 : 28,
                            lineHeight: 1.15,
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
            );
          })}
        </div>

        {/* Right: Anodized Obsidian Grand Final Destination Console (`width = 356px`) */}
        <div
          style={{
            width: 356,
            flexShrink: 0,
            backgroundColor: COLORS.obsidian,
            borderTop: `5px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.obsidian,
            padding: "22px 24px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
          }}
        >
          <div>
            <div
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 16,
                letterSpacing: "0.08em",
                color: "#93C5FD",
              }}
            >
              CHAMPIONSHIP PATH
            </div>
            <div
              style={{
                marginTop: 8,
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 38,
                color: "#FFFFFF",
              }}
            >
              总决赛 {finalistCount} 席
              <ArenaVermilionDot size={14} />
            </div>
            <div
              style={{
                marginTop: 8,
                fontFamily: FONTS.sans,
                fontWeight: 600,
                fontSize: 18,
                lineHeight: 1.45,
                color: "#94A3B8",
              }}
            >
              各初赛组优胜者直接锁定总决赛发车位，最终一局决出总冠军。
            </div>
          </div>

          <div
            style={{
              flex: 1,
              margin: "18px 0",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            {Array.from({ length: finalistCount }, (_, idx) => {
              let cursor = idx;
              let sourceText = `晋级席位 #${idx + 1}`;
              for (const g of groups) {
                if (cursor < g.advanceCount) {
                  sourceText = `${g.groupCode}组 第 ${cursor + 1} 名`;
                  break;
                }
                cursor -= g.advanceCount;
              }
              return (
                <div
                  key={`gf-preview-${idx}`}
                  style={{
                    flex: 1,
                    backgroundColor: COLORS.obsidian2,
                    border: `1px solid ${COLORS.ruleDarkStrong}`,
                    borderLeft: `3.5px solid ${COLORS.cobalt}`,
                    padding: "0 14px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 18,
                      color: "#FFFFFF",
                    }}
                  >
                    FINAL P{idx + 1}
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 17,
                      color: "#6EE7B7",
                    }}
                  >
                    ← {sourceText}
                  </span>
                </div>
              );
            })}
          </div>

          <div
            style={{
              backgroundColor: "rgba(0, 68, 255, 0.20)",
              border: `1px solid ${COLORS.cobalt}`,
              padding: "12px 16px",
              textAlign: "center",
              fontFamily: FONTS.sans,
              fontWeight: 800,
              fontSize: 19,
              color: "#FFFFFF",
            }}
          >
            {totalEntrants} 名选手 · 共 {totalMatches} 局
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

/**
 * Scheme B — Master Opener Act 3 (`ArenaScheduleSpotlightScene`):
 * Replaces the redundant 32-name plain-text dump with high-value tournament intelligence:
 *   - Top Band (`height = 492px`): Full Chronological Match & 2D Circuit Roadmap (`Match 1..M`)
 *     with pure-vector 2D Track Maps, Track Names, Laps, Difficulty Stars, Advancement Rule,
 *     and Group Average Rating.
 *   - Bottom-Left (`width = 496px`): Official 6-Tier Field Strength Distribution (`王者`..`青铜`).
 *   - Bottom-Right (`flex: 1`): Group-Headlining #1 Seeds (`SEED #01..#04`) in 3D Seated-Character
 *     + Painted-Kart Studio Showcase Pods.
 */
export const ArenaScheduleSpotlightScene: React.FC<{
  matchSchedule: P5TournamentMatchScheduleItem[];
  tierDistribution: P5TournamentTierCountItem[];
  topSeeds: P5TournamentTopSeedItem[];
  totalEntrants: number;
  finalistCount: number;
  totalMatches: number;
  avgRating?: number;
  event: P5EventInfo;
}> = ({
  matchSchedule,
  tierDistribution,
  topSeeds,
  totalEntrants,
  finalistCount,
  totalMatches,
  avgRating,
  event,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const matches = matchSchedule.slice(0, 5);
  const mCount = Math.max(1, matches.length);
  const tiers = tierDistribution.slice(0, 6);
  const maxTierCount = Math.max(1, ...tiers.map((t) => t.count));
  const seeds = topSeeds.slice(0, 4);
  const sCount = Math.max(1, seeds.length);

  const tierPanelIn = spring({
    frame: frame - Math.round(fps * 0.16),
    fps,
    config: SPRING_SNAPPY,
  });
  const seedPanelIn = spring({
    frame: frame - Math.round(fps * 0.22),
    fps,
    config: SPRING_SNAPPY,
  });

  const groupAccents = [COLORS.cobalt, COLORS.ink, COLORS.emerald, "#0284C7"];

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={`全赛程赛道与种子巡礼 · 共 ${totalMatches} 局`}
        subBadge={`${totalEntrants} 强 → ${finalistCount} 人总决赛`}
      />

      <div
        style={{
          position: "absolute",
          top: 98,
          bottom: 22,
          left: 42,
          right: 42,
          display: "flex",
          flexDirection: "column",
          gap: 16,
          zIndex: 35,
        }}
      >
        {/* Top Band (`height = 492px`): Adaptive 3..5 Match Circuit Roadmap */}
        <div
          style={{
            height: 492,
            flexShrink: 0,
            display: "grid",
            gridTemplateColumns: `repeat(${mCount}, minmax(0, 1fr))`,
            gap: 14,
          }}
        >
          {matches.map((m, idx) => {
            const cardIn = spring({
              frame: frame - Math.round(fps * (0.03 + idx * 0.055)),
              fps,
              config: SPRING_POP,
            });
            const isFinal = Boolean(m.isFinal);
            const accent = isFinal
              ? COLORS.vermilion
              : groupAccents[idx % groupAccents.length];
            const minimapSrc =
              m.track.minimapSrc || `minimaps/arena/${m.track.id}.svg`;
            const starsCount = Math.max(
              1,
              Math.min(6, Math.round(m.track.difficulty || 3))
            );

            return (
              <div
                key={`sched-${m.matchNumber}-${m.stageCode}`}
                style={{
                  backgroundColor: isFinal ? COLORS.obsidian : COLORS.ceramic,
                  border: `1.5px solid ${
                    isFinal ? "rgba(56, 189, 248, 0.34)" : COLORS.ruleStrong
                  }`,
                  borderTop: `5px solid ${accent}`,
                  boxShadow: isFinal
                    ? ARENA_SHADOWS.obsidian
                    : ARENA_SHADOWS.card,
                  display: "flex",
                  flexDirection: "column",
                  minWidth: 0,
                  overflow: "hidden",
                  opacity: interpolate(cardIn, [0, 1], [0, 1]),
                  transform: `translateY(${interpolate(
                    cardIn,
                    [0, 1],
                    [26, 0]
                  ).toFixed(1)}px)`,
                }}
              >
                {/* Match Header */}
                <div
                  style={{
                    padding: "12px 15px 10px",
                    backgroundColor: isFinal
                      ? COLORS.obsidian2
                      : "rgba(255, 255, 255, 0.96)",
                    borderBottom: `1px solid ${
                      isFinal ? COLORS.ruleDarkStrong : COLORS.rule
                    }`,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span
                      style={{
                        backgroundColor: isFinal ? accent : COLORS.obsidian,
                        color: "#FFFFFF",
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 15.5,
                        padding: "3px 10px",
                        letterSpacing: "0.04em",
                        flexShrink: 0,
                      }}
                    >
                      MATCH {String(m.matchNumber).padStart(2, "0")}
                    </span>

                    <span
                      style={{
                        backgroundColor: isFinal
                          ? "rgba(255, 42, 75, 0.20)"
                          : COLORS.emeraldSoft,
                        border: `1px solid ${
                          isFinal
                            ? "rgba(255, 42, 75, 0.48)"
                            : COLORS.emeraldBorder
                        }`,
                        color: isFinal ? "#FDA4AF" : COLORS.emeraldInk,
                        padding: "3px 11px",
                        borderRadius: 999,
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 15.5,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {m.ruleBadge}
                    </span>
                  </div>

                  <div
                    style={{
                      marginTop: 8,
                      display: "flex",
                      alignItems: "baseline",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: mCount >= 5 ? 30 : 34,
                        lineHeight: 1.08,
                        letterSpacing: "-0.02em",
                        color: isFinal ? "#FFFFFF" : COLORS.ink,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {m.stageTitle}
                      {isFinal ? <ArenaVermilionDot size={10} /> : null}
                    </span>

                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 800,
                        fontSize: 15.5,
                        color: isFinal ? "#93C5FD" : COLORS.inkMuted,
                        flexShrink: 0,
                      }}
                    >
                      {m.entrantCount} 车同场
                    </span>
                  </div>
                </div>

                {/* Central Pure-Vector 2D Circuit Map Stage */}
                <div
                  style={{
                    flex: 1,
                    minHeight: 0,
                    margin: "10px 12px 0",
                    backgroundColor: COLORS.obsidian,
                    border: `1px solid ${
                      isFinal ? COLORS.ruleDarkStrong : "rgba(5, 9, 20, 0.18)"
                    }`,
                    position: "relative",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 12,
                    overflow: "hidden",
                  }}
                >
                  <Img
                    src={resolveAssetSrc(minimapSrc)}
                    style={{
                      width: "94%",
                      height: "92%",
                      objectFit: "contain",
                    }}
                  />
                </div>

                {/* Track Name, Laps, Difficulty & Group Avg Rating Footer */}
                <div
                  style={{
                    padding: "11px 15px 13px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: mCount >= 5 ? 24 : 27,
                      lineHeight: 1.12,
                      color: isFinal ? "#FFFFFF" : COLORS.ink,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {m.track.name}
                  </div>

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <span
                        style={{
                          backgroundColor: isFinal
                            ? COLORS.cobalt
                            : COLORS.cobaltSoft,
                          border: isFinal
                            ? "none"
                            : `1px solid ${COLORS.cobaltBorder}`,
                          color: isFinal ? "#FFFFFF" : COLORS.cobalt,
                          padding: "2px 10px",
                          fontFamily: FONTS.sans,
                          fontWeight: 900,
                          fontSize: 16,
                        }}
                      >
                        {m.track.laps} 圈
                      </span>
                      <span
                        style={{
                          color: COLORS.amber,
                          fontFamily: FONTS.mono,
                          fontWeight: 900,
                          fontSize: 17,
                          letterSpacing: "0.05em",
                        }}
                      >
                        {"★".repeat(starsCount)}
                      </span>
                    </div>

                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 800,
                        fontSize: 15.5,
                        color: isFinal ? "#6EE7B7" : COLORS.inkBody,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {m.avgRating
                        ? `组均 ${m.avgRating} PTS`
                        : `${finalistCount} 强终局决战`}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Bottom Band (`flex: 1`): Left 6-Tier Strength Distribution + Right Top-Seed 3D Showcase */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            alignItems: "stretch",
            gap: 16,
          }}
        >
          {/* Bottom-Left (`width = 496px`): Official 6-Tier Distribution */}
          <div
            style={{
              width: 496,
              flexShrink: 0,
              backgroundColor: COLORS.ceramic,
              border: `1.5px solid ${COLORS.ruleStrong}`,
              borderTop: `5px solid ${COLORS.cobalt}`,
              boxShadow: ARENA_SHADOWS.card,
              padding: "16px 22px",
              display: "flex",
              flexDirection: "column",
              opacity: interpolate(tierPanelIn, [0, 1], [0, 1]),
              transform: `translateY(${interpolate(
                tierPanelIn,
                [0, 1],
                [22, 0]
              ).toFixed(1)}px)`,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                paddingBottom: 11,
                borderBottom: `1px solid ${COLORS.ruleStrong}`,
              }}
            >
              <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
                <span
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 26,
                    color: COLORS.ink,
                  }}
                >
                  全场段位战力构成
                </span>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 17,
                    color: COLORS.cobalt,
                  }}
                >
                  {totalEntrants} 人
                </span>
              </div>

              {avgRating ? (
                <span
                  style={{
                    backgroundColor: COLORS.obsidian,
                    color: "#FFFFFF",
                    padding: "4px 12px",
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 16.5,
                  }}
                >
                  场均 {avgRating} PTS
                </span>
              ) : null}
            </div>

            <div
              style={{
                flex: 1,
                marginTop: 12,
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              {tiers.map((item, tIdx) => {
                const barGrow = spring({
                  frame: frame - Math.round(fps * (0.24 + tIdx * 0.05)),
                  fps,
                  config: SPRING_SMOOTH,
                });
                const tierVis = resolveArenaTierVisual(
                  item.tier,
                  item.tierLabel
                );
                const widthPct =
                  Math.max(12, (item.count / maxTierCount) * 100) *
                  interpolate(barGrow, [0, 1], [0, 1]);
                const rangeLabel =
                  item.minRating && item.maxRating
                    ? item.minRating === item.maxRating
                      ? `${item.minRating}`
                      : `${item.minRating}–${item.maxRating}`
                    : "";

                return (
                  <div
                    key={`tier-dist-${item.tier}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <div style={{ width: 82, flexShrink: 0 }}>
                      <ArenaTierPill
                        tier={item.tier}
                        tierLabel={item.tierLabel}
                        fontSize={16.5}
                      />
                    </div>

                    <div
                      style={{
                        flex: 1,
                        height: 28,
                        backgroundColor: COLORS.studio,
                        border: `1px solid ${COLORS.rule}`,
                        position: "relative",
                        display: "flex",
                        alignItems: "center",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          width: `${widthPct.toFixed(1)}%`,
                          height: "100%",
                          backgroundColor: tierVis.accent,
                          opacity: 0.86,
                        }}
                      />
                      {rangeLabel ? (
                        <span
                          style={{
                            position: "absolute",
                            right: 10,
                            fontFamily: FONTS.mono,
                            fontWeight: 800,
                            fontSize: 14.5,
                            color: COLORS.ink,
                          }}
                        >
                          {rangeLabel} PTS
                        </span>
                      ) : null}
                    </div>

                    <div
                      style={{
                        width: 62,
                        textAlign: "right",
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 20,
                        color: COLORS.ink,
                        flexShrink: 0,
                      }}
                    >
                      {item.count} 人
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Bottom-Right (`flex: 1`): Group-Headlining #1 Seeds 3D Character+Kart Showcase */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: "rgba(255, 255, 255, 0.94)",
              border: `1.5px solid ${COLORS.ruleStrong}`,
              borderTop: `5px solid ${COLORS.emerald}`,
              boxShadow: ARENA_SHADOWS.card,
              padding: "16px 20px",
              display: "flex",
              flexDirection: "column",
              opacity: interpolate(seedPanelIn, [0, 1], [0, 1]),
              transform: `translateY(${interpolate(
                seedPanelIn,
                [0, 1],
                [22, 0]
              ).toFixed(1)}px)`,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                paddingBottom: 11,
                borderBottom: `1px solid ${COLORS.ruleStrong}`,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <span
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 26,
                    color: COLORS.ink,
                  }}
                >
                  各组头号种子巡礼
                </span>
                <span
                  style={{
                    backgroundColor: COLORS.emeraldSoft,
                    border: `1px solid ${COLORS.emeraldBorder}`,
                    color: COLORS.emeraldInk,
                    padding: "3px 12px",
                    borderRadius: 999,
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 15.5,
                  }}
                >
                  SEED #01 → #0{seeds.length}
                </span>
              </div>

              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 700,
                  fontSize: 17,
                  color: COLORS.inkMuted,
                }}
              >
                完整小组 8 人首发阵容将于各局赛前揭晓
              </span>
            </div>

            <div
              style={{
                flex: 1,
                minHeight: 0,
                marginTop: 12,
                display: "grid",
                gridTemplateColumns: `repeat(${sCount}, minmax(0, 1fr))`,
                gap: 14,
              }}
            >
              {seeds.map((s, sIdx) => {
                const podPop = spring({
                  frame: frame - Math.round(fps * (0.24 + sIdx * 0.06)),
                  fps,
                  config: SPRING_POP,
                });
                const tierVis = resolveArenaTierVisual(s.tier, s.tierLabel);
                const shortKart = String(s.kart || "").replace(
                  /\s*\([^)]*\)\s*$/,
                  ""
                );

                return (
                  <div
                    key={`top-seed-${s.groupCode}-${s.name}`}
                    style={{
                      backgroundColor: COLORS.ceramic,
                      border: `1.5px solid ${COLORS.ruleStrong}`,
                      borderTop: `4px solid ${tierVis.accent}`,
                      display: "flex",
                      flexDirection: "column",
                      minWidth: 0,
                      minHeight: 0,
                      overflow: "hidden",
                      opacity: interpolate(podPop, [0, 1], [0, 1]),
                      transform: `translateY(${interpolate(
                        podPop,
                        [0, 1],
                        [20, 0]
                      ).toFixed(1)}px)`,
                    }}
                  >
                    {/* Seed Pod Header */}
                    <div
                      style={{
                        padding: "8px 12px",
                        backgroundColor: "rgba(255, 255, 255, 0.96)",
                        borderBottom: `1px solid ${COLORS.rule}`,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          backgroundColor: COLORS.obsidian,
                          color: "#FFFFFF",
                          padding: "3px 9px",
                          fontFamily: FONTS.sans,
                          fontWeight: 900,
                          fontSize: 15,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {s.groupCode}组头号 · #{String(s.seed).padStart(2, "0")}
                      </span>

                      <ArenaTierPill
                        tier={s.tier}
                        tierLabel={s.tierLabel}
                        fontSize={15.5}
                      />
                    </div>

                    {/* 3D Seated-Character + Painted-Kart Studio Render */}
                    <div
                      style={{
                        flex: 1,
                        minHeight: 0,
                        position: "relative",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        background: `radial-gradient(ellipse 80% 68% at 50% 58%, ${tierVis.glow}, rgba(238, 243, 251, 0.72) 58%, rgba(255, 255, 255, 0.96) 100%)`,
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          position: "absolute",
                          bottom: 8,
                          left: "14%",
                          right: "14%",
                          height: 22,
                          borderRadius: "50%",
                          background:
                            "radial-gradient(ellipse at center, rgba(5, 9, 20, 0.24) 0%, rgba(5, 9, 20, 0.08) 52%, rgba(5, 9, 20, 0) 76%)",
                        }}
                      />
                      {s.rigImageSrc ? (
                        <Img
                          src={resolveAssetSrc(s.rigImageSrc)}
                          style={{
                            width: "96%",
                            height: "95%",
                            objectFit: "contain",
                            position: "relative",
                            zIndex: 2,
                            filter:
                              "drop-shadow(0 10px 14px rgba(5, 9, 20, 0.18))",
                          }}
                        />
                      ) : (
                        <ArenaDriverBadge
                          seed={s.name}
                          slot={s.seed}
                          division={s.division}
                          accentColor={tierVis.accent}
                          avatarSrc={s.avatarSrc}
                          size={108}
                        />
                      )}
                    </div>

                    {/* Seed Identity Footer */}
                    <div
                      style={{
                        padding: "9px 12px 10px",
                        borderTop: `1px solid ${COLORS.ruleStrong}`,
                        backgroundColor: COLORS.ceramic,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "baseline",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span
                          style={{
                            fontFamily: FONTS.sans,
                            fontWeight: 900,
                            fontSize: 24,
                            lineHeight: 1.1,
                            color: COLORS.ink,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {s.name}
                        </span>
                        <span
                          style={{
                            fontFamily: FONTS.mono,
                            fontWeight: 900,
                            fontSize: 17.5,
                            color: COLORS.cobalt,
                            flexShrink: 0,
                          }}
                        >
                          {s.statPrimary}
                        </span>
                      </div>

                      <div
                        style={{
                          marginTop: 5,
                          display: "flex",
                          alignItems: "center",
                          gap: 7,
                          minWidth: 0,
                        }}
                      >
                        {s.driverName ? (
                          <span
                            style={{
                              backgroundColor: COLORS.obsidian,
                              color: "#FFFFFF",
                              borderLeft: `3px solid ${tierVis.accent}`,
                              padding: "1px 8px",
                              fontFamily: FONTS.sans,
                              fontWeight: 800,
                              fontSize: 14.5,
                              flexShrink: 0,
                            }}
                          >
                            {s.driverName}
                          </span>
                        ) : null}
                        <span
                          style={{
                            fontFamily: FONTS.sans,
                            fontWeight: 800,
                            fontSize: 16.5,
                            color: COLORS.inkBody,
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
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

export interface ArenaHeatMatchBannerInfo {
  matchNumber: number;
  totalMatches: number;
  stageTitle: string;
  advanceRuleLabel: string;
  isFinal?: boolean;
  track: P5TrackInfo;
}

/**
 * Single-Page Contender Lineup Showcase (`1..8` contenders on ONE `1920x1080` page).
 *
 * - Merges all 8 contenders into a balanced `4 columns x 2 rows` showcase card grid
 *   (adapts to `2x2` for 3..4 contenders and `2x1` for 1..2 contenders).
 * - When `matchBanner` is provided (Scheme C — `ArenaTournamentHeatIntro`), integrates a
 *   sleek `134px` Match + Advancement Rule + Obsidian 2D Track Map Header Strip right above
 *   the `4x2` 3D Character+Kart Showcase Grid so each heat intro completes in ONE rich page!
 * - Places a large 3D seated-Character + painted-Kart studio render in the center showcase
 *   stage of every card and colors every tier badge with official ReKart Arena palette colors.
 */
export const ArenaContenderWaveScene: React.FC<{
  waveRacers: P5RacerItem[];
  waveIndex: number;
  totalWaves: number;
  event: P5EventInfo;
  stageBadge?: string;
  subBadge?: string;
  progressNodes?: P5TournamentProgressNode[];
  matchBanner?: ArenaHeatMatchBannerInfo;
}> = ({
  waveRacers,
  waveIndex,
  totalWaves,
  event,
  stageBadge,
  subBadge,
  progressNodes,
  matchBanner,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const racers = waveRacers.slice(0, 8);
  const count = Math.max(1, racers.length);
  const soloRacer = count === 1 ? racers[0] : null;
  const cols = count <= 2 ? 2 : count <= 4 ? 2 : 4;
  const rows = count <= 2 ? 1 : 2;

  const resolvedStageBadge =
    stageBadge ||
    (soloRacer
      ? "单人首发主角"
      : totalWaves > 1
        ? `参赛阵容 (${waveIndex + 1}/${totalWaves})`
        : "参赛阵容");

  const resolvedSubBadge =
    subBadge ||
    (soloRacer
      ? soloRacer.originBadge || "单人守擂实测"
      : `${count} 名选手同场首发`);

  const bannerIn = spring({
    frame,
    fps,
    config: SPRING_SNAPPY,
  });
  const bannerAccent = matchBanner?.isFinal ? COLORS.vermilion : COLORS.cobalt;
  const bannerMinimapSrc = matchBanner
    ? matchBanner.track.minimapSrc ||
      `minimaps/arena/${matchBanner.track.id}.svg`
    : "";
  const bannerStars = matchBanner
    ? Math.max(1, Math.min(6, Math.round(matchBanner.track.difficulty || 3)))
    : 3;

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={resolvedStageBadge}
        subBadge={resolvedSubBadge}
        progressNodes={progressNodes}
      />

      {/* Scheme C Integrated Match + Advancement Rule + 2D Track Map Header Banner (`height = 134px`) */}
      {matchBanner ? (
        <div
          style={{
            position: "absolute",
            top: 98,
            height: 134,
            left: 40,
            right: 40,
            display: "flex",
            alignItems: "stretch",
            gap: 16,
            zIndex: 35,
            opacity: interpolate(bannerIn, [0, 1], [0, 1]),
            transform: `translateY(${interpolate(
              bannerIn,
              [0, 1],
              [-16, 0]
            ).toFixed(1)}px)`,
          }}
        >
          {/* Left & Center Match Title + Advancement Rule Callout */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: "rgba(255, 255, 255, 0.96)",
              border: `1.5px solid ${COLORS.ruleStrong}`,
              borderTop: `5px solid ${bannerAccent}`,
              boxShadow: ARENA_SHADOWS.card,
              padding: "0 26px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 20,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 18,
                minWidth: 0,
              }}
            >
              <span
                style={{
                  backgroundColor: COLORS.obsidian,
                  color: "#FFFFFF",
                  borderLeft: `5px solid ${bannerAccent}`,
                  padding: "9px 18px",
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 21,
                  letterSpacing: "0.05em",
                  flexShrink: 0,
                }}
              >
                MATCH {String(matchBanner.matchNumber).padStart(2, "0")} /{" "}
                {String(matchBanner.totalMatches).padStart(2, "0")}
              </span>

              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 54,
                  lineHeight: 1.04,
                  letterSpacing: "-0.03em",
                  color: COLORS.ink,
                  whiteSpace: "nowrap",
                }}
              >
                {matchBanner.stageTitle}
                <ArenaVermilionDot size={13} />
              </span>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 14,
                backgroundColor: matchBanner.isFinal
                  ? COLORS.vermilionSoft
                  : COLORS.emeraldSoft,
                border: `1.5px solid ${
                  matchBanner.isFinal
                    ? COLORS.vermilionBorder
                    : COLORS.emeraldBorder
                }`,
                borderLeft: `5px solid ${
                  matchBanner.isFinal ? COLORS.vermilion : COLORS.emerald
                }`,
                padding: "12px 20px",
                flexShrink: 0,
              }}
            >
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 26,
                  color: matchBanner.isFinal
                    ? COLORS.vermilion
                    : COLORS.emeraldInk,
                  whiteSpace: "nowrap",
                }}
              >
                {matchBanner.advanceRuleLabel}
              </span>
              <span
                style={{
                  backgroundColor: COLORS.obsidian,
                  color: "#FFFFFF",
                  padding: "4px 13px",
                  fontFamily: FONTS.sans,
                  fontWeight: 800,
                  fontSize: 17.5,
                  whiteSpace: "nowrap",
                }}
              >
                {soloRacer
                  ? soloRacer.originBadge
                    ? "8 车克隆同场"
                    : "单人基准首发"
                  : `${count} 车同场首发`}
              </span>
            </div>
          </div>

          {/* Right Anodized Obsidian Circuit & Pure-Vector 2D Map Console (`width = 540px`) */}
          <div
            style={{
              width: 540,
              flexShrink: 0,
              backgroundColor: COLORS.obsidian,
              borderTop: `5px solid ${bannerAccent}`,
              boxShadow: ARENA_SHADOWS.obsidian,
              padding: "10px 18px 10px 22px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 14.5,
                  letterSpacing: "0.06em",
                  color: "#93C5FD",
                }}
              >
                本场赛道 · CIRCUIT
              </div>
              <div
                style={{
                  marginTop: 4,
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 29,
                  lineHeight: 1.12,
                  color: "#FFFFFF",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {matchBanner.track.name}
              </div>
              <div
                style={{
                  marginTop: 8,
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                }}
              >
                <span
                  style={{
                    backgroundColor: bannerAccent,
                    color: "#FFFFFF",
                    padding: "3px 13px",
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 17.5,
                  }}
                >
                  {matchBanner.track.laps} 圈竞速
                </span>
                <span
                  style={{
                    color: COLORS.amber,
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 18.5,
                    letterSpacing: "0.06em",
                  }}
                >
                  {"★".repeat(bannerStars)}
                </span>
              </div>
            </div>

            <div
              style={{
                width: 196,
                height: 110,
                backgroundColor: COLORS.obsidian2,
                border: `1px solid ${COLORS.ruleDarkStrong}`,
                padding: 6,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                overflow: "hidden",
              }}
            >
              <Img
                src={resolveAssetSrc(bannerMinimapSrc)}
                style={{
                  width: "96%",
                  height: "96%",
                  objectFit: "contain",
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {soloRacer ? (() => {
        const soloPop = spring({
          frame: frame - Math.round(fps * 0.04),
          fps,
          config: SPRING_POP,
        });
        const soloTierVis = resolveArenaTierVisual(
          soloRacer.tier,
          soloRacer.tierLabel
        );
        const soloDivBg =
          soloRacer.division === "HUMAN"
            ? COLORS.vermilionSoft
            : soloRacer.division === "TAS"
              ? "rgba(245, 158, 11, 0.14)"
              : COLORS.cobaltSoft;
        const soloDivBorder =
          soloRacer.division === "HUMAN"
            ? COLORS.vermilionBorder
            : soloRacer.division === "TAS"
              ? "rgba(245, 158, 11, 0.36)"
              : COLORS.cobaltBorder;
        const soloDivFg =
          soloRacer.division === "HUMAN"
            ? COLORS.vermilion
            : soloRacer.division === "TAS"
              ? "#B45309"
              : COLORS.cobalt;

        return (
          <div
            style={{
              position: "absolute",
              top: matchBanner ? 246 : 104,
              bottom: matchBanner ? 20 : 24,
              left: 40,
              right: 40,
              backgroundColor: COLORS.ceramic,
              border: `1.5px solid ${COLORS.ruleStrong}`,
              borderTop: `6px solid ${soloTierVis.accent}`,
              boxShadow: ARENA_SHADOWS.card,
              display: "flex",
              alignItems: "stretch",
              overflow: "hidden",
              zIndex: 35,
              opacity: interpolate(soloPop, [0, 1], [0, 1]),
              transform: `translateY(${interpolate(
                soloPop,
                [0, 1],
                [26, 0]
              ).toFixed(1)}px)`,
            }}
          >
            {/* Left 55% Full-Bleed 3D Seated-Character + Painted-Kart Studio Stage */}
            <div
              style={{
                width: "55%",
                flexShrink: 0,
                position: "relative",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: `radial-gradient(ellipse 78% 68% at 50% 56%, ${soloTierVis.glow}, rgba(238, 243, 251, 0.76) 58%, rgba(255, 255, 255, 0.98) 100%)`,
                borderRight: `1.5px solid ${COLORS.ruleStrong}`,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  top: 24,
                  left: 28,
                  right: 28,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  zIndex: 4,
                }}
              >
                <span
                  style={{
                    backgroundColor: COLORS.cobalt,
                    color: "#FFFFFF",
                    padding: "8px 20px",
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 24,
                    letterSpacing: "0.02em",
                    boxShadow: ARENA_SHADOWS.cobalt,
                  }}
                >
                  P{soloRacer.slot} · 首发主角
                </span>

                <ArenaTierPill
                  tier={soloRacer.tier}
                  tierLabel={soloRacer.tierLabel}
                  fontSize={24}
                />
              </div>

              <div
                style={{
                  position: "absolute",
                  bottom: 34,
                  left: "12%",
                  right: "12%",
                  height: 44,
                  borderRadius: "50%",
                  background:
                    "radial-gradient(ellipse at center, rgba(5, 9, 20, 0.26) 0%, rgba(5, 9, 20, 0.09) 54%, rgba(5, 9, 20, 0) 78%)",
                  pointerEvents: "none",
                }}
              />

              {soloRacer.rigImageSrc ? (
                <Img
                  src={resolveAssetSrc(soloRacer.rigImageSrc)}
                  style={{
                    width: "92%",
                    height: "88%",
                    objectFit: "contain",
                    position: "relative",
                    zIndex: 2,
                    filter: "drop-shadow(0 18px 24px rgba(5, 9, 20, 0.22))",
                  }}
                />
              ) : (
                <ArenaDriverBadge
                  seed={soloRacer.name}
                  slot={soloRacer.slot}
                  division={soloRacer.division}
                  accentColor={soloTierVis.accent}
                  avatarSrc={soloRacer.avatarSrc}
                  size={236}
                />
              )}
            </div>

            {/* Right 45% Contender Profile & Equipment Console */}
            <div
              style={{
                flex: 1,
                minWidth: 0,
                padding: matchBanner ? "26px 38px" : "38px 46px",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                backgroundColor: COLORS.ceramic,
              }}
            >
              <div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <span
                    style={{
                      backgroundColor: soloDivBg,
                      border: `1.5px solid ${soloDivBorder}`,
                      color: soloDivFg,
                      padding: "6px 18px",
                      borderRadius: 999,
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 20,
                    }}
                  >
                    {soloRacer.division} · {soloRacer.stepLabel}
                  </span>

                  <span
                    style={{
                      backgroundColor: COLORS.emeraldSoft,
                      border: `1.5px solid ${COLORS.emeraldBorder}`,
                      color: COLORS.emeraldInk,
                      padding: "6px 20px",
                      borderRadius: 999,
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 20,
                    }}
                  >
                    ★ {soloRacer.originBadge || "单人守擂实测"}
                  </span>
                </div>

                <div
                  style={{
                    marginTop: matchBanner ? 18 : 26,
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 17,
                    letterSpacing: "0.08em",
                    color: COLORS.cobalt,
                  }}
                >
                  CONTENDER HANDLE · 参赛选手
                </div>

                <div
                  style={{
                    marginTop: 8,
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: matchBanner ? 68 : 78,
                    lineHeight: 1.04,
                    letterSpacing: "-0.03em",
                    color: COLORS.ink,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {soloRacer.name}
                  <ArenaVermilionDot size={18} />
                </div>
              </div>

              {/* 2x2 Essential Contender Attribute Cards */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: matchBanner ? 14 : 18,
                }}
              >
                <div
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1.5px solid ${COLORS.ruleStrong}`,
                    borderLeft: `5px solid ${COLORS.cobalt}`,
                    padding: matchBanner ? "14px 20px" : "18px 22px",
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 18,
                      color: COLORS.inkMuted,
                    }}
                  >
                    当前战力
                  </div>
                  <div
                    style={{
                      marginTop: 6,
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: matchBanner ? 34 : 40,
                      color: COLORS.cobalt,
                    }}
                  >
                    {soloRacer.statPrimary}
                  </div>
                </div>

                <div
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1.5px solid ${COLORS.ruleStrong}`,
                    borderLeft: `5px solid ${soloTierVis.accent}`,
                    padding: matchBanner ? "14px 20px" : "18px 22px",
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 18,
                      color: COLORS.inkMuted,
                    }}
                  >
                    官方段位
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <ArenaTierPill
                      tier={soloRacer.tier}
                      tierLabel={soloRacer.tierLabel}
                      fontSize={22}
                    />
                  </div>
                </div>

                <div
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1.5px solid ${COLORS.ruleStrong}`,
                    borderLeft: `5px solid ${COLORS.emerald}`,
                    padding: matchBanner ? "14px 20px" : "18px 22px",
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 18,
                      color: COLORS.inkMuted,
                    }}
                  >
                    出战角色
                  </div>
                  <div
                    style={{
                      marginTop: 6,
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: matchBanner ? 30 : 34,
                      color: COLORS.ink,
                    }}
                  >
                    {soloRacer.driverName || "默认车手"}
                  </div>
                </div>

                <div
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1.5px solid ${COLORS.ruleStrong}`,
                    borderLeft: `5px solid ${COLORS.ink}`,
                    padding: matchBanner ? "14px 20px" : "18px 22px",
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 18,
                      color: COLORS.inkMuted,
                    }}
                  >
                    控制与步长
                  </div>
                  <div
                    style={{
                      marginTop: 6,
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: matchBanner ? 28 : 32,
                      color: COLORS.ink,
                    }}
                  >
                    {soloRacer.division} · {soloRacer.stepLabel}
                  </div>
                </div>
              </div>

              {/* Bottom Anodized Obsidian Racing Kart Plaque */}
              <div
                style={{
                  backgroundColor: COLORS.obsidian,
                  borderLeft: `6px solid ${soloTierVis.accent}`,
                  boxShadow: ARENA_SHADOWS.obsidian,
                  padding: matchBanner ? "16px 24px" : "22px 28px",
                }}
              >
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 16,
                    letterSpacing: "0.06em",
                    color: "#93C5FD",
                  }}
                >
                  出战赛车 · RACING KART
                </div>
                <div
                  style={{
                    marginTop: 6,
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: matchBanner ? 30 : 34,
                    lineHeight: 1.15,
                    color: "#FFFFFF",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {soloRacer.kart}
                </div>
              </div>
            </div>
          </div>
        );
      })() : (
      <div
        style={{
          position: "absolute",
          top: matchBanner ? 246 : 104,
          bottom: matchBanner ? 20 : 24,
          left: 40,
          right: 40,
          display: "grid",
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
          gap: matchBanner ? 14 : 16,
          zIndex: 35,
        }}
      >
        {racers.map((r, idx) => {
          const colIdx = idx % cols;
          const rowIdx = Math.floor(idx / cols);
          const staggerSec = 0.03 + rowIdx * 0.09 + colIdx * 0.045;
          const pop = spring({
            frame: frame - Math.round(fps * staggerSec),
            fps,
            config: SPRING_POP,
          });

          const tierVisual = resolveArenaTierVisual(r.tier, r.tierLabel);

          const divBadgeBg =
            r.division === "HUMAN"
              ? COLORS.vermilionSoft
              : r.division === "TAS"
                ? "rgba(245, 158, 11, 0.14)"
                : COLORS.cobaltSoft;
          const divBadgeBorder =
            r.division === "HUMAN"
              ? COLORS.vermilionBorder
              : r.division === "TAS"
                ? "rgba(245, 158, 11, 0.36)"
                : COLORS.cobaltBorder;
          const divBadgeFg =
            r.division === "HUMAN"
              ? COLORS.vermilion
              : r.division === "TAS"
                ? "#B45309"
                : COLORS.cobalt;

          return (
            <div
              key={`${r.slot}-${r.name}`}
              style={{
                backgroundColor: COLORS.ceramic,
                border: `1.5px solid ${COLORS.ruleStrong}`,
                borderTop: `5px solid ${tierVisual.accent}`,
                boxShadow: ARENA_SHADOWS.card,
                display: "flex",
                flexDirection: "column",
                minWidth: 0,
                minHeight: 0,
                overflow: "hidden",
                opacity: interpolate(pop, [0, 1], [0, 1]),
                transform: `translateY(${interpolate(pop, [0, 1], [28, 0]).toFixed(1)}px) scale(${interpolate(
                  pop,
                  [0, 1],
                  [0.965, 1]
                ).toFixed(3)})`,
              }}
            >
              {/* Top Header Bar: Grid Slot + Origin / Cadence + Official Colored Tier Pill */}
              <div
                style={{
                  padding: "10px 16px 9px",
                  backgroundColor: "rgba(255, 255, 255, 0.96)",
                  borderBottom: `1px solid ${COLORS.rule}`,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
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
                      fontSize: 21,
                      lineHeight: 1.05,
                      padding: "4px 11px",
                      letterSpacing: "-0.02em",
                      flexShrink: 0,
                    }}
                  >
                    P{r.slot}
                  </span>

                  {(() => {
                    const isRedundantSlotBadge =
                      !r.originBadge ||
                      /^(?:GRID\s+)?P\d+\s*(?:发车位|그리드)?$/i.test(
                        String(r.originBadge).trim()
                      );
                    return (
                      <>
                        {!isRedundantSlotBadge ? (
                          <span
                            style={{
                              backgroundColor: COLORS.emeraldSoft,
                              border: `1px solid ${COLORS.emeraldBorder}`,
                              color: COLORS.emeraldInk,
                              padding: "3px 11px",
                              borderRadius: 999,
                              fontFamily: FONTS.sans,
                              fontWeight: 800,
                              fontSize: 16,
                              whiteSpace: "nowrap",
                              flexShrink: 0,
                            }}
                          >
                            ★ {r.originBadge}
                          </span>
                        ) : null}

                        <span
                          style={{
                            backgroundColor: divBadgeBg,
                            border: `1px solid ${divBadgeBorder}`,
                            color: divBadgeFg,
                            padding: "3px 10px",
                            borderRadius: 999,
                            fontFamily: FONTS.mono,
                            fontWeight: 800,
                            fontSize: 15.5,
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          }}
                        >
                          {!isRedundantSlotBadge
                            ? r.stepLabel
                            : `${r.division} · ${r.stepLabel}`}
                        </span>
                      </>
                    );
                  })()}
                </div>

                <ArenaTierPill
                  tier={r.tier}
                  tierLabel={r.tierLabel}
                  fontSize={18}
                />
              </div>

              {/* Central Hero Showcase Stage: Large 3D Seated-Character + Painted-Kart Render */}
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  position: "relative",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  background: `radial-gradient(ellipse 78% 66% at 50% 56%, ${tierVisual.glow}, rgba(238, 243, 251, 0.72) 58%, rgba(255, 255, 255, 0.96) 100%)`,
                  overflow: "hidden",
                }}
              >
                {/* Studio Podium Contact Shadow */}
                <div
                  style={{
                    position: "absolute",
                    bottom: 10,
                    left: "14%",
                    right: "14%",
                    height: 26,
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
                      height: "95%",
                      objectFit: "contain",
                      position: "relative",
                      zIndex: 2,
                      filter: "drop-shadow(0 12px 16px rgba(5, 9, 20, 0.18))",
                    }}
                  />
                ) : (
                  <ArenaDriverBadge
                    seed={r.name}
                    slot={r.slot}
                    division={r.division}
                    accentColor={tierVisual.accent}
                    avatarSrc={r.avatarSrc}
                    size={136}
                  />
                )}
              </div>

              {/* Bottom Identity Footer: Player Name + Rating & Character + Chinese Kart Name */}
              <div
                style={{
                  padding: "11px 16px 13px",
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
                    gap: 10,
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: cols <= 2 ? 40 : 32,
                      lineHeight: 1.1,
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
                      fontSize: cols <= 2 ? 26 : 21,
                      letterSpacing: "-0.02em",
                      color: r.slot === 1 ? COLORS.cobalt : COLORS.inkBody,
                      flexShrink: 0,
                    }}
                  >
                    {r.statPrimary}
                  </span>
                </div>

                <div
                  style={{
                    marginTop: 7,
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    minWidth: 0,
                  }}
                >
                  {r.driverName ? (
                    <span
                      style={{
                        backgroundColor: COLORS.obsidian,
                        color: "#FFFFFF",
                        borderLeft: `3px solid ${tierVisual.accent}`,
                        padding: "2px 9px",
                        fontFamily: FONTS.sans,
                        fontWeight: 800,
                        fontSize: cols <= 2 ? 19 : 16.5,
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
                      fontSize: cols <= 2 ? 21 : 18,
                      lineHeight: 1.25,
                      color: COLORS.inkBody,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.kart}
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      )}
    </AbsoluteFill>
  );
};
