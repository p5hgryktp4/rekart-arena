/*
 * ReKart Arena Starter Template 03 — Minimal State + Course Tangent Sampler
 *
 * Ultra-minimal textbook baseline paradigm: pure kart kinematics + single
 * nearest-course tangent projection.
 * Uses ZERO raycasts, ZERO heightfield probes, and ZERO 2D grids.
 *
 * Emits a deterministic 16-float (64-byte) observation tensor:
 *   [0..7]   : speedKmh/300, forwardSpeed/85, lateralSpeed/35, vz/25,
 *              wx/5, wy/5, wz/5, grounded
 *   [8..12]  : drifting, driftGauge, nitroSlots/2, boostActive, exceedGauge
 *   [13..15] : queryCourseNearest ego lateralOffset/20, headingSin, headingCos
 */

export const MINIMAL_OBS_DIM = 16;
export const MINIMAL_OBS_BYTES = 64;

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm3(v) {
  const x = Number(v && v[0]) || 0;
  const y = Number(v && v[1]) || 0;
  const z = Number(v && v[2]) || 0;
  const len = Math.hypot(x, y, z);
  if (len <= 1e-8) return [0, 1, 0];
  return [x / len, y / len, z / len];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function precompute() {
  return { cacheBytes: MINIMAL_OBS_BYTES };
}

export function sample(frameState, queries) {
  const obs = new Float32Array(MINIMAL_OBS_DIM);
  const pos = frameState.position || [0, 0, 0];
  const vel = frameState.velocity || [0, 0, 0];
  const ang = frameState.angularVelocity || [0, 0, 0];
  const fwd = norm3(frameState.forward);
  // Native basis: frameState.right = up x forward points to the kart's LEFT (lateralSpeed = dot(v, right) is +left).
  const rgt = norm3(frameState.right);

  // [0..7] Basic kinematics
  obs[0] = clamp((Number(frameState.speedKmh) || 0) / 300.0, 0.0, 2.0);
  obs[1] = clamp((Number(frameState.forwardSpeed) || 0) / 85.0, -1.0, 2.0);
  obs[2] = clamp((Number(frameState.lateralSpeed) || 0) / 35.0, -2.0, 2.0);
  obs[3] = clamp((Number(vel[2]) || 0) / 25.0, -2.0, 2.0);
  obs[4] = clamp((Number(ang[0]) || 0) / 5.0, -2.0, 2.0);
  obs[5] = clamp((Number(ang[1]) || 0) / 5.0, -2.0, 2.0);
  obs[6] = clamp((Number(ang[2]) || 0) / 5.0, -2.0, 2.0);
  obs[7] = frameState.grounded ? 1.0 : 0.0;

  // [8..12] Basic racing state
  obs[8] = frameState.drifting ? 1.0 : 0.0;
  obs[9] = clamp(Number(frameState.driftGauge) || 0, 0.0, 1.0);
  obs[10] = clamp((Number(frameState.nitroSlots) || 0) / 2.0, 0.0, 1.0);
  obs[11] = frameState.boostActive ? 1.0 : 0.0;
  obs[12] = clamp(Number(frameState.exceedGauge) || 0, 0.0, 1.0);

  // [13..15] Nearest course tangent in ego frame
  let lateralOffset = 0.0;
  let headingSin = 0.0;
  let headingCos = 1.0;
  try {
    const near = queries && typeof queries.queryCourseNearest === "function"
      ? queries.queryCourseNearest(pos)
      : null;
    if (near && Array.isArray(near.point) && Array.isArray(near.tangent)) {
      const dx = (Number(pos[0]) || 0) - (Number(near.point[0]) || 0);
      const dy = (Number(pos[1]) || 0) - (Number(near.point[1]) || 0);
      const dz = (Number(pos[2]) || 0) - (Number(near.point[2]) || 0);
      const tan = norm3(near.tangent);
      lateralOffset = dx * rgt[0] + dy * rgt[1] + dz * rgt[2];
      headingSin = dot3(tan, rgt);
      headingCos = dot3(tan, fwd);
    }
  } catch {
    // Neutral centerline fallback if route topology is absent
  }

  obs[13] = clamp(lateralOffset / 20.0, -2.0, 2.0);
  obs[14] = clamp(headingSin, -1.0, 1.0);
  obs[15] = clamp(headingCos, -1.0, 1.0);

  return obs;
}
