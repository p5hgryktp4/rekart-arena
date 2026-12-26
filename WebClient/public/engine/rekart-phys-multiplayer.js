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
const DRAFT_SLOT_FLAG_WORD = 78;
const DRAFT_SLOT_IDS_BASE = 79;
const DRAFT_TRAIL_OUT_BASE = 96;
const DRAFT_TRAIL_OUT_STRIDE = 16;
const DRAFT_TRAIL_OUT_MAX_POINTS = 5;
const MAX_RACERS = 8;
const DRAFT_SCRATCH_WORDS = DRAFT_TRAIL_OUT_BASE + MAX_RACERS * DRAFT_TRAIL_OUT_STRIDE;
const RANK_ENTRY_STRIDE = 6;
const RANK_OUT_BASE = 64;

/*
 * Legacy-client `ApplySpec` static Draft defaults
 * (race-mechanics spec §1.1): area=6.0f, point=5, slipStream=2500,
 * slipStreamLow=100.0f, draftGap=3000.  The XML fallbacks in the
 * speed-modes spec §6 (5.0/5/2000/50/1000) apply only when the
 * debug XML exists and omits a field; no official kart runtime in this repo
 * carries those XML values, so production passes the specified static
 * defaults explicitly.
 */
/* Caller boost_flags_present bit (`RESERVED_FLAG_1`) enabling `DRAFT` slot. */
export const REKART_PHYS_BOOST_FLAG_DRAFT = 0x00000080;

export const DRAFT_STATIC_CONFIG = Object.freeze({
  area: 6.0,
  maxPoints: 5,
  slipstreamMs: 2500,
  lowSpeedKmh: 100.0,
  gapMs: 3000,
  strictNativeClock: true,
});

/**
 * Read pre-collision step speed in km/h (`backend.speedKmh()` from
 * `rekart_phys_step_speed_kmh`, which `rekart_phys_step_apply_kart_impulse`
 * leaves at its pre-impulse step value), with IEEE-754 float32 snapshot
 * fallback for test doubles without WASM step exports.
 */
export function resolvePreCollisionSpeedKmh(backend, snapshot) {
  if (backend && typeof backend.speedKmh === "function") {
    const live = backend.speedKmh();
    if (typeof live === "number" && Number.isFinite(live)) return live;
  }
  if (snapshot && Array.isArray(snapshot.velocity) && snapshot.velocity.length >= 3) {
    const vx = Math.fround(Number(snapshot.velocity[0]) || 0);
    const vy = Math.fround(Number(snapshot.velocity[1]) || 0);
    const vz = Math.fround(Number(snapshot.velocity[2]) || 0);
    const len2 = Math.fround(
      Math.fround(Math.fround(vx * vx) + Math.fround(vy * vy)) +
      Math.fround(vz * vz),
    );
    return Math.fround(Math.fround(Math.sqrt(len2)) * Math.fround(3.6));
  }
  return Math.fround(Math.fround(Number(snapshot && snapshot.speed) || 0) * Math.fround(3.6));
}

/*
 * Native draft step entry receives the stage absolute time (`timeGetTime`-based,
 * e.g. the stage `Update(timeMs)` callback; race-mechanics spec §1.4). The
 * legacy player-kart constructor leaves the draft clock field at 0, so the
 * literal native check `now_ms >= 0 + gap_ms` passes at race start because
 * `now_ms` is a large nonzero absolute value.  Web's deterministic frame-summed
 * clock starts at 0; adding this origin (not a native-client physics constant —
 * any origin > max gap with no u32 wrap preserves every comparison) keeps the
 * native literal check exact without the old `cooldown_armed` bypass and
 * avoids a false 3 s lockout at race start.
 */
export const DRAFT_NATIVE_CLOCK_ORIGIN_MS = 0x40000000;

/** Deterministic Draft `nowMs`: frame-summed stage clock with nonzero origin. */
export function draftNativeClockMs(stepSumMs) {
  const elapsed = Math.max(0, Math.floor(Number(stepSumMs) || 0));
  return ((DRAFT_NATIVE_CLOCK_ORIGIN_MS + elapsed) >>> 0);
}

/**
 * Session-local native-style Draft clock.  `reset()` restores the nonzero
 * origin (so a fresh race under strict_native_clock never starts at t=0);
 * `advance(wholeMs)` mirrors one deterministic stage step.
 */
export function createDraftClock() {
  let nowMs = DRAFT_NATIVE_CLOCK_ORIGIN_MS >>> 0;
  return {
    reset() {
      nowMs = DRAFT_NATIVE_CLOCK_ORIGIN_MS >>> 0;
      return nowMs;
    },
    now() {
      return nowMs;
    },
    advance(wholeMs) {
      const stepMs = Math.max(0, Math.floor(Number(wholeMs) || 0));
      nowMs = (nowMs + stepMs) >>> 0;
      return nowMs;
    },
  };
}

/**
 * Compute normalized `[0, 1]` slipstream charge progress (`draftChargeFrac`)
 * in the native-origin Draft clock domain (`createDraftClock().now()`).
 *
 * `stepDraftState` records `chargeStartMs` in the unsigned 32-bit Draft clock
 * domain (`>= 0x40000000`), so callers MUST pass `nowDraftMs` from the same
 * `createDraftClock` (never `snapshot.raceTimeMs`, which starts at `0`).
 *
 * Cross-stack 0-ULP contract (C Draft core / Web `vs_ai` / Arena `sampler.mjs` /
 * GPU RL `rk_gpu_mp_draft_step_room`):
 *   - Ramps `0.0 -> 1.0` in IEEE-754 float32 while `chargingVisual` is true
 *     (`chargeStartMs !== 0`), including `1.0` on the single activation
 *     transition frame (`now > chargeStartMs + slipstreamMs`, where
 *     `active === true`, `draftActive === false`, and `chargeStartMs` is still
 *     nonzero).
 *   - Returns `0.0` across all subsequent sustained active boost frames
 *     (`draftActive === true`), expiry, and cooldown frames where the C state
 *     machine clears `chargeStartMs = 0`.
 */
export function computeDraftChargeFrac(
  draft,
  nowDraftMs,
  slipstreamMs = DRAFT_STATIC_CONFIG.slipstreamMs,
) {
  if (!draft) return 0.0;
  const chargeStartMs = Number(draft.chargeStartMs) >>> 0;
  const nowU32 = Number(nowDraftMs) >>> 0;
  const denom = Number(slipstreamMs);
  if (
    !draft.chargingVisual ||
    chargeStartMs === 0 ||
    !(denom > 0) ||
    nowU32 < chargeStartMs
  ) {
    return 0.0;
  }
  return Math.fround(Math.min(1.0, Math.max(0.0, (nowU32 - chargeStartMs) / denom)));
}

/**
 * Legacy-client control-lock predicate (`IsActive` on the control-lock field;
 * race-mechanics spec §1.3).  JS-visible proven sources:
 *   - `warpSequencer.snapshot().flag1C0` (native setter during warpnext
 *     phases 1..3, released at 3000 ms; warpnext closure spec §0);
 *   - core-owned `press100` lock: `snapshot.pressLock` reads
 *     `rekart_phys_step_press_lock()` (native press-lock field), set by the
 *     same press100 writer as the core press control-lock term in `step_core.c`
 *     (state map §press/press100).  Partial/blocked residual: the extra
 *     control-lock gate != 0 at timer expiry can keep the press control-lock
 *     term while clearing the press-lock field, and that internal term itself
 *     is not exposed to JS;
 *   - raceover global control lock (native setter during raceover,
 *     `state.raceoverControlsLocked` from `raceoverStep`; race-mechanics
 *     spec §3.3).
 * Other native writers (item stun, pre-GO reset) are not exposed to this
 * helper; remote peers do not receive a source control-lock wire field
 * (blocked, see X-119-C report).
 */
export function isControlLocked1C0({
  warpSequencer = null,
  raceoverLocked = false,
  snapshot = null,
} = {}) {
  if (warpSequencer && typeof warpSequencer.snapshot === "function") {
    const warp = warpSequencer.snapshot();
    if (warp && warp.flag1C0 === true) return true;
  }
  if (raceoverLocked === true) return true;
  if (snapshot && snapshot.pressLock === true) return true;
  return false;
}

function scratchViews(mp) {
  if (!mp || !mp.memory || !mp.memory.buffer) return null;
  /* `rekart_phys_mp_scratch_capacity()` reports 32-bit words (512), not bytes. */
  const words = mp.scratchCapacity >>> 0;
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
  let didRaycastSnap = false;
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
      didRaycastSnap = true;
    }
  }
  const out = {
    ...baseStartPose,
    position,
    orientation: Array.isArray(baseStartPose.orientation) ? baseStartPose.orientation.slice() : [1, 0, 0, 0],
    right: right.slice(),
    up: Array.isArray(baseStartPose.up) ? baseStartPose.up.slice() : [0, 0, 1],
    forward: Array.isArray(baseStartPose.forward) ? baseStartPose.forward.slice() : [0, 1, 0],
    ...(Array.isArray(baseStartPose.bodyToWorld) ? { bodyToWorld: baseStartPose.bodyToWorld.slice() } : {}),
    ...(Array.isArray(baseStartPose.velocity) ? { velocity: baseStartPose.velocity.slice() } : {}),
  };
  if (!didRaycastSnap && baseStartPose.groundSnapCoursePlane === true) {
    Object.defineProperty(out, "groundSnapCoursePlane", {
      value: true,
      enumerable: false,
    });
  }
  return out;
}

/**
 * Execute native kart-kart collision check & impulse
 * solver for one `(local, peer)` pair in WASM scratch memory.
 */
export function stepKartPairCollision(mp, local, peer, params = {}) {
  const views = scratchViews(mp);
  if (!views || typeof mp.kartCollide !== "function") {
    return {
      collided: false,
      overlapLatchNext: params.overlapLatchPrev ? 1 : 0,
      enemyCrashEvent: 0,
      hitSoundFlag: 0,
      hitIntensity: 0,
      dv: [0, 0, 0],
      dw: [0, 0, 0],
      velAfter: [0, 0, 0],
      angvelAfter: [0, 0, 0],
      aiKnockDir: [0, 0, 0],
      aiKnockSpeed: 0,
    };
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

  const checkClientFramerate = params.checkClientFramerate ? 1 : 0;
  let gFps = 0;
  let fpsTick60 = 0;
  if (checkClientFramerate) {
    /* Native uses an explicit host frame-rate window count and a per-frame
     * 60 Hz tick flag.  Never invent 60 fps when either input is missing. */
    if (!Number.isInteger(params.gFps) || params.gFps < 0 || params.gFps > 0xFFFFFFFF) {
      throw new RangeError(
        "stepKartPairCollision: checkClientFramerate requires explicit integer gFps in [0, 2^32)",
      );
    }
    if (!(params.fpsTick60 === true || params.fpsTick60 === false ||
          params.fpsTick60 === 0 || params.fpsTick60 === 1)) {
      throw new RangeError(
        "stepKartPairCollision: checkClientFramerate requires explicit fpsTick60",
      );
    }
    gFps = params.gFps;
    fpsTick60 = params.fpsTick60 ? 1 : 0;
  }
  u32[SCRATCH_K + 0] = params.noCollideMode ? 1 : 0;
  u32[SCRATCH_K + 1] = params.peerIsAi ? 1 : 0;
  u32[SCRATCH_K + 2] = params.overlapLatchPrev ? 1 : 0;
  u32[SCRATCH_K + 3] = checkClientFramerate;
  u32[SCRATCH_K + 4] = fpsTick60;
  f32[SCRATCH_K + 5] = Math.fround(gFps);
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
    /* Scratch out words 26..28 / 29: AI knock dir & speed. */
    aiKnockDir: [f32[SCRATCH_O + 26], f32[SCRATCH_O + 27], f32[SCRATCH_O + 28]],
    aiKnockSpeed: f32[SCRATCH_O + 29],
  };
}

function copyCollideVec3(v) {
  if (!Array.isArray(v) || v.length < 3) return [0, 0, 0];
  return [
    Number.isFinite(v[0]) ? v[0] : 0,
    Number.isFinite(v[1]) ? v[1] : 0,
    Number.isFinite(v[2]) ? v[2] : 0,
  ];
}

function cloneLocalCollideEntity(localEntity) {
  if (!localEntity) return null;
  return {
    ...localEntity,
    vel: copyCollideVec3(localEntity.vel),
    angvel: copyCollideVec3(localEntity.angvel),
  };
}

function advanceLocalCollideEntity(localEntity, res, dv, dw) {
  /* Native collision writers write `A->vel/angVel += ...` immediately in
   * float32 before returning. Core emits the post-write `velAfter/angvelAfter`;
   * use them directly so the next pair sees the exact cumulative A state.
   * Test doubles may omit them: fall back to float32 add of the core `dv/dw`. */
  const vel = Array.isArray(res.velAfter) && res.velAfter.length >= 3
    ? copyCollideVec3(res.velAfter)
    : [
      Math.fround(Math.fround(localEntity.vel[0]) + Math.fround(dv[0])),
      Math.fround(Math.fround(localEntity.vel[1]) + Math.fround(dv[1])),
      Math.fround(Math.fround(localEntity.vel[2]) + Math.fround(dv[2])),
    ];
  const angvel = Array.isArray(res.angvelAfter) && res.angvelAfter.length >= 3
    ? copyCollideVec3(res.angvelAfter)
    : [
      Math.fround(Math.fround(localEntity.angvel[0]) + Math.fround(dw[0])),
      Math.fround(Math.fround(localEntity.angvel[1]) + Math.fround(dw[1])),
      Math.fround(Math.fround(localEntity.angvel[2]) + Math.fround(dw[2])),
    ];
  return { ...localEntity, vel, angvel };
}

/**
 * Shared sequential pair-collision orchestrator for one frame.
 *
 * Native object-manager update walks ordered pairs `(A, B)` and invokes the
 * pair-collision virtual method once per pair. Online and AI collision writers
 * each write `A->vel/angVel` immediately, so the next pair must observe the
 * updated local state. Callers supply the peer order (`resolveNetKartCollisions`
 * and `resolveSymmetricMultiKartCollisions` sort slotted peers in ascending
 * room-slot order `0..7`, matching live 3-client SpeedIndi traces).
 *
 * Core physics stays in WASM (`collide`). `applyImpulse` is invoked
 * immediately after each collision, before the next pair is evaluated.
 */
function resolveCollisionSequence(mp, localEntity, peers, options = {}) {
  const collide = typeof options.collide === "function" ? options.collide : stepKartPairCollision;
  const applyImpulse = typeof options.applyImpulse === "function" ? options.applyImpulse : null;
  let hitIntensity = Number.isFinite(options.prevHitIntensity) ? options.prevHitIntensity : 0;
  let workingLocal = cloneLocalCollideEntity(localEntity);
  const dv = [0, 0, 0];
  const dw = [0, 0, 0];
  const knockbacks = [];
  const latchUpdates = [];
  const impulses = [];
  let collisionCount = 0;
  let hitSoundFlag = false;
  let hitSoundIntensity = 0;
  const fpsOptions = options.checkClientFramerate
    ? {
      checkClientFramerate: options.checkClientFramerate,
      fpsTick60: options.fpsTick60,
      gFps: options.gFps,
    }
    : {};
  const broadphaseDistM = Number.isFinite(Number(options.broadphaseDistM)) && Number(options.broadphaseDistM) > 0
    ? Number(options.broadphaseDistM)
    : 0;
  const broadphaseDistSq = broadphaseDistM > 0 ? broadphaseDistM * broadphaseDistM : 0;
  const list = Array.isArray(peers) ? peers : [];
  for (let i = 0; i < list.length; i += 1) {
    const peer = list[i];
    const latchPrev = peer.overlapLatchPrev ? 1 : 0;
    if (!workingLocal || !peer.entity) {
      /* Native skip path: collision writer is not entered, so the per-peer
       * overlap latch keeps its previous value. */
      latchUpdates.push({ key: peer.key, latchNext: latchPrev });
      continue;
    }
    if (
      broadphaseDistSq > 0 &&
      workingLocal.active !== 0 &&
      workingLocal.collidable !== 0 &&
      peer.entity.active !== 0 &&
      peer.entity.collidable !== 0 &&
      workingLocal.pos &&
      peer.entity.pos
    ) {
      const dx = peer.entity.pos[0] - workingLocal.pos[0];
      const dy = peer.entity.pos[1] - workingLocal.pos[1];
      const dz = peer.entity.pos[2] - workingLocal.pos[2];
      if (dx * dx + dy * dy + dz * dz > broadphaseDistSq) {
        latchUpdates.push({ key: peer.key, latchNext: 0 });
        continue;
      }
    }
    const res = collide(mp, workingLocal, peer.entity, {
      peerIsAi: peer.peerIsAi ? 1 : 0,
      overlapLatchPrev: latchPrev,
      prevHitIntensity: hitIntensity,
      disablePingScale: peer.disablePingScale ? 1 : 0,
      ...fpsOptions,
    });
    latchUpdates.push({ key: peer.key, latchNext: res.overlapLatchNext ? 1 : 0 });
    if (!res.collided) continue;
    collisionCount += 1;
    const rdv = copyCollideVec3(res.dv);
    const rdw = copyCollideVec3(res.dw);
    if (applyImpulse) applyImpulse(rdv, rdw, peer.key);
    impulses.push({ key: peer.key, dv: rdv.slice(), dw: rdw.slice() });
    dv[0] += rdv[0]; dv[1] += rdv[1]; dv[2] += rdv[2];
    dw[0] += rdw[0]; dw[1] += rdw[1]; dw[2] += rdw[2];
    workingLocal = advanceLocalCollideEntity(workingLocal, res, rdv, rdw);
    const resIntensity = Number.isFinite(res.hitIntensity) ? res.hitIntensity : 0;
    if (resIntensity > hitIntensity) hitIntensity = resIntensity;
    if (res.hitSoundFlag) {
      hitSoundFlag = true;
      if (resIntensity > hitSoundIntensity) hitSoundIntensity = resIntensity;
    }
    if (peer.peerIsAi) {
      knockbacks.push({
        key: peer.key,
        dir: copyCollideVec3(res.aiKnockDir),
        speed: Number.isFinite(res.aiKnockSpeed) ? res.aiKnockSpeed : 0,
      });
    }
  }
  return {
    collided: collisionCount > 0,
    collisionCount,
    dv,
    dw,
    hitIntensity,
    hitSoundFlag,
    hitSoundIntensity,
    knockbacks,
    latchUpdates,
    impulses,
    localAfter: workingLocal
      ? { vel: workingLocal.vel.slice(), angvel: workingLocal.angvel.slice() }
      : null,
  };
}

/**
 * Resolve `vs_ai` player-vs-AI kart collisions for one frame following the
 * native AI-racer collision virtual path -> native AI collision writer.
 * AI-AI pairs never collide (dynamic cast to the player-kart type fails).
 *
 * Orchestration only: core physics stays in WASM (`peerIsAi: 1`), pairs run in
 * the supplied `aiPeers` order, and each collision invokes
 * `options.applyImpulse(dv, dw, slot)` immediately so the next pair reads the
 * updated player `vel/angvel` (native immediate `A->vel/angVel` write).
 * Returned `dv`/`dw` are diagnostics sums of already-applied impulses; callers
 * must not apply them again. Core-returned AI knock fields are surfaced per AI
 * slot for recording; no AI rigid impulse is produced.
 *
 * @param {object} mp - `rekartPhysBackend.mpExports()` or compatible test double.
 * @param {object|null} localEntity - local player kart (slot 0) collide entity.
 * @param {Array<{slot:number, entity:object|null, overlapLatchPrev?:number}>} aiPeers
 * @param {{ prevHitIntensity?: number, collide?: Function, applyImpulse?: Function }} [options]
 */
export function resolveAiKartCollisions(mp, localEntity, aiPeers, options = {}) {
  const peers = [];
  const input = Array.isArray(aiPeers) ? aiPeers : [];
  for (let i = 0; i < input.length; i += 1) {
    const peer = input[i];
    if (!peer || !Number.isInteger(peer.slot)) continue;
    peers.push({
      key: peer.slot,
      entity: peer.entity || null,
      overlapLatchPrev: peer.overlapLatchPrev,
      peerIsAi: true,
      disablePingScale: true,
    });
  }
  const res = resolveCollisionSequence(mp, localEntity, peers, options);
  return {
    collided: res.collided,
    collisionCount: res.collisionCount,
    dv: res.dv,
    dw: res.dw,
    hitIntensity: res.hitIntensity,
    hitSoundFlag: res.hitSoundFlag,
    hitSoundIntensity: res.hitSoundIntensity,
    knockbacks: res.knockbacks.map((k) => ({ slot: k.key, dir: k.dir, speed: k.speed })),
    latchUpdates: res.latchUpdates.map((l) => ({ slot: l.key, latchNext: l.latchNext })),
    impulses: res.impulses.map((imp) => ({ slot: imp.key, dv: imp.dv, dw: imp.dw })),
    localAfter: res.localAfter,
  };
}

/*
 * X-119-A3 AI kart knockback wiring helpers
 * (AI knockback research §1/§4.2/§5.3/§6.2).
 *
 * The native collision writer's branch 1 writes dir, speed, owner (Web player
 * stable slot 0), active=1, and timer=0; the next frame's knock-step consumer
 * applies `dir * (speed * scale) * dt` and adds the result directly to
 * position only. The scale defaults to 0.1f; the F1SpeedGameStage 0.3f mapping
 * is blocked (no vs_ai stage mapping proof), so product passes the default 0.1
 * scale explicitly. These helpers only orchestrate the C state
 * machine/position seam; they never touch velocity or orientation.
 */
export const AI_KNOCK_OWNER_SLOT_PLAYER = 0;
export const AI_KNOCK_SCALE_DEFAULT = 0.1;

function aiKnockSlotValid(slot) {
  return Number.isInteger(slot) && slot >= 0 && slot < MAX_RACERS;
}

function aiKnockVec3Finite(value) {
  return Array.isArray(value) && value.length >= 3 &&
    Number.isFinite(value[0]) && Number.isFinite(value[1]) &&
    Number.isFinite(value[2]);
}

/**
 * Apply one native collision knock record to the racer's C state machine.
 * Returns `{ applied, skipped, status, rc, record }`; only `rc === 1` yields a
 * diagnostic record for `lastAiKnock` (owner skip `rc === 0` leaves existing
 * state/lastAiKnock untouched; invalid/missing fails closed).
 */
export function applyAiKnockRecord(
  mp,
  slot,
  knock,
  ownerSlot = AI_KNOCK_OWNER_SLOT_PLAYER,
) {
  if (!mp || typeof mp.aiKnockApply !== "function") {
    return { applied: false, skipped: false, status: "missing-export", rc: null, record: null };
  }
  if (!aiKnockSlotValid(slot) || !knock || !aiKnockVec3Finite(knock.dir) ||
      !Number.isFinite(knock.speed) || !Number.isInteger(ownerSlot) ||
      ownerSlot < -2147483648 || ownerSlot > 2147483647) {
    return { applied: false, skipped: false, status: "invalid-argument", rc: null, record: null };
  }
  let res;
  try {
    res = mp.aiKnockApply(
      slot,
      knock.dir[0],
      knock.dir[1],
      knock.dir[2],
      knock.speed,
      ownerSlot,
    );
  } catch (err) {
    return { applied: false, skipped: false, status: "threw", rc: null, record: null };
  }
  const rawRc = typeof res === "number" ? res : (res && res.rc);
  const rc = Number.isInteger(rawRc) ? rawRc : null;
  if (rc === 1) {
    return {
      applied: true,
      skipped: false,
      status: "applied",
      rc,
      record: {
        dir: knock.dir.slice(0, 3),
        speed: knock.speed,
        ownerSlot,
      },
    };
  }
  if (rc === 0) {
    return { applied: false, skipped: true, status: "owner-skipped", rc, record: null };
  }
  return {
    applied: false,
    skipped: false,
    status: (res && typeof res.status === "string") ? res.status : "invalid",
    rc,
    record: null,
  };
}

/**
 * Consume a racer's C knock state for the current AI step following the native knock-step order:
 * the C `aiKnockStep` performs the speed>100 early return, lazy timer, 1000 ms
 * expiry, strict `|dir| == 1.0f`, forward-dot 0.01 rule and f32 multiply order;
 * on `rc === 1` the finite delta is applied with the narrow `addPositionDelta`
 * seam (never warpPose/applyKartImpulse). Failures never throw and never add a
 * non-finite/partial position delta.
 */
export function stepAiKnockForRacer({
  mp,
  slot,
  nowMs,
  velocity,
  forward,
  dtSec,
  scale = AI_KNOCK_SCALE_DEFAULT,
  backend = null,
} = {}) {
  if (!mp || typeof mp.aiKnockStep !== "function") {
    return { applied: false, status: "missing-export", rc: null, delta: null };
  }
  if (!aiKnockSlotValid(slot) ||
      !Number.isInteger(nowMs) || nowMs < 0 || nowMs > 0xFFFFFFFF ||
      !aiKnockVec3Finite(velocity) || !aiKnockVec3Finite(forward) ||
      !Number.isFinite(dtSec) || dtSec < 0 ||
      !Number.isFinite(scale) || !(scale > 0)) {
    return { applied: false, status: "invalid-argument", rc: null, delta: null };
  }
  /* Fail closed before consuming the C state if the narrow position seam is
   * absent (old backend/fake). */
  if (!backend || typeof backend.addPositionDelta !== "function") {
    return { applied: false, status: "missing-position-export", rc: null, delta: null };
  }
  let res;
  try {
    res = mp.aiKnockStep(
      slot,
      nowMs,
      velocity[0], velocity[1], velocity[2],
      forward[0], forward[1], forward[2],
      dtSec,
      scale,
    );
  } catch (err) {
    return { applied: false, status: "threw", rc: null, delta: null };
  }
  const rawRc = typeof res === "number" ? res : (res && res.rc);
  const rc = Number.isInteger(rawRc) ? rawRc : null;
  if (rc === 0) {
    return { applied: false, status: "no-displacement", rc, delta: null };
  }
  if (rc !== 1) {
    return {
      applied: false,
      status: (res && typeof res.status === "string") ? res.status : "invalid",
      rc,
      delta: null,
    };
  }
  const dx = res.dx;
  const dy = res.dy;
  const dz = res.dz;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) {
    return { applied: false, status: "invalid-displacement", rc, delta: null };
  }
  /* Position rejection/throw adds no position and returns applied:false; the
   * product never records a diagnostic from a rejected step. */
  let posRes;
  try {
    posRes = backend.addPositionDelta(dx, dy, dz);
  } catch (err) {
    return { applied: false, status: "position-threw", rc, delta: [dx, dy, dz] };
  }
  if (!posRes || posRes.ok !== true) {
    return {
      applied: false,
      status: "position-rejected",
      rc,
      delta: [dx, dy, dz],
      positionStatus: posRes && typeof posRes.status === "string" ? posRes.status : null,
    };
  }
  return { applied: true, status: "applied", rc, delta: [dx, dy, dz] };
}

/**
 * Lifecycle reset for one racer's knock state (full reset clears
 * active/timer/speed; A2 reset also zeroes dir/owner). Prefers the full
 * reset export and falls back to the wall/obstacle clear export only when reset
 * is absent; missing exports fail closed without throwing.
 */
export function resetAiKnockState(mp, slot) {
  if (!aiKnockSlotValid(slot)) {
    return { ok: false, status: "invalid-argument", via: null };
  }
  const resetFn = mp && typeof mp.aiKnockReset === "function" ? mp.aiKnockReset : null;
  const clearFn = mp && typeof mp.aiKnockClear === "function" ? mp.aiKnockClear : null;
  if (!resetFn && !clearFn) {
    return { ok: false, status: "missing-export", via: null };
  }
  const fn = resetFn || clearFn;
  const via = resetFn ? "reset" : "clear";
  let res;
  try {
    res = fn.call(mp, slot);
  } catch (err) {
    return { ok: false, status: "threw", via };
  }
  const ok = typeof res === "boolean"
    ? res
    : (typeof res === "number" ? res === 1 : Boolean(res && res.ok === true));
  return { ok, status: ok ? via : "rejected", via };
}

/**
 * Native wall/obstacle contact clear for one racer's knock state: zeroes
 * active/timer only and preserves dir/speed/owner.  Fail-closed without the
 * C clear export.
 */
export function clearAiKnockOnContact(mp, slot) {
  if (!aiKnockSlotValid(slot)) {
    return { ok: false, status: "invalid-argument" };
  }
  const clearFn = mp && typeof mp.aiKnockClear === "function" ? mp.aiKnockClear : null;
  if (!clearFn) {
    return { ok: false, status: "missing-export" };
  }
  let res;
  try {
    res = clearFn.call(mp, slot);
  } catch (err) {
    return { ok: false, status: "threw" };
  }
  const ok = typeof res === "boolean"
    ? res
    : (typeof res === "number" ? res === 1 : Boolean(res && res.ok === true));
  return { ok, status: ok ? "clear" : "rejected" };
}

/**
 * Native AI kart wall/obstacle knock-clear predicate (single source of truth):
 *   - entry speed cap: skip when `|vel| > 100.0f`;
 *   - track wall & obstacle hard contact: clear knock active/timer when
 *     `dot(normal, relVel) < 0 && normal.z < 0.65f`.
 * Core `step.collision.hard` sums both track-wall and dynamic-obstacle hard
 * contacts (both enforce `dot(n, relVel) < 0 && n.z <= 0.65f`), with
 * `snapshot.wallContacts` retained as a fallback when `lastStep` is absent.
 */
export function shouldClearAiKnockOnContact(snapshot, lastStep = null) {
  if (!snapshot) return false;
  const hardCount = Number(lastStep && lastStep.collision && lastStep.collision.hard) || 0;
  const hasHardContact = hardCount > 0 || Number(snapshot.wallContacts) > 0;
  if (!hasHardContact) return false;
  const v = Array.isArray(snapshot.velocity) && snapshot.velocity.length >= 3
    ? snapshot.velocity
    : null;
  const speedMps = v
    ? Math.hypot(Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0)
    : (Number(snapshot.speed) || 0);
  return Number.isFinite(speedMps) && speedMps <= 100.0;
}

/**
 * Resolve online local-player-kart vs remote-network-kart collisions for one
 * frame in native ascending room-slot order (online collision writer per pair,
 * collision spec §1.3/§4.3; live-proven across 3-client SpeedIndiGameStage
 * active-list iteration: `[1,2]` / `[0,2]` / `[0,1]`). Peers without
 * a valid integer slot `0..7` follow slotted peers in input order.
 * Each collision invokes `options.applyImpulse(dv, dw, id)` immediately
 * and advances the working local entity via core `velAfter/angvelAfter`, so the
 * next peer sees the cumulative local state. Returned `dv`/`dw` are diagnostic
 * sums only; do not apply them again.
 *
 * @param {object} mp - `rekartPhysBackend.mpExports()` or compatible test double.
 * @param {object|null} localEntity - local player kart collide entity.
 * @param {Array<{id:*, slot?:number, entity:object|null, overlapLatchPrev?:number}>} peers
 * @param {{ prevHitIntensity?: number, collide?: Function, applyImpulse?: Function, checkClientFramerate?: boolean, fpsTick60?: boolean|number, gFps?: number }} [options]
 */
export function resolveNetKartCollisions(mp, localEntity, peers, options = {}) {
  const indexed = [];
  const input = Array.isArray(peers) ? peers : [];
  for (let i = 0; i < input.length; i += 1) {
    const peer = input[i];
    if (!peer || peer.id === undefined || peer.id === null) continue;
    const rawSlot = Number.isInteger(peer.slot) ? peer.slot : (Number.isInteger(peer.id) ? peer.id : null);
    const sortSlot = rawSlot !== null && rawSlot >= 0 && rawSlot < MAX_RACERS ? rawSlot : MAX_RACERS;
    indexed.push({
      sortSlot,
      inputIndex: i,
      entry: {
        key: peer.id,
        entity: peer.entity || null,
        overlapLatchPrev: peer.overlapLatchPrev,
        peerIsAi: false,
        disablePingScale: Boolean(options.disablePingScale),
      },
    });
  }
  indexed.sort((a, b) => (a.sortSlot - b.sortSlot) || (a.inputIndex - b.inputIndex));
  const sequence = indexed.map((item) => item.entry);
  const res = resolveCollisionSequence(mp, localEntity, sequence, options);
  return {
    collided: res.collided,
    collisionCount: res.collisionCount,
    dv: res.dv,
    dw: res.dw,
    hitIntensity: res.hitIntensity,
    hitSoundFlag: res.hitSoundFlag,
    hitSoundIntensity: res.hitSoundIntensity,
    latchUpdates: res.latchUpdates.map((l) => ({ id: l.key, latchNext: l.latchNext })),
    impulses: res.impulses.map((imp) => ({ id: imp.key, dv: imp.dv, dw: imp.dw })),
    localAfter: res.localAfter,
  };
}

/**
 * Resolve symmetric N-car multiplayer kart-to-kart collisions for one tick
 * (Single Source of Truth for multi-car lockstep referees such as Arena 8-car
 * battles).
 *
 * Matches native Pass 1 -> Pass 2 stage update + per-client online kart
 * collision writer (`peer_is_ai = 0`):
 *   - All eligible racers' post-step states are snapshotted once before Pass 2
 *     (each racer observes peers at their Pass-1 pose/velocity).
 *   - For each racer `i`, peers `j != i` are evaluated in strict ascending room
 *     slot order (`0..7`).
 *   - Every collision hit immediately updates racer `i`'s working `vel`/`angvel`
 *     via core `velAfter`/`angvelAfter` and calls `options.applyImpulse(slotI,
 *     dv, dw, slotJ)` before evaluating the next peer `j'`, eliminating
 *     simultaneous pre-collision double-impulse artifacts in 3+ car pileups.
 *   - Skip gates (inactive/ghosted/finished/non-collidable) preserve per-pair
 *     `overlapLatches` instead of zeroing them.
 *
 * @param {object} mp - `rekartPhysBackend.mpExports()` or compatible test double.
 * @param {Array<{slot:number, entity:object|null, overlapLatches?:ArrayLike<number>, prevHitIntensity?:number}>} racers
 * @param {{ collide?: Function, applyImpulse?: Function, disablePingScale?: boolean, checkClientFramerate?: boolean, fpsTick60?: boolean|number, gFps?: number }} [options]
 */
export function resolveSymmetricMultiKartCollisions(mp, racers, options = {}) {
  const input = Array.isArray(racers) ? racers : [];
  const slotCap = Math.max(MAX_RACERS, input.length);
  const ordered = input
    .map((r, idx) => ({
      r,
      idx,
      slot: Number.isInteger(r && r.slot) && r.slot >= 0 && r.slot < slotCap ? r.slot : idx,
    }))
    .sort((a, b) => (a.slot - b.slot) || (a.idx - b.idx));

  /* Snapshot Pass-1 peer entities once so racer `i`'s own sequential mutations
   * never corrupt what racer `j` observes as peer `i`'s Pass-1 state. */
  const peerSnapshots = ordered.map((item) => cloneLocalCollideEntity(item.r && item.r.entity));
  const disablePingScale = options.disablePingScale !== undefined
    ? Boolean(options.disablePingScale)
    : true;

  const perRacer = [];
  let totalCollisionEvents = 0;

  for (let i = 0; i < ordered.length; i += 1) {
    const selfItem = ordered[i];
    const selfSlot = selfItem.slot;
    const selfEntity = peerSnapshots[i];
    const selfLatches = selfItem.r && selfItem.r.overlapLatches;
    const peers = [];
    for (let j = 0; j < ordered.length; j += 1) {
      if (i === j) continue;
      const peerSlot = ordered[j].slot;
      const latchPrev = selfLatches && selfLatches[peerSlot] ? 1 : 0;
      peers.push({
        key: peerSlot,
        entity: peerSnapshots[j],
        overlapLatchPrev: latchPrev,
        peerIsAi: false,
        disablePingScale,
      });
    }

    const res = resolveCollisionSequence(mp, selfEntity, peers, {
      collide: options.collide,
      broadphaseDistM: options.broadphaseDistM,
      prevHitIntensity: selfItem.r && Number.isFinite(selfItem.r.prevHitIntensity)
        ? selfItem.r.prevHitIntensity
        : 0,
      checkClientFramerate: options.checkClientFramerate,
      fpsTick60: options.fpsTick60,
      gFps: options.gFps,
      applyImpulse: typeof options.applyImpulse === "function"
        ? (dv, dw, peerSlot) => options.applyImpulse(selfSlot, dv, dw, peerSlot)
        : null,
    });

    totalCollisionEvents += res.collisionCount;
    perRacer.push({
      slot: selfSlot,
      collided: res.collided,
      collisionCount: res.collisionCount,
      dv: res.dv,
      dw: res.dw,
      hitIntensity: res.hitIntensity,
      hitSoundFlag: res.hitSoundFlag,
      hitSoundIntensity: res.hitSoundIntensity,
      latchUpdates: res.latchUpdates.map((l) => ({ slot: l.key, latchNext: l.latchNext })),
      impulses: res.impulses.map((imp) => ({ peerSlot: imp.key, dv: imp.dv, dw: imp.dw })),
      localAfter: res.localAfter,
    });
  }

  return {
    collided: totalCollisionEvents > 0,
    totalCollisionEvents,
    perRacer,
  };
}

export function resetDraftState(mp) {
  if (mp && typeof mp.draftReset === "function") mp.draftReset();
}

/**
 * Step native slipstream Draft state machine
 * inside the caller's WASM instance (so trails stay per-racer isolated).
 */
function parseDraftTrails(views) {
  const trails = new Array(MAX_RACERS);
  if (!views) {
    for (let s = 0; s < MAX_RACERS; s += 1) trails[s] = { count: 0, points: [] };
    return trails;
  }
  const { f32, u32 } = views;
  for (let s = 0; s < MAX_RACERS; s += 1) {
    const base = DRAFT_TRAIL_OUT_BASE + s * DRAFT_TRAIL_OUT_STRIDE;
    const count = Math.min(DRAFT_TRAIL_OUT_MAX_POINTS, u32[base] >>> 0);
    const points = new Array(count);
    for (let p = 0; p < count; p += 1) {
      const off = base + 1 + p * 3;
      points[p] = [f32[off], f32[off + 1], f32[off + 2]];
    }
    trails[s] = { count, points };
  }
  return trails;
}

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
      trails: parseDraftTrails(null),
    };
  }
  const { f32, u32, i32 } = views;
  const count = Math.min(MAX_RACERS, Array.isArray(peers) ? peers.length : 0);
  const useEx = Boolean(config && typeof mp.draftStepEx === "function");
  const useStableSlots = useEx && config.stableSlots !== false;
  u32.fill(0, 0, DRAFT_SCRATCH_WORDS);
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
    /* Stable kart slot identity (0..7) for per-object trail ownership. */
    u32[DRAFT_SLOT_IDS_BASE + i] = Number.isInteger(p && p.slot) && p.slot >= 0 && p.slot < MAX_RACERS
      ? (p.slot >>> 0)
      : (i >>> 0);
  }

  let ret;
  if (useEx) {
    const cfgBase = 72;
    f32[cfgBase + 0] = Number.isFinite(config.area) ? config.area : DRAFT_STATIC_CONFIG.area;
    u32[cfgBase + 1] = Number.isInteger(config.maxPoints) ? (config.maxPoints >>> 0) : DRAFT_STATIC_CONFIG.maxPoints;
    u32[cfgBase + 2] = Number.isFinite(config.slipstreamMs)
      ? (Math.max(0, Math.floor(config.slipstreamMs)) >>> 0)
      : DRAFT_STATIC_CONFIG.slipstreamMs;
    f32[cfgBase + 3] = Number.isFinite(config.lowSpeedKmh) ? config.lowSpeedKmh : DRAFT_STATIC_CONFIG.lowSpeedKmh;
    u32[cfgBase + 4] = Number.isFinite(config.gapMs)
      ? (Math.max(0, Math.floor(config.gapMs)) >>> 0)
      : DRAFT_STATIC_CONFIG.gapMs;
    u32[cfgBase + 5] = config.strictNativeClock ? 1 : 0;
    u32[DRAFT_SLOT_FLAG_WORD] = useStableSlots ? 1 : 0;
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
    trails: parseDraftTrails({ f32, u32 }),
  };
}

/*
 * Legacy-client catchup variant selection (multiplayer spec §1.2/§1.3,
 * G7 research §6).
 *
 * The stage writer slot (vtable index 9) selects variant 1, variant 0, or
 * neither (known no-writer stages keep constructor identity 1.0).  The Web
 * play-mode -> legacy stage-class mapping is a play-lane product decision, not
 * an original-client proof, so callers must pass it explicitly.  Missing/
 * unknown/no-writer input always resolves to null (identity / fail-closed) --
 * never an implicit variant 1.
 */
export const CATCHUP_STAGE_VARIANTS = Object.freeze({
  /* Variant 1 */
  SpeedIndi: 1,
  SpeedTeam: 1,
  ClubRaceSpeed: 1,
  F1Speed: 1,
  Versus: 1,
  RoadBlock: 1,
  Crossover: 1,
  StealthSpeed: 1,
  /* Variant 0 */
  TimeAttack: 0,
  SnKnockout: 0,
  SnCheckPoint: 0,
  /* No writer (ctor identity 1.0; P071-B109 §1.2 / D3 §6) */
  ItemIndi: null,
  ItemTeam: null,
  FlagIndi: null,
  FlagTeam: null,
  LteIndi: null,
  LteTeam: null,
  DeathMatchTeam: null,
  AiItemTeam: null,
  ClubRaceItem: null,
  ReplayItem: null,
  Single: null,
  SnDrive: null,
  SnAiKart: null,
});

const CATCHUP_STAGE_CLASS_ALIASES = Object.freeze({
  SpeedIndi: "SpeedIndi",
  SpeedIndiGameStage: "SpeedIndi",
  SpeedTeam: "SpeedTeam",
  SpeedTeamGameStage: "SpeedTeam",
  ClubRaceSpeed: "ClubRaceSpeed",
  ClubRaceSpeedGameStage: "ClubRaceSpeed",
  F1Speed: "F1Speed",
  F1SpeedGameStage: "F1Speed",
  Versus: "Versus",
  VersusModeGameIndiStage: "Versus",
  RoadBlock: "RoadBlock",
  RoadBlockSpeedGameStage: "RoadBlock",
  Crossover: "Crossover",
  CrossoverIndiGameStage: "Crossover",
  StealthSpeed: "StealthSpeed",
  StealthSpeedIndiGameStage: "StealthSpeed",
  TimeAttack: "TimeAttack",
  TimeAttackStage: "TimeAttack",
  SnKnockout: "SnKnockout",
  SnKnockoutStage: "SnKnockout",
  SnCheckPoint: "SnCheckPoint",
  SnCheckPointStage: "SnCheckPoint",
  ItemIndi: "ItemIndi",
  ItemIndiGameStage: "ItemIndi",
  ItemTeam: "ItemTeam",
  ItemTeamGameStage: "ItemTeam",
  FlagIndi: "FlagIndi",
  FlagIndiGameStage: "FlagIndi",
  FlagTeam: "FlagTeam",
  FlagTeamGameStage: "FlagTeam",
  LteIndi: "LteIndi",
  LteIndiGameStage: "LteIndi",
  LteTeam: "LteTeam",
  LteTeamGameStage: "LteTeam",
  DeathMatchTeam: "DeathMatchTeam",
  DeathMatchTeamGameStage: "DeathMatchTeam",
  AiItemTeam: "AiItemTeam",
  AiItemTeamGameStage: "AiItemTeam",
  ClubRaceItem: "ClubRaceItem",
  ClubRaceItemGameStage: "ClubRaceItem",
  ReplayItem: "ReplayItem",
  ReplayItemStage: "ReplayItem",
  Single: "Single",
  SingleGameStage: "Single",
  SnDrive: "SnDrive",
  SnDriveGameStage: "SnDrive",
  SnAiKart: "SnAiKart",
  SnAiKartStage: "SnAiKart",
});

/**
 * Resolve a legacy stage class (short id or full class name) to its proven
 * catchup variant: 0, 1, or null for no-writer/unknown (identity/fail-closed).
 */
export function resolveCatchupVariant(stageClass) {
  if (typeof stageClass !== "string" || stageClass.length === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(CATCHUP_STAGE_CLASS_ALIASES, stageClass)) {
    return null;
  }
  const canonical = CATCHUP_STAGE_CLASS_ALIASES[stageClass];
  return Object.prototype.hasOwnProperty.call(CATCHUP_STAGE_VARIANTS, canonical)
    ? CATCHUP_STAGE_VARIANTS[canonical]
    : null;
}

/** True when a string names a documented legacy stage class (writer or no-writer). */
export function isKnownCatchupStageClass(stageClass) {
  return typeof stageClass === "string" &&
    Object.prototype.hasOwnProperty.call(CATCHUP_STAGE_CLASS_ALIASES, stageClass);
}

/**
 * Resolve explicit `{ stageClass, variant }` options to 0/1, or null when
 * missing/unknown/no-writer/conflicting/invalid.  Never defaults to variant 1.
 */
export function resolveExplicitCatchupVariant(options) {
  if (!options || typeof options !== "object") return null;
  const hasStage = options.stageClass !== undefined;
  const hasVariant = options.variant !== undefined;
  let stageVariant = null;
  let numericVariant = null;
  if (hasStage) {
    stageVariant = resolveCatchupVariant(options.stageClass);
    if (stageVariant === null) return null;
  }
  if (hasVariant) {
    if (!Number.isInteger(options.variant) ||
        (options.variant !== 0 && options.variant !== 1)) {
      return null;
    }
    numericVariant = options.variant;
  }
  if (hasStage && hasVariant) {
    return stageVariant === numericVariant ? numericVariant : null;
  }
  if (hasStage) return stageVariant;
  if (hasVariant) return numericVariant;
  return null;
}

/**
 * Compute explicit-stage multiplayer rubber-banding scales
 * (`dragScale`, `steerExponentScale`) and ChargerSystem duration scale from
 * behind-leader meters.
 *
 * `options.stageClass` (legacy stage class / short id) and/or explicit
 * `options.variant` (0|1) is required.  Missing, unknown, no-writer, or
 * conflicting input returns identity scales without calling the C helpers:
 * drag=1.0, steer=1.0, charger keeps `prevChargerDurationScale` (1.0 when
 * absent), matching the proven "no stage write" / leader-preserve semantics.
 * Residual R3 (leader selection / clamped charger delta in this JS path) is
 * intentionally unchanged here.
 */
export function computeRubberBandingScales(mp, deltaMeters, options = null) {
  const prevFc8 = options && Number.isFinite(options.prevChargerDurationScale) && options.prevChargerDurationScale > 0
    ? options.prevChargerDurationScale
    : 1.0;
  const isLeader = Boolean(options && options.isLeader);
  const variant = resolveExplicitCatchupVariant(options);
  if (variant === null) {
    return { dragScale: 1.0, steerExponentScale: 1.0, chargerDurationScale: prevFc8 };
  }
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
