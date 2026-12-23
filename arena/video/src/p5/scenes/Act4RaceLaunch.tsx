import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import {
  P5HalftoneBackground,
  P5TournamentBrandPlaque,
} from "../P5Primitives";
import {
  P5CtaInfo,
  P5EventInfo,
  P5_COLORS,
  P5_FONTS,
  computeP5CountdownStepFrames,
} from "../types";

export const Act4RaceLaunch: React.FC<{
  cta: P5CtaInfo;
  event?: P5EventInfo;
}> = ({ cta, event }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const stepFrames = computeP5CountdownStepFrames(fps, durationInFrames);
  const countIdx = Math.min(2, Math.floor(frame / stepFrames));
  const localStepFrame = Math.max(0, frame - countIdx * stepFrames);
  const brandName = event?.brandName || "REKART ARENA";

  const countPop = spring({
    frame: localStepFrame,
    fps,
    config: { damping: 11, stiffness: 260, mass: 0.55 },
  });

  // Final 7 frames of "1": crisp diagonal cut wipe straight into the race video
  const outStart = Math.max(stepFrames * 2 + 12, durationInFrames - 7);
  const outProgress =
    frame >= outStart
      ? interpolate(frame, [outStart, durationInFrames - 1], [0, 1], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 0;

  const variants: Array<"crimson" | "invert" | "obsidian"> = ["crimson", "invert", "obsidian"];
  const activeBg = variants[countIdx];

  return (
    <AbsoluteFill>
      <P5HalftoneBackground
        variant={activeBg}
        focalX={960}
        focalY={540}
      />

      {/* Persistent Top-Center REKART ARENA Crest */}
      <div
        style={{
          position: "absolute",
          top: 46,
          left: 0,
          right: 0,
          display: "flex",
          justifyContent: "center",
          zIndex: 60,
        }}
      >
        <P5TournamentBrandPlaque brandName={brandName} size="md" rotateDeg={-2} />
      </div>

      <AbsoluteFill
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 45,
        }}
      >
        {/* Giant Tilted 3-2-1 Countdown Slab */}
        <div
          style={{
            marginTop: 42,
            transform: `scale(${interpolate(countPop, [0, 1], [2.4, 1]).toFixed(3)}) rotate(${countIdx === 1 ? 8 : -8}deg)`,
            backgroundColor:
              countIdx === 2 ? P5_COLORS.yellow : countIdx === 1 ? P5_COLORS.ink : P5_COLORS.paper,
            color:
              countIdx === 2 ? P5_COLORS.ink : countIdx === 1 ? P5_COLORS.paper : P5_COLORS.ink,
            border: `14px solid ${countIdx === 1 ? P5_COLORS.crimsonBright : P5_COLORS.ink}`,
            boxShadow: `28px 28px 0 ${countIdx === 2 ? P5_COLORS.crimsonBright : P5_COLORS.ink}`,
            padding: "32px 124px",
            clipPath: "polygon(6% 0, 100% 5%, 94% 100%, 0 95%)",
            fontFamily: P5_FONTS.display,
            fontWeight: 900,
            fontSize: 368,
            lineHeight: 0.9,
          }}
        >
          {cta.countdownWords[countIdx] || String(3 - countIdx)}
        </div>
      </AbsoluteFill>

      {/* Final Diagonal Cut-to-Race Wipe at the end of "1" */}
      {outProgress > 0 && (
        <AbsoluteFill style={{ zIndex: 140, pointerEvents: "none" }}>
          <div
            style={{
              position: "absolute",
              inset: "-15%",
              backgroundColor: P5_COLORS.ink,
              clipPath: `polygon(0 0, ${interpolate(outProgress, [0, 1], [0, 130]).toFixed(1)}% 0, ${interpolate(outProgress, [0, 1], [-25, 115]).toFixed(1)}% 100%, 0 100%)`,
            }}
          />
          {outProgress > 0.72 && (
            <AbsoluteFill
              style={{
                backgroundColor: P5_COLORS.paper,
                opacity: interpolate(outProgress, [0.72, 1], [0, 0.92]),
              }}
            />
          )}
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};
