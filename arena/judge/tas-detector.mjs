/*
 * ReKart Arena — Automatic TAS Detection & Tagging (`rekart-arena-tas-tag/v1`).
 *
 * Competition policy:
 *   NEVER reject, disqualify, or alter a Time Trial score because of TAS.
 *   This module ONLY emits an objective, transparent, reproducible tag:
 *     `{ isTas: boolean, tag: "TAS" | "AI", confidence: "declared" | "high" | "medium" | "none", reasons: string[], metrics: { ... } }`
 *
 * Three objective detection rules:
 *   1. `DECLARED_TAS`
 *      Honor explicit `declaredTas: true` from `manifest.json` immediately
 *      (`confidence: "declared"`).
 *   2. `OPEN_LOOP_REPLAY_PROBE`
 *      Compare the nominal action mask trace against a lightly perturbed start-pose
 *      probe (e.g., `+0.45 m` lateral shift and `+2.5 deg` yaw around Z):
 *        - `OPEN_LOOP_ZERO_FEEDBACK`: `>= 16` active steps, non-trivial driving
 *          (`hasSteeringOrDrift || stateDivergenceM >= 0.35`), and
 *          `perturbationMatchRate >= 0.98` -> `isTas: true, confidence: "high"`.
 *        - `PERTURBATION_MEMORIZATION_COLLAPSE`: nominal run finished cleanly
 *          while tiny perturbation caused DNF (non-truncated probe) with
 *          `perturbationMatchRate >= 0.90` -> `isTas: true, confidence: "high"`.
 *   3. `SUPERHUMAN_FRAME_CHIRPING`
 *      Measure single-step (`32 ms`) rapid steering/drift/boost key reversals
 *      (`A -> B -> A` within 1 step). Sustained single-step reversal rate
 *      exceeding `12.0` reversals/sec over `>= 16` steps -> `isTas: true`
 *      (`confidence: "medium"`, or `"high"` when combined with open-loop rules).
 *
 * Zero external dependencies; Node.js built-ins + read-only engine bit constants only.
 */

import {
  ARENA_CONTROL_BITS,
  ARENA_STEP_DT_MS,
} from "../../WebClient/public/engine/arena-engine-adapter.js";

export const TAS_CLASSIFICATION_SCHEMA = "rekart-arena-tas-tag/v1";

export const TAS_ALLOWED_TAGS = Object.freeze(["TAS", "AI"]);
export const TAS_ALLOWED_CONFIDENCES = Object.freeze(["declared", "high", "medium", "none"]);
export const TAS_REASON_CODES = Object.freeze([
  "DECLARED_TAS",
  "OPEN_LOOP_ZERO_FEEDBACK",
  "PERTURBATION_MEMORIZATION_COLLAPSE",
  "SUPERHUMAN_FRAME_CHIRPING",
]);

const ALLOWED_TAG_SET = new Set(TAS_ALLOWED_TAGS);
const ALLOWED_CONFIDENCE_SET = new Set(TAS_ALLOWED_CONFIDENCES);
const ALLOWED_REASON_SET = new Set(TAS_REASON_CODES);

export const DEFAULT_TAS_PROBE_CONFIG = Object.freeze({
  lateralOffsetM: 0.45,
  yawOffsetDeg: 2.5,
  maxProbeSteps: 60,
});

export const DEFAULT_TAS_THRESHOLDS = Object.freeze({
  minSteps: 16,
  openLoopMatchRate: 0.98,
  minStateDivergenceM: 0.35,
  collapseMatchRate: 0.9,
  chirpingReversalsPerSec: 12.0,
  minChirpingSteps: 16,
  stepDtMs: ARENA_STEP_DT_MS,
});

const STEER_OR_DRIFT_BITS =
  ARENA_CONTROL_BITS.LEFT | ARENA_CONTROL_BITS.RIGHT | ARENA_CONTROL_BITS.SHIFT;

const CHIRP_RELEVANT_BITS =
  ARENA_CONTROL_BITS.LEFT |
  ARENA_CONTROL_BITS.RIGHT |
  ARENA_CONTROL_BITS.SHIFT |
  ARENA_CONTROL_BITS.CTRL |
  ARENA_CONTROL_BITS.EXCEED_X;

function normalizeVec3(v, fallback) {
  if (!Array.isArray(v) || v.length < 3) return fallback.slice();
  const x = Number(v[0]) || 0;
  const y = Number(v[1]) || 0;
  const z = Number(v[2]) || 0;
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len <= 1e-8) return fallback.slice();
  return [x / len, y / len, z / len];
}

function normalizeQuatWxyz(q) {
  if (!Array.isArray(q) || q.length < 4) return [1, 0, 0, 0];
  const w = Number(q[0]) || 0;
  const x = Number(q[1]) || 0;
  const y = Number(q[2]) || 0;
  const z = Number(q[3]) || 0;
  const len = Math.hypot(w, x, y, z);
  if (!Number.isFinite(len) || len <= 1e-8) return [1, 0, 0, 0];
  return [w / len, x / len, y / len, z / len];
}

function mulQuatWxyz(a, b) {
  const [aw, ax, ay, az] = a;
  const [bw, bx, by, bz] = b;
  return normalizeQuatWxyz([
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
  ]);
}

function rotateVecByAxisAngle(v, axisUnit, angleRad) {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const [kx, ky, kz] = axisUnit;
  const [vx, vy, vz] = v;
  const dot = kx * vx + ky * vy + kz * vz;
  const cx = ky * vz - kz * vy;
  const cy = kz * vx - kx * vz;
  const cz = kx * vy - ky * vx;
  return [
    vx * c + cx * s + kx * dot * (1 - c),
    vy * c + cy * s + ky * dot * (1 - c),
    vz * c + cz * s + kz * dot * (1 - c),
  ];
}

/**
 * Construct a lightly perturbed start pose from `baseStartPose` by shifting
 * laterally along `right` (`+0.45 m` default) and rotating around the vertical
 * `up`/Z axis (`+2.5 deg` default). Preserves exact quaternion + basis +
 * `bodyToWorld` consistency for `rekart_phys` and secondary engines.
 */
export function buildPerturbedStartPose(
  baseStartPose,
  {
    lateralOffsetM = DEFAULT_TAS_PROBE_CONFIG.lateralOffsetM,
    yawOffsetDeg = DEFAULT_TAS_PROBE_CONFIG.yawOffsetDeg,
  } = {}
) {
  if (!baseStartPose || !Array.isArray(baseStartPose.position) || baseStartPose.position.length < 3) {
    throw new Error("tas-detector: baseStartPose with valid position is required");
  }
  const lat = Number.isFinite(Number(lateralOffsetM))
    ? Number(lateralOffsetM)
    : DEFAULT_TAS_PROBE_CONFIG.lateralOffsetM;
  const yawDeg = Number.isFinite(Number(yawOffsetDeg))
    ? Number(yawOffsetDeg)
    : DEFAULT_TAS_PROBE_CONFIG.yawOffsetDeg;
  const yawRad = (yawDeg * Math.PI) / 180;

  const baseRight = normalizeVec3(baseStartPose.right, [1, 0, 0]);
  const baseUp = normalizeVec3(baseStartPose.up, [0, 0, 1]);
  const baseForward = normalizeVec3(baseStartPose.forward, [0, -1, 0]);
  const baseOrientation = normalizeQuatWxyz(baseStartPose.orientation);

  const position = [
    Number(baseStartPose.position[0]) + baseRight[0] * lat,
    Number(baseStartPose.position[1]) + baseRight[1] * lat,
    Number(baseStartPose.position[2]) + baseRight[2] * lat,
  ];

  const halfYaw = yawRad * 0.5;
  const sinHalf = Math.sin(halfYaw);
  const qYaw = [
    Math.cos(halfYaw),
    baseUp[0] * sinHalf,
    baseUp[1] * sinHalf,
    baseUp[2] * sinHalf,
  ];

  const orientation = mulQuatWxyz(qYaw, baseOrientation);
  const right = normalizeVec3(rotateVecByAxisAngle(baseRight, baseUp, yawRad), baseRight);
  const forward = normalizeVec3(rotateVecByAxisAngle(baseForward, baseUp, yawRad), baseForward);
  const up = baseUp.slice();
  const bodyToWorld = [
    right[0], -forward[0], up[0],
    right[1], -forward[1], up[1],
    right[2], -forward[2], up[2],
  ];

  return {
    ...baseStartPose,
    position,
    orientation,
    right,
    up,
    forward,
    bodyToWorld,
    velocity: [0, 0, 0],
  };
}

function normalizeMaskArray(input) {
  if (!input) return [];
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    const out = new Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      out[i] = (Number(input[i]) || 0) & ARENA_CONTROL_BITS.MASK;
    }
    return out;
  }
  return [];
}

function extractPositions(input) {
  if (!Array.isArray(input) || input.length === 0) return [];
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    const p =
      Array.isArray(item) && item.length >= 3
        ? item
        : item && Array.isArray(item.position) && item.position.length >= 3
          ? item.position
          : null;
    if (p) {
      out.push([Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0]);
    }
  }
  return out;
}

function resolveThresholds(custom = {}) {
  const cfg = custom && typeof custom === "object" ? custom : {};
  const num = (v, fallback) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : fallback);
  return {
    minSteps: Math.max(1, Math.floor(num(cfg.minSteps, DEFAULT_TAS_THRESHOLDS.minSteps))),
    openLoopMatchRate: num(cfg.openLoopMatchRate, DEFAULT_TAS_THRESHOLDS.openLoopMatchRate),
    minStateDivergenceM: num(cfg.minStateDivergenceM, DEFAULT_TAS_THRESHOLDS.minStateDivergenceM),
    collapseMatchRate: num(cfg.collapseMatchRate, DEFAULT_TAS_THRESHOLDS.collapseMatchRate),
    chirpingReversalsPerSec: num(cfg.chirpingReversalsPerSec, DEFAULT_TAS_THRESHOLDS.chirpingReversalsPerSec),
    minChirpingSteps: Math.max(3, Math.floor(num(cfg.minChirpingSteps, DEFAULT_TAS_THRESHOLDS.minChirpingSteps))),
    stepDtMs: Math.max(1, num(cfg.stepDtMs, DEFAULT_TAS_THRESHOLDS.stepDtMs)),
  };
}

/**
 * Analyze nominal vs perturbed 7-bit control mask traces (and optional trajectories)
 * for objective open-loop replay and superhuman single-step chirping signals.
 */
export function analyzeActionTraceForTas(nominalMasks, perturbedMasks = null, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const thresholds = resolveThresholds(options.thresholds);
  const stepDtMs =
    options.stepDtMs !== undefined && options.stepDtMs !== null && Number(options.stepDtMs) > 0
      ? Number(options.stepDtMs)
      : thresholds.stepDtMs;

  const nom = normalizeMaskArray(nominalMasks);
  const pert = normalizeMaskArray(perturbedMasks);
  const comparedSteps = pert.length > 0 ? Math.min(nom.length, pert.length) : 0;

  let activeSteps = 0;
  let matchedActiveSteps = 0;
  let matchedAllSteps = 0;
  let hasSteeringOrDrift = false;

  if (comparedSteps > 0) {
    for (let i = 0; i < comparedSteps; i += 1) {
      const a = nom[i];
      const b = pert[i];
      if (a === b) matchedAllSteps += 1;
      if (a !== 0 || b !== 0) {
        activeSteps += 1;
        if (a === b) matchedActiveSteps += 1;
      }
      if (((a | b) & STEER_OR_DRIFT_BITS) !== 0) {
        hasSteeringOrDrift = true;
      }
    }
  } else {
    for (let i = 0; i < nom.length; i += 1) {
      if ((nom[i] & STEER_OR_DRIFT_BITS) !== 0) {
        hasSteeringOrDrift = true;
        break;
      }
    }
  }

  const perturbationMatchRate = activeSteps > 0 ? matchedActiveSteps / activeSteps : null;

  const nomPositions = extractPositions(options.nominalPositions || options.nominalFrames);
  const pertPositions = extractPositions(options.perturbedPositions || options.perturbedFrames);
  const posCount = Math.min(nomPositions.length, pertPositions.length);
  let maxStateDivergenceM = 0;
  let meanStateDivergenceM = 0;
  if (posCount > 0) {
    let sumDiv = 0;
    for (let i = 0; i < posCount; i += 1) {
      const a = nomPositions[i];
      const b = pertPositions[i];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (d > maxStateDivergenceM) maxStateDivergenceM = d;
      sumDiv += d;
    }
    meanStateDivergenceM = sumDiv / posCount;
  }

  const stateDivergenceM =
    options.stateDivergenceM !== undefined &&
    options.stateDivergenceM !== null &&
    Number.isFinite(Number(options.stateDivergenceM))
      ? Number(options.stateDivergenceM)
      : maxStateDivergenceM;

  // Single-step (32 ms) steering/drift/boost key reversal analysis (`A -> B -> A` in 1 step).
  const n = nom.length;
  const reversalPrefix = new Int32Array(n + 1);
  let singleStepReversalCount = 0;
  for (let i = 0; i < n; i += 1) {
    let rev = 0;
    if (i >= 1 && i <= n - 2) {
      const prevBits = nom[i - 1] & CHIRP_RELEVANT_BITS;
      const currBits = nom[i] & CHIRP_RELEVANT_BITS;
      const nextBits = nom[i + 1] & CHIRP_RELEVANT_BITS;
      if (((prevBits ^ currBits) & (currBits ^ nextBits)) !== 0) {
        rev = 1;
        singleStepReversalCount += 1;
      }
    }
    reversalPrefix[i + 1] = reversalPrefix[i] + rev;
  }

  const totalDurationSec = n > 0 ? (n * stepDtMs) / 1000 : 0;
  const singleStepReversalRateHz = totalDurationSec > 0 ? singleStepReversalCount / totalDurationSec : 0;

  const windowSteps = thresholds.minChirpingSteps;
  const windowDurationSec = (windowSteps * stepDtMs) / 1000;
  let peakWindowReversalCount = 0;
  let peakWindowReversalRateHz = 0;
  if (n >= windowSteps && windowDurationSec > 0) {
    for (let start = 0; start <= n - windowSteps; start += 1) {
      // Interior indices of [start, start + windowSteps - 1] are [start + 1 .. start + windowSteps - 2]
      const count = reversalPrefix[start + windowSteps - 1] - reversalPrefix[start + 1];
      if (count > peakWindowReversalCount) {
        peakWindowReversalCount = count;
      }
    }
    peakWindowReversalRateHz = peakWindowReversalCount / windowDurationSec;
  }

  const effectiveChirpingRateHz =
    n >= windowSteps ? Math.max(singleStepReversalRateHz, peakWindowReversalRateHz) : 0;

  const reasons = [];
  let openLoopDetected = false;

  // Rule 2a: Open-loop zero-feedback replay probe
  if (
    comparedSteps > 0 &&
    activeSteps >= thresholds.minSteps &&
    (hasSteeringOrDrift || stateDivergenceM >= thresholds.minStateDivergenceM) &&
    perturbationMatchRate !== null &&
    perturbationMatchRate >= thresholds.openLoopMatchRate
  ) {
    reasons.push("OPEN_LOOP_ZERO_FEEDBACK");
    openLoopDetected = true;
  }

  // Rule 2b: Fragile memorization collapse under tiny perturbation
  if (
    comparedSteps > 0 &&
    options.nominalFinished === true &&
    options.perturbedFinished === false &&
    options.probeTruncated !== true &&
    activeSteps > 0 &&
    perturbationMatchRate !== null &&
    perturbationMatchRate >= thresholds.collapseMatchRate
  ) {
    reasons.push("PERTURBATION_MEMORIZATION_COLLAPSE");
    openLoopDetected = true;
  }

  // Rule 3: Sustained superhuman single-step (32 ms) frame chirping
  if (n >= thresholds.minChirpingSteps && effectiveChirpingRateHz > thresholds.chirpingReversalsPerSec) {
    reasons.push("SUPERHUMAN_FRAME_CHIRPING");
  }

  const isTas = reasons.length > 0;
  const tag = isTas ? "TAS" : "AI";
  const confidence = !isTas ? "none" : openLoopDetected ? "high" : "medium";

  return {
    schema: TAS_CLASSIFICATION_SCHEMA,
    isTas,
    tag,
    confidence,
    reasons,
    metrics: {
      nominalSteps: n,
      perturbedSteps: pert.length,
      comparedSteps,
      activeSteps,
      matchedActiveSteps,
      matchedAllSteps,
      perturbationMatchRate:
        perturbationMatchRate !== null ? Number(perturbationMatchRate.toFixed(6)) : null,
      stateDivergenceM: Number(stateDivergenceM.toFixed(4)),
      meanStateDivergenceM: Number(meanStateDivergenceM.toFixed(4)),
      hasSteeringOrDrift,
      singleStepReversalCount,
      singleStepReversalRateHz: Number(singleStepReversalRateHz.toFixed(4)),
      peakWindowReversalCount,
      peakWindowReversalRateHz: Number(peakWindowReversalRateHz.toFixed(4)),
      effectiveChirpingRateHz: Number(effectiveChirpingRateHz.toFixed(4)),
      stepDtMs,
      nominalFinished: typeof options.nominalFinished === "boolean" ? options.nominalFinished : null,
      perturbedFinished: typeof options.perturbedFinished === "boolean" ? options.perturbedFinished : null,
      probeTruncated: Boolean(options.probeTruncated),
    },
  };
}

/**
 * Top-level TAS classifier combining self-declaration (`declaredTas`),
 * nominal rollout trace, and perturbed start-pose probe trace.
 *
 * NEVER disqualifies or alters scores; returns an objective, reproducible tag.
 */
export function classifySubmissionTas({
  declaredTas = false,
  nominalRun = null,
  perturbedRun = null,
  thresholds = {},
} = {}) {
  const nom = nominalRun && typeof nominalRun === "object" ? nominalRun : {};
  const pert = perturbedRun && typeof perturbedRun === "object" ? perturbedRun : null;
  const nomMasks = nom.masks || nom.actionMasks || [];
  const pertMasks = pert ? pert.masks || pert.actionMasks || [] : null;
  const stepDtMs =
    nom.stepDtMs !== undefined && nom.stepDtMs !== null && Number(nom.stepDtMs) > 0
      ? Number(nom.stepDtMs)
      : DEFAULT_TAS_THRESHOLDS.stepDtMs;

  // Rule 1: Explicit TAS self-declaration from manifest.json
  if (declaredTas === true) {
    return {
      schema: TAS_CLASSIFICATION_SCHEMA,
      isTas: true,
      tag: "TAS",
      confidence: "declared",
      reasons: ["DECLARED_TAS"],
      metrics: {
        declaredTas: true,
        probeSkipped: true,
        nominalSteps: Array.isArray(nomMasks) || ArrayBuffer.isView(nomMasks) ? nomMasks.length : 0,
        perturbedSteps:
          pertMasks && (Array.isArray(pertMasks) || ArrayBuffer.isView(pertMasks))
            ? pertMasks.length
            : 0,
        comparedSteps: 0,
        activeSteps: 0,
        matchedActiveSteps: 0,
        matchedAllSteps: 0,
        perturbationMatchRate: null,
        stateDivergenceM: 0,
        meanStateDivergenceM: 0,
        hasSteeringOrDrift: false,
        singleStepReversalCount: 0,
        singleStepReversalRateHz: 0,
        peakWindowReversalCount: 0,
        peakWindowReversalRateHz: 0,
        effectiveChirpingRateHz: 0,
        stepDtMs,
        nominalFinished: typeof nom.finished === "boolean" ? nom.finished : null,
        perturbedFinished: pert && typeof pert.finished === "boolean" ? pert.finished : null,
        probeTruncated: false,
      },
    };
  }

  const analysis = analyzeActionTraceForTas(nomMasks, pertMasks, {
    stepDtMs,
    nominalPositions: nom.positions,
    nominalFrames: nom.frames,
    perturbedPositions: pert ? pert.positions : null,
    perturbedFrames: pert ? pert.frames : null,
    stateDivergenceM: pert ? pert.stateDivergenceM : nom.stateDivergenceM,
    nominalFinished: typeof nom.finished === "boolean" ? nom.finished : undefined,
    perturbedFinished: pert && typeof pert.finished === "boolean" ? pert.finished : undefined,
    probeTruncated: Boolean(pert && pert.probeTruncated === true),
    thresholds,
  });

  return {
    ...analysis,
    metrics: {
      declaredTas: false,
      probeSkipped: !pert,
      ...analysis.metrics,
    },
  };
}

/**
 * Strict whitelist sanitizer for TEE egress of `tasClassification`.
 *
 * Permits ONLY `{ isTas: boolean, tag: "TAS" | "AI", confidence, reasons: string[] }`
 * (or `null` when omitted on non-TT runs). Any smuggled fields (`weights`, `obs`,
 * `logits`, `rawMasks`, `metrics`, etc.) are structurally stripped, and malformed
 * or inconsistent tag fields throw fail-closed.
 */
export function sanitizeTasClassification(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("tas-detector: tasClassification must be a plain object or null");
  }
  if (typeof raw.isTas !== "boolean") {
    throw new Error("tas-detector: tasClassification.isTas must be a boolean");
  }
  const tag = typeof raw.tag === "string" ? raw.tag.trim() : "";
  if (!ALLOWED_TAG_SET.has(tag)) {
    throw new Error(`tas-detector: invalid tasClassification.tag "${tag}"`);
  }
  const expectedTag = raw.isTas ? "TAS" : "AI";
  if (tag !== expectedTag) {
    throw new Error(
      `tas-detector: inconsistent tasClassification.tag "${tag}" for isTas=${raw.isTas}`
    );
  }
  const confidence = typeof raw.confidence === "string" ? raw.confidence.trim() : "";
  if (!ALLOWED_CONFIDENCE_SET.has(confidence)) {
    throw new Error(`tas-detector: invalid tasClassification.confidence "${confidence}"`);
  }
  if (!raw.isTas && confidence !== "none") {
    throw new Error(
      `tas-detector: non-TAS classification must have confidence="none" (got "${confidence}")`
    );
  }
  if (raw.isTas && confidence === "none") {
    throw new Error('tas-detector: TAS classification cannot have confidence="none"');
  }
  if (!Array.isArray(raw.reasons)) {
    throw new Error("tas-detector: tasClassification.reasons must be an array");
  }
  if (raw.reasons.length > 16) {
    throw new Error("tas-detector: tasClassification.reasons exceeds max 16 entries");
  }
  const cleanReasons = [];
  const seen = new Set();
  for (let i = 0; i < raw.reasons.length; i += 1) {
    const r = raw.reasons[i];
    if (typeof r !== "string" || !ALLOWED_REASON_SET.has(r)) {
      throw new Error(`tas-detector: disallowed tasClassification reason "${String(r)}"`);
    }
    if (!seen.has(r)) {
      seen.add(r);
      cleanReasons.push(r);
    }
  }
  if (!raw.isTas && cleanReasons.length > 0) {
    throw new Error("tas-detector: non-TAS classification must have empty reasons");
  }
  if (raw.isTas && cleanReasons.length === 0) {
    throw new Error("tas-detector: TAS classification must include at least one reason");
  }

  return {
    isTas: raw.isTas,
    tag,
    confidence,
    reasons: cleanReasons,
  };
}
