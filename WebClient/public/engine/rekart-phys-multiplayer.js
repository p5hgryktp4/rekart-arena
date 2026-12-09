/*
 * REKART_PHYS pure multiplayer & course-centerline helpers (ABI 7).
 *
 * Delegates all physics/ranking math directly to the compiled `rekart_phys.wasm`
 * exports (`rekart_phys_mp_*`, `rekart_phys_drag_scale_from_delta`,
 * `rekart_phys_steer_exponent_scale_from_delta`) via `mpExports()`.
 * Zero Three.js, zero DOM, zero `window`.
 */
import { isSingleLapFinishGateCourse } from "./rekart-phys-course-actions.js";

const SCRATCH_L = 0;
const SCRATCH_P = 30;
const SCRATCH_K = 58;
const SCRATCH_O = 66;
const DRAFT_PEER_BASE = 6;
const DRAFT_PEER_STRIDE = 7;
const DRAFT_OUT_BASE = 64;
const RANK_ENTRY_STRIDE = 6;
const RANK_OUT_BASE = 64;
const MAX_RACERS = 8;

function scratchViews(mp) {
  if (!mp || !mp.memory || !mp.memory.buffer) return null;
  const words = mp.scratchCapacity >>> 2;
  return {
    f32: new Float32Array(mp.memory.buffer, mp.scratchPtr, words),
    u32: new Uint32Array(mp.memory.buffer, mp.scratchPtr, words),
    i32: new Int32Array(mp.memory.buffer, mp.scratchPtr, words),
  };
}

/**
 * Build row-major 3x3 body-to-world rotation matrix [right, -forward, up]
 * matching REKART_PHYS's native layout.
 */
export function rotMatrixFromSnapshot(snap) {
  const r = (snap && snap.right) || [1, 0, 0];
  const f = (snap && snap.forward) || [0, 1, 0];
  const u = (snap && snap.up) || [0, 0, 1];
  return [
    r[0], -f[0], u[0],
    r[1], -f[1], u[1],
    r[2], -f[2], u[2],
  ];
}

/**
 * Compute staggered start-grid pose for racer slot (0..7).
 * When `slot > 0` and `options.raycastDown` is supplied, casts from
 * `[x, y, z + 10.0]` along `[0, 0, -1]` (length `110.0`) and snaps to hit point.
 */
export function computeStartGridPose(mp, baseStartPose, slot, options = null) {
  if (!baseStartPose || !Array.isArray(baseStartPose.position)) return null;
  const slotIdx = slot >>> 0;
  const lat = mp && typeof mp.startGridLateral === "function"
    ? Number(mp.startGridLateral(slotIdx)) || 0
    : 0;
  const right = Array.isArray(baseStartPose.right) ? baseStartPose.right : [1, 0, 0];
  let position = [
    Math.fround(baseStartPose.position[0] + Math.fround(right[0] * lat)),
    Math.fround(baseStartPose.position[1] + Math.fround(right[1] * lat)),
    Math.fround(baseStartPose.position[2] + Math.fround(right[2] * lat)),
  ];
  if (slotIdx > 0 && options && typeof options.raycastDown === "function") {
    const hit = options.raycastDown(
      [position[0], position[1], Math.fround(position[2] + 10.0)],
      [0, 0, -1],
      110.0,
    );
    if (hit && hit.hit === true && Array.isArray(hit.point) && hit.point.length >= 3 &&
        Number.isFinite(hit.point[0]) && Number.isFinite(hit.point[1]) && Number.isFinite(hit.point[2])) {
      position = [
        Math.fround(hit.point[0]),
        Math.fround(hit.point[1]),
        Math.fround(hit.point[2]),
      ];
    }
  }
  return {
    ...baseStartPose,
    position,
    orientation: Array.isArray(baseStartPose.orientation) ? baseStartPose.orientation.slice() : [1, 0, 0, 0],
    right: right.slice(),
    up: Array.isArray(baseStartPose.up) ? baseStartPose.up.slice() : [0, 0, 1],
    forward: Array.isArray(baseStartPose.forward) ? baseStartPose.forward.slice() : [0, 1, 0],
    ...(Array.isArray(baseStartPose.bodyToWorld) ? { bodyToWorld: baseStartPose.bodyToWorld.slice() } : {}),
    ...(Array.isArray(baseStartPose.velocity) ? { velocity: baseStartPose.velocity.slice() } : {}),
  };
}

/**
 * Execute native kart-kart collision check & impulse
 * solver for one `(local, peer)` pair in WASM scratch memory.
 */
export function stepKartPairCollision(mp, local, peer, params = {}) {
  const views = scratchViews(mp);
  if (!views || typeof mp.kartCollide !== "function") {
    return { collided: false, overlapLatchNext: 0, dv: [0, 0, 0], dw: [0, 0, 0], hitIntensity: 0, hitSoundFlag: 0 };
  }
  const { f32, u32 } = views;
  u32.fill(0, 0, 96);

  const lPos = local.pos || [0, 0, 0];
  const lRot = local.rot || [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const lVel = local.vel || [0, 0, 0];
  const lAng = local.angvel || [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    f32[SCRATCH_L + i] = lPos[i];
    f32[SCRATCH_L + 12 + i] = lVel[i];
    f32[SCRATCH_L + 15 + i] = lAng[i];
  }
  for (let i = 0; i < 9; i += 1) f32[SCRATCH_L + 3 + i] = lRot[i];
  const lMass = local.mass > 0 ? local.mass : 100.0;
  f32[SCRATCH_L + 18] = lMass;
  f32[SCRATCH_L + 19] = local.invMass > 0 ? local.invMass : 1.0 / lMass;
  f32[SCRATCH_L + 20] = local.scaleX > 0 ? local.scaleX : 0.754264;
  f32[SCRATCH_L + 21] = local.scaleY > 0 ? local.scaleY : 1.095991;
  f32[SCRATCH_L + 22] = local.f218 > 0 ? local.f218 : 1.0;
  f32[SCRATCH_L + 23] = local.f21c > 0 ? local.f21c : 1.0;
  f32[SCRATCH_L + 24] = local.antiCollideBalance > 0 ? local.antiCollideBalance : 1.0;
  f32[SCRATCH_L + 25] = local.chargeAntiCollideBalance > 0 ? local.chargeAntiCollideBalance : 1.0;
  u32[SCRATCH_L + 26] = local.collidable !== undefined ? (local.collidable ? 1 : 0) : 1;
  u32[SCRATCH_L + 27] = (local.team || 0) >>> 0;
  u32[SCRATCH_L + 28] = local.active !== undefined ? (local.active ? 1 : 0) : 1;
  /* ChargerSystem active flag (distinct from V1 Exceed active). */
  u32[SCRATCH_L + 29] = local.chargerActive ? 1 : 0;

  const pPos = peer.pos || [0, 0, 0];
  const pRot = peer.rot || [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const pVel = peer.vel || [0, 0, 0];
  const pAng = peer.angvel || [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    f32[SCRATCH_P + i] = pPos[i];
    f32[SCRATCH_P + 12 + i] = pVel[i];
    f32[SCRATCH_P + 15 + i] = pAng[i];
  }
  for (let i = 0; i < 9; i += 1) f32[SCRATCH_P + 3 + i] = pRot[i];
  f32[SCRATCH_P + 18] = peer.mass > 0 ? peer.mass : 100.0;
  f32[SCRATCH_P + 19] = peer.halfX > 0 ? peer.halfX : 0.754264;
  f32[SCRATCH_P + 20] = peer.halfY > 0 ? peer.halfY : 1.095991;
  f32[SCRATCH_P + 21] = peer.f218 > 0 ? peer.f218 : 1.0;
  f32[SCRATCH_P + 22] = peer.f21c > 0 ? peer.f21c : 1.0;
  u32[SCRATCH_P + 23] = peer.collidable !== undefined ? (peer.collidable ? 1 : 0) : 1;
  u32[SCRATCH_P + 24] = peer.active !== undefined ? (peer.active ? 1 : 0) : 1;
  u32[SCRATCH_P + 25] = (peer.team || 0) >>> 0;
  u32[SCRATCH_P + 26] = (peer.pingTier || 0) >>> 0;
  f32[SCRATCH_P + 27] = Number.isFinite(peer.pingMs) ? peer.pingMs : 0;

  u32[SCRATCH_K + 0] = params.noCollideMode ? 1 : 0;
  u32[SCRATCH_K + 1] = params.peerIsAi ? 1 : 0;
  u32[SCRATCH_K + 2] = params.overlapLatchPrev ? 1 : 0;
  u32[SCRATCH_K + 3] = params.checkClientFramerate ? 1 : 0;
  u32[SCRATCH_K + 4] = params.fpsTick60 ? 1 : 0;
  f32[SCRATCH_K + 5] = Number.isFinite(params.gFps) && params.gFps > 0 ? params.gFps : 60.0;
  u32[SCRATCH_K + 6] = params.disablePingScale !== undefined ? (params.disablePingScale ? 1 : 0) : 1;
  f32[SCRATCH_K + 7] = Number.isFinite(params.prevHitIntensity) ? params.prevHitIntensity : 0.0;

  const ret = mp.kartCollide() >>> 0;
  return {
    collided: ret !== 0,
    overlapLatchNext: u32[SCRATCH_O + 1] >>> 0,
    enemyCrashEvent: u32[SCRATCH_O + 2] >>> 0,
    hitSoundFlag: u32[SCRATCH_O + 3] >>> 0,
    hitIntensity: f32[SCRATCH_O + 4],
    dv: [f32[SCRATCH_O + 5], f32[SCRATCH_O + 6], f32[SCRATCH_O + 7]],
    dw: [f32[SCRATCH_O + 8], f32[SCRATCH_O + 9], f32[SCRATCH_O + 10]],
    velAfter: [f32[SCRATCH_O + 11], f32[SCRATCH_O + 12], f32[SCRATCH_O + 13]],
    angvelAfter: [f32[SCRATCH_O + 14], f32[SCRATCH_O + 15], f32[SCRATCH_O + 16]],
  };
}

export function resetDraftState(mp) {
  if (mp && typeof mp.draftReset === "function") mp.draftReset();
}

/**
 * Step native slipstream Draft state machine
 * inside the caller's WASM instance (so trails stay per-racer isolated).
 */
export function stepDraftState(mp, local, peers, nowMs, config = null) {
  const views = scratchViews(mp);
  if (!views || typeof mp.draftStep !== "function") {
    return {
      active: false,
      draftActive: false,
      chargingVisual: false,
      hitThisFrame: false,
      chargeStartMs: 0,
      draftStartMs: 0,
      cooldownStartMs: 0,
      cooldownArmed: false,
    };
  }
  const { f32, u32, i32 } = views;
  const count = Math.min(MAX_RACERS, Array.isArray(peers) ? peers.length : 0);
  const useEx = Boolean(config && typeof mp.draftStepEx === "function");
  u32.fill(0, 0, useEx ? 78 : DRAFT_OUT_BASE + 8);
  const pos = local.pos || [0, 0, 0];
  f32[0] = pos[0];
  f32[1] = pos[1];
  f32[2] = pos[2];
  f32[3] = Number.isFinite(local.speedKmh) ? local.speedKmh : 0;
  u32[4] = local.isReset ? 1 : 0;
  /* Absent draftTickMs defaults to 0 (no draft), not 2000. */
  i32[5] = Number.isFinite(local.draftTickMs) ? Math.trunc(local.draftTickMs) : 0;

  for (let i = 0; i < count; i += 1) {
    const p = peers[i];
    const base = DRAFT_PEER_BASE + i * DRAFT_PEER_STRIDE;
    const pPos = (p && p.pos) || [0, 0, 0];
    const pFwd = (p && p.forward) || [0, 1, 0];
    f32[base + 0] = pPos[0];
    f32[base + 1] = pPos[1];
    f32[base + 2] = pPos[2];
    f32[base + 3] = pFwd[0];
    f32[base + 4] = pFwd[1];
    f32[base + 5] = pFwd[2];
    u32[base + 6] = p && p.interactable ? 1 : 0;
  }

  let ret;
  if (useEx) {
    const cfgBase = 72;
    f32[cfgBase + 0] = Number.isFinite(config.area) ? config.area : 6.0;
    u32[cfgBase + 1] = Number.isInteger(config.maxPoints) ? (config.maxPoints >>> 0) : 5;
    u32[cfgBase + 2] = Number.isFinite(config.slipstreamMs) ? (Math.max(0, Math.floor(config.slipstreamMs)) >>> 0) : 2500;
    f32[cfgBase + 3] = Number.isFinite(config.lowSpeedKmh) ? config.lowSpeedKmh : 100.0;
    u32[cfgBase + 4] = Number.isFinite(config.gapMs) ? (Math.max(0, Math.floor(config.gapMs)) >>> 0) : 3000;
    u32[cfgBase + 5] = config.strictNativeClock ? 1 : 0;
    ret = mp.draftStepEx(count >>> 0, (Math.max(0, Math.floor(nowMs)) >>> 0));
  } else {
    ret = mp.draftStep(count >>> 0, (Math.max(0, Math.floor(nowMs)) >>> 0));
  }
  return {
    active: (ret >>> 0) !== 0,
    draftActive: u32[DRAFT_OUT_BASE + 0] !== 0,
    chargingVisual: u32[DRAFT_OUT_BASE + 1] !== 0,
    hitThisFrame: u32[DRAFT_OUT_BASE + 2] !== 0,
    chargeStartMs: u32[DRAFT_OUT_BASE + 3] >>> 0,
    draftStartMs: u32[DRAFT_OUT_BASE + 4] >>> 0,
    cooldownStartMs: u32[DRAFT_OUT_BASE + 5] >>> 0,
    cooldownArmed: u32[DRAFT_OUT_BASE + 6] !== 0,
  };
}

/**
 * Compute Variant-1 multiplayer rubber-banding scales
 * (`dragScale`, `steerExponentScale`) and
 * ChargerSystem duration scale from behind-leader meters.
 */
export function computeRubberBandingScales(mp, deltaMeters, options = null) {
  const prevFc8 = options && Number.isFinite(options.prevChargerDurationScale) && options.prevChargerDurationScale > 0
    ? options.prevChargerDurationScale
    : 1.0;
  const isLeader = Boolean(options && options.isLeader);
  const variant = options && Number.isInteger(options.variant) ? (options.variant >>> 0) : 1;
  if (!mp || typeof mp.dragScaleFromDelta !== "function" || typeof mp.steerScaleFromDelta !== "function") {
    return { dragScale: 1.0, steerExponentScale: 1.0, chargerDurationScale: prevFc8 };
  }
  const d = Number.isFinite(deltaMeters) && deltaMeters > 0 ? deltaMeters : 0.0;
  const dragScale = Number(mp.dragScaleFromDelta(d, variant));
  const steerExponentScale = Number(mp.steerScaleFromDelta(d));
  let chargerDurationScale = prevFc8;
  if (!isLeader && typeof mp.chargerDurationScaleFromDelta === "function") {
    const rawFc8 = Number(mp.chargerDurationScaleFromDelta(d, prevFc8));
    if (Number.isFinite(rawFc8) && rawFc8 > 0) chargerDurationScale = rawFc8;
  }
  return {
    dragScale: Number.isFinite(dragScale) ? dragScale : 1.0,
    steerExponentScale: Number.isFinite(steerExponentScale) ? steerExponentScale : 1.0,
    chargerDurationScale,
  };
}

/**
 * Rank up to 8 racers using native `rekart_phys_mp_rank_sort_scratch`.
 * Returns an array of 1-based ranks aligned with `entries` indices.
 */
export function sortRaceRankings(mp, entries) {
  const count = Math.min(MAX_RACERS, Array.isArray(entries) ? entries.length : 0);
  if (!count) return [];
  const views = scratchViews(mp);
  if (!views || typeof mp.rankSort !== "function") {
    return entries.map((_, i) => i + 1);
  }
  const { f32, u32, i32 } = views;
  u32.fill(0, 0, RANK_OUT_BASE + MAX_RACERS);
  for (let i = 0; i < count; i += 1) {
    const e = entries[i];
    const base = i * RANK_ENTRY_STRIDE;
    i32[base + 0] = Math.trunc(e.slotId || 0);
    u32[base + 1] = Math.max(0, Math.floor(e.finishTimeMs || 0)) >>> 0;
    i32[base + 2] = Math.trunc(e.passCount || 0);
    u32[base + 3] = Math.max(0, Math.floor(e.sectionIndex || 0)) >>> 0;
    f32[base + 4] = Number.isFinite(e.segProgress) ? e.segProgress : 0.0;
    u32[base + 5] = 0;
  }
  const sorted = mp.rankSort(count >>> 0) >>> 0;
  if (sorted !== count) return entries.map((_, i) => i + 1);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = (u32[RANK_OUT_BASE + i] >>> 0) + 1;
  }
  return out;
}

/**
 * Walk official `.1s` world graph along its primary `next[0]` chain to produce
 * an ordered centerline polyline with cumulative arc length `arcM`.
 */
export function extractCourseCenterline(worldGraph) {
  const elements = worldGraph && Array.isArray(worldGraph.elements)
    ? worldGraph.elements
    : null;
  if (!elements || elements.length === 0) return null;

  const startId = Number.isInteger(worldGraph.startElementId) &&
    worldGraph.startElementId >= 0 &&
    worldGraph.startElementId < elements.length
    ? worldGraph.startElementId
    : 0;
  const finishId = Number.isInteger(worldGraph.finishElementId) &&
    worldGraph.finishElementId >= 0 &&
    worldGraph.finishElementId < elements.length
    ? worldGraph.finishElementId
    : -1;

  const singleLapOpen = isSingleLapFinishGateCourse(worldGraph);

  const order = [];
  const visited = new Set();
  let cur = startId;
  while (Number.isInteger(cur) && cur >= 0 && cur < elements.length && !visited.has(cur)) {
    visited.add(cur);
    order.push(cur);
    const el = elements[cur];
    if (singleLapOpen && el && el.finishGate === true) break;
    const nextList = el && Array.isArray(el.next) ? el.next : [];
    const nxt = nextList.find((id) => Number.isInteger(id) && id >= 0 && id < elements.length && !visited.has(id));
    cur = nxt !== undefined ? nxt : -1;
  }
  if (!singleLapOpen && order.length < elements.length * 0.5) {
    for (let i = 0; i < elements.length; i += 1) {
      if (!visited.has(i)) order.push(i);
    }
  }

  const points = [];
  const elementRankById = new Int32Array(elements.length).fill(-1);
  let totalArc = 0;
  const MAX_OPEN_FINISH_TAIL_M = 20.0;
  for (let r = 0; r < order.length; r += 1) {
    const elIdx = order[r];
    elementRankById[elIdx] = r;
    const el = elements[elIdx];
    const path = el && Array.isArray(el.path) ? el.path : [];
    const trimFinishTail = singleLapOpen && el && el.finishGate === true;
    let finishTailArc = 0;
    for (let k = 0; k < path.length; k += 1) {
      const pt = path[k];
      if (!Array.isArray(pt) || pt.length < 9) continue;
      const pos = [pt[0], pt[1], pt[2]];
      const prev = points.length > 0 ? points[points.length - 1] : null;
      let d = 0;
      if (prev) {
        d = Math.hypot(pos[0] - prev.pos[0], pos[1] - prev.pos[1], pos[2] - prev.pos[2]);
        if (d < 0.25 && k + 1 < path.length) continue;
      }
      if (trimFinishTail && k > 0 && finishTailArc + d > MAX_OPEN_FINISH_TAIL_M) {
        const remain = Math.max(0, MAX_OPEN_FINISH_TAIL_M - finishTailArc);
        const frac = d > 1e-6 ? remain / d : 0;
        const p0 = prev ? prev.pos : pos;
        totalArc += remain;
        points.push({
          pos: [
            p0[0] + (pos[0] - p0[0]) * frac,
            p0[1] + (pos[1] - p0[1]) * frac,
            p0[2] + (pos[2] - p0[2]) * frac,
          ],
          tan: [pt[3], pt[4], pt[5]],
          up: [pt[6], pt[7], pt[8]],
          elementId: elIdx,
          sectionIndex: r,
          arcM: totalArc,
        });
        break;
      }
      if (trimFinishTail && k > 0) finishTailArc += d;
      totalArc += d;
      points.push({
        pos,
        tan: [pt[3], pt[4], pt[5]],
        up: [pt[6], pt[7], pt[8]],
        elementId: elIdx,
        sectionIndex: r,
        arcM: totalArc,
      });
    }
  }
  if (points.length < 2) return null;

  const first = points[0];
  const last = points[points.length - 1];
  const closeDist = Math.hypot(
    first.pos[0] - last.pos[0],
    first.pos[1] - last.pos[1],
    first.pos[2] - last.pos[2],
  );
  const finishEl = finishId >= 0 ? elements[finishId] : null;
  const finishLoops = !!(finishEl && Array.isArray(finishEl.next) && finishEl.next.includes(startId));
  const closed = singleLapOpen ? false : (finishLoops || closeDist < 35.0);
  const lapLengthM = closed ? totalArc + closeDist : totalArc;

  return {
    points,
    count: points.length,
    lapLengthM: lapLengthM > 1e-3 ? lapLengthM : 1.0,
    closed,
    elementRankById,
  };
}

/**
 * Project a world position onto the ordered course centerline.
 */
export function projectOntoCourse(centerline, pos, hintIdx = -1) {
  if (!centerline || !centerline.points || centerline.count < 2 || !Array.isArray(pos)) {
    return null;
  }
  const { points, count, closed, lapLengthM } = centerline;
  const segCount = closed ? count : count - 1;
  const px = pos[0];
  const py = pos[1];
  const pz = pos[2];

  const evalRange = (indices) => {
    let bestD2 = Infinity;
    let bestIdx = 0;
    let bestT = 0;
    for (let k = 0; k < indices.length; k += 1) {
      const i = indices[k];
      const a = points[i].pos;
      const b = points[(i + 1) % count].pos;
      const abx = b[0] - a[0];
      const aby = b[1] - a[1];
      const abz = b[2] - a[2];
      const ab2 = abx * abx + aby * aby + abz * abz;
      const t = ab2 > 1e-8
        ? Math.max(0, Math.min(1, ((px - a[0]) * abx + (py - a[1]) * aby + (pz - a[2]) * abz) / ab2))
        : 0;
      const cx = a[0] + abx * t - px;
      const cy = a[1] + aby * t - py;
      const cz = a[2] + abz * t - pz;
      const d2 = cx * cx + cy * cy + cz * cz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = i;
        bestT = t;
      }
    }
    return { bestD2, bestIdx, bestT };
  };

  let res = null;
  if (Number.isInteger(hintIdx) && hintIdx >= 0 && hintIdx < segCount) {
    const localIndices = [];
    for (let off = -10; off <= 24; off += 1) {
      const idx = closed
        ? ((hintIdx + off) % segCount + segCount) % segCount
        : Math.max(0, Math.min(segCount - 1, hintIdx + off));
      localIndices.push(idx);
    }
    res = evalRange(localIndices);
    if (res.bestD2 > 25.0 * 25.0) {
      res = null;
    }
  }
  if (!res) {
    const allIndices = new Array(segCount);
    for (let i = 0; i < segCount; i += 1) allIndices[i] = i;
    res = evalRange(allIndices);
  }

  const p0 = points[res.bestIdx];
  const p1 = points[(res.bestIdx + 1) % count];
  const segLen = res.bestIdx + 1 < count
    ? (p1.arcM - p0.arcM)
    : Math.max(0, lapLengthM - p0.arcM);
  const lapArcM = p0.arcM + segLen * res.bestT;
  return {
    nearestIdx: res.bestIdx,
    elementId: p0.elementId,
    sectionIndex: p0.sectionIndex,
    segProgress: res.bestT,
    lapArcM,
    distSq: res.bestD2,
  };
}

export function totalRaceArcM(lap, lapArcM, lapLengthM) {
  const lapIdx = Math.max(0, (Number(lap) || 1) - 1);
  return lapIdx * (lapLengthM > 0 ? lapLengthM : 1) + (Number(lapArcM) || 0);
}
