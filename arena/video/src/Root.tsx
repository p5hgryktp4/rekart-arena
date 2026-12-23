import React from "react";
import { Composition, Still } from "remotion";
import { ACTIVE_TIMELINE } from "./generated/active-timeline";
import { ArenaIntroVideo } from "./ArenaIntroVideo";
import { CoverStill } from "./scenes/CoverStill";
import { BroadcastCompositions } from "./BroadcastCompositions";

export const RemotionRoot: React.FC = () => {
  const { width, height, fps, totalFrames } = ACTIVE_TIMELINE.video;
  return (
    <>
      <Composition
        id="ArenaIntro"
        component={ArenaIntroVideo}
        durationInFrames={totalFrames}
        fps={fps}
        width={width}
        height={height}
        defaultProps={{ timeline: ACTIVE_TIMELINE }}
      />
      <Still
        id="ArenaCover"
        component={CoverStill}
        width={width}
        height={height}
        defaultProps={{ portal: ACTIVE_TIMELINE.portal, locale: ACTIVE_TIMELINE.locale }}
      />
      <BroadcastCompositions />
    </>
  );
};
