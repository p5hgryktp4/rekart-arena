/*
 * ReKart Arena Starter Template 01 — Deterministic Rule-Following Bot Sampler
 *
 * Uses the Arena v2 read-only geometry queries (`queryCourseNearest` and
 * `queryRaysBatch`) together with `PublicFrameState` (`miniBoostReady`,
 * `nitroSlots`, `exceedGauge`, `speedKmh`) to produce a 16-float (64-byte)
 * observation vector mapped by `model.onnx` into the 7-bit control mask.
 */

let cachedRouteInfo = { segmentCount: 0, totalLength: 0 };

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-8) return [0, 1, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function precompute(staticGeometry) {
  let segmentCount = 0;
  let totalLength = 0;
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
  cachedRouteInfo = { segmentCount, totalLength };
  return { cacheBytes: 64, segmentCount, totalLength };
}

export function sample(frameState, queries) {
  const pos = frameState.position;
  const fwd = normalize3(frameState.forward);
  // Native basis: frameState.right = up x forward points to the kart's LEFT.
  const lft = normalize3(frameState.right);
  const up = normalize3(frameState.up);

  // 1. Centerline projection via queryCourseNearest
  let lateralOffset = 0;
  let headingErr = 0;
  let headingAlign = 1;
  try {
    const near = queries.queryCourseNearest(pos);
    if (near && Array.isArray(near.point) && Array.isArray(near.tangent)) {
      const delta = [pos[0] - near.point[0], pos[1] - near.point[1], pos[2] - near.point[2]];
      lateralOffset = dot3(delta, lft); // + when kart is left of centerline
      headingErr = dot3(near.tangent, lft); // + when course bends left ahead
      headingAlign = dot3(near.tangent, fwd);
    }
  } catch {
    lateralOffset = 0;
    headingErr = 0;
    headingAlign = 1;
  }

  // 2. 3-ray forward fan (left +30 deg around +up, center 0 deg, right -30 deg)
  const rayOrigin = [
    pos[0] + up[0] * 0.6,
    pos[1] + up[1] * 0.6,
    pos[2] + up[2] * 0.6,
  ];
  const cos30 = 0.8660254;
  const sin30 = 0.5;
  const dirLeft = normalize3([
    fwd[0] * cos30 + lft[0] * sin30,
    fwd[1] * cos30 + lft[1] * sin30,
    fwd[2] * cos30 + lft[2] * sin30,
  ]);
  const dirCenter = fwd;
  const dirRight = normalize3([
    fwd[0] * cos30 - lft[0] * sin30,
    fwd[1] * cos30 - lft[1] * sin30,
    fwd[2] * cos30 - lft[2] * sin30,
  ]);

  const maxRayDist = 40.0;
  let leftDist = maxRayDist;
  let centerDist = maxRayDist;
  let rightDist = maxRayDist;
  const hits = queries.queryRaysBatch(
    [rayOrigin, rayOrigin, rayOrigin],
    [dirLeft, dirCenter, dirRight],
    maxRayDist
  );
  if (Array.isArray(hits) && hits.length === 3) {
    if (hits[0] && hits[0].hit && Number.isFinite(hits[0].distance)) leftDist = hits[0].distance;
    if (hits[1] && hits[1].hit && Number.isFinite(hits[1].distance)) centerDist = hits[1].distance;
    if (hits[2] && hits[2].hit && Number.isFinite(hits[2].distance)) rightDist = hits[2].distance;
  }

  // 3. Deterministic steering, drift, mini-boost/nitro & V1 Exceed decisions
  const wallBias = clamp((leftDist - rightDist) / maxRayDist, -1, 1);
  const steerLeftCmd = headingErr * 1.8 - lateralOffset * 0.06 + wallBias * 0.35;
  const absSteer = Math.abs(steerLeftCmd);
  const speedKmh = Number(frameState.speedKmh) || 0;

  const emergencyBrake = centerDist < 2.2 && speedKmh > 80;
  const wantThrottle = emergencyBrake ? -1.0 : 1.0;
  const wantReverse = emergencyBrake ? 1.0 : -1.0;
  const wantLeft = steerLeftCmd > 0.06 ? 1.0 : -1.0;
  const wantRight = steerLeftCmd < -0.06 ? 1.0 : -1.0;
  const wantDrift = absSteer > 0.42 && speedKmh > 65 && frameState.grounded ? 1.0 : -1.0;
  const wantBoost =
    frameState.miniBoostReady ||
    (frameState.nitroSlots > 0 && !frameState.boostActive && absSteer < 0.28 && headingAlign > 0.7)
      ? 1.0
      : -1.0;
  const wantExceed =
    frameState.exceedGauge >= 0.4 && !frameState.exceedActive && absSteer < 0.3 && speedKmh > 80
      ? 1.0
      : -1.0;

  // 16 x float32 = 64 bytes (<= 256 KB cap)
  const obs = new Float32Array(16);
  obs[0] = wantThrottle;
  obs[1] = wantReverse;
  obs[2] = wantLeft;
  obs[3] = wantRight;
  obs[4] = wantDrift;
  obs[5] = wantBoost;
  obs[6] = wantExceed;
  obs[7] = clamp(speedKmh / 300.0, 0, 2);
  obs[8] = clamp((Number(frameState.forwardSpeed) || 0) / 80.0, -1, 2);
  obs[9] = clamp((Number(frameState.lateralSpeed) || 0) / 30.0, -2, 2);
  obs[10] = clamp(lateralOffset / 20.0, -2, 2);
  obs[11] = clamp(headingErr, -1, 1);
  obs[12] = leftDist / maxRayDist;
  obs[13] = centerDist / maxRayDist;
  obs[14] = rightDist / maxRayDist;
  obs[15] = cachedRouteInfo.segmentCount > 0 ? 1.0 : 0.0;
  return obs;
}
