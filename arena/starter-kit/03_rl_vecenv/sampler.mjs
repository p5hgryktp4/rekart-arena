/*
 * ReKart Arena Starter Template 03 — Pure 1D Horizontal Lidar Fan Sampler
 *
 * Distinct textbook baseline paradigm: single batched 15-ray 1D horizontal
 * lidar fan (-84 deg .. +84 deg, 12 deg step) + basic kinematics & state.
 * Uses ZERO heightfield probes and ZERO queryCourseNearest calls.
 *
 * Emits a deterministic 36-float (144-byte) observation tensor:
 *   [0..14]  : 15 horizontal lidar rays (-84 deg .. +84 deg, 12 deg step),
 *              normalized by MAX_RAY_DIST = 60.0 m
 *   [15..23] : basic kinematics (speedKmh/300, forwardSpeed/85, lateralSpeed/35,
 *              vz/25, wx/5, wy/5, wz/5, grounded, drifting)
 *   [24..35] : basic state (driftGauge, nitroSlots/2, boostActive, miniBoostReady,
 *              dualBoostReady, exceedGauge, exceedActive, lap/3, lapProgress/1000,
 *              fwd[0], fwd[1], fwd[2])
 */

export const RL_OBS_DIM = 36;
export const RL_OBS_BYTES = RL_OBS_DIM * 4; // 144 bytes

const FAN_ANGLES_DEG = [
  -84, -72, -60, -48, -36, -24, -12, 0, 12, 24, 36, 48, 60, 72, 84,
];
const RAY_COUNT = FAN_ANGLES_DEG.length; // 15
const FAN_COS = Float64Array.from(FAN_ANGLES_DEG, (d) => Math.cos((d * Math.PI) / 180));
const FAN_SIN = Float64Array.from(FAN_ANGLES_DEG, (d) => Math.sin((d * Math.PI) / 180));
const MAX_RAY_DIST = 60.0;

// Reusable scratch buffers to keep per-step allocations minimal.
const SCRATCH_ORIGIN = [0.0, 0.0, 0.0];
const SCRATCH_ORIGINS = Array.from({ length: RAY_COUNT }, () => SCRATCH_ORIGIN);
const SCRATCH_DIRS = Array.from({ length: RAY_COUNT }, () => [0.0, 0.0, 0.0]);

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
  return { cacheBytes: RL_OBS_BYTES, rayCount: RAY_COUNT };
}

export function sample(frameState, queries) {
  const obs = new Float32Array(RL_OBS_DIM);
  const pos = frameState.position || [0, 0, 0];
  const vel = frameState.velocity || [0, 0, 0];
  const ang = frameState.angularVelocity || [0, 0, 0];
  const fwd = norm3(frameState.forward);
  // Native basis: frameState.right = up x forward points to the kart's LEFT (lateralSpeed = dot(v, right) is +left).
  const rgt = norm3(frameState.right);
  const up = norm3(frameState.up);

  // [0..14] 15-ray horizontal lidar fan (-84 deg .. +84 deg, 12 deg step)
  SCRATCH_ORIGIN[0] = (Number(pos[0]) || 0) + up[0] * 0.6;
  SCRATCH_ORIGIN[1] = (Number(pos[1]) || 0) + up[1] * 0.6;
  SCRATCH_ORIGIN[2] = (Number(pos[2]) || 0) + up[2] * 0.6;
  for (let i = 0; i < RAY_COUNT; i += 1) {
    const dx = fwd[0] * FAN_COS[i] + rgt[0] * FAN_SIN[i];
    const dy = fwd[1] * FAN_COS[i] + rgt[1] * FAN_SIN[i];
    const dz = fwd[2] * FAN_COS[i] + rgt[2] * FAN_SIN[i];
    const invLen = 1.0 / (Math.hypot(dx, dy, dz) || 1.0);
    const dst = SCRATCH_DIRS[i];
    dst[0] = dx * invLen;
    dst[1] = dy * invLen;
    dst[2] = dz * invLen;
  }
  const rayHits = queries.queryRaysBatch(SCRATCH_ORIGINS, SCRATCH_DIRS, MAX_RAY_DIST);
  for (let i = 0; i < RAY_COUNT; i += 1) {
    const h = rayHits && rayHits[i];
    const d = h && h.hit && Number.isFinite(h.distance) ? h.distance : MAX_RAY_DIST;
    obs[i] = clamp(d / MAX_RAY_DIST, 0.0, 1.0);
  }

  // [15..23] Basic kinematics
  obs[15] = clamp((Number(frameState.speedKmh) || 0) / 300.0, 0.0, 2.0);
  obs[16] = clamp((Number(frameState.forwardSpeed) || 0) / 85.0, -1.0, 2.0);
  obs[17] = clamp((Number(frameState.lateralSpeed) || 0) / 35.0, -2.0, 2.0);
  obs[18] = clamp((Number(vel[2]) || 0) / 25.0, -2.0, 2.0);
  obs[19] = clamp((Number(ang[0]) || 0) / 5.0, -2.0, 2.0);
  obs[20] = clamp((Number(ang[1]) || 0) / 5.0, -2.0, 2.0);
  obs[21] = clamp((Number(ang[2]) || 0) / 5.0, -2.0, 2.0);
  obs[22] = frameState.grounded ? 1.0 : 0.0;
  obs[23] = frameState.drifting ? 1.0 : 0.0;

  // [24..35] Basic state & heading vector
  obs[24] = clamp(Number(frameState.driftGauge) || 0, 0.0, 1.0);
  obs[25] = clamp((Number(frameState.nitroSlots) || 0) / 2.0, 0.0, 1.0);
  obs[26] = frameState.boostActive ? 1.0 : 0.0;
  obs[27] = frameState.miniBoostReady ? 1.0 : 0.0;
  obs[28] = frameState.dualBoostReady ? 1.0 : 0.0;
  obs[29] = clamp(Number(frameState.exceedGauge) || 0, 0.0, 1.0);
  obs[30] = frameState.exceedActive ? 1.0 : 0.0;
  obs[31] = clamp((Number(frameState.lap) || 0) / 3.0, 0.0, 1.0);
  obs[32] = clamp((Number(frameState.lapProgress) || 0) / 1000.0, 0.0, 2.0);
  obs[33] = clamp(fwd[0], -1.0, 1.0);
  obs[34] = clamp(fwd[1], -1.0, 1.0);
  obs[35] = clamp(fwd[2], -1.0, 1.0);

  return obs;
}
