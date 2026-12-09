/*
 * REKART_PHYS modern core -- snapshot schema v1 (ABI 7).
 *
 * Pure schema/decode/encode only: no physics formula.  The field table below
 * is the single JS source for field order, type, nullability and units.  The
 * C header `rekart_phys/include/rekart_phys_snapshot.h` mirrors the wire header and field
 * order; `test-rekart-phys-modern-schema.js` parses both and fails on drift.
 *
 * Wire v1 (little-endian): 32-byte header + float32 payload.  A presence mask
 * (two uint32 words) marks which fields carry a value.  A cleared bit means
 * `null` (unknown / not applicable) and the payload slot is not interpreted;
 * null is never encoded as 0.  Required fields must be present.
 *
 * `u32` and `bool` values are stored in float32 slots (same convention as the
 * ABI 6 producer).  `u32` values are therefore restricted to 24-bit integers;
 * every contract counter/timer field fits (race times < 2^24 ms ~ 4.6 h).
 *
 * Not encoded in v1: the contract's `kart.drift`, `kart.boost`, `kart.gauge`,
 * `kart.surface`, `kart.wallEvent` and `race.countdown` object groups.  Their
 * sub-field schema is not finalized; no field ids are invented.
 */
export const REKART_PHYS_SNAPSHOT_SCHEMA = "rekart-phys-physics-snapshot";
export const REKART_PHYS_SNAPSHOT_VERSION = 1;
export const REKART_PHYS_SNAPSHOT_ABI = 7;

export const REKART_PHYS_SNAPSHOT_MAGIC_U32 = 0x50534b52; // bytes "RKSP" little-endian
export const REKART_PHYS_SNAPSHOT_MAGIC_BYTES = Object.freeze([0x52, 0x4b, 0x53, 0x50]);
export const REKART_PHYS_SNAPSHOT_HEADER_BYTES = 32;
export const REKART_PHYS_SNAPSHOT_PRESENCE_BITS = 64;
export const REKART_PHYS_U32_WIRE_MAX = 0xffffff; // float32 exact integer limit

const KIND_COMPONENTS = Object.freeze({
  u32: 1,
  f32: 1,
  bool: 1,
  vec3: 3,
  quat4: 4,
  f32x4: 4,
});

function field(id, path, kind, nullable, unit, evidence) {
  return Object.freeze({ id, path, kind, nullable, unit, evidence });
}

/*
 * Field order is schema v1.  Append proven fields; never renumber.  Nested
 * object groups are listed in REKART_PHYS_SNAPSHOT_BLOCKED_GROUPS instead.
 */
export const REKART_PHYS_SNAPSHOT_FIELDS = Object.freeze([
  field("SUBSTEPS", "frame.substeps", "u32", false, "count",
    "contract §3.3; B7 #1 scheduler"),
  field("SKIPPED_FRAMES", "frame.skippedFrames", "u32", false, "count",
    "contract §3.3; frame gate"),
  field("FRAME_COMPLETE", "frame.frameComplete", "bool", false, "flag",
    "contract §3.3; frame gate"),
  field("POSITION", "kart.position", "vec3", true, "m world",
    "contract §3.3; ABI6 position has the same producer field"),
  field("ORIENTATION", "kart.orientation", "quat4", true, "w,x,y,z",
    "contract §3.3; quat sign equivalence is a parity policy"),
  field("VELOCITY", "kart.velocity", "vec3", true, "m/s",
    "contract §3.3; ABI6 velocity has the same producer field"),
  field("ANGULAR_VELOCITY", "kart.angularVelocity", "vec3", true, "rad/s",
    "contract §3.3; ABI6 angular velocity has the same producer field"),
  field("FORWARD", "kart.forward", "vec3", true, "unit",
    "contract §3.3"),
  field("RIGHT", "kart.right", "vec3", true, "unit",
    "contract §3.3"),
  field("UP", "kart.up", "vec3", true, "unit",
    "contract §3.3"),
  field("SPEED", "kart.speed", "f32", true, "m/s",
    "contract §3.3"),
  field("STEER_ANGLE_RAD", "kart.steerAngleRad", "f32", true, "rad",
    "contract §3.3; steering semantics are a module-port item"),
  field("WHEELS", "kart.wheels", "f32x4", true, "wheel compression",
    "contract §3.3; ABI6 wheel compression has the same producer field"),
  field("GROUNDED", "kart.grounded", "bool", true, "flag",
    "contract §3.3"),
  field("WHEEL_CONTACTS", "kart.wheelContacts", "u32", false, "count",
    "contract §3.3"),
  field("BODY_CONTACTS", "kart.bodyContacts", "u32", false, "count",
    "contract §3.3"),
  field("WALL_CONTACTS", "kart.wallContacts", "u32", false, "flag",
    "contract §3.3; per-frame boolean latch (0/1; collision.hard holds raw count)"),
  field("STEER_EXPONENT_SCALE", "kart.steerExponentScale", "f32", true, "scale",
    "producer-specific: null when no writer exists; never default 1.0"),
  field("GROUNDED_DRAG_SCALE", "kart.groundedDragScale", "f32", true, "scale",
    "producer-specific: null when no writer exists; never default 1.0"),
  field("LAP", "race.lap", "u32", false, "count",
    "contract §3.3; B108"),
  field("ADVANCE", "race.advance", "f32", false, "progress",
    "contract §3.3; B108"),
  field("NODE", "race.node", "u32", false, "count",
    "contract §3.3; B108"),
  field("WRONG_WAY", "race.wrongWay", "bool", false, "flag",
    "contract §3.3; B108"),
  field("LAP_COMPLETED", "race.lapCompleted", "bool", false, "flag",
    "contract §3.3; B108"),
  field("BEST_LAP_MS", "race.bestLapMs", "u32", true, "ms",
    "contract §3.3; null before the first completed lap"),
  field("RACE_TIME_MS", "race.raceTimeMs", "u32", false, "ms",
    "contract §3.3; B108"),
  field("LAP_START_MS", "race.lapStartMs", "u32", false, "ms",
    "contract §3.3; B108"),
  field("FINISHED", "race.finished", "bool", false, "flag",
    "contract §3.3; B108"),
  field("FINAL_TIME_MS", "race.finalTimeMs", "u32", true, "ms",
    "contract §3.3; null until finished"),
  field("BODY_PENETRATION", "diagnostics.bodyPenetration", "f32", true, "m",
    "diagnostic only; not a state input"),
  field("IMPACT_EXTRA_TORQUE", "diagnostics.impactExtraTorque", "f32", true,
    "torque", "diagnostic; state_field"),
  field("IMPACT_TILT_APPLIED", "diagnostics.impactTiltApplied", "bool", true,
    "flag", "diagnostic; per-step flag"),
  field("SOFT_CONTACT_FRONT_MR", "diagnostics.softContactFrontMr", "bool", true,
    "flag", "non-null only with a ground query; a C proxy false must be marked"),
  field("SOFT_CONTACT_REAR_MR", "diagnostics.softContactRearMr", "bool", true,
    "flag", "non-null only with a ground query; a C proxy false must be marked"),
  field("REKART_PHYS_RAIL_PRESENT", "diagnostics.rekartPhysRailPresent", "bool", true,
    "flag", "attach-time diagnostic; Phase 2 delete or test-only"),
]);

export const REKART_PHYS_SNAPSHOT_FIELD_INDEX = Object.freeze(
  Object.fromEntries(REKART_PHYS_SNAPSHOT_FIELDS.map((entry, i) => [entry.id, i])),
);

export const REKART_PHYS_SNAPSHOT_FIELD_COUNT = REKART_PHYS_SNAPSHOT_FIELDS.length;

export const REKART_PHYS_SNAPSHOT_COMPONENT_COUNT = REKART_PHYS_SNAPSHOT_FIELDS.reduce(
  (sum, entry) => sum + KIND_COMPONENTS[entry.kind],
  0,
);

export const REKART_PHYS_SNAPSHOT_PAYLOAD_BYTES = REKART_PHYS_SNAPSHOT_COMPONENT_COUNT * 4;
export const REKART_PHYS_SNAPSHOT_WIRE_BYTES =
  REKART_PHYS_SNAPSHOT_HEADER_BYTES + REKART_PHYS_SNAPSHOT_PAYLOAD_BYTES;

export const REKART_PHYS_SNAPSHOT_BLOCKED_GROUPS = Object.freeze([
  Object.freeze({
    path: "kart.drift",
    missing: "sub-field schema unallocated; no ABI7 field ids allocated",
  }),
  Object.freeze({
    path: "kart.boost",
    missing: "sub-field schema unallocated; no ABI7 field ids allocated",
  }),
  Object.freeze({
    path: "kart.gauge",
    missing: "sub-field schema unallocated; no ABI7 field ids allocated",
  }),
  Object.freeze({
    path: "kart.surface",
    missing: "sub-field schema unallocated; no ABI7 field ids allocated",
  }),
  Object.freeze({
    path: "kart.wallEvent",
    missing: "sub-field schema unallocated; no ABI7 field ids allocated",
  }),
  Object.freeze({
    path: "race.countdown",
    missing: "sub-field schema unallocated; no ABI7 field ids allocated",
  }),
]);

/** Sentinel for "the producer did not emit this field" (not the same as null). */
export const REKART_PHYS_MISSING = Symbol("rekart_phys.snapshot.missing");

const TOP_LEVEL_KEYS = Object.freeze([
  "schema",
  "version",
  "abi",
  "frame",
  "kart",
  "race",
  "diagnostics",
]);

const GROUP_NAMES = Object.freeze(["frame", "kart", "race", "diagnostics"]);
const GROUP_KEYS = Object.freeze(Object.fromEntries(GROUP_NAMES.map((group) => [
  group,
  REKART_PHYS_SNAPSHOT_FIELDS
    .filter((entry) => entry.path.startsWith(`${group}.`))
    .map((entry) => entry.path.slice(group.length + 1)),
])));

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function checkExactKeys(value, keys, label, errors) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      errors.push(`${label}.${key}: unknown field (blocked groups are not encoded in v1)`);
    }
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      errors.push(`${label}.${key}: missing (use null for unknown; do not omit)`);
    }
  }
}

export function getSnapshotField(snapshot, path) {
  const parts = path.split(".");
  let current = snapshot;
  for (const part of parts) {
    if (!isPlainObject(current) ||
        !Object.prototype.hasOwnProperty.call(current, part)) {
      return REKART_PHYS_MISSING;
    }
    current = current[part];
  }
  return current;
}

function validateFieldValue(entry, value, errors) {
  if (value === null) {
    if (!entry.nullable) {
      errors.push(`${entry.path}: required field must not be null`);
    }
    return;
  }
  switch (entry.kind) {
    case "bool":
      if (typeof value !== "boolean") {
        errors.push(`${entry.path}: must be boolean${entry.nullable ? " or null" : ""}`);
      }
      return;
    case "u32":
      if (!Number.isInteger(value) || value < 0 || value > REKART_PHYS_U32_WIRE_MAX) {
        errors.push(
          `${entry.path}: unsigned integer 0..${REKART_PHYS_U32_WIRE_MAX}` +
          " (ABI7 v1 stores numbers in float32 slots)",
        );
      }
      return;
    case "f32":
      if (!isFiniteNumber(value)) {
        errors.push(`${entry.path}: must be a finite number${entry.nullable ? " or null" : ""}`);
      }
      return;
    case "vec3":
    case "quat4":
    case "f32x4": {
      const components = KIND_COMPONENTS[entry.kind];
      if (!Array.isArray(value) || value.length !== components) {
        errors.push(`${entry.path}: must be an array of ${components} finite numbers`);
        return;
      }
      for (let i = 0; i < components; i++) {
        if (!isFiniteNumber(value[i])) {
          errors.push(`${entry.path}[${i}]: must be a finite number`);
        }
      }
      return;
    }
    default:
      errors.push(`${entry.path}: unknown schema kind ${entry.kind}`);
  }
}

export function validateSnapshot(snapshot) {
  const errors = [];
  if (!isPlainObject(snapshot)) {
    return { ok: false, errors: ["snapshot: must be a plain object"] };
  }
  checkExactKeys(snapshot, TOP_LEVEL_KEYS, "snapshot", errors);
  if (snapshot.schema !== REKART_PHYS_SNAPSHOT_SCHEMA) {
    errors.push(`snapshot.schema: expected ${JSON.stringify(REKART_PHYS_SNAPSHOT_SCHEMA)}`);
  }
  if (snapshot.version !== REKART_PHYS_SNAPSHOT_VERSION) {
    errors.push(`snapshot.version: expected ${REKART_PHYS_SNAPSHOT_VERSION}`);
  }
  if (snapshot.abi !== REKART_PHYS_SNAPSHOT_ABI) {
    errors.push(`snapshot.abi: expected ${REKART_PHYS_SNAPSHOT_ABI}`);
  }
  for (const group of GROUP_NAMES) {
    const value = snapshot[group];
    if (!isPlainObject(value)) {
      errors.push(`snapshot.${group}: must be a plain object`);
      continue;
    }
    checkExactKeys(value, GROUP_KEYS[group], `snapshot.${group}`, errors);
  }
  for (const entry of REKART_PHYS_SNAPSHOT_FIELDS) {
    const value = getSnapshotField(snapshot, entry.path);
    if (value === REKART_PHYS_MISSING) {
      errors.push(`${entry.path}: missing (use null for unknown; do not omit)`);
      continue;
    }
    validateFieldValue(entry, value, errors);
  }
  return { ok: errors.length === 0, errors };
}

function presenceBit(index) {
  return index < 32 ? (1 << index) >>> 0 : 0;
}

function presenceBitHigh(index) {
  return index >= 32 ? (1 << (index - 32)) >>> 0 : 0;
}

function writeValue(view, offset, kind, value) {
  if (kind === "bool") {
    view.setFloat32(offset, value ? 1 : 0, true);
    return;
  }
  if (kind === "u32" || kind === "f32") {
    view.setFloat32(offset, value, true);
    return;
  }
  for (let i = 0; i < value.length; i++) {
    view.setFloat32(offset + i * 4, value[i], true);
  }
}

function readValue(view, offset, kind) {
  if (kind === "bool") {
    const raw = view.getFloat32(offset, true);
    if (raw !== 0 && raw !== 1) {
      throw new TypeError(`bool slot has non-boolean value ${raw}`);
    }
    return raw === 1;
  }
  if (kind === "u32") {
    const raw = view.getFloat32(offset, true);
    if (!Number.isInteger(raw) || raw < 0 || raw > REKART_PHYS_U32_WIRE_MAX) {
      throw new TypeError(`u32 slot has non-integer value ${raw}`);
    }
    return raw;
  }
  if (kind === "f32") {
    const raw = view.getFloat32(offset, true);
    if (!Number.isFinite(raw)) {
      throw new TypeError(`f32 slot has non-finite value ${raw}`);
    }
    return raw;
  }
  const components = KIND_COMPONENTS[kind];
  const out = [];
  for (let i = 0; i < components; i++) {
    const raw = view.getFloat32(offset + i * 4, true);
    if (!Number.isFinite(raw)) {
      throw new TypeError(`${kind} slot has non-finite component ${raw}`);
    }
    out.push(raw);
  }
  return out;
}

function setPath(target, path, value) {
  const parts = path.split(".");
  let current = target;
  for (let i = 0; i < parts.length - 1; i++) {
    current = current[parts[i]];
  }
  current[parts[parts.length - 1]] = value;
}

/** Encode a validated snapshot object into the ABI 7 wire buffer. */
export function encodeSnapshot(snapshot) {
  const validation = validateSnapshot(snapshot);
  if (!validation.ok) {
    throw new TypeError(`encodeSnapshot: ${validation.errors.join("; ")}`);
  }
  const bytes = new Uint8Array(REKART_PHYS_SNAPSHOT_WIRE_BYTES);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < REKART_PHYS_SNAPSHOT_MAGIC_BYTES.length; i++) {
    view.setUint8(i, REKART_PHYS_SNAPSHOT_MAGIC_BYTES[i]);
  }
  view.setUint16(4, REKART_PHYS_SNAPSHOT_ABI, true);
  view.setUint16(6, REKART_PHYS_SNAPSHOT_VERSION, true);
  view.setUint32(8, REKART_PHYS_SNAPSHOT_FIELD_COUNT, true);
  view.setUint32(12, REKART_PHYS_SNAPSHOT_COMPONENT_COUNT, true);

  let presenceLo = 0;
  let presenceHi = 0;
  let component = 0;
  for (let i = 0; i < REKART_PHYS_SNAPSHOT_FIELDS.length; i++) {
    const entry = REKART_PHYS_SNAPSHOT_FIELDS[i];
    const value = getSnapshotField(snapshot, entry.path);
    if (value !== null) {
      presenceLo = (presenceLo | presenceBit(i)) >>> 0;
      presenceHi = (presenceHi | presenceBitHigh(i)) >>> 0;
      writeValue(view, REKART_PHYS_SNAPSHOT_HEADER_BYTES + component * 4, entry.kind, value);
    }
    component += KIND_COMPONENTS[entry.kind];
  }

  view.setUint32(16, presenceLo, true);
  view.setUint32(20, presenceHi, true);
  view.setUint32(24, REKART_PHYS_SNAPSHOT_PAYLOAD_BYTES, true);
  view.setUint32(28, 0, true);
  return bytes;
}

function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (input instanceof DataView) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("decodeSnapshot: expected Uint8Array, ArrayBuffer or DataView");
}

/** Decode an ABI 7 wire buffer into the schema-v1 snapshot object. */
export function decodeSnapshot(input) {
  const bytes = asBytes(input);
  if (bytes.length < REKART_PHYS_SNAPSHOT_HEADER_BYTES) {
    throw new TypeError(
      `decodeSnapshot: ${bytes.length} bytes, need at least ${REKART_PHYS_SNAPSHOT_HEADER_BYTES}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < REKART_PHYS_SNAPSHOT_MAGIC_BYTES.length; i++) {
    if (view.getUint8(i) !== REKART_PHYS_SNAPSHOT_MAGIC_BYTES[i]) {
      throw new TypeError("decodeSnapshot: bad magic (expected \"RKSP\")");
    }
  }
  const abi = view.getUint16(4, true);
  const version = view.getUint16(6, true);
  const fieldCount = view.getUint32(8, true);
  const componentCount = view.getUint32(12, true);
  const presenceLo = view.getUint32(16, true);
  const presenceHi = view.getUint32(20, true);
  const payloadBytes = view.getUint32(24, true);
  const reserved = view.getUint32(28, true);
  if (abi !== REKART_PHYS_SNAPSHOT_ABI) {
    throw new TypeError(`decodeSnapshot: ABI ${abi}, expected ${REKART_PHYS_SNAPSHOT_ABI}`);
  }
  if (version !== REKART_PHYS_SNAPSHOT_VERSION) {
    throw new TypeError(`decodeSnapshot: schema version ${version}, expected ${REKART_PHYS_SNAPSHOT_VERSION}`);
  }
  if (fieldCount !== REKART_PHYS_SNAPSHOT_FIELD_COUNT) {
    throw new TypeError(
      `decodeSnapshot: field count ${fieldCount}, expected ${REKART_PHYS_SNAPSHOT_FIELD_COUNT}`,
    );
  }
  if (componentCount !== REKART_PHYS_SNAPSHOT_COMPONENT_COUNT) {
    throw new TypeError(
      `decodeSnapshot: component count ${componentCount}, expected ${REKART_PHYS_SNAPSHOT_COMPONENT_COUNT}`,
    );
  }
  if (payloadBytes !== REKART_PHYS_SNAPSHOT_PAYLOAD_BYTES) {
    throw new TypeError(
      `decodeSnapshot: payload bytes ${payloadBytes}, expected ${REKART_PHYS_SNAPSHOT_PAYLOAD_BYTES}`,
    );
  }
  if (reserved !== 0) {
    throw new TypeError("decodeSnapshot: reserved header word must be 0");
  }
  if (presenceHi >>> (REKART_PHYS_SNAPSHOT_FIELD_COUNT - 32) !== 0) {
    throw new TypeError("decodeSnapshot: presence bits above the field count must be 0");
  }
  if (bytes.length !== REKART_PHYS_SNAPSHOT_WIRE_BYTES) {
    throw new TypeError(
      `decodeSnapshot: ${bytes.length} bytes, expected ${REKART_PHYS_SNAPSHOT_WIRE_BYTES}`,
    );
  }

  const snapshot = {
    schema: REKART_PHYS_SNAPSHOT_SCHEMA,
    version: REKART_PHYS_SNAPSHOT_VERSION,
    abi: REKART_PHYS_SNAPSHOT_ABI,
    frame: {},
    kart: {},
    race: {},
    diagnostics: {},
  };
  const errors = [];
  let component = 0;
  for (let i = 0; i < REKART_PHYS_SNAPSHOT_FIELDS.length; i++) {
    const entry = REKART_PHYS_SNAPSHOT_FIELDS[i];
    const present = i < 32
      ? ((presenceLo >>> i) & 1) === 1
      : ((presenceHi >>> (i - 32)) & 1) === 1;
    if (!present) {
      if (!entry.nullable) {
        errors.push(`${entry.path}: required field is absent from the wire snapshot`);
      }
      setPath(snapshot, entry.path, null);
    } else {
      try {
        const value = readValue(view, REKART_PHYS_SNAPSHOT_HEADER_BYTES + component * 4, entry.kind);
        setPath(snapshot, entry.path, value);
      } catch (error) {
        errors.push(`${entry.path}: ${error.message}`);
        setPath(snapshot, entry.path, null);
      }
    }
    component += KIND_COMPONENTS[entry.kind];
  }
  if (errors.length > 0) {
    throw new TypeError(`decodeSnapshot: ${errors.join("; ")}`);
  }
  return snapshot;
}
