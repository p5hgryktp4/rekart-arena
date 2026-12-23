import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  interpolate,
  useVideoConfig,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import {
  DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS,
  P5TournamentMasterOpenerProps,
  computeMasterOpenerTimeline,
} from "../p5/tournament-types";
import { COLORS } from "../theme";
import { ArenaLaserWipeOverlay } from "./ArenaPrimitives";
import {
  ArenaAct1CallingCard,
  ArenaAct2FormatRules,
  ArenaOverviewBracketScene,
} from "./ArenaSharedActs";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

/**
 * Official ReKart Arena Website Style Tournament Master Opener (`9..32` entrants):
 *   Act 1: Sunlit Ceramic Event Hero + Official Website + 2D Track Console
 *   Act 2: Adaptive Tournament Rules (`2x2` "赛制法则")
 *   Act 3: Full 9..32 Entrant Snake-Seeded Group Bracket Overview (kart omitted for crisp readable names)
 */
export const ArenaTournamentMasterOpener: React.FC<
  P5TournamentMasterOpenerProps
> = (rawProps) => {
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
      bgmSrc: resolveArenaBgmSrc(rawProps?.audio?.bgmSrc),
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

  const wipeTriggers = useMemo(
    () => [tl.rulesStart, tl.bracketStart],
    [tl.rulesStart, tl.bracketStart]
  );

  const scaleX = width / 1920;
  const scaleY = height / 1080;

  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.studio, overflow: "hidden" }}>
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
          {[0, ...wipeTriggers].map((wf) => (
            <Sequence
              key={`arena-master-tr-${wf}`}
              from={Math.max(0, wf - 3)}
              durationInFrames={Math.round(fps * 0.7)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
                volume={props.audio.sfxVolume}
              />
            </Sequence>
          ))}

          {props.format.rules.slice(0, 4).map((_, idx) => (
            <Sequence
              key={`arena-master-rule-${idx}`}
              from={tl.rulesStart + Math.round(fps * (0.08 + idx * 0.09))}
              durationInFrames={Math.round(fps * 0.4)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                volume={props.audio.sfxVolume * 0.75}
              />
            </Sequence>
          ))}

          {props.groups.map((_, gIdx) => (
            <Sequence
              key={`arena-master-grp-${gIdx}`}
              from={tl.bracketStart + Math.round(fps * (0.05 + gIdx * 0.08))}
              durationInFrames={Math.round(fps * 0.4)}
            >
              <Audio
                src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                volume={props.audio.sfxVolume * 0.7}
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
          <ArenaAct1CallingCard
            event={props.event}
            track={props.track}
            totalEntrants={props.totalEntrants}
            totalMatches={props.totalMatches}
          />
        </Sequence>

        <Sequence from={tl.rulesStart} durationInFrames={tl.rulesFrames}>
          <ArenaAct2FormatRules format={props.format} event={props.event} />
        </Sequence>

        <Sequence from={tl.bracketStart} durationInFrames={tl.bracketFrames}>
          <ArenaOverviewBracketScene
            groups={props.groups}
            totalEntrants={props.totalEntrants}
            finalistCount={props.finalistCount}
            totalMatches={props.totalMatches}
            event={props.event}
          />
        </Sequence>

        <ArenaLaserWipeOverlay
          triggerFrames={wipeTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.22))}
        />
      </div>
    </AbsoluteFill>
  );
};
