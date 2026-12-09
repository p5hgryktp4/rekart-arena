/*
 * REKART_PHYS modern core -- input schema v1 (ABI 7).
 *
 * Pure encoding / decoding / schema validation.  No physics formula or
 * constant lives here: this module only represents the contract document
 * `rekart-phys-physics-input` from REKART-PHYS-MODERNIZATION-CONTRACT.md §3.2 and keeps
 * JSON `null` distinct from numeric zero.
 *
 * Wire form is canonical JSON (stable key order).  Track payloads are bytes
 * in memory (`Uint8Array`) and base64 strings in the JSON wire form; every
 * other leaf keeps its JSON type.  The C input struct is not packed yet;
 * `rekart_phys/include/rekart_phys_input.h` mirrors the presence bits for the port.
 */
export const REKART_PHYS_INPUT_SCHEMA = "rekart-phys-physics-input";
export const REKART_PHYS_INPUT_VERSION = 1;
export const REKART_PHYS_ABI_VERSION = 7;

/*
 * Scheduler contract constants (B7 #1 / contract section 3.4): the fixed
 * 2 ms substep, 1 ms tail and 500 ms frame clamp.  These are boundary
 * scheduling values, not physics formulas or tunable vehicle constants.
 */
export const REKART_PHYS_FRAME_SUBSTEP_MS = 2;
export const REKART_PHYS_FRAME_TAIL_MS = 1;
export const REKART_PHYS_FRAME_MAX_DT_MS = 500;
export const REKART_PHYS_TIME_BASE = "deterministic-monotonic-ms";

/*
 * Contract vocabulary, not a closed validator enum: the online mode -> REKART_PHYS
 * stage-class mapping is blocked on the play lane (contract §8.4), and the
 * contract itself lists the enum with an ellipsis.  Producers should use
 * these names; validation only checks "non-empty string".
 */
export const REKART_PHYS_STAGE_CLASS_NAMES = Object.freeze([
  "TimeAttack",
  "SpeedIndi",
  "SpeedTeam",
  "ClubRaceSpeed",
  "F1Speed",
  "Versus",
  "RoadBlock",
  "Crossover",
  "StealthSpeed",
  "ItemIndi",
  "ItemTeam",
]);

export const REKART_PHYS_TIMED_BOOST_KINDS = Object.freeze([
  "team",
  "animal",
  "normal",
  "start",
]);

/*
 * One entry per nullable field in contract §3.2.  `cFlag` is the matching
 * macro in rekart_phys/include/rekart_phys_input.h; test-rekart-phys-modern-schema.js parses
 * the header and fails if the two lists diverge.
 */
function inputPresence(path, cFlag) {
  return Object.freeze({ path, cFlag });
}

export const REKART_PHYS_INPUT_PRESENCE_FIELDS = Object.freeze([
  inputPresence("controls.throttle", "REKART_PHYS_INPUT_PRESENT_THROTTLE"),
  inputPresence("controls.reverse", "REKART_PHYS_INPUT_PRESENT_REVERSE"),
  inputPresence("controls.steer", "REKART_PHYS_INPUT_PRESENT_STEER"),
  inputPresence("controls.drift", "REKART_PHYS_INPUT_PRESENT_DRIFT"),
  inputPresence("controls.boost", "REKART_PHYS_INPUT_PRESENT_BOOST"),
  inputPresence("controls.respawn", "REKART_PHYS_INPUT_PRESENT_RESPAWN"),
  inputPresence("controls.heldInputFlag", "REKART_PHYS_INPUT_PRESENT_HELD_INPUT_FLAG"),
  inputPresence("race.stageClass", "REKART_PHYS_INPUT_PRESENT_STAGE_CLASS"),
  inputPresence("race.stageVariant", "REKART_PHYS_INPUT_PRESENT_STAGE_VARIANT"),
  inputPresence("race.countdownGoMs", "REKART_PHYS_INPUT_PRESENT_COUNTDOWN_GO_MS"),
  inputPresence("race.startBoostAtMs", "REKART_PHYS_INPUT_PRESENT_START_BOOST_AT_MS"),
  inputPresence("race.laps", "REKART_PHYS_INPUT_PRESENT_LAPS"),
  inputPresence("track.id", "REKART_PHYS_INPUT_PRESENT_TRACK_ID"),
  inputPresence("track.ktkz", "REKART_PHYS_INPUT_PRESENT_TRACK_KTKZ"),
  inputPresence("track.railPolyline", "REKART_PHYS_INPUT_PRESENT_TRACK_RAIL_POLYLINE"),
  inputPresence("track.surfaces", "REKART_PHYS_INPUT_PRESENT_TRACK_SURFACES"),
  inputPresence("track.properties", "REKART_PHYS_INPUT_PRESENT_TRACK_PROPERTIES"),
  inputPresence("kart.spec", "REKART_PHYS_INPUT_PRESENT_KART_SPEC"),
  inputPresence("kart.geometry", "REKART_PHYS_INPUT_PRESENT_KART_GEOMETRY"),
  inputPresence("kart.itemBooster", "REKART_PHYS_INPUT_PRESENT_KART_ITEM_BOOSTER"),
  inputPresence("kart.timedBoost", "REKART_PHYS_INPUT_PRESENT_KART_TIMED_BOOST"),
]);

const TOP_LEVEL_KEYS = Object.freeze([
  "schema",
  "version",
  "abi",
  "frame",
  "controls",
  "race",
  "track",
  "kart",
  "peer",
]);
const FRAME_KEYS = Object.freeze(["dtMs", "substepMs", "tailMs", "timeBase"]);
const CONTROL_KEYS = Object.freeze([
  "throttle",
  "reverse",
  "steer",
  "drift",
  "boost",
  "respawn",
  "heldInputFlag",
]);
const RACE_KEYS = Object.freeze([
  "stageClass",
  "stageVariant",
  "countdownGoMs",
  "startBoostAtMs",
  "laps",
  "finished",
]);
const TRACK_KEYS = Object.freeze([
  "id",
  "ktkz",
  "railPolyline",
  "surfaces",
  "properties",
]);
const KART_KEYS = Object.freeze(["spec", "geometry", "itemBooster", "timedBoost"]);
const TIMED_BOOST_KEYS = Object.freeze(["kind", "durationMs", "startMs"]);
const PEER_KEYS = Object.freeze([
  "id",
  "position",
  "orientation",
  "velocity",
  "angularVelocity",
  "radius",
  "elementId",
  "progressArc",
]);
const CREATE_KEYS = Object.freeze([
  "dtMs",
  "finished",
  "controls",
  "race",
  "track",
  "kart",
  "peer",
]);

const UINT32_MAX = 0xffffffff;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUint32(value) {
  return Number.isInteger(value) && value >= 0 && value <= UINT32_MAX;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isBytes(value) {
  return value instanceof Uint8Array;
}

function checkExactKeys(value, keys, label, errors) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      errors.push(`${label}.${key}: unknown field`);
    }
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      errors.push(`${label}.${key}: missing (use null for unknown; do not omit)`);
    }
  }
}

function validateFixedObject(value, keys, label, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${label}: must be a plain object`);
    return false;
  }
  checkExactKeys(value, keys, label, errors);
  return true;
}

function validateBoolOrNull(value, path, errors) {
  if (value === null) return;
  if (typeof value !== "boolean") {
    errors.push(`${path}: must be boolean or null`);
  }
}

function validateUintOrNull(value, path, errors) {
  if (value === null) return;
  if (!isUint32(value)) {
    errors.push(`${path}: must be an unsigned 32-bit integer or null`);
  }
}

function validateVec(value, path, components, errors) {
  if (!Array.isArray(value) || value.length !== components) {
    errors.push(`${path}: must be an array of ${components} finite numbers`);
    return;
  }
  for (let i = 0; i < components; i++) {
    if (!isFiniteNumber(value[i])) {
      errors.push(`${path}[${i}]: must be a finite number`);
    }
  }
}

function validateJsonTree(value, path, errors, seen, depth) {
  if (depth > 32) {
    errors.push(`${path}: JSON nesting exceeds 32 levels`);
    return;
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) errors.push(`${path}: must be a finite number`);
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      errors.push(`${path}: cyclic value`);
      return;
    }
    seen.add(value);
    value.forEach((item, i) => validateJsonTree(item, `${path}[${i}]`, errors, seen, depth + 1));
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      errors.push(`${path}: cyclic value`);
      return;
    }
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      validateJsonTree(item, `${path}.${key}`, errors, seen, depth + 1);
    }
    seen.delete(value);
    return;
  }
  errors.push(`${path}: must be JSON-serializable (object/array/string/number/bool/null)`);
}

export function validateInputFrame(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["input: must be a plain object"] };
  }
  checkExactKeys(input, TOP_LEVEL_KEYS, "input", errors);

  if (input.schema !== REKART_PHYS_INPUT_SCHEMA) {
    errors.push(`input.schema: expected ${JSON.stringify(REKART_PHYS_INPUT_SCHEMA)}`);
  }
  if (input.version !== REKART_PHYS_INPUT_VERSION) {
    errors.push(`input.version: expected ${REKART_PHYS_INPUT_VERSION}`);
  }
  if (input.abi !== REKART_PHYS_ABI_VERSION) {
    errors.push(`input.abi: expected ${REKART_PHYS_ABI_VERSION}`);
  }

  if (validateFixedObject(input.frame, FRAME_KEYS, "input.frame", errors)) {
    const frame = input.frame;
    if (!Number.isInteger(frame.dtMs) || frame.dtMs < 0 || frame.dtMs > REKART_PHYS_FRAME_MAX_DT_MS) {
      errors.push(`input.frame.dtMs: integer 0..${REKART_PHYS_FRAME_MAX_DT_MS}`);
    }
    if (frame.substepMs !== REKART_PHYS_FRAME_SUBSTEP_MS) {
      errors.push(`input.frame.substepMs: must be ${REKART_PHYS_FRAME_SUBSTEP_MS}`);
    }
    if (frame.tailMs !== REKART_PHYS_FRAME_TAIL_MS) {
      errors.push(`input.frame.tailMs: must be ${REKART_PHYS_FRAME_TAIL_MS}`);
    }
    if (frame.timeBase !== REKART_PHYS_TIME_BASE) {
      errors.push(`input.frame.timeBase: expected ${JSON.stringify(REKART_PHYS_TIME_BASE)}`);
    }
  }

  if (validateFixedObject(input.controls, CONTROL_KEYS, "input.controls", errors)) {
    for (const key of ["throttle", "reverse", "drift", "boost", "respawn", "heldInputFlag"]) {
      validateBoolOrNull(input.controls[key], `input.controls.${key}`, errors);
    }
    const steer = input.controls.steer;
    if (steer !== null) {
      if (!isFiniteNumber(steer) || steer < -1 || steer > 1) {
        errors.push("input.controls.steer: finite number in [-1,1] or null");
      }
    }
  }

  if (validateFixedObject(input.race, RACE_KEYS, "input.race", errors)) {
    const race = input.race;
    if (race.stageClass !== null &&
        (typeof race.stageClass !== "string" || race.stageClass.length === 0)) {
      errors.push("input.race.stageClass: non-empty string or null");
    }
    if (race.stageVariant !== null && race.stageVariant !== 0 && race.stageVariant !== 1) {
      errors.push("input.race.stageVariant: 0, 1 or null");
    }
    validateUintOrNull(race.countdownGoMs, "input.race.countdownGoMs", errors);
    validateUintOrNull(race.startBoostAtMs, "input.race.startBoostAtMs", errors);
    validateUintOrNull(race.laps, "input.race.laps", errors);
    if (typeof race.finished !== "boolean") {
      errors.push("input.race.finished: must be boolean");
    }
  }

  if (validateFixedObject(input.track, TRACK_KEYS, "input.track", errors)) {
    const track = input.track;
    if (track.id !== null && (typeof track.id !== "string" || track.id.length === 0)) {
      errors.push("input.track.id: non-empty string or null");
    }
    for (const key of ["ktkz", "railPolyline", "surfaces", "properties"]) {
      const bytes = track[key];
      if (bytes !== null && !isBytes(bytes)) {
        errors.push(`input.track.${key}: Uint8Array bytes or null (base64 on the JSON wire)`);
      }
    }
  }

  if (validateFixedObject(input.kart, KART_KEYS, "input.kart", errors)) {
    const kart = input.kart;
    for (const key of ["spec", "geometry"]) {
      const value = kart[key];
      if (value === null) continue;
      if (!isPlainObject(value)) {
        errors.push(`input.kart.${key}: plain object or null`);
        continue;
      }
      validateJsonTree(value, `input.kart.${key}`, errors, new WeakSet(), 0);
    }
    validateBoolOrNull(kart.itemBooster, "input.kart.itemBooster", errors);
    if (kart.timedBoost !== null &&
        validateFixedObject(kart.timedBoost, TIMED_BOOST_KEYS, "input.kart.timedBoost", errors)) {
      if (!REKART_PHYS_TIMED_BOOST_KINDS.includes(kart.timedBoost.kind)) {
        errors.push(`input.kart.timedBoost.kind: ${REKART_PHYS_TIMED_BOOST_KINDS.join("|")}`);
      }
      validateUintOrNull(kart.timedBoost.durationMs, "input.kart.timedBoost.durationMs", errors);
      validateUintOrNull(kart.timedBoost.startMs, "input.kart.timedBoost.startMs", errors);
    }
  }

  if (!Array.isArray(input.peer)) {
    errors.push("input.peer: array (empty = single player / no peer)");
  } else {
    input.peer.forEach((peer, i) => {
      const label = `input.peer[${i}]`;
      if (!validateFixedObject(peer, PEER_KEYS, label, errors)) return;
      if (!isUint32(peer.id)) errors.push(`${label}.id: unsigned 32-bit integer`);
      validateVec(peer.position, `${label}.position`, 3, errors);
      validateVec(peer.orientation, `${label}.orientation`, 4, errors);
      validateVec(peer.velocity, `${label}.velocity`, 3, errors);
      validateVec(peer.angularVelocity, `${label}.angularVelocity`, 3, errors);
      if (peer.radius !== null) validateVec(peer.radius, `${label}.radius`, 3, errors);
      validateUintOrNull(peer.elementId, `${label}.elementId`, errors);
      if (peer.progressArc !== null && !isFiniteNumber(peer.progressArc)) {
        errors.push(`${label}.progressArc: finite number or null`);
      }
    });
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Build a complete schema-v1 input frame.
 *
 * `dtMs` and `finished` are required because they are non-nullable state.
 * Every nullable field starts as null (never 0) and `peer` starts as [].
 */
export function createInputFrame(init) {
  if (!isPlainObject(init)) {
    throw new TypeError("createInputFrame: init must be a plain object");
  }
  for (const key of Object.keys(init)) {
    if (!CREATE_KEYS.includes(key)) {
      throw new TypeError(`createInputFrame: unknown field ${key}`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(init, "dtMs")) {
    throw new TypeError("createInputFrame: dtMs is required");
  }
  if (!Object.prototype.hasOwnProperty.call(init, "finished")) {
    throw new TypeError("createInputFrame: finished is required");
  }
  for (const key of ["controls", "race", "track", "kart"]) {
    if (init[key] !== undefined && !isPlainObject(init[key])) {
      throw new TypeError(`createInputFrame: ${key} must be a plain object`);
    }
  }
  if (init.race && Object.prototype.hasOwnProperty.call(init.race, "finished")) {
    throw new TypeError("createInputFrame: pass finished at the top level");
  }

  const frame = {
    schema: REKART_PHYS_INPUT_SCHEMA,
    version: REKART_PHYS_INPUT_VERSION,
    abi: REKART_PHYS_ABI_VERSION,
    frame: {
      dtMs: init.dtMs,
      substepMs: REKART_PHYS_FRAME_SUBSTEP_MS,
      tailMs: REKART_PHYS_FRAME_TAIL_MS,
      timeBase: REKART_PHYS_TIME_BASE,
    },
    controls: {
      throttle: null,
      reverse: null,
      steer: null,
      drift: null,
      boost: null,
      respawn: null,
      heldInputFlag: null,
      ...(init.controls || {}),
    },
    race: {
      stageClass: null,
      stageVariant: null,
      countdownGoMs: null,
      startBoostAtMs: null,
      laps: null,
      finished: init.finished,
      ...(init.race || {}),
    },
    track: {
      id: null,
      ktkz: null,
      railPolyline: null,
      surfaces: null,
      properties: null,
      ...(init.track || {}),
    },
    kart: {
      spec: null,
      geometry: null,
      itemBooster: null,
      timedBoost: null,
      ...(init.kart || {}),
    },
    peer: init.peer === undefined ? [] : init.peer,
  };

  const validation = validateInputFrame(frame);
  if (!validation.ok) {
    throw new TypeError(`createInputFrame: ${validation.errors.join("; ")}`);
  }
  return frame;
}

function bytesToBase64(bytes) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 0x3f];
    out += alphabet[(triple >> 12) & 0x3f];
    out += i + 1 < bytes.length ? alphabet[(triple >> 6) & 0x3f] : "=";
    out += i + 2 < bytes.length ? alphabet[triple & 0x3f] : "=";
  }
  return out;
}

function base64ToBytes(text) {
  if (typeof text !== "string") {
    throw new TypeError("base64 payload must be a string");
  }
  if (text.length % 4 !== 0) {
    throw new TypeError("base64 payload length must be a multiple of 4");
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new TypeError("base64 payload has invalid characters");
  }
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let out = 0;
  for (let i = 0; i < text.length; i += 4) {
    const c0 = alphabet.indexOf(text[i]);
    const c1 = alphabet.indexOf(text[i + 1]);
    const c2 = text[i + 2] === "=" ? 0 : alphabet.indexOf(text[i + 2]);
    const c3 = text[i + 3] === "=" ? 0 : alphabet.indexOf(text[i + 3]);
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (out < bytes.length) bytes[out++] = (triple >> 16) & 0xff;
    if (out < bytes.length) bytes[out++] = (triple >> 8) & 0xff;
    if (out < bytes.length) bytes[out++] = triple & 0xff;
  }
  return bytes;
}

function stableStringify(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean" || type === "string") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value)) throw new TypeError("cannot encode non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  throw new TypeError(`cannot encode value of type ${type}`);
}

function toWireFrame(input) {
  const frame = input.frame;
  const controls = input.controls;
  const race = input.race;
  const track = input.track;
  const kart = input.kart;
  return {
    schema: input.schema,
    version: input.version,
    abi: input.abi,
    frame: {
      dtMs: frame.dtMs,
      substepMs: frame.substepMs,
      tailMs: frame.tailMs,
      timeBase: frame.timeBase,
    },
    controls: {
      throttle: controls.throttle,
      reverse: controls.reverse,
      steer: controls.steer,
      drift: controls.drift,
      boost: controls.boost,
      respawn: controls.respawn,
      heldInputFlag: controls.heldInputFlag,
    },
    race: {
      stageClass: race.stageClass,
      stageVariant: race.stageVariant,
      countdownGoMs: race.countdownGoMs,
      startBoostAtMs: race.startBoostAtMs,
      laps: race.laps,
      finished: race.finished,
    },
    track: {
      id: track.id,
      ktkz: track.ktkz === null ? null : bytesToBase64(track.ktkz),
      railPolyline: track.railPolyline === null ? null : bytesToBase64(track.railPolyline),
      surfaces: track.surfaces === null ? null : bytesToBase64(track.surfaces),
      properties: track.properties === null ? null : bytesToBase64(track.properties),
    },
    kart: {
      spec: kart.spec,
      geometry: kart.geometry,
      itemBooster: kart.itemBooster,
      timedBoost: kart.timedBoost === null ? null : {
        kind: kart.timedBoost.kind,
        durationMs: kart.timedBoost.durationMs,
        startMs: kart.timedBoost.startMs,
      },
    },
    peer: input.peer.map((peer) => ({
      id: peer.id,
      position: peer.position.slice(),
      orientation: peer.orientation.slice(),
      velocity: peer.velocity.slice(),
      angularVelocity: peer.angularVelocity.slice(),
      radius: peer.radius === null ? null : peer.radius.slice(),
      elementId: peer.elementId,
      progressArc: peer.progressArc,
    })),
  };
}

/** Canonical JSON string for the schema-v1 input document. */
export function encodeInputFrame(input) {
  const validation = validateInputFrame(input);
  if (!validation.ok) {
    throw new TypeError(`encodeInputFrame: ${validation.errors.join("; ")}`);
  }
  return stableStringify(toWireFrame(input));
}

/** Parse a canonical JSON input document back into the in-memory form. */
export function decodeInputFrame(text) {
  if (typeof text !== "string") {
    throw new TypeError("decodeInputFrame: expected a JSON string");
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new TypeError(`decodeInputFrame: invalid JSON (${error.message})`);
  }
  if (!isPlainObject(raw)) {
    throw new TypeError("decodeInputFrame: top level must be an object");
  }
  if (!isPlainObject(raw.track)) {
    throw new TypeError("decodeInputFrame: input.track must be an object");
  }
  for (const key of ["ktkz", "railPolyline", "surfaces", "properties"]) {
    const value = raw.track[key];
    if (value !== null && typeof value !== "string") {
      throw new TypeError(
        `decodeInputFrame: input.track.${key} must be base64 string or null`,
      );
    }
    raw.track[key] = value === null ? null : base64ToBytes(value);
  }
  const validation = validateInputFrame(raw);
  if (!validation.ok) {
    throw new TypeError(`decodeInputFrame: ${validation.errors.join("; ")}`);
  }
  return raw;
}
