/**
 * Deterministic canonical JSON serialization & SHA-256 physics hashing
 * for ReKart Arena BYOA asset verification (zero external dependencies).
 *
 * Design invariants:
 * - Object keys are sorted by raw UTF-16/ASCII code point order (locale-free).
 * - `-0` is normalized to `0`; `NaN` / `Infinity` fail closed with TypeError.
 * - `extractPhysicsOnlyKart` uses an explicit physics allowlist aligned with
 *   both `rekart_phys` (`rekart-phys-backend.js`) and `kartsim`
 *   (`kartsim-adapter.js`), stripping all visual/GLB/texture/audio/UI/provenance
 *   metadata so physics hashes remain invariant across cosmetic changes.
 * - `hashTrackPhysics` hashes only physics-affecting track geometry and
 *   physics sidecar slices (decompressed canonical `KTRK` geometry inside
 *   `.ktkz`, canonicalized obstacle JSON inside `.obsz`, course graph,
 *   bounds/manifest, start pose, track properties, mesh surfaces, rail
 *   polylines/graph/surfaces), making hashes invariant to zlib compression
 *   level and stripping textures, audio, and provenance notes.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

import { parseObsz } from "../../WebClient/public/engine/rekart-phys-obstacles.js";

export const CANONICAL_HASH_SCHEMA = "rekart-arena-canonical-hash/v1";
export const KART_PHYSICS_SCHEMA = "rekart-arena-kart-physics/v1";
export const TRACK_PHYSICS_SCHEMA = "rekart-arena-track-physics/v2";

/**
 * Exhaustive allowlist of physics-affecting `kart.core` fields consumed by
 * `rekart_phys` and `kartsim`.
 */
export const KART_CORE_PHYSICS_FIELDS = Object.freeze([
  "air",
  "backward",
  "cornerDraw",
  "drag",
  "driftEscape",
  "driftLean",
  "driftSlip",
  "driftTrigger",
  "driftTriggerTime",
  "forward",
  "frontGrip",
  "grip",
  "mass",
  "maxSteer",
  "rearGrip",
  "slip",
  "steerConstraint",
  "steerLean",
]);

/**
 * Exhaustive allowlist of physics-affecting `kart.runtime` fields consumed by
 * `rekart_phys` (`_initKart` + `kartPhysicsMeta`) and `kartsim`
 * (`translateByoaKartToKartSim`).
 *
 * Explicitly excludes cosmetic/visual/HUD fields (`boosterWaveType`,
 * `characterAniType`, `onCharacterSize`, `tachometer`).
 */
export const KART_RUNTIME_PHYSICS_FIELDS = Object.freeze([
  "animalBoosterTimeMs",
  "antiCollideBalance",
  "autoChargeLowSpeed",
  "autoChargeLowSpeedKmh",
  "boostAccelFactor",
  "chargeAntiCollideBalance",
  "chargeBoostBySpeed",
  "chargeBoostBySpeedAdded",
  "chargeInstAccelGaugeByBoost",
  "chargeInstAccelGaugeByBoostAdded",
  "chargeInstAccelGaugeByGrip",
  "chargeInstAccelGaugeByWall",
  "chargeInstAccelGaugeByWallAdded",
  "chargerEligible",
  "chargerSystemUseTime",
  "chargerSystemboosterUseCount",
  "draftMul",
  "draftTick",
  "driftBoostMul",
  "driftBoostTickMs",
  "driftGaugeFactor",
  "driftGaugeReset",
  "driftMaxGauge",
  "dualBoosterSetAuto",
  "dualBoosterSetAutoOption",
  "dualMul",
  "dualTickMax",
  "dualTickMin",
  "dualTransLowSpeed",
  "dualTransLowSpeedKmh",
  "engineSound",
  "gaugePreservePercent",
  "instAccelGaugeCooldownTime",
  "instAccelGaugeLength",
  "instAccelGaugeMinUsable",
  "instAccelGaugeMinVelBound",
  "instAccelGaugeMinVelLoss",
  "instMul",
  "isTransformAutoCharge",
  "itemBoosterTimeMs",
  "motorcycleType",
  "normalBoosterTimeMs",
  "startBoosterTimeItemMs",
  "startBoosterTimeMs",
  "startMul",
  "teamBoosterTimeMs",
  "transAccelFactor",
  "transformTimeMs",
  "untransformTimeMs",
  "useExtendedAfterBooster",
  "useExtendedAfterBoosterMore",
  "useTransformBooster",
  "v2PartsApplied",
  "wallCollGaugeCooldownTime",
  "wallCollGaugeMaxVelLoss",
  "wallCollGaugeMinVelBound",
  "wallCollGaugeMinVelLoss",
]);

/**
 * Physics-affecting `kart.geometry` dimensions (collision half-extents).
 * Excludes provenance (`source`) and render/raw bbox metadata.
 */
export const KART_GEOMETRY_PHYSICS_FIELDS = Object.freeze([
  "halfLength",
  "halfWidth",
]);

/**
 * Physics-affecting `tracks.json` entry fields consumed by `readTracksManifest`
 * and procedural demo tracks.
 */
export const TRACK_MANIFEST_PHYSICS_FIELDS = Object.freeze([
  "bounds",
  "cGroundZ",
  "cMax",
  "cMin",
  "collidableMeshCount",
  "laps",
  "legacyCourse",
  "meshCount",
  "mirrorX",
  "procedural",
  "triangleCount",
  "vertexCount",
]);

/**
 * Physics-affecting `track-start.json` fields consumed by `startPoseFromTrackStart`.
 * Strips provenance/frame notes and archive metadata.
 */
export const TRACK_START_PHYSICS_FIELDS = Object.freeze([
  "forward",
  "mirrorX",
  "orientation",
  "position",
  "right",
  "status",
  "up",
]);

/**
 * Physics-affecting `track-properties.json` fields consumed by sidecar builder.
 * Strips source-file provenance strings.
 */
export const TRACK_PROPERTIES_PHYSICS_FIELDS = Object.freeze([
  "checkPointMarkers",
  "courseGates",
  "courseMarkers",
  "courseReverseMarkers",
  "lapCount",
  "lapSource",
]);

/**
 * Explicit deferred cutaway `<warp>` descriptor emitted for tracks whose course
 * graph contains `warpnext` portal edges while `track.{bml,xml}` has no `<warp>`
 * tag (e.g. camera-cutaway portals), eliminating `null` ambiguity vs missing config.
 */
export const EXPLICIT_DEFERRED_WARP_CONFIG = Object.freeze({
  inType: "",
  outType: "",
  outTime: 0,
  outFovAdjust: false,
  outFovBase: 0,
});

/**
 * Count `warpnext` portal trigger elements in a course element graph.
 */
export function countGraphWarpnextElements(graph) {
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

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Recursively normalize a JSON-compatible value for deterministic serialization:
 * - Sorts object keys in strict ASCII code-point order
 * - Omits `undefined` object properties (consistent with JSON.stringify)
 * - Normalizes `-0` to `0`
 * - Rejects non-finite numbers (`NaN`, `Infinity`, `-Infinity`)
 */
export function canonicalizeValue(value, pathLabel = "$") {
  if (value === null) return null;
  const t = typeof value;
  if (t === "boolean" || t === "string") return value;
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Non-finite number at ${pathLabel}: ${String(value)}`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      out[i] = item === undefined ? null : canonicalizeValue(item, `${pathLabel}[${i}]`);
    }
    return out;
  }
  if (ArrayBuffer.isView(value)) {
    const arr = Array.from(value);
    return canonicalizeValue(arr, pathLabel);
  }
  if (t === "object") {
    const keys = Object.keys(value).sort(compareAscii);
    const out = {};
    for (const key of keys) {
      const prop = value[key];
      if (prop === undefined) continue;
      out[key] = canonicalizeValue(prop, `${pathLabel}.${key}`);
    }
    return out;
  }
  throw new TypeError(`Unsupported value type "${t}" at ${pathLabel}`);
}

/**
 * Deterministic canonical JSON stringifier (sorted keys, compact UTF-8 JSON).
 */
export function canonicalStringify(value) {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Compute lowercase 64-char SHA-256 hex digest of a string or byte buffer.
 */
export function sha256Hex(data) {
  const hash = crypto.createHash("sha256");
  if (typeof data === "string") {
    hash.update(data, "utf8");
  } else if (Buffer.isBuffer(data)) {
    hash.update(data);
  } else if (ArrayBuffer.isView(data)) {
    hash.update(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  } else if (data instanceof ArrayBuffer) {
    hash.update(Buffer.from(data));
  } else {
    throw new TypeError("sha256Hex expects string, Buffer, TypedArray, or ArrayBuffer");
  }
  return hash.digest("hex");
}

/**
 * Compute lowercase 64-char SHA-256 hex digest of a file on disk.
 */
export function sha256File(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

/**
 * Compute the canonical lookup hash for a kart identifier (`sha256(lowercase(id))`).
 * Used as the map key in `official-hashes.json.kartsByIdHash` so kart eligibility
 * stays verifiable without maintaining an in-registry id whitelist (display names
 * live separately in `arena/portal/kart-names.json`).
 */
export function hashKartId(kartId) {
  if (typeof kartId !== "string" || !kartId.trim()) {
    throw new TypeError("hashKartId requires a non-empty kartId string");
  }
  return sha256Hex(kartId.trim().toLowerCase());
}

function pickFields(source, allowedFields) {
  if (!isPlainObject(source)) return null;
  const out = {};
  let count = 0;
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(source, field) && source[field] !== undefined) {
      out[field] = source[field];
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

/**
 * Strip all visual/GLB/texture/audio/UI/provenance fields from a kart spec
 * and return a canonical physics-only kart object compatible with both
 * `rekart_phys` and `kartsim`.
 */
export function extractPhysicsOnlyKart(kartJson) {
  if (!isPlainObject(kartJson)) {
    throw new TypeError("extractPhysicsOnlyKart requires a plain kart JSON object");
  }
  const core = pickFields(kartJson.core, KART_CORE_PHYSICS_FIELDS);
  if (!core) {
    throw new TypeError("extractPhysicsOnlyKart: kartJson.core with physics fields is required");
  }
  const runtime = pickFields(kartJson.runtime, KART_RUNTIME_PHYSICS_FIELDS);
  if (!runtime) {
    throw new TypeError("extractPhysicsOnlyKart: kartJson.runtime with physics fields is required");
  }

  const out = {};
  if (typeof kartJson.paramStatus === "string" && kartJson.paramStatus.length > 0) {
    out.paramStatus = kartJson.paramStatus;
  }
  if (Number.isInteger(kartJson.itemId)) {
    out.itemId = kartJson.itemId;
  }
  if (typeof kartJson.speedSlotCapacity === "number" && Number.isFinite(kartJson.speedSlotCapacity)) {
    out.speedSlotCapacity = kartJson.speedSlotCapacity;
  }

  out.core = core;
  out.runtime = runtime;

  const geometry = pickFields(kartJson.geometry, KART_GEOMETRY_PHYSICS_FIELDS);
  if (geometry) {
    out.geometry = geometry;
  }

  return canonicalizeValue(out);
}

/**
 * Hash a kart specification using ONLY its canonical physics-affecting fields.
 */
export function hashKartPhysics(kartJson) {
  const phys = extractPhysicsOnlyKart(kartJson);
  return sha256Hex(canonicalStringify(phys));
}

/**
 * Extract physics-only fields from a `tracks.json` entry.
 */
export function extractPhysicsTrackManifest(entry) {
  if (!isPlainObject(entry)) {
    throw new TypeError("extractPhysicsTrackManifest requires a plain object");
  }
  const picked = pickFields(entry, TRACK_MANIFEST_PHYSICS_FIELDS);
  if (!picked) {
    throw new TypeError("extractPhysicsTrackManifest: no recognized track physics fields");
  }
  return canonicalizeValue(picked);
}

/**
 * Extract physics-only fields from a `track-start.json` record.
 */
export function extractPhysicsTrackStart(record) {
  if (!isPlainObject(record)) {
    throw new TypeError("extractPhysicsTrackStart requires a plain object");
  }
  const picked = pickFields(record, TRACK_START_PHYSICS_FIELDS);
  if (!picked) {
    throw new TypeError("extractPhysicsTrackStart: no recognized start pose fields");
  }
  return canonicalizeValue(picked);
}

/**
 * Extract physics-only fields from a `track-properties.json` record.
 */
export function extractPhysicsTrackProperties(record) {
  if (!isPlainObject(record)) {
    throw new TypeError("extractPhysicsTrackProperties requires a plain object");
  }
  const picked = pickFields(record, TRACK_PROPERTIES_PHYSICS_FIELDS);
  if (!picked) {
    throw new TypeError("extractPhysicsTrackProperties: no recognized track property fields");
  }
  return canonicalizeValue(picked);
}

/**
 * Extract physics-only mesh surface descriptors from a `track-surfaces.json` record.
 */
export function extractPhysicsTrackSurfaces(record) {
  if (!isPlainObject(record) || !Array.isArray(record.meshes)) {
    throw new TypeError("extractPhysicsTrackSurfaces requires { meshes: [...] }");
  }
  return canonicalizeValue({ meshes: record.meshes });
}

/**
 * Normalize and canonicalize a per-track `warp-config.json` record
 * (`{ inType, outType, outTime, outFovAdjust, outFovBase }`).
 */
export function extractPhysicsTrackWarpConfig(record) {
  if (!isPlainObject(record)) {
    throw new TypeError("extractPhysicsTrackWarpConfig requires a plain object");
  }
  const inType = typeof record.inType === "string" ? record.inType.trim() : "";
  const outType = typeof record.outType === "string" ? record.outType.trim() : "";
  const rawOutTime = Number(record.outTime);
  const outTime = Number.isFinite(rawOutTime) && rawOutTime > 0 ? Math.trunc(rawOutTime) : 0;
  const outFovAdjust =
    record.outFovAdjust === true ||
    (typeof record.outFovAdjust === "string" &&
      ["true", "1", "on"].includes(record.outFovAdjust.trim().toLowerCase()));
  const rawOutFovBase = Number(record.outFovBase);
  const outFovBase =
    Number.isFinite(rawOutFovBase) && rawOutFovBase > 0
      ? (Object.is(rawOutFovBase, -0) ? 0 : rawOutFovBase)
      : 0;
  return canonicalizeValue({
    inType,
    outType,
    outTime,
    outFovAdjust,
    outFovBase,
  });
}

/**
 * Strip file/archive provenance metadata from a course element graph
 * (`graph_<id>.json` / `rail-polyline.json.elementGraphs[id]`) so hashes depend
 * strictly on physics topology, paths, gates, and surface bindings.
 */
export function extractPhysicsTrackGraph(record) {
  if (!isPlainObject(record)) {
    throw new TypeError("extractPhysicsTrackGraph requires a plain object");
  }
  const out = {};
  for (const [key, val] of Object.entries(record)) {
    if (key === "source" || key === "surfaceSource" || key === "runtimeCorrection") {
      continue;
    }
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return canonicalizeValue(out);
}

function stripObsVisualNode(node) {
  if (!isPlainObject(node)) return node;
  const out = {};
  for (const [key, val] of Object.entries(node)) {
    if (
      key === "texture" ||
      key === "uv" ||
      key === "uvAnim" ||
      key === "mat" ||
      key === "alphaAnim" ||
      key === "billboardMode"
    ) {
      continue;
    }
    if (key === "children" && Array.isArray(val)) {
      out.children = val.map((child) => stripObsVisualNode(child));
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Strip render-only visual metadata (UV animations, material/blend tables,
 * backface flags, alpha animations, textures, billboards, geometry UVs) from
 * an obstacle/event payload (`obs_<id>.obsz`) so physics-only conversions match
 * full asset-pack obstacle archives bit-for-bit.
 */
export function extractPhysicsTrackObs(obsObj) {
  if (!isPlainObject(obsObj)) return obsObj;
  const out = {};
  for (const [key, val] of Object.entries(obsObj)) {
    if (
      key === "hasBackFace" ||
      key === "uvAnims" ||
      key === "matProps" ||
      key === "alphaAnims"
    ) {
      continue;
    }
    if (key === "geometries" && Array.isArray(val)) {
      out.geometries = val.map((geo) => {
        if (!isPlainObject(geo)) return geo;
        const g = {};
        for (const [gk, gv] of Object.entries(geo)) {
          if (gk === "uvs") continue;
          if (gv !== undefined) g[gk] = gv;
        }
        return g;
      });
    } else if ((key === "obstacles" || key === "events") && Array.isArray(val)) {
      out[key] = val.map((item) => {
        if (!isPlainObject(item)) return item;
        const copy = { ...item };
        if (isPlainObject(item.root)) {
          copy.root = stripObsVisualNode(item.root);
        }
        return copy;
      });
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return canonicalizeValue(out);
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  return null;
}

/**
 * Unwrap compressed track physics containers (`KTKZ` -> raw `KTRK` geometry,
 * `KOBS` -> canonicalized obstacle JSON UTF-8 bytes) so track physics hashes
 * depend strictly on canonical geometry and never on zlib compression level
 * or JSON key ordering.
 */
export function extractCanonicalTrackBinary(name, rawData) {
  const buf = toBuffer(rawData);
  if (!buf) {
    throw new TypeError(`extractCanonicalTrackBinary("${name}") expects binary buffer`);
  }
  if (
    name === "ktkz" &&
    buf.byteLength >= 8 &&
    buf[0] === 0x4b &&
    buf[1] === 0x54 &&
    buf[2] === 0x4b &&
    buf[3] === 0x5a
  ) {
    try {
      const expectedLen = buf.readUInt32LE(4);
      const inflated = zlib.inflateRawSync(buf.subarray(8));
      if (inflated.byteLength === expectedLen) {
        return inflated;
      }
    } catch {
      // Corrupted or non-deflate payload: domain-separate so it can never match valid decompressed KTRK
    }
    return Buffer.concat([Buffer.from("KTKZ_RAW_FALLBACK:", "ascii"), buf]);
  }
  if (
    name === "obs" &&
    buf.byteLength >= 5 &&
    buf[0] === 0x4b &&
    buf[1] === 0x4f &&
    buf[2] === 0x42 &&
    buf[3] === 0x53
  ) {
    try {
      const parsed = parseObsz(buf);
      return Buffer.from(canonicalStringify(extractPhysicsTrackObs(parsed)), "utf8");
    } catch {
      // Corrupted or non-KOBS payload: domain-separate so it can never match valid canonical KOBS
    }
    return Buffer.concat([Buffer.from("KOBS_RAW_FALLBACK:", "ascii"), buf]);
  }
  return buf;
}

function hashTrackComponent(name, value) {
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    if (name === "ktkz" || name === "obs") {
      return sha256Hex(extractCanonicalTrackBinary(name, value));
    }
    return sha256Hex(value);
  }
  if (typeof value === "string") {
    return sha256Hex(value);
  }
  if (isPlainObject(value) && typeof value.filePath === "string" && Object.keys(value).length === 1) {
    if (name === "ktkz" || name === "obs") {
      return sha256Hex(extractCanonicalTrackBinary(name, fs.readFileSync(value.filePath)));
    }
    return sha256File(value.filePath);
  }
  if (name === "manifest") {
    return sha256Hex(canonicalStringify(extractPhysicsTrackManifest(value)));
  }
  if (name === "startPose") {
    return sha256Hex(canonicalStringify(extractPhysicsTrackStart(value)));
  }
  if (name === "properties") {
    return sha256Hex(canonicalStringify(extractPhysicsTrackProperties(value)));
  }
  if (name === "surfaces") {
    return sha256Hex(canonicalStringify(extractPhysicsTrackSurfaces(value)));
  }
  if (name === "graph" || name === "railGraph") {
    return sha256Hex(canonicalStringify(extractPhysicsTrackGraph(value)));
  }
  if (typeof value === "object" && value !== null) {
    return sha256Hex(canonicalStringify(value));
  }
  throw new TypeError(`Unsupported track physics component "${name}"`);
}

/**
 * Compute detailed physics-only track hash and component scope.
 *
 * Accepts either:
 * - A structured map `{ ktkz?, graph?, obs?, manifest?, startPose?, properties?,
 *   surfaces?, railPolyline?, railGraph?, railSurfaces? }` (undefined/null entries
 *   are ignored), OR
 * - An array of `{ name, content }` pairs.
 *
 * Returns `{ sha256, hashScope, components }`.
 */
export function hashTrackPhysicsDetailed(trackFiles) {
  const entries = [];
  if (Array.isArray(trackFiles)) {
    for (const item of trackFiles) {
      if (!item || typeof item.name !== "string" || !item.name.trim()) {
        throw new TypeError("trackFiles array items must have non-empty string `name`");
      }
      if (item.content === undefined || item.content === null) continue;
      entries.push([item.name.trim(), item.content]);
    }
  } else if (isPlainObject(trackFiles)) {
    for (const [name, content] of Object.entries(trackFiles)) {
      if (content === undefined || content === null) continue;
      entries.push([name, content]);
    }
  } else {
    throw new TypeError("hashTrackPhysics requires a plain object or array of track physics components");
  }

  if (entries.length === 0) {
    throw new TypeError("hashTrackPhysics requires at least one non-empty track physics component");
  }

  entries.sort(([a], [b]) => compareAscii(a, b));
  const components = {};
  const hashScope = [];
  for (const [name, content] of entries) {
    if (Object.prototype.hasOwnProperty.call(components, name)) {
      throw new TypeError(`Duplicate track physics component "${name}"`);
    }
    components[name] = hashTrackComponent(name, content);
    hashScope.push(name);
  }

  const envelope = {
    schema: TRACK_PHYSICS_SCHEMA,
    components,
  };
  const sha256 = sha256Hex(canonicalStringify(envelope));
  return { sha256, hashScope, components };
}

/**
 * Compute the 64-char lowercase SHA-256 hex digest of a track's physics components.
 */
export function hashTrackPhysics(trackFiles) {
  return hashTrackPhysicsDetailed(trackFiles).sha256;
}
