/**
 * Single authoritative coordinate-frame contract and pure render-boundary adapter.
 *
 * Physics, AI/TAS, course graphs, dynamic obstacles, and newly recorded replays
 * run in pure native raw KTRK Z-up coordinates:
 *   NATIVE_TRACK_TRANSFORM = { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false }
 *
 * Three.js visual stages (RaceStage, WorldStage, Minimap2D, etc.) keep their
 * static per-track centered mirrored projection (`renderTransform` from tracks.json
 * + `applyMirroredProjection`) so all confirmed GLB/rig/shader/shadow visuals
 * stay pixel-identical without float32 depth-precision loss.
 *
 * PERMANENT ARCHITECTURAL GUARDRAIL (`D-PLAY-COORD-20261225-X096-RETAIN-RENDER-BOUNDARY`):
 *   - Retain this single-boundary `native <-> web-mirrored` adapter and static
 *     per-track centering (`centerX/centerY/groundZ` + `mirrorX`) permanently.
 *   - All 2,493 exported GLB assets carry the `S_YZ` (`det = -1`) basis whose
 *     handedness is canceled globally by mirrored projection (`mirror.js`),
 *     while physics/AI/KSVX/course-graph already run 100% in `NATIVE_TRACK_TRANSFORM`.
 *   - Across all 447 tracks, drivable coordinates stay within `|coord| <= 2039 m`
 *     (`float32` ULP `<= 0.122 mm`, 1080p projection error `<= 0.078 px`, zero jitter).
 *   - NEVER remove `mirrorX` from Three.js visual stages and NEVER add runtime
 *     CPU/scene-graph `floating-origin` (which breaks static world-space caches
 *     such as `static-shadow`, `sky-visibility`, and `track-regional-lights`).
 *   - For close-range surface derivative precision, use shader-only camera-relative
 *     differentials (`vCamRelPos = worldPos - cameraPosition`) instead.
 *
 * Pure JS (zero DOM/window/Three dependencies).
 */

export const COORDINATE_FRAME_NATIVE = "native";
export const COORDINATE_FRAME_WEB_MIRRORED = "web-mirrored";

export const NATIVE_TRACK_TRANSFORM = Object.freeze({
  centerX: 0,
  centerY: 0,
  groundZ: 0,
  mirrorX: false,
});

export function isNativeTransform(transform) {
  if (!transform) return true;
  return !transform.mirrorX &&
    !(Number(transform.centerX) || 0) &&
    !(Number(transform.centerY) || 0) &&
    !(Number(transform.groundZ) || 0);
}

/**
 * Transform a native raw KTRK point [x, y, z] into the centered/mirrored
 * Three.js Z-up render frame described by `renderTransform`.
 */
export function nativePointToRender(p, renderTransform, out = null) {
  const dst = out || [0, 0, 0];
  if (!p) return dst;
  const cx = Number(renderTransform && renderTransform.centerX) || 0;
  const cy = Number(renderTransform && renderTransform.centerY) || 0;
  const gz = Number(renderTransform && renderTransform.groundZ) || 0;
  const mx = Boolean(renderTransform && renderTransform.mirrorX);
  dst[0] = mx ? cx - p[0] : p[0] - cx;
  dst[1] = p[1] - cy;
  dst[2] = p[2] - gz;
  return dst;
}

/**
 * Inverse of `nativePointToRender`: centered/mirrored render Z-up point -> native raw KTRK point.
 */
export function renderPointToNative(p, renderTransform, out = null) {
  const dst = out || [0, 0, 0];
  if (!p) return dst;
  const cx = Number(renderTransform && renderTransform.centerX) || 0;
  const cy = Number(renderTransform && renderTransform.centerY) || 0;
  const gz = Number(renderTransform && renderTransform.groundZ) || 0;
  const mx = Boolean(renderTransform && renderTransform.mirrorX);
  dst[0] = mx ? cx - p[0] : p[0] + cx;
  dst[1] = p[1] + cy;
  dst[2] = p[2] + gz;
  return dst;
}

/**
 * Transform a polar direction/velocity vector (forward, up, linear velocity, normal)
 * between native and mirrored render Z-up space (`M = diag(-1, 1, 1)` when mirrorX).
 * Self-inverse (`M * M = I`).
 */
export function mirrorPolarVector(v, mirrorX, out = null) {
  const dst = out || [0, 0, 0];
  if (!v) return dst;
  dst[0] = mirrorX ? -v[0] : v[0];
  dst[1] = v[1];
  dst[2] = v[2];
  return dst;
}

/**
 * Transform a pseudovector / chiral axis (angular velocity, body `right = -forward x up`)
 * between native and mirrored render Z-up space (`-M = diag(1, -1, -1)` when mirrorX).
 * Self-inverse.
 */
export function mirrorAxialVector(v, mirrorX, out = null) {
  const dst = out || [0, 0, 0];
  if (!v) return dst;
  dst[0] = v[0];
  dst[1] = mirrorX ? -v[1] : v[1];
  dst[2] = mirrorX ? -v[2] : v[2];
  return dst;
}

/**
 * Transform a Z-up body orientation quaternion `[w, x, y, z]` across X-mirror
 * so that `R(q') = M * R(q) * M` (`det = +1`, exact for arbitrary 3D yaw/pitch/roll).
 * Self-inverse.
 */
export function mirrorOrientationQuat(q, mirrorX, out = null) {
  const dst = out || [1, 0, 0, 0];
  if (!q) return dst;
  dst[0] = q[0];
  dst[1] = q[1];
  dst[2] = mirrorX ? -q[2] : q[2];
  dst[3] = mirrorX ? -q[3] : q[3];
  return dst;
}

/**
 * Transform a Z-up quaternion between native and render frames (alias of mirrorOrientationQuat).
 */
export function nativeQuatToRender(q, renderTransform, out = null) {
  return mirrorOrientationQuat(q, Boolean(renderTransform && renderTransform.mirrorX), out);
}

/**
 * Transform a full physics snapshot from native space into the Three.js
 * render Z-up space (`renderTransform`).
 *
 * Idempotent: if `snap` is already in `"web-mirrored"` space (or lacks
 * `coordinateFrame === "native"`), or if `renderTransform` is already native,
 * returns `snap` unchanged with zero allocation.
 */
export function toRenderSnapshot(snap, renderTransform) {
  if (!snap || typeof snap !== "object") return snap;
  if (snap.coordinateFrame !== COORDINATE_FRAME_NATIVE) return snap;
  if (!renderTransform || isNativeTransform(renderTransform)) return snap;

  const mx = Boolean(renderTransform.mirrorX);
  const out = Object.assign({}, snap);
  // Any non-native renderTransform (even mirrorX=false with non-zero center/groundZ)
  // produces render-space coordinates; mark non-native so repeated calls stay strictly idempotent.
  out.coordinateFrame = COORDINATE_FRAME_WEB_MIRRORED;

  if (Array.isArray(snap.position) && snap.position.length === 3) {
    out.position = nativePointToRender(snap.position, renderTransform);
  }
  if (Array.isArray(snap.orientation) && snap.orientation.length === 4) {
    out.orientation = mirrorOrientationQuat(snap.orientation, mx);
  }
  if (Array.isArray(snap.velocity) && snap.velocity.length === 3) {
    out.velocity = mirrorPolarVector(snap.velocity, mx);
  }
  if (Array.isArray(snap.angularVelocity) && snap.angularVelocity.length === 3) {
    out.angularVelocity = mirrorAxialVector(snap.angularVelocity, mx);
  }
  if (Array.isArray(snap.forward) && snap.forward.length === 3) {
    out.forward = mirrorPolarVector(snap.forward, mx);
  }
  if (Array.isArray(snap.up) && snap.up.length === 3) {
    out.up = mirrorPolarVector(snap.up, mx);
  }
  if (Array.isArray(snap.right) && snap.right.length === 3) {
    out.right = mirrorAxialVector(snap.right, mx);
  }
  if (Array.isArray(snap.contactAxis) && snap.contactAxis.length === 3) {
    out.contactAxis = mirrorPolarVector(snap.contactAxis, mx);
  }
  if (Array.isArray(snap.driveAxis) && snap.driveAxis.length === 3) {
    out.driveAxis = mirrorPolarVector(snap.driveAxis, mx);
  }
  if (mx) {
    if (Number.isFinite(snap.steerAngle)) {
      out.steerAngle = -snap.steerAngle;
    }
    if (Number.isFinite(snap.steer)) {
      out.steer = -snap.steer;
    }
    if (Number.isFinite(snap.motorcycleVisualRoll)) {
      out.motorcycleVisualRoll = -snap.motorcycleVisualRoll;
    }
    if (Number.isFinite(snap.heading)) {
      out.heading = Math.PI - snap.heading;
    }
  }
  return out;
}

/**
 * Transform a pose/snapshot from centered/mirrored `"web-mirrored"` space into
 * native raw KTRK space (used for legacy PB ghosts and legacy replay files).
 */
export function toNativeSnapshot(snap, renderTransform) {
  if (!snap || typeof snap !== "object") return snap;
  if (snap.coordinateFrame === COORDINATE_FRAME_NATIVE) return snap;
  if (!renderTransform || isNativeTransform(renderTransform)) {
    return Object.assign({}, snap, { coordinateFrame: COORDINATE_FRAME_NATIVE });
  }

  const mx = Boolean(renderTransform.mirrorX);
  const out = Object.assign({}, snap);
  out.coordinateFrame = COORDINATE_FRAME_NATIVE;

  if (Array.isArray(snap.position) && snap.position.length === 3) {
    out.position = renderPointToNative(snap.position, renderTransform);
  }
  if (Array.isArray(snap.orientation) && snap.orientation.length === 4) {
    out.orientation = mirrorOrientationQuat(snap.orientation, mx);
  }
  if (Array.isArray(snap.velocity) && snap.velocity.length === 3) {
    out.velocity = mirrorPolarVector(snap.velocity, mx);
  }
  if (Array.isArray(snap.angularVelocity) && snap.angularVelocity.length === 3) {
    out.angularVelocity = mirrorAxialVector(snap.angularVelocity, mx);
  }
  if (Array.isArray(snap.forward) && snap.forward.length === 3) {
    out.forward = mirrorPolarVector(snap.forward, mx);
  }
  if (Array.isArray(snap.up) && snap.up.length === 3) {
    out.up = mirrorPolarVector(snap.up, mx);
  }
  if (Array.isArray(snap.right) && snap.right.length === 3) {
    out.right = mirrorAxialVector(snap.right, mx);
  }
  if (mx) {
    if (Number.isFinite(snap.steerAngle)) {
      out.steerAngle = -snap.steerAngle;
    }
    if (Number.isFinite(snap.steer)) {
      out.steer = -snap.steer;
    }
    if (Number.isFinite(snap.motorcycleVisualRoll)) {
      out.motorcycleVisualRoll = -snap.motorcycleVisualRoll;
    }
  }
  return out;
}
