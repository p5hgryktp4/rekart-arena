/*
 * ReKart Arena Starter Template 02 — Ego-Frame Future Waypoints Sampler
 *
 * Distinct textbook baseline paradigm: pure cached centerline future waypoints
 * transformed into the kart's ego frame + basic kinematics & racing state.
 * Uses ZERO raycasts and ZERO heightfield probes.
 *
 * Emits a deterministic 32-float (128-byte) observation tensor aligned 1:1
 * with `bc_train_and_export.py`:
 *   [0..17]  : 6 upcoming route waypoints at lookahead arc-distances
 *              [5, 12, 20, 30, 45, 65] m ahead of nearest route projection,
 *              transformed into ego frame as (fwd/65, lat/25, dz/10)
 *              (falls back to queryCourseNearest extrapolation if routeSections empty)
 *   [18..25] : basic kinematics (speedKmh/300, forwardSpeed/85, lateralSpeed/35,
 *              vz/25, wx/5, wy/5, wz/5, grounded)
 *   [26..31] : basic racing state (drifting, driftGauge, nitroSlots/2,
 *              boostActive, miniBoostReady, exceedGauge)
 */

export const BC_OBS_DIM = 32;
export const BC_OBS_BYTES = BC_OBS_DIM * 4; // 128 bytes

const WAYPOINT_LOOKAHEAD_M = [5.0, 12.0, 20.0, 30.0, 45.0, 65.0];

let routePts = new Float32Array(0);
let routeArc = new Float32Array(0);
let routePointCount = 0;
let routeTotalLength = 0.0;
let routeClosed = false;
let hasPrecomputed = false;

const SCRATCH_WP = [0.0, 0.0, 0.0];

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

function evalRoutePointAtArc(targetArc, out) {
  const n = routePointCount;
  if (n < 2) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return;
  }

  let s = targetArc;
  if (routeClosed && routeTotalLength > 1e-4) {
    s = s % routeTotalLength;
    if (s < 0) s += routeTotalLength;
  } else if (s <= 0) {
    out[0] = routePts[0];
    out[1] = routePts[1];
    out[2] = routePts[2];
    return;
  } else if (s >= routeTotalLength) {
    const lastIdx = (n - 1) * 3;
    const prevIdx = (n - 2) * 3;
    const dx = routePts[lastIdx] - routePts[prevIdx];
    const dy = routePts[lastIdx + 1] - routePts[prevIdx + 1];
    const dz = routePts[lastIdx + 2] - routePts[prevIdx + 2];
    const segLen = Math.hypot(dx, dy, dz);
    if (segLen > 1e-6) {
      const extra = s - routeTotalLength;
      const inv = extra / segLen;
      out[0] = routePts[lastIdx] + dx * inv;
      out[1] = routePts[lastIdx + 1] + dy * inv;
      out[2] = routePts[lastIdx + 2] + dz * inv;
    } else {
      out[0] = routePts[lastIdx];
      out[1] = routePts[lastIdx + 1];
      out[2] = routePts[lastIdx + 2];
    }
    return;
  }

  // Binary search for segment [lo, lo + 1] containing arc distance s
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (routeArc[mid] <= s) lo = mid;
    else hi = mid;
  }

  const s0 = routeArc[lo];
  const s1 = routeArc[lo + 1];
  const span = s1 - s0;
  const t = span > 1e-6 ? clamp((s - s0) / span, 0.0, 1.0) : 0.0;
  const a = lo * 3;
  const b = (lo + 1) * 3;
  out[0] = routePts[a] + (routePts[b] - routePts[a]) * t;
  out[1] = routePts[a + 1] + (routePts[b + 1] - routePts[a + 1]) * t;
  out[2] = routePts[a + 2] + (routePts[b + 2] - routePts[a + 2]) * t;
}

export function precompute(staticGeometry) {
  const sections =
    staticGeometry && Array.isArray(staticGeometry.routeSections)
      ? staticGeometry.routeSections
      : [];

  const flat = [];
  let hasLoopHint = false;
  for (let si = 0; si < sections.length; si += 1) {
    const sec = sections[si];
    if (sec && Array.isArray(sec.next) && sec.next.includes(sec.id)) {
      hasLoopHint = true;
    }
    const pts = sec && Array.isArray(sec.points) ? sec.points : [];
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      if (!Array.isArray(p) || p.length < 3) continue;
      const x = Number(p[0]) || 0;
      const y = Number(p[1]) || 0;
      const z = Number(p[2]) || 0;
      if (flat.length >= 3) {
        const px = flat[flat.length - 3];
        const py = flat[flat.length - 2];
        const pz = flat[flat.length - 1];
        if (Math.hypot(x - px, y - py, z - pz) < 1e-4) continue;
      }
      flat.push(x, y, z);
    }
  }

  let count = Math.floor(flat.length / 3);
  let closed = false;
  if (count >= 3) {
    const endDist = Math.hypot(
      flat[(count - 1) * 3] - flat[0],
      flat[(count - 1) * 3 + 1] - flat[1],
      flat[(count - 1) * 3 + 2] - flat[2]
    );
    if (endDist <= 1.0) {
      closed = true;
    } else if (hasLoopHint && endDist <= 25.0) {
      flat.push(flat[0], flat[1], flat[2]);
      count += 1;
      closed = true;
    }
  }

  routePts = Float32Array.from(flat);
  routeArc = new Float32Array(count);
  routePointCount = count;
  let total = 0.0;
  for (let i = 1; i < count; i += 1) {
    const a = (i - 1) * 3;
    const b = i * 3;
    total += Math.hypot(
      routePts[b] - routePts[a],
      routePts[b + 1] - routePts[a + 1],
      routePts[b + 2] - routePts[a + 2]
    );
    routeArc[i] = total;
  }
  routeTotalLength = total;
  routeClosed = closed && routeTotalLength > 10.0;
  hasPrecomputed = true;

  return {
    cacheBytes: Math.max(64, routePts.byteLength + routeArc.byteLength),
    pointCount: routePointCount,
    totalLength: routeTotalLength,
    closed: routeClosed,
  };
}

export function sample(frameState, queries) {
  const obs = new Float32Array(BC_OBS_DIM);
  const pos = frameState.position || [0, 0, 0];
  const vel = frameState.velocity || [0, 0, 0];
  const ang = frameState.angularVelocity || [0, 0, 0];
  const px = Number(pos[0]) || 0;
  const py = Number(pos[1]) || 0;
  const pz = Number(pos[2]) || 0;
  const fwd = norm3(frameState.forward);
  // Native basis: frameState.right = up x forward points to the kart's LEFT (lateralSpeed = dot(v, right) is +left).
  const rgt = norm3(frameState.right);
  const up = norm3(frameState.up);

  if (!hasPrecomputed && queries && typeof queries.getStaticGeometry === "function") {
    const geo = queries.getStaticGeometry();
    if (geo) precompute(geo);
  }

  // [0..17] 6 upcoming ego-frame waypoints at [5, 12, 20, 30, 45, 65] m
  if (routePointCount >= 2) {
    let bestSeg = 0;
    let bestT = 0.0;
    let bestDist2 = Infinity;

    for (let i = 0; i + 1 < routePointCount; i += 1) {
      const a = i * 3;
      const b = a + 3;
      const ax = routePts[a];
      const ay = routePts[a + 1];
      const az = routePts[a + 2];
      const abx = routePts[b] - ax;
      const aby = routePts[b + 1] - ay;
      const abz = routePts[b + 2] - az;
      const len2 = abx * abx + aby * aby + abz * abz;
      const t =
        len2 > 1e-12
          ? clamp(((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / len2, 0.0, 1.0)
          : 0.0;
      const dx = px - (ax + abx * t);
      const dy = py - (ay + aby * t);
      const dz = pz - (az + abz * t);
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDist2) {
        bestDist2 = d2;
        bestSeg = i;
        bestT = t;
      }
    }

    const baseArc =
      routeArc[bestSeg] + bestT * (routeArc[bestSeg + 1] - routeArc[bestSeg]);

    for (let w = 0; w < WAYPOINT_LOOKAHEAD_M.length; w += 1) {
      evalRoutePointAtArc(baseArc + WAYPOINT_LOOKAHEAD_M[w], SCRATCH_WP);
      const dx = SCRATCH_WP[0] - px;
      const dy = SCRATCH_WP[1] - py;
      const dz = SCRATCH_WP[2] - pz;
      const egoFwd = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
      const egoLat = dx * rgt[0] + dy * rgt[1] + dz * rgt[2];
      const egoZ = dx * up[0] + dy * up[1] + dz * up[2];
      const base = w * 3;
      obs[base] = clamp(egoFwd / 65.0, -2.0, 2.0);
      obs[base + 1] = clamp(egoLat / 25.0, -2.0, 2.0);
      obs[base + 2] = clamp(egoZ / 10.0, -2.0, 2.0);
    }
  } else {
    // Graceful fallback when routeSections is empty: extrapolate from queryCourseNearest
    let near = null;
    try {
      if (queries && typeof queries.queryCourseNearest === "function") {
        near = queries.queryCourseNearest(pos);
      }
    } catch {
      near = null;
    }

    if (near && Array.isArray(near.point) && Array.isArray(near.tangent)) {
      const np = near.point;
      const tan = norm3(near.tangent);
      for (let w = 0; w < WAYPOINT_LOOKAHEAD_M.length; w += 1) {
        const dist = WAYPOINT_LOOKAHEAD_M[w];
        const dx = (Number(np[0]) || 0) + tan[0] * dist - px;
        const dy = (Number(np[1]) || 0) + tan[1] * dist - py;
        const dz = (Number(np[2]) || 0) + tan[2] * dist - pz;
        const egoFwd = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
        const egoLat = dx * rgt[0] + dy * rgt[1] + dz * rgt[2];
        const egoZ = dx * up[0] + dy * up[1] + dz * up[2];
        const base = w * 3;
        obs[base] = clamp(egoFwd / 65.0, -2.0, 2.0);
        obs[base + 1] = clamp(egoLat / 25.0, -2.0, 2.0);
        obs[base + 2] = clamp(egoZ / 10.0, -2.0, 2.0);
      }
    } else {
      for (let w = 0; w < WAYPOINT_LOOKAHEAD_M.length; w += 1) {
        const base = w * 3;
        obs[base] = clamp(WAYPOINT_LOOKAHEAD_M[w] / 65.0, -2.0, 2.0);
        obs[base + 1] = 0.0;
        obs[base + 2] = 0.0;
      }
    }
  }

  // [18..25] Basic kinematics
  obs[18] = clamp((Number(frameState.speedKmh) || 0) / 300.0, 0.0, 2.0);
  obs[19] = clamp((Number(frameState.forwardSpeed) || 0) / 85.0, -1.0, 2.0);
  obs[20] = clamp((Number(frameState.lateralSpeed) || 0) / 35.0, -2.0, 2.0);
  obs[21] = clamp((Number(vel[2]) || 0) / 25.0, -2.0, 2.0);
  obs[22] = clamp((Number(ang[0]) || 0) / 5.0, -2.0, 2.0);
  obs[23] = clamp((Number(ang[1]) || 0) / 5.0, -2.0, 2.0);
  obs[24] = clamp((Number(ang[2]) || 0) / 5.0, -2.0, 2.0);
  obs[25] = frameState.grounded ? 1.0 : 0.0;

  // [26..31] Basic racing state
  obs[26] = frameState.drifting ? 1.0 : 0.0;
  obs[27] = clamp(Number(frameState.driftGauge) || 0, 0.0, 1.0);
  obs[28] = clamp((Number(frameState.nitroSlots) || 0) / 2.0, 0.0, 1.0);
  obs[29] = frameState.boostActive ? 1.0 : 0.0;
  obs[30] = frameState.miniBoostReady ? 1.0 : 0.0;
  obs[31] = clamp(Number(frameState.exceedGauge) || 0, 0.0, 1.0);

  return obs;
}
