/*
 * ReKart Arena — Open `.ksvx` Replay & Physics-Evaluation Format Codec (`ksvx/v1.0`).
 *
 * Pure ES module with ZERO Node-only or browser-only dependencies so the exact
 * same validator, parser, serializer, input-timeline extractor, and 24-field
 * trajectory comparator run identically across:
 *   - WebClient Gameplay Recording, Ghost & Replay Theater (`WebClient/public/play/`)
 *   - Local 3D Replay Studio (`arena/dashboard/`)
 *   - Public Physics Evaluation CLI (`arena/verify-physics/compare-ksvx.mjs`)
 *   - Static Portal Browser Inspector (`arena/portal/`)
 *
 * Versioning & Timing Guarantees:
 *   - Single built-in versioned identifier `schema: "ksvx/v1.0"` (`MAJOR.MINOR`):
 *     higher minor revisions within v1 (e.g. `"ksvx/v1.2"`) load forward-compatibly
 *     with a warning; unsupported major revisions (e.g. `"ksvx/v2.0"`) fail closed.
 *   - Frequency-agnostic: while ReKart Arena competition runs at 16 ms (62.5 Hz),
 *     `.ksvx` itself supports ANY positive fixed frequency (`stepDtMs` / `sampleRateHz`,
 *     e.g. 16 ms / 62.5 Hz, 16.6667 ms / 60 Hz, 32 ms / 31.25 Hz, 10 ms / 100 Hz, 1 ms / 1000 Hz)
 *     as well as variable-interval timestamps (`timingMode: "variable"`, `stepDtMs: null`,
 *     per-frame floating-point `tMs`).
 *   - Backward compatible with early `"ksvx/v1"` and legacy `"rekart-arena-replay/v1"`.
 */

export const KSVX_SCHEMA_MAJOR = 1;
export const KSVX_SCHEMA_MINOR = 0;
export const KSVX_SUPPORTED_MAX_MINOR = 1;
export const KSVX_SCHEMA = `ksvx/v${KSVX_SCHEMA_MAJOR}.${KSVX_SCHEMA_MINOR}`;
export const KSVX_SCHEMA_V1_1 = `ksvx/v${KSVX_SCHEMA_MAJOR}.1`;
export const KSVX_FILE_EXTENSION = ".ksvx";
export const KSVX_MIME_TYPE = "application/vnd.rekart.ksvx+json";
export const KSVX_BIN_MAGIC = "KXB1";
export const KSVX_BIN_MIME_TYPE = "application/vnd.rekart.ksvx";
export const LEGACY_REPLAY_SCHEMAS = Object.freeze(["rekart-arena-replay/v1"]);

/**
 * Pure zero-dependency magic check distinguishing compressed binary `.ksvx`
 * (`KXB1` Tier-1 lossless container) from UTF-8 JSON `.ksvx` payloads.
 */
export function isKsvxBinaryBytes(input) {
  let bytes = null;
  if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return Boolean(
    bytes &&
      bytes.byteLength >= 4 &&
      bytes[0] === 0x4b && // 'K'
      bytes[1] === 0x58 && // 'X'
      bytes[2] === 0x42 && // 'B'
      bytes[3] === 0x31,   // '1'
  );
}

const KSVX_SCHEMA_RX = /^ksvx\/v([1-9]\d*)(?:\.(0|[1-9]\d*))?$/;

export const KSVX_FRAME_FIELDS = Object.freeze([
  "tMs",            //  0: elapsed race time in milliseconds (arbitrary / fractional or variable >= 0)
  "x",              //  1: world/track X position (meters, right-handed Z-up)
  "y",              //  2: world/track Y position (meters)
  "z",              //  3: world/track Z elevation (meters, +Z up)
  "qw",             //  4: orientation quaternion W component (unit quat [w,x,y,z])
  "qx",             //  5: orientation quaternion X component
  "qy",             //  6: orientation quaternion Y component
  "qz",             //  7: orientation quaternion Z component
  "vx",             //  8: linear velocity X (m/s)
  "vy",             //  9: linear velocity Y (m/s)
  "vz",             // 10: linear velocity Z (m/s)
  "speedKmh",       // 11: scalar forward/chassis speed (km/h)
  "mask",           // 12: 7-bit control bitmask (0..127: UP|DOWN|LEFT|RIGHT|SHIFT|CTRL|EXCEED_X)
  "driftGauge",     // 13: continuous drift boost charge gauge
  "nitroSlots",     // 14: integer nitro slot count (0..3)
  "boostActive",    // 15: 0 or 1 — any boost currently active
  "miniBoostReady", // 16: 0 or 1 — drift mini-boost trigger window open
  "dualBoostReady", // 17: 0 or 1 — dual-boost trigger window open
  "exceedGauge",    // 18: V1/X Exceed charge gauge
  "exceedActive",   // 19: 0 or 1 — V1/X Exceed surge active
  "drifting",       // 20: 0 or 1 — drift state active
  "grounded",       // 21: 0 or 1 — wheels in ground contact
  "lap",            // 22: current lap index (0-based or completed lap count)
  "lapProgress",    // 23: normalized lap progress along centerline (0..1)
]);

export const KSVX_FIELD_INDEX = Object.freeze(
  Object.fromEntries(KSVX_FRAME_FIELDS.map((name, idx) => [name, idx]))
);

export const KSVX_CONTROL_BITS = Object.freeze({
  UP: 1,
  DOWN: 2,
  LEFT: 4,
  RIGHT: 8,
  SHIFT: 16,
  CTRL: 32,
  EXCEED_X: 64,
  MASK: 127,
});

export const KSVX_ACTION_EVENT_IDS = Object.freeze([0, 1, 2, 3, 4, 5, 8]);
export const KSVX_ACTION_EVENT_MAX_PER_FRAME = 64;
const KSVX_ACTION_EVENT_ID_SET = new Set(KSVX_ACTION_EVENT_IDS);

const KSVX_ACTION_ID_TO_MASK_BIT = Object.freeze({
  0: KSVX_CONTROL_BITS.LEFT,
  1: KSVX_CONTROL_BITS.RIGHT,
  2: KSVX_CONTROL_BITS.UP,
  3: KSVX_CONTROL_BITS.DOWN,
  4: KSVX_CONTROL_BITS.SHIFT,
  5: KSVX_CONTROL_BITS.CTRL,
  8: KSVX_CONTROL_BITS.EXCEED_X,
});

/**
 * Strictly validate and clone one frame's discrete action event list
 * (`[{ action, down, timeMs? }]`, cap 64). Returns `{ ok, events, error }`.
 */
export function normalizeKsvxActionEvents(rawEvents, maxCap = KSVX_ACTION_EVENT_MAX_PER_FRAME) {
  if (!Array.isArray(rawEvents)) {
    return { ok: false, events: null, error: "action event entry must be an array" };
  }
  if (rawEvents.length > maxCap) {
    return { ok: false, events: null, error: `action event count ${rawEvents.length} exceeds cap ${maxCap}` };
  }
  const out = new Array(rawEvents.length);
  for (let i = 0; i < rawEvents.length; i += 1) {
    const ev = rawEvents[i];
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      return { ok: false, events: null, error: `event[${i}] must be a plain object` };
    }
    if (!Number.isInteger(ev.action) || !KSVX_ACTION_EVENT_ID_SET.has(ev.action)) {
      return { ok: false, events: null, error: `event[${i}].action invalid (${JSON.stringify(ev.action)})` };
    }
    if (typeof ev.down !== "boolean") {
      return { ok: false, events: null, error: `event[${i}].down must be boolean` };
    }
    const clean = { action: ev.action, down: ev.down };
    if (ev.timeMs !== undefined && ev.timeMs !== null) {
      if (!Number.isInteger(ev.timeMs) || ev.timeMs < 0 || ev.timeMs > 0xFFFFFFFF) {
        return { ok: false, events: null, error: `event[${i}].timeMs must be u32 integer` };
      }
      clean.timeMs = ev.timeMs;
    }
    out[i] = clean;
  }
  return { ok: true, events: out, error: null };
}

/**
 * Strictly validate and clone a step-aligned `frameEvents` array (`ActionEvent[][]`).
 * Returns `{ ok, frameEvents, error }`.
 */
export function normalizeKsvxFrameEvents(rawFrameEvents, expectedLength) {
  if (!Array.isArray(rawFrameEvents)) {
    return { ok: false, frameEvents: null, error: "frameEvents must be an array" };
  }
  if (Number.isInteger(expectedLength) && rawFrameEvents.length !== expectedLength) {
    return {
      ok: false,
      frameEvents: null,
      error: `frameEvents length (${rawFrameEvents.length}) must match step count (${expectedLength})`,
    };
  }
  const out = new Array(rawFrameEvents.length);
  for (let i = 0; i < rawFrameEvents.length; i += 1) {
    const res = normalizeKsvxActionEvents(rawFrameEvents[i]);
    if (!res.ok) {
      return { ok: false, frameEvents: null, error: `frameEvents[${i}]: ${res.error}` };
    }
    out[i] = res.events;
  }
  return { ok: true, frameEvents: out, error: null };
}

/**
 * Detect whether a step-aligned `frameEvents` array carries intra-frame semantics
 * beyond simple frame-to-frame 7-bit mask diffs (e.g. same-frame release+press
 * pulses `[2:F, 2:T]`, multi-event ordering within one frame, or explicit `timeMs`).
 */
export function hasNonTrivialKsvxFrameEvents(frameEvents, masks = null) {
  if (!Array.isArray(frameEvents) || frameEvents.length === 0) return false;
  let prevMask = Array.isArray(masks) && masks.length > 0
    ? ((Number(masks[0]) | 0) & KSVX_CONTROL_BITS.MASK)
    : 0;
  for (let i = 0; i < frameEvents.length; i += 1) {
    const evs = frameEvents[i];
    if (!Array.isArray(evs)) continue;
    let seenActions = 0;
    let hasUp = false;
    let hasCtrl = false;
    let hasShift = false;
    let hasSteer = false;
    let simMask = prevMask;
    for (let j = 0; j < evs.length; j += 1) {
      const ev = evs[j];
      if (!ev) continue;
      if (ev.timeMs !== undefined) return true;
      const actionBit = 1 << ev.action;
      if ((seenActions & actionBit) !== 0) return true;
      seenActions |= actionBit;
      if (ev.action === 2) hasUp = true;
      else if (ev.action === 5) hasCtrl = true;
      else if (ev.action === 4) hasShift = true;
      else if (ev.action === 0 || ev.action === 1) hasSteer = true;
      const maskBit = KSVX_ACTION_ID_TO_MASK_BIT[ev.action] || 0;
      if (ev.down) simMask |= maskBit;
      else simMask &= ~maskBit;
    }
    if ((hasUp && hasCtrl) || (hasShift && hasSteer)) return true;
    const bothSteerDown =
      (simMask & KSVX_CONTROL_BITS.LEFT) !== 0 &&
      (simMask & KSVX_CONTROL_BITS.RIGHT) !== 0 &&
      hasSteer;
    if (bothSteerDown) return true;
    if (Array.isArray(masks) && i < masks.length) {
      const nextMask = (Number(masks[i]) | 0) & KSVX_CONTROL_BITS.MASK;
      if (i > 0 && simMask !== nextMask) return true;
      prevMask = nextMask;
    } else {
      prevMask = simMask;
    }
  }
  return false;
}

export const KSVX_LIMITS = Object.freeze({
  maxFileBytes: 64 * 1024 * 1024,
  maxCars: 64,
  maxFramesPerCar: 400_000,
  minStepDtMs: 1e-4,
  maxStepDtMs: 60_000,
  validModes: Object.freeze(["tt", "battle", "ghost"]),
  validTimingModes: Object.freeze(["fixed", "variable"]),
  validCoordinateSpaces: Object.freeze(["web-track", "raw-ksv", "native"]),
  validCoordinateFrames: Object.freeze(["native", "web-mirrored"]),
  validTransformGateModes: Object.freeze(["default", "legacy_4state"]),
});

/**
 * Resolve optional deterministic transform gating rule stored in `.ksvx`
 * header metadata (`doc.transformGateMode`, `doc.meta.transformGateMode`, or
 * `doc.meta.rules.transformGateMode`). Returns `"default"` when omitted,
 * `"legacy_4state"` when selected, or `null` when invalid/conflicting.
 */
export function resolveKsvxTransformGateMode(doc, { strict = false } = {}) {
  if (!doc || typeof doc !== "object") {
    return strict ? null : "default";
  }
  const candidates = [];
  if (doc.transformGateMode !== undefined && doc.transformGateMode !== null) {
    candidates.push(doc.transformGateMode);
  }
  if (doc.meta && typeof doc.meta === "object" && !Array.isArray(doc.meta)) {
    if (doc.meta.transformGateMode !== undefined && doc.meta.transformGateMode !== null) {
      candidates.push(doc.meta.transformGateMode);
    }
    if (
      doc.meta.rules &&
      typeof doc.meta.rules === "object" &&
      !Array.isArray(doc.meta.rules) &&
      doc.meta.rules.transformGateMode !== undefined &&
      doc.meta.rules.transformGateMode !== null
    ) {
      candidates.push(doc.meta.rules.transformGateMode);
    }
  }
  if (candidates.length === 0) return "default";
  let resolved = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const raw = candidates[i];
    if (typeof raw !== "string") return null;
    const clean = raw.trim().toLowerCase();
    if (!KSVX_LIMITS.validTransformGateModes.includes(clean)) return null;
    if (resolved !== null && resolved !== clean) return null;
    resolved = clean;
  }
  return resolved || "default";
}

const KSVX_CAR_PALETTE = Object.freeze([
  "#3b82f6",
  "#ef4444",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#84cc16",
]);

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function finiteOr(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : fallback;
}

function roundTo(val, digits) {
  const factor = 10 ** digits;
  const r = Math.round(val * factor) / factor;
  return r === 0 ? 0 : r;
}

export function parseKsvxSchema(schemaStr) {
  if (typeof schemaStr !== "string") return null;
  const trimmed = schemaStr.trim();
  const m = KSVX_SCHEMA_RX.exec(trimmed);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const hasMinor = m[2] !== undefined;
  const minor = hasMinor ? Number.parseInt(m[2], 10) : 0;
  return {
    raw: trimmed,
    major,
    minor,
    hasMinor,
    canonical: `ksvx/v${major}.${minor}`,
  };
}

export function isSupportedKsvxSchema(schema) {
  if (LEGACY_REPLAY_SCHEMAS.includes(schema)) return true;
  const parsed = parseKsvxSchema(schema);
  return Boolean(parsed && parsed.major === KSVX_SCHEMA_MAJOR);
}

export function isKsvxDoc(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      isSupportedKsvxSchema(value.schema)
  );
}

export function maskToKeyNames(mask7Bit) {
  const m = Number(mask7Bit) & KSVX_CONTROL_BITS.MASK;
  const out = [];
  if (m & KSVX_CONTROL_BITS.UP) out.push("UP");
  if (m & KSVX_CONTROL_BITS.DOWN) out.push("DOWN");
  if (m & KSVX_CONTROL_BITS.LEFT) out.push("LEFT");
  if (m & KSVX_CONTROL_BITS.RIGHT) out.push("RIGHT");
  if (m & KSVX_CONTROL_BITS.SHIFT) out.push("SHIFT");
  if (m & KSVX_CONTROL_BITS.CTRL) out.push("CTRL");
  if (m & KSVX_CONTROL_BITS.EXCEED_X) out.push("EXCEED_X");
  return out;
}

/**
 * Measure actual timestamp intervals across cars to support arbitrary fixed
 * frequencies and variable-rate captures.
 */
export function inspectFrameTiming(cars) {
  const list = Array.isArray(cars) ? cars : [];
  let minDtMs = Infinity;
  let maxDtMs = 0;
  let sumDtMs = 0;
  let intervalCount = 0;

  for (const car of list) {
    const frames = Array.isArray(car && car.frames) ? car.frames : [];
    for (let i = 1; i < frames.length; i += 1) {
      const dt = frames[i][0] - frames[i - 1][0];
      if (Number.isFinite(dt) && dt > 0) {
        if (dt < minDtMs) minDtMs = dt;
        if (dt > maxDtMs) maxDtMs = dt;
        sumDtMs += dt;
        intervalCount += 1;
      }
    }
  }

  if (intervalCount === 0) {
    return {
      intervalCount: 0,
      uniform: false,
      minStepDtMs: null,
      maxStepDtMs: null,
      meanStepDtMs: null,
      effectiveSampleRateHz: null,
    };
  }

  const meanStepDtMs = sumDtMs / intervalCount;
  const uniform = (maxDtMs - minDtMs) <= Math.max(1e-3, meanStepDtMs * 1e-3);
  return {
    intervalCount,
    uniform,
    minStepDtMs: roundTo(minDtMs, 6),
    maxStepDtMs: roundTo(maxDtMs, 6),
    meanStepDtMs: roundTo(meanStepDtMs, 6),
    effectiveSampleRateHz: meanStepDtMs > 0 ? roundTo(1000 / meanStepDtMs, 4) : null,
  };
}

/**
 * Strictly validate and normalize a `.ksvx` (or legacy `rekart-arena-replay/v1`)
 * JSON document.
 *
 * Returns `{ ok, errors, warnings, normalized }`.
 */
export function validateKsvxDoc(raw) {
  const errors = [];
  const warnings = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["Top-level .ksvx payload must be a JSON object"], warnings, normalized: null };
  }

  // 1. Validate single built-in versioned `schema` (e.g. `"ksvx/v1.0"`)
  const rawSchema = typeof raw.schema === "string" ? raw.schema.trim() : "";
  const isLegacySchema = LEGACY_REPLAY_SCHEMAS.includes(rawSchema);
  let normalizedSchema = KSVX_SCHEMA;

  if (!rawSchema) {
    errors.push(`Missing schema (expected "${KSVX_SCHEMA}")`);
  } else if (isLegacySchema) {
    warnings.push(`Upgraded legacy schema "${rawSchema}" to "${KSVX_SCHEMA}"`);
  } else {
    const parsedSchema = parseKsvxSchema(rawSchema);
    if (!parsedSchema) {
      errors.push(
        `Unsupported schema "${rawSchema}" (expected "${KSVX_SCHEMA}" or compatible "ksvx/v${KSVX_SCHEMA_MAJOR}.<minor>")`
      );
    } else if (parsedSchema.major !== KSVX_SCHEMA_MAJOR) {
      errors.push(
        `Unsupported .ksvx major version "${parsedSchema.raw}" (this codec supports "ksvx/v${KSVX_SCHEMA_MAJOR}.x")`
      );
    } else {
      normalizedSchema = parsedSchema.canonical;
      if (!parsedSchema.hasMinor) {
        warnings.push(`Normalized shorthand schema "${parsedSchema.raw}" to "${normalizedSchema}"`);
      } else if (parsedSchema.minor > KSVX_SUPPORTED_MAX_MINOR) {
        warnings.push(
          `Forward-compatible schema "${normalizedSchema}" loaded by "${KSVX_SCHEMA}" codec; unknown optional fields are ignored safely`
        );
      }
    }
  }

  const mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "tt";
  if (!KSVX_LIMITS.validModes.includes(mode)) {
    errors.push(`Invalid mode "${raw.mode}" (expected one of: ${KSVX_LIMITS.validModes.join(", ")})`);
  }

  const trackId = typeof raw.trackId === "string" ? raw.trackId.trim() : "";
  if (!trackId || trackId.length > 128) {
    errors.push("Missing or invalid trackId (1..128 chars required)");
  }

  // 2. Validate arbitrary-frequency / variable-rate timing parameters
  const rawTimingMode =
    typeof raw.timingMode === "string" ? raw.timingMode.trim().toLowerCase() : "";
  if (rawTimingMode && !KSVX_LIMITS.validTimingModes.includes(rawTimingMode)) {
    errors.push(
      `Invalid timingMode "${raw.timingMode}" (expected one of: ${KSVX_LIMITS.validTimingModes.join(", ")})`
    );
  }

  const hasStepDtProp = raw.stepDtMs !== undefined;
  const hasRateProp = raw.sampleRateHz !== undefined;
  let explicitStepDtMs = undefined;
  let explicitRateHz = undefined;

  if (hasStepDtProp) {
    if (raw.stepDtMs === null) {
      explicitStepDtMs = null;
    } else {
      const n = Number(raw.stepDtMs);
      if (!Number.isFinite(n) || n < KSVX_LIMITS.minStepDtMs || n > KSVX_LIMITS.maxStepDtMs) {
        errors.push(
          `Invalid stepDtMs "${raw.stepDtMs}" (must be null for variable-rate or a finite number in [${KSVX_LIMITS.minStepDtMs}, ${KSVX_LIMITS.maxStepDtMs}])`
        );
      } else {
        explicitStepDtMs = roundTo(n, 6);
      }
    }
  }

  if (hasRateProp) {
    if (raw.sampleRateHz === null) {
      explicitRateHz = null;
    } else {
      const hz = Number(raw.sampleRateHz);
      const minHz = 1000 / KSVX_LIMITS.maxStepDtMs;
      const maxHz = 1000 / KSVX_LIMITS.minStepDtMs;
      if (!Number.isFinite(hz) || hz < minHz || hz > maxHz) {
        errors.push(
          `Invalid sampleRateHz "${raw.sampleRateHz}" (must be null for variable-rate or a finite number in [${roundTo(minHz, 4)}, ${maxHz}])`
        );
      } else {
        explicitRateHz = roundTo(hz, 4);
      }
    }
  }

  if (typeof explicitStepDtMs === "number" && typeof explicitRateHz === "number") {
    const product = explicitStepDtMs * explicitRateHz;
    if (Math.abs(product - 1000) > 2.5) {
      errors.push(
        `Inconsistent stepDtMs (${explicitStepDtMs} ms) and sampleRateHz (${explicitRateHz} Hz); expected stepDtMs * sampleRateHz ≈ 1000`
      );
    }
  }

  if (rawTimingMode === "fixed" && explicitStepDtMs === null && explicitRateHz === null) {
    errors.push(`timingMode "fixed" requires a positive stepDtMs or sampleRateHz (or uniform frame timestamps)`);
  }
  if (rawTimingMode === "variable" && (typeof explicitStepDtMs === "number" || typeof explicitRateHz === "number")) {
    errors.push(`timingMode "variable" must set stepDtMs and sampleRateHz to null (or omit them)`);
  }

  // Validate frameFields ordering (defaulting to canonical 24 fields when omitted only if frames have length 24)
  const fields = Array.isArray(raw.frameFields) ? raw.frameFields : [...KSVX_FRAME_FIELDS];
  if (fields.length !== KSVX_FRAME_FIELDS.length) {
    errors.push(`frameFields must contain exactly ${KSVX_FRAME_FIELDS.length} columns, got ${fields.length}`);
  } else {
    for (let i = 0; i < KSVX_FRAME_FIELDS.length; i += 1) {
      if (fields[i] !== KSVX_FRAME_FIELDS[i]) {
        errors.push(`frameFields[${i}] must be "${KSVX_FRAME_FIELDS[i]}", got "${fields[i]}"`);
        break;
      }
    }
  }

  if (!Array.isArray(raw.cars) || raw.cars.length === 0) {
    errors.push("cars[] must be a non-empty array (1..8 cars)");
  } else if (raw.cars.length > KSVX_LIMITS.maxCars) {
    errors.push(`cars[] exceeds maximum supported cars (${KSVX_LIMITS.maxCars})`);
  }

  const coordSpace =
    typeof raw.coordinateSpace === "string" && KSVX_LIMITS.validCoordinateSpaces.includes(raw.coordinateSpace)
      ? raw.coordinateSpace
      : raw.transform
        ? "web-track"
        : "native";
  const coordFrame =
    typeof raw.coordinateFrame === "string" && KSVX_LIMITS.validCoordinateFrames.includes(raw.coordinateFrame)
      ? raw.coordinateFrame
      : raw.transform && raw.transform.mirrorX
        ? "web-mirrored"
        : "native";

  let normalizedTransform = null;
  if (raw.transform !== undefined && raw.transform !== null) {
    if (typeof raw.transform !== "object" || Array.isArray(raw.transform)) {
      errors.push("transform must be an object or null");
    } else {
      const cx = finiteOr(raw.transform.centerX, 0);
      const cy = finiteOr(raw.transform.centerY, 0);
      const gz = finiteOr(raw.transform.groundZ, 0);
      normalizedTransform = {
        centerX: cx,
        centerY: cy,
        groundZ: gz,
        mirrorX: Boolean(raw.transform.mirrorX),
      };
    }
  }

  let durationMs = 0;
  const normalizedCars = [];

  if (Array.isArray(raw.cars) && errors.length === 0) {
    for (let cIdx = 0; cIdx < raw.cars.length; cIdx += 1) {
      const car = raw.cars[cIdx];
      if (!car || typeof car !== "object" || Array.isArray(car)) {
        errors.push(`cars[${cIdx}] must be an object`);
        continue;
      }
      if (!Array.isArray(car.frames) || car.frames.length === 0) {
        errors.push(`cars[${cIdx}].frames must be a non-empty array`);
        continue;
      }
      if (car.frames.length > KSVX_LIMITS.maxFramesPerCar) {
        errors.push(`cars[${cIdx}].frames exceeds maxFramesPerCar (${KSVX_LIMITS.maxFramesPerCar})`);
        continue;
      }

      const normFrames = new Array(car.frames.length);
      let maxSpeed = 0;
      let speedSum = 0;
      let prevT = -Infinity;

      for (let fIdx = 0; fIdx < car.frames.length; fIdx += 1) {
        const tuple = car.frames[fIdx];
        if (!Array.isArray(tuple) || tuple.length !== KSVX_FRAME_FIELDS.length) {
          errors.push(`cars[${cIdx}].frames[${fIdx}] must be an array of ${KSVX_FRAME_FIELDS.length} numbers`);
          break;
        }
        const cleanTuple = new Array(KSVX_FRAME_FIELDS.length);
        let tupleOk = true;
        for (let k = 0; k < KSVX_FRAME_FIELDS.length; k += 1) {
          const val = tuple[k];
          if (!isFiniteNum(val)) {
            errors.push(`cars[${cIdx}].frames[${fIdx}][${k}] (${KSVX_FRAME_FIELDS[k]}) must be a finite number`);
            tupleOk = false;
            break;
          }
          cleanTuple[k] = val === 0 ? 0 : val;
        }
        if (!tupleOk) break;

        if (cleanTuple[0] < 0) {
          errors.push(`cars[${cIdx}].frames[${fIdx}].tMs must be >= 0`);
          break;
        }
        if (cleanTuple[0] < prevT) {
          errors.push(`cars[${cIdx}].frames[${fIdx}].tMs is non-monotonic (${cleanTuple[0]} < ${prevT})`);
          break;
        }
        prevT = cleanTuple[0];

        const maskVal = cleanTuple[12];
        if (!Number.isInteger(maskVal) || maskVal < 0 || maskVal > KSVX_CONTROL_BITS.MASK) {
          errors.push(`cars[${cIdx}].frames[${fIdx}].mask must be an integer in [0, 127], got ${maskVal}`);
          break;
        }

        if (cleanTuple[11] > maxSpeed) maxSpeed = cleanTuple[11];
        speedSum += cleanTuple[11];
        normFrames[fIdx] = cleanTuple;
      }

      if (errors.length > 0) break;

      const lastFrame = normFrames.length > 0 ? normFrames[normFrames.length - 1] : null;
      const lastT = lastFrame ? lastFrame[0] : 0;
      if (lastT > durationMs) durationMs = lastT;

      const avgSpeed = normFrames.length > 0 ? speedSum / normFrames.length : 0;
      const finished = Boolean(car.finished);
      const rawFinishMs = isFiniteNum(car.finishMs)
        ? car.finishMs
        : isFiniteNum(car.finishTimeMs)
          ? car.finishTimeMs
          : null;
      const finishMs =
        finished && rawFinishMs !== null && rawFinishMs >= 0
          ? rawFinishMs
          : finished
            ? lastT
            : null;
      const carIndex =
        Number.isInteger(car.carIndex) && car.carIndex >= 0
          ? car.carIndex
          : Number.isInteger(car.slot) && car.slot >= 0
            ? car.slot
            : cIdx;
      const finalLap = Number.isInteger(car.finalLap)
        ? car.finalLap
        : Number.isInteger(car.lap)
          ? car.lap
          : lastFrame
            ? Math.trunc(lastFrame[22])
            : 0;
      const finalLapProgress = isFiniteNum(car.finalLapProgress)
        ? car.finalLapProgress
        : isFiniteNum(car.lapProgress)
          ? car.lapProgress
          : lastFrame
            ? lastFrame[23]
            : 0;
      const totalDistance = isFiniteNum(car.totalDistance)
        ? car.totalDistance
        : isFiniteNum(car.distanceMeters)
          ? car.distanceMeters
          : 0;

      const normCar = {
        carIndex,
        label:
          typeof car.label === "string" && car.label.trim()
            ? car.label.trim().slice(0, 80)
            : `Car #${cIdx + 1}`,
        team:
          typeof car.team === "string" && car.team.trim()
            ? car.team.trim().slice(0, 80)
            : `car-${cIdx + 1}`,
        kartId:
          typeof car.kartId === "string" && car.kartId.trim()
            ? car.kartId.trim().slice(0, 80)
            : "demo_kart",
        color:
          typeof car.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(car.color.trim())
            ? car.color.trim()
            : KSVX_CAR_PALETTE[cIdx % KSVX_CAR_PALETTE.length],
        finished,
        finishMs,
        finalLap,
        finalLapProgress,
        totalDistance,
        maxSpeedKmh: isFiniteNum(car.maxSpeedKmh) ? car.maxSpeedKmh : Number(maxSpeed.toFixed(2)),
        avgSpeedKmh: isFiniteNum(car.avgSpeedKmh) ? car.avgSpeedKmh : Number(avgSpeed.toFixed(2)),
        frames: normFrames,
        debugPrimitives: Array.isArray(car.debugPrimitives) ? car.debugPrimitives : [],
      };

      // Optional WebClient / multi-car / lossless-input metadata (backward-compatible in ksvx/v1.0)
      if (typeof car.driverId === "string" && car.driverId.trim()) {
        normCar.driverId = car.driverId.trim().slice(0, 80);
      }
      if (
        car.driverSource === "kart-link" ||
        car.driverSource === "preference" ||
        car.driverSource === "team-hash" ||
        car.driverSource === "match-dedup"
      ) {
        normCar.driverSource = car.driverSource;
      }
      if (Number.isInteger(car.officialColorId) && car.officialColorId >= 0) {
        normCar.officialColorId = car.officialColorId;
      }
      if (typeof car.isPlayer === "boolean") {
        normCar.isPlayer = car.isPlayer;
      }
      if (car.status === "finished" || car.status === "retired" || car.status === "dnf") {
        normCar.status = car.status;
      }
      if (Number.isInteger(car.rank) && car.rank >= 1) {
        normCar.rank = car.rank;
      } else if (car.rank === null && (normCar.status !== undefined || normCar.isPlayer !== undefined)) {
        normCar.rank = null;
      }
      if (Array.isArray(car.lapSplitsMs)) {
        let splitsOk = true;
        let prevSplit = -1;
        for (let sIdx = 0; sIdx < car.lapSplitsMs.length; sIdx += 1) {
          const sp = car.lapSplitsMs[sIdx];
          if (!isFiniteNum(sp) || sp < 0 || sp < prevSplit) {
            splitsOk = false;
            break;
          }
          prevSplit = sp;
        }
        if (splitsOk) {
          normCar.lapSplitsMs = car.lapSplitsMs.slice();
        }
      }
      if (car.customKartRecipe && typeof car.customKartRecipe === "object" && !Array.isArray(car.customKartRecipe)) {
        normCar.customKartRecipe = { ...car.customKartRecipe };
      }
      if (car.inputLog && typeof car.inputLog === "object" && !Array.isArray(car.inputLog)) {
        const log = car.inputLog;
        const rawMasks = Array.isArray(log.masks) ? log.masks : null;
        if (rawMasks && rawMasks.length <= KSVX_LIMITS.maxFramesPerCar) {
          let masksOk = true;
          const cleanMasks = new Array(rawMasks.length);
          for (let mIdx = 0; mIdx < rawMasks.length; mIdx += 1) {
            const mv = rawMasks[mIdx];
            if (!Number.isInteger(mv) || mv < 0 || mv > KSVX_CONTROL_BITS.MASK) {
              masksOk = false;
              break;
            }
            cleanMasks[mIdx] = mv;
          }
          if (masksOk) {
            const cleanLog = {
              actionSpace:
                typeof log.actionSpace === "string" && log.actionSpace.trim()
                  ? log.actionSpace.trim().slice(0, 64)
                  : "keys7_var",
              stepDtMs:
                log.stepDtMs === null
                  ? null
                  : isFiniteNum(log.stepDtMs) && log.stepDtMs > 0
                    ? roundTo(log.stepDtMs, 6)
                    : null,
              startTimeMs: isFiniteNum(log.startTimeMs) ? log.startTimeMs : null,
              totalMs: isFiniteNum(log.totalMs) && log.totalMs >= 0 ? log.totalMs : 0,
              valid: log.valid !== false,
              masks: cleanMasks,
            };
            if (typeof log.holdUpPreGo === "boolean") {
              cleanLog.holdUpPreGo = log.holdUpPreGo;
            }
            if (Array.isArray(log.dtMs) && log.dtMs.length === cleanMasks.length) {
              let dtsOk = true;
              const cleanDts = new Array(log.dtMs.length);
              for (let dIdx = 0; dIdx < log.dtMs.length; dIdx += 1) {
                const dv = log.dtMs[dIdx];
                if (!isFiniteNum(dv) || dv <= 0 || dv > KSVX_LIMITS.maxStepDtMs) {
                  dtsOk = false;
                  break;
                }
                cleanDts[dIdx] = dv;
              }
              if (dtsOk) {
                cleanLog.dtMs = cleanDts;
              }
            }
            if (log.frameEvents !== undefined) {
              const feRes = normalizeKsvxFrameEvents(log.frameEvents, cleanMasks.length);
              if (!feRes.ok) {
                errors.push(`cars[${cIdx}].inputLog.${feRes.error}`);
              } else {
                cleanLog.frameEvents = feRes.frameEvents;
              }
            }
            normCar.inputLog = cleanLog;
          }
        }
      }
      if (car.frameEvents !== undefined) {
        const expectedSteps = Math.max(0, normFrames.length - 1);
        const feRes = normalizeKsvxFrameEvents(car.frameEvents, expectedSteps);
        if (!feRes.ok) {
          errors.push(`cars[${cIdx}].${feRes.error}`);
        } else {
          normCar.frameEvents = feRes.frameEvents;
        }
      }
      if (car.meta && typeof car.meta === "object" && !Array.isArray(car.meta)) {
        normCar.meta = { ...car.meta };
      }

      normalizedCars.push(normCar);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, normalized: null };
  }

  // Resolve final timingMode / stepDtMs / sampleRateHz without locking to 16 ms
  const measured = inspectFrameTiming(normalizedCars);
  let timingMode = rawTimingMode || "";
  let stepDtMs = null;
  let sampleRateHz = null;

  if (timingMode === "variable" || explicitStepDtMs === null || explicitRateHz === null) {
    timingMode = "variable";
    stepDtMs = null;
    sampleRateHz = null;
  } else if (typeof explicitStepDtMs === "number") {
    timingMode = "fixed";
    stepDtMs = explicitStepDtMs;
    sampleRateHz = typeof explicitRateHz === "number" ? explicitRateHz : roundTo(1000 / stepDtMs, 4);
  } else if (typeof explicitRateHz === "number") {
    timingMode = "fixed";
    sampleRateHz = explicitRateHz;
    stepDtMs = roundTo(1000 / sampleRateHz, 6);
  } else if (measured.intervalCount > 0 && measured.uniform && measured.meanStepDtMs > 0) {
    timingMode = "fixed";
    stepDtMs = measured.meanStepDtMs;
    sampleRateHz = roundTo(1000 / stepDtMs, 4);
  } else if (measured.intervalCount > 0) {
    timingMode = "variable";
    stepDtMs = null;
    sampleRateHz = null;
  } else if (isLegacySchema) {
    timingMode = "fixed";
    stepDtMs = 32;
    sampleRateHz = 31.25;
  } else {
    timingMode = "variable";
    stepDtMs = null;
    sampleRateHz = null;
  }

  const normalizedMeta =
    raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta)
      ? { ...raw.meta }
      : {};
  const hasExplicitTransformGate =
    (raw.transformGateMode !== undefined && raw.transformGateMode !== null) ||
    (normalizedMeta.transformGateMode !== undefined && normalizedMeta.transformGateMode !== null) ||
    (normalizedMeta.rules &&
      typeof normalizedMeta.rules === "object" &&
      !Array.isArray(normalizedMeta.rules) &&
      normalizedMeta.rules.transformGateMode !== undefined &&
      normalizedMeta.rules.transformGateMode !== null);
  if (hasExplicitTransformGate) {
    const resolvedGate = resolveKsvxTransformGateMode(raw, { strict: true });
    if (!resolvedGate) {
      return {
        ok: false,
        errors: [
          `Invalid or conflicting transformGateMode (expected one of: ${KSVX_LIMITS.validTransformGateModes.join(", ")})`,
        ],
        warnings,
        normalized: null,
      };
    }
    normalizedMeta.transformGateMode = resolvedGate;
  }

  const normalized = {
    schema: normalizedSchema,
    replayId:
      typeof raw.replayId === "string" && raw.replayId.trim()
        ? raw.replayId.trim().slice(0, 120)
        : "imported-ksvx",
    mode,
    source: typeof raw.source === "string" && raw.source.trim() ? raw.source.trim().slice(0, 64) : "ksvx",
    createdAt:
      typeof raw.createdAt === "string" && !Number.isNaN(Date.parse(raw.createdAt))
        ? raw.createdAt
        : new Date().toISOString(),
    engineId:
      typeof raw.engineId === "string" && raw.engineId.trim()
        ? raw.engineId.trim().slice(0, 64)
        : "unknown",
    engineSha256: typeof raw.engineSha256 === "string" ? raw.engineSha256.trim().slice(0, 96) : "",
    trackId,
    laps: Number.isInteger(raw.laps) && raw.laps > 0 ? raw.laps : 2,
    timingMode,
    stepDtMs,
    sampleRateHz,
    durationMs: isFiniteNum(raw.durationMs) && raw.durationMs >= durationMs ? raw.durationMs : durationMs,
    coordinateSpace: coordSpace,
    coordinateFrame: coordFrame,
    transform: normalizedTransform,
    frameFields: [...KSVX_FRAME_FIELDS],
    cars: normalizedCars,
    meta: normalizedMeta,
  };

  return { ok: true, errors: [], warnings, normalized };
}

export function parseKsvxText(text) {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, doc: null, errors: ["Empty .ksvx content"], warnings: [] };
  }
  const byteLen = new TextEncoder().encode(text).byteLength;
  if (byteLen > KSVX_LIMITS.maxFileBytes) {
    return {
      ok: false,
      doc: null,
      errors: [`.ksvx file exceeds maximum allowed size (${KSVX_LIMITS.maxFileBytes} bytes)`],
      warnings: [],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      doc: null,
      errors: [`Invalid JSON in .ksvx file: ${err.message}`],
      warnings: [],
    };
  }
  const res = validateKsvxDoc(parsed);
  return {
    ok: res.ok,
    doc: res.normalized,
    errors: res.errors,
    warnings: res.warnings,
  };
}

export function serializeKsvxDoc(doc, { pretty = false } = {}) {
  const checked = validateKsvxDoc(doc);
  if (!checked.ok) {
    throw new Error(`Cannot serialize invalid .ksvx document: ${checked.errors.join("; ")}`);
  }
  return pretty ? `${JSON.stringify(checked.normalized, null, 2)}\n` : `${JSON.stringify(checked.normalized)}\n`;
}

export function summarizeKsvxDoc(doc) {
  const cars = Array.isArray(doc && doc.cars) ? doc.cars : [];
  const measured = inspectFrameTiming(cars);
  const stepDtMs =
    doc && doc.stepDtMs !== null && Number.isFinite(Number(doc.stepDtMs)) && Number(doc.stepDtMs) > 0
      ? Number(doc.stepDtMs)
      : null;
  const sampleRateHz =
    doc && doc.sampleRateHz !== null && Number.isFinite(Number(doc.sampleRateHz)) && Number(doc.sampleRateHz) > 0
      ? Number(doc.sampleRateHz)
      : stepDtMs !== null
        ? roundTo(1000 / stepDtMs, 4)
        : null;
  const timingMode =
    doc && (doc.timingMode === "variable" || doc.timingMode === "fixed")
      ? doc.timingMode
      : stepDtMs !== null
        ? "fixed"
        : "variable";

  return {
    schema: (doc && doc.schema) || KSVX_SCHEMA,
    replayId: (doc && doc.replayId) || "",
    mode: (doc && doc.mode) || "tt",
    source: (doc && doc.source) || "ksvx",
    createdAt: (doc && doc.createdAt) || null,
    engineId: (doc && doc.engineId) || "unknown",
    engineSha256: (doc && doc.engineSha256) || "",
    trackId: (doc && doc.trackId) || "",
    laps: Number(doc && doc.laps) || 2,
    timingMode,
    stepDtMs,
    sampleRateHz,
    effectiveSampleRateHz: sampleRateHz ?? measured.effectiveSampleRateHz,
    minStepDtMs: measured.minStepDtMs,
    maxStepDtMs: measured.maxStepDtMs,
    durationMs: Number(doc && doc.durationMs) || 0,
    coordinateSpace: (doc && doc.coordinateSpace) || "native",
    coordinateFrame: (doc && doc.coordinateFrame) || "native",
    carCount: cars.length,
    totalFrames: cars.reduce((sum, c) => sum + (Array.isArray(c.frames) ? c.frames.length : 0), 0),
    cars: cars.map((c, idx) => {
      const frames = Array.isArray(c.frames) ? c.frames : [];
      let nonZeroMaskCount = 0;
      for (const f of frames) {
        if ((Number(f[12]) & KSVX_CONTROL_BITS.MASK) !== 0) nonZeroMaskCount += 1;
      }
      return {
        carIndex: c.carIndex ?? idx,
        label: c.label || `Car #${idx + 1}`,
        team: c.team || "",
        kartId: c.kartId || "",
        color: c.color || KSVX_CAR_PALETTE[idx % KSVX_CAR_PALETTE.length],
        frameCount: frames.length,
        hasInputs: nonZeroMaskCount > 0,
        nonZeroMaskFrames: nonZeroMaskCount,
        finished: Boolean(c.finished),
        finishMs: c.finishMs ?? null,
        finalLap: c.finalLap ?? 0,
        maxSpeedKmh: c.maxSpeedKmh ?? 0,
        avgSpeedKmh: c.avgSpeedKmh ?? 0,
      };
    }),
  };
}

/**
 * Extract exact per-step 7-bit input masks and RLE `inputScript` segments from a `.ksvx` car.
 * Supports ANY fixed frequency as well as variable-dt per-frame timestamps.
 */
export function extractInputTimelineFromKsvxCar(car, nominalStepDtMs = null) {
  const frames = Array.isArray(car && car.frames) ? car.frames : [];
  const measured = inspectFrameTiming([{ frames }]);
  const fallbackDt =
    Number.isFinite(Number(nominalStepDtMs)) && Number(nominalStepDtMs) > 0
      ? Number(nominalStepDtMs)
      : measured.meanStepDtMs || 32;

  const steps = [];
  let hasNonZeroInput = false;
  const frameStepCount = Math.max(0, frames.length - 1);
  const logEvents =
    car && car.inputLog && Array.isArray(car.inputLog.frameEvents) &&
    car.inputLog.frameEvents.length === frameStepCount
      ? car.inputLog.frameEvents
      : null;
  const carEvents =
    !logEvents && car && Array.isArray(car.frameEvents) &&
    car.frameEvents.length === frameStepCount
      ? car.frameEvents
      : null;
  const resolvedFrameEvents = logEvents || carEvents;
  const hasActionEvents = Boolean(resolvedFrameEvents);

  // Frame 0 is the initial pose; each subsequent frame f[i] (i >= 1) records the mask
  // applied over interval [f[i-1].tMs, f[i].tMs].
  for (let i = 1; i < frames.length; i += 1) {
    const tStartMs = frames[i - 1][0];
    const tMs = frames[i][0];
    const rawDt = tMs - tStartMs;
    const dtMs = Number.isFinite(rawDt) && rawDt > 0 ? roundTo(rawDt, 6) : fallbackDt;
    const mask7Bit = Number(frames[i][12]) & KSVX_CONTROL_BITS.MASK;
    if (mask7Bit !== 0) hasNonZeroInput = true;
    const stepObj = {
      step: i - 1,
      tStartMs,
      tMs,
      dtMs,
      mask7Bit,
    };
    if (resolvedFrameEvents) {
      const evs = resolvedFrameEvents[i - 1];
      stepObj.actionEvents = Array.isArray(evs) ? evs.map((e) => ({ ...e })) : [];
      if (stepObj.actionEvents.length > 0) hasNonZeroInput = true;
    }
    steps.push(stepObj);
  }

  const inputScript = [];
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    const m = st.mask7Bit;
    const prev = inputScript[inputScript.length - 1];
    if (prev && prev.mask7Bit === m && Math.abs(prev.endMs - st.tStartMs) < 1e-4) {
      prev.endMs = st.tMs;
    } else {
      inputScript.push({
        startMs: st.tStartMs,
        endMs: st.tMs,
        mask7Bit: m,
        keys: maskToKeyNames(m),
      });
    }
  }

  const isUniform =
    nominalStepDtMs !== null && Number.isFinite(Number(nominalStepDtMs)) && Number(nominalStepDtMs) > 0
      ? measured.intervalCount === 0 || measured.uniform
      : measured.uniform;
  const resolvedStepDtMs = isUniform
    ? (Number.isFinite(Number(nominalStepDtMs)) && Number(nominalStepDtMs) > 0
        ? roundTo(Number(nominalStepDtMs), 6)
        : measured.meanStepDtMs)
    : null;
  const timingMode = resolvedStepDtMs !== null ? "fixed" : "variable";
  const totalDurationMs =
    frames.length >= 2
      ? Math.max(0, frames[frames.length - 1][0] - frames[0][0])
      : 0;

  return {
    timingMode,
    stepDtMs: resolvedStepDtMs,
    nominalStepDtMs: resolvedStepDtMs ?? measured.meanStepDtMs ?? fallbackDt,
    sampleRateHz: resolvedStepDtMs !== null ? roundTo(1000 / resolvedStepDtMs, 4) : null,
    effectiveSampleRateHz:
      resolvedStepDtMs !== null ? roundTo(1000 / resolvedStepDtMs, 4) : measured.effectiveSampleRateHz,
    stepCount: steps.length,
    totalDurationMs: roundTo(totalDurationMs, 6),
    hasNonZeroInput,
    hasActionEvents,
    steps,
    inputScript,
  };
}

function quatAngleDeg(a, b) {
  const aw = finiteOr(a[0], 1);
  const ax = finiteOr(a[1], 0);
  const ay = finiteOr(a[2], 0);
  const az = finiteOr(a[3], 0);
  const bw = finiteOr(b[0], 1);
  const bx = finiteOr(b[1], 0);
  const by = finiteOr(b[2], 0);
  const bz = finiteOr(b[3], 0);
  if (
    (aw === bw && ax === bx && ay === by && az === bz) ||
    (aw === -bw && ax === -bx && ay === -by && az === -bz)
  ) {
    return 0;
  }
  const na = Math.hypot(aw, ax, ay, az) || 1;
  const nb = Math.hypot(bw, bx, by, bz) || 1;
  const dot = Math.min(1, Math.abs((aw * bw + ax * bx + ay * by + az * bz) / (na * nb)));
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

function sampleFrameAtTime(frames, tMs) {
  const n = frames.length;
  if (n === 0) return null;
  if (tMs <= frames[0][0] + 1e-6) return frames[0];
  if (tMs >= frames[n - 1][0] - 1e-6) return frames[n - 1];

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid][0] <= tMs) lo = mid;
    else hi = mid;
  }

  const f0 = frames[lo];
  const f1 = frames[hi];
  const span = f1[0] - f0[0];
  if (span <= 1e-9) return f0;
  const alpha = Math.max(0, Math.min(1, (tMs - f0[0]) / span));
  if (alpha <= 1e-6) return f0;
  if (alpha >= 1 - 1e-6) return f1;

  // Continuous linear interpolation + shortest-path normalized quaternion blend
  const lerp = (a, b) => a + (b - a) * alpha;
  let bw = f1[4], bx = f1[5], by = f1[6], bz = f1[7];
  const dot = f0[4] * bw + f0[5] * bx + f0[6] * by + f0[7] * bz;
  if (dot < 0) {
    bw = -bw;
    bx = -bx;
    by = -by;
    bz = -bz;
  }
  let qw = lerp(f0[4], bw);
  let qx = lerp(f0[5], bx);
  let qy = lerp(f0[6], by);
  let qz = lerp(f0[7], bz);
  const qLen = Math.hypot(qw, qx, qy, qz) || 1;
  qw /= qLen;
  qx /= qLen;
  qy /= qLen;
  qz /= qLen;

  // Discrete flags/inputs take nearest frame
  const nearest = alpha < 0.5 ? f0 : f1;
  return [
    tMs,
    lerp(f0[1], f1[1]),
    lerp(f0[2], f1[2]),
    lerp(f0[3], f1[3]),
    qw,
    qx,
    qy,
    qz,
    lerp(f0[8], f1[8]),
    lerp(f0[9], f1[9]),
    lerp(f0[10], f1[10]),
    lerp(f0[11], f1[11]),
    nearest[12],
    lerp(f0[13], f1[13]),
    nearest[14],
    nearest[15],
    nearest[16],
    nearest[17],
    lerp(f0[18], f1[18]),
    nearest[19],
    nearest[20],
    nearest[21],
    nearest[22],
    lerp(f0[23], f1[23]),
  ];
}

function shouldUseTimeAlignment(obsFrames, refFrames) {
  const n = Math.min(obsFrames.length, refFrames.length);
  if (n < 2) return false;
  // If overlapping frame timestamps diverge by > 0.5 ms, streams have different
  // sampling frequencies or variable timesteps -> align by timestamp `tMs`.
  for (let i = 0; i < n; i += 1) {
    if (Math.abs(obsFrames[i][0] - refFrames[i][0]) > 0.5) {
      return true;
    }
  }
  return false;
}

/**
 * Compute comprehensive 24-field physics parity metrics between two `.ksvx` car trajectories.
 *
 * Automatically chooses:
 *   - `"exact-step"`: step-for-step lockstep comparison when timestamps match.
 *   - `"time-aligned"`: continuous-time interpolation + quaternion NLERP comparison
 *     when the two `.ksvx` files were captured at different frequencies or variable dt
 *     (e.g. Official Client 60 Hz `.ksvx` vs ReKart 62.5 Hz `.ksvx`).
 */
export function compareKsvxCars(observedCar, referenceCar, { tolerance = 0 } = {}) {
  const obsFrames = Array.isArray(observedCar && observedCar.frames) ? observedCar.frames : [];
  const refFrames = Array.isArray(referenceCar && referenceCar.frames) ? referenceCar.frames : [];
  const tol = Number.isFinite(Number(tolerance)) && Number(tolerance) >= 0 ? Number(tolerance) : 0;

  const obsTiming = inspectFrameTiming([{ frames: obsFrames }]);
  const refTiming = inspectFrameTiming([{ frames: refFrames }]);
  const useTimeAlign = shouldUseTimeAlignment(obsFrames, refFrames);
  const alignmentMode = useTimeAlign ? "time-aligned" : "exact-step";

  const frameCountDiff = Math.abs(obsFrames.length - refFrames.length);
  const obsStart = obsFrames.length > 0 ? obsFrames[0][0] : 0;
  const obsEnd = obsFrames.length > 0 ? obsFrames[obsFrames.length - 1][0] : 0;
  const refStart = refFrames.length > 0 ? refFrames[0][0] : 0;
  const refEnd = refFrames.length > 0 ? refFrames[refFrames.length - 1][0] : 0;
  const overlapStart = Math.max(obsStart, refStart);
  const overlapEnd = Math.min(obsEnd, refEnd);
  const timeOverlapMs = obsFrames.length > 0 && refFrames.length > 0 ? Math.max(0, overlapEnd - overlapStart) : 0;

  let matchedFrames = 0;
  let posSqSum = 0;
  let positionMaxDeltaM = 0;
  let positionMaxDeltaAtMs = 0;
  let velocityMaxDeltaMps = 0;
  let orientationMaxAngleDeg = 0;
  let speedMaxDeltaKmh = 0;
  let driftGaugeMaxDelta = 0;
  let nitroSlotsMaxDelta = 0;
  let exceedGaugeMaxDelta = 0;
  let lapProgressMaxDelta = 0;
  let maxAbsDelta = 0;

  let firstDivergence05mMs = null;
  let firstDivergence10mMs = null;

  let maskMismatchCount = 0;
  let boostActiveMismatchCount = 0;
  let miniBoostMismatchCount = 0;
  let dualBoostMismatchCount = 0;
  let exceedActiveMismatchCount = 0;
  let driftingMismatchCount = 0;
  let groundedMismatchCount = 0;
  let lapMismatchCount = 0;

  const evalPair = (o, r) => {
    matchedFrames += 1;
    const tMs = r[0];

    const dx = o[1] - r[1];
    const dy = o[2] - r[2];
    const dz = o[3] - r[3];
    const posDist = Math.hypot(dx, dy, dz);
    posSqSum += posDist * posDist;
    if (posDist > positionMaxDeltaM) {
      positionMaxDeltaM = posDist;
      positionMaxDeltaAtMs = tMs;
    }
    if (firstDivergence05mMs === null && posDist > 0.5) firstDivergence05mMs = tMs;
    if (firstDivergence10mMs === null && posDist > 1.0) firstDivergence10mMs = tMs;

    const velDist = Math.hypot(o[8] - r[8], o[9] - r[9], o[10] - r[10]);
    if (velDist > velocityMaxDeltaMps) velocityMaxDeltaMps = velDist;

    const angDeg = quatAngleDeg([o[4], o[5], o[6], o[7]], [r[4], r[5], r[6], r[7]]);
    if (angDeg > orientationMaxAngleDeg) orientationMaxAngleDeg = angDeg;

    const speedDiff = Math.abs(o[11] - r[11]);
    if (speedDiff > speedMaxDeltaKmh) speedMaxDeltaKmh = speedDiff;

    const driftDiff = Math.abs(o[13] - r[13]);
    if (driftDiff > driftGaugeMaxDelta) driftGaugeMaxDelta = driftDiff;

    const nitroDiff = Math.abs(o[14] - r[14]);
    if (nitroDiff > nitroSlotsMaxDelta) nitroSlotsMaxDelta = nitroDiff;

    const exceedDiff = Math.abs(o[18] - r[18]);
    if (exceedDiff > exceedGaugeMaxDelta) exceedGaugeMaxDelta = exceedDiff;

    const lpDiff = Math.abs(o[23] - r[23]);
    if (lpDiff > lapProgressMaxDelta) lapProgressMaxDelta = lpDiff;

    const numericMax = Math.max(
      posDist,
      velDist,
      speedDiff,
      driftDiff,
      nitroDiff,
      exceedDiff
    );
    if (numericMax > maxAbsDelta) maxAbsDelta = numericMax;

    if ((o[12] & 127) !== (r[12] & 127)) maskMismatchCount += 1;
    if (Boolean(o[15]) !== Boolean(r[15])) boostActiveMismatchCount += 1;
    if (Boolean(o[16]) !== Boolean(r[16])) miniBoostMismatchCount += 1;
    if (Boolean(o[17]) !== Boolean(r[17])) dualBoostMismatchCount += 1;
    if (Boolean(o[19]) !== Boolean(r[19])) exceedActiveMismatchCount += 1;
    if (Boolean(o[20]) !== Boolean(r[20])) driftingMismatchCount += 1;
    if (Boolean(o[21]) !== Boolean(r[21])) groundedMismatchCount += 1;
    if (Math.trunc(o[22]) !== Math.trunc(r[22])) lapMismatchCount += 1;
  };

  if (!useTimeAlign) {
    const count = Math.min(obsFrames.length, refFrames.length);
    for (let i = 0; i < count; i += 1) {
      evalPair(obsFrames[i], refFrames[i]);
    }
  } else if (obsFrames.length > 0 && refFrames.length > 0) {
    for (let i = 0; i < refFrames.length; i += 1) {
      const r = refFrames[i];
      const tMs = r[0];
      if (tMs < overlapStart - 1e-6 || tMs > overlapEnd + 1e-6) continue;
      const o = sampleFrameAtTime(obsFrames, tMs);
      if (o) evalPair(o, r);
    }
  }

  const positionRmsM = matchedFrames > 0 ? Math.sqrt(posSqSum / matchedFrames) : 0;
  const totalFlagMismatches =
    boostActiveMismatchCount +
    miniBoostMismatchCount +
    dualBoostMismatchCount +
    exceedActiveMismatchCount +
    driftingMismatchCount +
    groundedMismatchCount +
    lapMismatchCount;

  const refFinishMs = referenceCar && referenceCar.finished ? referenceCar.finishMs : null;
  const obsFinishMs = observedCar && observedCar.finished ? observedCar.finishMs : null;
  const finishDeltaMs =
    isFiniteNum(refFinishMs) && isFiniteNum(obsFinishMs) ? obsFinishMs - refFinishMs : null;

  const frameGateOk = useTimeAlign ? matchedFrames > 0 : frameCountDiff === 0;
  const ok =
    matchedFrames > 0 &&
    frameGateOk &&
    maxAbsDelta <= tol &&
    orientationMaxAngleDeg <= (tol > 0 ? tol * 10 : 1e-3) &&
    totalFlagMismatches === 0;

  return {
    ok,
    alignmentMode,
    tolerance: tol,
    matchedFrames,
    referenceFrames: refFrames.length,
    observedFrames: obsFrames.length,
    frameCountDiff,
    timeOverlapMs: roundTo(timeOverlapMs, 4),
    referenceEffectiveHz: refTiming.effectiveSampleRateHz,
    observedEffectiveHz: obsTiming.effectiveSampleRateHz,
    maxAbsDelta,
    positionRmsM,
    positionMaxDeltaM,
    positionMaxDeltaAtMs,
    firstDivergence05mMs,
    firstDivergence10mMs,
    velocityMaxDeltaMps,
    orientationMaxAngleDeg,
    speedMaxDeltaKmh,
    driftGaugeMaxDelta,
    nitroSlotsMaxDelta,
    exceedGaugeMaxDelta,
    lapProgressMaxDelta,
    maskMismatchCount,
    boostActiveMismatchCount,
    miniBoostMismatchCount,
    dualBoostMismatchCount,
    exceedActiveMismatchCount,
    driftingMismatchCount,
    groundedMismatchCount,
    lapMismatchCount,
    totalFlagMismatches,
    finishDeltaMs,
  };
}

/**
 * Combine a reference `.ksvx` car + 1..7 candidate engine cars into a single
 * synchronized multi-car `ghost` `.ksvx` ready to inspect visually in the 3D Replay Studio.
 * Supports combining cars recorded at different sampling frequencies into one ghost replay.
 */
export function buildGhostComparisonKsvx({
  referenceDoc,
  referenceCarIndex = 0,
  candidateCars = [],
  replayId = null,
} = {}) {
  const checked = validateKsvxDoc(referenceDoc);
  if (!checked.ok) {
    throw new Error(`Invalid reference .ksvx: ${checked.errors.join("; ")}`);
  }
  const refDoc = checked.normalized;
  const refCar = refDoc.cars[referenceCarIndex] || refDoc.cars[0];
  const mergedCars = [
    {
      ...refCar,
      carIndex: 0,
      label: `Reference (${refDoc.engineId})`,
      color: "#10b981",
    },
  ];
  for (let i = 0; i < candidateCars.length && mergedCars.length < KSVX_LIMITS.maxCars; i += 1) {
    const cand = candidateCars[i];
    mergedCars.push({
      ...cand,
      carIndex: mergedCars.length,
      color: cand.color || KSVX_CAR_PALETTE[(i + 1) % KSVX_CAR_PALETTE.length],
    });
  }

  let durationMs = refDoc.durationMs;
  for (const c of mergedCars) {
    const lastT = c.frames.length > 0 ? c.frames[c.frames.length - 1][0] : 0;
    if (lastT > durationMs) durationMs = lastT;
  }

  const combinedTiming = inspectFrameTiming(mergedCars);
  const allUniformAtRef =
    refDoc.timingMode === "fixed" &&
    refDoc.stepDtMs !== null &&
    (combinedTiming.intervalCount === 0 ||
      (combinedTiming.uniform && Math.abs(combinedTiming.meanStepDtMs - refDoc.stepDtMs) <= 1e-2));

  return {
    schema: KSVX_SCHEMA,
    replayId: replayId || `${refDoc.trackId}-ghost-compare`,
    mode: "ghost",
    source: "ksvx-compare",
    createdAt: new Date().toISOString(),
    engineId: "multi-engine-compare",
    engineSha256: refDoc.engineSha256 || "",
    trackId: refDoc.trackId,
    laps: refDoc.laps,
    timingMode: allUniformAtRef ? "fixed" : "variable",
    stepDtMs: allUniformAtRef ? refDoc.stepDtMs : null,
    sampleRateHz: allUniformAtRef ? refDoc.sampleRateHz : null,
    durationMs,
    coordinateSpace: refDoc.coordinateSpace,
    coordinateFrame: refDoc.coordinateFrame,
    transform: refDoc.transform ? { ...refDoc.transform } : null,
    frameFields: [...KSVX_FRAME_FIELDS],
    cars: mergedCars,
    meta: {
      comparisonReferenceEngine: refDoc.engineId,
      comparisonReferenceReplayId: refDoc.replayId,
    },
  };
}

/**
 * Generate a compact, zero-IP synthetic `.ksvx` sample file for schema inspection
 * and parser/tool integration testing. Supports any positive `stepDtMs` / `sampleRateHz`.
 */
export function buildSampleDemoKsvx({ stepDtMs = 16, sampleRateHz = null } = {}) {
  const resolvedStep =
    Number.isFinite(Number(sampleRateHz)) && Number(sampleRateHz) > 0
      ? roundTo(1000 / Number(sampleRateHz), 6)
      : Number.isFinite(Number(stepDtMs)) && Number(stepDtMs) > 0
        ? roundTo(Number(stepDtMs), 6)
        : 16;
  const resolvedRate = roundTo(1000 / resolvedStep, 4);
  const totalDurationMs = 640;
  const totalSteps = Math.max(4, Math.round(totalDurationMs / resolvedStep));
  const frames = [];
  let y = 0;
  let vy = 0;
  for (let i = 0; i <= totalSteps; i += 1) {
    const tMs = roundTo(i * resolvedStep, 4);
    const drifting = tMs >= 384 ? 1 : 0;
    const mask =
      i === 0
        ? 0
        : drifting
          ? KSVX_CONTROL_BITS.UP | KSVX_CONTROL_BITS.SHIFT | KSVX_CONTROL_BITS.RIGHT
          : KSVX_CONTROL_BITS.UP;
    const accel = i === 0 ? 0 : 18.5;
    if (i > 0) {
      vy -= accel * (resolvedStep / 1000);
      y += vy * (resolvedStep / 1000);
    }
    const speedKmh = Math.abs(vy) * 3.6;
    const driftGauge = drifting ? Number((((tMs - 352) / 32) * 42.5).toFixed(2)) : 0;
    frames.push([
      tMs,
      0,
      Number(y.toFixed(4)),
      0.25,
      1,
      0,
      0,
      0,
      0,
      Number(vy.toFixed(4)),
      0,
      Number(speedKmh.toFixed(2)),
      mask,
      driftGauge,
      0,
      0,
      0,
      0,
      Number((driftGauge * 0.15).toFixed(2)),
      0,
      drifting,
      1,
      0,
      Number((tMs / 12800).toFixed(5)),
    ]);
  }
  return {
    schema: KSVX_SCHEMA,
    replayId: "sample-demo-launch-v1",
    mode: "tt",
    source: "sample",
    createdAt: "2026-12-10T00:00:00.000Z",
    engineId: "rekart_phys",
    engineSha256: "",
    trackId: "demo_oval",
    laps: 2,
    timingMode: "fixed",
    stepDtMs: resolvedStep,
    sampleRateHz: resolvedRate,
    durationMs: frames[frames.length - 1][0],
    coordinateSpace: "native",
    coordinateFrame: "native",
    transform: null,
    frameFields: [...KSVX_FRAME_FIELDS],
    cars: [
      {
        carIndex: 0,
        label: "Sample Demo Kart",
        team: "sample-demo",
        kartId: "demo_kart",
        color: "#0044ff",
        finished: false,
        finishMs: null,
        finalLap: 0,
        finalLapProgress: frames[frames.length - 1][23],
        totalDistance: Number(Math.abs(y).toFixed(3)),
        maxSpeedKmh: frames[frames.length - 1][11],
        avgSpeedKmh: Number(
          (frames.reduce((s, f) => s + f[11], 0) / frames.length).toFixed(2)
        ),
        frames,
        debugPrimitives: [],
      },
    ],
    meta: {
      note: "Synthetic zero-IP .ksvx sample for schema inspection and engine adapter testing.",
    },
  };
}
