/*
 * ReKart Arena Starter Template 03 — RL VecEnv Reference Sampler
 *
 * Shared single-source-of-truth feature extractor used both inside `vec_env.mjs`
 * during training and inside the final `submission.zip` during evaluation.
 *
 * Emits a deterministic 36-float (144-byte) observation tensor:
 *   [0..10]  : 11-ray horizontal lidar fan (-75 deg .. +75 deg, normalized by 60 m)
 *   [11..14] : 4 lookahead heightfield ground delta-Z probes (5 m, 12 m, 24 m, 40 m)
 *   [15..18] : course-nearest lateral offset, heading sine, heading cosine, distance
 *   [19..27] : kinematics (speedKmh, forwardSpeed, lateralSpeed, vz, wx, wy, wz, grounded, drifting)
 *   [28..35] : drift/boost/exceed/lap state (driftGauge, nitroSlots, boostActive,
 *              miniBoostReady, exceedGauge, exceedActive, lapProgress, lapFraction)
 */

export const RL_OBS_DIM = 36;
export const RL_OBS_BYTES = RL_OBS_DIM * 4; // 144 bytes

let routeSummary = { totalLength: 1.0, segmentCount: 0 };

const FAN_ANGLES_DEG = [-75, -60, -45, -30, -15, 0, 15, 30, 45, 60, 75];
const FAN_COS = FAN_ANGLES_DEG.map((d) => Math.cos((d * Math.PI) / 180));
const FAN_SIN = FAN_ANGLES_DEG.map((d) => Math.sin((d * Math.PI) / 180));
const LOOKAHEAD_DISTS = [5.0, 12.0, 24.0, 40.0];
const MAX_RAY_DIST = 60.0;

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-8) return [0, 1, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function precompute(staticGeometry) {
  let totalLength = 0;
  let segmentCount = 0;
  const sections =
    staticGeometry && Array.isArray(staticGeometry.routeSections)
      ? staticGeometry.routeSections
      : [];
  for (let si = 0; si < sections.length; si += 1) {
    const pts = Array.isArray(sections[si].points) ? sections[si].points : [];
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      totalLength += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      segmentCount += 1;
    }
  }
  routeSummary = { totalLength: Math.max(1.0, totalLength), segmentCount };
  return { cacheBytes: 144, totalLength: routeSummary.totalLength, segmentCount };
}

export function sample(frameState, queries) {
  const obs = new Float32Array(RL_OBS_DIM);
  const pos = frameState.position;
  const vel = frameState.velocity;
  const ang = frameState.angularVelocity;
  const fwd = norm3(frameState.forward);
  const rgt = norm3(frameState.right);
  const up = norm3(frameState.up);

  // [0..10] 11-ray horizontal lidar fan
  const origin = [
    pos[0] + up[0] * 0.6,
    pos[1] + up[1] * 0.6,
    pos[2] + up[2] * 0.6,
  ];
  const origins = new Array(11);
  const dirs = new Array(11);
  for (let i = 0; i < 11; i += 1) {
    origins[i] = origin;
    dirs[i] = norm3([
      fwd[0] * FAN_COS[i] + rgt[0] * FAN_SIN[i],
      fwd[1] * FAN_COS[i] + rgt[1] * FAN_SIN[i],
      fwd[2] * FAN_COS[i] + rgt[2] * FAN_SIN[i],
    ]);
  }
  const rayHits = queries.queryRaysBatch(origins, dirs, MAX_RAY_DIST);
  for (let i = 0; i < 11; i += 1) {
    const h = rayHits && rayHits[i];
    const d = h && h.hit && Number.isFinite(h.distance) ? h.distance : MAX_RAY_DIST;
    obs[i] = clamp(d / MAX_RAY_DIST, 0, 1);
  }

  // [11..14] 4 lookahead heightfield ground probes
  const hfPoints = LOOKAHEAD_DISTS.map((dist) => [
    pos[0] + fwd[0] * dist,
    pos[1] + fwd[1] * dist,
    pos[2] + fwd[2] * dist,
  ]);
  const hfHits = queries.queryHeightfieldBatch(hfPoints);
  for (let i = 0; i < 4; i += 1) {
    const h = hfHits && hfHits[i];
    const dz = h && h.hit && Number.isFinite(h.z) ? h.z - pos[2] : -10.0;
    obs[11 + i] = clamp(dz / 10.0, -1, 1);
  }

  // [15..18] Course-nearest projection
  let latOffset = 0;
  let headingSin = 0;
  let headingCos = 1;
  let courseDist = 0;
  try {
    const near = queries.queryCourseNearest(pos);
    if (near && Array.isArray(near.point) && Array.isArray(near.tangent)) {
      const dp = [pos[0] - near.point[0], pos[1] - near.point[1], pos[2] - near.point[2]];
      latOffset = dot3(dp, rgt);
      headingSin = dot3(near.tangent, rgt);
      headingCos = dot3(near.tangent, fwd);
      courseDist = Number(near.distance) || 0;
    }
  } catch {
    // Keep neutral defaults if routeSections absent
  }
  obs[15] = clamp(latOffset / 20.0, -2, 2);
  obs[16] = clamp(headingSin, -1, 1);
  obs[17] = clamp(headingCos, -1, 1);
  obs[18] = clamp(courseDist / 25.0, 0, 2);

  // [19..27] Kinematics
  obs[19] = clamp((Number(frameState.speedKmh) || 0) / 300.0, 0, 2);
  obs[20] = clamp((Number(frameState.forwardSpeed) || 0) / 85.0, -1, 2);
  obs[21] = clamp((Number(frameState.lateralSpeed) || 0) / 35.0, -2, 2);
  obs[22] = clamp((Number(vel[2]) || 0) / 25.0, -2, 2);
  obs[23] = clamp((Number(ang[0]) || 0) / 5.0, -2, 2);
  obs[24] = clamp((Number(ang[1]) || 0) / 5.0, -2, 2);
  obs[25] = clamp((Number(ang[2]) || 0) / 5.0, -2, 2);
  obs[26] = frameState.grounded ? 1.0 : 0.0;
  obs[27] = frameState.drifting ? 1.0 : 0.0;

  // [28..35] Boost, nitro, mini-boost, V1 Exceed & lap progress
  obs[28] = clamp(Number(frameState.driftGauge) || 0, 0, 1);
  obs[29] = clamp((Number(frameState.nitroSlots) || 0) / 2.0, 0, 1);
  obs[30] = frameState.boostActive ? 1.0 : 0.0;
  obs[31] = frameState.miniBoostReady ? 1.0 : 0.0;
  obs[32] = clamp(Number(frameState.exceedGauge) || 0, 0, 1);
  obs[33] = frameState.exceedActive ? 1.0 : 0.0;
  obs[34] = clamp((Number(frameState.lapProgress) || 0) / routeSummary.totalLength, 0, 2);
  obs[35] = clamp((Number(frameState.lap) || 0) / 3.0, 0, 1);

  return obs;
}
