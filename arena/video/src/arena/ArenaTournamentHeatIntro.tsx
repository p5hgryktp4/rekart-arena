import React, { useMemo } from "react";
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
  DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS,
  P5TournamentHeatIntroProps,
  computeHeatIntroTimeline,
} from "../p5/tournament-types";
import { computeP5CountdownStepFrames } from "../p5/types";
import { COLORS, FONTS, SPRING_SMOOTH, SPRING_SNAPPY } from "../theme";
import {
  ARENA_SHADOWS,
  ArenaLaserWipeOverlay,
  ArenaStudioBackground,
  ArenaTopbar,
  ArenaVermilionDot,
  ensureHttpsUrl,
} from "./ArenaPrimitives";
import { ArenaContenderWaveScene, ArenaCountdownScene } from "./ArenaSharedActs";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

const ArenaHeatBannerScene: React.FC<{
  props: P5TournamentHeatIntroProps;
}> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const leftIn = spring({
    frame,
    fps,
    config: SPRING_SNAPPY,
  });
  const gridIn = spring({
    frame: frame - Math.round(fps * 0.12),
    fps,
    config: SPRING_SNAPPY,
  });
  const rightIn = spring({
    frame: frame - Math.round(fps * 0.08),
    fps,
    config: SPRING_SMOOTH,
  });

  const minimapSrc =
    props.track.minimapSrc || `minimaps/arena/${props.track.id}.svg`;
  const accent = props.isFinal ? COLORS.vermilion : COLORS.cobalt;
  const fullSiteUrl = ensureHttpsUrl(
    props.event.siteUrl !== undefined
      ? props.event.siteUrl
      : "https://arena.rekart.racing"
  );

  return (
    <AbsoluteFill>
      <ArenaStudioBackground variant="ceramic" />
      <ArenaTopbar
        event={props.event}
        stageBadge={props.stageTitle}
        subBadge={`MATCH ${props.matchNumber}/${props.totalMatches}`}
        progressNodes={props.progressNodes}
      />

      {/* Left Stage Title, Qualification Rule & 8-Car Grid Preview Console (`x = 52..1052`) */}
      <div
        style={{
          position: "absolute",
          left: 52,
          top: 114,
          width: 1000,
          bottom: 38,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          gap: 16,
          zIndex: 35,
          opacity: interpolate(leftIn, [0, 1], [0, 1]),
          transform: `translateY(${interpolate(leftIn, [0, 1], [24, 0]).toFixed(1)}px)`,
        }}
      >
        {/* Top Masthead & Advancement Callout Card */}
        <div
          style={{
            backgroundColor: "rgba(255, 255, 255, 0.90)",
            border: `1px solid ${COLORS.ruleStrong}`,
            borderTop: `5px solid ${accent}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: "22px 28px 24px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 14,
              marginBottom: 16,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <span
                style={{
                  backgroundColor: COLORS.obsidian,
                  color: "#FFFFFF",
                  borderLeft: `4px solid ${accent}`,
                  padding: "6px 16px",
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 19,
                  letterSpacing: "0.06em",
                }}
              >
                MATCH {props.matchNumber} / {props.totalMatches} · {props.stageCode}
              </span>

              <span
                style={{
                  backgroundColor: props.isFinal
                    ? COLORS.vermilionSoft
                    : COLORS.emeraldSoft,
                  border: `1px solid ${
                    props.isFinal ? COLORS.vermilionBorder : COLORS.emeraldBorder
                  }`,
                  color: props.isFinal ? COLORS.vermilion : COLORS.emeraldInk,
                  padding: "5px 15px",
                  borderRadius: 999,
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 16,
                }}
              >
                {props.isFinal ? "CHAMPIONSHIP DECIDER" : "QUALIFIER HEAT"}
              </span>
            </div>

            {fullSiteUrl ? (
              <span
                style={{
                  fontFamily: FONTS.mono,
                  fontWeight: 800,
                  fontSize: 16,
                  color: COLORS.cobalt,
                }}
              >
                {fullSiteUrl}
              </span>
            ) : null}
          </div>

          <div
            style={{
              fontFamily: FONTS.sans,
              fontWeight: 900,
              fontSize: 118,
              lineHeight: 1.04,
              letterSpacing: "-0.038em",
              color: COLORS.ink,
            }}
          >
            {props.stageTitle}
            <ArenaVermilionDot size={22} />
          </div>

          {/* Qualification Rule Callout Bar */}
          <div
            style={{
              marginTop: 20,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              backgroundColor: COLORS.studio,
              border: `1.5px solid ${COLORS.ruleStrong}`,
              borderLeft: `6px solid ${
                props.isFinal ? COLORS.vermilion : COLORS.emerald
              }`,
              padding: "14px 22px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <span
                style={{
                  width: 11,
                  height: 11,
                  borderRadius: "50%",
                  backgroundColor: props.isFinal ? COLORS.vermilion : COLORS.emerald,
                }}
              />
              <span
                style={{
                  fontFamily: FONTS.sans,
                  fontWeight: 900,
                  fontSize: 31,
                  color: COLORS.ink,
                }}
              >
                {props.advanceRuleLabel}
              </span>
            </div>

            <span
              style={{
                backgroundColor: COLORS.obsidian,
                color: "#6EE7B7",
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 16,
                padding: "5px 14px",
              }}
            >
              {props.racers.length} CARS · 125HZ LOCKSTEP
            </span>
          </div>
        </div>

        {/* Middle Module: This Heat's 8-Car Starting Grid Quick Lineup (`2x4` Matrix) */}
        <div
          style={{
            flex: 1,
            backgroundColor: COLORS.ceramic,
            border: `1px solid ${COLORS.ruleStrong}`,
            borderTop: `4px solid ${COLORS.cobalt}`,
            boxShadow: ARENA_SHADOWS.card,
            padding: "16px 22px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            opacity: interpolate(gridIn, [0, 1], [0, 1]),
            transform: `translateY(${interpolate(gridIn, [0, 1], [20, 0]).toFixed(1)}px)`,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              paddingBottom: 10,
              borderBottom: `1px solid ${COLORS.ruleStrong}`,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 15,
                letterSpacing: "0.08em",
                color: COLORS.cobalt,
              }}
            >
              STAGE LINEUP PREVIEW // 本场出战阵容速览
            </span>
            <span
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 700,
                fontSize: 15,
                color: COLORS.inkMuted,
              }}
            >
              按发车顺位 P1 → P{props.racers.length} 排列
            </span>
          </div>

          <div
            style={{
              flex: 1,
              marginTop: 12,
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gridTemplateRows: "repeat(4, 1fr)",
              gap: "10px 14px",
            }}
          >
            {props.racers.slice(0, 8).map((r, idx) => (
              <div
                key={`${r.slot}-${r.name}`}
                style={{
                  backgroundColor: idx < 2 ? COLORS.cobaltSoft : COLORS.studio,
                  border: `1px solid ${
                    idx < 2 ? COLORS.cobaltBorder : COLORS.rule
                  }`,
                  borderLeft: `4px solid ${
                    idx === 0
                      ? COLORS.cobalt
                      : idx === 1
                        ? COLORS.emerald
                        : COLORS.inkMuted
                  }`,
                  padding: "0 14px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  minWidth: 0,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      fontFamily: FONTS.mono,
                      fontWeight: 900,
                      fontSize: 17,
                      color: idx < 2 ? COLORS.cobalt : COLORS.inkMuted,
                      flexShrink: 0,
                    }}
                  >
                    P{r.slot}
                  </span>
                  <span
                    style={{
                      fontFamily: FONTS.sans,
                      fontWeight: 900,
                      fontSize: 22,
                      color: COLORS.ink,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.name}
                  </span>
                </div>

                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 15,
                    color: r.originBadge ? COLORS.emeraldInk : COLORS.inkMuted,
                    flexShrink: 0,
                  }}
                >
                  {r.originBadge || r.stepLabel.split(" ")[0]}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Bottom Heat Quick Telemetry Row */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 14 }}>
          <div
            style={{
              backgroundColor: COLORS.ceramic,
              border: `1px solid ${COLORS.ruleStrong}`,
              borderTop: `4px solid ${COLORS.cobalt}`,
              padding: "12px 18px",
              boxShadow: ARENA_SHADOWS.card,
            }}
          >
            <div
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 13,
                color: COLORS.inkMuted,
                letterSpacing: "0.06em",
              }}
            >
              ACTIVE CONTENDERS
            </div>
            <div
              style={{
                marginTop: 4,
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 23,
                color: COLORS.ink,
              }}
            >
              {props.racers.length} 台闭环 AI 混战
            </div>
          </div>

          <div
            style={{
              backgroundColor: COLORS.ceramic,
              border: `1px solid ${COLORS.ruleStrong}`,
              borderTop: `4px solid ${COLORS.emerald}`,
              padding: "12px 18px",
              boxShadow: ARENA_SHADOWS.card,
            }}
          >
            <div
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 13,
                color: COLORS.inkMuted,
                letterSpacing: "0.06em",
              }}
            >
              ACTION & SANDBOX
            </div>
            <div
              style={{
                marginTop: 4,
                fontFamily: FONTS.sans,
                fontWeight: 900,
                fontSize: 23,
                color: COLORS.ink,
              }}
            >
              同源 7 键 · 断网隔离
            </div>
          </div>

          <div
            style={{
              backgroundColor: COLORS.obsidian,
              borderTop: `4px solid ${accent}`,
              padding: "12px 18px",
              boxShadow: ARENA_SHADOWS.obsidian,
            }}
          >
            <div
              style={{
                fontFamily: FONTS.mono,
                fontWeight: 800,
                fontSize: 13,
                color: "#93C5FD",
                letterSpacing: "0.06em",
              }}
            >
              CIRCUIT SPEC
            </div>
            <div
              style={{
                marginTop: 4,
                fontFamily: FONTS.mono,
                fontWeight: 900,
                fontSize: 24,
                color: "#FFFFFF",
              }}
            >
              {props.track.laps} LAPS · {props.track.physicsHz || 125}Hz
            </div>
          </div>
        </div>
      </div>

      {/* Right 2D Circuit Obsidian Console (`x = 1078..1868`) */}
      <div
        style={{
          position: "absolute",
          right: 52,
          top: 114,
          width: 790,
          bottom: 38,
          backgroundColor: COLORS.obsidian,
          borderTop: `5px solid ${accent}`,
          boxShadow: ARENA_SHADOWS.obsidian,
          display: "flex",
          flexDirection: "column",
          zIndex: 34,
          opacity: interpolate(rightIn, [0, 1], [0, 1]),
          transform: `translateX(${interpolate(rightIn, [0, 1], [64, 0]).toFixed(1)}px)`,
        }}
      >
        <div
          style={{
            padding: "16px 24px",
            backgroundColor: COLORS.obsidian2,
            borderBottom: `1px solid ${COLORS.ruleDarkStrong}`,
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
            STAGE CIRCUIT // {props.track.id}
          </span>
          <span
            style={{
              fontFamily: FONTS.sans,
              fontWeight: 900,
              fontSize: 26,
              color: "#FFFFFF",
            }}
          >
            {props.track.name}
          </span>
        </div>

        <div
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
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
            padding: "12px 24px",
            backgroundColor: COLORS.obsidian2,
            borderTop: `1px solid ${COLORS.ruleDarkStrong}`,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontFamily: FONTS.mono,
            fontWeight: 800,
            fontSize: 15,
            color: "#6EE7B7",
          }}
        >
          <span>● .1S PURE-VECTOR 2D SPLINE</span>
          <span style={{ color: "#93C5FD" }}>
            COLLISION + SLIPSTREAM + EXCEED: ON
          </span>
        </div>
      </div>
    </AbsoluteFill>
  );
};

/**
 * Official ReKart Arena Website Style Per-Heat / Grand Final Pre-Race Intro (`ArenaTournamentHeatIntro`).
 */
export const ArenaTournamentHeatIntro: React.FC<P5TournamentHeatIntroProps> = (
  rawProps
) => {
  const props: P5TournamentHeatIntroProps = {
    ...DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS,
    ...rawProps,
    event: {
      ...DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.event,
      ...(rawProps?.event || {}),
    },
    track: {
      ...DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.track,
      ...(rawProps?.track || {}),
    },
    racers:
      Array.isArray(rawProps?.racers) && rawProps.racers.length > 0
        ? rawProps.racers
        : DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.racers,
    cta: {
      ...DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.cta,
      ...(rawProps?.cta || {}),
    },
    progressNodes: Array.isArray(rawProps?.progressNodes)
      ? rawProps.progressNodes
      : DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.progressNodes,
    audio: {
      ...DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.audio,
      ...(rawProps?.audio || {}),
      bgmSrc: resolveArenaBgmSrc(rawProps?.audio?.bgmSrc),
    },
    video: {
      ...DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const { width, height, fps, durationInFrames } = useVideoConfig();

  const tl = useMemo(
    () =>
      computeHeatIntroTimeline({
        ...props,
        video: { ...props.video, width, height, fps },
      }),
    [props, width, height, fps]
  );

  const wipeTriggers = useMemo(() => {
    const list = [tl.rosterStart, tl.countdownStart];
    for (let w = 1; w < tl.waveCount; w += 1) {
      list.push(tl.rosterStart + w * tl.waveFrames);
    }
    return list;
  }, [tl]);

  const stepFrames = computeP5CountdownStepFrames(fps, tl.countdownFrames);
  const scaleX = width / 1920;
  const scaleY = height / 1080;

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, overflow: "hidden" }}>
      {props.audio.enableBgm && props.audio.bgmSrc ? (
        <Audio
          src={resolveAssetSrc(props.audio.bgmSrc)}
          loop
          volume={(f) => {
            const fadeIn = interpolate(f, [0, Math.round(fps * 0.25)], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
            const fadeOut = interpolate(
              f,
              [durationInFrames - Math.round(fps * 0.35), durationInFrames],
              [1, 0],
              { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
            );
            return props.audio.bgmVolume * fadeIn * fadeOut;
          }}
        />
      ) : null}

      {props.audio.enableSfx ? (
        <>
          {[0, ...wipeTriggers].map((wf) => (
            <Sequence
              key={`arena-heat-tr-${wf}`}
              from={Math.max(0, wf - 3)}
              durationInFrames={Math.round(fps * 0.7)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
                volume={props.audio.sfxVolume}
              />
            </Sequence>
          ))}

          {tl.waves.map((wave, wIdx) =>
            wave.map((_, rIdx) => (
              <Sequence
                key={`arena-heat-card-${wIdx}-${rIdx}`}
                from={
                  tl.rosterStart +
                  wIdx * tl.waveFrames +
                  Math.round(fps * (0.04 + rIdx * 0.08))
                }
                durationInFrames={Math.round(fps * 0.4)}
              >
                <Audio
                  src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                  volume={props.audio.sfxVolume * 0.72}
                />
              </Sequence>
            ))
          )}

          {[0, 1, 2].map((cIdx) => (
            <Sequence
              key={`arena-heat-cnt-${cIdx}`}
              from={tl.countdownStart + cIdx * stepFrames}
              durationInFrames={stepFrames}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-countdown.wav")}
                volume={props.audio.sfxVolume * 0.92}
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
        <Sequence from={tl.bannerStart} durationInFrames={tl.bannerFrames}>
          <ArenaHeatBannerScene props={props} />
        </Sequence>

        {tl.waves.map((wave, wIdx) => (
          <Sequence
            key={`arena-heat-wave-${wIdx}`}
            from={tl.rosterStart + wIdx * tl.waveFrames}
            durationInFrames={tl.waveFrames}
          >
            <ArenaContenderWaveScene
              waveRacers={wave}
              waveIndex={wIdx}
              totalWaves={tl.waveCount}
              event={props.event}
              stageBadge={props.stageTitle}
              subBadge={
                tl.waveCount > 1
                  ? `WAVE ${wIdx + 1}/${tl.waveCount}`
                  : `MATCH ${props.matchNumber}/${props.totalMatches}`
              }
              progressNodes={props.progressNodes}
            />
          </Sequence>
        ))}

        <Sequence from={tl.countdownStart} durationInFrames={tl.countdownFrames}>
          <ArenaCountdownScene
            cta={props.cta}
            event={props.event}
            stageLabel={`${props.stageCode} · MATCH ${props.matchNumber}/${props.totalMatches}`}
          />
        </Sequence>

        <ArenaLaserWipeOverlay
          triggerFrames={wipeTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.22))}
        />
      </div>
    </AbsoluteFill>
  );
};
