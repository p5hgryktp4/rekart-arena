import React, { useEffect, useRef } from "react";
import { useCurrentFrame, useVideoConfig } from "remotion";
import {
  createDrivingDemo3DRenderer,
  evaluateDrivingDemoFrame,
} from "../../../portal/driving-demo-3d.js";

export interface DrivingDemo3DProps {
  width: number;
  height: number;
  /** 0 = pure Human 3D view, 1 = AI perception overlay (waypoints + 9 wall rays), 0..1 = scanning wipe */
  wipe: number;
  /** Starting phase u in [0, 1) */
  startPhase?: number;
  /** Duration of one full 2-corner drift-boost loop in seconds */
  loopSeconds?: number;
  speedUnit?: string;
  style?: React.CSSProperties;
}

/**
 * High-speed deterministic Remotion wrapper around `arena/portal/driving-demo-3d.js`.
 *
 * - Sequential frames (99.9% of Remotion chunk rendering): steps the persistent renderer ONCE (`1x` cost).
 * - Non-sequential seeks (first frame of a worker chunk or Studio scrub): resets cleanly and runs
 *   a brief warmup onto a tiny offscreen scratch context so camera spring/skids match seamlessly,
 *   then paints the target frame once onto the visible canvas.
 */
export const DrivingDemo3DCanvas: React.FC<DrivingDemo3DProps> = ({
  width,
  height,
  wipe,
  startPhase = 0.08,
  loopSeconds = 11.5,
  speedUnit = "km/h",
  style,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<{
    renderer: ReturnType<typeof createDrivingDemo3DRenderer>;
    lastFrame: number | null;
    startPhase: number;
    loopSeconds: number;
  } | null>(null);

  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dt = 1 / fps;
    const demoCopy = { speedUnit };

    const isSequential =
      stateRef.current !== null &&
      stateRef.current.lastFrame === frame - 1 &&
      stateRef.current.startPhase === startPhase &&
      stateRef.current.loopSeconds === loopSeconds;

    if (isSequential && stateRef.current) {
      const u = (startPhase + frame / fps / loopSeconds) % 1;
      const demoFrame = evaluateDrivingDemoFrame(u);
      stateRef.current.renderer.render(ctx, width, height, demoFrame, dt, wipe, demoCopy);
      stateRef.current.lastFrame = frame;
      return;
    }

    // First frame in a worker chunk or Studio scrub: brief warmup on a tiny scratch canvas
    const renderer = createDrivingDemo3DRenderer();
    const warmupSteps = Math.min(frame, 14);
    if (warmupSteps > 0) {
      const scratch = document.createElement("canvas");
      scratch.width = 64;
      scratch.height = 36;
      const sctx = scratch.getContext("2d");
      if (sctx) {
        for (let f = frame - warmupSteps; f < frame; f += 1) {
          const u = (startPhase + f / fps / loopSeconds) % 1;
          const demoFrame = evaluateDrivingDemoFrame(u);
          renderer.render(sctx, 64, 36, demoFrame, f === frame - warmupSteps ? 0 : dt, 0, demoCopy);
        }
      }
    }

    const uNow = (startPhase + frame / fps / loopSeconds) % 1;
    const demoFrameNow = evaluateDrivingDemoFrame(uNow);
    renderer.render(ctx, width, height, demoFrameNow, warmupSteps > 0 ? dt : 0, wipe, demoCopy);

    stateRef.current = {
      renderer,
      lastFrame: frame,
      startPhase,
      loopSeconds,
    };
  }, [frame, fps, width, height, wipe, startPhase, loopSeconds, speedUnit]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        ...style,
      }}
    />
  );
};
