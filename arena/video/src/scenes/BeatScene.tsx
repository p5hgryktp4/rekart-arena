import React from "react";
import { AbsoluteFill, Sequence, useVideoConfig } from "remotion";
import { BeatVisualCanvas, BeatVisualSpec } from "../components/BeatVisuals";
import { COLORS, FONTS } from "../theme";

export interface BeatCue {
  index: number;
  beatId: string;
  text: string;
  subtitle: string;
  visual: BeatVisualSpec;
  startFrame: number;
  endFrame: number;
  beatStartFrame: number;
  beatEndFrame: number;
}

export const BeatScene: React.FC<{
  cues: BeatCue[];
  locale?: string;
}> = ({ cues, locale = "zh" }) => {
  const { durationInFrames } = useVideoConfig();

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, fontFamily: FONTS.sans }}>
      {cues.map((cue, idx) => {
        const from = idx === 0 ? 0 : cue.beatStartFrame;
        const nextFrom = idx < cues.length - 1 ? cues[idx + 1].beatStartFrame : durationInFrames;
        const dur = Math.max(1, nextFrom - from);

        return (
          <Sequence key={cue.beatId} from={from} durationInFrames={dur}>
            <BeatVisualCanvas visual={cue.visual} beatDurationFrames={dur} locale={locale} />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
