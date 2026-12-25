import React from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  useVideoConfig,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import { DEFAULT_P5_OPENER_PROPS } from "../p5/types";
import { COLORS } from "../theme";
import { ArenaLaserWipeOverlay, ensureHttpsUrl } from "./ArenaPrimitives";
import { ArenaAct2FormatRules } from "./ArenaSharedActs";
import {
  ArenaTimeTrialRulesOpenerProps,
  DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS,
} from "./time-trial-types";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

/**
 * Evergreen Reusable Official ReKart Arena Time Trial Rules Opener (`ArenaTimeTrialRulesOpener`, default `4.8s`).
 *
 * Intentionally omits match-specific dynamic fields (date, track, team, kart) so ONE content-addressed
 * canonical MP4 is disk-cached per `(locale, width, height, fps)` and lossless-spliced before every
 * Time Trial recording (`[RulesOpener + Race (3-2-1-GO!) + EvergreenOutro]`).
 */
export const ArenaTimeTrialRulesOpener: React.FC<
  Partial<ArenaTimeTrialRulesOpenerProps>
> = (rawProps) => {
  const props: ArenaTimeTrialRulesOpenerProps = {
    ...DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS,
    ...rawProps,
    format: {
      ...DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS.format,
      ...(rawProps?.format || {}),
      rules:
        Array.isArray(rawProps?.format?.rules) &&
        rawProps.format.rules.length > 0
          ? rawProps.format.rules
          : DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS.format.rules,
    },
    audio: {
      ...DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS.audio,
      ...(rawProps?.audio || {}),
      bgmSrc: resolveArenaBgmSrc(rawProps?.audio?.bgmSrc),
    },
    video: {
      ...DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const { width, height, fps, durationInFrames } = useVideoConfig();
  const scaleX = width / 1920;
  const scaleY = height / 1080;
  const siteUrl = ensureHttpsUrl(
    props.siteUrl || "https://arena.rekart.racing"
  );

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, overflow: "hidden" }}>
      {props.audio.enableBgm && props.audio.bgmSrc ? (
        <Audio
          src={resolveAssetSrc(props.audio.bgmSrc)}
          loop
          volume={(f) => {
            const fadeIn = interpolate(f, [0, Math.round(fps * 0.22)], [0, 1], {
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
          <Sequence from={0} durationInFrames={Math.round(fps * 0.7)}>
            <Audio
              src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
              volume={props.audio.sfxVolume}
            />
          </Sequence>
          {props.format.rules.slice(0, 4).map((_, idx) => (
            <Sequence
              key={`arena-tt-rule-sfx-${idx}`}
              from={Math.round(fps * (0.08 + idx * 0.09))}
              durationInFrames={Math.round(fps * 0.4)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                volume={props.audio.sfxVolume * 0.75}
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
        <ArenaAct2FormatRules
          format={props.format}
          event={{
            ...DEFAULT_P5_OPENER_PROPS.event,
            brandName: props.brandName || "REKART ARENA",
            siteUrl,
          }}
          hideDateChip
          sectionCode="02"
        />

        <ArenaLaserWipeOverlay
          triggerFrames={[0]}
          durationFrames={Math.max(10, Math.round(fps * 0.22))}
        />
      </div>
    </AbsoluteFill>
  );
};
