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
  DEFAULT_P5_OPENER_PROPS,
  P5RaceOpenerProps,
  computeP5CountdownStepFrames,
  computeP5Timeline,
} from "../p5/types";
import { COLORS } from "../theme";
import { ArenaLaserWipeOverlay } from "./ArenaPrimitives";
import {
  ArenaAct1CallingCard,
  ArenaAct2FormatRules,
  ArenaContenderWaveScene,
  ArenaCountdownScene,
} from "./ArenaSharedActs";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

/**
 * Official ReKart Arena Website Style Single-Match Opener (`ArenaRaceOpener`).
 * Reuses `P5RaceOpenerProps` and `computeP5Timeline` (`H7 Single truth`).
 */
export const ArenaRaceOpener: React.FC<P5RaceOpenerProps> = (rawProps) => {
  const props: P5RaceOpenerProps = {
    ...DEFAULT_P5_OPENER_PROPS,
    ...rawProps,
    event: { ...DEFAULT_P5_OPENER_PROPS.event, ...(rawProps?.event || {}) },
    track: { ...DEFAULT_P5_OPENER_PROPS.track, ...(rawProps?.track || {}) },
    format: {
      ...DEFAULT_P5_OPENER_PROPS.format,
      ...(rawProps?.format || {}),
      rules:
        Array.isArray(rawProps?.format?.rules) && rawProps.format.rules.length > 0
          ? rawProps.format.rules
          : DEFAULT_P5_OPENER_PROPS.format.rules,
    },
    racers:
      Array.isArray(rawProps?.racers) && rawProps.racers.length > 0
        ? rawProps.racers
        : DEFAULT_P5_OPENER_PROPS.racers,
    cta: { ...DEFAULT_P5_OPENER_PROPS.cta, ...(rawProps?.cta || {}) },
    audio: {
      ...DEFAULT_P5_OPENER_PROPS.audio,
      ...(rawProps?.audio || {}),
      bgmSrc: resolveArenaBgmSrc(rawProps?.audio?.bgmSrc),
    },
    video: { ...DEFAULT_P5_OPENER_PROPS.video, ...(rawProps?.video || {}) },
  };

  const { width, height, fps, durationInFrames } = useVideoConfig();

  const tl = useMemo(
    () =>
      computeP5Timeline({
        ...props,
        video: { ...props.video, width, height, fps },
      }),
    [props, width, height, fps]
  );

  const wipeTriggers = useMemo(() => {
    const list = [tl.rulesStart, tl.rosterStart, tl.countdownStart];
    for (let w = 1; w < tl.waveCount; w += 1) {
      list.push(tl.rosterStart + w * tl.rosterWaveFrames);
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
              key={`arena-sfx-tr-${wf}`}
              from={Math.max(0, wf - 3)}
              durationInFrames={Math.round(fps * 0.7)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
                volume={props.audio.sfxVolume}
              />
            </Sequence>
          ))}

          {props.format.rules.slice(0, 4).map((_, idx) => (
            <Sequence
              key={`arena-sfx-rule-${idx}`}
              from={tl.rulesStart + Math.round(fps * (0.08 + idx * 0.09))}
              durationInFrames={Math.round(fps * 0.4)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                volume={props.audio.sfxVolume * 0.75}
              />
            </Sequence>
          ))}

          {tl.waves.map((wave, wIdx) =>
            wave.map((_, rIdx) => (
              <Sequence
                key={`arena-sfx-racer-${wIdx}-${rIdx}`}
                from={
                  tl.rosterStart +
                  wIdx * tl.rosterWaveFrames +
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
              key={`arena-sfx-cnt-${cIdx}`}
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
        <Sequence from={tl.callingCardStart} durationInFrames={tl.callingCardFrames}>
          <ArenaAct1CallingCard
            event={props.event}
            track={props.track}
            totalEntrants={props.racers.length}
            totalMatches={1}
          />
        </Sequence>

        <Sequence from={tl.rulesStart} durationInFrames={tl.rulesFrames}>
          <ArenaAct2FormatRules format={props.format} event={props.event} />
        </Sequence>

        {tl.waves.map((wave, wIdx) => (
          <Sequence
            key={`arena-wave-${wIdx}`}
            from={tl.rosterStart + wIdx * tl.rosterWaveFrames}
            durationInFrames={tl.rosterWaveFrames}
          >
            <ArenaContenderWaveScene
              waveRacers={wave}
              waveIndex={wIdx}
              totalWaves={tl.waveCount}
              event={props.event}
            />
          </Sequence>
        ))}

        <Sequence from={tl.countdownStart} durationInFrames={tl.countdownFrames}>
          <ArenaCountdownScene cta={props.cta} event={props.event} />
        </Sequence>

        <ArenaLaserWipeOverlay
          triggerFrames={wipeTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.22))}
        />
      </div>
    </AbsoluteFill>
  );
};
