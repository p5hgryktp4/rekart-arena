/*
 * ReKart Arena — Unified Engine Adapter Contract.
 *
 * Single source of truth for the engine-agnostic competition boundary:
 *   - Primary engine   : `rekart_phys` (stripped `rekart_phys.wasm`, default)
 *   - Secondary engine : `kartsim`     (Option A BYOE thin adapter, separate leaderboard)
 *
 * Canonical conventions:
 *   - Coordinate system : Z-up right-handed (`rekart_phys` native basis at identity quat `[1, 0, 0, 0]`:
 *                         `right = [1, 0, 0]`, `forward = [0, -1, 0]`, `up = [0, 0, 1]`, columns `[right, -forward, up]`)
 *   - Quaternion layout : `[w, x, y, z]` (identity `[1, 0, 0, 0]`, aligned with `rekart_phys`)
 *   - Control mask      : 7-bit mask (`0x7F`, `UP/DOWN/LEFT/RIGHT/SHIFT/CTRL/EXCEED_X`)
 *   - Unified physics   : `8 ms` (`125 Hz`); model decision intervals are positive integer multiples of `8 ms` in `[8, 496]` (default `16 ms`)
 *
 * Zero external dependencies; runs identically in Node.js (headless CLI / TEE judge)
 * and browsers.
 */

import {
  createSandboxWorldQueryEngine,
  extractDynamicWorldSnapshot,
} from "./arena-world-geometry.js";

export const ARENA_ENGINE_CONTRACT_VERSION = 1;
export const ARENA_PUBLIC_FRAME_SCHEMA = "rekart-arena-public-frame/v2";
export const ARENA_VEHICLE_SPEC_SCHEMA = "rekart-arena-vehicle-spec/v1";
/** Unified official Arena physics frame interval (8 ms / 125 Hz) shared by Time Trials & 8-Car Battles. */
export const ARENA_PHYSICS_STEP_DT_MS = 8;
/** Default backward-compatible closed-loop model decision interval (16 ms / 62.5 Hz). */
export const ARENA_DEFAULT_DECISION_STEP_DT_MS = 16;
/** Fastest currently permitted closed-loop model decision interval (8 ms / 125 Hz). */
export const ARENA_MIN_MODEL_STEP_DT_MS = 8;
/** Maximum permitted closed-loop model decision interval (62 * 8 = 496 ms <= 500 ms engine frame clamp). */
export const ARENA_MAX_MODEL_STEP_DT_MS = 496;
/** Backward-compatible 16 ms alias retained for starter templates and legacy 16 ms physics test vectors. */
export const ARENA_STEP_DT_MS = ARENA_DEFAULT_DECISION_STEP_DT_MS;
/** Official obstacle animation elapsed time at GO after the 3000 ms "3-2-1" countdown. */
export const ARENA_STANDING_GO_OBSTACLE_CLOCK_MS = 3000;
/** Default standing-start pre-GO physics settle duration (3000 ms "3-2-1" countdown). */
export const ARENA_DEFAULT_PRE_GO_SETTLE_MS = 3000;
/** Official single-player Time Attack stage pre-GO settle benchmark (7000 ms = 4000 ms intro + 3000 ms countdown). */
export const ARENA_TA_IDEAL_PRE_GO_SETTLE_MS = 7000;
/** Allowed pre-GO slope settle auto-probe window bounds (integer milliseconds). */
export const ARENA_MIN_PRE_GO_SETTLE_MS = 2000;
export const ARENA_MAX_PRE_GO_SETTLE_MS = 10000;
/** Maximum unit-quaternion chord distance accepted as belonging to the track's standing-start settle manifold. */
export const ARENA_MAX_SETTLE_MANIFOLD_CHORD = 5e-3;
/** Coarse gate rejecting uninitialized placeholder frame-0 quaternions (e.g. identity [1,0,0,0] on a rotated grid). */
const ARENA_PLACEHOLDER_QUAT_GATE_CHORD = 0.05;

function parseStrictDecimalInt(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : NaN;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  return NaN;
}

/**
 * Validate whether `value` is a legal closed-loop model decision interval `stepDtMs`:
 * positive integer multiple of `ARENA_PHYSICS_STEP_DT_MS` (8 ms) in `[8, 496]`.
 */
export function isValidArenaModelStepDtMs(value) {
  const n = parseStrictDecimalInt(value);
  return (
    Number.isInteger(n) &&
    n >= ARENA_MIN_MODEL_STEP_DT_MS &&
    n <= ARENA_MAX_MODEL_STEP_DT_MS &&
    n % ARENA_PHYSICS_STEP_DT_MS === 0
  );
}

/**
 * Normalize a model decision interval `stepDtMs`, returning `fallback` (default `16`) when omitted or invalid.
 */
export function normalizeArenaModelStepDtMs(value, fallback = ARENA_DEFAULT_DECISION_STEP_DT_MS) {
  return isValidArenaModelStepDtMs(value) ? parseStrictDecimalInt(value) : fallback;
}

/**
 * Compute how many unified `physicsStepDtMs` frames elapse per model decision call.
 * Fails closed (throws RangeError) if inputs are not positive integers or if
 * `decisionStepDtMs` is smaller than or not an exact multiple of `physicsStepDtMs`.
 */
export function computeArenaDecisionStride(
  decisionStepDtMs = ARENA_DEFAULT_DECISION_STEP_DT_MS,
  physicsStepDtMs = ARENA_PHYSICS_STEP_DT_MS
) {
  const phys = parseStrictDecimalInt(physicsStepDtMs);
  if (!Number.isInteger(phys) || phys <= 0) {
    throw new RangeError(`computeArenaDecisionStride: invalid physicsStepDtMs (${physicsStepDtMs})`);
  }
  const dec = parseStrictDecimalInt(decisionStepDtMs);
  if (!Number.isInteger(dec) || dec <= 0 || dec < phys || dec % phys !== 0) {
    throw new RangeError(
      `computeArenaDecisionStride: decisionStepDtMs (${decisionStepDtMs}) must be a positive integer multiple of physicsStepDtMs (${phys})`
    );
  }
  return dec / phys;
}

/** Format a decision interval as a compact badge string (e.g. `"8ms"`, `"16ms"`, `"32ms"`). */
export function formatArenaDecisionStepLabel(decisionStepDtMs) {
  const n = Number(decisionStepDtMs);
  if (!Number.isInteger(n) || n <= 0) return "";
  return `${n}ms`;
}

/**
 * Convert a wall/simulation duration in milliseconds to an integer step count
 * at the given step interval (default: `ARENA_STEP_DT_MS`), so step caps never
 * silently halve or double when `stepDtMs` changes.
 */
export function arenaDurationMsToSteps(durationMs, stepDtMs = ARENA_STEP_DT_MS) {
  const rawDt = Number(stepDtMs);
  const dt = Number.isFinite(rawDt) && rawDt > 0 ? rawDt : ARENA_STEP_DT_MS;
  const dur = Number(durationMs);
  if (!Number.isFinite(dur) || dur <= 0) return 1;
  const ratio = dur / dt;
  if (!Number.isFinite(ratio) || ratio > Number.MAX_SAFE_INTEGER) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Math.max(1, Math.ceil(ratio));
}

function freezePlainRecord(obj) {
  if (!obj || typeof obj !== "object") return Object.freeze({});
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") {
      out[k] = v;
    }
  }
  return Object.freeze(out);
}

/**
 * Build a read-only, frozen standard vehicle specification passed to `sampler.precompute(trackWorld, vehicleSpec)`.
 * Exposes standard kart physics parameters and collision half-extents `[hx, hy, hz]` (meters, Z-up)
 * without ever allowing submissions to override vehicle physics.
 */
export function buildReadOnlyVehicleSpec(kartId = "demo_kart", kartSpec = null, kartMeta = null) {
  const spec = kartSpec && typeof kartSpec === "object" ? kartSpec : {};
  const meta = kartMeta && typeof kartMeta === "object" ? kartMeta : {};
  const geom = spec.geometry && typeof spec.geometry === "object" ? spec.geometry : {};
  const core = spec.core && typeof spec.core === "object" ? spec.core : {};
  const runtime = spec.runtime && typeof spec.runtime === "object" ? spec.runtime : {};

  const hx = Number.isFinite(Number(meta.halfWidth)) && Number(meta.halfWidth) > 0
    ? Number(meta.halfWidth)
    : Number.isFinite(Number(geom.halfWidth)) && Number(geom.halfWidth) > 0
      ? Math.min(0.98, Number(geom.halfWidth))
      : 0.754264;
  const hy = Number.isFinite(Number(meta.halfLength)) && Number(meta.halfLength) > 0
    ? Number(meta.halfLength)
    : Number.isFinite(Number(geom.halfLength)) && Number(geom.halfLength) > 0
      ? Number(geom.halfLength)
      : 1.095991;
  const hz = Number.isFinite(Number(meta.halfHeight)) && Number(meta.halfHeight) > 0
    ? Number(meta.halfHeight)
    : Number.isFinite(Number(geom.halfHeight)) && Number(geom.halfHeight) > 0
      ? Number(geom.halfHeight)
      : 0.7;

  const mass = Number.isFinite(Number(meta.mass)) && Number(meta.mass) > 0
    ? Number(meta.mass)
    : Number.isFinite(Number(core.mass)) && Number(core.mass) > 0
      ? Number(core.mass)
      : 100.0;

  const coreRecord = freezePlainRecord(
    meta.effectiveCore && typeof meta.effectiveCore === "object"
      ? { ...core, ...meta.effectiveCore }
      : core
  );
  const runtimeRecord = freezePlainRecord(
    meta.effectiveRuntime && typeof meta.effectiveRuntime === "object"
      ? { ...runtime, ...meta.effectiveRuntime }
      : runtime
  );

  const speedSlotCapacity =
    Number.isInteger(meta.speedSlotCapacity) && meta.speedSlotCapacity > 0
      ? meta.speedSlotCapacity
      : Number.isInteger(spec.speedSlotCapacity) && spec.speedSlotCapacity > 0
        ? spec.speedSlotCapacity
        : 2;
  const engineGrade =
    Number.isInteger(meta.engineGrade)
      ? meta.engineGrade
      : Number.isInteger(spec.engineGrade)
        ? spec.engineGrade
        : null;
  const itemId =
    Number.isInteger(meta.itemId)
      ? meta.itemId
      : Number.isInteger(spec.itemId)
        ? spec.itemId
        : null;

  const isOracleKart = spec.paramStatus === "oracle";
  const engineSound = typeof runtimeRecord.engineSound === "string" ? runtimeRecord.engineSound : null;
  const instAccelGaugeLengthVal = Number(runtimeRecord.instAccelGaugeLength) || 0;
  const dualEligible =
    typeof meta.dualEligible === "boolean"
      ? meta.dualEligible
      : engineGrade !== null
        ? (itemId === 0 || engineGrade > 6)
        : isOracleKart
          ? (engineSound === "X" || engineSound === "V1" || instAccelGaugeLengthVal > 0)
          : true;
  const dualBoostAuto =
    typeof meta.dualBoostAuto === "boolean"
      ? meta.dualBoostAuto
      : itemId === 1097
        ? false
        : (itemId === 1096 || itemId === 1106)
          ? true
          : runtimeRecord.dualBoosterSetAutoOption !== undefined
            ? Boolean(runtimeRecord.dualBoosterSetAutoOption)
            : true;
  const chargerEligible =
    typeof meta.chargerEligible === "boolean"
      ? meta.chargerEligible
      : runtimeRecord.chargerEligible !== undefined
        ? Boolean(runtimeRecord.chargerEligible)
        : engineGrade === 9;

  const capabilities = Object.freeze({
    dualEligible,
    dualBoostAuto,
    chargerEligible,
    exceedEnabled: instAccelGaugeLengthVal > 0,
    useTransformBooster: runtimeRecord.useTransformBooster === true,
    useExtendedAfterBooster: runtimeRecord.useExtendedAfterBooster === true,
    useExtendedAfterBoosterMore: runtimeRecord.useExtendedAfterBoosterMore === true,
    motorcycle: runtimeRecord.motorcycleType === true || runtimeRecord.motorcycleType === 1,
    isTransformAutoCharge:
      runtimeRecord.isTransformAutoCharge === undefined ||
      runtimeRecord.isTransformAutoCharge === null ||
      runtimeRecord.isTransformAutoCharge === true ||
      runtimeRecord.isTransformAutoCharge === 1,
  });

  return Object.freeze({
    schema: ARENA_VEHICLE_SPEC_SCHEMA,
    kartId: String(kartId || spec.id || "demo_kart"),
    mass,
    speedSlotCapacity,
    engineGrade,
    itemId,
    halfExtents: Object.freeze([hx, hy, hz]),
    geometry: Object.freeze({
      halfWidth: hx,
      halfLength: hy,
      halfHeight: hz,
    }),
    capabilities,
    core: coreRecord,
    runtime: runtimeRecord,
  });
}

export const ARENA_ENGINE_IDS = Object.freeze({
  PRIMARY: "rekart_phys",
  SECONDARY: "kartsim",
});

export const ARENA_SUPPORTED_ENGINE_IDS = Object.freeze([
  ARENA_ENGINE_IDS.PRIMARY,
  ARENA_ENGINE_IDS.SECONDARY,
]);

/**
 * Single source of truth for Arena start-line reset options.
 *
 * Official BYOA pack tracks (`fromByoaPack === true`) default to the official
 * standing-start GO template (`standingGoTemplate: true, seedStartLine: true`),
 * arming the official `startBoost` window at `t = 0` uniformly across AI Time Trials,
 * 8-car Battles (slots 0..7), native TAS replays, local `verify`, 3D Replay Workbench,
 * CPU/GPU VecEnvs, and `.rkpack` export.
 *
 * Synthetic non-BYOA floor tracks (`fromByoaPack === false`) or explicit
 * `standingStart: false` replays fall back to `immediateRelease: true`.
 * Secondary BYOE engines (`kartsim`) receive `startPose` directly.
 */
export function resolveArenaCarResetOptions({
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  startPose = undefined,
  fromByoaPack = false,
  standingStart = true,
  preGoSettleMs = undefined,
  sceneClockAtGoMs = undefined,
} = {}) {
  if (engineId !== ARENA_ENGINE_IDS.PRIMARY) {
    return startPose;
  }
  const posePart = startPose !== undefined && startPose !== null ? { startPose } : {};
  if (standingStart && fromByoaPack) {
    const settlePart =
      preGoSettleMs !== undefined && preGoSettleMs !== null
        ? { preGoSettleMs }
        : {};
    const sceneClockPart =
      sceneClockAtGoMs !== undefined && sceneClockAtGoMs !== null
        ? { sceneClockAtGoMs }
        : {};
    return {
      ...posePart,
      standingGoTemplate: true,
      seedStartLine: true,
      ...settlePart,
      ...sceneClockPart,
    };
  }
  return { ...posePart, immediateRelease: true };
}

// Native 7-bit control mask aligned with ReKart Arena v2 (`0x7F`).
export const ARENA_CONTROL_BITS = Object.freeze({
  UP: 1 << 0,
  DOWN: 1 << 1,
  LEFT: 1 << 2,
  RIGHT: 1 << 3,
  SHIFT: 1 << 4,
  CTRL: 1 << 5,
  EXCEED_X: 1 << 6,
  MASK: 0x7f,
});

const SQRT1_2 = Math.SQRT1_2;

/**
 * Right-handed orthogonal bijection from ReKart Z-up `(x, y, z)` to Y-up `(x, z, -y)`
 * (rotation by -90 deg about +X; determinant = +1).
 */
export function zUpToYUpVec3(v) {
  return [Number(v[0]) || 0, Number(v[2]) || 0, -(Number(v[1]) || 0)];
}

/**
 * Exact inverse bijection from Y-up `(x, y, z)` to ReKart Z-up `(x, -z, y)`
 * (rotation by +90 deg about +X; determinant = +1).
 */
export function yUpToZUpVec3(v) {
  return [Number(v[0]) || 0, -(Number(v[2]) || 0), Number(v[1]) || 0];
}

function quatMulWxyz(a, b) {
  const [aw, ax, ay, az] = a;
  const [bw, bx, by, bz] = b;
  return [
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
  ];
}

export function quatNormalizeWxyz(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len <= 1e-12) return [1, 0, 0, 0];
  const inv = 1 / len;
  const nz = (v) => (v === 0 ? 0 : v);
  return [nz(q[0] * inv), nz(q[1] * inv), nz(q[2] * inv), nz(q[3] * inv)];
}

/**
 * Canonicalize `[w, x, y, z]` double-cover sign (`q` vs `-q`) without altering
 * IEEE-754 mantissa bits: flips sign iff the first non-zero component is negative.
 */
export function canonicalizeQuatSignWxyz(q) {
  if (!Array.isArray(q) || q.length < 4) return [1, 0, 0, 0];
  const nz = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? (n === 0 ? 0 : n) : 0;
  };
  const w = nz(q[0]);
  const x = nz(q[1]);
  const y = nz(q[2]);
  const z = nz(q[3]);
  let flip = false;
  if (w !== 0) flip = w < 0;
  else if (x !== 0) flip = x < 0;
  else if (y !== 0) flip = y < 0;
  else if (z !== 0) flip = z < 0;
  return flip
    ? [w === 0 ? 0 : -w, x === 0 ? 0 : -x, y === 0 ? 0 : -y, z === 0 ? 0 : -z]
    : [w, x, y, z];
}

function buildRefQuatTargets(refGoQuatWxyz) {
  if (!Array.isArray(refGoQuatWxyz) || refGoQuatWxyz.length < 4) return null;
  const w = Number(refGoQuatWxyz[0]);
  const x = Number(refGoQuatWxyz[1]);
  const y = Number(refGoQuatWxyz[2]);
  const z = Number(refGoQuatWxyz[3]);
  if (!Number.isFinite(w) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }
  const len = Math.hypot(w, x, y, z);
  if (!Number.isFinite(len) || len < 0.5 || len > 1.5) return null;
  const raw = [w, x, y, z];
  return {
    direct: canonicalizeQuatSignWxyz(raw),
    norm: canonicalizeQuatSignWxyz(quatNormalizeWxyz(raw)),
  };
}

/**
 * Exact 0-ULP-capable chord error between a raw float32 WASM orientation and a
 * `.ksvx` frame-0 quaternion (matching both single-pass `quatNormalizeWxyz`
 * float64 exports and raw float32 exports identically at `0`).
 */
export function computeSettleQuatChordError(rawF32Quat, refTargetsOrQuat) {
  const refTargets =
    refTargetsOrQuat && refTargetsOrQuat.direct && refTargetsOrQuat.norm
      ? refTargetsOrQuat
      : buildRefQuatTargets(refTargetsOrQuat);
  if (!refTargets) return Infinity;
  const c = canonicalizeQuatSignWxyz(quatNormalizeWxyz(rawF32Quat));
  const dDirect = Math.hypot(
    c[0] - refTargets.direct[0],
    c[1] - refTargets.direct[1],
    c[2] - refTargets.direct[2],
    c[3] - refTargets.direct[3],
  );
  if (dDirect === 0) return 0;
  const dNorm = Math.hypot(
    c[0] - refTargets.norm[0],
    c[1] - refTargets.norm[1],
    c[2] - refTargets.norm[2],
    c[3] - refTargets.norm[3],
  );
  return dDirect <= dNorm ? dDirect : dNorm;
}

function isFlatStationarySettleSnapshot(snap) {
  if (!snap || !Array.isArray(snap.up)) return false;
  if (snap.up[0] !== 0 || snap.up[1] !== 0 || snap.up[2] !== 1) return false;
  if (Array.isArray(snap.angularVelocity)) {
    if (
      snap.angularVelocity[0] !== 0 ||
      snap.angularVelocity[1] !== 0 ||
      snap.angularVelocity[2] !== 0
    ) {
      return false;
    }
  }
  return true;
}

function collectOddNeighborCandidates(evenErrs, minMs, maxMs, stepMs, maxMinima = 4) {
  const n = evenErrs.length;
  const localMinima = [];
  for (let i = 0; i < n; i += 1) {
    const e = evenErrs[i];
    const leftOk = i === 0 || e <= evenErrs[i - 1];
    const rightOk = i === n - 1 || e <= evenErrs[i + 1];
    if (leftOk && rightOk) {
      localMinima.push({ idx: i, err: e });
    }
  }
  localMinima.sort((a, b) => a.err - b.err || a.idx - b.idx);
  const oddSet = new Set();
  const limit = Math.min(maxMinima, localMinima.length);
  for (let k = 0; k < limit; k += 1) {
    const baseMs = minMs + localMinima[k].idx * stepMs;
    if (baseMs - 1 >= minMs) oddSet.add(baseMs - 1);
    if (baseMs + 1 <= maxMs) oddSet.add(baseMs + 1);
  }
  return Array.from(oddSet);
}

/**
 * Single source of truth for zero-format-change slope pre-GO settle phase auto-probing.
 *
 * Tier 0 (0 ms extra): 3000 ms default reset; short-circuits immediately when `chordErr === 0`
 *                      or when the starting grid is flat stationary (`up == [0, 0, 1]`).
 * Tier 1 (< 5 ms)    : 7000 ms single-player Time Attack benchmark; short-circuits when `chordErr === 0`.
 * Tier 2 (~15-25 ms) : Single-pass `2 ms` scan across `[minMs, maxMs]` + `+1 ms` odd neighbors around
 *                      the sharpest local minima. Falls back cleanly to `3000 ms` if `refGoQuatWxyz`
 *                      lies outside `ARENA_MAX_SETTLE_MANIFOLD_CHORD`.
 *
 * Leaves `engine` / `backend` deterministically reset at the selected `preGoSettleMs`
 * (with `obstacleClock` preserved at official `3000 ms`).
 */
export function probeStandingGoSettleMs({
  engine = null,
  backend = null,
  startPose = undefined,
  skipStartSnap = false,
  seedStartLine = true,
  refGoQuatWxyz = null,
  minMs = ARENA_MIN_PRE_GO_SETTLE_MS,
  maxMs = ARENA_MAX_PRE_GO_SETTLE_MS,
  onReset = null,
} = {}) {
  const b = backend || (engine && engine.backend) || null;
  if (!b) {
    throw new Error("probeStandingGoSettleMs requires an initialized Arena engine or rekart_physBackend");
  }
  const doReset = (settleMs) => {
    const opts = {
      ...(startPose !== undefined && startPose !== null ? { startPose } : {}),
      ...(skipStartSnap ? { skipStartSnap: true } : {}),
      standingGoTemplate: true,
      seedStartLine: Boolean(seedStartLine),
      preGoSettleMs: settleMs,
    };
    if (typeof onReset === "function") {
      return onReset(opts, settleMs);
    }
    if (engine && typeof engine.reset === "function") {
      return engine.reset(opts);
    }
    b.reset(opts);
    return b.snapshot();
  };

  const refTargets = buildRefQuatTargets(refGoQuatWxyz);
  const frame3000 = doReset(ARENA_DEFAULT_PRE_GO_SETTLE_MS);
  if (!refTargets) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "no-ref",
      chordErr: null,
      matched: false,
      initialFrame: frame3000,
    };
  }

  const snap3000 = b.snapshot();
  const err3000 = computeSettleQuatChordError(snap3000.orientation, refTargets);
  if (err3000 === 0) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "tier0-exact",
      chordErr: 0,
      matched: true,
      initialFrame: frame3000,
    };
  }
  if (isFlatStationarySettleSnapshot(snap3000)) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "tier0-flat",
      chordErr: err3000,
      matched: err3000 <= ARENA_MAX_SETTLE_MANIFOLD_CHORD,
      initialFrame: frame3000,
    };
  }
  if (err3000 > ARENA_PLACEHOLDER_QUAT_GATE_CHORD) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "unmatched-placeholder",
      chordErr: err3000,
      matched: false,
      initialFrame: frame3000,
    };
  }

  let bestMs = ARENA_DEFAULT_PRE_GO_SETTLE_MS;
  let bestErr = err3000;

  if (ARENA_TA_IDEAL_PRE_GO_SETTLE_MS >= minMs && ARENA_TA_IDEAL_PRE_GO_SETTLE_MS <= maxMs) {
    const frame7000 = doReset(ARENA_TA_IDEAL_PRE_GO_SETTLE_MS);
    const snap7000 = b.snapshot();
    const err7000 = computeSettleQuatChordError(snap7000.orientation, refTargets);
    if (err7000 === 0) {
      return {
        preGoSettleMs: ARENA_TA_IDEAL_PRE_GO_SETTLE_MS,
        tier: "tier1-exact",
        chordErr: 0,
        matched: true,
        initialFrame: frame7000,
      };
    }
    if (err7000 < bestErr) {
      bestErr = err7000;
      bestMs = ARENA_TA_IDEAL_PRE_GO_SETTLE_MS;
    }
  }

  if (typeof b.scanStandingGoSettleWindow === "function") {
    const stepMs = 2;
    const count = Math.floor((maxMs - minMs) / stepMs) + 1;
    const evenErrs = new Float64Array(count);
    evenErrs.fill(Infinity);
    let exactHit = false;
    b.scanStandingGoSettleWindow({
      minMs,
      maxMs,
      stepMs,
      startPose,
      skipStartSnap,
      onSample: (ms, qRaw) => {
        const err = computeSettleQuatChordError(qRaw, refTargets);
        const idx = Math.trunc((ms - minMs) / stepMs);
        if (idx >= 0 && idx < count) evenErrs[idx] = err;
        if (err < bestErr) {
          bestErr = err;
          bestMs = ms;
        }
        if (err === 0) {
          exactHit = true;
          return true;
        }
        return false;
      },
    });

    if (!exactHit && bestErr > 0) {
      const oddCandidates = collectOddNeighborCandidates(evenErrs, minMs, maxMs, stepMs, 4);
      for (let i = 0; i < oddCandidates.length; i += 1) {
        const candMs = oddCandidates[i];
        doReset(candMs);
        const snapOdd = b.snapshot();
        const errOdd = computeSettleQuatChordError(snapOdd.orientation, refTargets);
        if (errOdd < bestErr) {
          bestErr = errOdd;
          bestMs = candMs;
          if (errOdd === 0) break;
        }
      }
    }
  }

  if (bestErr > ARENA_MAX_SETTLE_MANIFOLD_CHORD) {
    const fallbackFrame = doReset(ARENA_DEFAULT_PRE_GO_SETTLE_MS);
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "unmatched-manifold",
      chordErr: err3000,
      matched: false,
      initialFrame: fallbackFrame,
    };
  }

  const finalFrame = doReset(bestMs);
  return {
    preGoSettleMs: bestMs,
    tier: bestErr === 0 ? "tier2-exact" : "tier2-nearest",
    chordErr: bestErr,
    matched: true,
    initialFrame: finalFrame,
  };
}

/**
 * Event-loop-sliced async variant of `probeStandingGoSettleMs` for browser
 * Replay Theater hydration.
 */
export async function probeStandingGoSettleMsAsync({
  engine = null,
  backend = null,
  startPose = undefined,
  skipStartSnap = false,
  seedStartLine = true,
  refGoQuatWxyz = null,
  minMs = ARENA_MIN_PRE_GO_SETTLE_MS,
  maxMs = ARENA_MAX_PRE_GO_SETTLE_MS,
  sliceBudgetMs = 4,
  shouldAbort = null,
  onReset = null,
} = {}) {
  const b = backend || (engine && engine.backend) || null;
  if (!b) {
    throw new Error("probeStandingGoSettleMsAsync requires an initialized Arena engine or rekart_physBackend");
  }
  const doReset = (settleMs) => {
    const opts = {
      ...(startPose !== undefined && startPose !== null ? { startPose } : {}),
      ...(skipStartSnap ? { skipStartSnap: true } : {}),
      standingGoTemplate: true,
      seedStartLine: Boolean(seedStartLine),
      preGoSettleMs: settleMs,
    };
    if (typeof onReset === "function") {
      return onReset(opts, settleMs);
    }
    if (engine && typeof engine.reset === "function") {
      return engine.reset(opts);
    }
    b.reset(opts);
    return b.snapshot();
  };

  const refTargets = buildRefQuatTargets(refGoQuatWxyz);
  const frame3000 = doReset(ARENA_DEFAULT_PRE_GO_SETTLE_MS);
  if (!refTargets) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "no-ref",
      chordErr: null,
      matched: false,
      aborted: false,
      initialFrame: frame3000,
    };
  }

  const snap3000 = b.snapshot();
  const err3000 = computeSettleQuatChordError(snap3000.orientation, refTargets);
  if (err3000 === 0) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "tier0-exact",
      chordErr: 0,
      matched: true,
      aborted: false,
      initialFrame: frame3000,
    };
  }
  if (isFlatStationarySettleSnapshot(snap3000)) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "tier0-flat",
      chordErr: err3000,
      matched: err3000 <= ARENA_MAX_SETTLE_MANIFOLD_CHORD,
      aborted: false,
      initialFrame: frame3000,
    };
  }
  if (err3000 > ARENA_PLACEHOLDER_QUAT_GATE_CHORD) {
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "unmatched-placeholder",
      chordErr: err3000,
      matched: false,
      aborted: false,
      initialFrame: frame3000,
    };
  }

  let bestMs = ARENA_DEFAULT_PRE_GO_SETTLE_MS;
  let bestErr = err3000;

  if (ARENA_TA_IDEAL_PRE_GO_SETTLE_MS >= minMs && ARENA_TA_IDEAL_PRE_GO_SETTLE_MS <= maxMs) {
    if (typeof shouldAbort === "function" && shouldAbort()) {
      return { preGoSettleMs: bestMs, tier: "aborted", chordErr: bestErr, matched: false, aborted: true, initialFrame: frame3000 };
    }
    const frame7000 = doReset(ARENA_TA_IDEAL_PRE_GO_SETTLE_MS);
    const snap7000 = b.snapshot();
    const err7000 = computeSettleQuatChordError(snap7000.orientation, refTargets);
    if (err7000 === 0) {
      return {
        preGoSettleMs: ARENA_TA_IDEAL_PRE_GO_SETTLE_MS,
        tier: "tier1-exact",
        chordErr: 0,
        matched: true,
        aborted: false,
        initialFrame: frame7000,
      };
    }
    if (err7000 < bestErr) {
      bestErr = err7000;
      bestMs = ARENA_TA_IDEAL_PRE_GO_SETTLE_MS;
    }
  }

  if (typeof b.scanStandingGoSettleWindowSliced === "function") {
    const stepMs = 2;
    const count = Math.floor((maxMs - minMs) / stepMs) + 1;
    const evenErrs = new Float64Array(count);
    evenErrs.fill(Infinity);
    let exactHit = false;
    const scanRes = await b.scanStandingGoSettleWindowSliced({
      minMs,
      maxMs,
      stepMs,
      startPose,
      skipStartSnap,
      sliceBudgetMs,
      shouldAbort,
      onSample: (ms, qRaw) => {
        const err = computeSettleQuatChordError(qRaw, refTargets);
        const idx = Math.trunc((ms - minMs) / stepMs);
        if (idx >= 0 && idx < count) evenErrs[idx] = err;
        if (err < bestErr) {
          bestErr = err;
          bestMs = ms;
        }
        if (err === 0) {
          exactHit = true;
          return true;
        }
        return false;
      },
    });
    if (scanRes && scanRes.aborted) {
      return { preGoSettleMs: bestMs, tier: "aborted", chordErr: bestErr, matched: false, aborted: true, initialFrame: null };
    }

    if (!exactHit && bestErr > 0) {
      const oddCandidates = collectOddNeighborCandidates(evenErrs, minMs, maxMs, stepMs, 4);
      for (let i = 0; i < oddCandidates.length; i += 1) {
        if (typeof shouldAbort === "function" && shouldAbort()) {
          return { preGoSettleMs: bestMs, tier: "aborted", chordErr: bestErr, matched: false, aborted: true, initialFrame: null };
        }
        const candMs = oddCandidates[i];
        doReset(candMs);
        const snapOdd = b.snapshot();
        const errOdd = computeSettleQuatChordError(snapOdd.orientation, refTargets);
        if (errOdd < bestErr) {
          bestErr = errOdd;
          bestMs = candMs;
          if (errOdd === 0) break;
        }
      }
    }
  }

  if (bestErr > ARENA_MAX_SETTLE_MANIFOLD_CHORD) {
    const fallbackFrame = doReset(ARENA_DEFAULT_PRE_GO_SETTLE_MS);
    return {
      preGoSettleMs: ARENA_DEFAULT_PRE_GO_SETTLE_MS,
      tier: "unmatched-manifold",
      chordErr: err3000,
      matched: false,
      aborted: false,
      initialFrame: fallbackFrame,
    };
  }

  const finalFrame = doReset(bestMs);
  return {
    preGoSettleMs: bestMs,
    tier: bestErr === 0 ? "tier2-exact" : "tier2-nearest",
    chordErr: bestErr,
    matched: true,
    aborted: false,
    initialFrame: finalFrame,
  };
}

/** Convert canonical `[w, x, y, z]` quaternion to `[x, y, z, w]`. */
export function wxyzToXyzw(q) {
  const n = quatNormalizeWxyz(q);
  return [n[1], n[2], n[3], n[0]];
}

/** Convert `[x, y, z, w]` quaternion to canonical `[w, x, y, z]`. */
export function xyzwToWxyz(q) {
  return quatNormalizeWxyz([
    Number(q[3]) || 0,
    Number(q[0]) || 0,
    Number(q[1]) || 0,
    Number(q[2]) || 0,
  ]);
}

// Q_Z_TO_Y = rotX(-pi/2) in [w, x, y, z]; Q_Y_TO_Z = rotX(+pi/2) = conj(Q_Z_TO_Y)
const Q_Z_TO_Y = [SQRT1_2, -SQRT1_2, 0, 0];
const Q_Y_TO_Z = [SQRT1_2, SQRT1_2, 0, 0];

/**
 * Conjugate a Z-up quaternion `[w, x, y, z]` into Y-up space: `q' = R * q * R^-1`.
 */
export function zUpToYUpQuat(q) {
  return quatNormalizeWxyz(quatMulWxyz(quatMulWxyz(Q_Z_TO_Y, q), Q_Y_TO_Z));
}

/**
 * Conjugate a Y-up quaternion `[w, x, y, z]` back into Z-up space: `q = R^-1 * q' * R`.
 */
export function yUpToZUpQuat(q) {
  return quatNormalizeWxyz(quatMulWxyz(quatMulWxyz(Q_Y_TO_Z, q), Q_Z_TO_Y));
}

export function isSupportedArenaEngineId(engineId) {
  return ARENA_SUPPORTED_ENGINE_IDS.includes(engineId);
}

export function assertSupportedArenaEngineId(engineId) {
  if (!isSupportedArenaEngineId(engineId)) {
    throw new Error(
      `Unsupported Arena engineId "${engineId}" (expected one of: ${ARENA_SUPPORTED_ENGINE_IDS.join(", ")})`
    );
  }
}

/**
 * Decode the unified 7-bit Arena control mask into `rekart_physBackend.setInput()` shape.
 * Convention: native right-handed polarity (`LEFT -> steer = +1`, `RIGHT -> steer = -1`,
 * flipped only when `mirrorX === true`).
 */
export function decodeArenaInputMaskToRekartPhys(mask7Bit, { finished = false, mirrorX = false } = {}) {
  const mask = (Number(mask7Bit) | 0) & ARENA_CONTROL_BITS.MASK;
  const leftDown = Boolean(mask & ARENA_CONTROL_BITS.LEFT);
  const rightDown = Boolean(mask & ARENA_CONTROL_BITS.RIGHT);
  const steer = mirrorX
    ? (rightDown ? 1 : 0) - (leftDown ? 1 : 0)
    : (leftDown ? 1 : 0) - (rightDown ? 1 : 0);
  return {
    throttle: Boolean(mask & ARENA_CONTROL_BITS.UP),
    reverse: Boolean(mask & ARENA_CONTROL_BITS.DOWN),
    steer,
    leftDown,
    rightDown,
    drift: Boolean(mask & ARENA_CONTROL_BITS.SHIFT),
    boost: Boolean(mask & ARENA_CONTROL_BITS.CTRL),
    exceed: Boolean(mask & ARENA_CONTROL_BITS.EXCEED_X),
    finished: Boolean(finished),
  };
}

/**
 * Normalize and validate a canonical Z-up `PublicFrameState` emitted by any Arena engine.
 * Orientation is canonical `[w, x, y, z]` (identity `[1, 0, 0, 0]`).
 */
const F32_MAX_FINITE = 3.4028234663852886e38;

function sanitizeJsonGaugePending(value) {
  const n = Number(value);
  if (n === Infinity) return F32_MAX_FINITE;
  return Number.isFinite(n) ? n : 0;
}

export function normalizePublicFrameState(raw, { engineId, engineSha256 = "" } = {}) {
  assertSupportedArenaEngineId(engineId);
  const src = raw && typeof raw === "object" ? raw : {};
  const vec3 = (arr, fallback = [0, 0, 0]) =>
    Array.isArray(arr) && arr.length >= 3
      ? [Number(arr[0]) || 0, Number(arr[1]) || 0, Number(arr[2]) || 0]
      : fallback;
  const quat = (arr) =>
    Array.isArray(arr) && arr.length >= 4
      ? quatNormalizeWxyz([
          Number(arr[0]) || 0,
          Number(arr[1]) || 0,
          Number(arr[2]) || 0,
          Number(arr[3]) || 0,
        ])
      : [1, 0, 0, 0];

  return {
    schema: ARENA_PUBLIC_FRAME_SCHEMA,
    contractVersion: ARENA_ENGINE_CONTRACT_VERSION,
    engineId,
    engineSha256: String(engineSha256 || ""),
    stepDtMs: Number(src.stepDtMs) > 0 ? Number(src.stepDtMs) : ARENA_STEP_DT_MS,
    timeMs: Number(src.timeMs) || 0,
    position: vec3(src.position),
    orientation: quat(src.orientation),
    velocity: vec3(src.velocity),
    angularVelocity: vec3(src.angularVelocity),
    forward: vec3(src.forward, [0, 1, 0]),
    right: vec3(src.right, [1, 0, 0]),
    up: vec3(src.up, [0, 0, 1]),
    forwardSpeed: Number(src.forwardSpeed) || 0,
    lateralSpeed: Number(src.lateralSpeed) || 0,
    speedKmh: Number(src.speedKmh) || 0,
    grounded: Boolean(src.grounded),
    drifting: Boolean(src.drifting),
    driftSlipActive: src.driftSlipActive !== undefined ? Boolean(src.driftSlipActive) : Boolean(src.drifting),
    driftGauge: Number.isFinite(Number(src.driftGauge)) ? Number(src.driftGauge) : 0,
    driftGaugeCommitted: Number.isFinite(Number(src.driftGaugeCommitted)) ? Number(src.driftGaugeCommitted) : 0,
    driftGaugePending: sanitizeJsonGaugePending(src.driftGaugePending),
    nitroSlots: Number(src.nitroSlots) || 0,
    boostActive: Boolean(src.boostActive),
    boostRemainingMs: Number(src.boostRemainingMs) || 0,
    miniBoostReady: Boolean(src.miniBoostReady),
    miniBoostWindowMs: Number(src.miniBoostWindowMs) || 0,
    miniBoostActiveMs: Number(src.miniBoostActiveMs) || 0,
    dualBoostActive: Boolean(src.dualBoostActive),
    wallContact: Boolean(src.wallContact),
    wallContactCount: Number(src.wallContactCount) || 0,
    groundSurfaceCode: Number(src.groundSurfaceCode) || 0,
    groundEventKind: Number(src.groundEventKind) || 0,
    courseElementId: Number.isInteger(Number(src.courseElementId)) ? Number(src.courseElementId) : -1,
    steerAngleRad: Number(src.steerAngleRad) || 0,
    exceedGauge: Number(src.exceedGauge) || 0,
    exceedActive: Boolean(src.exceedActive),
    exceedUsable: Boolean(src.exceedUsable),
    chargerActive: Boolean(src.chargerActive),
    chargerRemainingMs: Math.max(0, Number(src.chargerRemainingMs) || 0),
    chargerCount: Math.max(0, Math.trunc(Number(src.chargerCount) || 0)),
    lap: Number(src.lap) || 0,
    lapProgress: Number(src.lapProgress) || 0,
    finished: Boolean(src.finished),
  };
}

/**
 * Guard against cross-engine leaderboard / replay mixing.
 * `rekart_phys` and `kartsim` occupy strictly separate leaderboards.
 */
export function assertSameEngineLeaderboard(entryA, entryB) {
  const idA = entryA && entryA.engineId;
  const idB = entryB && entryB.engineId;
  assertSupportedArenaEngineId(idA);
  assertSupportedArenaEngineId(idB);
  if (idA !== idB) {
    throw new Error(
      `Cross-engine leaderboard comparison forbidden: "${idA}" cannot be mixed with "${idB}"`
    );
  }
  return idA;
}

/**
 * Resolve the canonical leaderboard partition key for a given engine + event mode.
 */
export function resolveArenaLeaderboardId(engineId, boardKey) {
  assertSupportedArenaEngineId(engineId);
  const cleanKey = String(boardKey || "").trim();
  if (!cleanKey) {
    throw new Error("resolveArenaLeaderboardId requires a non-empty boardKey");
  }
  return `${engineId}:${cleanKey}`;
}

function dot3(a, b) {
  return (a[0] * b[0]) + (a[1] * b[1]) + (a[2] * b[2]);
}

function formatFastPublicFrame(raw, resolvedSha) {
  return {
    schema: ARENA_PUBLIC_FRAME_SCHEMA,
    contractVersion: ARENA_ENGINE_CONTRACT_VERSION,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: resolvedSha,
    stepDtMs: raw.stepDtMs,
    timeMs: raw.timeMs,
    position: raw.position,
    orientation: quatNormalizeWxyz(raw.orientation),
    velocity: raw.velocity,
    angularVelocity: raw.angularVelocity,
    forward: raw.forward,
    right: raw.right,
    up: raw.up,
    forwardSpeed: raw.forwardSpeed,
    lateralSpeed: raw.lateralSpeed,
    speedKmh: raw.speedKmh,
    grounded: raw.grounded,
    drifting: raw.drifting,
    driftSlipActive: raw.driftSlipActive !== undefined ? raw.driftSlipActive : raw.drifting,
    driftGauge: Number.isFinite(Number(raw.driftGauge)) ? Number(raw.driftGauge) : 0,
    driftGaugeCommitted: Number.isFinite(Number(raw.driftGaugeCommitted)) ? Number(raw.driftGaugeCommitted) : 0,
    driftGaugePending: sanitizeJsonGaugePending(raw.driftGaugePending),
    nitroSlots: raw.nitroSlots,
    boostActive: raw.boostActive,
    boostRemainingMs: raw.boostRemainingMs,
    miniBoostReady: raw.miniBoostReady,
    miniBoostWindowMs: raw.miniBoostWindowMs,
    miniBoostActiveMs: raw.miniBoostActiveMs,
    dualBoostActive: raw.dualBoostActive,
    wallContact: raw.wallContact,
    wallContactCount: raw.wallContactCount,
    groundSurfaceCode: raw.groundSurfaceCode,
    groundEventKind: raw.groundEventKind,
    courseElementId: raw.courseElementId,
    steerAngleRad: raw.steerAngleRad,
    exceedGauge: raw.exceedGauge,
    exceedActive: raw.exceedActive,
    exceedUsable: Boolean(raw.exceedUsable),
    chargerActive: Boolean(raw.chargerActive),
    chargerRemainingMs: Math.max(0, Number(raw.chargerRemainingMs) || 0),
    chargerCount: Math.max(0, Math.trunc(Number(raw.chargerCount) || 0)),
    lap: raw.lap,
    lapProgress: raw.lapProgress,
    finished: raw.finished,
  };
}

function mapRekartPhysSnapshotToPublicFrame(backend, { engineSha256, stepDtMs }) {
  const snap = backend && typeof backend.snapshot === "function" ? backend.snapshot() : null;
  const telem = backend && typeof backend.aiTelemetry === "function" ? backend.aiTelemetry() : null;
  const stepSnap = backend && typeof backend.lastStep === "function" ? backend.lastStep() : null;
  const item = backend && typeof backend.gaugeItem === "function" ? backend.gaugeItem() : null;
  const health = backend && typeof backend.health === "function" ? backend.health() : null;

  const s = snap && typeof snap === "object" ? snap : {};
  const vel = Array.isArray(s.velocity) && s.velocity.length >= 3 ? s.velocity : [0, 0, 0];
  const fwd = Array.isArray(s.forward) && s.forward.length >= 3 ? s.forward : [0, 1, 0];
  const rgt = Array.isArray(s.right) && s.right.length >= 3 ? s.right : [1, 0, 0];
  const up = Array.isArray(s.up) && s.up.length >= 3 ? s.up : [0, 0, 1];
  const speedMps = Number.isFinite(Number(s.speed)) ? Number(s.speed) : Math.hypot(vel[0], vel[1], vel[2]);

  const timeMs = Number.isFinite(Number(s.raceTimeMs))
    ? Number(s.raceTimeMs)
    : (stepSnap && stepSnap.frame && Number.isFinite(Number(stepSnap.frame.timeMs))
      ? Number(stepSnap.frame.timeMs)
      : 0);

  let driftGauge = 0;
  if (Number.isFinite(Number(s.boostGauge))) {
    driftGauge = Number(s.boostGauge);
  } else if (telem && Number(telem.gaugeCap) > 0) {
    const cap = Number(telem.gaugeCap);
    const sum = (Number(telem.gaugeCommitted) || 0) + (Number(telem.gaugePending) || 0);
    driftGauge = Math.min(cap, Number.isFinite(sum) ? sum : (sum === Infinity ? cap : 0));
  }

  let nitroSlots = 0;
  if (telem && Number.isFinite(Number(telem.nitroItems))) {
    nitroSlots = Number(telem.nitroItems);
  } else if (item && item.ok && Number.isFinite(Number(item.items))) {
    nitroSlots = Number(item.items);
  } else if (Number.isFinite(Number(s.boosterCount))) {
    nitroSlots = Number(s.boosterCount);
  }

  const miniBoostWindowS = telem
    ? (Number(telem.instantBoostOpportunityS) || 0)
    : (Number(s.instantBoostOpportunityTimer) || 0);
  const miniBoostReady = miniBoostWindowS > 0;
  const miniBoostActiveS = telem ? (Number(telem.instantBoostActiveS) || 0) : 0;
  const boostRemainingMs = telem ? (Number(telem.boostRemainingMs) || 0) : 0;
  const dualBoostActive = Boolean(telem && telem.dualActive);
  const wallContactCount = telem ? (Number(telem.wallContacts) || 0) : 0;
  const wallContact = Boolean((telem && telem.wallEventFired) || wallContactCount > 0);
  const groundSurfaceCode = telem ? (Number(telem.surfaceLastCode) || 0) : 0;
  const groundEventKind = telem ? (Number(telem.surfaceLastKind) || 0) : 0;
  const steerAngleRad = telem && Number.isFinite(Number(telem.steerAngleRad)) ? Number(telem.steerAngleRad) : 0;
  let courseElementId = telem && Number.isInteger(telem.railCurrentElement) ? telem.railCurrentElement : -1;

  const resolvedSha = engineSha256 || (health && typeof health.sha256 === "string" ? health.sha256 : "");

  // When an official v8/v9 course graph is active in the core, compute smooth [0, 1]
  // per-lap progress from `(element + intraElementArcFrac) / totalElements`;
  // otherwise keep legacy `s.advance`.
  let lapProgress = Number.isFinite(Number(s.advance)) ? Number(s.advance) : 0;
  const railHealth = health && health.rail;
  if (
    railHealth &&
    railHealth.graphAvailable === true &&
    Number(railHealth.graphElementCount) > 0 &&
    Number.isInteger(railHealth.graphCurrentElement) &&
    railHealth.graphCurrentElement >= 0
  ) {
    const continuous =
      backend && typeof backend.computeRailLapProgress === "function"
        ? backend.computeRailLapProgress(s.position, Boolean(s.finished), railHealth.graphCurrentElement)
        : undefined;
    lapProgress = Number.isFinite(continuous)
      ? continuous
      : (s.finished
          ? 1.0
          : Math.max(0, Math.min(0.9999, railHealth.graphCurrentElement / railHealth.graphElementCount)));
    if (courseElementId < 0) {
      courseElementId = railHealth.graphCurrentElement;
    }
  }

  const hasLastStepApi = Boolean(backend && typeof backend.lastStep === "function");
  const liveStepCleared = hasLastStepApi && stepSnap === null;
  const driftSlipActive = Boolean(telem ? telem.driftSlip : s.driftSlip);
  const driftGaugeCommitted = !liveStepCleared && telem && Number.isFinite(Number(telem.gaugeCommitted))
    ? Number(telem.gaugeCommitted)
    : (Number.isFinite(Number(s.boostGaugeCommitted)) ? Number(s.boostGaugeCommitted) : 0);
  const driftGaugePending = !liveStepCleared && telem && (Number.isFinite(Number(telem.gaugePending)) || Number(telem.gaugePending) === Infinity)
    ? sanitizeJsonGaugePending(telem.gaugePending)
    : sanitizeJsonGaugePending(s.gaugePending);
  const exceedGauge = telem && Number.isFinite(Number(telem.exceedGauge))
    ? Number(telem.exceedGauge)
    : (Number.isFinite(Number(s.exceedGauge)) ? Number(s.exceedGauge) : 0);
  const exceedActive = Boolean(telem && telem.exceedActive !== undefined ? telem.exceedActive : s.exceedActive);
  const exceedUsable = Boolean(telem && telem.exceedUsable !== undefined ? telem.exceedUsable : s.exceedUsable);
  const chargerActive = Boolean(telem && telem.chargerActive !== undefined ? telem.chargerActive : s.chargerActive);
  const chargerRemainingMs = telem && Number.isFinite(Number(telem.chargerRemainingMs))
    ? Math.max(0, Number(telem.chargerRemainingMs))
    : (Number.isFinite(Number(s.chargerRemainingMs)) ? Math.max(0, Number(s.chargerRemainingMs)) : 0);
  const rawChargerCount = telem && Number.isFinite(Number(telem.chargerFc4))
    ? Number(telem.chargerFc4)
    : (Number.isFinite(Number(s.chargerFc4))
      ? Number(s.chargerFc4)
      : (Number.isFinite(Number(s.chargerCount)) ? Number(s.chargerCount) : 0));
  const chargerCount = rawChargerCount > 0 ? Math.trunc(rawChargerCount) : 0;

  return normalizePublicFrameState(
    {
      stepDtMs,
      timeMs,
      position: s.position,
      orientation: s.orientation,
      velocity: vel,
      angularVelocity: s.angularVelocity,
      forward: fwd,
      right: rgt,
      up,
      forwardSpeed: dot3(vel, fwd),
      lateralSpeed: dot3(vel, rgt),
      speedKmh: speedMps * 3.6,
      grounded: Boolean(s.grounded),
      drifting: driftSlipActive,
      driftSlipActive,
      driftGauge,
      driftGaugeCommitted,
      driftGaugePending,
      nitroSlots,
      boostActive: Boolean(telem ? telem.boostActive : s.boostActive),
      boostRemainingMs,
      miniBoostReady,
      miniBoostWindowMs: miniBoostWindowS > 0 ? miniBoostWindowS * 1000 : 0,
      miniBoostActiveMs: miniBoostActiveS > 0 ? miniBoostActiveS * 1000 : 0,
      dualBoostActive,
      wallContact,
      wallContactCount,
      groundSurfaceCode,
      groundEventKind,
      courseElementId,
      steerAngleRad,
      exceedGauge,
      exceedActive,
      exceedUsable,
      chargerActive,
      chargerRemainingMs,
      chargerCount,
      lap: Number.isFinite(Number(s.lap)) ? Number(s.lap) : 0,
      lapProgress,
      finished: Boolean(s.finished),
    },
    { engineId: ARENA_ENGINE_IDS.PRIMARY, engineSha256: resolvedSha }
  );
}

function projectPointOnRouteSectionsZUp(point, routeSections) {
  if (!Array.isArray(routeSections) || routeSections.length === 0) {
    throw new Error("queryCourseNearest requires loaded routeSections topology");
  }
  const px = Number(point[0]) || 0;
  const py = Number(point[1]) || 0;
  const pz = Number(point[2]) || 0;
  let bestDist2 = Infinity;
  let best = null;
  let totalSegs = 0;

  for (let si = 0; si < routeSections.length; si += 1) {
    const sec = routeSections[si];
    const pts = Array.isArray(sec && sec.points) ? sec.points : [];
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      const abx = (Number(b[0]) || 0) - (Number(a[0]) || 0);
      const aby = (Number(b[1]) || 0) - (Number(a[1]) || 0);
      const abz = (Number(b[2]) || 0) - (Number(a[2]) || 0);
      const len2 = abx * abx + aby * aby + abz * abz;
      const t = len2 > 1e-12
        ? Math.max(0, Math.min(1, ((px - a[0]) * abx + (py - a[1]) * aby + (pz - a[2]) * abz) / len2))
        : 0;
      const cx = (Number(a[0]) || 0) + abx * t;
      const cy = (Number(a[1]) || 0) + aby * t;
      const cz = (Number(a[2]) || 0) + abz * t;
      const dx = px - cx;
      const dy = py - cy;
      const dz = pz - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDist2) {
        const len = Math.sqrt(len2) || 1;
        bestDist2 = d2;
        best = {
          sectionId: sec.id != null ? sec.id : si,
          segmentIndex: totalSegs,
          segmentT: t,
          point: [cx, cy, cz],
          tangent: [abx / len, aby / len, abz / len],
          distance: Math.sqrt(d2),
          surfaceTag: sec.surfaceTag || "",
        };
      }
      totalSegs += 1;
    }
  }
  if (!best) {
    throw new Error("queryCourseNearest: routeSections contained no polyline segments");
  }
  return best;
}

function countWarpnextElements(graph) {
  if (!graph || !Array.isArray(graph.elements)) return 0;
  let count = 0;
  for (let i = 0; i < graph.elements.length; i += 1) {
    const el = graph.elements[i];
    if (
      el &&
      typeof el.name === "string" &&
      (el.name === "warpnext" || el.name.startsWith("warpnext:"))
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Inspect track wiring completeness for `createArenaEngine` (`rekart_phys`).
 * Detects misconfigurations that break portals (`warpnext`) or course actions:
 *   - `WARPNEXT_MISSING_RAIL_BLOB`: course graph has `warpnext` edges without `railBlobBytes`
 *   - `WARPNEXT_MISSING_WARP_CONFIG`: course graph has `warpnext` edges without explicit `warpConfig`
 *     (`inType: "fairy"` for instant portals or `inType: ""` for 3s deferred cutaway portals)
 *   - `RAIL_BLOB_MISSING_COURSE_GRAPH`: `railBlobBytes` loaded without `worldCourseGraph`/`courseGraph`
 */
export function inspectArenaTrackWiring(trackObj) {
  const t = trackObj && typeof trackObj === "object" ? trackObj : null;
  const trackId = t ? String(t.id || t.trackId || "") : "";
  const graph = t ? t.worldCourseGraph || t.courseGraph || null : null;
  const hasCourseGraph = Boolean(graph && Array.isArray(graph.elements) && graph.elements.length > 0);
  const hasRailBlob = Boolean(t && t.railBlobBytes && Number(t.railBlobBytes.byteLength) > 0);
  const warpEdgeCount = hasCourseGraph ? countWarpnextElements(graph) : 0;
  const hasWarpConfig = Boolean(
    t &&
      t.warpConfig &&
      typeof t.warpConfig === "object" &&
      !Array.isArray(t.warpConfig) &&
      typeof t.warpConfig.inType === "string"
  );
  const rawInType = hasWarpConfig ? t.warpConfig.inType.trim().toLowerCase() : "";
  const warpMode = warpEdgeCount === 0 ? "none" : rawInType === "fairy" ? "fairy" : "deferred";

  const issues = [];
  if (warpEdgeCount > 0 && !hasRailBlob) {
    issues.push({
      severity: "error",
      code: "WARPNEXT_MISSING_RAIL_BLOB",
      message:
        `Track "${trackId || "unknown"}" has ${warpEdgeCount} warpnext portal edge(s) in courseGraph, ` +
        `but railBlobBytes is missing. Portals will never trigger; load tracks via loadByoaTrackRuntime() ` +
        `or createLiveArenaTestEngine() / createArenaTrackSession().`,
    });
  }
  if (hasRailBlob && !hasCourseGraph) {
    issues.push({
      severity: "warn",
      code: "RAIL_BLOB_MISSING_COURSE_GRAPH",
      message:
        `Track "${trackId || "unknown"}" provides railBlobBytes without worldCourseGraph/courseGraph. ` +
        `Host-side portal (warpnext) and fall-respawn actions are disabled.`,
    });
  }
  if (warpEdgeCount > 0 && !hasWarpConfig) {
    issues.push({
      severity: "error",
      code: "WARPNEXT_MISSING_WARP_CONFIG",
      message:
        `Track "${trackId || "unknown"}" has ${warpEdgeCount} warpnext portal edge(s) in courseGraph, ` +
        `but warpConfig is missing (warp-config.json). Refusing to guess between instant fairy warp ` +
        `and 3s deferred cutaway lock; re-run \`rekart-arena init --pack <unpacked-dir>\` ` +
        `(with track.bml / track.xml present) to generate warp-config.json.`,
    });
  }

  return {
    ok: !issues.some((iss) => iss.severity === "error"),
    trackId,
    hasRailBlob,
    hasCourseGraph,
    warpEdgeCount,
    warpMode,
    hasWarpConfig,
    issues,
  };
}

/**
 * Engine factory supporting primary (`rekart_phys`) and secondary (`kartsim`) backends.
 */
export async function createArenaEngine(options = {}) {
  const engineId = options.engineId || ARENA_ENGINE_IDS.PRIMARY;
  assertSupportedArenaEngineId(engineId);

  if (engineId === ARENA_ENGINE_IDS.SECONDARY) {
    const { createKartSimEngineAdapter } = await import("./kartsim-adapter.js");
    return createKartSimEngineAdapter(options);
  }

  // Primary engine: `rekart_phys`
  const [
    { rekart_physBackend, legacySnapshotToCallerData },
    { REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING },
    { createTrackObstacles, evaluateTrackObstacles },
    {
      createKartHostStepController,
      createObstacleClock,
      runObstacleClockStep,
    },
  ] = await Promise.all([
    import("./rekart-phys-backend.js"),
    import("./rekart-phys-step.js"),
    import("./rekart-phys-obstacles.js"),
    import("./rekart-phys-host-step.js"),
  ]);
  let backend = options.backend || null;
  let initialized = Boolean(backend && typeof backend.health === "function" && backend.health().ok);
  let staticGeometry = options.staticGeometry || options.trackTopology || null;
  let localQueryEngine = null;
  let localQueryEngineWorld = null;
  let engineSha256 = String(options.engineSha256 || "");
  let startLineSeeded = false;
  let hasOfficialCourseGraph = false;
  let hasCustomCallerProvider = Boolean(options.backend);
  let hasCustomExtrasProvider = Boolean(options.backend);
  let obstacleRuntime = null;
  let hasPhysicsObstacles = false;
  let hasMovableSurfaces = false;
  const obstacleClock = createObstacleClock(0);
  let lastObstacleVisualEvalMs = -1;
  let resolvedVehicleSpec = null;
  let lastStepDtMs = ARENA_STEP_DT_MS;
  const initialBackendSnap =
    options.backend && typeof options.backend.snapshot === "function"
      ? options.backend.snapshot()
      : null;
  let lastStepReleased =
    initialBackendSnap && initialBackendSnap.released !== undefined
      ? Boolean(initialBackendSnap.released)
      : true;
  let trackWiringDiagnostics = null;
  const strictWiring = Boolean(options.strictWiring);
  const quietWiringWarnings = Boolean(options.quietWiringWarnings);
  const hostStep = createKartHostStepController({
    restoreFailurePolicy: "fail-closed",
    includeFinishLock1C0: true,
    requireWorldGraphForRespawn: true,
  });

  const configureCourseForTrack = (trackObj) => {
    trackWiringDiagnostics = inspectArenaTrackWiring(trackObj);
    if (trackWiringDiagnostics.issues.length > 0) {
      if (strictWiring) {
        const summary = trackWiringDiagnostics.issues
          .map((i) => `[${i.code}] ${i.message}`)
          .join(" | ");
        const err = new Error(`Arena track wiring invalid: ${summary}`);
        err.code = "TRACK_WIRING_INVALID";
        err.diagnostics = trackWiringDiagnostics;
        throw err;
      }
      if (!quietWiringWarnings && typeof console !== "undefined" && typeof console.warn === "function") {
        for (const iss of trackWiringDiagnostics.issues) {
          console.warn(`[ReKart Arena][${iss.code}] ${iss.message}`);
        }
      }
    }
    if (!trackObj || typeof trackObj !== "object") {
      hostStep.configureCourse(null);
      return;
    }
    hostStep.configureCourse({
      worldCourseGraph: trackObj.worldCourseGraph || null,
      courseGraph: trackObj.courseGraph || null,
      transform: trackObj.transform || null,
      warpConfig: trackObj.warpConfig || null,
    });
  };

  function ensureLocalQueryEngine() {
    if (!staticGeometry) return null;
    if (localQueryEngine === null || localQueryEngineWorld !== staticGeometry) {
      localQueryEngineWorld = staticGeometry;
      localQueryEngine = createSandboxWorldQueryEngine(staticGeometry);
    }
    return localQueryEngine;
  }

  function hasExtractedMeshWorld() {
    return Boolean(
      staticGeometry &&
      staticGeometry.positions instanceof Float32Array &&
      staticGeometry.indices instanceof Uint32Array &&
      staticGeometry.indices.length >= 3
    );
  }

  function getDynamicWorld(opts = {}) {
    const evalMs = obstacleClock.lastEvalMs;
    if (obstacleRuntime && lastObstacleVisualEvalMs !== evalMs) {
      if (!hasPhysicsObstacles) {
        evaluateTrackObstacles(obstacleRuntime, evalMs, { only: "obstacles" });
      }
      if (!hasMovableSurfaces) {
        evaluateTrackObstacles(obstacleRuntime, evalMs, { only: "movable" });
      }
      lastObstacleVisualEvalMs = evalMs;
    }
    return extractDynamicWorldSnapshot(obstacleRuntime, {
      timeMs: evalMs,
      includeObstacleTriangles: Boolean(opts && opts.includeObstacleTriangles === true),
      includeMovableSurfaces: !(opts && opts.includeMovableSurfaces === false),
      includeEventZones: !(opts && opts.includeEventZones === false),
      opponents: Array.isArray(opts && opts.opponents) ? opts.opponents : [],
    });
  }

  const requireBackend = () => {
    if (!backend) {
      throw new Error("rekart_phys adapter not initialized; call init() first");
    }
    return backend;
  };

  const syncObstaclesToBackend = (b, timeMs, evalOpts = undefined) => {
    if (!obstacleRuntime || !b) return;
    const forceAll = Boolean(evalOpts && evalOpts.forceAll);
    const only = (evalOpts && evalOpts.only) || "all";
    const doObstacles = only === "all" || only === "obstacles";
    const doMovable = only === "all" || only === "movable";
    if (!forceAll) {
      if (only === "movable" && !hasMovableSurfaces) return;
      if (only === "obstacles" && !hasPhysicsObstacles) return;
      if (only === "all" && !hasMovableSurfaces && !hasPhysicsObstacles) return;
    }
    evaluateTrackObstacles(obstacleRuntime, timeMs, evalOpts);
    if (forceAll || only === "all") {
      lastObstacleVisualEvalMs = timeMs;
    }
    if (doObstacles && typeof b.setGroundObstacles === "function") {
      b.setGroundObstacles(
        obstacleRuntime.collidableTriangles,
        obstacleRuntime.collidableTriangleCount,
        obstacleRuntime.collidableTriangleMeta,
        obstacleRuntime.collidableTriangleVelFactors,
      );
    }
    if (doMovable && typeof b.setMovableTrackTriangles === "function") {
      if (obstacleRuntime.movableTrackTriCount > 0) {
        b.setMovableTrackTriangles(
          obstacleRuntime.movableTrackTriangles,
          obstacleRuntime.movableTrackVel,
          obstacleRuntime.movableTrackMeshIndices,
          obstacleRuntime.movableTrackTriCount,
        );
      } else {
        b.setMovableTrackTriangles(null, null, null, 0);
      }
    }
    if (doObstacles && typeof b.setEventObjects === "function") {
      b.setEventObjects(
        obstacleRuntime.eventTriangles,
        obstacleRuntime.eventTriangleCount,
        obstacleRuntime.eventObjectMeta,
        obstacleRuntime.eventObjectCount,
      );
    }
  };

  return {
    contractVersion: ARENA_ENGINE_CONTRACT_VERSION,
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    get backend() {
      return backend;
    },
    get engineSha256() {
      return engineSha256;
    },
    get obstacleRuntime() {
      return obstacleRuntime;
    },
    get vehicleSpec() {
      return resolvedVehicleSpec;
    },
    isWarpBlockingAction() {
      return hostStep.isWarpBlockingAction();
    },
    isRespawnLocked() {
      return hostStep.isRespawnLocked();
    },
    getWarpSnapshot() {
      return hostStep.getWarpSnapshot();
    },
    getRespawnSnapshot() {
      return hostStep.getRespawnSnapshot();
    },
    getTrackWiringDiagnostics() {
      return trackWiringDiagnostics;
    },
    async init(initOpts) {
      if (!backend) {
        const rawCtx = options.backendContext || initOpts || options;
        const ctx = { ...rawCtx };
        hasCustomCallerProvider = Boolean(ctx.callerDataProvider || ctx.callerData);
        hasCustomExtrasProvider = Boolean(ctx.extrasProvider);
        const applyLockOverlay = (data) => hostStep.applyCallerLockOverlay(data);

        if (typeof ctx.callerDataProvider === "function") {
          const innerProvider = ctx.callerDataProvider;
          ctx.callerDataProvider = (frame) => {
            const res = innerProvider(frame);
            if (!res || res.ok === false || !res.data || typeof res.data !== "object") {
              return res;
            }
            return { ...res, data: applyLockOverlay(res.data) };
          };
        } else if (ctx.callerData && typeof ctx.callerData === "object") {
          const staticData = { ...ctx.callerData };
          delete ctx.callerData;
          ctx.callerDataProvider = () => ({ ok: true, data: applyLockOverlay(staticData) });
        } else {
          const sp = ctx.track && ctx.track.startPose ? ctx.track.startPose : {};
          const fallbackSnap = {
            right: Array.isArray(sp.right) ? sp.right : [-1, 0, 0],
            up: Array.isArray(sp.up) ? sp.up : [0, 0, 1],
            forward: Array.isArray(sp.forward) ? sp.forward : [0, 1, 0],
            velocity: Array.isArray(sp.velocity) ? sp.velocity : [0, 0, 0],
            speed: 0,
            grounded: true,
          };
          ctx.callerDataProvider = (frame) => {
            const snap = frame && frame.previousSnapshot ? frame.previousSnapshot : fallbackSnap;
            const mapped = legacySnapshotToCallerData(snap);
            if (!mapped || mapped.ok === false) {
              return { ok: false, reason: (mapped && mapped.reason) || "caller-data-invalid" };
            }
            return { ok: true, data: applyLockOverlay(mapped) };
          };
        }
        configureCourseForTrack(ctx.track);
        hasOfficialCourseGraph = Boolean(ctx.track && ctx.track.railBlobBytes);
        if (hasOfficialCourseGraph && !ctx.extrasProvider) {
          // Official standing-start GO-release seed: matches WebClient product
          // behavior so lap 1 begins on release and the C core v8/v9 course
          // counter automatically tracks checkpoints, laps, and finish.
          ctx.extrasProvider = ({ wholeMs, previousSnapshot }) => {
            if (startLineSeeded || !previousSnapshot) {
              return { ok: true, extras: null };
            }
            const goReleaseFrame =
              previousSnapshot.released === true ||
              (previousSnapshot.released !== true &&
                Number.isFinite(previousSnapshot.countdownRemainingMs) &&
                previousSnapshot.countdownRemainingMs > 0 &&
                Number.isFinite(wholeMs) &&
                wholeMs >= previousSnapshot.countdownRemainingMs);
            if (!goReleaseFrame) {
              return { ok: true, extras: null };
            }
            startLineSeeded = true;
            return {
              ok: true,
              extras: {
                flags: REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING,
                startLineAdvance: 1,
              },
            };
          };
        }

        const obsSpec = options.obstacles || (ctx.track && ctx.track.obsData
          ? {
              obsData: ctx.track.obsData,
              transform: ctx.track.transform || null,
              movableTrackMeshes: ctx.track.movableTrackMeshes || null,
            }
          : null);
        if (obsSpec && obsSpec.obsData) {
          obstacleRuntime = createTrackObstacles(
            obsSpec.obsData,
            obsSpec.transform || { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false },
            obsSpec.movableTrackMeshes ? { movableTrackMeshes: obsSpec.movableTrackMeshes } : undefined,
          );
          hasPhysicsObstacles =
            obstacleRuntime.collidableTriangleCount > 0 || obstacleRuntime.eventObjectCount > 0;
          hasMovableSurfaces = obstacleRuntime.movableTrackTriCount > 0;
        }

        backend = new rekart_physBackend(ctx);
      }
      if (!initialized && typeof backend.init === "function") {
        await backend.init();
        initialized = true;
      }
      if (obstacleRuntime) {
        obstacleClock.reset(0);
        syncObstaclesToBackend(backend, 0, { forceAll: true });
      }
      if (!engineSha256 && typeof backend.health === "function") {
        const h = backend.health();
        if (h && typeof h.sha256 === "string") engineSha256 = h.sha256;
      }
      const rawCtxKart =
        (options.backendContext && options.backendContext.kart) ||
        (initOpts && initOpts.kart) ||
        options.kart ||
        null;
      const baseKartMeta =
        backend && typeof backend.kartPhysicsMeta === "function" ? backend.kartPhysicsMeta() : null;
      const resolvedBackendKart =
        backend && backend._kart && typeof backend._kart === "object" ? backend._kart : null;
      const kartMeta =
        baseKartMeta || resolvedBackendKart
          ? {
              ...(baseKartMeta || {}),
              ...(resolvedBackendKart
                ? {
                    engineGrade: Number.isInteger(resolvedBackendKart.engineGrade)
                      ? resolvedBackendKart.engineGrade
                      : null,
                    itemId: Number.isInteger(resolvedBackendKart.itemId)
                      ? resolvedBackendKart.itemId
                      : null,
                    dualEligible: Boolean(resolvedBackendKart.dualEligible),
                    dualBoostAuto: Boolean(resolvedBackendKart.dualAuto),
                    chargerEligible: Boolean(resolvedBackendKart.chargerEligible),
                    effectiveCore: {
                      steerConstraint: resolvedBackendKart.steerConstraint,
                      cornerDraw: resolvedBackendKart.cornerDraw,
                      drag: resolvedBackendKart.drag,
                    },
                    effectiveRuntime: {
                      boostAccelFactor: resolvedBackendKart.boostAccelFactor,
                      transAccelFactor: resolvedBackendKart.transAccelFactor,
                    },
                  }
                : {}),
            }
          : null;
      resolvedVehicleSpec = buildReadOnlyVehicleSpec(
        (rawCtxKart && rawCtxKart.id) || "demo_kart",
        rawCtxKart,
        kartMeta
      );
      hostStep.setItemInventoryMax(rawCtxKart && rawCtxKart.speedSlotCapacity, backend);
      if (initOpts && Number.isFinite(Number(initOpts.stepDtMs)) && Number(initOpts.stepDtMs) > 0) {
        lastStepDtMs = Math.trunc(Number(initOpts.stepDtMs));
      }
      if (initOpts && initOpts.routeSections && !staticGeometry) {
        staticGeometry = initOpts;
      }
      return { ok: true, engineId: ARENA_ENGINE_IDS.PRIMARY, engineSha256 };
    },
    async loadTrack(byoaTrack) {
      const b = requireBackend();
      if (byoaTrack && typeof byoaTrack === "object") {
        staticGeometry = byoaTrack;
        configureCourseForTrack(byoaTrack);
      }
      if (typeof b.setResetLock === "function") {
        b.setResetLock(false);
      }
      if (typeof b.setAutoResetEnabled === "function") {
        b.setAutoResetEnabled(false);
      }
      if (typeof b.loadTrack === "function") {
        return b.loadTrack(byoaTrack);
      }
      return undefined;
    },
    async loadKart(byoaKart) {
      const b = requireBackend();
      const result =
        typeof b.loadKart === "function" ? await b.loadKart(byoaKart) : undefined;
      hostStep.setItemInventoryMax(byoaKart && byoaKart.speedSlotCapacity, b);
      return result;
    },
    reset(resetArg) {
      const b = requireBackend();
      let resetOpts;
      if (resetArg && typeof resetArg === "object") {
        const isOptionsBag =
          "startPose" in resetArg ||
          "immediateRelease" in resetArg ||
          "standingGoTemplate" in resetArg ||
          "preGoSettleMs" in resetArg ||
          "sceneClockAtGoMs" in resetArg ||
          "skipStartSnap" in resetArg ||
          "seedStartLine" in resetArg;
        resetOpts = isOptionsBag ? resetArg : { startPose: resetArg };
      }
      let explicitSceneClockMs = null;
      if (
        resetOpts &&
        resetOpts.sceneClockAtGoMs !== undefined &&
        resetOpts.sceneClockAtGoMs !== null
      ) {
        if (resetOpts.standingGoTemplate !== true) {
          throw new Error("reset(options): sceneClockAtGoMs requires standingGoTemplate: true");
        }
        const rawSceneMs = resetOpts.sceneClockAtGoMs;
        if (
          typeof rawSceneMs !== "number" ||
          !Number.isInteger(rawSceneMs) ||
          rawSceneMs < 0 ||
          rawSceneMs > ARENA_MAX_PRE_GO_SETTLE_MS
        ) {
          throw new Error(
            `reset(options): sceneClockAtGoMs must be an integer in [0, ${ARENA_MAX_PRE_GO_SETTLE_MS}]`,
          );
        }
        explicitSceneClockMs = rawSceneMs;
      }
      startLineSeeded = Boolean(
        resetOpts && resetOpts.standingGoTemplate === true && resetOpts.seedStartLine === true
      );
      hostStep.reset();
      const initialObstacleMs =
        resetOpts && resetOpts.standingGoTemplate === true
          ? (explicitSceneClockMs !== null ? explicitSceneClockMs : ARENA_STANDING_GO_OBSTACLE_CLOCK_MS)
          : 0;
      if (obstacleRuntime) {
        obstacleClock.reset(initialObstacleMs);
        syncObstaclesToBackend(b, initialObstacleMs, { forceAll: true });
      }
      if (typeof b.reset === "function") {
        b.reset(resetOpts);
      }
      if (typeof b.setResetLock === "function") {
        b.setResetLock(false);
      }
      hostStep.applyItemInventoryCap(b);
      const initSnap = typeof b.snapshot === "function" ? b.snapshot() : null;
      lastStepReleased = initSnap && initSnap.released !== undefined
        ? Boolean(initSnap.released)
        : true;
      return mapRekartPhysSnapshotToPublicFrame(b, { engineSha256, stepDtMs: lastStepDtMs });
    },
    step(dtMs = ARENA_STEP_DT_MS, inputMask7Bit = 0, stepOpts = {}) {
      const b = requireBackend();
      const stepDt = Number(dtMs) > 0 ? Math.trunc(Number(dtMs)) : ARENA_STEP_DT_MS;
      lastStepDtMs = stepDt;
      const explicitMirror = stepOpts && stepOpts.mirrorX !== undefined;
      let mirrorX = explicitMirror ? Boolean(stepOpts.mirrorX) : false;
      if (!explicitMirror) {
        if (typeof b.isTrackMirrored === "function") {
          mirrorX = b.isTrackMirrored();
        } else if (typeof b.snapshot === "function") {
          const snap = b.snapshot();
          if (snap && snap.coordinateFrame === "web-mirrored") mirrorX = true;
        }
      }
      const finishedOpt = Boolean(stepOpts && stepOpts.finished === true);
      const pre = hostStep.beginStep(b, {
        dtMs: stepDt,
        activeRaceStage: true,
        finishLocked: finishedOpt,
        released: lastStepReleased,
      });
      const inputBlocked = pre.inputBlocked;
      const effectiveMask = inputBlocked ? 0 : inputMask7Bit;

      const useFast =
        !hasCustomCallerProvider &&
        !hasCustomExtrasProvider &&
        (!hasOfficialCourseGraph || startLineSeeded) &&
        pre.canUseFastPath &&
        !(stepOpts && stepOpts.forceFullStep === true) &&
        typeof b.canStepFast === "function" &&
        b.canStepFast();

      const decodedInput = decodeArenaInputMaskToRekartPhys(
        effectiveMask,
        pre.finishLocked ? { finished: true, mirrorX } : (mirrorX ? { mirrorX: true } : undefined),
      );
      if (!inputBlocked && stepOpts && Number.isFinite(Number(stepOpts.steer))) {
        decodedInput.steer = Math.max(-1, Math.min(1, Number(stepOpts.steer)));
      }
      if (!inputBlocked && stepOpts && Array.isArray(stepOpts.actionEvents)) {
        decodedInput.actionEvents = stepOpts.actionEvents;
      }

      let fastRaw = null;
      runObstacleClockStep(obstacleClock, stepDt, {
        hasRuntime: Boolean(obstacleRuntime),
        syncMovable: hasMovableSurfaces
          ? (evalMs) => syncObstaclesToBackend(b, evalMs, { only: "movable" })
          : null,
        stepCore: () => {
          if (useFast) {
            fastRaw = b.stepFast(stepDt, decodedInput);
          } else {
            if (typeof b.setInput === "function") {
              b.setInput(decodedInput);
            }
            if (typeof b.step === "function") {
              b.step(stepDt);
            }
          }
        },
        syncObstacles: hasPhysicsObstacles
          ? (evalMs) => syncObstaclesToBackend(b, evalMs, { only: "obstacles" })
          : null,
      });

      let outFrame = useFast
        ? formatFastPublicFrame(fastRaw, engineSha256)
        : mapRekartPhysSnapshotToPublicFrame(b, { engineSha256, stepDtMs: stepDt });

      let released = true;
      if (hostStep.worldCourseGraph || hostStep.hasWarpEdges || hostStep.getWarpSnapshot().active) {
        if (fastRaw && fastRaw.released !== undefined) {
          released = Boolean(fastRaw.released);
        } else if (typeof b.snapshot === "function") {
          const snap = b.snapshot();
          released = Boolean(snap && snap.released === true);
        }
      }
      lastStepReleased = released;

      const post = hostStep.finishStep(
        b,
        {
          position: outFrame.position,
          timeMs: outFrame.timeMs,
          grounded: outFrame.grounded,
          finished: outFrame.finished === true,
          released,
          courseElementId: outFrame.courseElementId,
        },
        {
          dtMs: stepDt,
          activeRaceStage: true,
          finishLocked: finishedOpt,
          throttleDown: Boolean(effectiveMask & ARENA_CONTROL_BITS.UP),
          reverseDown: Boolean(effectiveMask & ARENA_CONTROL_BITS.DOWN),
        },
      );
      if (post.poseJumped) {
        outFrame = mapRekartPhysSnapshotToPublicFrame(b, { engineSha256, stepDtMs: stepDt });
      } else if (post.zeroMotionSnapshot) {
        outFrame = {
          ...outFrame,
          velocity: [0, 0, 0],
          angularVelocity: [0, 0, 0],
          forwardSpeed: 0,
          lateralSpeed: 0,
          speedKmh: 0,
          grounded: false,
        };
      }
      return outFrame;
    },
    snapshot() {
      const b = requireBackend();
      return mapRekartPhysSnapshotToPublicFrame(b, { engineSha256, stepDtMs: lastStepDtMs });
    },
    // Arena v3 read-only geometry query primitives (native Z-up; supports all-hits, multi-layer, non-ray, dynamic obstacles & semantics)
    getDynamicWorld,
    getQueryEngine() {
      const qe = ensureLocalQueryEngine();
      if (qe && obstacleRuntime) {
        qe.setDynamicWorld(getDynamicWorld({ includeObstacleTriangles: true }));
      }
      return qe;
    },
    queryRaysBatch(originsZUp, dirsZUp, maxDist, optsOrFlags = 0) {
      if (hasExtractedMeshWorld()) {
        const qe = ensureLocalQueryEngine();
        if (obstacleRuntime) qe.setDynamicWorld(getDynamicWorld({ includeObstacleTriangles: true }));
        return qe.queryRaysBatch(originsZUp, dirsZUp, maxDist, optsOrFlags);
      }
      const b = requireBackend();
      if (typeof b.queryTrackRay !== "function") {
        throw new Error("rekart_phys backend does not expose queryTrackRay");
      }
      const flags = optsOrFlags && typeof optsOrFlags === "object" ? (Number(optsOrFlags.flags) || 0) : (Number(optsOrFlags) || 0);
      const n = Math.min(originsZUp.length, dirsZUp.length);
      const out = new Array(n);
      for (let i = 0; i < n; i += 1) {
        const md = Array.isArray(maxDist) ? Number(maxDist[i]) : Number(maxDist);
        out[i] = b.queryTrackRay(originsZUp[i], dirsZUp[i], md, flags);
      }
      return out;
    },
    queryRaysAllBatch(originsZUp, dirsZUp, maxDist, opts = {}) {
      const qe = ensureLocalQueryEngine();
      if (!qe) return [];
      if (obstacleRuntime) qe.setDynamicWorld(getDynamicWorld({ includeObstacleTriangles: true }));
      return qe.queryRaysAllBatch(originsZUp, dirsZUp, maxDist, opts);
    },
    queryHeightfieldBatch(pointsZUp, opts = {}) {
      if (hasExtractedMeshWorld()) {
        const qe = ensureLocalQueryEngine();
        if (obstacleRuntime) qe.setDynamicWorld(getDynamicWorld({ includeObstacleTriangles: true }));
        return qe.queryHeightfieldBatch(pointsZUp, opts);
      }
      const { zRefOffset = 50, maxDrop = 200, flags = 0 } = opts || {};
      const b = requireBackend();
      if (typeof b.queryTrackRay !== "function") {
        throw new Error("rekart_phys backend does not expose queryTrackRay");
      }
      const n = pointsZUp.length;
      const out = new Array(n);
      for (let i = 0; i < n; i += 1) {
        const pt = pointsZUp[i];
        const x = Number(pt[0]) || 0;
        const y = Number(pt[1]) || 0;
        const zStart = (Number.isFinite(Number(pt[2])) ? Number(pt[2]) : 0) + zRefOffset;
        const hit = b.queryTrackRay([x, y, zStart], [0, 0, -1], maxDrop, flags);
        if (hit && hit.hit && Array.isArray(hit.point)) {
          out[i] = {
            hit: true,
            z: hit.point[2],
            normal: hit.normal,
            point: hit.point,
            distance: hit.distance,
          };
        } else {
          out[i] = { hit: false, z: null, normal: null, point: null, distance: null };
        }
      }
      return out;
    },
    queryAabbTriangles(min, max, opts = {}) {
      const qe = ensureLocalQueryEngine();
      if (!qe) return [];
      if (obstacleRuntime) qe.setDynamicWorld(getDynamicWorld({ includeObstacleTriangles: true }));
      return qe.queryAabbTriangles(min, max, opts);
    },
    querySphereOverlap(center, radius, opts = {}) {
      const qe = ensureLocalQueryEngine();
      if (!qe) return [];
      if (obstacleRuntime) qe.setDynamicWorld(getDynamicWorld({ includeObstacleTriangles: true }));
      return qe.querySphereOverlap(center, radius, opts);
    },
    queryNearestPoint(point, opts = {}) {
      const qe = ensureLocalQueryEngine();
      if (!qe) return { hit: false, distance: null, point: null, normal: null };
      if (obstacleRuntime) qe.setDynamicWorld(getDynamicWorld({ includeObstacleTriangles: true }));
      return qe.queryNearestPoint(point, opts);
    },
    queryCourseNearest(pointZUp, opts = {}) {
      const qe = ensureLocalQueryEngine();
      if (qe) return qe.queryCourseNearest(pointZUp, opts);
      const sections = staticGeometry && staticGeometry.routeSections;
      return projectPointOnRouteSectionsZUp(pointZUp, sections);
    },
    queryCourseGraph() {
      return staticGeometry && staticGeometry.courseGraph ? staticGeometry.courseGraph : null;
    },
    getStaticGeometry() {
      return staticGeometry;
    },
    getTrackWorld() {
      return staticGeometry;
    },
    dispose() {
      if (backend && typeof backend.dispose === "function") {
        backend.dispose();
      }
      initialized = false;
      staticGeometry = null;
      localQueryEngine = null;
      localQueryEngineWorld = null;
    },
  };
}
