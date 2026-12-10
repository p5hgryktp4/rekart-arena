/*
 * ReKart Arena — Open `.ksvx` Replay & Physics-Evaluation Format Codec (`ksvx/v1`).
 *
 * Pure ES module with ZERO Node-only or browser-only dependencies so the exact
 * same validator, parser, serializer, input-timeline extractor, and 24-field
 * trajectory comparator run identically across:
 *   - Local 3D Replay Studio (`arena/dashboard/`)
 *   - Public Physics Evaluation CLI (`arena/verify-physics/compare-ksvx.mjs`)
 *   - Static Portal Browser Inspector (`arena/portal/`)
 *
 * Backward compatibility:
 *   - Emits canonical `schema: "ksvx/v1"` (`format: "ksvx"`).
 *   - Transparently accepts legacy `schema: "rekart-arena-replay/v1"` (`.replay.json`)
 *     and normalizes it to `ksvx/v1` on read/export.
 */

export const KSVX_SCHEMA = "ksvx/v1";
export const KSVX_FORMAT = "ksvx";
export const KSVX_FILE_EXTENSION = ".ksvx";
export const KSVX_MIME_TYPE = "application/vnd.rekart.ksvx+json";
export const LEGACY_REPLAY_SCHEMAS = Object.freeze(["rekart-arena-replay/v1"]);

export const KSVX_FRAME_FIELDS = Object.freeze([
  "tMs",            //  0: elapsed race time in milliseconds (e.g. 0, 32, 64, ...)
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

export const KSVX_LIMITS = Object.freeze({
  maxFileBytes: 32 * 1024 * 1024,
  maxCars: 8,
  maxFramesPerCar: 120_000,
  validModes: Object.freeze(["tt", "battle", "ghost"]),
  validCoordinateSpaces: Object.freeze(["web-track", "raw-ksv", "native"]),
  validCoordinateFrames: Object.freeze(["native", "web-mirrored"]),
});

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

export function isSupportedKsvxSchema(schema) {
  return schema === KSVX_SCHEMA || LEGACY_REPLAY_SCHEMAS.includes(schema);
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

  const rawSchema = typeof raw.schema === "string" ? raw.schema.trim() : "";
  if (!isSupportedKsvxSchema(rawSchema)) {
    errors.push(
      `Unsupported schema "${rawSchema || "(missing)"}" (expected "${KSVX_SCHEMA}" or legacy "${LEGACY_REPLAY_SCHEMAS[0]}")`
    );
  } else if (rawSchema !== KSVX_SCHEMA) {
    warnings.push(`Upgraded legacy schema "${rawSchema}" to "${KSVX_SCHEMA}"`);
  }

  const mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "tt";
  if (!KSVX_LIMITS.validModes.includes(mode)) {
    errors.push(`Invalid mode "${raw.mode}" (expected one of: ${KSVX_LIMITS.validModes.join(", ")})`);
  }

  const trackId = typeof raw.trackId === "string" ? raw.trackId.trim() : "";
  if (!trackId || trackId.length > 128) {
    errors.push("Missing or invalid trackId (1..128 chars required)");
  }

  const stepDtMs = Number(raw.stepDtMs ?? 32);
  if (!Number.isFinite(stepDtMs) || stepDtMs <= 0 || stepDtMs > 1000) {
    errors.push(`Invalid stepDtMs "${raw.stepDtMs}" (must be a finite number in (0, 1000])`);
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
      if (!Array.isArray(car.frames)) {
        errors.push(`cars[${cIdx}].frames must be an array`);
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
      const finishMs =
        finished && isFiniteNum(car.finishMs) && car.finishMs >= 0
          ? car.finishMs
          : finished
            ? lastT
            : null;

      normalizedCars.push({
        carIndex: Number.isInteger(car.carIndex) && car.carIndex >= 0 ? car.carIndex : cIdx,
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
        finalLap: Number.isInteger(car.finalLap) ? car.finalLap : lastFrame ? Math.trunc(lastFrame[22]) : 0,
        finalLapProgress: isFiniteNum(car.finalLapProgress)
          ? car.finalLapProgress
          : lastFrame
            ? lastFrame[23]
            : 0,
        totalDistance: isFiniteNum(car.totalDistance) ? car.totalDistance : 0,
        maxSpeedKmh: isFiniteNum(car.maxSpeedKmh) ? car.maxSpeedKmh : Number(maxSpeed.toFixed(2)),
        avgSpeedKmh: isFiniteNum(car.avgSpeedKmh) ? car.avgSpeedKmh : Number(avgSpeed.toFixed(2)),
        frames: normFrames,
        debugPrimitives: Array.isArray(car.debugPrimitives) ? car.debugPrimitives : [],
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, normalized: null };
  }

  const normalized = {
    schema: KSVX_SCHEMA,
    format: KSVX_FORMAT,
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
    stepDtMs,
    durationMs: isFiniteNum(raw.durationMs) && raw.durationMs >= durationMs ? raw.durationMs : durationMs,
    coordinateSpace: coordSpace,
    coordinateFrame: coordFrame,
    transform: normalizedTransform,
    frameFields: [...KSVX_FRAME_FIELDS],
    cars: normalizedCars,
    meta:
      raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta)
        ? { ...raw.meta }
        : {},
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
  return {
    schema: doc.schema || KSVX_SCHEMA,
    format: KSVX_FORMAT,
    replayId: doc.replayId || "",
    mode: doc.mode || "tt",
    source: doc.source || "ksvx",
    createdAt: doc.createdAt || null,
    engineId: doc.engineId || "unknown",
    engineSha256: doc.engineSha256 || "",
    trackId: doc.trackId || "",
    laps: Number(doc.laps) || 2,
    stepDtMs: Number(doc.stepDtMs) || 32,
    durationMs: Number(doc.durationMs) || 0,
    coordinateSpace: doc.coordinateSpace || "native",
    coordinateFrame: doc.coordinateFrame || "native",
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
 */
export function extractInputTimelineFromKsvxCar(car, stepDtMs = 32) {
  const frames = Array.isArray(car && car.frames) ? car.frames : [];
  const dt = Number.isFinite(Number(stepDtMs)) && Number(stepDtMs) > 0 ? Number(stepDtMs) : 32;
  const steps = [];
  let hasNonZeroInput = false;

  // Frame 0 is the initial pose; each subsequent frame f[i] (i >= 1) records the mask
  // applied during step i-1 -> i (and for single-frame or 0-indexed logs we preserve f[i][12]).
  for (let i = 1; i < frames.length; i += 1) {
    const mask7Bit = Number(frames[i][12]) & KSVX_CONTROL_BITS.MASK;
    if (mask7Bit !== 0) hasNonZeroInput = true;
    steps.push({
      step: i - 1,
      tMs: frames[i][0],
      mask7Bit,
    });
  }

  const inputScript = [];
  for (let i = 0; i < steps.length; i += 1) {
    const segStart = i * dt;
    const segEnd = (i + 1) * dt;
    const m = steps[i].mask7Bit;
    const prev = inputScript[inputScript.length - 1];
    if (prev && prev.mask7Bit === m && Math.abs(prev.endMs - segStart) < 1e-6) {
      prev.endMs = segEnd;
    } else {
      inputScript.push({
        startMs: segStart,
        endMs: segEnd,
        mask7Bit: m,
        keys: maskToKeyNames(m),
      });
    }
  }

  return {
    stepDtMs: dt,
    stepCount: steps.length,
    totalDurationMs: steps.length * dt,
    hasNonZeroInput,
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
  const na = Math.hypot(aw, ax, ay, az) || 1;
  const nb = Math.hypot(bw, bx, by, bz) || 1;
  const dot = Math.min(1, Math.abs((aw * bw + ax * bx + ay * by + az * bz) / (na * nb)));
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

/**
 * Compute comprehensive 24-field physics parity metrics between two `.ksvx` car trajectories.
 *
 * Aligns frames by index (or matching `tMs` when frame counts match step-for-step).
 * Works neutrally for ANY pair of engines (e.g., Official Client `.ksvx` vs ReKart vs Competitor Engine).
 */
export function compareKsvxCars(observedCar, referenceCar, { tolerance = 0 } = {}) {
  const obsFrames = Array.isArray(observedCar && observedCar.frames) ? observedCar.frames : [];
  const refFrames = Array.isArray(referenceCar && referenceCar.frames) ? referenceCar.frames : [];
  const tol = Number.isFinite(Number(tolerance)) && Number(tolerance) >= 0 ? Number(tolerance) : 0;

  const matchedFrames = Math.min(obsFrames.length, refFrames.length);
  const frameCountDiff = Math.abs(obsFrames.length - refFrames.length);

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

  for (let i = 0; i < matchedFrames; i += 1) {
    const o = obsFrames[i];
    const r = refFrames[i];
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
      exceedDiff,
      lpDiff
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

  const ok =
    matchedFrames > 0 &&
    frameCountDiff === 0 &&
    maxAbsDelta <= tol &&
    orientationMaxAngleDeg <= (tol > 0 ? tol * 10 : 1e-3) &&
    totalFlagMismatches === 0;

  return {
    ok,
    tolerance: tol,
    matchedFrames,
    referenceFrames: refFrames.length,
    observedFrames: obsFrames.length,
    frameCountDiff,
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

  return {
    schema: KSVX_SCHEMA,
    format: KSVX_FORMAT,
    replayId: replayId || `${refDoc.trackId}-ghost-compare`,
    mode: "ghost",
    source: "ksvx-compare",
    createdAt: new Date().toISOString(),
    engineId: "multi-engine-compare",
    engineSha256: refDoc.engineSha256 || "",
    trackId: refDoc.trackId,
    laps: refDoc.laps,
    stepDtMs: refDoc.stepDtMs,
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
 * and parser/tool integration testing.
 */
export function buildSampleDemoKsvx() {
  const stepDtMs = 32;
  const totalSteps = 20;
  const frames = [];
  let y = 0;
  let vy = 0;
  for (let i = 0; i <= totalSteps; i += 1) {
    const tMs = i * stepDtMs;
    const mask = i === 0 ? 0 : i >= 12 ? KSVX_CONTROL_BITS.UP | KSVX_CONTROL_BITS.SHIFT | KSVX_CONTROL_BITS.RIGHT : KSVX_CONTROL_BITS.UP;
    const drifting = i >= 12 ? 1 : 0;
    const accel = i === 0 ? 0 : 18.5;
    if (i > 0) {
      vy -= accel * (stepDtMs / 1000);
      y += vy * (stepDtMs / 1000);
    }
    const speedKmh = Math.abs(vy) * 3.6;
    const driftGauge = drifting ? Number(((i - 11) * 42.5).toFixed(2)) : 0;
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
      Number((i / 400).toFixed(5)),
    ]);
  }
  return {
    schema: KSVX_SCHEMA,
    format: KSVX_FORMAT,
    replayId: "sample-demo-launch-v1",
    mode: "tt",
    source: "sample",
    createdAt: "2026-12-10T00:00:00.000Z",
    engineId: "rekart_phys",
    engineSha256: "",
    trackId: "demo_oval",
    laps: 2,
    stepDtMs,
    durationMs: totalSteps * stepDtMs,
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
