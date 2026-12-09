/*
 * ReKart Arena Starter Template 02 — Behavioral Cloning Feature Sampler
 *
 * Emits a deterministic 32-float (128-byte) observation tensor aligned 1:1
 * with `bc_train_and_export.py` and `colab_quickstart.ipynb`:
 *   [0..8]   : 9-ray horizontal lidar fan (-60 deg .. +60 deg, normalized by 60 m)
 *   [9..11]  : 3 lookahead heightfield ground delta-Z probes (5 m, 15 m, 30 m)
 *   [12..15] : course-nearest lateral offset, heading sine, heading cosine, course dist
 *   [16..24] : kinematics (speedKmh, forwardSpeed, lateralSpeed, vz, wx, wy, wz, grounded, drifting)
 *   [25..31] : boost/exceed state (driftGauge, nitroSlots, boostActive, miniBoostReady,
 *              exceedGauge, exceedActive, lapProgress)
 */

let routeSummary = { totalLength: 1.0, segmentCount: 0 };

const FAN_ANGLES_RAD = [
  -1.0471976, // -60 deg
  -0.7853982, // -45 deg
  -0.5235988, // -30 deg
  -0.2617994, // -15 deg
  0.0,        //   0 deg
  0.2617994,  // +15 deg
  0.5235988,  // +30 deg
  0.7853982,  // +45 deg
  1.0471976,  // +60 deg
];
const FAN_COS = FAN_ANGLES_RAD.map((a) => Math.cos(a));
const FAN_SIN = FAN_ANGLES_RAD.map((a) => Math.sin(a));

const LOOKAHEAD_DISTS = [5.0, 15.0, 30.0];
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
  return { cacheBytes: 128, totalLength: routeSummary.totalLength, segmentCount };
}

export function sample(frameState, queries) {
  const obs = new Float32Array(32);
  const pos = frameState.position;
  const vel = frameState.velocity;
  const ang = frameState.angularVelocity;
  const fwd = norm3(frameState.forward);
  const rgt = norm3(frameState.right);
  const up = norm3(frameState.up);

  // [0..8] 9-ray lidar fan
  const origin = [
    pos[0] + up[0] * 0.6,
    pos[1] + up[1] * 0.6,
    pos[2] + up[2] * 0.6,
  ];
  const origins = new Array(9);
  const dirs = new Array(9);
  for (let i = 0; i < 9; i += 1) {
    origins[i] = origin;
    dirs[i] = norm3([
      fwd[0] * FAN_COS[i] + rgt[0] * FAN_SIN[i],
      fwd[1] * FAN_COS[i] + rgt[1] * FAN_SIN[i],
      fwd[2] * FAN_COS[i] + rgt[2] * FAN_SIN[i],
    ]);
  }
  const rayHits = queries.queryRaysBatch(origins, dirs, MAX_RAY_DIST);
  for (let i = 0; i < 9; i += 1) {
    const h = rayHits && rayHits[i];
    const d = h && h.hit && Number.isFinite(h.distance) ? h.distance : MAX_RAY_DIST;
    obs[i] = clamp(d / MAX_RAY_DIST, 0, 1);
  }

  // [9..11] 3 lookahead heightfield probes
  const hfPoints = LOOKAHEAD_DISTS.map((dist) => [
    pos[0] + fwd[0] * dist,
    pos[1] + fwd[1] * dist,
    pos[2] + fwd[2] * dist,
  ]);
  const hfHits = queries.queryHeightfieldBatch(hfPoints);
  for (let i = 0; i < 3; i += 1) {
    const h = hfHits && hfHits[i];
    const dz = h && h.hit && Number.isFinite(h.z) ? h.z - pos[2] : -10.0;
    obs[9 + i] = clamp(dz / 10.0, -1, 1);
  }

  // [12..15] Course-nearest centerline features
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
    // Keep neutral centerline defaults if topology absent
  }
  obs[12] = clamp(latOffset / 20.0, -2, 2);
  obs[13] = clamp(headingSin, -1, 1);
  obs[14] = clamp(headingCos, -1, 1);
  obs[15] = clamp(courseDist / 25.0, 0, 2);

  // [16..24] Kinematics
  obs[16] = clamp((Number(frameState.speedKmh) || 0) / 300.0, 0, 2);
  obs[17] = clamp((Number(frameState.forwardSpeed) || 0) / 85.0, -1, 2);
  obs[18] = clamp((Number(frameState.lateralSpeed) || 0) / 35.0, -2, 2);
  obs[19] = clamp((Number(vel[2]) || 0) / 25.0, -2, 2);
  obs[20] = clamp((Number(ang[0]) || 0) / 5.0, -2, 2);
  obs[21] = clamp((Number(ang[1]) || 0) / 5.0, -2, 2);
  obs[22] = clamp((Number(ang[2]) || 0) / 5.0, -2, 2);
  obs[23] = frameState.grounded ? 1.0 : 0.0;
  obs[24] = frameState.drifting ? 1.0 : 0.0;

  // [25..31] Boost, nitro, mini-boost & V1 Exceed state
  obs[25] = clamp(Number(frameState.driftGauge) || 0, 0, 1);
  obs[26] = clamp((Number(frameState.nitroSlots) || 0) / 2.0, 0, 1);
  obs[27] = frameState.boostActive ? 1.0 : 0.0;
  obs[28] = frameState.miniBoostReady ? 1.0 : 0.0;
  obs[29] = clamp(Number(frameState.exceedGauge) || 0, 0, 1);
  obs[30] = frameState.exceedActive ? 1.0 : 0.0;
  obs[31] = clamp((Number(frameState.lapProgress) || 0) / routeSummary.totalLength, 0, 2);

  return obs;
}
