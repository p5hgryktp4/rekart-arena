import React from "react";
import {
  AbsoluteFill,
  Img,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import { P5TournamentGroupSummary, P5TournamentProgressNode } from "../p5/tournament-types";
import {
  P5CtaInfo,
  P5EventInfo,
  P5FormatInfo,
  P5RacerItem,
  P5TrackInfo,
  computeP5CountdownStepFrames,
} from "../p5/types";
import { COLORS, FONTS, SPRING_POP, SPRING_SMOOTH, SPRING_SNAPPY } from "../theme";
import {
  ARENA_SHADOWS,
  ArenaDriverBadge,
  ArenaStudioBackground,
  ArenaTopbar,
  ArenaVermilionDot,
  ensureHttpsUrl,
} from "./ArenaPrimitives";

const OFFICIAL_TIER_LADDER = [
  { id: "bronze", label: "青铜", color: "#D97706" },
  { id: "silver", label: "白银", color: "#64748B" },
  { id: "gold", label: "黄金", color: "#EAB308" },
  { id: "platinum", label: "铂金", color: "#14B8A6" },
  { id: "diamond", label: "钻石", color: "#0284C7" },
  { id: "challenger", label: "王者", color: "#0044FF" },
] as const;

/**
 * Act 1 (Official Arena Portal Style): Rich, Full-Density Hero & Anodized Obsidian Workbench.
 * Mirrors `.hero-stage` + `.flow-strip` + `.demo-kbd-card` + `.tier-ladder-card` + `.workbench-shell`
 * on `https://arena.rekart.racing`.
 */
export const ArenaAct1CallingCard: React.FC<{
  event: P5EventInfo;
  track: P5TrackInfo;
  totalEntrants?: number;
  totalMatches?: number;
  progressNodes?: P5TournamentProgressNode[];
}> = ({ event, track, totalEntrants = 8, totalMatches = 1, progressNodes }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const leftIn = spring({
    frame,
    fps,
    config: SPRING_SNAPPY,
  });
  const archIn = spring({
    frame: frame - Math.round(fps * 0.12),
    fps,
    config: SPRING_SNAPPY,
  });
  const metricsIn = spring({
    frame: frame - Math.round(fps * 0.2),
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

  // Animated 7-Key Driving Cycle (mirrors `evaluateDrivingDemoFrame` on `arena.rekart.racing`)
  const cyclePhase = Math.floor(frame / 18) % 4;
  const activeKeys = {
    up: true,
    left: cyclePhase === 1 || cyclePhase === 2,
    right: cyclePhase === 3,
    down: false,
    shift: cyclePhase === 1,
    ctrl: cyclePhase === 0 || cyclePhase === 3,
    exceed: cyclePhase === 2,
  };

  const isMultiMatch = totalEntrants > 8 || totalMatches > 1;
  const heroLeadText = isMultiMatch
    ? `${totalEntrants} 支实时闭环 AI 战队蛇形分组集结 · 统一 8ms (${track.physicsHz || 125}Hz) 确定性竞速物理，多车真实碰撞、尾流与氮气超载全开，共 ${totalMatches} 局硬核决冠。`
    : `8 台实时闭环 AI 同场混战 · 人类车手同款 7 键操控与 8ms (${track.physicsHz || 125}Hz) 确定性物理步长，严禁背板脚本，全量开放 .ksvx 24 列遥测对拍。`;

  const scanY = 12 + ((frame * 1.6) % 76);
  const chartReveal = interpolate(frame, [6, Math.round(fps * 1.1)], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={event.roundLabel}
        progressNodes={progressNodes}
      />

      {/* Left Full-Density Hero Column (`x = 52..1036`, `y = 110..1044`) */}
      <div
        style={{
          position: "absolute",
          left: 52,
          top: 110,
          width: 984,
          bottom: 36,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          gap: 16,
          zIndex: 35,
        }}
      >
        {/* Module 1: Hero Masthead, Lead Description & Official Portal Bar */}
        <div
          style={{
            backgroundColor: "rgba(255, 255, 255, 0.88)",
            border: `1px solid ${COLORS.ruleStrong}`,
            borderTop: `5px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: "22px 28px 24px",
            opacity: interpolate(leftIn, [0, 1], [0, 1]),
            transform: `translateY(${interpolate(leftIn, [0, 1], [24, 0]).toFixed(1)}px)`,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              marginBottom: 14,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "5px 14px",
                  borderRadius: 999,
                  backgroundColor: COLORS.emeraldSoft,
                  border: `1px solid ${COLORS.emeraldBorder}`,
                  color: COLORS.emeraldInk,
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 16,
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
                LIVE CLOSED-LOOP AI RACING
              </span>

              <span
                style={{
                  padding: "5px 14px",
                  borderRadius: 999,
                  backgroundColor: COLORS.cobaltSoft,
                  border: `1px solid ${COLORS.cobaltBorder}`,
                  color: COLORS.cobalt,
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 16,
                }}
              >
                {totalEntrants} CONTENDERS · {totalMatches}{" "}
                {totalMatches > 1 ? "MATCHES" : "MATCH"}
              </span>
            </div>

            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 15,
                letterSpacing: "0.06em",
                color: COLORS.inkMuted,
              }}
            >
              {event.eyebrow}
            </span>
          </div>

          {/* Giant Official Portal Headline + Skewed Vermilion Square */}
          <div
            style={{
              fontFamily: FONTS.sans,
              fontWeight: 900,
              fontSize: 114,
              lineHeight: 1.03,
              letterSpacing: "-0.038em",
              color: COLORS.ink,
            }}
          >
            {event.title}
            <ArenaVermilionDot size={22} />
          </div>

          {/* Portal `.hero-lead` Narrative Subtitle */}
          <div
            style={{
              marginTop: 14,
              fontFamily: FONTS.sans,
              fontWeight: 700,
              fontSize: 22,
              lineHeight: 1.44,
              color: COLORS.inkBody,
            }}
          >
            {heroLeadText}
          </div>

          {/* Official Website Console Bar + Open Competition Pillars */}
          {siteUrl ? (
            <div
              style={{
                marginTop: 18,
                display: "flex",
                alignItems: "stretch",
                gap: 12,
              }}
            >
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  backgroundColor: COLORS.cobalt,
                  color: "#FFFFFF",
                  padding: "10px 18px",
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 19,
                  boxShadow: ARENA_SHADOWS.cobalt,
                }}
              >
                官方赛事门户 →
              </div>

              <div
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  backgroundColor: COLORS.obsidian,
                  borderLeft: `4px solid ${COLORS.emerald}`,
                  padding: "10px 20px",
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 25,
                    color: "#FFFFFF",
                    letterSpacing: "0.01em",
                  }}
                >
                  {siteUrl}
                </span>
                <span
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 800,
                    fontSize: 16,
                    color: "#6EE7B7",
                  }}
                >
                  免费开源参赛 · TEE 硬件加密保护
                </span>
              </div>
            </div>
          ) : null}
        </div>

        {/* Module 2: Portal Closed-Loop Control Pipeline + Live 7-Key Action Deck (`.flow-strip` + `.demo-kbd-card`) */}
        <div
          style={{
            backgroundColor: COLORS.ceramic,
            border: `1px solid ${COLORS.ruleStrong}`,
            borderLeft: `5px solid ${COLORS.emerald}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: "16px 24px",
            display: "flex",
            alignItems: "center",
            gap: 22,
            opacity: interpolate(archIn, [0, 1], [0, 1]),
            transform: `translateY(${interpolate(archIn, [0, 1], [22, 0]).toFixed(1)}px)`,
          }}
        >
          {/* Left: 3-Stage Closed-Loop Execution Flow */}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                marginBottom: 12,
              }}
            >
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 900,
                  fontSize: 15,
                  letterSpacing: "0.07em",
                  color: COLORS.cobalt,
                }}
              >
                LIVE DECISION LOOP // 实时闭环竞技链路
              </span>
              <span
                style={{
                  backgroundColor: COLORS.studio,
                  border: `1px solid ${COLORS.ruleStrong}`,
                  color: COLORS.inkBody,
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 14,
                  padding: "2px 10px",
                  borderRadius: 999,
                }}
              >
                ZERO TAS
              </span>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, 1fr)",
                gap: 10,
              }}
            >
              {[
                {
                  num: "01",
                  title: "125Hz 物理感知",
                  sub: "位姿·速度·邻车尾流",
                  accent: COLORS.cobalt,
                },
                {
                  num: "02",
                  title: "断网沙盒推理",
                  sub: "单车隔离 P99 ≤ 5ms",
                  accent: COLORS.emerald,
                },
                {
                  num: "03",
                  title: "同源 7 键回写",
                  sub: "零和战力 & 晋级结算",
                  accent: COLORS.vermilion,
                },
              ].map((st) => (
                <div
                  key={st.num}
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1px solid ${COLORS.ruleStrong}`,
                    borderTop: `3px solid ${st.accent}`,
                    padding: "10px 12px",
                  }}
                >
                  <div
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 14,
                      color: st.accent,
                    }}
                  >
                    STEP {st.num}
                  </div>
                  <div
                    style={{
                      marginTop: 3,
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 19,
                      color: COLORS.ink,
                    }}
                  >
                    {st.title}
                  </div>
                  <div
                    style={{
                      marginTop: 2,
                      fontFamily: FONTS.sans,
                      fontWeight: 600,
                      fontSize: 14,
                      color: COLORS.inkMuted,
                    }}
                  >
                    {st.sub}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Right: Official 7-Key Action Space Deck (`.demo-kbd-card` from `arena/portal/app.js`) */}
          <div
            style={{
              width: 332,
              flexShrink: 0,
              backgroundColor: COLORS.obsidian,
              borderTop: `3px solid ${COLORS.cobalt}`,
              padding: "12px 16px",
              display: "flex",
              flexDirection: "column",
              gap: 10,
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
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 14,
                  letterSpacing: "0.06em",
                  color: "#93C5FD",
                }}
              >
                7-KEY ACTION SPACE
              </span>
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 800,
                  fontSize: 13,
                  color: "#6EE7B7",
                }}
              >
                人机同源 7 键
              </span>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              {/* Left Modifiers: SHIFT / CTRL / X */}
              <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1 }}>
                <div
                  style={{
                    backgroundColor: activeKeys.shift
                      ? COLORS.cobalt
                      : COLORS.obsidian2,
                    border: `1px solid ${
                      activeKeys.shift ? "#93C5FD" : COLORS.ruleDarkStrong
                    }`,
                    padding: "5px 10px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 14,
                      color: "#FFFFFF",
                    }}
                  >
                    SHIFT
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 700,
                      fontSize: 13,
                      color: activeKeys.shift ? "#FFFFFF" : "#94A3B8",
                    }}
                  >
                    漂移
                  </span>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                  <div
                    style={{
                      backgroundColor: activeKeys.ctrl
                        ? COLORS.vermilion
                        : COLORS.obsidian2,
                      border: `1px solid ${
                        activeKeys.ctrl ? "#FCA5A5" : COLORS.ruleDarkStrong
                      }`,
                      padding: "5px 8px",
                      textAlign: "center",
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 13,
                      color: "#FFFFFF",
                    }}
                  >
                    CTRL 氮
                  </div>
                  <div
                    style={{
                      backgroundColor: activeKeys.exceed
                        ? COLORS.emerald
                        : COLORS.obsidian2,
                      border: `1px solid ${
                        activeKeys.exceed ? "#A7F3D0" : COLORS.ruleDarkStrong
                      }`,
                      padding: "5px 8px",
                      textAlign: "center",
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 13,
                      color: "#FFFFFF",
                    }}
                  >
                    X 超载
                  </div>
                </div>
              </div>

              {/* Right Arrow Cluster: ↑ ← ↓ → */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, 38px)",
                  gridTemplateRows: "repeat(2, 34px)",
                  gap: 5,
                }}
              >
                <div />
                <div
                  style={{
                    backgroundColor: activeKeys.up
                      ? COLORS.cobalt
                      : COLORS.obsidian2,
                    border: `1px solid ${
                      activeKeys.up ? "#93C5FD" : COLORS.ruleDarkStrong
                    }`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 17,
                    color: "#FFFFFF",
                  }}
                >
                  ↑
                </div>
                <div />
                {(
                  [
                    ["←", activeKeys.left],
                    ["↓", activeKeys.down],
                    ["→", activeKeys.right],
                  ] as const
                ).map(([arrow, on]) => (
                  <div
                    key={arrow}
                    style={{
                      backgroundColor: on ? COLORS.cobalt : COLORS.obsidian2,
                      border: `1px solid ${
                        on ? "#93C5FD" : COLORS.ruleDarkStrong
                      }`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 17,
                      color: "#FFFFFF",
                    }}
                  >
                    {arrow}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Module 3: 4-Card Telemetry Spec Grid + Official 6-Tier Ladder Bar */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 12,
            opacity: interpolate(metricsIn, [0, 1], [0, 1]),
            transform: `translateY(${interpolate(metricsIn, [0, 1], [20, 0]).toFixed(1)}px)`,
          }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(4, 1fr)",
              gap: 14,
            }}
          >
            {[
              {
                code: "PHYSICS CORE",
                value: `8ms / ${track.physicsHz || 125}Hz`,
                desc: "确定性竞速物理步长",
                accent: COLORS.cobalt,
              },
              {
                code: "SIM THROUGHPUT",
                value: "200,000×",
                desc: "单机极速无头并行训车",
                accent: COLORS.emerald,
              },
              {
                code: "TRACK CATALOG",
                value: "141 张",
                desc: "官方竞速图池与热门榜",
                accent: COLORS.vermilion,
              },
              {
                code: "OPEN AUDIT",
                value: ".KSVX 24列",
                desc: "逐帧位姿与按键可验证",
                accent: COLORS.amber,
              },
            ].map((m) => (
              <div
                key={m.code}
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `1px solid ${COLORS.ruleStrong}`,
                  borderTop: `4px solid ${m.accent}`,
                  padding: "14px 16px",
                  boxShadow: ARENA_SHADOWS.card,
                }}
              >
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 13,
                    letterSpacing: "0.07em",
                    color: COLORS.inkMuted,
                  }}
                >
                  {m.code}
                </div>
                <div
                  style={{
                    marginTop: 5,
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 27,
                    letterSpacing: "-0.02em",
                    color: COLORS.ink,
                  }}
                >
                  {m.value}
                </div>
                <div
                  style={{
                    marginTop: 4,
                    fontFamily: FONTS.sans,
                    fontWeight: 700,
                    fontSize: 16,
                    color: COLORS.inkBody,
                  }}
                >
                  {m.desc}
                </div>
              </div>
            ))}
          </div>

          {/* Official 6-Tier Ladder Strip (`.tier-ladder-card` from `arena/portal/app.js`) */}
          <div
            style={{
              backgroundColor: COLORS.ceramic,
              border: `1px solid ${COLORS.ruleStrong}`,
              padding: "10px 20px",
              boxShadow: ARENA_SHADOWS.card,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 15,
                letterSpacing: "0.06em",
                color: COLORS.inkBody,
              }}
            >
              OFFICIAL TIERS // 六档段位与 1500 零和战力分
            </span>

            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              {OFFICIAL_TIER_LADDER.map((tier) => (
                <span
                  key={tier.id}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 12px",
                    borderRadius: 999,
                    backgroundColor: COLORS.studio,
                    border: `1px solid ${COLORS.ruleStrong}`,
                    fontFamily: FONTS.sans,
                    fontWeight: 800,
                    fontSize: 15,
                    color: COLORS.ink,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      backgroundColor: tier.color,
                    }}
                  />
                  {tier.label}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Right Column: Anodized Obsidian `.workbench-shell` 2D Circuit + Telemetry Console (`x = 1062..1868`) */}
      <div
        style={{
          position: "absolute",
          right: 52,
          top: 110,
          width: 806,
          bottom: 36,
          backgroundColor: COLORS.obsidian,
          border: "1px solid rgba(5, 9, 20, 0.32)",
          borderTop: `5px solid ${COLORS.cobalt}`,
          boxShadow: ARENA_SHADOWS.obsidian,
          display: "flex",
          flexDirection: "column",
          zIndex: 34,
          opacity: interpolate(rightIn, [0, 1], [0, 1]),
          transform: `translateX(${interpolate(rightIn, [0, 1], [64, 0]).toFixed(1)}px)`,
        }}
      >
        {/* Workbench Topbar */}
        <div
          style={{
            padding: "14px 24px",
            backgroundColor: COLORS.obsidian2,
            borderBottom: `1px solid ${COLORS.ruleDarkStrong}`,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span
              style={{
                width: 10,
                height: 10,
                backgroundColor: COLORS.cobalt,
                display: "inline-block",
              }}
            />
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 18,
                letterSpacing: "0.06em",
                color: "#93C5FD",
              }}
            >
              WORKBENCH // TARGET CIRCUIT · {track.id}
            </span>
          </div>

          <span
            style={{
              backgroundColor: "rgba(0, 196, 122, 0.16)",
              border: "1px solid rgba(52, 211, 153, 0.38)",
              color: "#6EE7B7",
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 15,
              padding: "4px 12px",
            }}
          >
            ● .1S PURE-VECTOR 2D
          </span>
        </div>

        {/* Track Title & Circuit Spec Row */}
        <div
          style={{
            padding: "18px 24px 14px",
            borderBottom: `1px solid ${COLORS.ruleDark}`,
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: 16,
          }}
        >
          <div>
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 46,
                lineHeight: 1.08,
                color: "#FFFFFF",
              }}
            >
              {track.name}
            </div>
            <div
              style={{
                marginTop: 6,
                fontFamily: FONTS.mono,
                fontWeight: 700,
                fontSize: 16,
                letterSpacing: "0.05em",
                color: "#94A3B8",
              }}
            >
              {track.subName || track.id.toUpperCase()} ·{" "}
              {track.theme || "OFFICIAL SPEED CIRCUIT"}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
            <span
              style={{
                backgroundColor: "rgba(0, 68, 255, 0.28)",
                border: `1px solid ${COLORS.cobalt}`,
                color: "#FFFFFF",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 19,
                padding: "6px 14px",
              }}
            >
              {track.laps} LAPS
            </span>
            <span
              style={{
                backgroundColor: "rgba(255, 255, 255, 0.08)",
                border: `1px solid ${COLORS.ruleDarkStrong}`,
                color: COLORS.amber,
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 19,
                padding: "6px 14px",
                letterSpacing: "0.06em",
              }}
            >
              {"★".repeat(starsCount)}
            </span>
          </div>
        </div>

        {/* Pure-Vector 2D Top-Down Spline Viewport with HUD Telemetry Overlays */}
        <div
          style={{
            flex: 1,
            position: "relative",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px 24px",
            overflow: "hidden",
          }}
        >
          {/* Subtle animated radar scanline */}
          <div
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: `${scanY}%`,
              height: 2,
              background:
                "linear-gradient(90deg, transparent 0%, rgba(56, 189, 248, 0.28) 50%, transparent 100%)",
              pointerEvents: "none",
            }}
          />

          {/* Top-Left & Bottom-Right HUD Telemetry Tags */}
          <div
            style={{
              position: "absolute",
              top: 14,
              left: 20,
              fontFamily: FONTS.mono,
              fontWeight: 700,
              fontSize: 14,
              color: "#64748B",
              letterSpacing: "0.06em",
            }}
          >
            SPLINE ΔS = 2.00M · OVERPASS Z-SORTED
          </div>
          <div
            style={{
              position: "absolute",
              bottom: 12,
              right: 20,
              fontFamily: FONTS.mono,
              fontWeight: 700,
              fontSize: 14,
              color: "#6EE7B7",
              letterSpacing: "0.06em",
            }}
          >
            COLLISION + SLIPSTREAM + EXCEED: ON
          </div>

          <Img
            src={resolveAssetSrc(minimapSrc)}
            style={{
              width: "94%",
              height: "94%",
              objectFit: "contain",
            }}
          />
        </div>

        {/* Docked Bottom Workbench Telemetry Curve & Observation Sampler Chips (mirrors `renderWorkbenchChartSvg` in `app.js`) */}
        <div
          style={{
            height: 212,
            backgroundColor: COLORS.obsidian2,
            borderTop: `1px solid ${COLORS.ruleDarkStrong}`,
            padding: "14px 24px 16px",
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
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span
                style={{
                  backgroundColor: "rgba(0, 68, 255, 0.24)",
                  border: `1px solid ${COLORS.cobalt}`,
                  color: "#93C5FD",
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 13,
                  padding: "2px 9px",
                }}
              >
                TELEMETRY STREAM
              </span>
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 800,
                  fontSize: 16,
                  color: "#E2E8F0",
                }}
              >
                实时观测特征与速度/集气曲线
              </span>
            </div>

            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 15,
                color: "#38BDF8",
              }}
            >
              PEAK ~268 KM/H · 125HZ
            </span>
          </div>

          {/* SVG Dual Telemetry Waveform */}
          <svg
            viewBox="0 0 756 96"
            width="100%"
            height="96"
            fill="none"
            style={{ display: "block" }}
          >
            <line
              x1="0"
              y1="22"
              x2="756"
              y2="22"
              stroke="rgba(255,255,255,0.08)"
              strokeDasharray="5 5"
            />
            <line
              x1="0"
              y1="54"
              x2="756"
              y2="54"
              stroke="rgba(255,255,255,0.08)"
              strokeDasharray="5 5"
            />
            <line
              x1="0"
              y1="86"
              x2="756"
              y2="86"
              stroke="rgba(255,255,255,0.14)"
            />
            <defs>
              <linearGradient id="arena-wb-emerald" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#00C47A" stopOpacity="0.32" />
                <stop offset="100%" stopColor="#00C47A" stopOpacity="0.02" />
              </linearGradient>
              <clipPath id="arena-wb-clip">
                <rect
                  x="0"
                  y="0"
                  width={Math.round(756 * chartReveal)}
                  height="96"
                />
              </clipPath>
            </defs>
            <g clipPath="url(#arena-wb-clip)">
              <path
                d="M 4 82 C 78 76, 132 58, 206 48 C 282 38, 344 52, 424 32 C 508 14, 612 22, 748 12 L 748 86 L 4 86 Z"
                fill="url(#arena-wb-emerald)"
              />
              <path
                d="M 4 82 C 78 76, 132 58, 206 48 C 282 38, 344 52, 424 32 C 508 14, 612 22, 748 12"
                stroke="#00C47A"
                strokeWidth="3"
                strokeLinecap="round"
              />
              <path
                d="M 4 76 C 92 70, 168 62, 248 56 C 334 49, 430 42, 536 30 C 622 22, 690 26, 748 20"
                stroke="#38BDF8"
                strokeWidth="2.2"
                strokeDasharray="7 5"
                strokeLinecap="round"
              />
              <circle
                cx="748"
                cy="12"
                r="4.5"
                fill="#00C47A"
                stroke="#050914"
                strokeWidth="2"
              />
            </g>
          </svg>

          {/* Portal Observation Sampler Chips */}
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {[
              { label: "赛道中心线进度", active: true },
              { label: "1D-LiDAR 边界射线", active: true },
              { label: "前方路点曲率", active: false },
              { label: "8车碰撞/尾流感知", active: true },
            ].map((chip) => (
              <span
                key={chip.label}
                style={{
                  padding: "4px 12px",
                  borderRadius: 999,
                  backgroundColor: chip.active
                    ? "rgba(0, 68, 255, 0.24)"
                    : "rgba(255, 255, 255, 0.05)",
                  border: `1px solid ${
                    chip.active ? COLORS.cobalt : COLORS.ruleDarkStrong
                  }`,
                  fontFamily: FONTS.sans,
                  fontWeight: 700,
                  fontSize: 14,
                  color: chip.active ? "#DBEAFE" : "#94A3B8",
                }}
              >
                {chip.label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

/**
 * Act 2 (Official Arena Portal Style): Architectural 2x2 Rule Cards + Neat 2-Char-Per-Row "赛制法则".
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
  const ruleAccents = [COLORS.cobalt, COLORS.vermilion, COLORS.emerald, COLORS.amber];

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={format.boardBadge}
        progressNodes={progressNodes}
      />

      {/* Left `.page-intro` Section Intro Column (`x = 56..556`) */}
      <div
        style={{
          position: "absolute",
          left: 56,
          top: 146,
          width: 496,
          bottom: 96,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          zIndex: 35,
          opacity: interpolate(introIn, [0, 1], [0, 1]),
          transform: `translateX(${interpolate(introIn, [0, 1], [-36, 0]).toFixed(1)}px)`,
        }}
      >
        <div>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 19,
              letterSpacing: "0.08em",
              color: COLORS.cobalt,
              marginBottom: 18,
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
                fontSize: 132,
                lineHeight: 1.06,
                letterSpacing: "-0.02em",
                color: COLORS.ink,
              }}
            >
              <div>{headingChars.slice(0, 2).join("")}</div>
              <div>
                {headingChars.slice(2, 4).join("")}
                <ArenaVermilionDot size={24} />
              </div>
            </div>
          ) : (
            <div
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 102,
                lineHeight: 1.06,
                letterSpacing: "-0.03em",
                color: COLORS.ink,
              }}
            >
              {cleanHeading}
              <ArenaVermilionDot size={22} />
            </div>
          )}

          <div
            style={{
              marginTop: 26,
              display: "inline-block",
              backgroundColor: COLORS.cobaltSoft,
              border: `1.5px solid ${COLORS.cobaltBorder}`,
              color: COLORS.cobalt,
              padding: "10px 20px",
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 20,
            }}
          >
            {format.boardBadge}
          </div>
        </div>

        {/* Obsidian Fair-Play & Determinism Assurance Console */}
        <div
          style={{
            backgroundColor: COLORS.obsidian,
            borderTop: `4px solid ${COLORS.emerald}`,
            padding: "22px 26px",
            boxShadow: ARENA_SHADOWS.obsidian,
          }}
        >
          <div
            style={{
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 16,
              letterSpacing: "0.08em",
              color: "#6EE7B7",
            }}
          >
            VERIFIED FAIR PLAY · 公平性技术保障
          </div>
          <div
            style={{
              marginTop: 8,
              fontFamily: FONTS.sans,
              fontWeight: 700,
              fontSize: 21,
              lineHeight: 1.45,
              color: "#E2E8F0",
            }}
          >
            全员共享确定性物理内核与公开 .ksvx 遥测验证，零背板脚本、零信息泄露。
          </div>
        </div>
      </div>

      {/* Right 2x2 Architectural Rule Cards (`x = 592..1864`) */}
      <div
        style={{
          position: "absolute",
          left: 592,
          right: 56,
          top: 146,
          bottom: 96,
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gridTemplateRows: "1fr 1fr",
          gap: 24,
          zIndex: 35,
        }}
      >
        {format.rules.slice(0, 4).map((rule, idx) => {
          const cardIn = spring({
            frame: frame - Math.round(fps * (0.08 + idx * 0.09)),
            fps,
            config: SPRING_POP,
          });
          const accent = ruleAccents[idx % ruleAccents.length];

          return (
            <div
              key={rule.code || idx}
              style={{
                backgroundColor: COLORS.ceramic,
                border: `1px solid ${COLORS.ruleStrong}`,
                borderTop: `5px solid ${accent}`,
                boxShadow: ARENA_SHADOWS.card,
                padding: "30px 34px",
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
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontStyle: "italic",
                    fontWeight: 900,
                    fontSize: 44,
                    lineHeight: 1,
                    color: accent,
                  }}
                >
                  {rule.code}
                </span>

                <span
                  style={{
                    backgroundColor: COLORS.studio,
                    border: `1px solid ${COLORS.ruleStrong}`,
                    color: COLORS.ink,
                    padding: "6px 16px",
                    borderRadius: 999,
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 18,
                  }}
                >
                  {rule.badge}
                </span>
              </div>

              <div>
                <div
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 38,
                    lineHeight: 1.18,
                    letterSpacing: "-0.02em",
                    color: COLORS.ink,
                  }}
                >
                  {rule.title}
                </div>
                <div
                  style={{
                    marginTop: 12,
                    fontFamily: FONTS.sans,
                    fontWeight: 600,
                    fontSize: 22,
                    lineHeight: 1.45,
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

      {/* Bottom Clean Telemetry Ticker Bar */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 52,
          backgroundColor: COLORS.obsidian,
          borderTop: `2px solid ${COLORS.cobalt}`,
          padding: "0 56px",
          display: "flex",
          alignItems: "center",
          zIndex: 40,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            fontFamily: FONTS.mono,
            fontWeight: 800,
            fontSize: 17,
            letterSpacing: "0.08em",
            color: "#93C5FD",
            whiteSpace: "nowrap",
          }}
        >
          {format.footerTicker}
        </div>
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
        stageBadge={`${totalEntrants} 强蛇形分组总览 · TOURNAMENT BRACKET`}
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
        {/* Left Adaptive 2/3/4-Group `.lb-stage` Ceramic Cards (Kart labels omitted -> large entrant names!) */}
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
              各初赛组优胜者直接锁定总决赛发车位，最终一局定总冠军。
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
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 18,
              color: "#FFFFFF",
            }}
          >
            {totalEntrants} ENTRANTS · {totalMatches} MATCHES
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

/**
 * Contender Starting Grid Wave (`1..4` cars per wave, `4.4s–4.8s` hold).
 * Displays Chinese kart names + raw ID (`光明骑士 迅 (whiteknightxun)`), division/step pills,
 * qualifier origin badges (`A组 #1`), tier chips, and pre-race telemetry/ratings.
 */
export const ArenaContenderWaveScene: React.FC<{
  waveRacers: P5RacerItem[];
  waveIndex: number;
  totalWaves: number;
  event: P5EventInfo;
  stageBadge?: string;
  subBadge?: string;
  progressNodes?: P5TournamentProgressNode[];
}> = ({
  waveRacers,
  waveIndex,
  totalWaves,
  event,
  stageBadge,
  subBadge,
  progressNodes,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const resolvedStageBadge =
    stageBadge ||
    (totalWaves > 1
      ? `参赛阵容 · STARTING GRID (WAVE ${waveIndex + 1}/${totalWaves})`
      : "参赛阵容 · STARTING GRID");

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={event}
        stageBadge={resolvedStageBadge}
        subBadge={subBadge}
        progressNodes={progressNodes}
      />

      <div
        style={{
          position: "absolute",
          top: 118,
          bottom: 38,
          left: 56,
          right: 56,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          gap: 18,
          zIndex: 35,
        }}
      >
        {waveRacers.map((r, idx) => {
          const slide = spring({
            frame: frame - Math.round(fps * (0.04 + idx * 0.08)),
            fps,
            config: SPRING_POP,
          });

          const tierAccent =
            r.slot === 1 || r.highlight
              ? COLORS.cobalt
              : r.tier === "challenger"
                ? COLORS.amber
                : r.tier === "diamond"
                  ? COLORS.sky
                  : COLORS.emerald;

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
                flex: 1,
                maxHeight: 206,
                backgroundColor: COLORS.ceramic,
                border: `1px solid ${COLORS.ruleStrong}`,
                borderLeft: `7px solid ${tierAccent}`,
                boxShadow: ARENA_SHADOWS.card,
                padding: "0 30px",
                display: "flex",
                alignItems: "center",
                gap: 24,
                opacity: interpolate(slide, [0, 1], [0, 1]),
                transform: `translateX(${interpolate(slide, [0, 1], [96, 0]).toFixed(1)}px)`,
              }}
            >
              {/* Grid Slot Block */}
              <div
                style={{
                  width: 86,
                  height: 86,
                  backgroundColor: r.slot === 1 ? COLORS.cobalt : COLORS.obsidian,
                  color: "#FFFFFF",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 700,
                    fontSize: 14,
                    letterSpacing: "0.08em",
                    color: r.slot === 1 ? "#DBEAFE" : "#94A3B8",
                  }}
                >
                  GRID
                </span>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 36,
                    lineHeight: 1,
                  }}
                >
                  P{r.slot}
                </span>
              </div>

              {/* Driver Telemetry Avatar */}
              <ArenaDriverBadge
                seed={r.name}
                slot={r.slot}
                division={r.division}
                accentColor={tierAccent}
                avatarSrc={r.avatarSrc}
                size={112}
              />

              {/* Main Identity, Origin, Tier & Chinese Kart Name (+ Raw ID) */}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 14,
                    flexWrap: "nowrap",
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 46,
                      lineHeight: 1.08,
                      letterSpacing: "-0.025em",
                      color: COLORS.ink,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.name}
                  </span>

                  {/* Portal `.lb-tag-pill` */}
                  <span
                    style={{
                      backgroundColor: divBadgeBg,
                      border: `1px solid ${divBadgeBorder}`,
                      color: divBadgeFg,
                      padding: "4px 14px",
                      borderRadius: 999,
                      fontFamily: FONTS.mono,
                      fontWeight: 800,
                      fontSize: 18,
                      flexShrink: 0,
                    }}
                  >
                    {r.division} · {r.stepLabel}
                  </span>

                  {r.originBadge ? (
                    <span
                      style={{
                        backgroundColor: COLORS.emeraldSoft,
                        border: `1px solid ${COLORS.emeraldBorder}`,
                        color: COLORS.emeraldInk,
                        padding: "4px 14px",
                        borderRadius: 999,
                        fontFamily: FONTS.sans,
                        fontWeight: 800,
                        fontSize: 18,
                        flexShrink: 0,
                      }}
                    >
                      ★ {r.originBadge}
                    </span>
                  ) : null}

                  {r.tierLabel ? (
                    <span
                      style={{
                        backgroundColor: COLORS.studio,
                        border: `1px solid ${COLORS.ruleStrong}`,
                        color: COLORS.inkBody,
                        padding: "4px 14px",
                        borderRadius: 999,
                        fontFamily: FONTS.sans,
                        fontWeight: 800,
                        fontSize: 17,
                        flexShrink: 0,
                      }}
                    >
                      {r.tierLabel}
                    </span>
                  ) : null}
                </div>

                {/* Row 2: Chinese Kart Name + Raw ID (`光明骑士 迅 (whiteknightxun)`) + Model Archetype */}
                <div
                  style={{
                    marginTop: 12,
                    display: "flex",
                    alignItems: "center",
                    gap: 14,
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 10,
                      backgroundColor: COLORS.studio,
                      border: `1px solid ${COLORS.ruleStrong}`,
                      borderLeft: `4px solid ${COLORS.cobalt}`,
                      padding: "6px 16px",
                      fontFamily: FONTS.sans,
                      fontWeight: 800,
                      fontSize: 23,
                      color: COLORS.ink,
                    }}
                  >
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 800,
                        fontSize: 15,
                        color: COLORS.cobalt,
                        letterSpacing: "0.06em",
                      }}
                    >
                      KART
                    </span>
                    {r.kart}
                  </span>

                  {r.archetype ? (
                    <span
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 700,
                        fontSize: 19,
                        color: COLORS.inkMuted,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {r.archetype}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* Right Telemetry Rating / Pre-Race Stat Block */}
              <div
                style={{
                  textAlign: "right",
                  paddingLeft: 24,
                  borderLeft: `1px solid ${COLORS.rule}`,
                  minWidth: 220,
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 40,
                    letterSpacing: "-0.02em",
                    color: r.slot === 1 ? COLORS.cobalt : COLORS.ink,
                  }}
                >
                  {r.statPrimary}
                </div>
                {r.statSecondary ? (
                  <div
                    style={{
                      marginTop: 4,
                      fontFamily: FONTS.mono,
                      fontWeight: 700,
                      fontSize: 18,
                      color: COLORS.inkMuted,
                    }}
                  >
                    {r.statSecondary}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

/**
 * Flagship APEX Motorsport Kinetic Telemetry Launch HUD (`3 -> 2 -> 1`, `0.90s`/digit = `2.70s` total).
 *
 * Replaces plain static countdown circles with:
 *   - Converging SVG perspective runway grid & shockwave impact rings
 *   - Skewed parallelogram 16-segment RPM LED chevron array (`skewX(±22deg)`)
 *   - Left 8-Sandbox Lockstep Readiness Matrix & Right Propulsion/Nitro Spool Gauges
 *   - Multi-ring counter-rotating optical tachometer + sculpted italic chromatic-offset numeral
 *   - Zero early background video preview; ends cleanly right after `"1"`
 */
export const ArenaCountdownScene: React.FC<{
  cta: P5CtaInfo;
  event: P5EventInfo;
  stageLabel?: string;
}> = ({ cta, event, stageLabel }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const stepFrames = computeP5CountdownStepFrames(fps, durationInFrames);
  const words = cta?.countdownWords || ["3", "2", "1"];
  const stepIdx = Math.min(2, Math.max(0, Math.floor(frame / stepFrames)));
  const localFrame = frame - stepIdx * stepFrames;
  const stepProgress = Math.min(1, Math.max(0, localFrame / Math.max(1, stepFrames)));

  const digitImpact = spring({
    frame: localFrame,
    fps,
    config: { damping: 13, stiffness: 260, mass: 0.62 },
  });

  const isRedline = stepIdx === 2;
  const primaryAccent =
    stepIdx === 0 ? COLORS.cobalt : stepIdx === 1 ? "#0066FF" : COLORS.vermilion;
  const secondaryAccent =
    stepIdx === 0 ? COLORS.sky : stepIdx === 1 ? COLORS.emerald : COLORS.amber;

  // 8 LED chevrons per side: 4 lit on "3", 6 lit on "2", all 8 redline blazing on "1"
  const litChevronsPerSide = stepIdx === 0 ? 4 : stepIdx === 1 ? 6 : 8;

  // Spool percentages across 3 -> 2 -> 1
  const baseRpmPct = stepIdx === 0 ? 54 : stepIdx === 1 ? 76 : 94;
  const liveRpmPct = Math.min(100, Math.round(baseRpmPct + stepProgress * 12));
  const liveNitroPct = Math.min(
    100,
    Math.round((stepIdx === 0 ? 48 : stepIdx === 1 ? 74 : 92) + stepProgress * 10)
  );

  const phaseMeta = [
    { code: "T-MINUS 03", tag: "SANDBOX LOCKSTEP SYNC", zh: "沙盒时钟同步锁定" },
    { code: "T-MINUS 02", tag: "TELEMETRY & 7-KEY ARMED", zh: "遥测总线与 7 键就绪" },
    { code: "T-MINUS 01", tag: "FULL THROTTLE · IGNITION", zh: "全油门增压 · 即将发车" },
  ][stepIdx];

  const outerR = 258;
  const innerR = 216;
  const outerCirc = 2 * Math.PI * outerR;
  const innerCirc = 2 * Math.PI * innerR;
  const shockScale = interpolate(localFrame, [0, Math.round(stepFrames * 0.72)], [0.76, 1.42], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const shockOpacity = interpolate(localFrame, [0, Math.round(stepFrames * 0.72)], [0.75, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const beatFlash = interpolate(localFrame, [0, 8], [0.22, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const fullSiteUrl = ensureHttpsUrl(
    event.siteUrl !== undefined ? event.siteUrl : "https://arena.rekart.racing"
  );

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.obsidian,
        overflow: "hidden",
      }}
    >
      {/* Top Laser Stripe */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 8,
          background: `linear-gradient(90deg, ${COLORS.cobalt} 0%, ${primaryAccent} 60%, ${COLORS.vermilion} 100%)`,
          zIndex: 95,
        }}
      />

      {/* Dynamic Core Atmospheric Bloom + Perspective Telemetry Runway Grid */}
      <svg
        viewBox="0 0 1920 1080"
        width="100%"
        height="100%"
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      >
        <defs>
          <radialGradient id="arena-cnt-bloom" cx="50%" cy="50%" r="52%">
            <stop
              offset="0%"
              stopColor={primaryAccent}
              stopOpacity={isRedline ? "0.34" : "0.26"}
            />
            <stop
              offset="48%"
              stopColor={COLORS.cobalt}
              stopOpacity="0.09"
            />
            <stop offset="100%" stopColor={COLORS.obsidian} stopOpacity="0" />
          </radialGradient>
        </defs>

        <rect width="1920" height="1080" fill="url(#arena-cnt-bloom)" />

        {/* Perspective Runway Converging Lines (Floor & Ceiling) */}
        {[-7, -5, -3, -1.5, -0.5, 0.5, 1.5, 3, 5, 7].map((k, idx) => (
          <g key={`persp-${idx}`} opacity="0.16">
            <line
              x1={960 + k * 42}
              y1={640}
              x2={960 + k * 270}
              y2={1080}
              stroke={isRedline ? "#FF6B57" : "#38BDF8"}
              strokeWidth="1.3"
            />
            <line
              x1={960 + k * 42}
              y1={440}
              x2={960 + k * 270}
              y2={0}
              stroke="#38BDF8"
              strokeWidth="1"
              opacity="0.65"
            />
          </g>
        ))}

        {/* Moving Horizontal Runway Depth Bars */}
        {[0, 1, 2, 3, 4, 5].map((rIdx) => {
          const t = ((frame * 0.045 + rIdx / 6) % 1);
          const yFloor = 650 + Math.pow(t, 1.85) * 430;
          return (
            <line
              key={`hbar-${rIdx}`}
              x1={120}
              y1={yFloor}
              x2={1800}
              y2={yFloor}
              stroke={primaryAccent}
              strokeOpacity={0.06 + t * 0.18}
              strokeWidth={1 + t * 1.4}
            />
          );
        })}

        {/* Architectural Hairline Crosshairs */}
        <line
          x1="0"
          y1="540"
          x2="1920"
          y2="540"
          stroke="rgba(255,255,255,0.07)"
          strokeWidth="1"
        />
        <line
          x1="960"
          y1="130"
          x2="960"
          y2="960"
          stroke="rgba(255,255,255,0.07)"
          strokeWidth="1"
        />
      </svg>

      {/* Beat Ignition Flash Scrim */}
      {beatFlash > 0.01 ? (
        <AbsoluteFill
          style={{
            backgroundColor: primaryAccent,
            opacity: beatFlash,
            pointerEvents: "none",
          }}
        />
      ) : null}

      {/* TOP ARCHITECTURAL RPM CHEVRON ARRAY (`y = 34..128`, replaces naive round circles) */}
      <div
        style={{
          position: "absolute",
          top: 34,
          left: 56,
          right: 56,
          height: 92,
          backgroundColor: "rgba(10, 18, 36, 0.92)",
          border: `1px solid ${COLORS.ruleDarkStrong}`,
          borderTop: `4px solid ${primaryAccent}`,
          boxShadow: ARENA_SHADOWS.obsidian,
          padding: "0 28px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 24,
          zIndex: 45,
        }}
      >
        {/* Left 8 Skewed RPM Chevrons (ignite inward -> outward) */}
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          {Array.from({ length: 8 }, (_, idx) => {
            const distFromCenter = 7 - idx;
            const lit = distFromCenter < litChevronsPerSide;
            const segColor =
              idx < 2
                ? COLORS.vermilion
                : idx < 4
                  ? COLORS.amber
                  : COLORS.cobalt;
            const activeFill = isRedline ? COLORS.vermilion : segColor;
            return (
              <div
                key={`rpm-l-${idx}`}
                style={{
                  width: 34,
                  height: 36,
                  transform: "skewX(-22deg)",
                  backgroundColor: lit ? activeFill : "rgba(255,255,255,0.05)",
                  border: `1.5px solid ${
                    lit ? "#FFFFFF" : "rgba(255,255,255,0.14)"
                  }`,
                  boxShadow: lit ? `0 0 20px ${activeFill}` : "none",
                }}
              />
            );
          })}
        </div>

        {/* Center Launch Header Crest */}
        <div style={{ textAlign: "center" }}>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontWeight: 900,
              fontSize: 15,
              letterSpacing: "0.16em",
              color: "#93C5FD",
            }}
          >
            {event.brandName || "REKART ARENA"} //{" "}
            {stageLabel || event.roundLabel || "OFFICIAL RACE LAUNCH"}
          </div>
          <div
            style={{
              marginTop: 4,
              fontFamily: FONTS.mono,
              fontWeight: 900,
              fontSize: 22,
              letterSpacing: "0.08em",
              color: "#FFFFFF",
            }}
          >
            {phaseMeta.code} ·{" "}
            <span style={{ color: isRedline ? "#FF8A7A" : COLORS.sky }}>
              {phaseMeta.tag}
            </span>
          </div>
        </div>

        {/* Right 8 Skewed RPM Chevrons (mirror symmetry) */}
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          {Array.from({ length: 8 }, (_, idx) => {
            const lit = idx < litChevronsPerSide;
            const segColor =
              idx >= 6
                ? COLORS.vermilion
                : idx >= 4
                  ? COLORS.amber
                  : COLORS.cobalt;
            const activeFill = isRedline ? COLORS.vermilion : segColor;
            return (
              <div
                key={`rpm-r-${idx}`}
                style={{
                  width: 34,
                  height: 36,
                  transform: "skewX(22deg)",
                  backgroundColor: lit ? activeFill : "rgba(255,255,255,0.05)",
                  border: `1.5px solid ${
                    lit ? "#FFFFFF" : "rgba(255,255,255,0.14)"
                  }`,
                  boxShadow: lit ? `0 0 20px ${activeFill}` : "none",
                }}
              />
            );
          })}
        </div>
      </div>

      {/* LEFT TELEMETRY WING (`x = 56..542`, `y = 206..886`): 8-Sandbox Lockstep Readiness Matrix */}
      <div
        style={{
          position: "absolute",
          left: 56,
          top: 206,
          width: 486,
          height: 680,
          backgroundColor: "rgba(10, 18, 36, 0.86)",
          border: `1px solid ${COLORS.ruleDarkStrong}`,
          borderTop: `4px solid ${COLORS.cobalt}`,
          boxShadow: ARENA_SHADOWS.obsidian,
          padding: "20px 24px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          zIndex: 38,
        }}
      >
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              paddingBottom: 12,
              borderBottom: `1px solid ${COLORS.ruleDarkStrong}`,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 16,
                letterSpacing: "0.08em",
                color: "#93C5FD",
              }}
            >
              SANDBOX LOCKSTEP MATRIX
            </span>
            <span
              style={{
                backgroundColor: "rgba(0, 196, 122, 0.18)",
                border: "1px solid rgba(52, 211, 153, 0.42)",
                color: "#6EE7B7",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 14,
                padding: "2px 10px",
              }}
            >
              8 / 8 ISOLATED
            </span>
          </div>

          <div
            style={{
              marginTop: 14,
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 10,
            }}
          >
            {Array.from({ length: 8 }, (_, sIdx) => {
              const latency = (1.4 + ((sIdx * 7 + stepIdx * 3) % 19) * 0.12).toFixed(2);
              return (
                <div
                  key={`sbx-${sIdx}`}
                  style={{
                    backgroundColor: COLORS.obsidian,
                    border: `1px solid ${COLORS.ruleDark}`,
                    borderLeft: `3px solid ${
                      isRedline ? COLORS.vermilion : COLORS.emerald
                    }`,
                    padding: "10px 12px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <div>
                    <div
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 17,
                        color: "#FFFFFF",
                      }}
                    >
                      GRID P{sIdx + 1}
                    </div>
                    <div
                      style={{
                        fontFamily: FONTS.mono,
                        fontWeight: 700,
                        fontSize: 13,
                        color: "#94A3B8",
                      }}
                    >
                      P99 {latency}ms
                    </div>
                  </div>
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 13,
                      color: isRedline ? "#FCA5A5" : "#6EE7B7",
                    }}
                  >
                    {isRedline ? "LAUNCH" : "ARMED"}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Physics Clock & Determinism Verification Box */}
        <div
          style={{
            backgroundColor: COLORS.obsidian,
            border: `1px solid ${COLORS.ruleDarkStrong}`,
            padding: "16px 18px",
          }}
        >
          <div
            style={{
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 14,
              color: "#93C5FD",
              letterSpacing: "0.08em",
            }}
          >
            DETERMINISTIC ENGINE CLOCK
          </div>
          <div
            style={{
              marginTop: 6,
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 34,
                color: "#FFFFFF",
              }}
            >
              125.00 Hz
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 18,
                color: COLORS.sky,
              }}
            >
              Δt = 8.000 ms
            </span>
          </div>
          <div
            style={{
              marginTop: 8,
              fontFamily: FONTS.sans,
              fontWeight: 700,
              fontSize: 16,
              color: "#94A3B8",
            }}
          >
            断网进程级隔离 · 零随机种子锁定 · 7 键指令同步
          </div>
        </div>
      </div>

      {/* CENTER HERO KINETIC TACHOMETER & SCULPTED NUMERAL (`x = 620..1300`, `y = 200..880`) */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 42,
          pointerEvents: "none",
        }}
      >
        <div
          style={{
            width: 660,
            height: 660,
            position: "relative",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {/* Expanding Beat Shockwave Ring */}
          <div
            style={{
              position: "absolute",
              width: 516,
              height: 516,
              borderRadius: "50%",
              border: `3px solid ${primaryAccent}`,
              transform: `scale(${shockScale.toFixed(3)})`,
              opacity: shockOpacity,
            }}
          />

          {/* Precision Multi-Ring Optical Tachometer SVG */}
          <svg
            width="660"
            height="660"
            viewBox="0 0 660 660"
            style={{ position: "absolute", inset: 0 }}
          >
            {/* Architectural Corner Framing Brackets */}
            <g stroke={primaryAccent} strokeWidth="3.5" fill="none" opacity="0.85">
              <path d="M 38 92 L 38 38 L 92 38" />
              <path d="M 568 38 L 622 38 L 622 92" />
              <path d="M 38 568 L 38 622 L 92 622" />
              <path d="M 568 622 L 622 622 L 622 568" />
            </g>

            {/* 72-Tick Precision Degree Scale */}
            <g transform={`translate(330, 330) rotate(${(frame * 0.25).toFixed(2)})`}>
              {Array.from({ length: 72 }, (_, tIdx) => {
                const deg = tIdx * 5;
                const isMajor = tIdx % 6 === 0;
                const r1 = isMajor ? 284 : 290;
                const r2 = 300;
                return (
                  <line
                    key={tIdx}
                    x1={0}
                    y1={-r1}
                    x2={0}
                    y2={-r2}
                    stroke={
                      isMajor
                        ? "rgba(255,255,255,0.55)"
                        : "rgba(147,197,253,0.22)"
                    }
                    strokeWidth={isMajor ? 2.5 : 1.2}
                    transform={`rotate(${deg})`}
                  />
                );
              })}
            </g>

            {/* Outer Track & Sweeping Progress Arc */}
            <circle
              cx="330"
              cy="330"
              r={outerR}
              fill="rgba(5, 9, 20, 0.72)"
              stroke="rgba(255, 255, 255, 0.10)"
              strokeWidth="14"
            />
            <circle
              cx="330"
              cy="330"
              r={outerR}
              fill="none"
              stroke={primaryAccent}
              strokeWidth="14"
              strokeDasharray={outerCirc}
              strokeDashoffset={outerCirc * (1 - stepProgress)}
              transform="rotate(-90 330 330)"
            />

            {/* Counter-Rotating Inner Segmented Telemetry Ring */}
            <g transform={`translate(330, 330) rotate(${(-frame * 0.85).toFixed(2)})`}>
              <circle
                cx="0"
                cy="0"
                r={innerR}
                fill="none"
                stroke={secondaryAccent}
                strokeWidth="4"
                strokeDasharray={`${innerCirc * 0.14} ${innerCirc * 0.06} ${innerCirc * 0.22} ${innerCirc * 0.08}`}
                opacity="0.72"
              />
            </g>

            <circle
              cx="330"
              cy="330"
              r="186"
              fill="none"
              stroke="rgba(255, 255, 255, 0.14)"
              strokeWidth="1.5"
            />
          </svg>

          {/* Sculpted Italic Motorsport Numeral with Chromatic Vector Ghost */}
          <div
            style={{
              position: "relative",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              transform: `scale(${interpolate(digitImpact, [0, 1], [1.38, 1]).toFixed(3)})`,
            }}
          >
            {/* Offset Chromatic Vector Layer */}
            <span
              style={{
                position: "absolute",
                top: 8,
                left: -12,
                fontFamily: FONTS.sans,
                fontStyle: "italic",
                fontWeight: 900,
                fontSize: 336,
                lineHeight: 0.9,
                letterSpacing: "-0.06em",
                color: primaryAccent,
                opacity: 0.82,
                paddingRight: 18,
              }}
            >
              {words[stepIdx]}
            </span>

            {/* Crisp Ceramic White Front Numeral */}
            <span
              style={{
                position: "relative",
                fontFamily: FONTS.sans,
                fontStyle: "italic",
                fontWeight: 900,
                fontSize: 336,
                lineHeight: 0.9,
                letterSpacing: "-0.06em",
                color: "#FFFFFF",
                paddingRight: 18,
                textShadow: `0 18px 54px ${
                  isRedline
                    ? "rgba(255, 38, 18, 0.65)"
                    : "rgba(0, 68, 255, 0.65)"
                }`,
              }}
            >
              {words[stepIdx]}
            </span>
          </div>

          {/* Lower Bezel Phase Tag */}
          <div
            style={{
              position: "absolute",
              bottom: 102,
              backgroundColor: isRedline ? COLORS.vermilion : COLORS.cobalt,
              color: "#FFFFFF",
              border: "1.5px solid #FFFFFF",
              padding: "5px 20px",
              fontFamily: FONTS.sans,
              fontWeight: 900,
              fontSize: 18,
              letterSpacing: "0.08em",
              transform: "skewX(-14deg)",
              boxShadow: `0 8px 24px ${
                isRedline
                  ? "rgba(255, 38, 18, 0.55)"
                  : "rgba(0, 68, 255, 0.55)"
              }`,
            }}
          >
            {phaseMeta.zh}
          </div>
        </div>
      </div>

      {/* RIGHT TELEMETRY WING (`x = 1378..1864`, `y = 206..886`): Propulsion, Boost & Waveform */}
      <div
        style={{
          position: "absolute",
          right: 56,
          top: 206,
          width: 486,
          height: 680,
          backgroundColor: "rgba(10, 18, 36, 0.86)",
          border: `1px solid ${COLORS.ruleDarkStrong}`,
          borderTop: `4px solid ${primaryAccent}`,
          boxShadow: ARENA_SHADOWS.obsidian,
          padding: "20px 24px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          zIndex: 38,
        }}
      >
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              paddingBottom: 12,
              borderBottom: `1px solid ${COLORS.ruleDarkStrong}`,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 16,
                letterSpacing: "0.08em",
                color: "#93C5FD",
              }}
            >
              PROPULSION & BOOST TELEMETRY
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 15,
                color: isRedline ? "#FF8A7A" : COLORS.sky,
              }}
            >
              {isRedline ? "REDLINE MAX" : "SPOOLING"}
            </span>
          </div>

          {/* Animated Segmented Gauges */}
          <div style={{ marginTop: 18, display: "flex", flexDirection: "column", gap: 20 }}>
            {[
              {
                label: "MOTOR RPM SPOOL",
                valText: `${liveRpmPct}%`,
                pct: liveRpmPct,
                color: isRedline ? COLORS.vermilion : COLORS.cobalt,
              },
              {
                label: "NITRO EXCEED PRESSURE",
                valText: `${liveNitroPct}%`,
                pct: liveNitroPct,
                color: COLORS.emerald,
              },
              {
                label: "MULTI-KART COLLISION SOLVER",
                valText: "100% LOCK",
                pct: 100,
                color: COLORS.sky,
              },
            ].map((g) => (
              <div key={g.label}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 15,
                    color: "#E2E8F0",
                    marginBottom: 8,
                  }}
                >
                  <span>{g.label}</span>
                  <span style={{ color: g.color }}>{g.valText}</span>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(16, 1fr)",
                    gap: 4,
                    height: 18,
                  }}
                >
                  {Array.from({ length: 16 }, (_, segIdx) => {
                    const active = ((segIdx + 1) / 16) * 100 <= g.pct;
                    return (
                      <div
                        key={segIdx}
                        style={{
                          backgroundColor: active
                            ? g.color
                            : "rgba(255,255,255,0.07)",
                          transform: "skewX(-16deg)",
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Live High-Frequency Telemetry Oscilloscope */}
        <div
          style={{
            backgroundColor: COLORS.obsidian,
            border: `1px solid ${COLORS.ruleDarkStrong}`,
            padding: "14px 16px",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 13,
              color: "#94A3B8",
              marginBottom: 8,
            }}
          >
            <span>CLOSED-LOOP SIGNAL BUS</span>
            <span style={{ color: "#6EE7B7" }}>ZERO PACKET DROP</span>
          </div>
          <svg viewBox="0 0 400 72" width="100%" height="72" fill="none">
            <line
              x1="0"
              y1="36"
              x2="400"
              y2="36"
              stroke="rgba(255,255,255,0.1)"
              strokeDasharray="4 4"
            />
            <polyline
              fill="none"
              stroke={primaryAccent}
              strokeWidth="2.6"
              points={Array.from({ length: 41 }, (_, i) => {
                const x = i * 10;
                const amp = isRedline ? 24 : 16;
                const y =
                  36 +
                  Math.sin(frame * 0.35 + i * 0.55) * amp * 0.65 +
                  Math.cos(frame * 0.22 - i * 0.9) * amp * 0.35;
                return `${x},${y.toFixed(1)}`;
              }).join(" ")}
            />
          </svg>
        </div>

        {/* Official Portal Footer Chip */}
        <div
          style={{
            backgroundColor: COLORS.obsidian,
            border: `1px solid ${COLORS.ruleDarkStrong}`,
            borderLeft: `4px solid ${COLORS.emerald}`,
            padding: "12px 16px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span
            style={{
              fontFamily: FONTS.sans,
              fontWeight: 800,
              fontSize: 15,
              color: "#6EE7B7",
            }}
          >
            赛事官网
          </span>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontWeight: 800,
              fontSize: 17,
              color: "#FFFFFF",
            }}
          >
            {fullSiteUrl}
          </span>
        </div>
      </div>

      {/* Bottom Telemetry Status Strip (`y = 958..1034`) */}
      <div
        style={{
          position: "absolute",
          bottom: 36,
          left: 56,
          right: 56,
          height: 62,
          backgroundColor: "rgba(10, 18, 36, 0.90)",
          border: `1px solid ${COLORS.ruleDarkStrong}`,
          padding: "0 28px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          zIndex: 45,
        }}
      >
        <span
          style={{
            fontFamily: FONTS.mono,
            fontWeight: 800,
            fontSize: 17,
            letterSpacing: "0.08em",
            color: "#6EE7B7",
          }}
        >
          ● 125HZ DETERMINISTIC LOCKSTEP · ALL KART SANDBOXES SYNCHRONIZED
        </span>

        <span
          style={{
            fontFamily: FONTS.mono,
            fontWeight: 800,
            fontSize: 17,
            letterSpacing: "0.06em",
            color: isRedline ? "#FF8A7A" : "#93C5FD",
          }}
        >
          {isRedline
            ? "CLUTCH RELEASE IN T-01 // FULL RACE START"
            : "AWAITING GANTRY GREEN // NO PRE-SCRIPTED TAS"}
        </span>
      </div>
    </AbsoluteFill>
  );
};
