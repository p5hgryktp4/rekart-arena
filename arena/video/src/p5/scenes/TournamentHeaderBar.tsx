import React from "react";
import { useCurrentFrame } from "remotion";
import {
  P5Star,
  P5TournamentBrandPlaque,
  parseP5DateStamp,
} from "../P5Primitives";
import { P5TournamentProgressNode } from "../tournament-types";
import { P5EventInfo, P5_COLORS, P5_FONTS } from "../types";

/**
 * Shared Top Tournament Identity, Date & Match Progress Header (`y = 26..118`)
 * used across per-heat intros, post-heat advancement boards, and the grand podium.
 */
export const TournamentHeaderBar: React.FC<{
  event: Pick<P5EventInfo, "brandName"> & Partial<P5EventInfo>;
  stageBadge: string;
  subBadge?: string;
  progressNodes?: P5TournamentProgressNode[];
  hideDateChip?: boolean;
}> = ({
  event,
  stageBadge,
  subBadge,
  progressNodes = [],
  hideDateChip = false,
}) => {
  const frame = useCurrentFrame();
  const brandName = event.brandName || "REKART ARENA";
  const { month, day } = parseP5DateStamp(event.dateStamp || "01/01");

  return (
    <div
      style={{
        position: "absolute",
        top: 26,
        left: 42,
        right: 42,
        height: 86,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        zIndex: 85,
        pointerEvents: "none",
      }}
    >
      {/* Left: REKART ARENA + Optional Yellow Date Pill + Stage Ribbon */}
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <P5TournamentBrandPlaque brandName={brandName} size="sm" rotateDeg={-1.8} />

        {!hideDateChip ? (
          <div
            style={{
              backgroundColor: P5_COLORS.yellow,
              color: P5_COLORS.ink,
              border: `4px solid ${P5_COLORS.ink}`,
              padding: "5px 16px",
              fontFamily: P5_FONTS.display,
              fontWeight: 900,
              fontSize: 28,
              lineHeight: 1,
              transform: "skewX(-12deg)",
              boxShadow: `6px 6px 0 ${P5_COLORS.crimsonBright}`,
            }}
          >
            {month}/{day} · {event.dayOfWeek}
          </div>
        ) : null}

        <div
          style={{
            backgroundColor: P5_COLORS.crimsonBright,
            color: P5_COLORS.paper,
            border: `4px solid ${P5_COLORS.paper}`,
            padding: "6px 20px",
            fontFamily: P5_FONTS.sans,
            fontWeight: 900,
            fontSize: 27,
            lineHeight: 1.05,
            letterSpacing: "0.04em",
            transform: "skewX(-10deg)",
            boxShadow: `7px 7px 0 ${P5_COLORS.ink}`,
          }}
        >
          ★ {stageBadge}
        </div>

        {subBadge ? (
          <div
            style={{
              backgroundColor: P5_COLORS.ink,
              color: P5_COLORS.yellow,
              border: `3.5px solid ${P5_COLORS.paper}`,
              padding: "6px 16px",
              fontFamily: P5_FONTS.mono,
              fontWeight: 900,
              fontSize: 21,
              lineHeight: 1.05,
              transform: "skewX(-10deg)",
              boxShadow: `6px 6px 0 ${P5_COLORS.ink}`,
            }}
          >
            {subBadge}
          </div>
        ) : null}
      </div>

      {/* Right: Live Tournament Progress Chain ([A✓] -> [B★] -> ... -> [FINAL]) */}
      {progressNodes.length > 0 ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            transform: "rotate(1.1deg)",
          }}
        >
          {progressNodes.map((node, idx) => {
            const isActive = node.status === "active";
            const isDone = node.status === "done";
            const bg = isActive
              ? P5_COLORS.yellow
              : isDone
                ? P5_COLORS.paper
                : "rgba(16, 16, 22, 0.92)";
            const fg = isActive || isDone ? P5_COLORS.ink : P5_COLORS.ash;
            const borderCol = isActive
              ? P5_COLORS.ink
              : isDone
                ? P5_COLORS.ink
                : "rgba(250, 250, 250, 0.36)";

            return (
              <React.Fragment key={node.id}>
                <div
                  style={{
                    backgroundColor: bg,
                    color: fg,
                    border: `3.5px solid ${borderCol}`,
                    padding: isActive ? "6px 18px" : "5px 14px",
                    fontFamily: P5_FONTS.sans,
                    fontWeight: 900,
                    fontSize: isActive ? 23 : 19,
                    transform: "skewX(-12deg)",
                    boxShadow: isActive
                      ? `6px 6px 0 ${P5_COLORS.crimsonBright}`
                      : `4px 4px 0 ${P5_COLORS.ink}`,
                  }}
                >
                  {isDone ? "✓ " : isActive ? "★ " : ""}
                  {node.shortLabel}
                </div>
                {idx < progressNodes.length - 1 ? (
                  <span
                    style={{
                      fontFamily: P5_FONTS.mono,
                      fontWeight: 900,
                      fontSize: 20,
                      color: P5_COLORS.paper,
                    }}
                  >
                    ▸
                  </span>
                ) : null}
              </React.Fragment>
            );
          })}
          <P5Star
            size={44}
            fill={P5_COLORS.yellow}
            stroke={P5_COLORS.ink}
            rotateDeg={frame * 2.2}
          />
        </div>
      ) : null}
    </div>
  );
};
