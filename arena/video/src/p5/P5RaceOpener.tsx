import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import {
  P5CalendarHud,
  P5SlashWipeOverlay,
  resolveAssetSrc,
} from "./P5Primitives";
import { Act1CallingCard } from "./scenes/Act1CallingCard";
import { Act2FormatRules } from "./scenes/Act2FormatRules";
import { Act3RacerWaveCutIn } from "./scenes/Act3Contenders";
import { Act4RaceLaunch } from "./scenes/Act4RaceLaunch";
import {
  DEFAULT_P5_OPENER_PROPS,
  P5RaceOpenerProps,
  P5_COLORS,
  computeP5CountdownStepFrames,
  computeP5Timeline,
} from "./types";

export const P5RaceOpener: React.FC<P5RaceOpenerProps> = (rawProps) => {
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
    audio: { ...DEFAULT_P5_OPENER_PROPS.audio, ...(rawProps?.audio || {}) },
    video: { ...DEFAULT_P5_OPENER_PROPS.video, ...(rawProps?.video || {}) },
  };

  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();

  const tl = useMemo(
    () =>
      computeP5Timeline({
        ...props,
        video: { ...props.video, width, height, fps },
      }),
    [props, width, height, fps]
  );

  // Slash transition trigger frames (between acts & between roster waves)
  const slashTriggers = useMemo(() => {
    const list = [tl.rulesStart, tl.rosterStart];
    if (tl.countdownFrames > 0) list.push(tl.countdownStart);
    for (let w = 1; w < tl.waveCount; w += 1) {
      list.push(tl.rosterStart + w * tl.rosterWaveFrames);
    }
    return list;
  }, [tl]);

  const stepFrames = computeP5CountdownStepFrames(fps, tl.countdownFrames);

  const scaleX = width / 1920;
  const scaleY = height / 1080;

  return (
    <AbsoluteFill style={{ backgroundColor: P5_COLORS.ink, overflow: "hidden" }}>
      {/* Acid-Jazz / Phantom Groove BGM */}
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

      {/* Frame-accurate Persona 5 UI & Transition SFX */}
      {props.audio.enableSfx ? (
        <>
          {[0, ...slashTriggers].map((sf) => (
            <Sequence
              key={`sfx-slash-${sf}`}
              from={Math.max(0, sf - 3)}
              durationInFrames={Math.round(fps * 0.8)}
            >
              <Audio
                src={resolveAssetSrc("audio/p5/sfx-slash.wav")}
                volume={props.audio.sfxVolume}
              />
            </Sequence>
          ))}

          {props.format.rules.slice(0, 4).map((_, idx) => {
            const slamFrame = tl.rulesStart + Math.round(fps * (0.14 + idx * 0.16));
            return (
              <Sequence
                key={`sfx-rule-${idx}`}
                from={slamFrame}
                durationInFrames={Math.round(fps * 0.5)}
              >
                <Audio
                  src={resolveAssetSrc("audio/p5/sfx-slam.wav")}
                  volume={props.audio.sfxVolume * 0.78}
                />
              </Sequence>
            );
          })}

          {tl.waves.map((wave, wIdx) =>
            wave.map((_, rIdx) => {
              const cutFrame =
                tl.rosterStart +
                wIdx * tl.rosterWaveFrames +
                Math.round(fps * (0.05 + rIdx * 0.1));
              return (
                <Sequence
                  key={`sfx-cutin-${wIdx}-${rIdx}`}
                  from={cutFrame}
                  durationInFrames={Math.round(fps * 0.6)}
                >
                  <Audio
                    src={resolveAssetSrc("audio/p5/sfx-cutin.wav")}
                    volume={props.audio.sfxVolume * 0.72}
                  />
                </Sequence>
              );
            })
          )}

          {tl.countdownFrames > 0
            ? [0, 1, 2].map((cIdx) => (
                <Sequence
                  key={`sfx-cnt-${cIdx}`}
                  from={tl.countdownStart + cIdx * stepFrames}
                  durationInFrames={stepFrames}
                >
                  <Audio
                    src={resolveAssetSrc("audio/p5/sfx-slam.wav")}
                    volume={props.audio.sfxVolume * 0.9}
                  />
                </Sequence>
              ))
            : null}
        </>
      ) : null}

      {/* Resolution-independent 1920x1080 Artboard */}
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
        {/* Act 1: Calling Card & Target Circuit */}
        <Sequence from={tl.callingCardStart} durationInFrames={tl.callingCardFrames}>
          <Act1CallingCard event={props.event} track={props.track} />
        </Sequence>

        {/* Act 2: Match Format & Rules */}
        <Sequence from={tl.rulesStart} durationInFrames={tl.rulesFrames}>
          <Act2FormatRules format={props.format} event={props.event} />
        </Sequence>

        {/* Act 3: Contender Cut-In Waves (transitions directly to Countdown!) */}
        {tl.waves.map((wave, wIdx) => (
          <Sequence
            key={`wave-${wIdx}`}
            from={tl.rosterStart + wIdx * tl.rosterWaveFrames}
            durationInFrames={tl.rosterWaveFrames}
          >
            <Act3RacerWaveCutIn
              waveRacers={wave}
              waveIndex={wIdx}
              totalWaves={tl.waveCount}
              event={props.event}
            />
          </Sequence>
        ))}

        {/* Optional Act 4: 3-2-1 Countdown (disabled by default; Replay Theater owns 3-2-1-GO!) */}
        {tl.countdownFrames > 0 ? (
          <Sequence from={tl.countdownStart} durationInFrames={tl.countdownFrames}>
            <Act4RaceLaunch cta={props.cta} event={props.event} />
          </Sequence>
        ) : null}

        {/* Persistent Persona 5 Top-Left Calendar & REKART ARENA HUD */}
        {(tl.countdownFrames === 0 || frame < tl.countdownStart) && (
          <P5CalendarHud
            dateStamp={props.event.dateStamp}
            dayOfWeek={props.event.dayOfWeek}
            timeOfDay={props.event.timeOfDay}
            brandName={props.event.brandName || "REKART ARENA"}
            eyebrow={props.event.eyebrow}
          />
        )}

        {/* Diagonal Sawtooth Slash Transitions */}
        <P5SlashWipeOverlay
          triggerFrames={slashTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.24))}
        />
      </div>
    </AbsoluteFill>
  );
};
