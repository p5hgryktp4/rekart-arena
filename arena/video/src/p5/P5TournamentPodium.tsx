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
import {
  P5HalftoneBackground,
  P5PhantomEmblem,
  P5RansomText,
  P5Star,
  resolveAssetSrc,
} from "./P5Primitives";
import { TournamentHeaderBar } from "./scenes/TournamentHeaderBar";
import {
  DEFAULT_TOURNAMENT_PODIUM_PROPS,
  P5TournamentPodiumProps,
} from "./tournament-types";
import { P5_COLORS, P5_FONTS } from "./types";

/**
 * Final Championship Coronation & Full Grand-Final Standings (`P5TournamentPodium`).
 */
export const P5TournamentPodium: React.FC<P5TournamentPodiumProps> = (
  rawProps
) => {
  const props: P5TournamentPodiumProps = {
    ...DEFAULT_TOURNAMENT_PODIUM_PROPS,
    ...rawProps,
    event: {
      ...DEFAULT_TOURNAMENT_PODIUM_PROPS.event,
      ...(rawProps?.event || {}),
    },
    track: {
      ...DEFAULT_TOURNAMENT_PODIUM_PROPS.track,
      ...(rawProps?.track || {}),
    },
    standings:
      Array.isArray(rawProps?.standings) && rawProps.standings.length > 0
        ? rawProps.standings
        : DEFAULT_TOURNAMENT_PODIUM_PROPS.standings,
    progressNodes: Array.isArray(rawProps?.progressNodes)
      ? rawProps.progressNodes
      : DEFAULT_TOURNAMENT_PODIUM_PROPS.progressNodes,
    audio: {
      ...DEFAULT_TOURNAMENT_PODIUM_PROPS.audio,
      ...(rawProps?.audio || {}),
    },
    video: {
      ...DEFAULT_TOURNAMENT_PODIUM_PROPS.video,
      ...(rawProps?.video || {}),
    },
  };

  const frame = useCurrentFrame();
  const { width, height, fps, durationInFrames } = useVideoConfig();

  const scaleX = width / 1920;
  const scaleY = height / 1080;

  const champ = props.standings[0];
  const second = props.standings[1] || null;
  const third = props.standings[2] || null;
  const isSoloEntrant = props.totalEntrants === 1;
  const isSelfPlayStandings = isSoloEntrant && props.standings.length > 1;
  const hasCompactStandings = props.standings.length <= 3;
  const topStageBadge = isSelfPlayStandings
    ? "单人 8 车自博弈战报 · SELF-PLAY RESULTS"
    : isSoloEntrant
      ? "单人守擂完赛战报 · SOLO BENCHMARK"
      : "总决赛终局战报 · FINAL RESULTS";
  const topSubBadge = isSelfPlayStandings
    ? `单人 ${props.standings.length} 车同场 · 共 ${props.totalMatches} 局`
    : isSoloEntrant
      ? `单人基准实测 · 共 ${props.totalMatches} 局`
      : `${props.totalEntrants} 强争霸 · 共 ${props.totalMatches} 局`;
  const siteUrl =
    props.event.siteUrl !== undefined
      ? props.event.siteUrl
      : "https://arena.rekart.racing";

  const champPop = spring({
    frame: frame - 4,
    fps,
    config: { damping: 12, stiffness: 210, mass: 0.75 },
  });

  const podiumSubPop = spring({
    frame: frame - Math.round(fps * 0.28),
    fps,
    config: { damping: 14, stiffness: 195, mass: 0.75 },
  });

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
              [durationInFrames - Math.round(fps * 0.55), durationInFrames],
              [1, 0],
              { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
            );
            return props.audio.bgmVolume * fadeIn * fadeOut;
          }}
        />
      ) : null}

      {props.audio.enableSfx ? (
        <>
          <Sequence from={0} durationInFrames={Math.round(fps * 0.8)}>
            <Audio
              src={resolveAssetSrc("audio/p5/sfx-slash.wav")}
              volume={props.audio.sfxVolume}
            />
          </Sequence>
          <Sequence from={4} durationInFrames={Math.round(fps * 0.6)}>
            <Audio
              src={resolveAssetSrc("audio/p5/sfx-slam.wav")}
              volume={props.audio.sfxVolume * 0.95}
            />
          </Sequence>
          <Sequence
            from={Math.round(fps * 0.28)}
            durationInFrames={Math.round(fps * 0.6)}
          >
            <Audio
              src={resolveAssetSrc("audio/p5/sfx-cutin.wav")}
              volume={props.audio.sfxVolume * 0.8}
            />
          </Sequence>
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
        <P5HalftoneBackground variant="split" focalX={560} focalY={460} />

        <TournamentHeaderBar
          event={props.event}
          stageBadge={topStageBadge}
          subBadge={topSubBadge}
          progressNodes={props.progressNodes}
        />

        {/* Main 2-Column Podium Stage (`y = 134..1038`) */}
        <div
          style={{
            position: "absolute",
            top: 134,
            bottom: 40,
            left: 48,
            right: 48,
            display: "flex",
            alignItems: "stretch",
            gap: 32,
            zIndex: 35,
          }}
        >
          {/* Left Hero Column: Champion Coronation + 2nd & 3rd Podium Blades (`width = 920px`) */}
          <div
            style={{
              width: 920,
              flexShrink: 0,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 20,
            }}
          >
            {/* Champion Card */}
            {champ ? (
              <div
                style={{
                  backgroundColor: P5_COLORS.yellow,
                  color: P5_COLORS.ink,
                  border: `7px solid ${P5_COLORS.ink}`,
                  boxShadow: `18px 18px 0 ${P5_COLORS.crimsonBright}`,
                  padding: "24px 30px",
                  transform: `scale(${interpolate(champPop, [0, 1], [0.78, 1]).toFixed(3)}) rotate(-1.4deg)`,
                  position: "relative",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 16,
                  }}
                >
                  <P5RansomText
                    text={
                      isSoloEntrant
                        ? isSelfPlayStandings
                          ? "最快车位"
                          : "完赛基准"
                        : "总冠军"
                    }
                    fontSize={72}
                    startFrame={5}
                    noWrap
                    highlightColor={P5_COLORS.crimsonBright}
                  />

                  <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                    {champ.originBadge ? (
                      <span
                        style={{
                          backgroundColor: P5_COLORS.ink,
                          color: P5_COLORS.yellow,
                          border: `3.5px solid ${P5_COLORS.paper}`,
                          padding: "6px 16px",
                          fontFamily: P5_FONTS.sans,
                          fontWeight: 900,
                          fontSize: 21,
                          transform: "skewX(-10deg)",
                        }}
                      >
                        ★ {champ.originBadge}
                      </span>
                    ) : null}
                    <P5Star
                      size={64}
                      fill={P5_COLORS.crimsonBright}
                      stroke={P5_COLORS.ink}
                      rotateDeg={frame * 2.4}
                    />
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 26 }}>
                  <P5PhantomEmblem
                    seed={champ.name}
                    slot={1}
                    division={champ.division}
                    avatarSrc={champ.avatarSrc}
                    accentColor={P5_COLORS.crimsonBright}
                    size={176}
                  />

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontFamily: P5_FONTS.display,
                        fontWeight: 900,
                        fontSize: 66,
                        lineHeight: 1.02,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {champ.name}
                    </div>

                    <div
                      style={{
                        marginTop: 10,
                        display: "inline-block",
                        backgroundColor: P5_COLORS.ink,
                        color: P5_COLORS.paper,
                        border: `3.5px solid ${P5_COLORS.paper}`,
                        padding: "5px 18px",
                        fontFamily: P5_FONTS.sans,
                        fontWeight: 900,
                        fontSize: 25,
                        transform: "skewX(-8deg)",
                      }}
                    >
                      {champ.kart}
                    </div>

                    <div
                      style={{
                        marginTop: 12,
                        display: "flex",
                        alignItems: "center",
                        gap: 16,
                      }}
                    >
                      <span
                        style={{
                          backgroundColor: P5_COLORS.crimsonBright,
                          color: P5_COLORS.paper,
                          border: `3px solid ${P5_COLORS.ink}`,
                          padding: "4px 16px",
                          fontFamily: P5_FONTS.mono,
                          fontWeight: 900,
                          fontSize: 28,
                        }}
                      >
                        TIME // {champ.timeText}
                      </span>

                      <span
                        style={{
                          fontFamily: P5_FONTS.mono,
                          fontWeight: 900,
                          fontSize: 22,
                        }}
                      >
                        {champ.division} · {champ.stepLabel}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* 2ND & 3RD Runner-Up Blades */}
            {second || third ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: second && third ? "1fr 1fr" : "1fr",
                gap: 20,
                transform: `translateY(${interpolate(podiumSubPop, [0, 1], [160, 0]).toFixed(1)}px)`,
              }}
            >
              {[
                { item: second, label: "2ND · 亚军", accent: P5_COLORS.cyan },
                { item: third, label: "3RD · 季军", accent: P5_COLORS.paper },
              ].map(({ item, label, accent }, rIdx) =>
                item ? (
                  <div
                    key={label}
                    style={{
                      backgroundColor: P5_COLORS.ink,
                      color: P5_COLORS.paper,
                      border: `5px solid ${accent}`,
                      boxShadow: `11px 11px 0 ${P5_COLORS.ink}`,
                      padding: "16px 20px",
                      transform: `rotate(${rIdx === 0 ? -1.1 : 1.1}deg)`,
                      display: "flex",
                      alignItems: "center",
                      gap: 16,
                      minWidth: 0,
                    }}
                  >
                    <P5PhantomEmblem
                      seed={item.name}
                      slot={item.rank}
                      division={item.division}
                      avatarSrc={item.avatarSrc}
                      accentColor={accent}
                      size={92}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          display: "inline-block",
                          backgroundColor: accent,
                          color: P5_COLORS.ink,
                          padding: "2px 12px",
                          fontFamily: P5_FONTS.sans,
                          fontWeight: 900,
                          fontSize: 18,
                          transform: "skewX(-10deg)",
                        }}
                      >
                        {label}
                      </div>
                      <div
                        style={{
                          marginTop: 6,
                          fontFamily: P5_FONTS.display,
                          fontWeight: 900,
                          fontSize: 32,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {item.name}
                      </div>
                      <div
                        style={{
                          fontFamily: P5_FONTS.sans,
                          fontWeight: 800,
                          fontSize: 17,
                          color: P5_COLORS.yellow,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {String(item.kart || "").replace(/\s*\([^)]*\)\s*$/, "")}
                      </div>
                      <div
                        style={{
                          marginTop: 4,
                          fontFamily: P5_FONTS.mono,
                          fontWeight: 900,
                          fontSize: 20,
                        }}
                      >
                        {item.timeText}
                      </div>
                    </div>
                  </div>
                ) : null
              )}
            </div>
            ) : null}

            {/* Official Arena Website Closing Plaque */}
            {siteUrl ? (
              <div
                style={{
                  backgroundColor: P5_COLORS.ink,
                  border: `5.5px solid ${P5_COLORS.paper}`,
                  boxShadow: `12px 12px 0 ${P5_COLORS.crimsonBright}`,
                  padding: "14px 28px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  transform: "rotate(-0.9deg)",
                }}
              >
                <span
                  style={{
                    backgroundColor: P5_COLORS.yellow,
                    color: P5_COLORS.ink,
                    border: `3px solid ${P5_COLORS.ink}`,
                    padding: "4px 14px",
                    fontFamily: P5_FONTS.sans,
                    fontWeight: 900,
                    fontSize: 20,
                    transform: "skewX(-10deg)",
                  }}
                >
                  ★ 报名参赛 & 下载 .KSVX 录像
                </span>
                <span
                  style={{
                    fontFamily: P5_FONTS.mono,
                    fontWeight: 900,
                    fontSize: 32,
                    color: P5_COLORS.yellow,
                  }}
                >
                  {siteUrl}
                </span>
              </div>
            ) : null}
          </div>

          {/* Right Column: Complete Grand Final Standings (`1..8`) */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: P5_COLORS.ink,
              border: `6px solid ${P5_COLORS.paper}`,
              boxShadow: `16px 16px 0 ${P5_COLORS.ink}`,
              padding: "20px 24px",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 14,
                paddingBottom: 10,
                borderBottom: "3px solid rgba(255,255,255,0.22)",
              }}
            >
              <span
                style={{
                  backgroundColor: P5_COLORS.crimsonBright,
                  color: P5_COLORS.paper,
                  border: `3px solid ${P5_COLORS.paper}`,
                  padding: "5px 18px",
                  fontFamily: P5_FONTS.sans,
                  fontWeight: 900,
                  fontSize: 25,
                  transform: "skewX(-10deg)",
                }}
              >
                GRAND FINAL STANDINGS · 决赛总榜
              </span>
              <span
                style={{
                  fontFamily: P5_FONTS.sans,
                  fontWeight: 900,
                  fontSize: 23,
                  color: P5_COLORS.yellow,
                }}
              >
                {props.track.name}
              </span>
            </div>

            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                justifyContent: hasCompactStandings ? "flex-start" : "space-between",
                gap: hasCompactStandings ? 14 : 9,
              }}
            >
              {props.standings.slice(0, 8).map((row, idx) => {
                const rowIn = spring({
                  frame: frame - Math.round(fps * (0.12 + idx * 0.06)),
                  fps,
                  config: { damping: 14, stiffness: 210, mass: 0.72 },
                });
                const isTop3 = idx < 3;
                const shortKart = String(row.kart || "").replace(
                  /\s*\([^)]*\)\s*$/,
                  ""
                );
                return (
                  <div
                    key={`${row.rank}-${row.name}`}
                    style={{
                      ...(hasCompactStandings
                        ? { height: 108, flexShrink: 0 }
                        : { flex: 1 }),
                      backgroundColor:
                        idx === 0
                          ? P5_COLORS.yellow
                          : isTop3
                            ? "rgba(255,255,255,0.12)"
                            : "rgba(255,255,255,0.05)",
                      color: idx === 0 ? P5_COLORS.ink : P5_COLORS.paper,
                      border: `3px solid ${
                        idx === 0
                          ? P5_COLORS.ink
                          : isTop3
                            ? P5_COLORS.paper
                            : "rgba(255,255,255,0.22)"
                      }`,
                      padding: "0 18px",
                      display: "flex",
                      alignItems: "center",
                      gap: 14,
                      transform: `translateX(${interpolate(
                        rowIn,
                        [0, 1],
                        [620, 0]
                      ).toFixed(1)}px)`,
                    }}
                  >
                    <span
                      style={{
                        width: 58,
                        backgroundColor:
                          idx === 0
                            ? P5_COLORS.crimsonBright
                            : idx === 1
                              ? P5_COLORS.cyan
                              : idx === 2
                                ? P5_COLORS.paper
                                : "#1F2937",
                        color:
                          idx === 1 || idx === 2
                            ? P5_COLORS.ink
                            : P5_COLORS.paper,
                        textAlign: "center",
                        padding: "3px 0",
                        fontFamily: P5_FONTS.display,
                        fontWeight: 900,
                        fontSize: 26,
                        transform: "skewX(-10deg)",
                        flexShrink: 0,
                      }}
                    >
                      #{row.rank}
                    </span>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          fontFamily: P5_FONTS.display,
                          fontWeight: 900,
                          fontSize: 27,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {row.name}
                      </div>
                      <div
                        style={{
                          fontFamily: P5_FONTS.sans,
                          fontWeight: 800,
                          fontSize: 16,
                          color: idx === 0 ? P5_COLORS.crimson : P5_COLORS.yellow,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {shortKart}
                        {row.originBadge ? ` · ${row.originBadge}` : ""}
                      </div>
                    </div>

                    <div
                      style={{
                        fontFamily: P5_FONTS.mono,
                        fontWeight: 900,
                        fontSize: 24,
                        flexShrink: 0,
                      }}
                    >
                      {row.timeText}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};
