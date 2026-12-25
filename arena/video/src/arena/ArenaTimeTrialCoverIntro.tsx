import React from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import { COLORS, SPRING_SMOOTH } from "../theme";
import { ArenaLaserWipeOverlay } from "./ArenaPrimitives";
import { ArenaTimeTrialPoster } from "./ArenaTimeTrialPoster";
import {
  ArenaTimeTrialBroadcastProps,
  resolveArenaTimeTrialProps,
} from "./time-trial-types";

/**
 * Short 2.0s Animated Time Trial Cover Splash Opener (`Composition` id: `ArenaTimeTrialCoverIntro`).
 *
 * Wraps `ArenaTimeTrialPoster` directly (`H7 Single truth`) so Chapter 1 matches the 16:9 cover
 * thumbnail 1:1 while adding an optical laser wipe entry, gentle camera settle, and Arena BGM/SFX
 * that flow cleanly into Chapter 2 (`ArenaTimeTrialRulesOpener`).
 */
export const ArenaTimeTrialCoverIntro: React.FC<
  Partial<ArenaTimeTrialBroadcastProps>
> = (rawProps) => {
  const props = resolveArenaTimeTrialProps(rawProps);
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const settle = spring({
    frame,
    fps,
    config: SPRING_SMOOTH,
  });
  const introScale = interpolate(settle, [0, 1], [1.028, 1.0]);

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, overflow: "hidden" }}>
      {props.audio.enableBgm && props.audio.bgmSrc ? (
        <Audio
          src={resolveAssetSrc(props.audio.bgmSrc)}
          loop
          volume={(f) => {
            const fadeIn = interpolate(f, [0, Math.round(fps * 0.18)], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
            const fadeOut = interpolate(
              f,
              [durationInFrames - Math.round(fps * 0.2), durationInFrames],
              [1, 0],
              { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
            );
            return props.audio.bgmVolume * fadeIn * fadeOut;
          }}
        />
      ) : null}

      {props.audio.enableSfx ? (
        <Sequence from={0} durationInFrames={Math.round(fps * 0.7)}>
          <Audio
            src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
            volume={props.audio.sfxVolume}
          />
        </Sequence>
      ) : null}

      <AbsoluteFill
        style={{
          transform: `scale(${introScale.toFixed(4)})`,
          transformOrigin: "center center",
        }}
      >
        <ArenaTimeTrialPoster {...props} />
      </AbsoluteFill>

      <ArenaLaserWipeOverlay
        triggerFrames={[0]}
        durationFrames={Math.max(10, Math.round(fps * 0.22))}
      />
    </AbsoluteFill>
  );
};
