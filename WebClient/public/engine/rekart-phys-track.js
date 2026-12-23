/*
 * REKART_PHYS modern core -- track manifest/sidecar writer and data loader (ABI 7,
 * dev-only).
 *
 * This module is representation/data logic only:
 *   - read `public/assets/tracks.json` (the `default` + `tracks` map) and
 *     select any entry (the 12 entries are the accepted playable set, not a
 *     hardcoded limit);
 *   - serialise the selected entry plus the optional `track-properties.json`,
 *     `track-surfaces.json` (v4: code/non-code/absent descriptor kinds plus
 *     the typed `eventKind`/`eventV` payload),
 *     `rail-surfaces.json` and RailGateBlob bytes into
 *     `TrackSidecarBlobV2` (TSB2), the versioned binary blob consumed by
 *     `WebClient/rekart_phys/src/track_scene.c`; `buildTrackRailBlob` is the single
 *     rail blob builder (v1 by default, v2 graph only under the caller's
 *     `railProxy` manual fallback);
 *   - parse that blob back for C/JS parity tests;
 *   - fetch the track assets and report typed 404/fetch/sidecar-version
 *     fallbacks.
 *
 * It contains NO physics, contact query, rail gate/clamp, surface or course
 * formula.  Surface strings use the existing single classification
 * `surfaceCodeFromName` in `rekart-phys-rules.js`; the numeric event payload is
 * produced once at build time by the sidecar Node helper (which imports the
 * single `parseSurfaceEvent` parser) and is copied verbatim into the sidecar.
 * The loader never re-parses the authored string.  Rail surface ids are copied
 * from `rail-surfaces.json`.  The module is imported by `app.js` only for the
 * dev-only rekart_phys track builder; it is not part of the legacy product
 * physics/render path.
 *
 * Wire format: the C header `rekart_phys/include/rekart_phys_track.h` is the contract; the
 * constants below mirror it.  All integers/floats are little-endian; offsets
 * are byte offsets from the blob start; no pointers are serialized.
 */
import {
  REKART_PHYS_SPECIAL_SURFACE,
  REKART_PHYS_SURFACE_CODE,
  specialSurfaceFromName,
  surfaceCodeFromName,
  surfaceEventPayloadValid,
} from "./rekart-phys-rules.js";
import {
  REKART_PHYS_RAIL_MAX_BLOB_BYTES,
  buildRailGateBlob,
  railTrackKey,
} from "./rekart-phys-rail-blob.js";

export const REKART_PHYS_TRACK_SCENE_SCHEMA = "rekart-phys-track-scene";
export const REKART_PHYS_TRACK_SIDECAR_VERSION = 2;
/* "TSB2" bytes 54 53 42 32 read as little-endian uint32.  Payload-only
 * v2: the course block is not emitted by this core, so the header stays
 * 192 bytes and the mesh record grows from 16 to 40 bytes for the typed
 * eventKind/eventV payload. */
export const REKART_PHYS_TRACK_SIDECAR_MAGIC = 0x32425354;
export const REKART_PHYS_TRACK_SIDECAR_HEADER_BYTES = 192;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_BYTES = 40;

export const REKART_PHYS_TRACK_SIDECAR_FLAG_PROPERTIES = 0x00000001;
export const REKART_PHYS_TRACK_SIDECAR_FLAG_RAIL = 0x00000002;
export const REKART_PHYS_TRACK_SIDECAR_FLAG_MESH_PROPERTIES = 0x00000004;
export const REKART_PHYS_TRACK_SIDECAR_FLAG_PLAYABLE = 0x00000008;
export const REKART_PHYS_TRACK_SIDECAR_FLAG_DEFAULT = 0x00000010;
/* COURSE bit.  This payload-only v2 has no course block; bit5 is
 * excluded from the known mask, so the unknown-flags check rejects it. */
export const REKART_PHYS_TRACK_SIDECAR_FLAG_COURSE = 0x00000020;
/* bit6 marks at least one non-zero typed event payload. */
export const REKART_PHYS_TRACK_SIDECAR_FLAG_SURFACE_EVENTS = 0x00000040;
export const REKART_PHYS_TRACK_SIDECAR_FLAG_KNOWN = 0x0000005f;
/* Header offset 60 is surface_event_record_count (was reserved0). */
export const REKART_PHYS_TRACK_SIDECAR_SURFACE_EVENT_COUNT_OFFSET = 60;

export const REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_COLLIDABLE_OVERRIDE = 0x00000001;
/* v3 descriptor extension.  The v3 flag bits are additive; v2 payload grows
 * the record to 40 bytes for the typed payload.  These additive
 * flag bits classify a property/road mesh whose authored surface is not a code
 * surface.  `descriptorKind` is "non-code" or "absent" for those meshes and
 * "code" when surfaceCode is 1..8.  A record with neither bit and surfaceCode
 * 0 is a rail-only/legacy record (no descriptor), not an absent surface. */
export const REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_DESCRIPTOR_NON_CODE = 0x00000002;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_DESCRIPTOR_ABSENT = 0x00000004;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_MOVABLE = 0x00000008;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_SPECIAL_SHIFT = 4;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_SPECIAL_MASK = 0x00000070;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_KNOWN = 0x0000007f;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_KIND_OFFSET = 16;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_FLAGS_OFFSET = 20;
export const REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_V_OFFSET = 24;
export const REKART_PHYS_TRACK_TRANSFORM_FLAG_MIRROR_X = 0x00000001;

export const REKART_PHYS_TRACK_LIMITS = Object.freeze({
  maxPayloadBytes: 16 * 1024 * 1024,
  maxMeshes: 4096,
  maxVertices: 524288,
  maxTriangles: 262144,
  maxKtkzBytes: 4 * 1024 * 1024,
  maxSidecarBytes: 1024 * 1024,
  maxMeshProperties: 1536,
  maxRailBytes: REKART_PHYS_RAIL_MAX_BLOB_BYTES,
  ktrkVersion: 2,
});

/* Shared with the C loader; 16/17 are JS data-loader-only. */
export const REKART_PHYS_TRACK_STATUS = Object.freeze({
  OK: 0,
  INVALID_ARGUMENT: 1,
  NO_DATA: 2,
  MAGIC: 3,
  CONTAINER: 4,
  VERSION: 5,
  TRUNCATED: 6,
  LIMIT: 7,
  INDEX: 8,
  DATA: 9,
  MANIFEST: 10,
  NOT_PLAYABLE: 11,
  SIDECAR_EMPTY: 12,
  SIDECAR_VERSION: 13,
  SIDECAR_INVALID: 14,
  INVALID_STATE: 15,
  NOT_FOUND: 16,
  FETCH: 17,
});

export const REKART_PHYS_TRACK_RAIL_SURFACE_IDS = Object.freeze({
  highSpeed: 1,
  kazamaspeed01: 2,
});

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUint32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function vector3(value, label) {
  if (!Array.isArray(value) || value.length !== 3 ||
      !value.every(isFiniteNumber)) {
    throw new TypeError(`${label} must be a 3-element finite array`);
  }
  return value;
}

function requireUint32(value, label) {
  if (!isUint32(value)) {
    throw new TypeError(`${label} must be a uint32`);
  }
  return value >>> 0;
}

function joinUrl(base, relative) {
  if (typeof relative !== "string" || relative.length === 0) {
    throw new TypeError("asset path must be a non-empty string");
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(relative) || relative.startsWith("/")) {
    return relative;
  }
  return `${String(base).replace(/\/?$/, "/")}${relative}`;
}

/**
 * Read and validate a `tracks.json` document.
 *
 * Returns `{ schema, defaultTrackId, mirrorX, tracks: Map<string, entry> }`.
 * Every entry is kept as data; no track id list is hardcoded.
 */
export function readTracksManifest(document) {
  if (!isPlainObject(document)) {
    throw new TypeError("tracks manifest must be an object");
  }
  if (typeof document.default !== "string" || document.default.length === 0) {
    throw new TypeError("tracks manifest default must be a non-empty string");
  }
  if (!isPlainObject(document.tracks)) {
    throw new TypeError("tracks manifest tracks must be an object");
  }
  if (typeof document.mirrorX !== "boolean") {
    throw new TypeError("tracks manifest mirrorX must be an explicit boolean");
  }
  const tracks = new Map();
  for (const [trackId, entry] of Object.entries(document.tracks)) {
    if (!isPlainObject(entry)) {
      throw new TypeError(`tracks[${trackId}] must be an object`);
    }
    if (typeof entry.ktkz !== "string" || entry.ktkz.length === 0) {
      throw new TypeError(`tracks[${trackId}].ktkz must be a non-empty string`);
    }
    if (typeof entry.mirrorX !== "boolean") {
      throw new TypeError(
        `tracks[${trackId}].mirrorX must be an explicit boolean`);
    }
    const meshCount = requireUint32(entry.meshCount, `${trackId}.meshCount`);
    const vertexCount = requireUint32(entry.vertexCount, `${trackId}.vertexCount`);
    const triangleCount = requireUint32(entry.triangleCount, `${trackId}.triangleCount`);
    const collidableMeshCount = requireUint32(
      entry.collidableMeshCount, `${trackId}.collidableMeshCount`);
    if (!isPlainObject(entry.bounds)) {
      throw new TypeError(`tracks[${trackId}].bounds must be an object`);
    }
    const bounds = {
      min: vector3(entry.bounds.min, `${trackId}.bounds.min`),
      max: vector3(entry.bounds.max, `${trackId}.bounds.max`),
    };
    const cMin = vector3(entry.cMin, `${trackId}.cMin`);
    const cMax = vector3(entry.cMax, `${trackId}.cMax`);
    if (!isFiniteNumber(entry.cGroundZ)) {
      throw new TypeError(`tracks[${trackId}].cGroundZ must be finite`);
    }
    tracks.set(trackId, {
      id: trackId,
      ktkz: entry.ktkz,
      textures: typeof entry.textures === "string" ? entry.textures : null,
      archive: typeof entry.archive === "string" ? entry.archive : null,
      meshCount,
      vertexCount,
      triangleCount,
      collidableMeshCount,
      bounds,
      cMin,
      cMax,
      cGroundZ: entry.cGroundZ,
      mirrorX: entry.mirrorX,
      legacyCourse: entry.legacyCourse !== false,
    });
  }
  return {
    schema: REKART_PHYS_TRACK_SCENE_SCHEMA,
    defaultTrackId: document.default,
    mirrorX: document.mirrorX,
    tracks,
  };
}

/** Select `trackId` or the manifest default.  Returns null when absent. */
export function findTrackEntry(manifest, trackId = null) {
  const id = trackId === null || trackId === undefined
    ? manifest.defaultTrackId
    : String(trackId);
  const entry = manifest.tracks.get(id);
  return entry ? { id, entry } : null;
}

export function selectTrackEntry(manifest, trackId = null) {
  const selected = findTrackEntry(manifest, trackId);
  if (!selected) {
    throw new RangeError(`track ${String(trackId)} is not in tracks.json`);
  }
  return selected;
}

function trackTransform(entry) {
  /* The reference transform uses float32 spec values and float32 arithmetic
   * (kart_track_scene_world_vertex): center = (float min + float max) * 0.5f.
   * Reproduce that ordering so the C world point is not shifted by a
   * double-rounding difference. */
  return {
    centerX: Math.fround(
      (Math.fround(entry.cMin[0]) + Math.fround(entry.cMax[0])) * 0.5),
    centerY: Math.fround(
      (Math.fround(entry.cMin[1]) + Math.fround(entry.cMax[1])) * 0.5),
    groundZ: Math.fround(entry.cGroundZ),
    mirrorX: entry.mirrorX,
  };
}

/** The data transform used by the C world-point query (also used by callers
 * that build the rail blob in world space). */
export function trackSceneTransform(entry) {
  return trackTransform(entry);
}

/**
 * The single RailGateBlob builder shared by the product boot
 * (`app.js`) and the engine loader below.  `railDoc` is the parsed
 * `rail-polyline.json`; `graph` is its v8/v9 `elementGraphs[trackId]` record.
 * `graphMode` defaults to `"official"` (v3 target-gate or v4 edge-gate sweep); `"proxy"` is only the
 * explicit `railProxy=1` manual fallback; `"none"` builds the v1 blob.  The
 * caller owns the mode decision; this module never reads a URL, storage or a
 * global.  Returns `Uint8Array|null` (null when the track has no v6 rail
 * entries, i.e. no blob is built).
 */
export function buildTrackRailBlob({
  trackId,
  railDoc = null,
  transform = null,
  meshIndexByName = null,
  graph = null,
  graphMode = "official",
  closeLoop = false,
} = {}) {
  if (!railDoc || !isPlainObject(railDoc.tracks)) return null;
  const entries = isPlainObject(railDoc.tracks[trackId])
    ? railDoc.tracks[trackId] : null;
  const graphPresent = !!graph && Array.isArray(graph.elements) &&
    graph.elements.length > 0;
  /* A course graph does not require a rail element: non-rail tracks carry a
   * zero-entry rail table with the graph section only.  Without a graph and
   * without rail entries there is nothing to load. */
  if ((!entries || Object.keys(entries).length === 0) && !graphPresent) {
    return null;
  }
  let blobGraph = graph === undefined ? null : graph;
  if (graphMode === "proxy" && isPlainObject(blobGraph)) {
    const stripped = { ...blobGraph };
    for (const k of Object.keys(stripped)) {
      if (k.startsWith("runtime")) delete stripped[k];
    }
    if (Array.isArray(stripped.elements)) {
      stripped.elements = stripped.elements.map((el) => {
        if (!isPlainObject(el)) return el;
        const copy = { ...el };
        for (const k of Object.keys(copy)) {
          if (k.startsWith("runtime")) delete copy[k];
        }
        return copy;
      });
    }
    blobGraph = stripped;
  }
  const built = buildRailGateBlob({
    trackId,
    entries: entries || {},
    transform,
    meshIndexByName,
    graph: blobGraph,
    graphMode,
    closeLoop,
  });
  /* Carry the sidecar graph record on the returned bytes as
   * non-enumerable metadata so the existing app -> backend `railBlobBytes`
   * handoff can expose the per-element `surfaceBinding` without adding a
   * second blob field or changing the wire.  The bytes stay a plain
   * Uint8Array (deepEqual/serialization see only the elements). */
  try {
    Object.defineProperty(built.bytes, "railGraph", {
      value: graph === undefined ? null : graph,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  } catch {
    /* A non-extensible/typed-array wrapper simply omits the side metadata. */
  }
  return built.bytes;
}

function normaliseEventPayload(record, index, surfaceCode) {
  let eventKind = record.eventKind;
  if (eventKind === undefined || eventKind === null) {
    eventKind = 0;
  }
  if (!Number.isInteger(eventKind) || eventKind < 0 || eventKind > 7) {
    throw new RangeError(
      `meshProperties[${index}].eventKind must be 0..7`);
  }
  let eventV = record.eventV;
  if (eventV === undefined || eventV === null) {
    eventV = [0, 0, 0, 0];
  }
  if (!Array.isArray(eventV) || eventV.length !== 4 ||
      !eventV.every(isFiniteNumber)) {
    throw new TypeError(
      `meshProperties[${index}].eventV must be a 4-element finite array`);
  }
  if (!surfaceEventPayloadValid(eventKind, eventV, surfaceCode)) {
    throw new RangeError(
      `meshProperties[${index}] eventKind ${eventKind} / eventV ` +
      `[${eventV}] is not valid for surface code ${surfaceCode}`);
  }
  return { eventKind, eventV: eventV.slice() };
}

function normaliseMeshProperties(records, meshCount) {
  if (records === null || records === undefined) {
    return [];
  }
  if (!Array.isArray(records)) {
    throw new TypeError("meshProperties must be an array");
  }
  if (records.length > REKART_PHYS_TRACK_LIMITS.maxMeshProperties) {
    throw new RangeError(
      `meshProperties ${records.length} > ${REKART_PHYS_TRACK_LIMITS.maxMeshProperties}`);
  }
  const seen = new Set();
  const normalised = [];
  for (const record of records) {
    if (!isPlainObject(record)) {
      throw new TypeError("meshProperties entries must be objects");
    }
    const index = requireUint32(record.index, "meshProperties.index");
    if (index >= meshCount) {
      throw new RangeError(`meshProperties.index ${index} >= meshCount ${meshCount}`);
    }
    if (seen.has(index)) {
      throw new RangeError(`duplicate meshProperties.index ${index}`);
    }
    seen.add(index);
    let surfaceCode = record.surfaceCode;
    if ((surfaceCode === undefined || surfaceCode === null) &&
        record.surface !== undefined) {
      surfaceCode = surfaceCodeFromName(record.surface);
    }
    if (surfaceCode === undefined || surfaceCode === null) {
      surfaceCode = 0;
    }
    if (!Number.isInteger(surfaceCode) ||
        surfaceCode < 0 ||
        surfaceCode > REKART_PHYS_SURFACE_CODE.HW) {
      throw new RangeError(
        `meshProperties[${index}].surfaceCode must be 0..${REKART_PHYS_SURFACE_CODE.HW}`);
    }
    let descriptorKind = record.descriptorKind;
    if (descriptorKind !== undefined && descriptorKind !== null &&
        descriptorKind !== "code" && descriptorKind !== "non-code" &&
        descriptorKind !== "absent") {
      throw new RangeError(
        `meshProperties[${index}].descriptorKind must be code/non-code/absent`);
    }
    if (descriptorKind === "code" && surfaceCode === 0) {
      throw new RangeError(
        `meshProperties[${index}].descriptorKind code needs a surface code`);
    }
    if ((descriptorKind === "non-code" || descriptorKind === "absent") &&
        surfaceCode !== 0) {
      throw new RangeError(
        `meshProperties[${index}].descriptorKind ${descriptorKind} must not ` +
        "carry a surface code");
    }
    if (descriptorKind === "absent" &&
        record.surface !== undefined && record.surface !== null) {
      throw new RangeError(
        `meshProperties[${index}].descriptorKind absent must not carry a ` +
        "surface string");
    }
    let specialSurface = record.specialSurface;
    if (specialSurface === undefined || specialSurface === null) {
      specialSurface = (descriptorKind === "non-code" && record.surface !== undefined)
        ? specialSurfaceFromName(record.surface)
        : REKART_PHYS_SPECIAL_SURFACE.NONE;
    }
    if (!Number.isInteger(specialSurface) ||
        specialSurface < 0 ||
        specialSurface > REKART_PHYS_SPECIAL_SURFACE.RETIRE) {
      throw new RangeError(
        `meshProperties[${index}].specialSurface must be 0..${REKART_PHYS_SPECIAL_SURFACE.RETIRE}`);
    }
    if (specialSurface !== REKART_PHYS_SPECIAL_SURFACE.NONE &&
        (descriptorKind !== "non-code" || surfaceCode !== 0)) {
      throw new RangeError(
        `meshProperties[${index}].specialSurface requires non-code descriptor without surfaceCode`);
    }
    let railSurfaceId = record.railSurfaceId;
    if (railSurfaceId === undefined && record.railSurface !== undefined) {
      railSurfaceId = REKART_PHYS_TRACK_RAIL_SURFACE_IDS[record.railSurface];
      if (railSurfaceId === undefined) {
        throw new RangeError(
          `unknown rail surface ${String(record.railSurface)}`);
      }
    }
    if (railSurfaceId === undefined) {
      railSurfaceId = 0;
    }
    if (!Number.isInteger(railSurfaceId) || railSurfaceId < 0 ||
        railSurfaceId > 2) {
      throw new RangeError(
        `meshProperties[${index}].railSurfaceId must be 0..2`);
    }
    const event = normaliseEventPayload(record, index, surfaceCode);
    normalised.push({
      index,
      surfaceCode,
      railSurfaceId,
      collidableOverride: record.collidableOverride === true,
      descriptorKind: descriptorKind === undefined ? null : descriptorKind,
      movable: record.movable === true,
      specialSurface,
      eventKind: event.eventKind,
      eventV: event.eventV,
    });
  }
  normalised.sort((a, b) => a.index - b.index);
  return normalised;
}

function normaliseProperties(properties) {
  if (properties === null || properties === undefined) {
    return null;
  }
  if (!isPlainObject(properties)) {
    throw new TypeError("properties must be an object");
  }
  let lapSource = 0;
  if (properties.lapSource === "default") lapSource = 1;
  else if (properties.lapSource === "authored") lapSource = 2;
  else if (Number.isInteger(properties.lapSource) &&
           properties.lapSource >= 1 && properties.lapSource <= 2) {
    lapSource = properties.lapSource;
  } else {
    throw new TypeError("properties.lapSource must be default/authored/1/2");
  }
  return {
    lapCount: requireUint32(properties.lapCount, "properties.lapCount"),
    lapSource,
    courseMarkers: requireUint32(
      properties.courseMarkers ?? 0, "properties.courseMarkers"),
    courseReverseMarkers: requireUint32(
      properties.courseReverseMarkers ?? 0, "properties.courseReverseMarkers"),
    checkpointMarkers: requireUint32(
      properties.checkPointMarkers ?? 0, "properties.checkPointMarkers"),
    courseGates: properties.courseGates === true,
  };
}

/**
 * Build a canonical TrackSidecarBlobV2.
 *
 * `entry` is a normalised entry from `readTracksManifest`; `properties` is the
 * per-track `track-properties.json` record; `railBlob` is a RailGateBlobV1
 * Uint8Array (may be omitted); `meshProperties` merges track-surface and
 * rail-surface records by mesh index.  Returns `{ bytes, stats, trackKey }`.
 */
export function buildTrackSidecar({
  trackId = "",
  entry,
  properties = null,
  railBlob = null,
  meshProperties = null,
  playable = true,
  isDefault = false,
  transform: customTransform = null,
} = {}) {
  if (!isPlainObject(entry)) {
    throw new TypeError("buildTrackSidecar: entry must be an object");
  }
  const id = String(trackId == null ? "" : trackId);
  const idBytes = new TextEncoder().encode(id);
  if (idBytes.length === 0 || idBytes.length > 63) {
    throw new RangeError("buildTrackSidecar: trackId must be 1..63 UTF-8 bytes");
  }
  const meshCount = requireUint32(entry.meshCount, "entry.meshCount");
  const vertexCount = requireUint32(entry.vertexCount, "entry.vertexCount");
  const triangleCount = requireUint32(entry.triangleCount, "entry.triangleCount");
  const collidableMeshCount = requireUint32(
    entry.collidableMeshCount, "entry.collidableMeshCount");
  if (!isPlainObject(entry.bounds)) {
    throw new TypeError("buildTrackSidecar: entry.bounds is required");
  }
  if (typeof entry.mirrorX !== "boolean") {
    throw new TypeError(
      "buildTrackSidecar: entry.mirrorX must be an explicit boolean");
  }
  const bounds = {
    min: vector3(entry.bounds.min, "entry.bounds.min"),
    max: vector3(entry.bounds.max, "entry.bounds.max"),
  };
  const transform = customTransform && isPlainObject(customTransform)
    ? {
        centerX: Math.fround(Number(customTransform.centerX) || 0),
        centerY: Math.fround(Number(customTransform.centerY) || 0),
        groundZ: Math.fround(Number(customTransform.groundZ) || 0),
        mirrorX: Boolean(customTransform.mirrorX),
      }
    : trackTransform(entry);
  const props = normaliseProperties(properties);
  const meshRecords = normaliseMeshProperties(meshProperties, meshCount);

  let railBytes = null;
  if (railBlob !== null && railBlob !== undefined) {
    if (!(railBlob instanceof Uint8Array)) {
      throw new TypeError("buildTrackSidecar: railBlob must be a Uint8Array");
    }
    if (railBlob.length === 0) {
      throw new RangeError("buildTrackSidecar: railBlob must not be empty");
    }
    if (railBlob.length > REKART_PHYS_TRACK_LIMITS.maxRailBytes) {
      throw new RangeError(
        `railBlob ${railBlob.length} > ${REKART_PHYS_TRACK_LIMITS.maxRailBytes}`);
    }
    railBytes = railBlob;
  }

  const meshPropertyBytes = meshRecords.length *
    REKART_PHYS_TRACK_SIDECAR_RECORD_BYTES;
  const railOffset = REKART_PHYS_TRACK_SIDECAR_HEADER_BYTES + meshPropertyBytes;
  const totalBytes = railOffset + (railBytes ? railBytes.length : 0);
  if (totalBytes > REKART_PHYS_TRACK_LIMITS.maxSidecarBytes) {
    throw new RangeError(
      `sidecar ${totalBytes} > ${REKART_PHYS_TRACK_LIMITS.maxSidecarBytes}`);
  }
  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  const surfaceEventRecordCount = meshRecords.filter(
    (record) => record.eventKind !== 0).length;
  let flags = 0;
  if (props) flags |= REKART_PHYS_TRACK_SIDECAR_FLAG_PROPERTIES;
  if (railBytes) flags |= REKART_PHYS_TRACK_SIDECAR_FLAG_RAIL;
  if (meshRecords.length > 0) flags |= REKART_PHYS_TRACK_SIDECAR_FLAG_MESH_PROPERTIES;
  if (playable) flags |= REKART_PHYS_TRACK_SIDECAR_FLAG_PLAYABLE;
  if (isDefault) flags |= REKART_PHYS_TRACK_SIDECAR_FLAG_DEFAULT;
  if (surfaceEventRecordCount > 0) {
    flags |= REKART_PHYS_TRACK_SIDECAR_FLAG_SURFACE_EVENTS;
  }

  view.setUint32(0, REKART_PHYS_TRACK_SIDECAR_MAGIC, true);
  view.setUint32(4, REKART_PHYS_TRACK_SIDECAR_VERSION, true);
  view.setUint32(8, REKART_PHYS_TRACK_SIDECAR_HEADER_BYTES, true);
  view.setUint32(12, totalBytes, true);
  view.setUint32(16, flags, true);
  view.setUint32(20, props ? props.lapCount : 0, true);
  view.setUint32(24, props ? props.lapSource : 0, true);
  view.setUint32(28, props ? props.courseMarkers : 0, true);
  view.setUint32(32, props ? props.courseReverseMarkers : 0, true);
  view.setUint32(36, props ? props.checkpointMarkers : 0, true);
  view.setUint32(40, props && props.courseGates ? 1 : 0, true);
  view.setUint32(44, meshRecords.length, true);
  view.setUint32(48, railBytes ? railOffset : 0, true);
  view.setUint32(52, railBytes ? railBytes.length : 0, true);
  view.setUint32(56, railTrackKey(id), true);
  view.setUint32(60, surfaceEventRecordCount, true);
  bytes.set(idBytes, 64);
  view.setFloat32(128, transform.centerX, true);
  view.setFloat32(132, transform.centerY, true);
  view.setFloat32(136, transform.groundZ, true);
  view.setUint32(140, transform.mirrorX
    ? REKART_PHYS_TRACK_TRANSFORM_FLAG_MIRROR_X : 0, true);
  for (let i = 0; i < 3; i++) {
    view.setFloat32(144 + i * 4, bounds.min[i], true);
    view.setFloat32(156 + i * 4, bounds.max[i], true);
  }
  view.setUint32(168, meshCount, true);
  view.setUint32(172, vertexCount, true);
  view.setUint32(176, triangleCount, true);
  view.setUint32(180, collidableMeshCount, true);
  view.setUint32(184, 0, true);
  view.setUint32(188, 0, true);

  meshRecords.forEach((record, ordinal) => {
    const offset = REKART_PHYS_TRACK_SIDECAR_HEADER_BYTES +
      ordinal * REKART_PHYS_TRACK_SIDECAR_RECORD_BYTES;
    let recordFlags = record.collidableOverride
      ? REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_COLLIDABLE_OVERRIDE : 0;
    if (record.descriptorKind === "non-code") {
      recordFlags |= REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_DESCRIPTOR_NON_CODE;
    } else if (record.descriptorKind === "absent") {
      recordFlags |= REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_DESCRIPTOR_ABSENT;
    }
    if (record.movable) {
      recordFlags |= REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_MOVABLE;
    }
    if (record.specialSurface) {
      recordFlags |=
        (record.specialSurface << REKART_PHYS_TRACK_SIDECAR_RECORD_SPECIAL_SHIFT);
    }
    view.setUint32(offset, record.index, true);
    view.setUint32(offset + 4, record.surfaceCode, true);
    view.setUint32(offset + 8, record.railSurfaceId, true);
    view.setUint32(offset + 12, recordFlags, true);
    view.setUint32(
      offset + REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_KIND_OFFSET,
      record.eventKind, true);
    view.setUint32(
      offset + REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_FLAGS_OFFSET, 0, true);
    for (let i = 0; i < 4; i++) {
      view.setFloat32(
        offset + REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_V_OFFSET + i * 4,
        record.eventV[i], true);
    }
  });
  if (railBytes) {
    bytes.set(railBytes, railOffset);
  }

  return {
    bytes,
    trackKey: railTrackKey(id),
    stats: {
      totalBytes,
      flags,
      trackId: id,
      meshPropertyCount: meshRecords.length,
      descriptorKindCounts: meshRecords.reduce((counts, record) => {
        const kind = record.descriptorKind === null ? "none" : record.descriptorKind;
        counts[kind] = (counts[kind] || 0) + 1;
        return counts;
      }, {}),
      surfaceEventRecordCount,
      eventKindCounts: meshRecords.reduce((counts, record) => {
        const key = String(record.eventKind);
        counts[key] = (counts[key] || 0) + 1;
        return counts;
      }, {}),
      railBytes: railBytes ? railBytes.length : 0,
      lapCount: props ? props.lapCount : 0,
      lapSource: props ? props.lapSource : 0,
      courseMarkers: props ? props.courseMarkers : 0,
      courseReverseMarkers: props ? props.courseReverseMarkers : 0,
      checkpointMarkers: props ? props.checkpointMarkers : 0,
      courseGates: props ? props.courseGates : false,
    },
    meshProperties: meshRecords,
    transform,
  };
}

/** Parse a TrackSidecarBlobV2 for C/JS parity and tests. */
export function parseTrackSidecar(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("parseTrackSidecar: bytes must be a Uint8Array");
  }
  if (bytes.length < REKART_PHYS_TRACK_SIDECAR_HEADER_BYTES) {
    throw new RangeError("parseTrackSidecar: truncated header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const headerBytes = view.getUint32(8, true);
  const totalBytes = view.getUint32(12, true);
  if (magic !== REKART_PHYS_TRACK_SIDECAR_MAGIC) {
    throw new Error("parseTrackSidecar: bad magic");
  }
  if (version !== REKART_PHYS_TRACK_SIDECAR_VERSION) {
    throw new Error(`parseTrackSidecar: version ${version}`);
  }
  if (headerBytes !== REKART_PHYS_TRACK_SIDECAR_HEADER_BYTES ||
      totalBytes !== bytes.length) {
    throw new Error("parseTrackSidecar: header/length mismatch");
  }
  const flags = view.getUint32(16, true);
  if ((flags & ~REKART_PHYS_TRACK_SIDECAR_FLAG_KNOWN) !== 0) {
    throw new RangeError(
      `parseTrackSidecar: unknown header flags 0x${flags.toString(16)}`);
  }
  const meshPropertyCount = view.getUint32(44, true);
  const railOffset = view.getUint32(48, true);
  const railBytes = view.getUint32(52, true);
  const surfaceEventRecordCount = view.getUint32(
    REKART_PHYS_TRACK_SIDECAR_SURFACE_EVENT_COUNT_OFFSET, true);
  if (surfaceEventRecordCount > meshPropertyCount) {
    throw new RangeError(
      "parseTrackSidecar: surface event count exceeds mesh record count");
  }
  let idEnd = 64;
  while (idEnd < 128 && bytes[idEnd] !== 0) idEnd++;
  const trackId = new TextDecoder().decode(bytes.subarray(64, idEnd));
  const meshProperties = [];
  let eventCount = 0;
  for (let i = 0; i < meshPropertyCount; i++) {
    const offset = REKART_PHYS_TRACK_SIDECAR_HEADER_BYTES +
      i * REKART_PHYS_TRACK_SIDECAR_RECORD_BYTES;
    const recordFlags = view.getUint32(offset + 12, true);
    const surfaceCode = view.getUint32(offset + 4, true);
    if (surfaceCode > REKART_PHYS_SURFACE_CODE.HW) {
      throw new RangeError(
        `sidecar record ${i} has unknown surfaceCode ${surfaceCode}`);
    }
    if ((recordFlags & ~REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_KNOWN) !== 0) {
      throw new RangeError(
        `sidecar record ${i} has unknown flags 0x${recordFlags.toString(16)}`);
    }
    const nonCodeBit =
      (recordFlags & REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_DESCRIPTOR_NON_CODE) !== 0;
    const absentBit =
      (recordFlags & REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_DESCRIPTOR_ABSENT) !== 0;
    if (nonCodeBit && absentBit) {
      throw new RangeError(
        `sidecar record ${i} sets both descriptor flags`);
    }
    if (surfaceCode !== 0 && (nonCodeBit || absentBit)) {
      throw new RangeError(
        `sidecar record ${i} has a surface code and a descriptor flag`);
    }
    let descriptorKind = null;
    if (surfaceCode !== 0) {
      descriptorKind = "code";
    } else if (nonCodeBit) {
      descriptorKind = "non-code";
    } else if (absentBit) {
      descriptorKind = "absent";
    }
    const specialSurface =
      (recordFlags & REKART_PHYS_TRACK_SIDECAR_RECORD_SPECIAL_MASK) >>>
      REKART_PHYS_TRACK_SIDECAR_RECORD_SPECIAL_SHIFT;
    if (specialSurface > REKART_PHYS_SPECIAL_SURFACE.RETIRE) {
      throw new RangeError(
        `sidecar record ${i} has invalid specialSurface ${specialSurface}`);
    }
    if (specialSurface !== REKART_PHYS_SPECIAL_SURFACE.NONE &&
        (descriptorKind !== "non-code" || surfaceCode !== 0)) {
      throw new RangeError(
        `sidecar record ${i} specialSurface requires non-code descriptor`);
    }
    const eventKind = view.getUint32(
      offset + REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_KIND_OFFSET, true);
    const eventFlags = view.getUint32(
      offset + REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_FLAGS_OFFSET, true);
    if (eventFlags !== 0) {
      throw new RangeError(
        `sidecar record ${i} has non-zero event flags 0x${eventFlags.toString(16)}`);
    }
    if (!Number.isInteger(eventKind) || eventKind < 0 || eventKind > 7) {
      throw new RangeError(`sidecar record ${i} event kind ${eventKind}`);
    }
    const eventV = [];
    for (let axis = 0; axis < 4; axis++) {
      const value = view.getFloat32(
        offset + REKART_PHYS_TRACK_SIDECAR_RECORD_EVENT_V_OFFSET + axis * 4,
        true);
      if (!Number.isFinite(value)) {
        throw new RangeError(`sidecar record ${i} non-finite eventV`);
      }
      eventV.push(value);
    }
    if (!surfaceEventPayloadValid(eventKind, eventV, surfaceCode)) {
      throw new RangeError(
        `sidecar record ${i} event kind ${eventKind} / ` +
        `code ${surfaceCode} is inconsistent`);
    }
    if (eventKind !== 0) eventCount += 1;
    meshProperties.push({
      index: view.getUint32(offset, true),
      surfaceCode,
      railSurfaceId: view.getUint32(offset + 8, true),
      collidableOverride:
        (recordFlags & REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_COLLIDABLE_OVERRIDE) !== 0,
      descriptorKind,
      movable: (recordFlags & REKART_PHYS_TRACK_SIDECAR_RECORD_FLAG_MOVABLE) !== 0,
      specialSurface,
      eventKind,
      eventV,
    });
  }
  if (eventCount !== surfaceEventRecordCount) {
    throw new RangeError(
      "parseTrackSidecar: surface event count does not match the records");
  }
  const surfaceEventsFlag =
    (flags & REKART_PHYS_TRACK_SIDECAR_FLAG_SURFACE_EVENTS) !== 0;
  if (surfaceEventsFlag !== (surfaceEventRecordCount > 0)) {
    throw new RangeError(
      "parseTrackSidecar: surface event flag/count mismatch");
  }
  return {
    version,
    flags,
    trackId,
    trackKey: view.getUint32(56, true),
    playable: (flags & REKART_PHYS_TRACK_SIDECAR_FLAG_PLAYABLE) !== 0,
    isDefault: (flags & REKART_PHYS_TRACK_SIDECAR_FLAG_DEFAULT) !== 0,
    lapCount: view.getUint32(20, true),
    lapSource: view.getUint32(24, true),
    courseMarkers: view.getUint32(28, true),
    courseReverseMarkers: view.getUint32(32, true),
    checkpointMarkers: view.getUint32(36, true),
    courseGates: view.getUint32(40, true) !== 0,
    meshPropertyCount,
    surfaceEventRecordCount,
    meshProperties,
    railBytes,
    rail: railBytes > 0
      ? bytes.slice(railOffset, railOffset + railBytes)
      : null,
    transform: {
      centerX: view.getFloat32(128, true),
      centerY: view.getFloat32(132, true),
      groundZ: view.getFloat32(136, true),
      mirrorX:
        (view.getUint32(140, true) & REKART_PHYS_TRACK_TRANSFORM_FLAG_MIRROR_X) !== 0,
    },
    expected: {
      min: [
        view.getFloat32(144, true),
        view.getFloat32(148, true),
        view.getFloat32(152, true),
      ],
      max: [
        view.getFloat32(156, true),
        view.getFloat32(160, true),
        view.getFloat32(164, true),
      ],
      meshCount: view.getUint32(168, true),
      vertexCount: view.getUint32(172, true),
      triangleCount: view.getUint32(176, true),
      collidableMeshCount: view.getUint32(180, true),
    },
  };
}

function lookupMeshIndex(source, name) {
  if (source instanceof Map) {
    return source.has(name) ? source.get(name) : undefined;
  }
  if (typeof source === "function") {
    return source(name);
  }
  if (isPlainObject(source) &&
      Object.prototype.hasOwnProperty.call(source, name)) {
    return source[name];
  }
  return undefined;
}

/**
 * Fetch the manifest, one track's KTKZ and the optional sidecars; build the
 * serialised TrackSidecarBlobV2.  Required 404/empty/fetch failures return a
 * typed `status` (`NOT_FOUND`/`NO_DATA`/`FETCH`).  Missing/empty/unknown
 * optional sidecars are reported in `warnings` and simply omitted (fallback),
 * never replaced by a guessed default.  `track-surfaces.json` v4 supplies the
 * pre-parsed typed `eventKind`/`eventV` payload; this loader copies it and
 * never re-parses the authored surface string.
 *
 * `meshIndexByName` (Map/object/function) maps KTRK mesh names to indices for
 * `rail-surfaces.json`; when absent, rail surface records are skipped with an
 * explicit warning.  A caller can obtain the map from the C loader's
 * `rekart_phys_track_mesh_name_ptr` after `rekart_phys_track_load_ktkz`.
 */
export async function loadTrackScene({
  trackId = null,
  baseUrl = "assets/",
  fetchImpl = globalThis.fetch,
  manifestUrl = "tracks.json",
  propertiesUrl = "track-properties.json",
  railUrl = "rail-polyline.json",
  surfacesUrl = "track-surfaces.json",
  railSurfacesUrl = "rail-surfaces.json",
  meshIndexByName = null,
  playable = true,
  /* The product default loads the v8 gate graph.  Only an
   * explicit caller `railProxy=1` uses the old v2 nearest/stay proxy.  A
   * graph-invalid v8 record falls back to the v1/no-graph state 0, never the
   * proxy. */
  railProxy = false,
} = {}) {
  if (typeof fetchImpl !== "function") {
    return { status: REKART_PHYS_TRACK_STATUS.FETCH, error: "no fetch implementation" };
  }
  const warnings = [];

  const fetchJson = async (url, label) => {
    let response;
    try {
      response = await fetchImpl(url);
    } catch (error) {
      return { status: REKART_PHYS_TRACK_STATUS.FETCH, error, url, label };
    }
    if (!response || !response.ok) {
      const httpStatus = response ? response.status : 0;
      return {
        status: httpStatus === 404 || httpStatus === 410
          ? REKART_PHYS_TRACK_STATUS.NOT_FOUND
          : REKART_PHYS_TRACK_STATUS.FETCH,
        httpStatus,
        url,
        label,
      };
    }
    try {
      const text = await response.text();
      if (typeof text !== "string" || text.trim().length === 0) {
        return { status: REKART_PHYS_TRACK_STATUS.NO_DATA, url, label };
      }
      return { status: REKART_PHYS_TRACK_STATUS.OK, json: JSON.parse(text), url, label };
    } catch (error) {
      return { status: REKART_PHYS_TRACK_STATUS.FETCH, error, url, label };
    }
  };

  const manifestUrlFull = joinUrl(baseUrl, manifestUrl);
  const manifestResult = await fetchJson(manifestUrlFull, "tracks.json");
  if (manifestResult.status !== REKART_PHYS_TRACK_STATUS.OK) {
    return {
      status: manifestResult.status === REKART_PHYS_TRACK_STATUS.NO_DATA
        ? REKART_PHYS_TRACK_STATUS.NOT_FOUND
        : manifestResult.status,
      error: manifestResult.error,
      url: manifestUrlFull,
      warnings,
    };
  }
  let manifest;
  try {
    manifest = readTracksManifest(manifestResult.json);
  } catch (error) {
    return {
      status: REKART_PHYS_TRACK_STATUS.MANIFEST,
      error,
      url: manifestUrlFull,
      warnings,
    };
  }
  const selected = findTrackEntry(manifest, trackId);
  if (!selected) {
    return {
      status: REKART_PHYS_TRACK_STATUS.NOT_FOUND,
      error: `track ${String(trackId)} is not in ${manifestUrlFull}`,
      url: manifestUrlFull,
      warnings,
    };
  }
  const { id, entry } = selected;

  let response;
  const ktkzUrl = joinUrl(baseUrl, entry.ktkz);
  try {
    response = await fetchImpl(ktkzUrl);
  } catch (error) {
    return {
      status: REKART_PHYS_TRACK_STATUS.FETCH,
      error,
      url: ktkzUrl,
      warnings,
    };
  }
  if (!response || !response.ok) {
    const httpStatus = response ? response.status : 0;
    return {
      status: httpStatus === 404 || httpStatus === 410
        ? REKART_PHYS_TRACK_STATUS.NOT_FOUND
        : REKART_PHYS_TRACK_STATUS.FETCH,
      httpStatus,
      url: ktkzUrl,
      warnings,
    };
  }
  let ktkz;
  try {
    ktkz = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return { status: REKART_PHYS_TRACK_STATUS.FETCH, error, url: ktkzUrl, warnings };
  }
  if (ktkz.length === 0) {
    return { status: REKART_PHYS_TRACK_STATUS.NO_DATA, url: ktkzUrl, warnings };
  }

  const optionalJson = async (relative, expectedVersion, label) => {
    const result = await fetchJson(joinUrl(baseUrl, relative), label);
    if (result.status === REKART_PHYS_TRACK_STATUS.NOT_FOUND) {
      warnings.push({ code: "missing", label, url: result.url });
      return null;
    }
    if (result.status === REKART_PHYS_TRACK_STATUS.NO_DATA) {
      warnings.push({ code: "empty", label, url: result.url });
      return null;
    }
    if (result.status !== REKART_PHYS_TRACK_STATUS.OK) {
      warnings.push({
        code: "fetch-failed",
        label,
        url: result.url,
        error: result.error ? String(result.error.message || result.error) : null,
      });
      return null;
    }
    if (result.json === null || typeof result.json !== "object" ||
        result.json.version !== expectedVersion) {
      warnings.push({
        code: "version",
        label,
        url: result.url,
        expected: expectedVersion,
        actual: result.json && result.json.version,
      });
      return null;
    }
    return result.json;
  };

  const propertiesDoc = await optionalJson(propertiesUrl, 1, "track-properties");
  const railDoc = await optionalJson(railUrl, 8, "rail-polyline");
  const surfacesDoc = await optionalJson(surfacesUrl, 4, "track-surfaces");
  const railSurfacesDoc = await optionalJson(
    railSurfacesUrl, 1, "rail-surfaces");

  let properties = null;
  if (propertiesDoc && propertiesDoc.tracks &&
      propertiesDoc.tracks[id]) {
    properties = propertiesDoc.tracks[id];
  } else if (propertiesDoc) {
    warnings.push({ code: "missing-track-entry", label: "track-properties", trackId: id });
  }

  const merged = new Map();
  const addRecord = (index, fields, label) => {
    if (!Number.isInteger(index) || index < 0 || index >= entry.meshCount) {
      warnings.push({
        code: "unmapped-index",
        label,
        trackId: id,
        index,
      });
      return;
    }
    const existing = merged.get(index) || {
      index,
      surfaceCode: 0,
      railSurfaceId: 0,
      collidableOverride: false,
      descriptorKind: null,
      movable: false,
      surface: undefined,
      specialSurface: undefined,
      eventKind: 0,
      eventV: [0, 0, 0, 0],
    };
    if (fields.surfaceCode !== undefined) {
      existing.surfaceCode = fields.surfaceCode;
    }
    if (fields.railSurfaceId !== undefined) {
      existing.railSurfaceId = fields.railSurfaceId;
    }
    if (fields.collidableOverride !== undefined) {
      existing.collidableOverride = fields.collidableOverride;
    }
    if (fields.descriptorKind !== undefined) {
      existing.descriptorKind = fields.descriptorKind;
    }
    if (fields.movable !== undefined) {
      existing.movable = fields.movable;
    }
    if (fields.surface !== undefined) {
      existing.surface = fields.surface;
    }
    if (fields.specialSurface !== undefined) {
      existing.specialSurface = fields.specialSurface;
    }
    if (fields.eventKind !== undefined) {
      existing.eventKind = fields.eventKind;
    }
    if (fields.eventV !== undefined) {
      existing.eventV = fields.eventV.slice();
    }
    merged.set(index, existing);
  };

  if (surfacesDoc) {
    const entries = surfacesDoc.tracks && surfacesDoc.tracks[id];
    const meshes = entries && Array.isArray(entries.meshes) ? entries.meshes : [];
    for (const mesh of meshes) {
      const surfaceCode = mesh.surfaceCode === null ||
        mesh.surfaceCode === undefined
        ? surfaceCodeFromName(mesh.surface)
        : mesh.surfaceCode;
      addRecord(mesh.index, {
        surfaceCode,
        collidableOverride: mesh.collidableOverride === true,
        descriptorKind: mesh.descriptorKind === undefined
          ? (surfaceCode !== 0 ? "code" : null)
          : mesh.descriptorKind,
        movable: mesh.movable === true,
        surface: mesh.surface,
        specialSurface: mesh.specialSurface,
        eventKind: mesh.eventKind,
        eventV: mesh.eventV,
      }, "track-surfaces");
    }
  }

  if (railSurfacesDoc) {
    const entries = railSurfacesDoc.tracks && railSurfacesDoc.tracks[id];
    if (entries && isPlainObject(entries)) {
      if (meshIndexByName === null || meshIndexByName === undefined) {
        warnings.push({
          code: "rail-index-map-missing",
          label: "rail-surfaces",
          trackId: id,
        });
      } else {
        for (const [name, surface] of Object.entries(entries)) {
          const index = lookupMeshIndex(meshIndexByName, name);
          const railSurfaceId = REKART_PHYS_TRACK_RAIL_SURFACE_IDS[surface];
          if (!Number.isInteger(index) || railSurfaceId === undefined) {
            warnings.push({
              code: "unmapped-rail-surface",
              label: "rail-surfaces",
              trackId: id,
              name,
              surface,
            });
            continue;
          }
          addRecord(index, { railSurfaceId }, "rail-surfaces");
        }
      }
    }
  }

  let railBlob = null;
  /* The graph record is also returned so a backend track context can
   * carry the per-element `surfaceBinding` health metadata.  The blob wire is
   * unchanged; this is the existing sidecar v8 contract, not a second graph. */
  let railGraph = null;
  let railGraphInvalid = false;
  if (railDoc) {
    const entries = railDoc.tracks && railDoc.tracks[id];
    if (entries && isPlainObject(entries) && Object.keys(entries).length > 0) {
      if (meshIndexByName === null || meshIndexByName === undefined) {
        warnings.push({
          code: "rail-index-map-missing",
          label: "rail-polyline",
          trackId: id,
        });
      } else {
        /* The single shared builder; the graph record is passed only
         * when the caller opted into the dev gate.  A malformed/over-limit v7
         * graph is a dev-gate data error: fall back to the byte-identical v1
         * blob with an explicit `graph-invalid` warning (the product default
         * never passes a graph, so its path is unchanged and still throws on a
         * genuinely malformed v6 entry set). */
        const graph = railDoc.elementGraphs
          ? railDoc.elementGraphs[id] || null
          : null;
        const graphMode = railProxy ? "proxy" : "official";
        railGraph = graph;
        try {
          railBlob = buildTrackRailBlob({
            trackId: id,
            railDoc,
            transform: trackTransform(entry),
            meshIndexByName,
            graph,
            graphMode,
          });
        } catch (error) {
          if (graphMode !== "official") throw error;
          railGraph = null;
          railGraphInvalid = true;
          warnings.push({
            code: "graph-invalid",
            label: "rail-polyline",
            trackId: id,
            message: String(error && error.message || error),
          });
          railBlob = buildTrackRailBlob({
            trackId: id,
            railDoc,
            transform: trackTransform(entry),
            meshIndexByName,
            graph: null,
            graphMode: "none",
          });
        }
      }
    }
  }

  let sidecar;
  try {
    sidecar = buildTrackSidecar({
      trackId: id,
      entry,
      properties,
      railBlob,
      meshProperties: [...merged.values()],
      playable,
      isDefault: id === manifest.defaultTrackId,
    });
  } catch (error) {
    return {
      status: REKART_PHYS_TRACK_STATUS.MANIFEST,
      error,
      trackId: id,
      entry,
      ktkz,
      warnings,
    };
  }
  return {
    status: REKART_PHYS_TRACK_STATUS.OK,
    trackId: id,
    entry,
    ktkz,
    sidecar: sidecar.bytes,
    railBlob,
    railGraph,
    railGraphInvalid,
    warnings,
  };
}
