/*
 * Versioned ReKart ghost-lap codec (`rekart-ghost-lap` v1).
 *
 * The shadow player replays recorded KART STATUS, not inputs: this keeps the
 * recording valid across physics core builds and adds zero extra
 * physics work.  Frames are packed little-endian with a fixed 56-byte stride.
 *
 * Header (plain JSON metadata) + `frameBuffer` (ArrayBuffer) are stored as one
 * record.  The codec is pure (no DOM / no IndexedDB), so unit tests and the
 * browser share the same validator.
 */

import {
  COORDINATE_FRAME_NATIVE,
  COORDINATE_FRAME_WEB_MIRRORED,
  isNativeTransform,
  nativePointToRender,
  mirrorOrientationQuat,
  mirrorPolarVector,
} from "../engine/coord-frame.js";

export const GHOST_SCHEMA = "rekart-ghost-lap";
export const GHOST_VERSION = 1;

export function isAcceptedGhostSchema(schema) {
  return schema === GHOST_SCHEMA ||
    (typeof schema === "string" && schema.endsWith("-ghost-lap"));
}
export const GHOST_FRAME_STRIDE = 56;
export const GHOST_SAMPLE_INTERVAL_MS = 33;
export const TAPE_SOURCES = Object.freeze(["player", "ai", "file"]);
// `official` = a full configured standard race (multi-lap);
// `sprint` = a 1-lap standard race (license tracks), kept out of the standard
// best; `endless` = endless hotlap sessions (never claims the standard best).
export const GHOST_CATEGORIES = Object.freeze(["official", "custom", "sprint", "endless"]);

/**
 * Resolve the explicit official physics-kart override stored in AI/TAS replay
 * metadata (`aiMeta.physicsKart`, e.g. `zenith2` visual model + `zenithXUN`
 * physics). Returns "" when no override is present or the value is not a
 * non-empty string. Pure metadata read: never guesses a kart id.
 */
/**
 * Case-insensitive lookup of a kart id against a kart manifest map. Returns
 * the canonical manifest key (e.g. `"zenithxun"` for `"zenithXUN"`) or `""`
 * when the id is absent; callers must fall back to the recorded visual kart
 * rather than requesting/poisoning a missing spec.
 */
export function resolveKartIdInManifest(kartId, kartsMap) {
  const wanted = typeof kartId === "string" ? kartId.trim() : "";
  if (!wanted || !kartsMap || typeof kartsMap !== "object") return "";
  if (Object.prototype.hasOwnProperty.call(kartsMap, wanted)) return wanted;
  const lower = wanted.toLowerCase();
  for (const key of Object.keys(kartsMap)) {
    if (key.toLowerCase() === lower) return key;
  }
  return "";
}

export function resolveReplayPhysicsKartId(source, carIndex = 0) {
  if (!source || typeof source !== "object") return "";
  const pick = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");
  const direct =
    pick(source.aiMeta && source.aiMeta.physicsKart) ||
    pick(source.metrics && source.metrics.physicsKart) ||
    pick(source.physicsKart);
  if (direct) return direct;
  const doc = Array.isArray(source.cars) ? source : source.ksvxDoc;
  if (doc && typeof doc === "object") {
    const idx = Number.isInteger(carIndex) && carIndex >= 0 ? carIndex : 0;
    const car = Array.isArray(doc.cars) ? (doc.cars[idx] || doc.cars[0] || null) : null;
    const fromCar =
      pick(car && car.meta && car.meta.aiMeta && car.meta.aiMeta.physicsKart) ||
      pick(car && car.meta && car.meta.metrics && car.meta.metrics.physicsKart) ||
      pick(car && car.meta && car.meta.physicsKart);
    if (fromCar) return fromCar;
    const fromDoc =
      pick(doc.meta && doc.meta.aiMeta && doc.meta.aiMeta.physicsKart) ||
      pick(doc.meta && doc.meta.metrics && doc.meta.metrics.physicsKart) ||
      pick(doc.meta && doc.meta.physicsKart);
    if (fromDoc) return fromDoc;
  }
  return (
    pick(source.meta && source.meta.aiMeta && source.meta.aiMeta.physicsKart) ||
    pick(source.meta && source.meta.metrics && source.meta.metrics.physicsKart) ||
    pick(source.meta && source.meta.physicsKart)
  );
}

export function normalizeGhostCategory(value) {
  if (value === "custom" || value === "sprint" || value === "endless") return value;
  return "official";
}

export const GHOST_FLAGS = Object.freeze({
  grounded: 1 << 0,
  driftInput: 1 << 1,
  driftSlip: 1 << 2,
  driftTrigger: 1 << 3,
  boostActive: 1 << 4,
  instantBoostActive: 1 << 5,
  transformActive: 1 << 6,
  transformVisual: 1 << 7,
  dualBurst: 1 << 8,
  wrongWay: 1 << 9,
  inputThrottle: 1 << 10,
  inputReverse: 1 << 11,
  inputLeft: 1 << 12,
  inputRight: 1 << 13,
  inputBoost: 1 << 14,
  padBoost: 1 << 15,
});

// Unified 7-key bitmask shared with AI/TAS (`ai/v8a/v8a_abi.h` V8A_KEY_*):
//   bit 0: UP (throttle)   bit 1: DOWN (reverse)   bit 2: LEFT   bit 3: RIGHT
//   bit 4: SHIFT (drift)   bit 5: CTRL (boost)     bit 6: X (V1 Exceed)
export const GHOST_KEYS7 = Object.freeze({
  UP: 1 << 0,
  DOWN: 1 << 1,
  LEFT: 1 << 2,
  RIGHT: 1 << 3,
  SHIFT: 1 << 4,
  CTRL: 1 << 5,
  X: 1 << 6,
  MASK: 0x7f,
});

export function packKeys7(input = null) {
  if (!input || typeof input !== "object") return 0;
  const src = input.keys && typeof input.keys === "object" ? input.keys : input;
  const up = !!(src.up !== undefined ? src.up : src.throttle);
  const down = !!(src.down !== undefined ? src.down : src.reverse);
  const left = src.left !== undefined
    ? !!src.left
    : (src.leftDown !== undefined ? !!src.leftDown : Number(src.steer) < -0.5);
  const right = src.right !== undefined
    ? !!src.right
    : (src.rightDown !== undefined ? !!src.rightDown : Number(src.steer) > 0.5);
  const shift = !!(src.shift !== undefined ? src.shift : src.drift);
  const ctrl = !!(src.ctrl !== undefined ? src.ctrl : src.boost);
  const x = !!(src.x !== undefined ? src.x : src.exceed);
  return (
    (up ? GHOST_KEYS7.UP : 0) |
    (down ? GHOST_KEYS7.DOWN : 0) |
    (left ? GHOST_KEYS7.LEFT : 0) |
    (right ? GHOST_KEYS7.RIGHT : 0) |
    (shift ? GHOST_KEYS7.SHIFT : 0) |
    (ctrl ? GHOST_KEYS7.CTRL : 0) |
    (x ? GHOST_KEYS7.X : 0)
  );
}

export function unpackKeys7(bits = 0) {
  const b = (Number(bits) | 0) & GHOST_KEYS7.MASK;
  return {
    up: (b & GHOST_KEYS7.UP) !== 0,
    down: (b & GHOST_KEYS7.DOWN) !== 0,
    left: (b & GHOST_KEYS7.LEFT) !== 0,
    right: (b & GHOST_KEYS7.RIGHT) !== 0,
    shift: (b & GHOST_KEYS7.SHIFT) !== 0,
    ctrl: (b & GHOST_KEYS7.CTRL) !== 0,
    x: (b & GHOST_KEYS7.X) !== 0,
  };
}

export const GHOST_HUD_BITS = Object.freeze({
  GAUGE_MASK: 0x03ff,       // bits 0..9: gaugeRatio * 1000 (0..1000)
  ITEMS_SHIFT: 10,          // bits 10..12: held nitro/item slots (0..7)
  ITEMS_MASK: 0x0007,
  INST_OPP: 1 << 13,        // bit 13: instantBoostOpportunity active
  PENDING_GAUGE: 1 << 14,   // bit 14: unsettled drift gauge charging
  VALID: 1 << 15,           // bit 15: 1 = HUD telemetry packed; 0 = legacy frame
});

export function packHudTelemetry(sample = {}) {
  if (!sample || typeof sample !== "object") return 0;
  const hasGauge = Number.isFinite(Number(sample.gaugeRatio));
  const hasItems = Number.isFinite(Number(sample.nitroItems));
  if (!hasGauge && !hasItems && !sample.hasHudTelemetry) return 0;
  const ratio = hasGauge ? Math.max(0, Math.min(1, Number(sample.gaugeRatio))) : 0;
  const permille = Math.round(ratio * 1000) & GHOST_HUD_BITS.GAUGE_MASK;
  const items = hasItems
    ? (Math.max(0, Math.min(7, Math.floor(Number(sample.nitroItems)))) & GHOST_HUD_BITS.ITEMS_MASK)
    : 0;
  let word = GHOST_HUD_BITS.VALID | permille | (items << GHOST_HUD_BITS.ITEMS_SHIFT);
  if (sample.instantBoostOpportunity) word |= GHOST_HUD_BITS.INST_OPP;
  if (sample.pendingGauge) word |= GHOST_HUD_BITS.PENDING_GAUGE;
  return word >>> 0;
}

export function unpackHudTelemetry(reserved = 0) {
  const word = Number(reserved) >>> 0;
  if (!(word & GHOST_HUD_BITS.VALID)) {
    return {
      hasHudTelemetry: false,
      gaugeRatio: 0,
      nitroItems: 0,
      instantBoostOpportunity: false,
      pendingGauge: false,
    };
  }
  const permille = Math.min(1000, word & GHOST_HUD_BITS.GAUGE_MASK);
  return {
    hasHudTelemetry: true,
    gaugeRatio: permille / 1000,
    nitroItems: (word >> GHOST_HUD_BITS.ITEMS_SHIFT) & GHOST_HUD_BITS.ITEMS_MASK,
    instantBoostOpportunity: !!(word & GHOST_HUD_BITS.INST_OPP),
    pendingGauge: !!(word & GHOST_HUD_BITS.PENDING_GAUGE),
  };
}

export const GHOST_VISUAL_STATE_BITS = Object.freeze({
  ACTION_MASK: 0x001f,      // bits 0..4: actionState (0..31)
  TRANSFORM_SHIFT: 5,       // bits 5..7: transformState (0..7)
  TRANSFORM_MASK: 0x0007,
  CHARGER_ACTIVE: 1 << 8,   // bit 8: Xun ChargerSystem active
  DUAL_READY_SHIFT: 9,      // bits 9..10: dualBoosterReady (0..3)
  DUAL_READY_MASK: 0x0003,
  DRAFT_ACTIVE: 1 << 11,    // bit 11: slipstream draft active
  DRAFT_CHARGING: 1 << 12,  // bit 12: slipstream draft charging (draft/effect)
  DRAFT_TELEMETRY: 1 << 13, // bit 13: draft active+charging state recorded (new replays)
  DRAFT_ONLY: 1 << 14,      // bit 14: only draft bits were recorded (do NOT override actionState/transform/charger)
  VALID: 1 << 15,           // bit 15: 1 = visual state packed; 0 = legacy frame
});

export function packVisualState(snapshot = null) {
  if (!snapshot || typeof snapshot !== "object") return 0;
  const hasAction = Number.isInteger(snapshot.actionState);
  const hasTransform = Number.isInteger(snapshot.transformState);
  const hasCharger = typeof snapshot.chargerActive === "boolean";
  const hasDualReady = Number.isInteger(snapshot.dualBoosterReady) || Number.isInteger(snapshot.dualBoostReady);
  const hasCoreVisual = hasAction || hasTransform || hasCharger || hasDualReady;
  const hasDraftActive = typeof snapshot.draftActive === "boolean";
  const hasDraftCharging = typeof snapshot.draftCharging === "boolean";
  const hasDraft = hasDraftActive || hasDraftCharging;
  if (!hasCoreVisual && !hasDraft) return 0;
  const act = hasAction
    ? Math.max(0, Math.min(31, snapshot.actionState)) & GHOST_VISUAL_STATE_BITS.ACTION_MASK
    : 0;
  const tr = hasTransform
    ? Math.max(0, Math.min(7, snapshot.transformState)) & GHOST_VISUAL_STATE_BITS.TRANSFORM_MASK
    : 0;
  const rawDual = Number.isInteger(snapshot.dualBoosterReady)
    ? snapshot.dualBoosterReady
    : (Number.isInteger(snapshot.dualBoostReady) ? snapshot.dualBoostReady : 0);
  const dual = Math.max(0, Math.min(3, rawDual)) & GHOST_VISUAL_STATE_BITS.DUAL_READY_MASK;
  let word = GHOST_VISUAL_STATE_BITS.VALID |
    act |
    (tr << GHOST_VISUAL_STATE_BITS.TRANSFORM_SHIFT) |
    (dual << GHOST_VISUAL_STATE_BITS.DUAL_READY_SHIFT);
  if (snapshot.chargerActive === true) word |= GHOST_VISUAL_STATE_BITS.CHARGER_ACTIVE;
  if (hasDraftActive && snapshot.draftActive === true) word |= GHOST_VISUAL_STATE_BITS.DRAFT_ACTIVE;
  if (hasDraftCharging && snapshot.draftCharging === true) word |= GHOST_VISUAL_STATE_BITS.DRAFT_CHARGING;
  // Both booleans present = full draft telemetry captured (drives learning panel).
  // Active-only legacy/peer snapshots still pack bit 11 for the 3D wave but stay
  // fail-closed (`—`) in the meter because charging state was not recorded.
  if (hasDraftActive && hasDraftCharging) word |= GHOST_VISUAL_STATE_BITS.DRAFT_TELEMETRY;
  if (!hasCoreVisual && hasDraft) word |= GHOST_VISUAL_STATE_BITS.DRAFT_ONLY;
  return word >>> 0;
}

export function unpackVisualState(word = 0) {
  const w = Number(word) >>> 0;
  if (!(w & GHOST_VISUAL_STATE_BITS.VALID)) {
    return {
      valid: false,
      draftOnly: false,
      actionState: 0,
      transformState: 0,
      chargerActive: false,
      dualBoosterReady: 0,
      draftActive: false,
      draftCharging: false,
      draftRecorded: false,
    };
  }
  return {
    valid: true,
    draftOnly: (w & GHOST_VISUAL_STATE_BITS.DRAFT_ONLY) !== 0,
    actionState: w & GHOST_VISUAL_STATE_BITS.ACTION_MASK,
    transformState: (w >> GHOST_VISUAL_STATE_BITS.TRANSFORM_SHIFT) & GHOST_VISUAL_STATE_BITS.TRANSFORM_MASK,
    chargerActive: (w & GHOST_VISUAL_STATE_BITS.CHARGER_ACTIVE) !== 0,
    dualBoosterReady: (w >> GHOST_VISUAL_STATE_BITS.DUAL_READY_SHIFT) & GHOST_VISUAL_STATE_BITS.DUAL_READY_MASK,
    draftActive: (w & GHOST_VISUAL_STATE_BITS.DRAFT_ACTIVE) !== 0,
    draftCharging: (w & GHOST_VISUAL_STATE_BITS.DRAFT_CHARGING) !== 0,
    draftRecorded: (w & GHOST_VISUAL_STATE_BITS.DRAFT_TELEMETRY) !== 0,
  };
}

export const GHOST_FLAG_NAMES = Object.freeze(Object.keys(GHOST_FLAGS));

const BYTE_OFFSETS = Object.freeze({
  tMs: 0,          // uint32  0..3
  pos: 4,          // float32 x3 -> 4..15
  quat: 16,        // float32 x4 -> 16..31
  vel: 32,         // float32 x3 -> 32..43
  speed: 44,       // float32 -> 44..47
  steerAngle: 48,  // float32 -> 48..51
  flags: 52,       // uint16 -> 52..53
  reserved: 54,    // uint16 -> 54..55
});

if (BYTE_OFFSETS.reserved + 2 !== GHOST_FRAME_STRIDE) {
  throw new Error("ghost-schema: stride layout mismatch");
}

export function ghostKey(trackId, physicsBackend, category = "official") {
  const cat = normalizeGhostCategory(category);
  return cat === "official"
    ? `${String(trackId)}|${String(physicsBackend)}`
    : `${String(trackId)}|${String(physicsBackend)}|${cat}`;
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

export function flagsFromSnapshot(snapshot = {}) {
  let flags = 0;
  if (snapshot.grounded) flags |= GHOST_FLAGS.grounded;
  if (snapshot.driftInput) flags |= GHOST_FLAGS.driftInput;
  if (snapshot.driftSlip) flags |= GHOST_FLAGS.driftSlip;
  if (snapshot.driftTrigger) flags |= GHOST_FLAGS.driftTrigger;
  if (snapshot.boostActive) flags |= GHOST_FLAGS.boostActive;
  if (snapshot.instantBoostActive) flags |= GHOST_FLAGS.instantBoostActive;
  if (snapshot.transformActive) flags |= GHOST_FLAGS.transformActive;
  if (snapshot.transformVisual) flags |= GHOST_FLAGS.transformVisual;
  if (snapshot.dualBurst) flags |= GHOST_FLAGS.dualBurst;
  if (snapshot.wrongWay) flags |= GHOST_FLAGS.wrongWay;
  if (snapshot.inputThrottle) flags |= GHOST_FLAGS.inputThrottle;
  if (snapshot.inputReverse) flags |= GHOST_FLAGS.inputReverse;
  if (snapshot.inputLeft) flags |= GHOST_FLAGS.inputLeft;
  if (snapshot.inputRight) flags |= GHOST_FLAGS.inputRight;
  if (snapshot.inputBoost) flags |= GHOST_FLAGS.inputBoost;
  if (snapshot.padBoost || snapshot.actionState === 13 || snapshot.actionState === 14) {
    flags |= GHOST_FLAGS.padBoost;
  }
  return flags;
}

export function flagsToSnapshot(flags = 0) {
  const boostActive = !!(flags & GHOST_FLAGS.boostActive);
  const instantBoostActive = !!(flags & GHOST_FLAGS.instantBoostActive);
  const dualBurst = !!(flags & GHOST_FLAGS.dualBurst);
  const padBoost = !!(flags & GHOST_FLAGS.padBoost);
  const out = {
    grounded: !!(flags & GHOST_FLAGS.grounded),
    driftInput: !!(flags & GHOST_FLAGS.driftInput),
    driftSlip: !!(flags & GHOST_FLAGS.driftSlip),
    driftTrigger: !!(flags & GHOST_FLAGS.driftTrigger),
    boostActive,
    instantBoostActive,
    transformActive: !!(flags & GHOST_FLAGS.transformActive),
    transformVisual: !!(flags & GHOST_FLAGS.transformVisual),
    dualBurst,
    wrongWay: !!(flags & GHOST_FLAGS.wrongWay),
    inputThrottle: !!(flags & GHOST_FLAGS.inputThrottle),
    inputReverse: !!(flags & GHOST_FLAGS.inputReverse),
    inputLeft: !!(flags & GHOST_FLAGS.inputLeft),
    inputRight: !!(flags & GHOST_FLAGS.inputRight),
    inputBoost: !!(flags & GHOST_FLAGS.inputBoost),
    padBoost,
  };
  if (padBoost && !boostActive && !instantBoostActive && !dualBurst) {
    out.actionState = 13;
  }
  return out;
}

function asArray(value, length, label) {
  if (!Array.isArray(value) || value.length !== length || !value.every(finite)) {
    throw new Error(`ghost-schema: ${label} must be ${length} finite numbers`);
  }
  return value;
}

function writeFrame(view, byteOffset, sample) {
  if (!sample || !Number.isInteger(sample.tMs) || sample.tMs < 0) {
    throw new Error("ghost-schema: tMs must be a non-negative integer");
  }
  const pos = asArray(sample.position, 3, "position");
  const quat = asArray(sample.orientation, 4, "orientation");
  const vel = asArray(sample.velocity, 3, "velocity");
  if (!finite(sample.speed) || !finite(sample.steerAngle)) {
    throw new Error("ghost-schema: speed/steerAngle must be finite");
  }
  const flags = Number.isInteger(sample.flags) ? sample.flags : flagsFromSnapshot(sample);
  if (flags < 0 || flags > 0xffff) {
    throw new Error("ghost-schema: flags out of uint16 range");
  }
  view.setUint32(byteOffset + BYTE_OFFSETS.tMs, sample.tMs, true);
  for (let i = 0; i < 3; i += 1) {
    view.setFloat32(byteOffset + BYTE_OFFSETS.pos + i * 4, pos[i], true);
  }
  for (let i = 0; i < 4; i += 1) {
    view.setFloat32(byteOffset + BYTE_OFFSETS.quat + i * 4, quat[i], true);
  }
  for (let i = 0; i < 3; i += 1) {
    view.setFloat32(byteOffset + BYTE_OFFSETS.vel + i * 4, vel[i], true);
  }
  view.setFloat32(byteOffset + BYTE_OFFSETS.speed, sample.speed, true);
  view.setFloat32(byteOffset + BYTE_OFFSETS.steerAngle, sample.steerAngle, true);
  view.setUint16(byteOffset + BYTE_OFFSETS.flags, flags, true);
  const reserved = Number.isInteger(sample.reserved) && sample.reserved >= 0 && sample.reserved <= 0xffff
    ? sample.reserved
    : packHudTelemetry(sample);
  view.setUint16(byteOffset + BYTE_OFFSETS.flags + 2, reserved, true);
}

export function encodeFrames(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("ghost-schema: samples must be a non-empty array");
  }
  const buffer = new ArrayBuffer(samples.length * GHOST_FRAME_STRIDE);
  const view = new DataView(buffer);
  let previousT = -1;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (!sample || !Number.isInteger(sample.tMs)) {
      throw new Error(`ghost-schema: sample ${i} is missing tMs`);
    }
    if (sample.tMs < previousT) {
      throw new Error("ghost-schema: tMs must be non-decreasing");
    }
    previousT = sample.tMs;
    writeFrame(view, i * GHOST_FRAME_STRIDE, sample);
  }
  return buffer;
}

export function frameCount(buffer) {
  const bytes = buffer instanceof ArrayBuffer
    ? buffer.byteLength
    : (buffer && typeof buffer.byteLength === "number" ? buffer.byteLength : 0);
  if (!bytes || bytes % GHOST_FRAME_STRIDE !== 0) return 0;
  return bytes / GHOST_FRAME_STRIDE;
}

export function readFrame(buffer, index) {
  if (!(buffer instanceof ArrayBuffer)) {
    if (buffer && buffer.buffer instanceof ArrayBuffer) {
      buffer = buffer.buffer;
    } else {
      throw new Error("ghost-schema: frameBuffer must be an ArrayBuffer");
    }
  }
  const count = frameCount(buffer);
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error(`ghost-schema: frame index ${index} out of range 0..${count - 1}`);
  }
  const view = new DataView(buffer);
  const base = index * GHOST_FRAME_STRIDE;
  const pos = [];
  const quat = [];
  const vel = [];
  for (let i = 0; i < 3; i += 1) {
    pos.push(view.getFloat32(base + BYTE_OFFSETS.pos + i * 4, true));
  }
  for (let i = 0; i < 4; i += 1) {
    quat.push(view.getFloat32(base + BYTE_OFFSETS.quat + i * 4, true));
  }
  for (let i = 0; i < 3; i += 1) {
    vel.push(view.getFloat32(base + BYTE_OFFSETS.vel + i * 4, true));
  }
  return {
    tMs: view.getUint32(base + BYTE_OFFSETS.tMs, true),
    position: pos,
    orientation: quat,
    velocity: vel,
    speed: view.getFloat32(base + BYTE_OFFSETS.speed, true),
    steerAngle: view.getFloat32(base + BYTE_OFFSETS.steerAngle, true),
    flags: view.getUint16(base + BYTE_OFFSETS.flags, true),
    reserved: view.getUint16(base + BYTE_OFFSETS.flags + 2, true),
  };
}

/**
 * Build one validated ghost record.
 * metadata: trackId/kartId/driverId/officialColorId/physicsBackend/lapTimeMs...
 */
export function createGhostRecord(metadata, samples, extra = {}) {
  if (!metadata || typeof metadata !== "object") {
    throw new Error("ghost-schema: metadata required");
  }
  const lapTimeMs = Number(metadata.lapTimeMs);
  if (!Number.isInteger(lapTimeMs) || lapTimeMs <= 0) {
    throw new Error("ghost-schema: lapTimeMs must be a positive integer");
  }
  const frameBuffer = encodeFrames(samples);
  const ksvxExtra = Array.isArray(samples) && samples.length > 0 && Array.isArray(samples[0]?.ksvxExtra)
    ? samples.map((s) => (Array.isArray(s?.ksvxExtra) ? s.ksvxExtra.slice() : null))
    : null;
  const hasVisualStates = Array.isArray(samples) &&
    samples.some((s) => ((Number(s?.visualState) >>> 0) & GHOST_VISUAL_STATE_BITS.VALID) !== 0);
  const webVisualStates = hasVisualStates
    ? samples.map((s) => (Number(s?.visualState) >>> 0) & 0xffff)
    : null;
  const record = {
    schema: GHOST_SCHEMA,
    version: GHOST_VERSION,
    trackId: String(metadata.trackId || ""),
    kartId: String(metadata.kartId || ""),
    driverId: String(metadata.driverId || ""),
    officialColorId: Number.isInteger(metadata.officialColorId)
      ? metadata.officialColorId : 0,
    physicsBackend: String(metadata.physicsBackend || ""),
    physicsStatus: Number.isInteger(metadata.physicsStatus)
      ? metadata.physicsStatus : null,
    lapTimeMs,
    sampleIntervalMs: Number.isInteger(metadata.sampleIntervalMs)
      ? metadata.sampleIntervalMs : GHOST_SAMPLE_INTERVAL_MS,
    sampleCount: frameCount(frameBuffer),
    recordedAt: metadata.recordedAt || new Date().toISOString(),
    standingStart: !!metadata.standingStart,
    ...(typeof metadata.coordinateFrame === "string" && metadata.coordinateFrame
      ? { coordinateFrame: metadata.coordinateFrame }
      : {}),
    frameBuffer,
    ...(ksvxExtra ? { ksvxExtra } : {}),
    ...(webVisualStates ? { webVisualStates } : {}),
    ...extra,
  };
  const check = validateGhostRecord(record);
  if (!check.ok) throw new Error(`ghost-schema: ${check.reason}`);
  return record;
}

export function validateGhostRecord(record) {
  const fail = (reason) => ({ ok: false, reason });
  if (!record || typeof record !== "object") return fail("record missing");
  if (!isAcceptedGhostSchema(record.schema)) {
    return fail(`unknown schema ${JSON.stringify(record.schema)}`);
  }
  if (record.version !== GHOST_VERSION) {
    return fail(`unknown version ${JSON.stringify(record.version)}`);
  }
  for (const key of ["trackId", "kartId", "driverId", "physicsBackend"]) {
    if (typeof record[key] !== "string" || record[key].length === 0) {
      return fail(`${key} missing`);
    }
  }
  if (!Number.isInteger(record.lapTimeMs) || record.lapTimeMs <= 0) {
    return fail("lapTimeMs invalid");
  }
  if (!Number.isInteger(record.sampleCount) || record.sampleCount < 2) {
    return fail("sampleCount invalid");
  }
  if (
    record.coordinateFrame !== undefined &&
    record.coordinateFrame !== COORDINATE_FRAME_NATIVE &&
    record.coordinateFrame !== COORDINATE_FRAME_WEB_MIRRORED
  ) {
    return fail(`coordinateFrame invalid (${JSON.stringify(record.coordinateFrame)})`);
  }
  if (!(record.frameBuffer instanceof ArrayBuffer)) {
    return fail("frameBuffer must be an ArrayBuffer");
  }
  const count = frameCount(record.frameBuffer);
  if (count !== record.sampleCount) {
    return fail(`sampleCount ${record.sampleCount} != frames ${count}`);
  }
  let previousT = -1;
  for (let i = 0; i < count; i += 1) {
    const frame = readFrame(record.frameBuffer, i);
    if (frame.tMs < previousT) return fail(`tMs decreases at frame ${i}`);
    previousT = frame.tMs;
    for (const value of [...frame.position, ...frame.orientation,
      ...frame.velocity, frame.speed, frame.steerAngle]) {
      if (!Number.isFinite(value)) return fail(`non-finite value at frame ${i}`);
    }
    // A quaternion must have a usable magnitude to slerp.
    const q = frame.orientation;
    const length = Math.hypot(q[0], q[1], q[2], q[3]);
    if (!(length > 1e-4) || !Number.isFinite(length)) {
      return fail(`invalid quaternion at frame ${i}`);
    }
  }
  if (previousT !== record.lapTimeMs) {
    return fail(`final tMs ${previousT} != lapTimeMs ${record.lapTimeMs}`);
  }
  return { ok: true, reason: "" };
}

export function ghostRecordSummary(record) {
  if (!record) return null;
  return {
    trackId: record.trackId,
    kartId: record.kartId,
    driverId: record.driverId,
    officialColorId: record.officialColorId,
    physicsBackend: record.physicsBackend,
    lapTimeMs: record.lapTimeMs,
    sampleCount: record.sampleCount,
    recordedAt: record.recordedAt,
    source: inferTapeSource(record),
    category: normalizeGhostCategory(record.category),
    label: typeof record.label === "string" && record.label ? record.label : null,
  };
}

export function inferTapeSource(record) {
  if (!record || typeof record !== "object") return "player";
  if (record.source === "ai" || record.source === "player" || record.source === "file") {
    return record.source;
  }
  if (record.aiMeta || (record.engine && record.engine.train)) return "ai";
  return "player";
}

export function encodeFrameBufferBase64(buffer) {
  const bytes = buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : (ArrayBuffer.isView(buffer)
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : null);
  if (!bytes) throw new Error("ghost-schema: frameBuffer must be an ArrayBuffer");
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeFrameBufferBase64(base64) {
  if (typeof base64 !== "string" || base64.length === 0) {
    throw new Error("ghost-schema: frameBufferBase64 missing");
  }
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(base64, "base64");
    const copy = new Uint8Array(buf.length);
    copy.set(buf);
    return copy.buffer;
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Derive standard telemetry metrics from a validated tape record.
 * Preserves authored fields (e.g. `wallHits`, `display`) when present.
 */
export function computeTapeMetrics(record) {
  const existing = (record && (record.metrics || record.aiMeta)) || {};
  const count = record && record.frameBuffer ? frameCount(record.frameBuffer) : 0;
  if (count <= 0) {
    return {
      avgKmh: Number.isFinite(Number(existing.avgKmh)) ? Number(existing.avgKmh) : 0,
      maxKmh: Number.isFinite(Number(existing.maxKmh)) ? Number(existing.maxKmh) : 0,
      driftPct: Number.isFinite(Number(existing.driftPct)) ? Number(existing.driftPct) : 0,
      boostPct: Number.isFinite(Number(existing.boostPct)) ? Number(existing.boostPct) : 0,
      wallHits: Number.isFinite(Number(existing.wallHits)) ? Number(existing.wallHits) : null,
      frames: Number.isFinite(Number(existing.frames)) ? Number(existing.frames) : 0,
      durationMs: Number(record && record.lapTimeMs) || 0,
      display: typeof existing.display === "string" ? existing.display : null,
    };
  }
  let speedSum = 0;
  let maxKmh = 0;
  let driftFrames = 0;
  let boostFrames = 0;
  let durationMs = 0;
  for (let i = 0; i < count; i += 1) {
    const f = readFrame(record.frameBuffer, i);
    const kmh = (Number(f.speed) || 0) * 3.6;
    speedSum += kmh;
    if (kmh > maxKmh) maxKmh = kmh;
    if (f.flags & (GHOST_FLAGS.driftInput | GHOST_FLAGS.driftSlip | GHOST_FLAGS.driftTrigger)) {
      driftFrames += 1;
    }
    if (f.flags & (GHOST_FLAGS.boostActive | GHOST_FLAGS.instantBoostActive | GHOST_FLAGS.padBoost)) {
      boostFrames += 1;
    }
    if (f.tMs > durationMs) durationMs = f.tMs;
  }
  return {
    avgKmh: Number((speedSum / count).toFixed(1)),
    maxKmh: Number(maxKmh.toFixed(1)),
    driftPct: Number(((driftFrames / count) * 100).toFixed(1)),
    boostPct: Number(((boostFrames / count) * 100).toFixed(1)),
    wallHits: Number.isFinite(Number(existing.wallHits)) ? Number(existing.wallHits) : null,
    frames: Number.isFinite(Number(existing.frames)) ? Number(existing.frames) : count,
    durationMs: Number(record.lapTimeMs) || durationMs,
    display: typeof existing.display === "string" ? existing.display : null,
  };
}

/**
 * Serialize a validated `rekart-ghost-lap` v1 tape to a portable JSON object
 * with `frameBufferBase64` (shared by player export and AI sync outputs).
 */
export function serializeTapeJson(record, overrides = {}) {
  const check = validateGhostRecord(record);
  if (!check.ok) {
    throw new Error(`ghost-schema: cannot serialize invalid tape (${check.reason})`);
  }
  const source = overrides.source || inferTapeSource(record);
  const metrics = overrides.metrics || record.metrics || computeTapeMetrics(record);
  const out = {
    schema: GHOST_SCHEMA,
    version: GHOST_VERSION,
    source,
    trackId: record.trackId,
    kartId: record.kartId,
    driverId: record.driverId,
    officialColorId: Number.isInteger(record.officialColorId) ? record.officialColorId : 0,
    physicsBackend: record.physicsBackend,
    physicsStatus: Number.isInteger(record.physicsStatus) ? record.physicsStatus : null,
    lapTimeMs: record.lapTimeMs,
    sampleIntervalMs: Number.isInteger(record.sampleIntervalMs)
      ? record.sampleIntervalMs : GHOST_SAMPLE_INTERVAL_MS,
    sampleCount: record.sampleCount,
    recordedAt: record.recordedAt || new Date().toISOString(),
    standingStart: !!record.standingStart,
    frameBufferBase64: encodeFrameBufferBase64(record.frameBuffer),
  };
  const label = overrides.label !== undefined ? overrides.label : record.label;
  if (typeof label === "string" && label) out.label = label;
  const category = overrides.category !== undefined ? overrides.category : record.category;
  if (normalizeGhostCategory(category) !== "official") {
    out.category = normalizeGhostCategory(category);
  }
  const customKartRecipe = overrides.customKartRecipe !== undefined
    ? overrides.customKartRecipe
    : record.customKartRecipe;
  if (customKartRecipe && typeof customKartRecipe === "object") {
    out.customKartRecipe = customKartRecipe;
  }
  if (metrics) out.metrics = metrics;
  const engine = overrides.engine !== undefined ? overrides.engine : record.engine;
  if (engine && typeof engine === "object") out.engine = engine;
  const actionSpace = overrides.actionSpace !== undefined ? overrides.actionSpace : record.actionSpace;
  if (typeof actionSpace === "string" && actionSpace) out.actionSpace = actionSpace;
  const dtMs = overrides.dtMs !== undefined ? overrides.dtMs : record.dtMs;
  if (Number.isInteger(dtMs) && dtMs > 0) out.dtMs = dtMs;
  const actions = overrides.actions !== undefined ? overrides.actions : record.actions;
  if (Array.isArray(actions) && actions.length > 0) out.actions = actions;
  const frameDtMs = overrides.frameDtMs !== undefined ? overrides.frameDtMs : record.frameDtMs;
  if (Array.isArray(frameDtMs) && frameDtMs.length > 0) out.frameDtMs = frameDtMs;
  const holdUpPreGo = overrides.holdUpPreGo !== undefined ? overrides.holdUpPreGo : record.holdUpPreGo;
  if (typeof holdUpPreGo === "boolean") out.holdUpPreGo = holdUpPreGo;
  const coordinateFrame = overrides.coordinateFrame !== undefined
    ? overrides.coordinateFrame : record.coordinateFrame;
  if (typeof coordinateFrame === "string" && coordinateFrame) {
    out.coordinateFrame = coordinateFrame;
  }
  if (overrides.aiMeta || record.aiMeta) out.aiMeta = overrides.aiMeta || record.aiMeta;
  if (overrides.ksvMeta || record.ksvMeta) out.ksvMeta = overrides.ksvMeta || record.ksvMeta;
  const webVisualStates = overrides.webVisualStates !== undefined
    ? overrides.webVisualStates
    : record.webVisualStates;
  if (
    (Array.isArray(webVisualStates) || webVisualStates instanceof Uint16Array) &&
    webVisualStates.length === record.sampleCount
  ) {
    out.webVisualStates = Array.from(webVisualStates, (v) => (Number(v) >>> 0) & 0xffff);
  }
  // X-072: preserve full-race tape metadata when exporting a per-driver stream.
  for (const key of ["raceReplayId", "raceReplayMode", "raceDriverStatus"]) {
    if (typeof record[key] === "string" && record[key]) out[key] = record[key];
  }
  if (Number.isInteger(record.raceLapCount) && record.raceLapCount > 0) {
    out.raceLapCount = record.raceLapCount;
  }
  if (Array.isArray(record.raceLapSplitsMs) && record.raceLapSplitsMs.length > 0) {
    out.raceLapSplitsMs = record.raceLapSplitsMs.slice();
  }
  if (Number.isInteger(record.raceFinishTimeMs) && record.raceFinishTimeMs > 0) {
    out.raceFinishTimeMs = record.raceFinishTimeMs;
  }
  if (Number.isInteger(record.raceDriverRank)) out.raceDriverRank = record.raceDriverRank;
  if (record.raceIsPlayer === true) out.raceIsPlayer = true;
  return out;
}

/**
 * Parse and validate a tape from either a JSON file payload (`frameBufferBase64`)
 * or an in-memory IndexedDB record (`frameBuffer: ArrayBuffer`).
 */
export function parseTapeJson(raw, options = {}) {
  if (!raw || typeof raw !== "object") {
    throw new Error("ghost-schema: tape payload must be an object");
  }
  let frameBuffer = raw.frameBuffer;
  if (!(frameBuffer instanceof ArrayBuffer)) {
    if (frameBuffer && frameBuffer.buffer instanceof ArrayBuffer) {
      frameBuffer = frameBuffer.buffer.slice(
        frameBuffer.byteOffset,
        frameBuffer.byteOffset + frameBuffer.byteLength,
      );
    } else if (typeof raw.frameBufferBase64 === "string") {
      frameBuffer = decodeFrameBufferBase64(raw.frameBufferBase64);
    } else {
      throw new Error("ghost-schema: frameBuffer or frameBufferBase64 required");
    }
  }
  const source = options.source || inferTapeSource(raw);
  const record = {
    schema: raw.schema,
    version: raw.version,
    source,
    trackId: raw.trackId,
    kartId: raw.kartId,
    driverId: raw.driverId,
    officialColorId: Number.isInteger(raw.officialColorId) ? raw.officialColorId : 0,
    physicsBackend: raw.physicsBackend,
    physicsStatus: Number.isInteger(raw.physicsStatus) ? raw.physicsStatus : null,
    lapTimeMs: raw.lapTimeMs,
    sampleIntervalMs: Number.isInteger(raw.sampleIntervalMs)
      ? raw.sampleIntervalMs : GHOST_SAMPLE_INTERVAL_MS,
    sampleCount: raw.sampleCount,
    recordedAt: raw.recordedAt || null,
    standingStart: !!raw.standingStart,
    frameBuffer,
  };
  if (typeof raw.label === "string" && raw.label) record.label = raw.label;
  if (normalizeGhostCategory(raw.category) !== "official") {
    record.category = normalizeGhostCategory(raw.category);
  }
  if (raw.customKartRecipe && typeof raw.customKartRecipe === "object") {
    record.customKartRecipe = raw.customKartRecipe;
  }
  if (raw.engine && typeof raw.engine === "object") record.engine = raw.engine;
  if (raw.metrics && typeof raw.metrics === "object") {
    record.metrics = raw.metrics;
  } else if (raw.aiMeta && typeof raw.aiMeta === "object") {
    record.metrics = raw.aiMeta;
  }
  if (raw.aiMeta && typeof raw.aiMeta === "object") record.aiMeta = raw.aiMeta;
  if (raw.ksvMeta && typeof raw.ksvMeta === "object") record.ksvMeta = raw.ksvMeta;
  if (typeof raw.actionSpace === "string" && raw.actionSpace) record.actionSpace = raw.actionSpace;
  if (Number.isInteger(raw.dtMs) && raw.dtMs > 0) record.dtMs = raw.dtMs;
  if (Array.isArray(raw.actions)) record.actions = raw.actions;
  if (Array.isArray(raw.frameDtMs)) record.frameDtMs = raw.frameDtMs;
  if (typeof raw.holdUpPreGo === "boolean") record.holdUpPreGo = raw.holdUpPreGo;
  if (typeof raw.coordinateFrame === "string" && raw.coordinateFrame) {
    record.coordinateFrame = raw.coordinateFrame;
  }
  const parsedCount = frameCount(frameBuffer);
  if (
    (Array.isArray(raw.webVisualStates) || raw.webVisualStates instanceof Uint16Array) &&
    raw.webVisualStates.length === parsedCount
  ) {
    record.webVisualStates = Array.from(raw.webVisualStates, (v) => (Number(v) >>> 0) & 0xffff);
  }
  if (
    (raw.exceedGauges instanceof Float32Array || Array.isArray(raw.exceedGauges)) &&
    raw.exceedGauges.length === parsedCount
  ) {
    record.exceedGauges = Float32Array.from(raw.exceedGauges, (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    });
  }
  if (
    (raw.exceedFlags instanceof Uint8Array || Array.isArray(raw.exceedFlags)) &&
    raw.exceedFlags.length === parsedCount
  ) {
    record.exceedFlags = Uint8Array.from(raw.exceedFlags, (v) => (v ? 1 : 0));
  }
  if (Array.isArray(raw.ksvxExtra) && raw.ksvxExtra.length === parsedCount) {
    record.ksvxExtra = raw.ksvxExtra;
  }
  for (const key of ["raceReplayId", "raceReplayMode", "raceDriverStatus"]) {
    if (typeof raw[key] === "string" && raw[key]) record[key] = raw[key];
  }
  if (Number.isInteger(raw.raceLapCount) && raw.raceLapCount > 0) {
    record.raceLapCount = raw.raceLapCount;
  }
  if (Array.isArray(raw.raceLapSplitsMs) && raw.raceLapSplitsMs.length > 0) {
    record.raceLapSplitsMs = raw.raceLapSplitsMs.slice();
  }
  if (Number.isInteger(raw.raceFinishTimeMs) && raw.raceFinishTimeMs > 0) {
    record.raceFinishTimeMs = raw.raceFinishTimeMs;
  }
  if (Number.isInteger(raw.raceDriverRank)) record.raceDriverRank = raw.raceDriverRank;
  if (raw.raceIsPlayer === true) record.raceIsPlayer = true;

  const check = validateGhostRecord(record);
  if (!check.ok) {
    throw new Error(`ghost-schema: invalid tape (${check.reason})`);
  }
  if (!record.metrics) {
    record.metrics = computeTapeMetrics(record);
  }
  return record;
}

/**
 * Produce a clean IndexedDB-storable `rekart-ghost-lap` v1 record (strips
 * base64 and raw action arrays so storage stays compact and schema-validated).
 */
export function stripForGhostStorage(record) {
  const parsed = parseTapeJson(record);
  const clean = {
    schema: GHOST_SCHEMA,
    version: GHOST_VERSION,
    source: parsed.source,
    trackId: parsed.trackId,
    kartId: parsed.kartId,
    driverId: parsed.driverId,
    officialColorId: parsed.officialColorId,
    physicsBackend: parsed.physicsBackend,
    physicsStatus: parsed.physicsStatus,
    lapTimeMs: parsed.lapTimeMs,
    sampleIntervalMs: parsed.sampleIntervalMs,
    sampleCount: parsed.sampleCount,
    recordedAt: parsed.recordedAt || new Date().toISOString(),
    standingStart: !!parsed.standingStart,
    frameBuffer: parsed.frameBuffer,
  };
  if (parsed.label) clean.label = parsed.label;
  if (parsed.category && normalizeGhostCategory(parsed.category) !== "official") {
    clean.category = normalizeGhostCategory(parsed.category);
  }
  if (parsed.customKartRecipe && typeof parsed.customKartRecipe === "object") {
    clean.customKartRecipe = parsed.customKartRecipe;
  }
  if (parsed.metrics) clean.metrics = parsed.metrics;
  if (parsed.aiMeta && typeof parsed.aiMeta === "object") {
    clean.aiMeta = { ...parsed.aiMeta };
  } else if (record && typeof record === "object") {
    // Doc-only ksvx input (no top-level aiMeta) must survive storage stripping:
    // prefer car-level aiMeta (car 0) then doc-level meta.aiMeta.
    const rawDoc = Array.isArray(record.cars)
      ? record
      : (record.ksvxDoc && typeof record.ksvxDoc === "object" ? record.ksvxDoc : null);
    if (rawDoc) {
      const carAi = Array.isArray(rawDoc.cars) && rawDoc.cars[0]?.meta?.aiMeta;
      const docAi = rawDoc.meta && rawDoc.meta.aiMeta;
      const chosen = carAi && typeof carAi === "object" && !Array.isArray(carAi)
        ? carAi
        : (docAi && typeof docAi === "object" && !Array.isArray(docAi) ? docAi : null);
      if (chosen) clean.aiMeta = { ...chosen };
    }
  }
  if (parsed.engine) clean.engine = parsed.engine;
  if (Array.isArray(parsed.webVisualStates) && parsed.webVisualStates.length === parsed.sampleCount) {
    clean.webVisualStates = parsed.webVisualStates.slice();
  }
  if (parsed.exceedGauges instanceof Float32Array && parsed.exceedGauges.length === parsed.sampleCount) {
    clean.exceedGauges = parsed.exceedGauges.slice();
  } else if (Array.isArray(parsed.ksvxExtra) && parsed.ksvxExtra.length === parsed.sampleCount) {
    const gauges = new Float32Array(parsed.sampleCount);
    let hasGaugeCol = false;
    for (let i = 0; i < parsed.sampleCount; i += 1) {
      const ex = parsed.ksvxExtra[i];
      if (Array.isArray(ex) && ex.length > 6 && Number.isFinite(Number(ex[6]))) {
        hasGaugeCol = true;
        const v = Number(ex[6]);
        gauges[i] = v > 0 ? v : 0;
      }
    }
    if (hasGaugeCol) clean.exceedGauges = gauges;
  }
  if (parsed.exceedFlags instanceof Uint8Array && parsed.exceedFlags.length === parsed.sampleCount) {
    clean.exceedFlags = parsed.exceedFlags.slice();
  } else if (Array.isArray(parsed.ksvxExtra) && parsed.ksvxExtra.length === parsed.sampleCount) {
    const flags = new Uint8Array(parsed.sampleCount);
    let anyActive = false;
    for (let i = 0; i < parsed.sampleCount; i += 1) {
      const ex = parsed.ksvxExtra[i];
      if (Array.isArray(ex) && ex[7]) {
        flags[i] = 1;
        anyActive = true;
      }
    }
    if (anyActive) clean.exceedFlags = flags;
  }
  if (typeof parsed.coordinateFrame === "string" && parsed.coordinateFrame) {
    clean.coordinateFrame = parsed.coordinateFrame;
  }
  const check = validateGhostRecord(clean);
  if (!check.ok) {
    throw new Error(`ghost-schema: storage record invalid (${check.reason})`);
  }
  return clean;
}

const STATIC_FREEZE_CLEARED_FLAGS =
  GHOST_FLAGS.driftInput |
  GHOST_FLAGS.driftSlip |
  GHOST_FLAGS.driftTrigger |
  GHOST_FLAGS.boostActive |
  GHOST_FLAGS.instantBoostActive |
  GHOST_FLAGS.transformActive |
  GHOST_FLAGS.transformVisual |
  GHOST_FLAGS.dualBurst |
  GHOST_FLAGS.padBoost;
const STATIC_FREEZE_CLEARED_HUD =
  GHOST_HUD_BITS.INST_OPP |
  GHOST_HUD_BITS.PENDING_GAUGE;

/**
 * Clear transient activation/boost/drift state from a synthetic tail freeze
 * frame appended when a driver has no more recorded samples (early finish /
 * retired or duration padding).  The frozen kart keeps its final pose and HUD
 * resource values, but boost flames, ChargerEffect, actionState acceleration
 * and Exceed activation must not persist for the rest of the race.
 */
export function sanitizeStaticFreezeGhostFrame(frame) {
  if (!frame || typeof frame !== "object") return frame;
  const out = { ...frame };
  if (Array.isArray(out.velocity)) {
    out.velocity = [0, 0, 0];
  }
  if (out.speed !== undefined) {
    out.speed = 0;
  }
  if (Number.isInteger(out.flags)) {
    out.flags = ((out.flags & ~STATIC_FREEZE_CLEARED_FLAGS) & 0xffff) >>> 0;
  }
  if (Number.isInteger(out.reserved)) {
    out.reserved = ((out.reserved & ~STATIC_FREEZE_CLEARED_HUD) & 0xffff) >>> 0;
  }
  if (Number.isInteger(out.visualState)) {
    const word = out.visualState >>> 0;
    if (word & GHOST_VISUAL_STATE_BITS.VALID) {
      // Preserve only the draft-telemetry & draft-only availability markers so a padded
      // freeze frame still reports "recorded, inactive" (never active charge).
      out.visualState = GHOST_VISUAL_STATE_BITS.VALID |
        (word & (GHOST_VISUAL_STATE_BITS.DRAFT_TELEMETRY | GHOST_VISUAL_STATE_BITS.DRAFT_ONLY));
    } else if (word !== 0) {
      out.visualState = 0;
    }
  }
  if (Array.isArray(out.ksvxExtra)) {
    const ex = out.ksvxExtra.slice();
    if (ex.length > 8) {
      ex[3] = 0; // boostActive
      ex[4] = 0; // miniBoostReady
      ex[5] = 0; // dualBoostReady
      ex[7] = 0; // exceedActive
      ex[8] = 0; // drifting
    }
    out.ksvxExtra = ex;
  }
  if (typeof out.exceedActive === "boolean") out.exceedActive = false;
  return out;
}

/**
 * Extract verified per-frame Exceed gauge/active columns from raw `ksvxFrames`.
 * Single H1 fail-closed predicate shared by `GhostPlayback`,
 * `convertGhostRecordToRender`, and `ksvx-bridge` doc/car ingestion: legacy
 * all-zero placeholder columns without an explicit recording marker must not
 * fabricate recorded Exceed telemetry. Explicit top-level
 * `record.exceedTelemetry/exceedRecorded` markers and doc/car metadata markers
 * are honored equally, so direct native `GhostPlayback` construction matches
 * the render-conversion path.
 */
export function extractVerifiedKsvxExceedColumns(record) {
  const empty = {
    exceedGauges: null,
    exceedFlags: null,
    hasGaugeColumn: false,
    anyNonZero: false,
    anyActive: false,
    marked: false,
  };
  if (!record || typeof record !== "object") return empty;
  const sourceDoc = record.ksvxDoc && typeof record.ksvxDoc === "object" ? record.ksvxDoc : null;
  const car = record.car && typeof record.car === "object" ? record.car : null;
  if (
    record.physicsBackend === "ksv-original" ||
    sourceDoc?.source === "ksv" ||
    record.docSource === "ksv"
  ) {
    return empty;
  }
  const frames = Array.isArray(record.ksvxFrames) ? record.ksvxFrames : null;
  const carMeta = car && car.meta && typeof car.meta === "object" ? car.meta : {};
  const docMeta = sourceDoc && sourceDoc.meta && typeof sourceDoc.meta === "object"
    ? sourceDoc.meta : {};
  const aiMeta = record.aiMeta && typeof record.aiMeta === "object" ? record.aiMeta : {};
  const marked = Boolean(
    record.exceedTelemetry === true ||
    record.exceedRecorded === true ||
    aiMeta.exceedTelemetry === true ||
    aiMeta.exceedRecorded === true ||
    carMeta.exceedTelemetry === true ||
    carMeta.exceedRecorded === true ||
    docMeta.exceedTelemetry === true ||
    docMeta.exceedRecorded === true ||
    (!car && Array.isArray(sourceDoc?.cars) && sourceDoc.cars.some((c) =>
      c?.meta?.exceedTelemetry === true || c?.meta?.exceedRecorded === true)),
  );
  if (!frames) return { ...empty, marked };
  const count = frames.length;
  const gauges = new Float32Array(count);
  const flags = new Uint8Array(count);
  let hasGaugeColumn = false;
  let anyNonZero = false;
  let anyActive = false;
  for (let i = 0; i < count; i += 1) {
    const kf = frames[i];
    if (Array.isArray(kf) && kf.length > 18 && Number.isFinite(Number(kf[18]))) {
      hasGaugeColumn = true;
      const value = Number(kf[18]);
      gauges[i] = value > 0 ? value : 0;
      if (value > 0) anyNonZero = true;
    }
    if (Array.isArray(kf) && kf[19]) {
      flags[i] = 1;
      anyActive = true;
    }
  }
  // H1 fail-closed: legacy all-zero placeholder columns without an explicit
  // recording marker are not recorded Exceed telemetry.
  const includeGauge = hasGaugeColumn && (anyNonZero || anyActive || marked);
  return {
    exceedGauges: includeGauge ? gauges : null,
    exceedFlags: anyActive ? flags : null,
    hasGaugeColumn,
    anyNonZero,
    anyActive,
    marked,
  };
}

/**
 * Convert a `"native"` ghost record's packed 56-byte `frameBuffer` into
 * the centered/mirrored Three.js render coordinate space (`renderTransform`) for
 * visual replay/camera/minimap consumers.
 *
 * Idempotent: returns `record` unchanged when it is already `"web-mirrored"`
 * (legacy tapes) or when `renderTransform` is native/absent. Never mutates input.
 */
export function convertGhostRecordToRender(record, renderTransform) {
  if (!record || typeof record !== "object" || !(record.frameBuffer instanceof ArrayBuffer)) {
    return record;
  }
  if (record.coordinateFrame !== COORDINATE_FRAME_NATIVE) return record;
  if (!renderTransform || isNativeTransform(renderTransform)) return record;

  const mx = Boolean(renderTransform.mirrorX);
  const count = frameCount(record.frameBuffer);
  const samples = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const f = readFrame(record.frameBuffer, i);
    samples[i] = {
      tMs: f.tMs,
      position: nativePointToRender(f.position, renderTransform),
      orientation: mirrorOrientationQuat(f.orientation, mx),
      velocity: mirrorPolarVector(f.velocity, mx),
      speed: f.speed,
      steerAngle: mx ? -f.steerAngle : f.steerAngle,
      flags: f.flags,
      reserved: f.reserved,
    };
  }
  const next = {
    ...record,
    coordinateFrame: COORDINATE_FRAME_WEB_MIRRORED,
    ksvxTransform: { ...renderTransform },
    frameBuffer: encodeFrames(samples),
  };
  if (
    !Array.isArray(next.ksvxExtra) &&
    Array.isArray(record.ksvxFrames) &&
    record.ksvxFrames.length === count
  ) {
    const columns = extractVerifiedKsvxExceedColumns(record);
    if (!next.exceedGauges && columns.exceedGauges) next.exceedGauges = columns.exceedGauges;
    if (!next.exceedFlags && columns.exceedFlags) next.exceedFlags = columns.exceedFlags;
  }
  if ("ksvxFrames" in next) delete next.ksvxFrames;
  if ("ksvxDoc" in next) delete next.ksvxDoc;
  return next;
}
