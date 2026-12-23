import React from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { resolveAssetSrc } from "../p5/P5Primitives";
import {
  DEFAULT_TOURNAMENT_PODIUM_PROPS,
  P5TournamentPodiumProps,
} from "../p5/tournament-types";
import { COLORS, FONTS, SPRING_POP, SPRING_SNAPPY } from "../theme";
import {
  ARENA_SHADOWS,
  ArenaDriverBadge,
  ArenaStudioBackground,
  ArenaTopbar,
  ArenaVermilionDot,
  ensureHttpsUrl,
} from "./ArenaPrimitives";

function resolveArenaBgmSrc(rawBgm?: string): string {
  if (!rawBgm || rawBgm === "audio/p5/p5-acid-jazz-bgm.wav") {
    return "audio/arena/arena-telemetry-bgm.wav";
  }
  return rawBgm;
}

/**
 * Official ReKart Arena Website Style Grand Champion Coronation & Final Standings (`ArenaTournamentPodium`).
 */
export const ArenaTournamentPodium: React.FC<P5TournamentPodiumProps> = (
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
      bgmSrc: resolveArenaBgmSrc(rawProps?.audio?.bgmSrc),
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
  const isSingleRow = props.standings.length === 1;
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
  const siteUrl = ensureHttpsUrl(
    props.event.siteUrl !== undefined
      ? props.event.siteUrl
      : "https://arena.rekart.racing"
  );

  const champIn = spring({
    frame: frame - 3,
    fps,
    config: SPRING_POP,
  });
  const runnerIn = spring({
    frame: frame - Math.round(fps * 0.22),
    fps,
    config: SPRING_SNAPPY,
  });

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
          <Sequence from={0} durationInFrames={Math.round(fps * 0.7)}>
            <Audio
              src={resolveAssetSrc("audio/arena/sfx-transition.wav")}
              volume={props.audio.sfxVolume}
            />
          </Sequence>
          <Sequence from={4} durationInFrames={Math.round(fps * 0.5)}>
            <Audio
              src={resolveAssetSrc("audio/arena/sfx-card.wav")}
              volume={props.audio.sfxVolume * 0.92}
            />
          </Sequence>
          <Sequence
            from={Math.round(fps * 0.22)}
            durationInFrames={Math.round(fps * 0.5)}
          >
            <Audio
              src={resolveAssetSrc("audio/arena/sfx-card.wav")}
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
        <ArenaStudioBackground variant="ceramic" />
        <ArenaTopbar
          event={props.event}
          stageBadge={topStageBadge}
          subBadge={topSubBadge}
          progressNodes={props.progressNodes}
        />

        {/* Main 2-Column Podium Stage (`y = 116..1042`) */}
        <div
          style={{
            position: "absolute",
            top: 116,
            bottom: 36,
            left: 52,
            right: 52,
            display: "flex",
            alignItems: "stretch",
            gap: 28,
            zIndex: 35,
          }}
        >
          {/* Left Hero Column: Anodized Obsidian + Gold Champion Console + 2nd/3rd Ceramic Cards + Portal URL */}
          <div
            style={{
              width: 940,
              flexShrink: 0,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 14,
            }}
          >
            {champ ? (
              <div
                style={{
                  flex: isSingleRow ? 1 : 1.38,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "center",
                  backgroundColor: COLORS.obsidian,
                  color: "#FFFFFF",
                  borderTop: `6px solid ${COLORS.amber}`,
                  boxShadow: ARENA_SHADOWS.obsidian,
                  padding: isSingleRow ? "42px 44px" : "20px 30px",
                  opacity: interpolate(champIn, [0, 1], [0, 1]),
                  transform: `translateY(${interpolate(champIn, [0, 1], [28, 0]).toFixed(1)}px)`,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: isSingleRow ? 24 : 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                    <span
                      style={{
                        backgroundColor: COLORS.amber,
                        color: COLORS.obsidian,
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 21,
                        padding: "5px 16px",
                        borderRadius: 999,
                      }}
                    >
                      {isSoloEntrant
                        ? isSelfPlayStandings
                          ? "BEST SLOT · #1"
                          : "BENCHMARK · #1"
                        : "CHAMPION · #1"}
                    </span>
                    <span
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 44,
                        letterSpacing: "-0.02em",
                        color: "#FFFFFF",
                      }}
                    >
                      {isSoloEntrant
                        ? isSelfPlayStandings
                          ? "最快发车位"
                          : "完赛基准成绩"
                        : "总冠军"}
                      <ArenaVermilionDot size={14} />
                    </span>
                  </div>

                  {champ.originBadge ? (
                    <span
                      style={{
                        backgroundColor: "rgba(0, 196, 122, 0.18)",
                        border: "1px solid rgba(52, 211, 153, 0.42)",
                        color: "#6EE7B7",
                        padding: "6px 16px",
                        borderRadius: 999,
                        fontFamily: FONTS.sans,
                        fontWeight: 800,
                        fontSize: 19,
                      }}
                    >
                      ★ {champ.originBadge}
                    </span>
                  ) : null}
                </div>

                <div
                  style={{
                    flex: 1,
                    minHeight: 0,
                    display: "flex",
                    alignItems: "center",
                    gap: 24,
                  }}
                >
                  {champ.rigImageSrc ? (
                    <div
                      style={{
                        width: isSingleRow ? 360 : 320,
                        height: isSingleRow ? 340 : 285,
                        flexShrink: 0,
                        borderRadius: 14,
                        background:
                          "radial-gradient(ellipse 80% 70% at 50% 56%, rgba(245, 158, 11, 0.24), rgba(255, 255, 255, 0.04) 68%, transparent 100%)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        overflow: "visible",
                      }}
                    >
                      <Img
                        src={resolveAssetSrc(champ.rigImageSrc)}
                        style={{
                          width: "104%",
                          height: "104%",
                          objectFit: "contain",
                          filter: "drop-shadow(0 14px 22px rgba(0, 0, 0, 0.52))",
                        }}
                      />
                    </div>
                  ) : (
                    <ArenaDriverBadge
                      seed={champ.name}
                      slot={1}
                      division={champ.division}
                      avatarSrc={champ.avatarSrc}
                      accentColor={COLORS.amber}
                      size={220}
                    />
                  )}

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontFamily: FONTS.sans,
                        fontWeight: 900,
                        fontSize: 58,
                        lineHeight: 1.05,
                        letterSpacing: "-0.03em",
                        color: "#FFFFFF",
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
                        backgroundColor: COLORS.obsidian2,
                        border: `1px solid ${COLORS.ruleDarkStrong}`,
                        borderLeft: `4px solid ${COLORS.cobalt}`,
                        padding: "6px 16px",
                        fontFamily: FONTS.sans,
                        fontWeight: 800,
                        fontSize: 23,
                        color: "#E2E8F0",
                      }}
                    >
                      {champ.kart}
                    </div>

                    <div
                      style={{
                        marginTop: 14,
                        display: "flex",
                        alignItems: "center",
                        gap: 14,
                      }}
                    >
                      <span
                        style={{
                          backgroundColor: COLORS.cobalt,
                          color: "#FFFFFF",
                          padding: "5px 16px",
                          fontFamily: FONTS.mono,
                          fontWeight: 900,
                          fontSize: 26,
                        }}
                      >
                        FINISH // {champ.timeText}
                      </span>

                      <span
                        style={{
                          fontFamily: FONTS.mono,
                          fontWeight: 800,
                          fontSize: 19,
                          color: "#93C5FD",
                        }}
                      >
                        {champ.division} · {champ.stepLabel}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* 2ND & 3RD Runner-Up Ceramic Slabs (separate full-width rows) */}
            {second || third ? (
            <div
              style={{
                flex: 1.55,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
                gap: 12,
                opacity: interpolate(runnerIn, [0, 1], [0, 1]),
                transform: `translateY(${interpolate(runnerIn, [0, 1], [24, 0]).toFixed(1)}px)`,
              }}
            >
              {[
                {
                  item: second,
                  label: isSelfPlayStandings ? "2ND · 次席车位" : "2ND · 亚军",
                  accent: COLORS.cobalt,
                },
                {
                  item: third,
                  label: isSelfPlayStandings ? "3RD · 第三车位" : "3RD · 季军",
                  accent: COLORS.emerald,
                },
              ].map(({ item, label, accent }) =>
                item ? (
                  <div
                    key={label}
                    style={{
                      flex: 1,
                      minHeight: 0,
                      backgroundColor: COLORS.ceramic,
                      border: `1px solid ${COLORS.ruleStrong}`,
                      borderLeft: `6px solid ${accent}`,
                      boxShadow: ARENA_SHADOWS.card,
                      padding: "8px 24px 8px 16px",
                      display: "flex",
                      alignItems: "center",
                      gap: 20,
                      minWidth: 0,
                    }}
                  >
                    {item.rigImageSrc ? (
                      <div
                        style={{
                          width: 220,
                          height: "100%",
                          flexShrink: 0,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          overflow: "visible",
                        }}
                      >
                        <Img
                          src={resolveAssetSrc(item.rigImageSrc)}
                          style={{
                            width: "100%",
                            height: "104%",
                            objectFit: "contain",
                            filter: "drop-shadow(0 8px 12px rgba(5, 9, 20, 0.18))",
                          }}
                        />
                      </div>
                    ) : (
                      <ArenaDriverBadge
                        seed={item.name}
                        slot={item.rank}
                        division={item.division}
                        avatarSrc={item.avatarSrc}
                        accentColor={accent}
                        size={128}
                      />
                    )}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <span
                        style={{
                          display: "inline-block",
                          backgroundColor: COLORS.studio,
                          border: `1px solid ${COLORS.ruleStrong}`,
                          color: accent,
                          padding: "2px 12px",
                          borderRadius: 999,
                          fontFamily: FONTS.mono,
                          fontWeight: 900,
                          fontSize: 16,
                        }}
                      >
                        {label}
                      </span>
                      <div
                        style={{
                          marginTop: 4,
                          fontFamily: FONTS.sans,
                          fontWeight: 900,
                          fontSize: 32,
                          color: COLORS.ink,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {item.name}
                      </div>
                      <div
                        style={{
                          fontFamily: FONTS.sans,
                          fontWeight: 700,
                          fontSize: 16,
                          color: COLORS.inkBody,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {String(item.kart || "").replace(/\s*\([^)]*\)\s*$/, "")}
                        {item.driverName ? ` · ${item.driverName}` : ""}
                      </div>
                    </div>
                    <div
                      style={{
                        textAlign: "right",
                        flexShrink: 0,
                      }}
                    >
                      <div
                        style={{
                          fontFamily: FONTS.mono,
                          fontWeight: 900,
                          fontSize: 28,
                          color: COLORS.ink,
                        }}
                      >
                        {item.timeText}
                      </div>
                      {item.gapText ? (
                        <div
                          style={{
                            marginTop: 2,
                            fontFamily: FONTS.mono,
                            fontWeight: 800,
                            fontSize: 15,
                            color: accent,
                          }}
                        >
                          {item.gapText}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null
              )}
            </div>
            ) : null}

            {/* Official Portal Closing Plaque */}
            {siteUrl ? (
              <div
                style={{
                  backgroundColor: COLORS.ceramic,
                  border: `1.5px solid ${COLORS.ruleStrong}`,
                  borderLeft: `6px solid ${COLORS.cobalt}`,
                  boxShadow: ARENA_SHADOWS.card,
                  padding: "16px 26px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <span
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 800,
                    fontSize: 20,
                    color: COLORS.inkBody,
                  }}
                >
                  实时 AI 提交参赛 & 公开 .ksvx 遥测回放
                </span>
                <span
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 900,
                    fontSize: 28,
                    color: COLORS.cobalt,
                  }}
                >
                  {siteUrl}
                </span>
              </div>
            ) : null}
          </div>

          {/* Right Column: Official Portal `.lb-stage` Grand Final Standings (`1..8`) */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: COLORS.ceramic,
              border: `1px solid ${COLORS.ruleStrong}`,
              borderTop: `5px solid ${COLORS.cobalt}`,
              boxShadow: ARENA_SHADOWS.card,
              padding: "20px 26px",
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
                paddingBottom: 12,
                borderBottom: `1.5px solid ${COLORS.ruleStrong}`,
              }}
            >
              <div>
                <div
                  style={{
                    fontFamily: FONTS.mono,
                    fontWeight: 800,
                    fontSize: 14,
                    letterSpacing: "0.08em",
                    color: COLORS.cobalt,
                  }}
                >
                  {isSelfPlayStandings
                    ? "SELF-PLAY SLOT LEADERBOARD"
                    : isSingleRow
                      ? "SOLO BENCHMARK TELEMETRY"
                      : "GRAND FINAL LEADERBOARD"}
                </div>
                <div
                  style={{
                    fontFamily: FONTS.sans,
                    fontWeight: 900,
                    fontSize: 28,
                    color: COLORS.ink,
                  }}
                >
                  {isSelfPlayStandings
                    ? "8 车克隆发车位完赛榜"
                    : isSingleRow
                      ? "单场完赛成绩单"
                      : "总决赛完赛排行榜"}
                </div>
              </div>

              <span
                style={{
                  backgroundColor: COLORS.obsidian,
                  color: "#FFFFFF",
                  padding: "6px 16px",
                  fontFamily: FONTS.sans,
                  fontWeight: 800,
                  fontSize: 20,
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
                gap: hasCompactStandings ? 14 : 8,
              }}
            >
              {props.standings.slice(0, 8).map((row, idx) => {
                const rowIn = spring({
                  frame: frame - Math.round(fps * (0.1 + idx * 0.05)),
                  fps,
                  config: SPRING_POP,
                });
                const shortKart = String(row.kart || "").replace(
                  /\s*\([^)]*\)\s*$/,
                  ""
                );
                const rankBg =
                  idx === 0
                    ? COLORS.amber
                    : idx === 1
                      ? COLORS.cobalt
                      : idx === 2
                        ? COLORS.emerald
                        : COLORS.ceramic;
                const rankFg =
                  idx === 0
                    ? COLORS.obsidian
                    : idx < 3
                      ? "#FFFFFF"
                      : COLORS.inkBody;

                return (
                  <div
                    key={`${row.rank}-${row.name}`}
                    style={{
                      ...(hasCompactStandings
                        ? { height: 112, flexShrink: 0 }
                        : { flex: 1 }),
                      backgroundColor:
                        idx === 0
                          ? "rgba(245, 158, 11, 0.10)"
                          : idx < 3
                            ? COLORS.cobaltSoft
                            : COLORS.studio,
                      border: `1px solid ${
                        idx === 0
                          ? "rgba(245, 158, 11, 0.45)"
                          : idx < 3
                            ? COLORS.cobaltBorder
                            : COLORS.rule
                      }`,
                      borderLeft: `4px solid ${
                        idx === 0
                          ? COLORS.amber
                          : idx === 1
                            ? COLORS.cobalt
                            : idx === 2
                              ? COLORS.emerald
                              : COLORS.inkMuted
                      }`,
                      padding: "2px 18px 2px 14px",
                      display: "flex",
                      alignItems: "center",
                      gap: 14,
                      opacity: interpolate(rowIn, [0, 1], [0, 1]),
                      transform: `translateX(${interpolate(
                        rowIn,
                        [0, 1],
                        [48, 0]
                      ).toFixed(1)}px)`,
                    }}
                  >
                    <span
                      style={{
                        width: 52,
                        height: 38,
                        borderRadius: 999,
                        backgroundColor: rankBg,
                        color: rankFg,
                        border: idx >= 3 ? `1px solid ${COLORS.ruleStrong}` : "none",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 21,
                        flexShrink: 0,
                      }}
                    >
                      #{row.rank}
                    </span>

                    {row.rigImageSrc ? (
                      <div
                        style={{
                          width: 126,
                          height: "100%",
                          flexShrink: 0,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          overflow: "visible",
                        }}
                      >
                        <Img
                          src={resolveAssetSrc(row.rigImageSrc)}
                          style={{
                            width: "100%",
                            height: "96%",
                            objectFit: "contain",
                            filter: "drop-shadow(0 4px 6px rgba(5, 9, 20, 0.16))",
                          }}
                        />
                      </div>
                    ) : (
                      <ArenaDriverBadge
                        seed={row.name}
                        slot={row.rank}
                        division={row.division}
                        avatarSrc={row.avatarSrc}
                        accentColor={
                          idx === 0
                            ? COLORS.amber
                            : idx === 1
                              ? COLORS.cobalt
                              : idx === 2
                                ? COLORS.emerald
                                : COLORS.inkMuted
                        }
                        size={68}
                      />
                    )}

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          fontFamily: FONTS.sans,
                          fontWeight: 900,
                          fontSize: 26,
                          color: row.nameColorHex || COLORS.ink,
                          WebkitTextStroke: row.nameColorHex
                            ? `1.5px ${row.nameStrokeHex || "#0b1220"}`
                            : undefined,
                          paintOrder: row.nameColorHex ? "stroke fill" : undefined,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {row.name}
                      </div>
                      <div
                        style={{
                          fontFamily: FONTS.sans,
                          fontWeight: 700,
                          fontSize: 15,
                          color: COLORS.inkMuted,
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
                        fontFamily: FONTS.mono,
                        fontWeight: 900,
                        fontSize: 24,
                        color: idx === 0 ? "#B45309" : COLORS.ink,
                        flexShrink: 0,
                      }}
                    >
                      {row.timeText}
                    </div>
                  </div>
                );
              })}

              {isSingleRow && champ ? (
                <div
                  style={{
                    flex: 1,
                    marginTop: 8,
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gridTemplateRows: "1fr 1fr",
                    gap: 16,
                  }}
                >
                  {[
                    {
                      label: "完赛总用时",
                      value: champ.timeText,
                      accent: COLORS.amber,
                      mono: true,
                    },
                    {
                      label: "实测赛道",
                      value: props.track.name,
                      accent: COLORS.cobalt,
                      mono: false,
                    },
                    {
                      label: "完赛圈数",
                      value: `${props.track.laps} 圈`,
                      accent: COLORS.emerald,
                      mono: false,
                    },
                    {
                      label: "控制与步长",
                      value: `${champ.division} · ${champ.stepLabel}`,
                      accent: COLORS.ink,
                      mono: true,
                    },
                  ].map((item) => (
                    <div
                      key={item.label}
                      style={{
                        backgroundColor: COLORS.studio,
                        border: `1.5px solid ${COLORS.ruleStrong}`,
                        borderTop: `5px solid ${item.accent}`,
                        padding: "24px 26px",
                        display: "flex",
                        flexDirection: "column",
                        justifyContent: "space-between",
                      }}
                    >
                      <span
                        style={{
                          fontFamily: FONTS.sans,
                          fontWeight: 800,
                          fontSize: 22,
                          color: COLORS.inkMuted,
                        }}
                      >
                        {item.label}
                      </span>
                      <span
                        style={{
                          fontFamily: item.mono ? FONTS.mono : FONTS.sans,
                          fontWeight: 900,
                          fontSize: 40,
                          lineHeight: 1.12,
                          color: COLORS.ink,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {item.value}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};
