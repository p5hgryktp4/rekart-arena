import React, { useMemo } from "react";
import { AbsoluteFill, Audio, interpolate, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { linearTiming, TransitionSeries } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";

import type { TimelineData } from "./generated/active-timeline";
import { BeatScene, BeatCue } from "./scenes/BeatScene";
import { COLORS } from "./theme";

export const ArenaIntroVideo: React.FC<{ timeline: TimelineData }> = ({ timeline }) => {
  const frame = useCurrentFrame();
  const { durationInFrames, fps } = useVideoConfig();
  const transitionFrames = timeline.video.transitionFrames;
  const totalProgress = interpolate(frame, [0, durationInFrames], [0, 100], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Precompute global speech intervals [startFrame, endFrame] for smooth voice-aware BGM ducking
  const speechSpans = useMemo(() => {
    const spans: Array<[number, number]> = [];
    for (const s of timeline.scenes) {
      const baseFrame = Math.round(s.globalStartSec * fps);
      for (const c of s.cues) {
        spans.push([baseFrame + c.startFrame, baseFrame + c.endFrame]);
      }
    }
    return spans;
  }, [timeline, fps]);

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio }}>
      {/* Original game `title.mp3` BGM mastered at -21 LUFS, clearly audible & gently ducked under narration */}
      <Audio
        src={staticFile("audio/title-bgm.mp3")}
        loop
        volume={(f) => {
          const fadeIn = interpolate(f, [0, fps * 0.8], [0, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          const fadeOut = interpolate(f, [durationInFrames - fps * 2.2, durationInFrames], [1, 0], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });

          // Balanced broadcast ducking (+1 dB over prior cut; title-bgm.mp3 mastered at -23.4 dB mean):
          // - Speaking: 0.25 (~ -35.4 dB, ~17 dB below voice -> warm audible bed, never masks voice)
          // - Pauses / Intro / Outro bumpers: 0.45 (~ -30.3 dB -> bright nostalgic swell between lines)
          const attackFrames = 5;
          const releaseFrames = 10;
          let duck = 0;
          for (let i = 0; i < speechSpans.length; i += 1) {
            const [s, e] = speechSpans[i];
            if (f >= s && f <= e) {
              duck = 1;
              break;
            }
            if (f >= s - attackFrames && f < s) {
              duck = Math.max(duck, (f - (s - attackFrames)) / attackFrames);
            } else if (f > e && f <= e + releaseFrames) {
              duck = Math.max(duck, 1 - (f - e) / releaseFrames);
            }
          }

          const targetVol = 0.45 - duck * 0.2; // 0.25 while speaking, 0.45 during breaths/bumpers
          return targetVol * fadeIn * fadeOut;
        }}
      />

      <TransitionSeries>
        {timeline.scenes.map((scene, idx) => (
          <React.Fragment key={scene.id}>
            <TransitionSeries.Sequence durationInFrames={scene.durationFrames}>
              <Audio src={staticFile(scene.audioSrc)} volume={1.0} />
              <BeatScene cues={scene.cues as unknown as BeatCue[]} locale={timeline.locale} />
            </TransitionSeries.Sequence>

            {idx < timeline.scenes.length - 1 && (
              <TransitionSeries.Transition
                presentation={fade()}
                timing={linearTiming({ durationInFrames: transitionFrames })}
              />
            )}
          </React.Fragment>
        ))}
      </TransitionSeries>

      {/* Ultra-clean 6px top progress laser */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          height: 6,
          width: `${totalProgress.toFixed(2)}%`,
          background: `linear-gradient(90deg, ${COLORS.cobalt} 0%, ${COLORS.cobalt} 75%, ${COLORS.vermilion} 100%)`,
          zIndex: 60,
          pointerEvents: "none",
        }}
      />
    </AbsoluteFill>
  );
};
