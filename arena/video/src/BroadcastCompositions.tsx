import React from "react";
import { Composition, Still } from "remotion";
import { P5RaceOpener } from "./p5/P5RaceOpener";
import { P5PosterStill } from "./p5/P5PosterStill";
import { P5Popular22Sheet } from "./p5/P5Popular22Sheet";
import { P5TournamentMasterOpener } from "./p5/P5TournamentMasterOpener";
import { P5TournamentHeatIntro } from "./p5/P5TournamentHeatIntro";
import { P5TournamentAdvancement } from "./p5/P5TournamentAdvancement";
import { P5TournamentPodium } from "./p5/P5TournamentPodium";
import { P5BroadcastOutro } from "./p5/P5BroadcastOutro";
import { ArenaRaceOpener } from "./arena/ArenaRaceOpener";
import { ArenaPosterStill } from "./arena/ArenaPosterStill";
import { ArenaTournamentMasterOpener } from "./arena/ArenaTournamentMasterOpener";
import { ArenaTournamentHeatIntro } from "./arena/ArenaTournamentHeatIntro";
import { ArenaTournamentAdvancement } from "./arena/ArenaTournamentAdvancement";
import { ArenaTournamentPodium } from "./arena/ArenaTournamentPodium";
import { ArenaBroadcastOutro } from "./arena/ArenaBroadcastOutro";
import { ArenaTimeTrialPoster } from "./arena/ArenaTimeTrialPoster";
import { ArenaTimeTrialCoverIntro } from "./arena/ArenaTimeTrialCoverIntro";
import { ArenaTimeTrialRulesOpener } from "./arena/ArenaTimeTrialRulesOpener";
import {
  ArenaTimeTrialBroadcastProps,
  ArenaTimeTrialRulesOpenerProps,
  DEFAULT_TIME_TRIAL_BROADCAST_PROPS,
  DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS,
  computeTimeTrialCoverIntroTimeline,
  computeTimeTrialPosterSpec,
  computeTimeTrialRulesOpenerTimeline,
} from "./arena/time-trial-types";
import {
  DEFAULT_P5_OPENER_PROPS,
  P5RaceOpenerProps,
  computeP5Timeline,
} from "./p5/types";
import {
  DEFAULT_BROADCAST_OUTRO_PROPS,
  DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS,
  DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS,
  DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS,
  DEFAULT_TOURNAMENT_PODIUM_PROPS,
  P5BroadcastOutroProps,
  P5TournamentAdvancementProps,
  P5TournamentHeatIntroProps,
  P5TournamentMasterOpenerProps,
  P5TournamentPodiumProps,
  computeAdvancementTimeline,
  computeHeatIntroTimeline,
  computeMasterOpenerTimeline,
  computeOutroTimeline,
  computePodiumTimeline,
} from "./p5/tournament-types";

export const BroadcastCompositions: React.FC = () => {
  const p5DefaultTl = computeP5Timeline(DEFAULT_P5_OPENER_PROPS);
  const masterDefaultTl = computeMasterOpenerTimeline(
    DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS
  );
  const heatDefaultTl = computeHeatIntroTimeline(
    DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS
  );
  const advDefaultTl = computeAdvancementTimeline(
    DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS
  );
  const podiumDefaultTl = computePodiumTimeline(DEFAULT_TOURNAMENT_PODIUM_PROPS);
  const outroDefaultTl = computeOutroTimeline(DEFAULT_BROADCAST_OUTRO_PROPS);

  const arenaDefaultOpenerProps: P5RaceOpenerProps = {
    ...DEFAULT_P5_OPENER_PROPS,
    schema: "rekart-arena-race-opener/v1",
    track: {
      ...DEFAULT_P5_OPENER_PROPS.track,
      minimapSrc: `minimaps/arena/${DEFAULT_P5_OPENER_PROPS.track.id}.svg`,
    },
    audio: {
      ...DEFAULT_P5_OPENER_PROPS.audio,
      bgmSrc: "audio/arena/arena-telemetry-bgm.wav",
    },
  };
  const arenaDefaultOpenerTl = computeP5Timeline(arenaDefaultOpenerProps, {
    maxPerWave: 8,
  });
  const arenaHeatDefaultTl = computeHeatIntroTimeline(
    DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS,
    { maxPerWave: 8, singlePage: true }
  );
  const arenaTtPosterSpec = computeTimeTrialPosterSpec(
    DEFAULT_TIME_TRIAL_BROADCAST_PROPS
  );
  const arenaTtCoverIntroDefaultTl = computeTimeTrialCoverIntroTimeline(
    DEFAULT_TIME_TRIAL_BROADCAST_PROPS
  );
  const arenaTtRulesDefaultTl = computeTimeTrialRulesOpenerTimeline(
    DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS
  );

  return (
    <>
      {/* Pipeline 1: Persona 5 Programmatic Single-Match Race Opener & Poster */}
      <Composition
        id="P5RaceOpener"
        component={P5RaceOpener as unknown as React.FC<Record<string, unknown>>}
        durationInFrames={p5DefaultTl.totalFrames}
        fps={p5DefaultTl.fps}
        width={p5DefaultTl.width}
        height={p5DefaultTl.height}
        defaultProps={DEFAULT_P5_OPENER_PROPS as unknown as Record<string, unknown>}
        calculateMetadata={({ props }) => {
          const typed = (props as unknown as P5RaceOpenerProps) || DEFAULT_P5_OPENER_PROPS;
          const tl = computeP5Timeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />
      <Still
        id="P5RacePoster"
        component={P5PosterStill as unknown as React.FC<Record<string, unknown>>}
        width={p5DefaultTl.width}
        height={p5DefaultTl.height}
        defaultProps={DEFAULT_P5_OPENER_PROPS as unknown as Record<string, unknown>}
        calculateMetadata={({ props }) => {
          const typed = (props as unknown as P5RaceOpenerProps) || DEFAULT_P5_OPENER_PROPS;
          const tl = computeP5Timeline(typed);
          return {
            width: tl.width,
            height: tl.height,
          };
        }}
      />
      <Still
        id="P5Popular22Sheet"
        component={P5Popular22Sheet as unknown as React.FC<Record<string, unknown>>}
        width={2560}
        height={3240}
        defaultProps={{}}
      />

      {/* Pipeline 1: Persona 5 Adaptive Multi-Heat Tournament Chapters (2..32 Entrants) */}
      <Composition
        id="P5TournamentMasterOpener"
        component={
          P5TournamentMasterOpener as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={masterDefaultTl.totalFrames}
        fps={masterDefaultTl.fps}
        width={masterDefaultTl.width}
        height={masterDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentMasterOpenerProps) ||
            DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS;
          const tl = computeMasterOpenerTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="P5TournamentHeatIntro"
        component={
          P5TournamentHeatIntro as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={heatDefaultTl.totalFrames}
        fps={heatDefaultTl.fps}
        width={heatDefaultTl.width}
        height={heatDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentHeatIntroProps) ||
            DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS;
          const tl = computeHeatIntroTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="P5TournamentAdvancement"
        component={
          P5TournamentAdvancement as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={advDefaultTl.totalFrames}
        fps={advDefaultTl.fps}
        width={advDefaultTl.width}
        height={advDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentAdvancementProps) ||
            DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS;
          const tl = computeAdvancementTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="P5TournamentPodium"
        component={
          P5TournamentPodium as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={podiumDefaultTl.totalFrames}
        fps={podiumDefaultTl.fps}
        width={podiumDefaultTl.width}
        height={podiumDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_PODIUM_PROPS as unknown as Record<string, unknown>
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentPodiumProps) ||
            DEFAULT_TOURNAMENT_PODIUM_PROPS;
          const tl = computePodiumTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="P5BroadcastOutro"
        component={
          P5BroadcastOutro as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={outroDefaultTl.totalFrames}
        fps={outroDefaultTl.fps}
        width={outroDefaultTl.width}
        height={outroDefaultTl.height}
        defaultProps={
          DEFAULT_BROADCAST_OUTRO_PROPS as unknown as Record<string, unknown>
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5BroadcastOutroProps) ||
            DEFAULT_BROADCAST_OUTRO_PROPS;
          const tl = computeOutroTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      {/* Pipeline 2: Official ReKart Arena Website Style ("APEX Sunlit Ceramic Motorsport") */}
      <Composition
        id="ArenaRaceOpener"
        component={ArenaRaceOpener as unknown as React.FC<Record<string, unknown>>}
        durationInFrames={arenaDefaultOpenerTl.totalFrames}
        fps={arenaDefaultOpenerTl.fps}
        width={arenaDefaultOpenerTl.width}
        height={arenaDefaultOpenerTl.height}
        defaultProps={arenaDefaultOpenerProps as unknown as Record<string, unknown>}
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5RaceOpenerProps) || arenaDefaultOpenerProps;
          const tl = computeP5Timeline(typed, { maxPerWave: 8 });
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />
      <Still
        id="ArenaRacePoster"
        component={ArenaPosterStill as unknown as React.FC<Record<string, unknown>>}
        width={arenaDefaultOpenerTl.width}
        height={arenaDefaultOpenerTl.height}
        defaultProps={arenaDefaultOpenerProps as unknown as Record<string, unknown>}
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5RaceOpenerProps) || arenaDefaultOpenerProps;
          const tl = computeP5Timeline(typed, { maxPerWave: 8 });
          return {
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="ArenaTournamentMasterOpener"
        component={
          ArenaTournamentMasterOpener as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={masterDefaultTl.totalFrames}
        fps={masterDefaultTl.fps}
        width={masterDefaultTl.width}
        height={masterDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentMasterOpenerProps) ||
            DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS;
          const tl = computeMasterOpenerTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="ArenaTournamentHeatIntro"
        component={
          ArenaTournamentHeatIntro as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={arenaHeatDefaultTl.totalFrames}
        fps={arenaHeatDefaultTl.fps}
        width={arenaHeatDefaultTl.width}
        height={arenaHeatDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentHeatIntroProps) ||
            DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS;
          const tl = computeHeatIntroTimeline(typed, {
            maxPerWave: 8,
            singlePage: true,
          });
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="ArenaTournamentAdvancement"
        component={
          ArenaTournamentAdvancement as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={advDefaultTl.totalFrames}
        fps={advDefaultTl.fps}
        width={advDefaultTl.width}
        height={advDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentAdvancementProps) ||
            DEFAULT_TOURNAMENT_ADVANCEMENT_PROPS;
          const tl = computeAdvancementTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="ArenaTournamentPodium"
        component={
          ArenaTournamentPodium as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={podiumDefaultTl.totalFrames}
        fps={podiumDefaultTl.fps}
        width={podiumDefaultTl.width}
        height={podiumDefaultTl.height}
        defaultProps={
          DEFAULT_TOURNAMENT_PODIUM_PROPS as unknown as Record<string, unknown>
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5TournamentPodiumProps) ||
            DEFAULT_TOURNAMENT_PODIUM_PROPS;
          const tl = computePodiumTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="ArenaBroadcastOutro"
        component={
          ArenaBroadcastOutro as unknown as React.FC<Record<string, unknown>>
        }
        durationInFrames={outroDefaultTl.totalFrames}
        fps={outroDefaultTl.fps}
        width={outroDefaultTl.width}
        height={outroDefaultTl.height}
        defaultProps={
          DEFAULT_BROADCAST_OUTRO_PROPS as unknown as Record<string, unknown>
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as P5BroadcastOutroProps) ||
            DEFAULT_BROADCAST_OUTRO_PROPS;
          const tl = computeOutroTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      {/* Pipeline 2b: Official ReKart Arena Time Trial Broadcast (16:9 Cover Poster, 2.0s Cover Intro & 4.8s Evergreen Rules Opener) */}
      <Still
        id="ArenaTimeTrialPoster"
        component={
          ArenaTimeTrialPoster as unknown as React.FC<Record<string, unknown>>
        }
        width={arenaTtPosterSpec.width}
        height={arenaTtPosterSpec.height}
        defaultProps={
          DEFAULT_TIME_TRIAL_BROADCAST_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as ArenaTimeTrialBroadcastProps) ||
            DEFAULT_TIME_TRIAL_BROADCAST_PROPS;
          const spec = computeTimeTrialPosterSpec(typed);
          return {
            width: spec.width,
            height: spec.height,
          };
        }}
      />

      <Composition
        id="ArenaTimeTrialCoverIntro"
        component={
          ArenaTimeTrialCoverIntro as unknown as React.FC<
            Record<string, unknown>
          >
        }
        durationInFrames={arenaTtCoverIntroDefaultTl.totalFrames}
        fps={arenaTtCoverIntroDefaultTl.fps}
        width={arenaTtCoverIntroDefaultTl.width}
        height={arenaTtCoverIntroDefaultTl.height}
        defaultProps={
          DEFAULT_TIME_TRIAL_BROADCAST_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as ArenaTimeTrialBroadcastProps) ||
            DEFAULT_TIME_TRIAL_BROADCAST_PROPS;
          const tl = computeTimeTrialCoverIntroTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />

      <Composition
        id="ArenaTimeTrialRulesOpener"
        component={
          ArenaTimeTrialRulesOpener as unknown as React.FC<
            Record<string, unknown>
          >
        }
        durationInFrames={arenaTtRulesDefaultTl.totalFrames}
        fps={arenaTtRulesDefaultTl.fps}
        width={arenaTtRulesDefaultTl.width}
        height={arenaTtRulesDefaultTl.height}
        defaultProps={
          DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS as unknown as Record<
            string,
            unknown
          >
        }
        calculateMetadata={({ props }) => {
          const typed =
            (props as unknown as ArenaTimeTrialRulesOpenerProps) ||
            DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS;
          const tl = computeTimeTrialRulesOpenerTimeline(typed);
          return {
            durationInFrames: tl.totalFrames,
            fps: tl.fps,
            width: tl.width,
            height: tl.height,
          };
        }}
      />
    </>
  );
};
