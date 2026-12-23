import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  useVideoConfig,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import {
  DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS,
  P5TournamentHeatIntroProps,
  computeHeatIntroTimeline,
} from "../p5/tournament-types";
import { COLORS } from "../theme";
import { ArenaLaserWipeOverlay } from "./ArenaPrimitives";
import { ArenaContenderWaveScene } from "./ArenaSharedActs";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

/**
 * Official ReKart Arena Website Style Per-Heat / Grand Final Pre-Race Intro (`ArenaTournamentHeatIntro`).
 *
 * Scheme C — Single Unified Page (`singlePage: true`, `5.8s`, `bannerFrames = 0`):
 *   - Eliminates the redundant Page-1 plain-text 8-player banner (`ArenaHeatBannerScene`)
 *     that duplicated the 3D contender showcase page right after it.
 *   - Combines the Match Number + Stage Title + Advancement Rule + Obsidian 2D Vector Track Map
 *     Header Strip (`134px`) directly above the `4x2` 8-Contender 3D Seated-Character + Painted-Kart
 *     Showcase Grid on ONE crisp `1920x1080` screen, then cuts directly into WebClient Replay
 *     Theater's native `3 -> 2 -> 1 -> GO!` starting grid (`countdownFrames = 0`).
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
      computeHeatIntroTimeline(
        {
          ...props,
          video: { ...props.video, width, height, fps },
        },
        { maxPerWave: 8, singlePage: true }
      ),
    [props, width, height, fps]
  );

  const wipeTriggers = useMemo(() => {
    const list: number[] = [];
    if (tl.bannerFrames > 0) {
      list.push(tl.rosterStart);
    }
    for (let w = 1; w < tl.waveCount; w += 1) {
      list.push(tl.rosterStart + w * tl.waveFrames);
    }
    return list;
  }, [tl]);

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
                  Math.round(fps * (0.03 + rIdx * 0.055))
                }
                durationInFrames={Math.round(fps * 0.4)}
              >
                <Audio
                  src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                  volume={props.audio.sfxVolume * 0.58}
                />
              </Sequence>
            ))
          )}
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
                  ? `阵容 ${wIdx + 1}/${tl.waveCount}`
                  : `第 ${props.matchNumber}/${props.totalMatches} 局`
              }
              progressNodes={props.progressNodes}
              matchBanner={{
                matchNumber: props.matchNumber,
                totalMatches: props.totalMatches,
                stageTitle: props.stageTitle,
                advanceRuleLabel: props.advanceRuleLabel,
                isFinal: props.isFinal,
                track: props.track,
              }}
            />
          </Sequence>
        ))}

        {wipeTriggers.length > 0 ? (
          <ArenaLaserWipeOverlay
            triggerFrames={wipeTriggers}
            durationFrames={Math.max(10, Math.round(fps * 0.22))}
          />
        ) : null}
      </div>
    </AbsoluteFill>
  );
};
