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
import {
  P5HalftoneBackground,
  P5RansomText,
  P5SlashWipeOverlay,
  resolveAssetSrc,
} from "./P5Primitives";
import { Act3RacerWaveCutIn } from "./scenes/Act3Contenders";
import { Act4RaceLaunch } from "./scenes/Act4RaceLaunch";
import { TournamentHeaderBar } from "./scenes/TournamentHeaderBar";
import {
  DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS,
  P5TournamentHeatIntroProps,
  computeHeatIntroTimeline,
} from "./tournament-types";
import { P5_COLORS, P5_FONTS, computeP5CountdownStepFrames } from "./types";

const HeatStageBannerScene: React.FC<{
  props: P5TournamentHeatIntroProps;
}> = ({ props }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const slamIn = spring({
    frame: frame - 2,
    fps,
    config: { damping: 13, stiffness: 210, mass: 0.72 },
  });

  const cardIn = spring({
    frame: frame - Math.round(fps * 0.14),
    fps,
    config: { damping: 14, stiffness: 190, mass: 0.78 },
  });

  const minimapSrc = props.track.minimapSrc || `minimaps/${props.track.id}.svg`;

  return (
    <AbsoluteFill>
      <P5HalftoneBackground
        variant={props.isFinal ? "split" : "obsidian"}
        focalX={1280}
        focalY={540}
      />

      {/* Angled Impact Slash Ribbon */}
      <div
        style={{
          position: "absolute",
          left: -120,
          right: -120,
          top: 330,
          height: 310,
          backgroundColor: props.isFinal ? P5_COLORS.yellow : P5_COLORS.crimson,
          borderTop: `9px solid ${P5_COLORS.paper}`,
          borderBottom: `9px solid ${P5_COLORS.paper}`,
          transform: `rotate(-3.6deg) translateX(${interpolate(slamIn, [0, 1], [-1920, 0]).toFixed(1)}px)`,
          boxShadow: `0 22px 0 ${P5_COLORS.ink}`,
        }}
      />

      {/* Left Stage & Qualification Callout */}
      <div
        style={{
          position: "absolute",
          left: 64,
          top: 210,
          width: 1020,
          zIndex: 35,
        }}
      >
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 14,
            backgroundColor: P5_COLORS.ink,
            color: P5_COLORS.yellow,
            border: `5px solid ${P5_COLORS.paper}`,
            padding: "8px 26px",
            fontFamily: P5_FONTS.mono,
            fontWeight: 900,
            fontSize: 28,
            letterSpacing: "0.08em",
            transform: "rotate(-2.2deg)",
            boxShadow: `10px 10px 0 ${P5_COLORS.ink}`,
            marginBottom: 22,
          }}
        >
          MATCH {props.matchNumber} / {props.totalMatches} · {props.stageCode}
        </div>

        <div>
          <P5RansomText
            text={props.stageTitle}
            fontSize={138}
            startFrame={3}
            staggerFrames={2}
            noWrap
            highlightColor={props.isFinal ? P5_COLORS.crimsonBright : P5_COLORS.yellow}
          />
        </div>

        <div
          style={{
            marginTop: 28,
            display: "inline-block",
            backgroundColor: props.isFinal ? P5_COLORS.ink : P5_COLORS.yellow,
            color: props.isFinal ? P5_COLORS.yellow : P5_COLORS.ink,
            border: `6px solid ${props.isFinal ? P5_COLORS.paper : P5_COLORS.ink}`,
            padding: "14px 34px",
            fontFamily: P5_FONTS.sans,
            fontWeight: 900,
            fontSize: 40,
            letterSpacing: "0.03em",
            transform: "rotate(-1.8deg)",
            boxShadow: `12px 12px 0 ${
              props.isFinal ? P5_COLORS.crimsonBright : P5_COLORS.ink
            }`,
          }}
        >
          ★ {props.advanceRuleLabel}
        </div>

        <div
          style={{
            marginTop: 26,
            display: "flex",
            alignItems: "center",
            gap: 16,
          }}
        >
          <div
            style={{
              backgroundColor: P5_COLORS.paper,
              color: P5_COLORS.ink,
              border: `4.5px solid ${P5_COLORS.ink}`,
              padding: "10px 24px",
              fontFamily: P5_FONTS.sans,
              fontWeight: 900,
              fontSize: 30,
              transform: "skewX(-10deg)",
              boxShadow: `8px 8px 0 ${P5_COLORS.crimsonBright}`,
            }}
          >
            本场出战：{props.racers.length} 台实时 AI
          </div>

          <div
            style={{
              backgroundColor: P5_COLORS.ink,
              color: P5_COLORS.paper,
              border: `4.5px solid ${P5_COLORS.paper}`,
              padding: "10px 24px",
              fontFamily: P5_FONTS.mono,
              fontWeight: 900,
              fontSize: 26,
              transform: "skewX(-10deg)",
              boxShadow: `8px 8px 0 ${P5_COLORS.ink}`,
            }}
          >
            {props.track.laps} LAPS · {props.track.physicsHz || 125}Hz
          </div>
        </div>
      </div>

      {/* Right Compact 2D Vector Track Dossier */}
      <div
        style={{
          position: "absolute",
          right: 54,
          top: 168,
          width: 720,
          height: 760,
          backgroundColor: P5_COLORS.ink,
          border: `6.5px solid ${P5_COLORS.paper}`,
          boxShadow: `18px 18px 0 ${P5_COLORS.ink}`,
          padding: "22px 26px",
          display: "flex",
          flexDirection: "column",
          zIndex: 36,
          transform: `translateX(${interpolate(cardIn, [0, 1], [860, 0]).toFixed(1)}px) rotate(1.9deg)`,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 12,
          }}
        >
          <span
            style={{
              backgroundColor: P5_COLORS.crimsonBright,
              color: P5_COLORS.paper,
              border: `3px solid ${P5_COLORS.paper}`,
              padding: "4px 16px",
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 24,
              transform: "skewX(-10deg)",
            }}
          >
            STAGE CIRCUIT · 本场赛道
          </span>
          <span
            style={{
              fontFamily: P5_FONTS.mono,
              fontWeight: 900,
              fontSize: 21,
              color: P5_COLORS.yellow,
            }}
          >
            {props.track.id}
          </span>
        </div>

        <div
          style={{
            fontFamily: P5_FONTS.sans,
            fontWeight: 900,
            fontSize: 52,
            color: P5_COLORS.paper,
            textShadow: `4px 4px 0 ${P5_COLORS.crimson}`,
            marginBottom: 14,
          }}
        >
          {props.track.name}
        </div>

        <div
          style={{
            flex: 1,
            backgroundColor: "#0C0C12",
            border: `3.5px solid ${P5_COLORS.paper}`,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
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
      </div>
    </AbsoluteFill>
  );
};

/**
 * Per-Heat or Grand-Final Pre-Race Segment (`P5TournamentHeatIntro`):
 *   1. Stage & Target Circuit Banner (`2.3s`)
 *   2. This Heat's Contender Cut-In Waves (`4.4s` per wave of up to 4 cars)
 *   3. `3 -> 2 -> 1` Launch Countdown (`2.7s`) straight into the race recording!
 */
export const P5TournamentHeatIntro: React.FC<P5TournamentHeatIntroProps> = (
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
    },
    video: {
      ...DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();

  const tl = useMemo(
    () =>
      computeHeatIntroTimeline({
        ...props,
        video: { ...props.video, width, height, fps },
      }),
    [props, width, height, fps]
  );

  const slashTriggers = useMemo(() => {
    const list = [tl.rosterStart];
    if (tl.countdownFrames > 0) list.push(tl.countdownStart);
    for (let w = 1; w < tl.waveCount; w += 1) {
      list.push(tl.rosterStart + w * tl.waveFrames);
    }
    return list;
  }, [tl]);

  const stepFrames = computeP5CountdownStepFrames(fps, tl.countdownFrames);
  const scaleX = width / 1920;
  const scaleY = height / 1080;

  const activeWaveIdx =
    frame >= tl.rosterStart && frame < tl.countdownStart
      ? Math.min(
          tl.waveCount - 1,
          Math.floor((frame - tl.rosterStart) / tl.waveFrames)
        )
      : -1;

  return (
    <AbsoluteFill style={{ backgroundColor: P5_COLORS.ink, overflow: "hidden" }}>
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

          {tl.waves.map((wave, wIdx) =>
            wave.map((_, rIdx) => (
              <Sequence
                key={`sfx-cutin-${wIdx}-${rIdx}`}
                from={
                  tl.rosterStart +
                  wIdx * tl.waveFrames +
                  Math.round(fps * (0.05 + rIdx * 0.1))
                }
                durationInFrames={Math.round(fps * 0.6)}
              >
                <Audio
                  src={resolveAssetSrc("audio/p5/sfx-cutin.wav")}
                  volume={props.audio.sfxVolume * 0.72}
                />
              </Sequence>
            ))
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
          <HeatStageBannerScene props={props} />
        </Sequence>

        {tl.waves.map((wave, wIdx) => (
          <Sequence
            key={`wave-${wIdx}`}
            from={tl.rosterStart + wIdx * tl.waveFrames}
            durationInFrames={tl.waveFrames}
          >
            <Act3RacerWaveCutIn
              waveRacers={wave}
              waveIndex={wIdx}
              totalWaves={tl.waveCount}
              event={props.event}
              hideTopBadge
            />
          </Sequence>
        ))}

        {tl.countdownFrames > 0 ? (
          <Sequence from={tl.countdownStart} durationInFrames={tl.countdownFrames}>
            <Act4RaceLaunch cta={props.cta} event={props.event} />
          </Sequence>
        ) : null}

        {tl.countdownFrames === 0 || frame < tl.countdownStart ? (
          <TournamentHeaderBar
            event={props.event}
            stageBadge={props.stageTitle}
            subBadge={
              activeWaveIdx >= 0 && tl.waveCount > 1
                ? `WAVE ${activeWaveIdx + 1}/${tl.waveCount}`
                : `MATCH ${props.matchNumber}/${props.totalMatches}`
            }
            progressNodes={props.progressNodes}
          />
        ) : null}

        <P5SlashWipeOverlay
          triggerFrames={slashTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.24))}
        />
      </div>
    </AbsoluteFill>
  );
};
