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
  P5TournamentMatchScheduleItem,
  P5TournamentTierCountItem,
  P5TournamentTopSeedItem,
  computeMasterOpenerTimeline,
} from "../p5/tournament-types";
import { COLORS } from "../theme";
import { ArenaLaserWipeOverlay } from "./ArenaPrimitives";
import {
  ArenaAct1CallingCard,
  ArenaAct2FormatRules,
  ArenaScheduleSpotlightScene,
} from "./ArenaSharedActs";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

function buildFallbackMatchSchedule(
  props: P5TournamentMasterOpenerProps
): P5TournamentMatchScheduleItem[] {
  const qualItems: P5TournamentMatchScheduleItem[] = props.groups.map(
    (g, idx) => ({
      matchNumber: idx + 1,
      stageCode: `GROUP ${g.groupCode}`,
      stageTitle: g.groupTitle,
      isFinal: false,
      entrantCount: g.members.length || 8,
      advanceCount: g.advanceCount,
      ruleBadge: `前 ${g.advanceCount} 名晋级`,
      avgRating: g.avgRating,
      track: {
        ...props.track,
        name: g.trackName || props.track.name,
      },
    })
  );
  qualItems.push({
    matchNumber: props.totalMatches || qualItems.length + 1,
    stageCode: "GRAND FINAL",
    stageTitle: "总决赛",
    isFinal: true,
    entrantCount: props.finalistCount || 8,
    ruleBadge: "冠军决胜局",
    track: props.track,
  });
  return qualItems;
}

function buildFallbackTopSeeds(
  props: P5TournamentMasterOpenerProps
): P5TournamentTopSeedItem[] {
  return props.groups.slice(0, 4).map((g, idx) => {
    const m = g.members[0];
    const seed = m?.seed || idx + 1;
    return {
      slot: seed,
      seed,
      name: m?.name || `Seed_${seed}`,
      division: "AI",
      kart: m?.kart || "光明骑士 迅",
      stepLabel: m?.stepLabel || "16ms",
      tier: seed <= 2 ? "challenger" : "diamond",
      tierLabel: seed <= 2 ? "王者" : "钻石",
      statPrimary: m?.statPrimary || `SEED #${String(seed).padStart(2, "0")}`,
      groupCode: g.groupCode,
      groupTitle: g.groupTitle,
    };
  });
}

/**
 * Official ReKart Arena Website Style Tournament Master Opener (`9..32` entrants):
 *   Act 1: Sunlit Ceramic Event Hero + Official Website + 2D Track Console
 *   Act 2: Adaptive Tournament Rules (`2x2` "赛制法则")
 *   Act 3 (Scheme B): Full Chronological Match & 2D Circuit Roadmap + Official 6-Tier
 *          Field Strength Distribution + Top-Seed 3D Character+Kart Showcase Pods
 *          (eliminating the low-density 32-name plain-text dump that duplicated Heat Intros).
 */
export const ArenaTournamentMasterOpener: React.FC<
  P5TournamentMasterOpenerProps
> = (rawProps) => {
  const groups =
    Array.isArray(rawProps?.groups) && rawProps.groups.length > 0
      ? rawProps.groups
      : DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.groups;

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
    groups,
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

  const matchSchedule: P5TournamentMatchScheduleItem[] =
    Array.isArray(rawProps?.matchSchedule) && rawProps.matchSchedule.length > 0
      ? rawProps.matchSchedule
      : rawProps?.groups
        ? buildFallbackMatchSchedule(props)
        : DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.matchSchedule ||
          buildFallbackMatchSchedule(props);

  const tierDistribution: P5TournamentTierCountItem[] =
    Array.isArray(rawProps?.tierDistribution) &&
    rawProps.tierDistribution.length > 0
      ? rawProps.tierDistribution
      : DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.tierDistribution || [];

  const topSeeds: P5TournamentTopSeedItem[] =
    Array.isArray(rawProps?.topSeeds) && rawProps.topSeeds.length > 0
      ? rawProps.topSeeds
      : rawProps?.groups
        ? buildFallbackTopSeeds(props)
        : DEFAULT_TOURNAMENT_MASTER_OPENER_PROPS.topSeeds ||
          buildFallbackTopSeeds(props);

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
    () => (tl.bracketFrames > 0 ? [tl.rulesStart, tl.bracketStart] : [tl.rulesStart]),
    [tl.rulesStart, tl.bracketStart, tl.bracketFrames]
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

          {tl.bracketFrames > 0
            ? matchSchedule.slice(0, 5).map((_, mIdx) => (
                <Sequence
                  key={`arena-master-sched-${mIdx}`}
                  from={tl.bracketStart + Math.round(fps * (0.03 + mIdx * 0.055))}
                  durationInFrames={Math.round(fps * 0.4)}
                >
                  <Audio
                    src={resolveAssetSrc("audio/arena/sfx-card.wav")}
                    volume={props.audio.sfxVolume * 0.65}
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

        {tl.bracketFrames > 0 ? (
          <Sequence from={tl.bracketStart} durationInFrames={tl.bracketFrames}>
            <ArenaScheduleSpotlightScene
              matchSchedule={matchSchedule}
              tierDistribution={tierDistribution}
              topSeeds={topSeeds}
              totalEntrants={props.totalEntrants}
              finalistCount={props.finalistCount}
              totalMatches={props.totalMatches}
              avgRating={props.avgRating}
              event={props.event}
            />
          </Sequence>
        ) : null}

        <ArenaLaserWipeOverlay
          triggerFrames={wipeTriggers}
          durationFrames={Math.max(10, Math.round(fps * 0.22))}
        />
      </div>
    </AbsoluteFill>
  );
};
