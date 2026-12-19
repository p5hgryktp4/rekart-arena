/*
 * REKART-PHYS-specific rules that sit on top of the 2004 C engine.
 *
 * Pure functions only: no WASM, no DOM, no page state.  The race client
 * applies the returned numbers through its physics session; tests import
 * these functions instead of copying the formulas.
 */

export const REKART_PHYS_RAIL_ACCEL_UNIT = 1.0;

// Non-code special surfaces.
export const REKART_PHYS_SPECIAL_SURFACE = Object.freeze({
  NONE: 0,
  JUMP: 1,
  DIRT: 2,
  SLIP: 3,
  PIT: 4,
  BCHARGE: 5,
  RESET: 6,
  RETIRE: 7,
});

export function specialSurfaceFromName(surface) {
  if (typeof surface !== "string" || surface.length === 0) {
    return REKART_PHYS_SPECIAL_SURFACE.NONE;
  }
  if (surface === "점프") return REKART_PHYS_SPECIAL_SURFACE.JUMP;
  if (surface === "dirt") return REKART_PHYS_SPECIAL_SURFACE.DIRT;
  if (surface === "slip") return REKART_PHYS_SPECIAL_SURFACE.SLIP;
  if (surface === "pit") return REKART_PHYS_SPECIAL_SURFACE.PIT;
  if (surface === "bcharge") return REKART_PHYS_SPECIAL_SURFACE.BCHARGE;
  if (surface === "리셋") return REKART_PHYS_SPECIAL_SURFACE.RESET;
  if (surface === "retire") return REKART_PHYS_SPECIAL_SURFACE.RETIRE;
  return REKART_PHYS_SPECIAL_SURFACE.NONE;
}

// REKART_PHYS rail surface parameter table.
export const REKART_PHYS_RAIL_SURFACES = Object.freeze({
  normal: Object.freeze({ min: 13.8889, max: 83.3333, accel: 1.0 }),
  highSpeed: Object.freeze({ min: 83.3333, max: 97.2222, accel: 2.0 }),
  kazamaspeed01: Object.freeze({ min: 69.4444, max: 83.3333, accel: 1.0 }),
});
export const REKART_PHYS_RAIL_DEFAULT_SURFACE = "normal";

export function railSurfaceId(id) {
  return Object.prototype.hasOwnProperty.call(REKART_PHYS_RAIL_SURFACES, id)
    ? id : REKART_PHYS_RAIL_DEFAULT_SURFACE;
}

// Transform the raw `.1s`/KTKZ rail polyline into the C/JS physics
// world.  This is the same transform as kart_track_scene_world_vertex()
// (phys2004/src/kart_track_collision.c): x = mirror ? centerX - x : x -
// centerX, y = y - centerY, z = z - groundZ.  The sidecar stores raw
// `.1s`/KTKZ coordinates; the app applies this once at load so `proj` is in
// the same space as the C snapshot position.
export function railPolylineToWorld(polylines, transform) {
  if (!Array.isArray(polylines) || !transform) return null;
  const cx = Number(transform.centerX);
  const cy = Number(transform.centerY);
  const gz = Number(transform.groundZ);
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(gz)) {
    return null;
  }
  const mirror = !!transform.mirrorX;
  const out = [];
  for (const points of polylines) {
    if (!Array.isArray(points) || points.length < 2) continue;
    const mapped = [];
    for (const p of points) {
      if (!Array.isArray(p) || p.length < 3) continue;
      const x = Number(p[0]);
      const y = Number(p[1]);
      const z = Number(p[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        continue;
      }
      const v = [mirror ? cx - x : x - cx, y - cy, z - gz];
      // Full 36-byte authored vertex is pos+tangent+up.  Tangent (3..5)
      // and up (6..8) are directions; the world transform linear part is an x
      // reflection when mirrored, so directions map identically.  dot(pos-proj,
      // tangent) is invariant under this orthogonal reflection, so railDot in
      // world space equals the raw .1s value the REKART_PHYS gate uses.
      if (p.length >= 9) {
        const rx = Number(p[3]), ry = Number(p[4]), rz = Number(p[5]);
        const ux = Number(p[6]), uy = Number(p[7]), uz = Number(p[8]);
        if (Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rz) &&
            Number.isFinite(ux) && Number.isFinite(uy) && Number.isFinite(uz)) {
          v.push(mirror ? -rx : rx, ry, rz, mirror ? -ux : ux, uy, uz);
        }
      }
      mapped.push(v);
    }
    if (mapped.length >= 2) out.push(mapped);
  }
  return out;
}

// Nearest point on the authored rail polyline(s).  Walks the rail element's
// vertex chain (36-byte position+tangent+up records) and returns an
// interpolated point; `proj` is a point on that polyline.  `polylines` is an
// array of point arrays (the generator splits at authored-chunk
// discontinuities, so no false connector segment is searched).  Points must be
// in the same space as `position` (the app passes world-space points from
// railPolylineToWorld).  Returns null when nothing is usable so the caller can
// keep the ray proxy.
export function railPolylineNearestPoint(polylines, position) {
  if (!Array.isArray(polylines) || !Array.isArray(position)) {
    return null;
  }
  const px = Number(position[0]);
  const py = Number(position[1]);
  const pz = Number(position[2]);
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
    return null;
  }
  let best = null;
  for (let pi = 0; pi < polylines.length; pi++) {
    const points = polylines[pi];
    if (!Array.isArray(points) || points.length < 2) continue;
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i];
      const b = points[i + 1];
      if (!Array.isArray(a) || !Array.isArray(b) ||
          a.length < 3 || b.length < 3) continue;
      const ax = Number(a[0]), ay = Number(a[1]), az = Number(a[2]);
      const bx = Number(b[0]), by = Number(b[1]), bz = Number(b[2]);
      if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
          !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)) {
        continue;
      }
      const abx = bx - ax, aby = by - ay, abz = bz - az;
      const len2 = abx * abx + aby * aby + abz * abz;
      let t = 0;
      if (len2 > 1e-12) {
        t = ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / len2;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
      }
      const cx = ax + abx * t, cy = ay + aby * t, cz = az + abz * t;
      const dx = px - cx, dy = py - cy, dz = pz - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (!best || d2 < best.distance2) {
        best = {
          point: [cx, cy, cz],
          polyline: pi,
          segment: i,
          t,
          distance2: d2,
          distance: Math.sqrt(d2),
        };
        // Interpolate the authored tangent (parallel to the segment, not a
        // lateral right) and up vector at the same parameter t as the point, so
        // the caller can compute railDot = dot(pos-proj, tangent) instead of the
        // constant 1.  Present only when the sidecar carries 9-float vertices.
        if (a.length >= 9 && b.length >= 9) {
          const arx = Number(a[3]), ary = Number(a[4]), arz = Number(a[5]);
          const brx = Number(b[3]), bry = Number(b[4]), brz = Number(b[5]);
          const aux = Number(a[6]), auy = Number(a[7]), auz = Number(a[8]);
          const bux = Number(b[6]), buy = Number(b[7]), buz = Number(b[8]);
          if (Number.isFinite(arx) && Number.isFinite(ary) && Number.isFinite(arz) &&
              Number.isFinite(brx) && Number.isFinite(bry) && Number.isFinite(brz) &&
              Number.isFinite(aux) && Number.isFinite(auy) && Number.isFinite(auz) &&
              Number.isFinite(bux) && Number.isFinite(buy) && Number.isFinite(buz)) {
            best.tangent = [
              arx + (brx - arx) * t,
              ary + (bry - ary) * t,
              arz + (brz - arz) * t,
            ];
            best.up = [
              aux + (bux - aux) * t,
              auy + (buy - auy) * t,
              auz + (buz - auz) * t,
            ];
          }
        }
      }
    }
  }
  // Arc length of the projection point along the entry's authored polyline
  // CHAIN, not local to the selected polyline.  Progress accumulates segment
  // lengths + the clamped along-segment dot, and rail queries then walk the
  // same chain to target = progress + dist.  Because `railPolylinePointAtArc`
  // walks every polyline in `polylines` globally, the prefix here must include
  // every preceding polyline's segments (same validity/degenerate filter).
  // Chunk gaps are concatenated with no connector segment: a gate target may
  // cross a gap, and the wrap length is the sum over all polylines (the
  // sidecar keeps gap-split polylines only so the nearest-point query does not
  // return a false connector).
  if (best) {
    let prefix = 0;
    for (let pi = 0; pi < best.polyline; pi++) {
      const points = polylines[pi];
      if (!Array.isArray(points) || points.length < 2) continue;
      for (let i = 0; i + 1 < points.length; i++) {
        const a = points[i];
        const b = points[i + 1];
        if (!Array.isArray(a) || !Array.isArray(b) ||
            a.length < 3 || b.length < 3) continue;
        const ax = Number(a[0]), ay = Number(a[1]), az = Number(a[2]);
        const bx = Number(b[0]), by = Number(b[1]), bz = Number(b[2]);
        if (!Number.isFinite(ax) || !Number.isFinite(ay) ||
            !Number.isFinite(az) || !Number.isFinite(bx) ||
            !Number.isFinite(by) || !Number.isFinite(bz)) continue;
        const len = Math.hypot(bx - ax, by - ay, bz - az);
        if (!(len > 1e-9)) continue;
        prefix += len;
      }
    }
    const points = polylines[best.polyline];
    for (let i = 0; i < best.segment; i++) {
      prefix += Math.hypot(
        points[i + 1][0] - points[i][0],
        points[i + 1][1] - points[i][1],
        points[i + 1][2] - points[i][2]);
    }
    const a = points[best.segment];
    const b = points[best.segment + 1];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    best.arc = prefix + best.t * segLen;
  }
  return best;
}

// Point at an arc length along the authored rail polyline(s): walk segments
// accumulating |v[i+1]-v[i]| until the target arc length, then interpolate the
// vertex position, tangent vector, and up vector at the same t.  Wraps the
// target by the element length when `progress + dist` exceeds it, so the arc
// is taken modulo the total authored length.  Returns null when nothing is
// usable (empty/degenerate/non-finite), so the caller keeps the proxy.
export function railPolylinePointAtArc(polylines, arc) {
  if (!Array.isArray(polylines)) return null;
  const target = Number(arc);
  if (!Number.isFinite(target)) return null;
  const segments = [];
  let total = 0;
  for (let pi = 0; pi < polylines.length; pi++) {
    const points = polylines[pi];
    if (!Array.isArray(points) || points.length < 2) continue;
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i];
      const b = points[i + 1];
      if (!Array.isArray(a) || !Array.isArray(b) ||
          a.length < 3 || b.length < 3) continue;
      const ax = Number(a[0]), ay = Number(a[1]), az = Number(a[2]);
      const bx = Number(b[0]), by = Number(b[1]), bz = Number(b[2]);
      if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
          !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)) {
        continue;
      }
      const len = Math.hypot(bx - ax, by - ay, bz - az);
      if (!(len > 1e-9)) continue;
      segments.push({ pi, i, a, b, len, start: total });
      total += len;
    }
  }
  if (!(total > 0)) return null;
  let s = target % total;
  if (s < 0) s += total;
  let chosen = null;
  for (const seg of segments) {
    if (s <= seg.start + seg.len + 1e-9) { chosen = seg; break; }
  }
  if (!chosen) chosen = segments[segments.length - 1];
  const t = Math.max(0, Math.min(1, (s - chosen.start) / chosen.len));
  const a = chosen.a;
  const b = chosen.b;
  const out = {
    point: [
      Number(a[0]) + (Number(b[0]) - Number(a[0])) * t,
      Number(a[1]) + (Number(b[1]) - Number(a[1])) * t,
      Number(a[2]) + (Number(b[2]) - Number(a[2])) * t,
    ],
    polyline: chosen.pi,
    segment: chosen.i,
    t,
    arc: s,
    length: total,
  };
  if (a.length >= 9 && b.length >= 9) {
    const arx = Number(a[3]), ary = Number(a[4]), arz = Number(a[5]);
    const brx = Number(b[3]), bry = Number(b[4]), brz = Number(b[5]);
    const aux = Number(a[6]), auy = Number(a[7]), auz = Number(a[8]);
    const bux = Number(b[6]), buy = Number(b[7]), buz = Number(b[8]);
    if (Number.isFinite(arx) && Number.isFinite(ary) && Number.isFinite(arz) &&
        Number.isFinite(brx) && Number.isFinite(bry) && Number.isFinite(brz) &&
        Number.isFinite(aux) && Number.isFinite(auy) && Number.isFinite(auz) &&
        Number.isFinite(bux) && Number.isFinite(buy) && Number.isFinite(buz)) {
      out.tangent = [
        arx + (brx - arx) * t,
        ary + (bry - ary) * t,
        arz + (brz - arz) * t,
      ];
      out.up = [
        aux + (bux - aux) * t,
        auy + (buy - auy) * t,
        auz + (buz - auz) * t,
      ];
    }
  }
  return out;
}

export function railBounds(surfaceId) {
  return REKART_PHYS_RAIL_SURFACES[railSurfaceId(surfaceId)];
}

// Rail gate inputs:
//   - Rail progress is the projection arc length of the kart position onto the
//     element vertex chain (segment lengths + clamped along-segment dot).
//   - rail_query(k, 1.0) evaluates target = progress + 1.0 -> `proj` at that arc
//     length (wrapping modulo total length).
//   - rail_query(k, 0.0) evaluates the projection point at `progress` for the
//     state-1 attach distance.
// So `proj` is the point 1.0 m AHEAD of the kart's projection, not the nearest
// point, and `distance` is |proj-pos| for the gate row (`len`).  `dot` is
// dot(proj-pos, tangent at proj) using the interpolated authored tangent vector.
// A proxy mesh with no authored polyline keeps `dot = 1` (hasTangent=false) and
// the attach-point distance.  `dist` defaults to the gate's 1.0; the attach
// check uses dist=0.
export function railGateInputs({ position, polyline, proxyPoint, dist = 1.0 } = {}) {
  const result = {
    distance: 0,
    dot: 1,
    hasTangent: false,
    proj: null,
    arc: null,
    projection: null,
  };
  if (Array.isArray(position) && Array.isArray(polyline)) {
    const nearest = railPolylineNearestPoint(polyline, position);
    if (nearest) {
      const d = Number.isFinite(dist) ? dist : 1.0;
      const target = railPolylinePointAtArc(polyline, nearest.arc + d);
      if (target) {
        const proj = target.point;
        // Direction vector is d = proj - pos, matching the rail clamp direction.
        const dx = proj[0] - Number(position[0]);
        const dy = proj[1] - Number(position[1]);
        const dz = proj[2] - Number(position[2]);
        if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz)) {
          result.distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
          result.proj = proj;
          result.arc = nearest.arc;
          result.projection = nearest.point;
          if (Array.isArray(target.tangent)) {
            const r = target.tangent;
            result.dot = dx * r[0] + dy * r[1] + dz * r[2];
            result.hasTangent = true;
          }
          return result;
        }
      }
    }
  }
  // Documented fallback: no authored polyline (proxy mesh / attach not
  // written).  Distance from the attach/proxy point, dot stays 1.
  if (Array.isArray(position) && Array.isArray(proxyPoint)) {
    const dx = Number(position[0]) - Number(proxyPoint[0]);
    const dy = Number(position[1]) - Number(proxyPoint[1]);
    const dz = Number(position[2]) - Number(proxyPoint[2]);
    if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz)) {
      result.distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
  }
  return result;
}

// S7 SpeedType.ForwardAccelForce baseline (2150.0f).
export const REKART_PHYS_S7_FORWARD_ACCEL_FORCE = 2150;

// StartForwardAccelForce(factor, baseForward, levelForward = 2150).
// Single-precision IEEE-754 float32 analytical start boost force:
//   startForce = f32(f32(levelForward * factor) + f32(kartForward / factor))
// where kartForward = f32(baseForward) - f32(levelForward).
// Absent/<=0 factor defaults to 1.0f, returning exact f32(baseForward).
export function startForwardAccelForce(
  factor,
  baseForward,
  levelForward = REKART_PHYS_S7_FORWARD_ACCEL_FORCE,
) {
  if (!(baseForward > 0)) return Math.fround(baseForward);
  const f = factor > 0 ? Math.fround(factor) : 1.0;
  if (f === 1) return Math.fround(baseForward);
  const lf = Math.fround(levelForward);
  const kf = Math.fround(Math.fround(baseForward) - lf);
  return Math.fround(Math.fround(lf * f) + Math.fround(kf / f));
}

// Drift-gauge producer step.
//
// Gates:
//   if (!driftState && !grounded) return;   // driftState = state in {2,3} (drift/rail)
//   if (driftLock) return;                  // drift lock active
//   if (!session) return;                   // gauge session open
//   if (forward < 0) return;                // forward speed >= 0
// Core accumulation branch:
//   unit = max(1, gaugeCap);
//   if (unit == 1.0) { pending = unit; return; }
//   progress = (lateral * dt) * lateral;
//   if (driftState) progress *= 2.0;
//   age += dt;                              // age updated before piecewise compare
// Piecewise gain:
//   delta = age < 0.2 ? 3.0*progress
//         : age < 0.5 ? 1.5*progress
//         : progress/(2.0*age);
//   if (slotActive && slotEquipped) delta *= driftGaugeFactor;
//   pending += delta;
//
// The caller owns the pending/age state.  `pendingSet` marks the unit==1 branch
// (pending is assigned directly, not accumulated; age is untouched).
export function gaugeProducerStep({
  dt = 0,
  lateral = 0,
  forward = 0,
  age = 0,
  gaugeUnitValue = 1,
  driftGaugeFactor = 0,
  grounded = false,
  driftState = false,
  driftLock = false,
  session = false,
  slotEquipped = false,
  slotActive = false,
}) {
  const gated = { ran: false, delta: 0, nextAge: age, pendingSet: false,
    pendingValue: 0 };
  if (!driftState && !grounded) return gated;
  if (driftLock) return gated;
  if (!session) return gated;
  if (forward < 0) return gated;
  const unit = Number(gaugeUnitValue);
  if (unit === 1) {
    return { ran: true, delta: 0, nextAge: age, pendingSet: true,
      pendingValue: unit };
  }
  // REKART_PHYS multiplies in the order (lateral*dt)*lateral.
  let progress = (lateral * dt) * lateral;
  if (driftState) progress *= 2;
  const nextAge = age + dt;
  let delta;
  if (nextAge < 0.2) delta = 3 * progress;
  else if (nextAge < 0.5) delta = 1.5 * progress;
  else delta = progress / (2 * nextAge);
  if (slotEquipped && slotActive) delta *= driftGaugeFactor;
  return { ran: true, delta, nextAge, pendingSet: false, pendingValue: 0 };
}

// Gauge commit:
//   committed = min(cap, committed + pending);
//   pending is cleared by the caller; there is no slot inventory.
// Spend unit = max(1, cap), and spending subtracts one full unit so one full
// gauge buys exactly one booster.
export function settleGauge({ committed, pending, cap }) {
  if (!(pending > 0)) {
    return { committed, pending };
  }
  return { committed: Math.min(cap, committed + pending), pending };
}

// Gauge spend unit: max(1, cap).
export function gaugeUnit(cap) {
  const value = Number(cap);
  return value > 1 ? value : 1;
}

// Gauge spend: succeeds iff committed >= max(1, cap); subtracts exactly the
// unit, i.e. one gauge = one booster.
export function spendGauge({ committed, cap }) {
  const amount = gaugeUnit(cap);
  if (!(committed >= amount)) {
    return { spent: false, committed, amount };
  }
  return { spent: true, committed: committed - amount, amount };
}

// Drive-factor replacement.  Returns m/s^2 to feed through
// kart_wasm_apply_impulse.  `startForce` is the absolute force; `cBoost` is the
// 2004 engine's already-applied multiplier (1.5 when any boost is active).
export function boostDriveAccel({
  forwardAccel,
  mass,
  boostAccelFactor,
  transAccelFactor,
  dualMul,
  driftBoostMul = 1,
  draftMul = 1,
  instAccelFactor = 1,
  startForce,
  start = false,
  transform = false,
  dual = false,
  driftBoost = false,
  driftLocked = false,
  draft = false,
  inst = false,
  instDouble = false,
  itemState = 0,
  anyBoost = false,
}) {
  if (!(forwardAccel > 0) || !(mass > 0)) return 0;
  const cBoost = anyBoost ? 1.5 : 1.0;
  let m;
  if (start) {
    if (!(startForce > 0)) return 0;
    m = startForce / forwardAccel;
  } else if (anyBoost) {
    m = transform ? transAccelFactor : boostAccelFactor;
  } else {
    // No booster: leaves the drive factor at 1.0 (the trans/boost
    // branch is gated on the booster-active check).
    m = 1.0;
  }
  // Item state 2 drift multiplier unless the drift lock is active.
  // `driftLocked` is a boundary input (default false).
  if (driftBoost && !driftLocked) m *= driftBoostMul;
  // Draft multiplier gated on active draft state.
  if (draft) m *= draftMul;
  // Item state 7 OVERWRITES m with the constant 2.0 (not a multiplier).
  if (itemState === 7) m = 2.0;
  // Item state 10 multiplies by dualMulAccelFactor; `dual` is the state-10 flag.
  if (dual) m *= dualMul;
  if (inst) {
    m *= instDouble ? instAccelFactor * 2 : instAccelFactor;
  }
  return (forwardAccel * (m - cBoost)) / mass;
}

// Extra rail boost acceleration: constant force gated by a 0/1 flag, not a
// velocity-proportional term.
export function extraBoostAccel({
  railAccel = REKART_PHYS_RAIL_ACCEL_UNIT,
  forwardAccel,
  mass,
  boostAccelFactor,
  transAccelFactor,
  transform = false,
  enabled = false,
}) {
  if (!enabled || !(forwardAccel > 0) || !(mass > 0)) return 0;
  const K = transform ? transAccelFactor : boostAccelFactor;
  return railAccel * forwardAccel * K / mass;
}

// ---------------------------------------------------------------------------
// Rail / drift state model (JS-owned)
// ---------------------------------------------------------------------------
// States:
//   state 1 ground, state 2 drift/rail attach, state 3 drift exit / booster,
//   state 5 airborne, state 6 0.1 s transition.
// The rail gate is reachable ONLY when state is in {2, 3}: normal coast/park/
// straight-line boost never enters the gate and never clamps |v|.  State 3 has
// no timer: it exits only when the gate loses the "rail" property or on a
// booster effect-animation event.
export const REKART_PHYS_STATE = Object.freeze({
  GROUND: 1,
  DRIFT: 2,
  EXIT: 3,
  AIR: 5,
  TRANSITION: 6,
});

// Rail gate minimum distance threshold: len < 0.3 goes to the timer path.
export const REKART_PHYS_RAIL_GATE_MIN_DISTANCE = 0.3;
// Rail gate timer limit: timer > 0.5 sets off-rail latch (strictly greater).
export const REKART_PHYS_RAIL_GATE_TIMER_LIMIT = 0.5;
// State-6 transition duration: 0.1 s.
export const REKART_PHYS_RAIL_TRANSITION_MS = 100;
// Effect-event poll window: 0.3 s, re-armed on a hit.
export const REKART_PHYS_EFFECT_WINDOW_MS = 300;

// Action state durations: 13 = after-booster (1000 ms), 16 = transform (3000 ms).
export const REKART_PHYS_ITEM_STATE = Object.freeze({
  NONE: 0,
  AFTER_BOOSTER: 13,
  TRANSFORM: 16,
});
export const REKART_PHYS_ITEM_STATE_DURATION_MS = Object.freeze({
  13: 1000,
  16: 3000,
});

/**
 * Rail gate truth table.
 *
 * Inputs: `railPresent` for the rail-element-name substring test
 * (case-sensitive ASCII "rail" over the authored TrackSidecarBlobV2 element
 * name), `distance` for |proj-pos|, `dot` for dot(proj-pos, tangent).
 * `rail_surface_id` is the rail clamp/surface id and must NOT be used as
 * `railPresent`.  Returns the gate result plus timer/off-rail side effects.
 * `railMissing` marks the name-lookup-failure transition path.
 */
export function railGateStep({
  railPresent = false,
  distance = 0,
  dot = 0,
  timer = 0,
  dt = 0,
} = {}) {
  if (!railPresent) {
    return { ok: false, timer, flag610: false, railMissing: true };
  }
  // len < 0.3 -> timer; dot < 0 -> timer; else success.
  if (distance >= REKART_PHYS_RAIL_GATE_MIN_DISTANCE && dot >= 0) {
    return { ok: true, timer: 0, flag610: false, railMissing: false };
  }
  const nextTimer = timer + (dt > 0 ? dt : 0);
  return {
    ok: false,
    timer: nextTimer,
    flag610: nextTimer > REKART_PHYS_RAIL_GATE_TIMER_LIMIT,
    railMissing: false,
  };
}

/**
 * Effect-event poll window (re-armed to 0.3 s on a hit).
 * `fired` models the effect-animation event.  Recorded for diagnostics when no
 * runtime effect source is attached.
 */
export function effectWindowStep({ remainingMs = 0, dtMs = 0, fired = false } = {}) {
  const next = fired
    ? REKART_PHYS_EFFECT_WINDOW_MS
    : Math.max(0, remainingMs - Math.max(0, dtMs));
  return { remainingMs: next, active: next > 0 };
}

/**
 * Authored track surface codes.  This is the single classification point;
 * phys2004 only stores the numeric code (KartTrackSceneMesh.surface_code).
 * The `.1s` `property/road/surface` value's first two characters determine the
 * surface event code:
 *
 *   0 none, 1 JM, 2 DJ, 3 MZ, 4 DF, 5 BS, 6 MR, 7 other, 8 HW
 *
 * Only JM/DJ end state 3; MZ sets only the animation state (16/3000 ms) and
 * does not end it.
 */
export const REKART_PHYS_SURFACE_CODE = Object.freeze({
  NONE: 0,
  JM: 1,
  DJ: 2,
  MZ: 3,
  DF: 4,
  BS: 5,
  MR: 6,
  OTHER: 7,
  HW: 8,
});

export function surfaceCodeFromName(name) {
  if (typeof name !== "string" || name.length < 2) {
    return REKART_PHYS_SURFACE_CODE.NONE;
  }
  switch (name.slice(0, 2)) {
    case "JM": return REKART_PHYS_SURFACE_CODE.JM;
    case "DJ": return REKART_PHYS_SURFACE_CODE.DJ;
    case "MZ": return REKART_PHYS_SURFACE_CODE.MZ;
    case "DF": return REKART_PHYS_SURFACE_CODE.DF;
    case "BS": return REKART_PHYS_SURFACE_CODE.BS;
    case "MR": return REKART_PHYS_SURFACE_CODE.MR;
    /* `"HW"` is the authored 2-char prefix for the soft-contact/suspension
       surface class (same prefix rule as MR). */
    case "HW": return REKART_PHYS_SURFACE_CODE.HW;
    /* BH has no dedicated code, but it is an authored event surface.  Mapping
       it to OTHER keeps the numeric code non-zero so wheel aggregation carries
       the event payload to in-substep apply; OTHER does not end state 3. */
    case "BH": return REKART_PHYS_SURFACE_CODE.OTHER;
    default: return REKART_PHYS_SURFACE_CODE.NONE;
  }
}

/**
 * State-3 exit set from the contact surface code.  Only JM/DJ transition to
 * state 6; MZ only sets animation state 16/3000 ms, and DF does not end it.
 */
export function surfaceEndsDrift(surfaceCode) {
  return surfaceCode === REKART_PHYS_SURFACE_CODE.JM ||
    surfaceCode === REKART_PHYS_SURFACE_CODE.DJ;
}

/**
 * Surface-event handler kinds.  The C side mirrors this enum
 * (kart_surface_event.h); this module is the single parser of the authored
 * `.1s` `surface` value, and the numeric kind + four parameters are installed
 * per mesh with kart_wasm_set_mesh_surface_event.  The C never parses strings.
 */
export const REKART_PHYS_SURFACE_EVENT = Object.freeze({
  NONE: 0,
  JM_REPLACE: 1,   // DEPRECATED/phantom: JM never replaces velocity
  JM_IMPULSE: 2,   // JMd.d/d.d & JMd.d: vel += normal*v1 + (0,0,v0), anim 14
  DJ_REPLACE: 3,   // DJ "/"-separated velocity replace, anim 15
  DJ5_IMPULSE: 4,  // historical alias: BSd.d force
  BS_IMPULSE: 4,   // BSd.d scalar boost-pad force
  MZ: 5,           // (target - position) * speed
  DF: 6,           // drag parameter d2 + d4*0.1
  BH_REPLACE: 7,   // (target - position) * speed
});

/**
 * True when the surface event replaces velocity (DJ/MZ/BH velocity replace).
 * The rail clamp/extra term and drive force run before the event handlers, so
 * JS boundary patches that run after the C substep must not re-add to the
 * replaced velocity.  JM impulse, BS impulse and DF are additive/no-op and stay
 * enabled.
 */
export function surfaceEventReplacesVelocity(kind) {
  return kind === REKART_PHYS_SURFACE_EVENT.DJ_REPLACE ||
    kind === REKART_PHYS_SURFACE_EVENT.MZ ||
    kind === REKART_PHYS_SURFACE_EVENT.BH_REPLACE;
}

/**
 * Surface kind/code consistency table.  This is the JS mirror of
 * the C `rekart_phys_surface_event_expected_code`; it is a data-consistency check,
 * not a second authored-string parser (parseSurfaceEvent remains the only
 * parser).  Returns 0xFFFFFFFF for an unknown kind.
 */
export function surfaceEventExpectedCode(kind) {
  switch (kind) {
    case REKART_PHYS_SURFACE_EVENT.NONE:
      return 0xFFFFFFFF; // any known code
    case REKART_PHYS_SURFACE_EVENT.JM_REPLACE:
    case REKART_PHYS_SURFACE_EVENT.JM_IMPULSE:
      return REKART_PHYS_SURFACE_CODE.JM;
    case REKART_PHYS_SURFACE_EVENT.DJ_REPLACE:
      return REKART_PHYS_SURFACE_CODE.DJ;
    case REKART_PHYS_SURFACE_EVENT.BS_IMPULSE:
      return REKART_PHYS_SURFACE_CODE.BS;
    case REKART_PHYS_SURFACE_EVENT.MZ:
      return REKART_PHYS_SURFACE_CODE.MZ;
    case REKART_PHYS_SURFACE_EVENT.DF:
      return REKART_PHYS_SURFACE_CODE.DF;
    case REKART_PHYS_SURFACE_EVENT.BH_REPLACE:
      return REKART_PHYS_SURFACE_CODE.OTHER;
    default:
      return 0xFFFFFFFF;
  }
}

/**
 * Validate one numeric payload against a sidecar surface code.  Mirrors the C
 * `rekart_phys_surface_event_validate` rules (kind range, finite v, unused slots
 * zero, kind/code compatibility).  Used by the sidecar writer/parser and the
 * Sidecar Node helper; the C validation remains the authoritative runtime gate.
 */
export function surfaceEventPayloadValid(kind, params, surfaceCode) {
  if (!Number.isInteger(kind) ||
      kind < REKART_PHYS_SURFACE_EVENT.NONE ||
      kind > REKART_PHYS_SURFACE_EVENT.BH_REPLACE) {
    return false;
  }
  if (!Number.isInteger(surfaceCode) ||
      surfaceCode < REKART_PHYS_SURFACE_CODE.NONE ||
      surfaceCode > REKART_PHYS_SURFACE_CODE.HW) {
    return false;
  }
  if (!Array.isArray(params) || params.length !== 4 ||
      !params.every((value) => typeof value === "number" &&
        Number.isFinite(value))) {
    return false;
  }
  switch (kind) {
    case REKART_PHYS_SURFACE_EVENT.JM_REPLACE:
    case REKART_PHYS_SURFACE_EVENT.JM_IMPULSE:
      if (params[2] !== 0 || params[3] !== 0) return false;
      break;
    case REKART_PHYS_SURFACE_EVENT.BS_IMPULSE:
    case REKART_PHYS_SURFACE_EVENT.DF:
      if (params[1] !== 0 || params[2] !== 0 || params[3] !== 0) return false;
      break;
    case REKART_PHYS_SURFACE_EVENT.DJ_REPLACE:
      if (params[3] !== 0) return false;
      break;
    case REKART_PHYS_SURFACE_EVENT.NONE:
      if (params[0] !== 0 || params[1] !== 0 ||
          params[2] !== 0 || params[3] !== 0) {
        return false;
      }
      break;
    case REKART_PHYS_SURFACE_EVENT.MZ:
    case REKART_PHYS_SURFACE_EVENT.BH_REPLACE:
      break;
    default:
      return false;
  }
  if (kind === REKART_PHYS_SURFACE_EVENT.NONE) return true;
  return surfaceEventExpectedCode(kind) === surfaceCode;
}

function surfaceDigit(name, index) {
  const code = name.charCodeAt(index);
  return code >= 48 && code <= 57 ? code - 48 : null;
}

function surfaceFixedFloat(name, start) {
  const value = Number(name.slice(start, start + 3));
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse the authored `surface` value into the numeric event payload used by
 * the C substep.  Returns { kind, params: [p0,p1,p2,p3] }.  The layouts are
 * the handler windows: JM 9-char digits at 2/4/6/8;
 * DJ "/"-separated floats after "DJ"; BS 5-char `BSd.d` fixed point at 2/4;
 * MZ/BH fixed 3-char windows at 3/7/11 (and 15 for BH); DF digits at 2/4 with
 * the 0.1 scale.
 *
 * Non-code surfaces (`bcharge`, `slip`, `pit`, ...) and MR return NONE.
 */
export function parseSurfaceEvent(name) {
  const none = { kind: REKART_PHYS_SURFACE_EVENT.NONE, params: [0, 0, 0, 0] };
  if (typeof name !== "string" || name.length < 2) return none;
  const prefix = name.slice(0, 2);

  if (prefix === "JM") {
    if (name.length === 9 && name[3] === "." && name[5] === "/" &&
        name[7] === ".") {
      const d2 = surfaceDigit(name, 2);
      const d4 = surfaceDigit(name, 4);
      const d6 = surfaceDigit(name, 6);
      const d8 = surfaceDigit(name, 8);
      if (d2 === null || d4 === null || d6 === null || d8 === null) {
        return none;
      }
      return {
        kind: REKART_PHYS_SURFACE_EVENT.JM_IMPULSE,
        params: [d2 * 20 + d4 * 2, d6 * 20 + d8 * 2, 0, 0],
      };
    }
    if (name.length >= 5 && name[3] === ".") {
      const d2 = surfaceDigit(name, 2);
      const d4 = surfaceDigit(name, 4);
      if (d2 === null || d4 === null) return none;
      const v0 = d2 * 20 + d4 * 2;
      return {
        kind: REKART_PHYS_SURFACE_EVENT.JM_IMPULSE,
        params: [v0, v0, 0, 0],
      };
    }
    return none;
  }

  if (prefix === "DJ") {
    /* DJ only parses "/"-separated floats.  5-char `DJd.d` is not a valid DJ
       form; the 5-char scalar branch lives under BS. */
    const tokens = name.slice(2).split("/");
    const params = [0, 0, 0, 0];
    for (let i = 0; i < Math.min(3, tokens.length); i += 1) {
      const value = Number(tokens[i]);
      params[i] = Number.isFinite(value) ? value : 0;
    }
    return { kind: REKART_PHYS_SURFACE_EVENT.DJ_REPLACE, params };
  }

  if (prefix === "BS") {
    /* BS format: len == 5, prefix == "BS", str[3] == ".";
       V = (d2 - '0') * 10000 + (d4 - '0') * 1000. */
    if (name.length !== 5 || name[3] !== ".") return none;
    const d2 = surfaceDigit(name, 2);
    const d4 = surfaceDigit(name, 4);
    if (d2 === null || d4 === null) return none;
    return {
      kind: REKART_PHYS_SURFACE_EVENT.BS_IMPULSE,
      params: [d2 * 10000 + d4 * 1000, 0, 0, 0],
    };
  }

  if (prefix === "MZ") {
    if (name.length < 5 || name[4] !== ".") return none;
    const speed = surfaceFixedFloat(name, 3);
    const x = surfaceFixedFloat(name, 7);
    const y = surfaceFixedFloat(name, 11);
    if (speed === null || x === null || y === null) return none;
    // Target vector z stays at 0.
    return { kind: REKART_PHYS_SURFACE_EVENT.MZ, params: [x, y, 0, speed] };
  }

  if (prefix === "DF") {
    if (name.length !== 5 || name[3] !== ".") return none;
    const d2 = surfaceDigit(name, 2);
    const d4 = surfaceDigit(name, 4);
    if (d2 === null || d4 === null) return none;
    return {
      kind: REKART_PHYS_SURFACE_EVENT.DF,
      params: [d2 + d4 * 0.1, 0, 0, 0],
    };
  }

  if (prefix === "BH") {
    if (name.length < 5 || name[3] !== ".") return none;
    const speed = surfaceFixedFloat(name, 3);
    const x = surfaceFixedFloat(name, 7);
    const y = surfaceFixedFloat(name, 11);
    const z = surfaceFixedFloat(name, 15);
    if (speed === null || x === null || y === null || z === null) {
      return none;
    }
    return { kind: REKART_PHYS_SURFACE_EVENT.BH_REPLACE, params: [x, y, z, speed] };
  }

  return none;
}


/**
 * Deterministic rail/drift state step.
 *
 * State-3 exit has NO timer: only rail-element-name loss (`railMissing`, where
 * the current element name no longer contains "rail") or contact with a JM/DJ
 * authored surface (`surfaceCode`) leaves state 3.  `railPresent` must be the
 * authored element name substring, not `rail_surface_id`.  MZ sets only the
 * anim state 16/3000 ms and DF does not end it.
 */
export function rekartPhysStateStep({
  state = REKART_PHYS_STATE.GROUND,
  transitionMs = 0,
  grounded = true,
  drifting = false,
  railPresent = false,
  railDistance = 0,
  railDot = 1,
  gateTimer = 0,
  dtMs = 0,
  surfaceCode = 0,
} = {}) {
  const result = {
    state,
    transitionMs,
    gateTimer,
    gateOk: false,
    gateFlag610: false,
    enteredRail: false,
    exitedRail: false,
  };

  // Losing ground contact enters state 5 (airborne).
  if (!grounded) {
    result.state = REKART_PHYS_STATE.AIR;
    result.transitionMs = 0;
    result.gateTimer = 0;
    return result;
  }

  // 0.1 s transition state; expiry returns to state 1.
  if (state === REKART_PHYS_STATE.TRANSITION) {
    result.transitionMs = transitionMs - Math.max(0, dtMs);
    if (result.transitionMs <= 0) {
      result.state = REKART_PHYS_STATE.GROUND;
      result.transitionMs = 0;
    }
    return result;
  }
  if (state === REKART_PHYS_STATE.AIR) {
    result.state = REKART_PHYS_STATE.GROUND;
  }

  // State 1 -> 2 rail attach on drift/ground contact.
  if (result.state === REKART_PHYS_STATE.GROUND && drifting) {
    result.state = REKART_PHYS_STATE.DRIFT;
    result.enteredRail = true;
    result.gateTimer = 0;
  }
  // State 2 -> 3 on drift release.
  if (result.state === REKART_PHYS_STATE.DRIFT && !drifting) {
    result.state = REKART_PHYS_STATE.EXIT;
    result.exitedRail = true;
  }

  // Rail gate runs only when state is in {2, 3}.
  if (result.state === REKART_PHYS_STATE.DRIFT ||
      result.state === REKART_PHYS_STATE.EXIT) {
    const gate = railGateStep({
      railPresent,
      distance: railDistance,
      dot: railDot,
      timer: gateTimer,
      dt: dtMs > 0 ? dtMs / 1000 : 0,
    });
    result.gateTimer = gate.timer;
    result.gateOk = gate.ok;
    result.gateFlag610 = gate.flag610;
    if (gate.railMissing) {
      result.state = REKART_PHYS_STATE.TRANSITION;
      result.transitionMs = REKART_PHYS_RAIL_TRANSITION_MS;
    }
  }

  // State 3 exits on a JM/DJ contact; MZ and DF do not exit state 3.
  if (result.state === REKART_PHYS_STATE.EXIT && surfaceEndsDrift(surfaceCode)) {
    result.state = REKART_PHYS_STATE.TRANSITION;
    result.transitionMs = REKART_PHYS_RAIL_TRANSITION_MS;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Wall-collision gauge (reservoir -> committed boost gauge payout)
// ---------------------------------------------------------------------------
// Lifecycle:
//   - Wall-hit registration: gated by cooldownMs > 0, speedKmh >= minVelBound,
//     unit != 1.0, armMs == 0 and nowMs > lastMs + cooldownMs; clears lastMs
//     and records armMs = nowMs.
//   - Evaluation: 500 ms after the hit, loss = armSpeedKmh - speedKmh is mapped
//     to rate = pending = 1.01 when loss >= maxVelLoss, or to the ratio
//     (loss - minVelLoss) / (maxVelLoss - minVelLoss) when loss >= minVelLoss
//     (sets lastMs = nowMs, otherwise clears lastMs = 0 to retry).
//   - Payout: pays pending into committed gauge clamped at gaugeUnitValue.  If
//     nowMs >= lastMs + cooldownMs the pending value expires and clears; else
//     if nowMs >= lastMs + 500 it pays pending * unit and clears; else it pays
//     the ramp rate * dt * 2 (pending -= ramp) and clears once drained.
//   - Full-gauge event: a full drift-gauge commit also sets rate = pending =
//     1.01, clears armMs, and sets lastMs = nowMs.
export function wallCollGaugeStep({
  gauge = 0,
  pending = 0,
  rate = 0,
  speedKmh = 0,
  maxVelLoss = 0,
  minVelLoss = 0,
  minVelBound = 0,
  cooldownMs = 0,
  gaugeUnitValue = 1,
  nowMs = 0,
  armMs = 0,
  armSpeedKmh = 0,
  lastMs = 0,
  hit = false,
  gaugeFullEvent = false,
  dtMs = 0,
} = {}) {
  const result = {
    gauge,
    pending,
    rate,
    armMs,
    armSpeedKmh,
    lastMs,
    charged: false,
    paid: 0,
  };
  // Whole wall gauge is gated on cooldownMs > 0.
  if (!(cooldownMs > 0)) return result;
  // Spend unit == 1.0 disables wall gauge payout.
  if (!(gaugeUnitValue > 0) || gaugeUnitValue === 1) return result;
  const dt = dtMs > 0 ? dtMs / 1000 : 0;

  // Evaluation runs before payout and hit registration.
  if (result.armMs === 0) {
    result.armSpeedKmh = speedKmh;
  } else if (result.lastMs === 0 && nowMs >= result.armMs + 500) {
    const loss = result.armSpeedKmh - speedKmh;
    result.armMs = 0;
    if (loss >= maxVelLoss) {
      result.rate = 1.01;
      result.pending = 1.01;
      result.lastMs = nowMs;
      result.charged = true;
    } else if (loss >= minVelLoss) {
      const span = maxVelLoss - minVelLoss;
      const ratio = span > 0 ? (loss - minVelLoss) / span : 0;
      result.rate = ratio;
      result.pending = ratio;
      result.lastMs = nowMs;
      result.charged = true;
    } else {
      result.lastMs = 0;  // retry on the next frame
    }
  }

  // Second writer: a full drift-gauge commit resets pending/rate to 1.01.
  if (gaugeFullEvent) {
    result.armMs = 0;
    result.lastMs = nowMs;
    result.rate = 1.01;
    result.pending = 1.01;
  }

  // Reservoir payout into committed gauge (clamped at gaugeUnitValue).
  if (result.pending > 0) {
    if (nowMs >= result.lastMs + cooldownMs) {
      result.pending = 0;
      result.rate = 0;
    } else if (nowMs >= result.lastMs + 500) {
      result.paid = result.pending * gaugeUnitValue;
      result.pending = 0;
      result.rate = 0;
    } else {
      const ramp = result.rate * dt * 2;
      if (ramp >= result.pending) {
        result.paid = result.pending * gaugeUnitValue;
        result.pending = 0;
        result.rate = 0;
      } else if (ramp > 0) {
        result.paid = ramp * gaugeUnitValue;
        result.pending -= ramp;
      }
    }
    if (result.paid > 0) {
      result.gauge = Math.min(gaugeUnitValue, result.gauge + result.paid);
    }
  }

  // Wall-hit registration (runs last in the update).
  if (hit && speedKmh >= minVelBound && result.armMs === 0 &&
      nowMs > result.lastMs + cooldownMs) {
    result.lastMs = 0;
    result.armMs = nowMs;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Auto-charge step (speed-based passive boost gauge charging)
// ---------------------------------------------------------------------------
// Gates and order:
//   active = false
//   if (trunc(draftTick) == 0) return;
//   cap = max(1.0, DriftMaxGauge);
//   if (cap == 1.0) return;
//   if (!drifting && !grounded) return;
//   if (animStateActive) return;
//   if (chargeSession) return;
//   if (speedKmh < autoChargeLowSpeedKmh) return;
//   active = true
//   charge = chargeBoostBySpeed + (slotState ? chargeBoostBySpeedAdded : 0)
//   delta = dt * charge; if (drifting) delta *= 2.0
//   progress += dt
//   gauge = min(cap, gauge + delta)
//
// Units: `speedKmh` is |velocity|*3.6, compared directly against
// `autoChargeLowSpeedKmh` (default 999999 = disabled).
export const REKART_PHYS_AUTO_CHARGE_LOW_SPEED_KMH = 999999;
export function autoChargeStep({
  draftTick = 0,
  gaugeCap = 0,
  chargeSession = false,
  grounded = false,
  animStateActive = false,
  drifting = false,
  speedKmh = 0,
  autoChargeLowSpeedKmh = REKART_PHYS_AUTO_CHARGE_LOW_SPEED_KMH,
  chargeBoostBySpeed = 0,
  chargeBoostBySpeedAdded = 0,
  slotState = false,
  gauge = 0,
  progress = 0,
  dtMs = 0,
} = {}) {
  const result = { active: false, gauge, progress, charged: 0 };
  // draftTick gate truncates to the integer domain; 0 disables auto-charge.
  const draftTickValue = Math.trunc(Number(draftTick));
  if (!Number.isFinite(draftTickValue) || draftTickValue === 0) return result;
  // cap = max(1.0, DriftMaxGauge); cap == 1.0 means no usable gauge.
  const cap = Math.max(1, Number(gaugeCap) || 0);
  if (cap === 1) return result;
  // Require drift/rail state or wheel-scan grounded.
  if (!drifting && !grounded) return result;
  // Animation/action state must be idle.
  if (animStateActive) return result;
  // Drift charge session must be closed.
  if (chargeSession) return result;
  // Speed threshold check in km/h.
  if (!(Number(speedKmh) >= Number(autoChargeLowSpeedKmh))) return result;

  result.active = true;
  let charge = Number(chargeBoostBySpeed) || 0;
  if (slotState) charge += Number(chargeBoostBySpeedAdded) || 0;
  const dt = Math.max(0, Number(dtMs) || 0) / 1000;
  let delta = dt * charge;
  if (drifting) delta *= 2;
  // Accumulate diagnostic charge progress duration.
  result.progress = progress + dt;
  const next = gauge + delta;
  result.gauge = next >= cap ? cap : next;
  result.charged = delta;
  return result;
}

