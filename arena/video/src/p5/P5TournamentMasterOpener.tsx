import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  useVideoConfig,
} from "remotion";
import {
  P5CalendarHud,
  P5SlashWipeOverlay,
  resolveAssetSrc,
} from "./P5Primitives";
import { Act1CallingCard } from "./scenes/Act1CallingCard";
import { Act2FormatRules } from "./scenes/Act2FormatRules";
import { TournamentOverviewBracketScene } from "./scenes/TournamentOverviewBracketScene";
import {
  DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS,
  P5TournamentMasterOpenerProps,
  computeMasterOpenerTimeline,
} from "./tournament-types";
import { P5_COLORS } from "./types";

/**
 * Chapter 0 for Multi-Heat Tournaments (`9..32` entrants):
 *   Act 1: Tournament Calling Card & Official Website
 *   Act 2: Adaptive Tournament Rules (`2x2` "赛制法则")
 *   Act 3: Full 9..32 Entrant Snake-Seeded Group Bracket Overview
 */
export const P5TournamentMasterOpener: React.FC<P5TournamentMasterOpenerProps> = (
  rawProps
) => {
  const props: P5TournamentMasterOpenerProps = {
    ...DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS,
    ...rawProps,
    event: {
      ...DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.event,
      ...(rawProps?.event || {}),
    },
    track: {
      ...DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.track,
      ...(rawProps?.track || {}),
    },
    format: {
      ...DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.format,
      ...(rawProps?.format || {}),
    },
    groups:
      Array.isArray(rawProps?.groups) && rawProps.groups.length > 0
        ? rawProps.groups
        : DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.groups,
    audio: {
      ...DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.audio,
      ...(rawProps?.audio || {}),
    },
    video: {
      ...DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const { width, height, fps, durationInFrames } = useVideoConfig();
  const tl = useMemo(
    () =>
      computeMasterOpenerTimeline({
        ...props,
        video: { ...props.video, width, height, fps },
      }),
    [props, width, height, fps]
  );

  const slashTriggers = useMemo(
    () => [tl.rulesStart, tl.bracketStart],
    [tl.rulesStart, tl.bracketStart]
  );

  const scaleX = width / 1920;
  const scaleY = height / 1080;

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

          {props.format.rules.slice(0, 4).map((_, idx) => (
            <Sequence
              key={`sfx-rule-${idx}`}
              from={tl.rulesStart + Math.round(fps * (0.14 + idx * 0.16))}
              durationInFrames={Math.round(fps * 0.5)}
            >
              <Audio
                src={resolveAssetSrc("audio/p5/sfx-slam.wav")}
                volume={props.audio.sfxVolume * 0.78}
              />
            </Sequence>
          ))}

          {props.groups.map((_, gIdx) => (
            <Sequence
              key={`sfx-grp-${gIdx}`}
              from={tl.bracketStart + Math.round(fps * (0.06 + gIdx * 0.1))}
              durationInFrames={Math.round(fps * 0.5)}
            >
              <Audio
                src={resolveAssetSrc("audio/p5/sfx-cutin.wav")}
                volume={props.audio.sfxVolume * 0.68}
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
          <Act1CallingCard event={props.event} track={props.track} />
        </Sequence>

        <Sequence from={tl.rulesStart} durationInFrames={tl.rulesFrames}>
          <Act2FormatRules format={props.format} event={props.event} />
        </Sequence>

        <Sequence from={tl.bracketStart} durationInFrames={tl.bracketFrames}>
          <TournamentOverviewBracketScene
            groups={props.groups}
            totalEntrants={props.totalEntrants}
            finalistCount={props.finalistCount}
            totalMatches={props.totalMatches}
            event={props.event}
          />
        </Sequence>

        <P5CalendarHud
          dateStamp={props.event.dateStamp}
          dayOfWeek={props.event.dayOfWeek}
          timeOfDay={props.event.timeOfDay}
          brandName={props.event.brandName || "REKART ARENA"}
          eyebrow={props.event.eyebrow}
        />

        <P5SlashWipeOverlay
          triggerFrames={slashTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.24))}
        />
      </div>
    </AbsoluteFill>
  );
};
