import React from "react";
import { AbsoluteFill, Img } from "remotion";
import { P5TournamentBrandPlaque, resolveAssetSrc } from "./P5Primitives";
import { P5_COLORS, P5_FONTS } from "./types";

export interface P5PopularTrackSheetItem {
  index: number;
  id: string;
  zhName: string;
  enName?: string;
  laps: number;
  difficulty: number;
  lapLengthM?: number;
  overpassCount?: number;
  shortcutCount?: number;
  warpCount?: number;
  closed?: boolean;
}

export interface P5Popular22SheetProps {
  tracks?: P5PopularTrackSheetItem[];
}

const DEFAULT_POPULAR_22: P5PopularTrackSheetItem[] = [
  { index: 1, id: "village_R01", zhName: "城镇 高速公路", laps: 2, difficulty: 2 },
  { index: 2, id: "desert_R01", zhName: "沙漠 旋转工地", laps: 2, difficulty: 4 },
  { index: 3, id: "northeu_R01", zhName: "太空 蜿蜒跑道", laps: 1, difficulty: 5 },
  { index: 4, id: "mine_R01", zhName: "矿山 曲折滑坡", laps: 1, difficulty: 5 },
  { index: 5, id: "forest_R02", zhName: "森林 发夹", laps: 2, difficulty: 4 },
  { index: 6, id: "village_R04", zhName: "城镇 万里长城赛道", laps: 2, difficulty: 4 },
  { index: 7, id: "maple_R03", zhName: "冒险岛 拉克兰噩梦时间塔", laps: 2, difficulty: 3 },
  { index: 8, id: "pirate_R01", zhName: "海盗 绝壁海湾", laps: 2, difficulty: 4 },
  { index: 9, id: "ice_R01", zhName: "冰河 滑雪场", laps: 2, difficulty: 5 },
  { index: 10, id: "moonhill_R02", zhName: "月光之城 秘密通道", laps: 2, difficulty: 5 },
  { index: 11, id: "beach_R04", zhName: "滨海大道 赛道9", laps: 1, difficulty: 2 },
  { index: 12, id: "factory_R01", zhName: "工厂 未完成的第五区", laps: 1, difficulty: 5 },
  { index: 13, id: "castle_R01", zhName: "大城堡 秘密地下室", laps: 2, difficulty: 4 },
  { index: 14, id: "world_R06", zhName: "环游世界 意大利比萨斜塔", laps: 1, difficulty: 3 },
  { index: 15, id: "china_R11", zhName: "龙行华夏 武当山道之韵", laps: 1, difficulty: 4 },
  { index: 16, id: "wkc_R02", zhName: "WKC 沙场拉力", laps: 1, difficulty: 4 },
  { index: 17, id: "pirate_R02", zhName: "海盗 宝藏迷宫", laps: 2, difficulty: 5 },
  { index: 18, id: "fengshen_R01", zhName: "封神传说 天外仙境", laps: 2, difficulty: 3 },
  { index: 19, id: "fairy_R01", zhName: "童话世界 彩虹之门", laps: 2, difficulty: 4 },
  { index: 20, id: "village_R03", zhName: "城镇 公路", laps: 1, difficulty: 4 },
  { index: 21, id: "forest_R04", zhName: "森林 崎岖下山道", laps: 1, difficulty: 5 },
  { index: 22, id: "abyss_R01", zhName: "深渊之都 地平线", laps: 2, difficulty: 4 },
];

export const P5Popular22Sheet: React.FC<P5Popular22SheetProps> = ({ tracks }) => {
  const list = Array.isArray(tracks) && tracks.length > 0 ? tracks : DEFAULT_POPULAR_22;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: P5_COLORS.ink,
        padding: "44px 48px",
        display: "flex",
        flexDirection: "column",
      }}
    >
      {/* Header Banner */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          borderBottom: `6px solid ${P5_COLORS.crimsonBright}`,
          paddingBottom: 24,
          marginBottom: 28,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
          <P5TournamentBrandPlaque brandName="REKART ARENA" size="md" rotateDeg={-2} />
          <div>
            <div
              style={{
                fontFamily: P5_FONTS.sans,
                fontWeight: 900,
                fontSize: 42,
                color: P5_COLORS.paper,
              }}
            >
              22 热门竞速赛道 · 2D 矢量顶视缩略图目视检验总表
            </div>
            <div
              style={{
                fontFamily: P5_FONTS.mono,
                fontWeight: 800,
                fontSize: 20,
                color: P5_COLORS.yellow,
                marginTop: 4,
              }}
            >
              POOL // popular_speed (22 TRACKS) · SOURCE: OFFICIAL .1S COURSE SPLINE + 2D VECTOR RIBBON
            </div>
          </div>
        </div>

        <div
          style={{
            backgroundColor: P5_COLORS.inkPanel,
            border: `3px solid ${P5_COLORS.yellow}`,
            padding: "12px 22px",
            fontFamily: P5_FONTS.sans,
            fontWeight: 800,
            fontSize: 20,
            color: P5_COLORS.paper,
            lineHeight: 1.45,
          }}
        >
          <div>● 纯白主路 + 银灰分支捷径　● 墨黑立体高架上下跨越</div>
          <div>● 青色虚线：传送门轨迹　● 黄黑格 + ➤：发车线与行驶方向</div>
        </div>
      </div>

      {/* 4x6 Grid of 22 Popular Tracks */}
      <div
        style={{
          flex: 1,
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gridTemplateRows: "repeat(6, 1fr)",
          gap: 22,
        }}
      >
        {list.map((item) => (
          <div
            key={item.id}
            style={{
              backgroundColor: P5_COLORS.inkPanel,
              border: `4px solid ${P5_COLORS.paper}`,
              boxShadow: `9px 9px 0 ${P5_COLORS.crimson}`,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            {/* Card Header */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                padding: "10px 14px",
                backgroundColor: P5_COLORS.ink,
                borderBottom: "2px solid rgba(255,255,255,0.2)",
              }}
            >
              <span
                style={{
                  backgroundColor: P5_COLORS.yellow,
                  color: P5_COLORS.ink,
                  fontFamily: P5_FONTS.display,
                  fontWeight: 900,
                  fontSize: 24,
                  padding: "3px 10px",
                  border: `2px solid ${P5_COLORS.ink}`,
                  transform: "skewX(-10deg)",
                  flexShrink: 0,
                }}
              >
                #{String(item.index).padStart(2, "0")}
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontFamily: P5_FONTS.sans,
                    fontWeight: 900,
                    fontSize: 24,
                    color: P5_COLORS.paper,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {item.zhName}
                </div>
                <div
                  style={{
                    fontFamily: P5_FONTS.mono,
                    fontWeight: 800,
                    fontSize: 16,
                    color: P5_COLORS.yellow,
                  }}
                >
                  {item.id} · {item.laps} LAPS · {"★".repeat(Math.max(1, item.difficulty))}
                </div>
              </div>
            </div>

            {/* Track Thumbnail Viewport */}
            <div
              style={{
                flex: 1,
                backgroundColor: "#0C0C12",
                position: "relative",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 8,
                overflow: "hidden",
              }}
            >
              <Img
                src={resolveAssetSrc(`minimaps/${item.id}.svg`)}
                style={{
                  width: "96%",
                  height: "96%",
                  objectFit: "contain",
                }}
              />
            </div>

            {/* Card Footer */}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                padding: "6px 14px",
                backgroundColor: P5_COLORS.ink,
                borderTop: "1px solid rgba(255,255,255,0.14)",
                fontFamily: P5_FONTS.mono,
                fontWeight: 800,
                fontSize: 14,
                color: P5_COLORS.ash,
              }}
            >
              <span>{item.lapLengthM ? `LEN: ${item.lapLengthM}m` : ".1S SPLINE"}</span>
              <span>
                {item.overpassCount !== undefined
                  ? `BRIDGES: ${item.overpassCount}${item.shortcutCount ? ` · CUTS: ${item.shortcutCount}` : ""}${item.warpCount ? ` · WARP` : ""}`
                  : "2D VECTOR"}
              </span>
            </div>
          </div>
        ))}
      </div>
    </AbsoluteFill>
  );
};
