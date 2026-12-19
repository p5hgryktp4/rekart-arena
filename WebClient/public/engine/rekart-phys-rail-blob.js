/*
 * REKART_PHYS modern core -- RailGateBlob JS writer/parser (ABI 7).  The default
 * product blob is the official v3 target-gate graph (v4 when a per-edge
 * override is present, v5 when the graph carries additive runtime element+4
 * id fields); the v2 graph is the explicit
 * `railProxy=1` manual nearest/stay fallback, and v1 is the no-graph state-0
 * form.  v4 adds an optional per-edge gate override table: the v8
 * sidecar `edgeBinding: "target-gate"` tests the target element's gate for
 * every edge, while `graphVersion: 9` elements may carry
 * `edgeGates.next/prev` aligned with the edge list.  v5 keeps the v4 header
 * and appends a 12-byte-per-element runtime table in reserved header bytes
 * 108..124.  v1/v2/v3/v4 remain readable.
 *
 * This module is representation logic only: it serialises the authored
 * `rail-polyline.json` v8 entry data into the versioned flat blob consumed by
 * `WebClient/rekart_phys/src/rail.c`, and parses that blob back for the C/JS parity
 * tests.  It contains no gate/transition formula; the only transform applied is
 * the existing `railPolylineToWorld` from `rekart-phys-rules.js` (single
 * implementation).
 *
 * Sidecar v8 `elementGraphs[track]` record (course/branch order + path
 * sub-record names) is serialised as the
 * v3/v4 graph section with the per-element gate triangles/tangent, length,
 * finishGate and start/finish ids.  The v1 blob remains byte-identical when no
 * graph is supplied, and the parser accepts v1/v2/v3/v4.  Element ids are the
 * primary graph key; `mesh_entry_index` is an optional exact v6 mesh mapping,
 * never a name/bbox proxy.
 *
 * Wire format: see `rekart_phys/include/rekart_phys_rail.h` (the C header is the wire
 * contract; this file mirrors its constants and canonical layout).  All
 * integers/floats are little-endian; offsets are byte offsets from the blob
 * start; no pointers are serialized.
 */
import { railPolylineToWorld } from "./rekart-phys-rules.js";

export const REKART_PHYS_RAIL_BLOB_SCHEMA = "rekart-phys-rail-gate-blob";
export const REKART_PHYS_RAIL_BLOB_VERSION = 1;
export const REKART_PHYS_RAIL_BLOB_VERSION_V2 = 2;
export const REKART_PHYS_RAIL_BLOB_VERSION_V3 = 3;
export const REKART_PHYS_RAIL_BLOB_VERSION_V4 = 4;
export const REKART_PHYS_RAIL_BLOB_VERSION_V5 = 5;
export const REKART_PHYS_RAIL_BLOB_MAGIC = 0x31544752; /* "RGT1" */
export const REKART_PHYS_RAIL_BLOB_HEADER_BYTES = 64;
export const REKART_PHYS_RAIL_BLOB_HEADER_BYTES_V2 = 96;
export const REKART_PHYS_RAIL_BLOB_HEADER_BYTES_V3 = 128;
export const REKART_PHYS_RAIL_ENTRY_BYTES = 64;
export const REKART_PHYS_RAIL_CHUNK_BYTES = 16;
export const REKART_PHYS_RAIL_STRIDE_BYTES = 12;
export const REKART_PHYS_RAIL_GRAPH_ELEMENT_BYTES = 64;
/* v3 gate record: triA 3xvec3, triB 3xvec3, tangent vec3,
 * finishGate u32, element length f32 = 21 floats + 2 u32 = 92 bytes.  The reverse
 * `element.prev` walk uses the same element gate and accepts dot < 0. */
export const REKART_PHYS_RAIL_GATE_BYTES = 92;
export const REKART_PHYS_RAIL_GATE_FLOATS = 21;
/* v4 edge gate record: source u32, child_index u32, direction u32
 * (0 next / 1 prev), then the same 92-byte gate record.  104 bytes. */
export const REKART_PHYS_RAIL_EDGE_GATE_BYTES = 104;
export const REKART_PHYS_RAIL_EDGE_GATE_HEADER_BYTES = 12;
export const REKART_PHYS_RAIL_MAX_GRAPH_EDGE_GATES = 64;
export const REKART_PHYS_RAIL_RUNTIME_RECORD_BYTES = 12;
export const REKART_PHYS_RAIL_RUNTIME_NULL_U32 = 0xFFFFFFFF;
export const REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_INVALID = 0;
export const REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_ROAD = 1;
export const REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_BRANCH_MERGE = 2;
export const REKART_PHYS_RAIL_RUNTIME_FLAG_TABLE_PRESENT = 0x00000001;
export const REKART_PHYS_RAIL_RUNTIME_FLAG_RECORD_READY = 0x00000002;
export const REKART_PHYS_RAIL_RUNTIME_FLAG_HAS_EXTRA_NATIVE_ELEMENTS = 0x00000004;
export const REKART_PHYS_RAIL_RUNTIME_FLAG_MAPPING_UNAVAILABLE = 0x00000008;
export const REKART_PHYS_RAIL_RUNTIME_FLAG_KNOWN = 0x0000000F;
export const REKART_PHYS_RAIL_ENTRY_FLAG_GATE = 0x00000001;
export const REKART_PHYS_RAIL_ENTRY_FLAG_NO_GATE = 0x00000002;
export const REKART_PHYS_RAIL_GRAPH_FLAG_PRESENT = 0x00000001;
export const REKART_PHYS_RAIL_GRAPH_FLAG_OFFICIAL = 0x00000002;
export const REKART_PHYS_RAIL_GRAPH_FLAG_PATH_NAMES = 0x00000004;
export const REKART_PHYS_RAIL_GRAPH_FLAG_GATE_SWEEP = 0x00000008;
export const REKART_PHYS_RAIL_GRAPH_FLAG_KNOWN = 0x0000000F;
export const REKART_PHYS_RAIL_ELEMENT_FLAG_OFFICIAL = 0x00000001;
export const REKART_PHYS_RAIL_ELEMENT_FLAG_HAS_RAIL = 0x00000002;
export const REKART_PHYS_RAIL_ELEMENT_FLAG_BRANCH_FORK = 0x00000004;
export const REKART_PHYS_RAIL_ELEMENT_FLAG_MESH_MAPPED = 0x00000008;
export const REKART_PHYS_RAIL_ELEMENT_FLAG_KNOWN = 0x0000000F;
/* Sidecar-only metadata used by backend health.  It is validated here
 * but never written to the blob wire (the C element record has no field). */
export const REKART_PHYS_RAIL_SURFACE_BINDINGS = Object.freeze([
  "mesh-entry-full",
  "v6-point-subsequence",
  "mesh-entry-no-rail-surface",
]);
const REKART_PHYS_RAIL_SURFACE_BINDING_SET = new Set(REKART_PHYS_RAIL_SURFACE_BINDINGS);
export const REKART_PHYS_RAIL_QUERY_RADIUS = 1.0;
export const REKART_PHYS_RAIL_GATE_MIN_DISTANCE = 0.3;
export const REKART_PHYS_RAIL_MAX_ENTRIES = 32;
export const REKART_PHYS_RAIL_MAX_CHUNKS = 64;
export const REKART_PHYS_RAIL_MAX_POINTS = 2048;
/* Course-graph wire limits match rekart_phys_rail.h
 * (elements 512, edges 1024, points 4096; covers large multi-branch courses). */
export const REKART_PHYS_RAIL_MAX_GRAPH_ELEMENTS = 512;
export const REKART_PHYS_RAIL_MAX_GRAPH_EDGES = 1024;
export const REKART_PHYS_RAIL_MAX_GRAPH_POINTS = 4096;
export const REKART_PHYS_RAIL_MAX_GRAPH_NAME_BYTES = 2048;
/* 128 + 32*64 + 64*16 + 2048*36 + 512*64 + 1024*4 + 2048 + 4096*36
 * + 512*92 + 64*104 + 512*12 = 323200. */
export const REKART_PHYS_RAIL_MAX_BLOB_BYTES = 323200;

export const REKART_PHYS_RAIL_IDENTITY_TRANSFORM = Object.freeze({
  centerX: 0,
  centerY: 0,
  groundZ: 0,
  mirrorX: false,
});

/* FNV-1a 32-bit, used only for the blob's opaque track id. */
export function railTrackKey(trackId) {
  let hash = 0x811c9dc5;
  const text = String(trackId == null ? "" : trackId);
  const bytes = new TextEncoder().encode(text);
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function mapLookup(map, name) {
  if (map instanceof Map) {
    return map.has(name) ? map.get(name) : undefined;
  }
  if (isPlainObject(map) && Object.prototype.hasOwnProperty.call(map, name)) {
    return map[name];
  }
  return undefined;
}

function assertUint32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xFFFFFFFF) {
    throw new RangeError(`buildRailGateBlob: ${label} must be a uint32`);
  }
  return value >>> 0;
}

function finitePoint(value, label) {
  if (!Array.isArray(value) || value.length < 3) {
    throw new TypeError(`buildRailGateBlob: ${label} must be a point array`);
  }
  const point = [Number(value[0]), Number(value[1]), Number(value[2])];
  for (const coordinate of point) {
    if (!Number.isFinite(coordinate)) {
      throw new TypeError(`buildRailGateBlob: ${label} has a non-finite point`);
    }
  }
  if (value.length >= 9) {
    for (let axis = 3; axis < 9; axis++) {
      if (!Number.isFinite(Number(value[axis]))) {
        throw new TypeError(
          `buildRailGateBlob: ${label} has a non-finite tangent/up`);
      }
    }
    point.push(
      Number(value[3]), Number(value[4]), Number(value[5]),
      Number(value[6]), Number(value[7]), Number(value[8]));
  } else {
    point.push(0, 0, 0, 0, 0, 0);
  }
  return point;
}

/**
 * Build a canonical RailGateBlobV1, a V2 proxy graph superset, or the v3/v4
 * V3 official gate-sweep graph superset.
 *
 * `entries` is `rail-polyline.json.tracks[trackId]`: an object mapping mesh
 * name to `{ polylines, gate, ... }`.  `graph` is
 * `rail-polyline.json.elementGraphs[trackId]` (v8).  `graphMode`:
 *   - `"official"` (default): require the official v8 gate fields and emit a
 *     V3/V4 blob with the gate triangles + tangent.  A graph record
 *     missing any key field is `graph-invalid` and throws; the caller must
 *     build a no-graph v1 blob (state 0), never the proxy.
 *   - `"proxy"`: explicit `railProxy=1` manual mode; emit the V2 superset and
 *     let the core use the old nearest/stay proxy.
 *   - `"none"`: build the v1 blob only (no graph).
 *
 * Returns `{ bytes, version, trackKey, entries, graph, stats }`.
 */
function gatePoint(value, transformValue, label) {
  const point = finitePoint(value, label);
  const cx = Number(transformValue.centerX);
  const cy = Number(transformValue.centerY);
  const gz = Number(transformValue.groundZ);
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(gz)) {
    throw new TypeError(`buildRailGateBlob: ${label} transform is not finite`);
  }
  const mirror = !!transformValue.mirrorX;
  return [
    mirror ? cx - point[0] : point[0] - cx,
    point[1] - cy,
    point[2] - gz,
  ];
}

function gateDirection(value, transformValue, label) {
  const point = finitePoint(value, label);
  const mirror = !!transformValue.mirrorX;
  return [mirror ? -point[0] : point[0], point[1], point[2]];
}

function parseGateTriangles(gate, transformValue, ordinal, label) {
  if (!isPlainObject(gate)) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} missing ${label}`);
  }
  const triA = Array.isArray(gate.triA) ? gate.triA : null;
  const triB = Array.isArray(gate.triB) ? gate.triB : null;
  if (!triA || triA.length !== 3 || !triB || triB.length !== 3) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} ${label} triangles`);
  }
  return {
    triA: triA.map((point, index) =>
      gatePoint(point, transformValue, `graph element ${ordinal} ${label} triA ${index}`)),
    triB: triB.map((point, index) =>
      gatePoint(point, transformValue, `graph element ${ordinal} ${label} triB ${index}`)),
    tangent: gateDirection(gate.tangent, transformValue,
      `graph element ${ordinal} ${label} tangent`),
  };
}

function parseEdgeGate(gate, transformValue, ordinal, label) {
  if (gate === null || gate === undefined) return null;
  if (!isPlainObject(gate)) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} ${label}`);
  }
  const triangles = parseGateTriangles(gate, transformValue, ordinal, label);
  const flag = gate.finishGate;
  if (flag !== true && flag !== false && flag !== 0 && flag !== 1) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} ${label} finishGate`);
  }
  return {
    triA: triangles.triA,
    triB: triangles.triB,
    tangent: triangles.tangent,
    finishGate: flag === true || flag === 1 ? 1 : 0,
  };
}

function edgeGateList(element, key, count, transformValue, ordinal) {
  const source = element.edgeGates;
  if (source === null || source === undefined) {
    return Array(count).fill(null);
  }
  if (!isPlainObject(source)) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} edgeGates`);
  }
  const list = source[key];
  if (list === null || list === undefined) {
    return Array(count).fill(null);
  }
  if (!Array.isArray(list) || list.length !== count) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} edgeGates.${key} ` +
      "must align with the edge list");
  }
  return list.map((gate, index) => parseEdgeGate(
    gate, transformValue, ordinal, `edgeGates.${key}[${index}]`));
}

function officialGate(element, ordinal, transformValue) {
  if (element.graphVersion !== undefined &&
      element.graphVersion !== 8 && element.graphVersion !== 9) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} graphVersion`);
  }
  return {
    gate: parseGateTriangles(element.gate, transformValue, ordinal, "gate"),
  };
}

/* X-119-D3 G3 additive runtime fields.  `hasRailRuntimeFields` detects the
 * generator's additive fields; a v5 blob is emitted only for official graphs
 * carrying them (v1-v4 outputs stay byte-identical otherwise). */
const RAIL_RUNTIME_TOP_KEYS = Object.freeze([
  "runtimeElementCount",
  "runtimeStartElementId",
  "runtimeFinishElementId",
  "runtimeExtraElements",
  "runtimeMappingError",
]);
const RAIL_RUNTIME_ELEMENT_KEYS = Object.freeze([
  "runtimeElementId",
  "runtimeElementIndex",
  "runtimeSourceKind",
]);

function hasRailRuntimeFields(graph) {
  if (!isPlainObject(graph)) return false;
  for (const key of RAIL_RUNTIME_TOP_KEYS) {
    if (Object.prototype.hasOwnProperty.call(graph, key) &&
        graph[key] !== undefined) return true;
  }
  if (Array.isArray(graph.elements)) {
    for (const element of graph.elements) {
      if (!isPlainObject(element)) continue;
      for (const key of RAIL_RUNTIME_ELEMENT_KEYS) {
        if (Object.prototype.hasOwnProperty.call(element, key) &&
            element[key] !== undefined) return true;
      }
    }
  }
  return false;
}

function runtimeU32OrNull(value, label) {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 0xFFFFFFFF) {
    throw new RangeError(
      `buildRailGateBlob: ${label} must be a uint32 or null`);
  }
  return value >>> 0;
}

function normalizeRailRuntimeElement(element, ordinal) {
  if (!isPlainObject(element)) {
    throw new TypeError(
      `buildRailGateBlob: graph element ${ordinal} must be an object`);
  }
  for (const key of RAIL_RUNTIME_ELEMENT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(element, key) ||
        element[key] === undefined) {
      throw new TypeError(
        `buildRailGateBlob: graph-invalid element ${ordinal} missing ${key}`);
    }
  }
  const idValue = runtimeU32OrNull(element.runtimeElementId,
    `graph element ${ordinal} runtimeElementId`);
  const indexValue = runtimeU32OrNull(element.runtimeElementIndex,
    `graph element ${ordinal} runtimeElementIndex`);
  const kindValue = element.runtimeSourceKind;
  if (kindValue === null) {
    if (idValue !== null || indexValue !== null) {
      throw new TypeError(
        `buildRailGateBlob: graph-invalid element ${ordinal} partial null runtime fields`);
    }
    return {
      id: REKART_PHYS_RAIL_RUNTIME_NULL_U32,
      index: REKART_PHYS_RAIL_RUNTIME_NULL_U32,
      sourceKind: REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_INVALID,
      idValue: null,
      indexValue: null,
      kindValue: null,
    };
  }
  if (idValue === null || indexValue === null) {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} partial null runtime fields`);
  }
  if (kindValue !== "road" && kindValue !== "branchMerge") {
    throw new TypeError(
      `buildRailGateBlob: graph-invalid element ${ordinal} runtimeSourceKind`);
  }
  return {
    id: idValue,
    index: indexValue,
    sourceKind: kindValue === "road"
      ? REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_ROAD
      : REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_BRANCH_MERGE,
    idValue,
    indexValue,
    kindValue,
  };
}

function normalizeRailRuntime(graph, elements) {
  for (const key of ["runtimeElementCount", "runtimeStartElementId",
    "runtimeFinishElementId"]) {
    if (!Object.prototype.hasOwnProperty.call(graph, key) ||
        graph[key] === undefined) {
      throw new TypeError(
        `buildRailGateBlob: graph-invalid missing ${key}`);
    }
  }
  const runtimeElementCount = runtimeU32OrNull(graph.runtimeElementCount,
    "graph runtimeElementCount");
  const runtimeStart = runtimeU32OrNull(graph.runtimeStartElementId,
    "graph runtimeStartElementId");
  const runtimeFinish = runtimeU32OrNull(graph.runtimeFinishElementId,
    "graph runtimeFinishElementId");
  let extraElements = graph.runtimeExtraElements;
  if (extraElements === undefined || extraElements === null) {
    extraElements = [];
  }
  if (!Array.isArray(extraElements)) {
    throw new TypeError(
      "buildRailGateBlob: graph runtimeExtraElements must be an array or null");
  }
  const extraRecords = [];
  for (let index = 0; index < extraElements.length; index++) {
    const extra = extraElements[index];
    if (!isPlainObject(extra)) {
      throw new TypeError(
        `buildRailGateBlob: graph runtimeExtraElements ${index} must be an object`);
    }
    const extraIndex = Number.isInteger(extra.index) &&
      extra.index >= 0 && extra.index <= 0xFFFFFFFF
      ? extra.index >>> 0 : null;
    const extraId = Number.isInteger(extra.id) &&
      extra.id >= 0 && extra.id <= 0xFFFFFFFF
      ? extra.id >>> 0 : null;
    if (extra.kind !== "road" && extra.kind !== "branchMerge") {
      throw new TypeError(
        `buildRailGateBlob: graph runtimeExtraElements ${index} invalid kind`);
    }
    extraRecords.push({ index: extraIndex, id: extraId });
  }
  const hasMappingError = graph.runtimeMappingError !== undefined &&
    graph.runtimeMappingError !== null;
  const records = elements.map((element, ordinal) =>
    normalizeRailRuntimeElement(element, ordinal));
  const startRecord = records[graph.startElementId];
  const finishRecord = records[graph.finishElementId];
  const hasExtras = extraRecords.length > 0;
  /* Native flag-wrap extra elements can contain the native start/finish
   * element even though it is absent from the sidecar element table (e.g.
   * desert_I10: sidecar finish index 33, native finish extra index 40/id 40).
   * Accept the header id when it matches the sidecar element table record OR
   * the first/last native extra element; ready remains false when extras
   * exist, so the C record bridge still fails closed until the topology is
   * rebuilt. */
  const extraStart = runtimeElementCount !== null && runtimeElementCount > 0
    ? (extraRecords.find((extra) => extra.index === 0) || null) : null;
  const extraFinish = runtimeElementCount !== null && runtimeElementCount > 0
    ? (extraRecords.find((extra) => extra.index === runtimeElementCount - 1) || null) : null;
  const startTableMatch = runtimeStart !== null &&
    startRecord && startRecord.idValue !== null &&
    startRecord.idValue === runtimeStart;
  const startExtraMatch = runtimeStart !== null && extraStart !== null &&
    extraStart.id !== null && extraStart.id === runtimeStart;
  const finishTableMatch = runtimeFinish !== null &&
    finishRecord && finishRecord.idValue !== null &&
    finishRecord.idValue === runtimeFinish;
  const finishExtraMatch = runtimeFinish !== null && extraFinish !== null &&
    extraFinish.id !== null && extraFinish.id === runtimeFinish;
  if (runtimeStart !== null && !startTableMatch && !startExtraMatch) {
    throw new TypeError(
      "buildRailGateBlob: graph runtimeStartElementId does not match the start element table");
  }
  if (runtimeFinish !== null && !finishTableMatch && !finishExtraMatch) {
    throw new TypeError(
      "buildRailGateBlob: graph runtimeFinishElementId does not match the finish element table");
  }
  const allMapped = records.every((record) => record.idValue !== null);
  let permutation = allMapped && runtimeElementCount !== null &&
    runtimeElementCount === elements.length;
  if (permutation) {
    const seen = new Set();
    for (const record of records) {
      const index = record.indexValue;
      if (index === null || index < 0 || index >= runtimeElementCount ||
          seen.has(index)) {
        permutation = false;
        break;
      }
      seen.add(index);
    }
    if (permutation && seen.size !== runtimeElementCount) permutation = false;
  }
  const startMatches = runtimeStart !== null &&
    startRecord.idValue !== null && startRecord.idValue === runtimeStart;
  const finishMatches = runtimeFinish !== null &&
    finishRecord.idValue !== null && finishRecord.idValue === runtimeFinish;
  const ready = !hasMappingError && !hasExtras && allMapped && permutation &&
    runtimeElementCount === elements.length && startMatches && finishMatches;
  const mappingUnavailable = hasMappingError || runtimeElementCount === null ||
    runtimeStart === null || runtimeFinish === null;
  let flags = REKART_PHYS_RAIL_RUNTIME_FLAG_TABLE_PRESENT;
  if (ready) flags |= REKART_PHYS_RAIL_RUNTIME_FLAG_RECORD_READY;
  if (hasExtras) {
    flags |= REKART_PHYS_RAIL_RUNTIME_FLAG_HAS_EXTRA_NATIVE_ELEMENTS;
  }
  if (mappingUnavailable) {
    flags |= REKART_PHYS_RAIL_RUNTIME_FLAG_MAPPING_UNAVAILABLE;
  }
  flags >>>= 0;
  const tableBytes = elements.length * REKART_PHYS_RAIL_RUNTIME_RECORD_BYTES;
  return {
    records,
    flags,
    ready,
    tableBytes,
    startId: runtimeStart === null
      ? REKART_PHYS_RAIL_RUNTIME_NULL_U32 : runtimeStart,
    finishId: runtimeFinish === null
      ? REKART_PHYS_RAIL_RUNTIME_NULL_U32 : runtimeFinish,
    mappingUnavailable,
    hasExtras,
  };
}

/* Product course graphs are closed laps.  The authored `.1s` course tree is
 * linear (start -> ... -> end) and the sidecar preserves that authored order,
 * but the native runtime's finish element advances to the start element
 * (last element wraps to index 0 on closed circuit tracks).  The
 * C lap counter increments only when the accepted target is the start
 * element, so the product blob must carry that closing edge or every lap
 * counter stays 0.  This function returns a copy; the sidecar is not edited. */
export function closeCourseLoopGraph(graph) {
  if (!graph || !Array.isArray(graph.elements) ||
      !Number.isInteger(graph.startElementId) ||
      !Number.isInteger(graph.finishElementId)) {
    return graph;
  }
  const start = graph.startElementId;
  const finish = graph.finishElementId;
  if (start < 0 || finish < 0 || start >= graph.elements.length ||
      finish >= graph.elements.length) {
    return graph;
  }
  const finishElement = graph.elements[finish];
  const startElement = graph.elements[start];
  const next = Array.isArray(finishElement && finishElement.next)
    ? finishElement.next : [];
  if (next.includes(start)) return graph;
  const elements = graph.elements.map((element, index) => {
    if (index !== start && index !== finish) return element;
    const copy = {
      ...element,
      next: Array.isArray(element.next) ? element.next.slice() : [],
      prev: Array.isArray(element.prev) ? element.prev.slice() : [],
    };
    /* v9 edgeGates arrays align with next/prev; keep them aligned when
     * the product closes the finish->start loop (X119-G3 native graphs). */
    if (isPlainObject(element.edgeGates)) {
      copy.edgeGates = {
        ...element.edgeGates,
        next: Array.isArray(element.edgeGates.next)
          ? element.edgeGates.next.slice() : element.edgeGates.next,
        prev: Array.isArray(element.edgeGates.prev)
          ? element.edgeGates.prev.slice() : element.edgeGates.prev,
      };
    }
    return copy;
  });
  elements[finish].next.push(start);
  if (elements[finish].edgeGates &&
      Array.isArray(elements[finish].edgeGates.next)) {
    elements[finish].edgeGates.next.push(null);
  }
  if (!elements[start].prev.includes(finish)) {
    elements[start].prev.push(finish);
    if (elements[start].edgeGates &&
        Array.isArray(elements[start].edgeGates.prev)) {
      elements[start].edgeGates.prev.push(null);
    }
  }
  return { ...graph, elements, courseLoopClosure: { from: finish, to: start } };
}

export function buildRailGateBlob({
  trackId = "",
  entries,
  transform = null,
  meshIndexByName = null,
  graph = null,
  graphMode = "official",
  closeLoop = false,
} = {}) {
  if (!isPlainObject(entries)) {
    throw new TypeError("buildRailGateBlob: entries must be a plain object");
  }
  const transformValue = transform || REKART_PHYS_RAIL_IDENTITY_TRANSFORM;
  if (!isPlainObject(transformValue)) {
    throw new TypeError("buildRailGateBlob: transform must be an object");
  }
  const names = Object.keys(entries);
  const entryMeta = [];
  const usedMeshIndices = new Set();
  let chunkCount = 0;
  let totalPoints = 0;

  for (let ordinal = 0; ordinal < names.length; ordinal++) {
    const meshName = names[ordinal];
    const source = entries[meshName];
    if (!isPlainObject(source)) {
      throw new TypeError(
        `buildRailGateBlob: entry ${meshName} must be a plain object`);
    }
    const gate = source.gate !== false;
    const rawPolylines = Array.isArray(source.polylines)
      ? source.polylines
      : [];
    const worldPolylines = rawPolylines.length > 0
      ? railPolylineToWorld(rawPolylines, transformValue)
      : [];
    if (rawPolylines.length > 0 && !Array.isArray(worldPolylines)) {
      throw new TypeError(
        `buildRailGateBlob: transform failed for ${meshName}`);
    }
    const polylines = [];
    if (Array.isArray(worldPolylines)) {
      for (const polyline of worldPolylines) {
        if (!Array.isArray(polyline) || polyline.length < 2) continue;
        const points = [];
        for (const point of polyline) {
          if (!Array.isArray(point) || point.length < 3) continue;
          const px = Number(point[0]);
          const py = Number(point[1]);
          const pz = Number(point[2]);
          if (!Number.isFinite(px) || !Number.isFinite(py) ||
              !Number.isFinite(pz)) {
            continue;
          }
          let tx = 0;
          let ty = 0;
          let tz = 0;
          let ux = 0;
          let uy = 0;
          let uz = 0;
          if (point.length >= 9) {
            tx = Number(point[3]);
            ty = Number(point[4]);
            tz = Number(point[5]);
            ux = Number(point[6]);
            uy = Number(point[7]);
            uz = Number(point[8]);
            if (!Number.isFinite(tx) || !Number.isFinite(ty) ||
                !Number.isFinite(tz) || !Number.isFinite(ux) ||
                !Number.isFinite(uy) || !Number.isFinite(uz)) {
              throw new TypeError(
                `buildRailGateBlob: ${meshName} has a non-finite ` +
                "tangent/up");
            }
          } else if (gate) {
            throw new TypeError(
              `buildRailGateBlob: gate entry ${meshName} has a point ` +
              "without the authored tangent/up (9-float vertex required)");
          }
          points.push([px, py, pz, tx, ty, tz, ux, uy, uz]);
        }
        if (points.length >= 2) {
          polylines.push(points);
        }
      }
    }
    const pointCount = polylines.reduce(
      (sum, polyline) => sum + polyline.length, 0);
    const entryChunks = polylines.length;
    if (entryChunks > REKART_PHYS_RAIL_MAX_CHUNKS) {
      throw new RangeError(
        `buildRailGateBlob: ${meshName} has too many chunks`);
    }
    if (totalPoints + pointCount > REKART_PHYS_RAIL_MAX_POINTS) {
      throw new RangeError("buildRailGateBlob: too many points");
    }
    let meshIndex;
    if (meshIndexByName) {
      meshIndex = mapLookup(meshIndexByName, meshName);
      if (meshIndex === undefined) {
        throw new TypeError(
          `buildRailGateBlob: meshIndexByName lacks ${meshName}`);
      }
    } else {
      meshIndex = ordinal;
    }
    meshIndex = assertUint32(meshIndex, `mesh index for ${meshName}`);
    if (usedMeshIndices.has(meshIndex)) {
      throw new RangeError(
        `buildRailGateBlob: duplicate mesh index ${meshIndex}`);
    }
    usedMeshIndices.add(meshIndex);
    entryMeta.push({
      meshName,
      meshIndex,
      gate,
      pointCount,
      polylines,
      firstChunk: pointCount > 0 ? chunkCount : 0,
      chunkCount: entryChunks,
    });
    chunkCount += entryChunks;
    totalPoints += pointCount;
  }

  if (names.length > REKART_PHYS_RAIL_MAX_ENTRIES) {
    throw new RangeError("buildRailGateBlob: too many entries");
  }
  if (chunkCount > REKART_PHYS_RAIL_MAX_CHUNKS) {
    throw new RangeError("buildRailGateBlob: too many chunks");
  }

  if (closeLoop && (graphMode === "official" || graphMode === undefined)) {
    graph = closeCourseLoopGraph(graph);
  }
  const mode = graphMode === "proxy" || graphMode === "none"
    ? graphMode : "official";
  const useGraph = mode !== "none" && Boolean(
    graph &&
    Number.isInteger(graph.graphFlags) &&
    (graph.graphFlags & REKART_PHYS_RAIL_GRAPH_FLAG_PRESENT) !== 0 &&
    Array.isArray(graph.elements) &&
    graph.elements.length > 0);
  if (mode === "official" && useGraph) {
    const version9 = graph.graphVersion === 9;
    const expectedBinding = version9
      ? "target-gate+edge-override" : "target-gate";
    if ((!version9 && graph.graphVersion !== 8) ||
        graph.edgeBinding !== expectedBinding) {
      throw new TypeError(
        "buildRailGateBlob: graph-invalid graphVersion/edgeBinding");
    }
    for (const key of ["startElementId", "finishElementId"]) {
      if (!Number.isInteger(graph[key]) || graph[key] < 0 ||
          graph[key] >= graph.elements.length) {
        throw new RangeError(`buildRailGateBlob: graph-invalid ${key}`);
      }
    }
  }
  if (mode !== "official" && useGraph && hasRailRuntimeFields(graph)) {
    throw new TypeError(
      "buildRailGateBlob: graph runtime fields require official graph mode");
  }
  const runtimeInfo = (mode === "official" && useGraph &&
    hasRailRuntimeFields(graph))
    ? normalizeRailRuntime(graph, graph.elements)
    : null;
  const version9 = useGraph && mode === "official" &&
    graph.graphVersion === 9;
  const version5 = runtimeInfo !== null;
  const version = useGraph
    ? (mode === "official"
      ? (version5 ? REKART_PHYS_RAIL_BLOB_VERSION_V5
        : (version9 ? REKART_PHYS_RAIL_BLOB_VERSION_V4
          : REKART_PHYS_RAIL_BLOB_VERSION_V3))
      : REKART_PHYS_RAIL_BLOB_VERSION_V2)
    : REKART_PHYS_RAIL_BLOB_VERSION;
  const headerBytes = useGraph
    ? (mode === "official"
      ? REKART_PHYS_RAIL_BLOB_HEADER_BYTES_V3
      : REKART_PHYS_RAIL_BLOB_HEADER_BYTES_V2)
    : REKART_PHYS_RAIL_BLOB_HEADER_BYTES;
  const entryTableOffset = headerBytes;
  const entryTableBytes = names.length * REKART_PHYS_RAIL_ENTRY_BYTES;
  const chunkTableOffset = chunkCount > 0
    ? entryTableOffset + entryTableBytes
    : 0;
  const chunkTableBytes = chunkCount * REKART_PHYS_RAIL_CHUNK_BYTES;
  const entryPointDataOffset = entryTableOffset + entryTableBytes + chunkTableBytes;
  const entryPointBytes = totalPoints * 3 * REKART_PHYS_RAIL_STRIDE_BYTES;

  let graphElements = [];
  let graphFlags = 0;
  let elementTableOffset = 0;
  let elementTableBytes = 0;
  let nextTableOffset = 0;
  let nextTableBytes = 0;
  let nameTableOffset = 0;
  let nameTableBytesPadded = 0;
  let graphPointDataOffset = 0;
  let graphPointBytes = 0;
  let gateTableOffset = 0;
  let gateTableBytes = 0;
  let edgeValues = [];
  let graphPointTotal = 0;
  let edgeGateRecords = [];
  let edgeGateTableOffset = 0;
  let edgeGateTableBytes = 0;
  let runtimeTableOffset = 0;
  let runtimeTableBytes = 0;

  if (useGraph) {
    const encoder = new TextEncoder();
    const elements = graph.elements;
    if (elements.length > REKART_PHYS_RAIL_MAX_GRAPH_ELEMENTS) {
      throw new RangeError("buildRailGateBlob: too many graph elements");
    }
    const meshOrdinal = new Map();
    for (let ordinal = 0; ordinal < entryMeta.length; ordinal++) {
      meshOrdinal.set(entryMeta[ordinal].meshName, ordinal);
    }
    graphElements = elements.map((element, ordinal) => {
      if (!isPlainObject(element)) {
        throw new TypeError(
          `buildRailGateBlob: graph element ${ordinal} must be an object`);
      }
      const id = Number(element.id);
      if (!Number.isInteger(id) || id !== ordinal) {
        throw new RangeError(
          `buildRailGateBlob: graph element ${ordinal} id must equal its ordinal`);
      }
      const rawPath = Array.isArray(element.path) ? element.path : [];
      const path = [];
      for (let index = 0; index < rawPath.length; index++) {
        path.push(finitePoint(rawPath[index], `graph element ${ordinal} point ${index}`));
      }
      const world = path.length >= 2
        ? railPolylineToWorld([path], transformValue)
        : null;
      if (path.length >= 2 && (!Array.isArray(world) || world.length === 0)) {
        throw new TypeError(
          `buildRailGateBlob: transform failed for graph element ${ordinal}`);
      }
      const points = world && world.length === 1 ? world[0] : [];
      const next = Array.isArray(element.next) ? element.next : [];
      const prev = Array.isArray(element.prev) ? element.prev : [];
      const nextIds = next.map((value, index) =>
        assertUint32(value, `graph element ${ordinal} next ${index}`));
      const prevIds = prev.map((value, index) =>
        assertUint32(value, `graph element ${ordinal} prev ${index}`));
      for (const target of nextIds.concat(prevIds)) {
        if (target >= elements.length) {
          throw new RangeError(
            `buildRailGateBlob: graph element ${ordinal} edge ${target} out of range`);
        }
      }
      const graphVersion9 = graph.graphVersion === 9;
      if (!graphVersion9 &&
          element.edgeGates !== undefined && element.edgeGates !== null) {
        throw new TypeError(
          `buildRailGateBlob: graph-invalid element ${ordinal} edgeGates ` +
          "require graphVersion 9");
      }
      const nextEdgeGates = graphVersion9
        ? edgeGateList(element, "next", nextIds.length, transformValue, ordinal)
        : Array(nextIds.length).fill(null);
      const prevEdgeGates = graphVersion9
        ? edgeGateList(element, "prev", prevIds.length, transformValue, ordinal)
        : Array(prevIds.length).fill(null);
      for (let child = 0; child < nextEdgeGates.length; child++) {
        if (nextEdgeGates[child] !== null) {
          edgeGateRecords.push({
            source: ordinal, childIndex: child, direction: 0,
            gate: nextEdgeGates[child],
          });
        }
      }
      for (let child = 0; child < prevEdgeGates.length; child++) {
        if (prevEdgeGates[child] !== null) {
          edgeGateRecords.push({
            source: ordinal, childIndex: child, direction: 1,
            gate: prevEdgeGates[child],
          });
        }
      }
      const name = String(element.name == null ? "" : element.name);
      const nameBytes = encoder.encode(name);
      const meshEntryName = element.meshEntry == null
        ? null : String(element.meshEntry);
      const meshEntryIndex = meshEntryName !== null &&
        meshOrdinal.has(meshEntryName)
        ? meshOrdinal.get(meshEntryName) : 0xFFFFFFFF;
      const parent = element.parent == null
        ? 0xFFFFFFFF : assertUint32(element.parent, `graph element ${ordinal} parent`);
      const roadIndex = assertUint32(
        Number.isInteger(element.roadIndex) ? element.roadIndex : 0,
        `graph element ${ordinal} road index`);
      const childIndex = assertUint32(
        Number.isInteger(element.childIndex) ? element.childIndex : 0,
        `graph element ${ordinal} child index`);
      let surfaceId = 0;
      if (element.surface === "highSpeed") surfaceId = 1;
      else if (element.surface === "kazamaspeed01") surfaceId = 2;
      else if (element.surface === "normal") surfaceId = 0;
      else if (element.surface !== null && element.surface !== undefined) {
        throw new RangeError(
          `buildRailGateBlob: graph-invalid element ${ordinal} surface`);
      }
      const surfaceBinding = element.surfaceBinding;
      if (surfaceBinding !== null && surfaceBinding !== undefined &&
          (typeof surfaceBinding !== "string" ||
            !REKART_PHYS_RAIL_SURFACE_BINDING_SET.has(surfaceBinding))) {
        throw new RangeError(
          `buildRailGateBlob: graph-invalid element ${ordinal} surfaceBinding`);
      }
      const gateData = mode === "official"
        ? officialGate(element, ordinal, transformValue)
        : null;
      let finishGate = 0;
      let length = 0;
      if (mode === "official") {
        if (element.finishGate !== true && element.finishGate !== false &&
            element.finishGate !== 0 && element.finishGate !== 1) {
          throw new TypeError(
            `buildRailGateBlob: graph-invalid element ${ordinal} finishGate`);
        }
        finishGate = element.finishGate === true || element.finishGate === 1 ? 1 : 0;
        length = Number(element.length);
        if (!Number.isFinite(length)) {
          throw new TypeError(
            `buildRailGateBlob: graph-invalid element ${ordinal} length`);
        }
      }
      /* Diagnostic mirror of the authoritative name/next/meshEntry fields; C
       * derives HAS_RAIL from the name and does not consume these bits.  The
       * blob round-trip test asserts the consistency. */
      const flags = REKART_PHYS_RAIL_ELEMENT_FLAG_OFFICIAL |
        (element.name && name.includes("rail")
          ? REKART_PHYS_RAIL_ELEMENT_FLAG_HAS_RAIL : 0) |
        (nextIds.length > 1 ? REKART_PHYS_RAIL_ELEMENT_FLAG_BRANCH_FORK : 0) |
        (meshEntryIndex !== 0xFFFFFFFF
          ? REKART_PHYS_RAIL_ELEMENT_FLAG_MESH_MAPPED : 0);
      return {
        id: ordinal,
        name,
        nameBytes,
        points,
        next: nextIds,
        prev: prevIds,
        nextIds,
        prevIds,
        edgeGates: { next: nextEdgeGates, prev: prevEdgeGates },
        flags,
        parent,
        roadIndex,
        childIndex,
        surfaceId,
        meshEntryIndex,
        gateData,
        finishGate,
        length,
      };
    });
    graphPointTotal = graphElements.reduce(
      (sum, element) => sum + element.points.length, 0);
    if (graphPointTotal > REKART_PHYS_RAIL_MAX_GRAPH_POINTS) {
      throw new RangeError("buildRailGateBlob: too many graph points");
    }
    elementTableOffset = entryPointDataOffset + entryPointBytes;
    elementTableBytes = graphElements.length * REKART_PHYS_RAIL_GRAPH_ELEMENT_BYTES;
    nextTableOffset = elementTableOffset + elementTableBytes;
    /* Element-order interleave: each element's next ids, then its prev ids.
     * The parser and C loader use the same canonical cursor. */
    for (const element of graphElements) {
      element.nextOffset = element.nextIds.length > 0
        ? nextTableOffset + edgeValues.length * 4 : 0;
      edgeValues.push(...element.nextIds);
      element.prevOffset = element.prevIds.length > 0
        ? nextTableOffset + edgeValues.length * 4 : 0;
      edgeValues.push(...element.prevIds);
    }
    if (edgeValues.length > REKART_PHYS_RAIL_MAX_GRAPH_EDGES) {
      throw new RangeError("buildRailGateBlob: too many graph edges");
    }
    nextTableBytes = edgeValues.length * 4;
    nameTableOffset = nextTableOffset + nextTableBytes;
    let nameTableSize = 0;
    for (const element of graphElements) {
      if (element.nameBytes.length === 0) {
        element.nameOffset = 0;
        continue;
      }
      element.nameOffset = nameTableOffset + nameTableSize;
      nameTableSize += element.nameBytes.length;
    }
    if (nameTableSize > REKART_PHYS_RAIL_MAX_GRAPH_NAME_BYTES) {
      throw new RangeError("buildRailGateBlob: graph name table too large");
    }
    nameTableBytesPadded = (nameTableSize + 3) & ~3;
    graphPointDataOffset = nameTableOffset + nameTableBytesPadded;
    graphPointBytes = graphPointTotal * 3 * REKART_PHYS_RAIL_STRIDE_BYTES;
    if (mode === "official") {
      gateTableOffset = graphPointDataOffset + graphPointBytes;
      gateTableBytes = graphElements.length * REKART_PHYS_RAIL_GATE_BYTES;
      if (edgeGateRecords.length > REKART_PHYS_RAIL_MAX_GRAPH_EDGE_GATES) {
        throw new RangeError("buildRailGateBlob: too many edge gates");
      }
      if (graph.graphVersion === 9) {
        edgeGateTableOffset = gateTableOffset + gateTableBytes;
        edgeGateTableBytes = edgeGateRecords.length * REKART_PHYS_RAIL_EDGE_GATE_BYTES;
      } else if (edgeGateRecords.length > 0) {
        throw new TypeError(
          "buildRailGateBlob: graph-invalid edge gates without graphVersion 9");
      }
    }
    if (version5) {
      runtimeTableOffset = gateTableOffset + gateTableBytes + edgeGateTableBytes;
      runtimeTableBytes = runtimeInfo.tableBytes;
    }
    graphFlags = REKART_PHYS_RAIL_GRAPH_FLAG_PRESENT |
      REKART_PHYS_RAIL_GRAPH_FLAG_OFFICIAL |
      REKART_PHYS_RAIL_GRAPH_FLAG_PATH_NAMES |
      (mode === "official" ? REKART_PHYS_RAIL_GRAPH_FLAG_GATE_SWEEP : 0);
  }

  const totalBytes = useGraph
    ? graphPointDataOffset + graphPointBytes + gateTableBytes +
      (version9 ? edgeGateTableBytes : 0) + runtimeTableBytes
    : entryPointDataOffset + entryPointBytes;
  if (totalBytes > REKART_PHYS_RAIL_MAX_BLOB_BYTES) {
    throw new RangeError("buildRailGateBlob: blob exceeds capacity");
  }

  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, REKART_PHYS_RAIL_BLOB_MAGIC, true);
  view.setUint32(4, version, true);
  view.setUint32(8, headerBytes, true);
  view.setUint32(12, totalBytes, true);
  view.setUint32(16, railTrackKey(trackId), true);
  view.setUint32(20, names.length, true);
  view.setUint32(24, entryTableOffset, true);
  view.setUint32(28, entryTableBytes, true);
  view.setUint32(32, chunkTableOffset, true);
  view.setUint32(36, chunkTableBytes, true);
  view.setUint32(40, 0, true);
  if (useGraph) {
    view.setUint32(44, graphFlags, true);
    view.setUint32(48, graphElements.length, true);
    view.setUint32(52, elementTableOffset, true);
    view.setUint32(56, elementTableBytes, true);
    view.setUint32(60, nextTableOffset, true);
    view.setUint32(64, nextTableBytes, true);
    view.setUint32(68, nameTableOffset, true);
    view.setUint32(72, nameTableBytesPadded, true);
    view.setUint32(76, graphPointDataOffset, true);
    view.setUint32(80, graphPointBytes, true);
    view.setUint32(84, gateTableOffset, true);
    view.setUint32(88, gateTableBytes, true);
    view.setUint32(92, mode === "official" ? graph.startElementId : 0, true);
    view.setUint32(96, mode === "official" ? graph.finishElementId : 0, true);
    if (version5) {
      view.setUint32(100, version9 ? edgeGateRecords.length : 0, true);
      view.setUint32(104, version9 ? edgeGateTableBytes : 0, true);
      view.setUint32(108, runtimeTableOffset, true);
      view.setUint32(112, runtimeTableBytes, true);
      view.setUint32(116, runtimeInfo.startId, true);
      view.setUint32(120, runtimeInfo.finishId, true);
      view.setUint32(124, runtimeInfo.flags, true);
    } else if (version9) {
      view.setUint32(100, edgeGateRecords.length, true);
      view.setUint32(104, edgeGateTableBytes, true);
      for (let i = 0; i < 5; i++) {
        view.setUint32(108 + i * 4, 0, true);
      }
    } else {
      for (let i = 0; i < 6; i++) {
        view.setUint32(100 + i * 4, 0, true);
      }
    }
  } else {
    for (let i = 0; i < 5; i++) {
      view.setUint32(44 + i * 4, 0, true);
    }
  }

  let chunkCursor = 0;
  let dataCursor = entryPointDataOffset;
  for (let ordinal = 0; ordinal < entryMeta.length; ordinal++) {
    const meta = entryMeta[ordinal];
    const record = entryTableOffset + ordinal * REKART_PHYS_RAIL_ENTRY_BYTES;
    let positionOffset = 0;
    let tangentOffset = 0;
    let upOffset = 0;
    if (meta.pointCount > 0) {
      positionOffset = dataCursor;
      dataCursor += meta.pointCount * REKART_PHYS_RAIL_STRIDE_BYTES;
      tangentOffset = dataCursor;
      dataCursor += meta.pointCount * REKART_PHYS_RAIL_STRIDE_BYTES;
      upOffset = dataCursor;
      dataCursor += meta.pointCount * REKART_PHYS_RAIL_STRIDE_BYTES;
    }
    view.setUint32(record + 0, meta.meshIndex, true);
    view.setUint32(record + 4, ordinal, true);
    view.setUint32(record + 8, meta.pointCount, true);
    view.setUint32(record + 12, positionOffset, true);
    view.setUint32(record + 16, tangentOffset, true);
    view.setUint32(record + 20, upOffset, true);
    view.setUint32(record + 24, REKART_PHYS_RAIL_STRIDE_BYTES, true);
    view.setUint32(record + 28, meta.firstChunk, true);
    view.setUint32(record + 32, meta.chunkCount, true);
    view.setUint32(
      record + 36,
      meta.gate ? REKART_PHYS_RAIL_ENTRY_FLAG_GATE : REKART_PHYS_RAIL_ENTRY_FLAG_NO_GATE,
      true);
    view.setFloat32(record + 40, REKART_PHYS_RAIL_QUERY_RADIUS, true);
    view.setFloat32(record + 44, REKART_PHYS_RAIL_GATE_MIN_DISTANCE, true);
    for (let i = 0; i < 4; i++) {
      view.setUint32(record + 48 + i * 4, 0, true);
    }

    let entryPointCursor = 0;
    for (let ci = 0; ci < meta.polylines.length; ci++) {
      const polyline = meta.polylines[ci];
      const chunkRecord =
        chunkTableOffset + (chunkCursor + ci) * REKART_PHYS_RAIL_CHUNK_BYTES;
      view.setUint32(chunkRecord + 0, entryPointCursor, true);
      view.setUint32(chunkRecord + 4, polyline.length, true);
      view.setUint32(chunkRecord + 8, 0, true);
      view.setUint32(chunkRecord + 12, 0, true);
      for (const point of polyline) {
        const pointOffset =
          entryPointCursor * REKART_PHYS_RAIL_STRIDE_BYTES;
        view.setFloat32(positionOffset + pointOffset + 0, point[0], true);
        view.setFloat32(positionOffset + pointOffset + 4, point[1], true);
        view.setFloat32(positionOffset + pointOffset + 8, point[2], true);
        view.setFloat32(tangentOffset + pointOffset + 0, point[3], true);
        view.setFloat32(tangentOffset + pointOffset + 4, point[4], true);
        view.setFloat32(tangentOffset + pointOffset + 8, point[5], true);
        view.setFloat32(upOffset + pointOffset + 0, point[6], true);
        view.setFloat32(upOffset + pointOffset + 4, point[7], true);
        view.setFloat32(upOffset + pointOffset + 8, point[8], true);
        entryPointCursor += 1;
      }
    }
    meta.positionOffset = positionOffset;
    meta.tangentOffset = tangentOffset;
    meta.upOffset = upOffset;
    meta.flags = meta.gate
      ? REKART_PHYS_RAIL_ENTRY_FLAG_GATE
      : REKART_PHYS_RAIL_ENTRY_FLAG_NO_GATE;
    chunkCursor += meta.chunkCount;
  }
  if (dataCursor !== entryPointDataOffset + entryPointBytes) {
    throw new Error("buildRailGateBlob: internal entry layout mismatch");
  }

  if (useGraph) {
    let edgeCursor = 0;
    for (const element of graphElements) {
      if (element.nextIds.length > 0 &&
          element.nextOffset !== nextTableOffset + edgeCursor * 4) {
        throw new Error("buildRailGateBlob: internal next layout mismatch");
      }
      for (const target of element.nextIds) {
        view.setUint32(nextTableOffset + edgeCursor * 4, target, true);
        edgeCursor += 1;
      }
      if (element.prevIds.length > 0 &&
          element.prevOffset !== nextTableOffset + edgeCursor * 4) {
        throw new Error("buildRailGateBlob: internal prev layout mismatch");
      }
      for (const target of element.prevIds) {
        view.setUint32(nextTableOffset + edgeCursor * 4, target, true);
        edgeCursor += 1;
      }
    }
    if (edgeCursor !== edgeValues.length) {
      throw new Error("buildRailGateBlob: internal edge layout mismatch");
    }
    let nameCursor = 0;
    for (const element of graphElements) {
      if (element.nameBytes.length > 0) {
        if (element.nameOffset !== nameTableOffset + nameCursor) {
          throw new Error("buildRailGateBlob: internal name layout mismatch");
        }
        bytes.set(element.nameBytes, element.nameOffset);
        nameCursor += element.nameBytes.length;
      }
    }
    let pointCursor = graphPointDataOffset;
    for (let ordinal = 0; ordinal < graphElements.length; ordinal++) {
      const element = graphElements[ordinal];
      const count = element.points.length;
      const record = elementTableOffset + ordinal * REKART_PHYS_RAIL_GRAPH_ELEMENT_BYTES;
      let positionOffset = 0;
      let tangentOffset = 0;
      let upOffset = 0;
      if (count > 0) {
        positionOffset = pointCursor;
        pointCursor += count * REKART_PHYS_RAIL_STRIDE_BYTES;
        tangentOffset = pointCursor;
        pointCursor += count * REKART_PHYS_RAIL_STRIDE_BYTES;
        upOffset = pointCursor;
        pointCursor += count * REKART_PHYS_RAIL_STRIDE_BYTES;
        for (let pointIndex = 0; pointIndex < element.points.length; pointIndex++) {
          const point = element.points[pointIndex];
          const pointOffset = pointIndex * REKART_PHYS_RAIL_STRIDE_BYTES;
          view.setFloat32(positionOffset + pointOffset + 0, point[0], true);
          view.setFloat32(positionOffset + pointOffset + 4, point[1], true);
          view.setFloat32(positionOffset + pointOffset + 8, point[2], true);
          view.setFloat32(tangentOffset + pointOffset + 0, point[3], true);
          view.setFloat32(tangentOffset + pointOffset + 4, point[4], true);
          view.setFloat32(tangentOffset + pointOffset + 8, point[5], true);
          view.setFloat32(upOffset + pointOffset + 0, point[6], true);
          view.setFloat32(upOffset + pointOffset + 4, point[7], true);
          view.setFloat32(upOffset + pointOffset + 8, point[8], true);
        }
      }
      view.setUint32(record + 0, element.nameOffset, true);
      view.setUint32(record + 4, element.nameBytes.length, true);
      view.setUint32(record + 8, positionOffset, true);
      view.setUint32(record + 12, count, true);
      view.setUint32(record + 16, tangentOffset, true);
      view.setUint32(record + 20, upOffset, true);
      view.setUint32(record + 24, element.nextOffset, true);
      view.setUint32(record + 28, element.nextIds.length, true);
      view.setUint32(record + 32, element.prevOffset, true);
      view.setUint32(record + 36, element.prevIds.length, true);
      view.setUint32(record + 40, element.flags, true);
      view.setUint32(record + 44, element.parent, true);
      view.setUint32(record + 48, element.roadIndex, true);
      view.setUint32(record + 52, element.childIndex, true);
      view.setUint32(record + 56, element.surfaceId, true);
      view.setUint32(record + 60, element.meshEntryIndex, true);
      element.positionOffset = positionOffset;
      element.tangentOffset = tangentOffset;
      element.upOffset = upOffset;
    }
    if (pointCursor !== graphPointDataOffset + graphPointBytes) {
      throw new Error("buildRailGateBlob: internal graph point layout mismatch");
    }
    if (mode === "official") {
      let gateCursor = gateTableOffset;
      for (let ordinal = 0; ordinal < graphElements.length; ordinal++) {
        const element = graphElements[ordinal];
        const gate = element.gateData.gate;
        for (const triangle of [gate.triA, gate.triB]) {
          for (const point of triangle) {
            view.setFloat32(gateCursor + 0, point[0], true);
            view.setFloat32(gateCursor + 4, point[1], true);
            view.setFloat32(gateCursor + 8, point[2], true);
            gateCursor += 12;
          }
        }
        view.setFloat32(gateCursor + 0, gate.tangent[0], true);
        view.setFloat32(gateCursor + 4, gate.tangent[1], true);
        view.setFloat32(gateCursor + 8, gate.tangent[2], true);
        gateCursor += 12;
        view.setUint32(gateCursor + 0, element.finishGate, true);
        view.setFloat32(gateCursor + 4, element.length, true);
        gateCursor += 8;
      }
      if (version9) {
        let edgeCursor = edgeGateTableOffset;
        for (const record of edgeGateRecords) {
          const gate = record.gate;
          view.setUint32(edgeCursor + 0, record.source, true);
          view.setUint32(edgeCursor + 4, record.childIndex, true);
          view.setUint32(edgeCursor + 8, record.direction, true);
          let gateCursor2 = edgeCursor + REKART_PHYS_RAIL_EDGE_GATE_HEADER_BYTES;
          for (const triangle of [gate.triA, gate.triB]) {
            for (const point of triangle) {
              view.setFloat32(gateCursor2 + 0, point[0], true);
              view.setFloat32(gateCursor2 + 4, point[1], true);
              view.setFloat32(gateCursor2 + 8, point[2], true);
              gateCursor2 += 12;
            }
          }
          view.setFloat32(gateCursor2 + 0, gate.tangent[0], true);
          view.setFloat32(gateCursor2 + 4, gate.tangent[1], true);
          view.setFloat32(gateCursor2 + 8, gate.tangent[2], true);
          gateCursor2 += 12;
          view.setUint32(gateCursor2 + 0, gate.finishGate, true);
          view.setFloat32(gateCursor2 + 4, 0, true);
          edgeCursor += REKART_PHYS_RAIL_EDGE_GATE_BYTES;
        }
        if (edgeCursor !==
            gateTableOffset + gateTableBytes + edgeGateTableBytes) {
          throw new Error("buildRailGateBlob: internal edge gate layout mismatch");
        }
      } else if (gateCursor !== gateTableOffset + gateTableBytes) {
        throw new Error("buildRailGateBlob: internal gate layout mismatch");
      }
      if (version5) {
        let runtimeCursor = runtimeTableOffset;
        for (const record of runtimeInfo.records) {
          view.setUint32(runtimeCursor + 0, record.id, true);
          view.setUint32(runtimeCursor + 4, record.index, true);
          view.setUint32(runtimeCursor + 8, record.sourceKind, true);
          runtimeCursor += REKART_PHYS_RAIL_RUNTIME_RECORD_BYTES;
        }
        if (runtimeCursor !== totalBytes) {
          throw new Error("buildRailGateBlob: internal runtime table layout mismatch");
        }
      } else if ((version9
        ? gateTableOffset + gateTableBytes + edgeGateTableBytes
        : gateTableOffset + gateTableBytes) !== totalBytes) {
        throw new Error("buildRailGateBlob: internal gate layout mismatch");
      }
    } else if (gateTableBytes !== 0) {
      throw new Error("buildRailGateBlob: proxy graph must not carry gates");
    }
  }

  return {
    bytes,
    version,
    trackId: String(trackId == null ? "" : trackId),
    trackKey: railTrackKey(trackId),
    header: useGraph
      ? {
        magic: REKART_PHYS_RAIL_BLOB_MAGIC,
        version,
        headerBytes,
        totalBytes,
        entryTableOffset,
        entryTableBytes,
        chunkTableOffset,
        chunkTableBytes,
        graphFlags,
        elementTableOffset,
        elementTableBytes,
        nextTableOffset,
        nextTableBytes,
        nameTableOffset,
        nameTableBytes: nameTableBytesPadded,
        pointTableOffset: graphPointDataOffset,
        pointTableBytes: graphPointBytes,
        gateTableOffset,
        gateTableBytes,
        edgeGateTableOffset: version9 ? edgeGateTableOffset : 0,
        edgeGateTableBytes: version9 ? edgeGateTableBytes : 0,
        edgeGateCount: version9 ? edgeGateRecords.length : 0,
        startElementId: mode === "official" ? graph.startElementId : null,
        finishElementId: mode === "official" ? graph.finishElementId : null,
        ...(version5 ? {
          runtimeTableOffset,
          runtimeTableBytes,
          runtimeStartElementId: runtimeInfo.startId,
          runtimeFinishElementId: runtimeInfo.finishId,
          runtimeFlags: runtimeInfo.flags,
          runtimeRecordReady: runtimeInfo.ready,
        } : {}),
      }
      : {
        magic: REKART_PHYS_RAIL_BLOB_MAGIC,
        version,
        headerBytes,
        totalBytes,
        entryTableOffset,
        entryTableBytes,
        chunkTableOffset,
        chunkTableBytes,
      },
    entries: entryMeta,
    graph: useGraph
      ? {
        flags: graphFlags,
        graphVersion: mode === "official" ? (version9 ? 9 : 8) : 7,
        edgeBinding: mode === "official"
          ? (version9 ? "target-gate+edge-override" : "target-gate")
          : null,
        startElementId: mode === "official" ? graph.startElementId : null,
        finishElementId: mode === "official" ? graph.finishElementId : null,
        ...(version5 ? {
          runtime: {
            present: true,
            flags: runtimeInfo.flags,
            ready: runtimeInfo.ready,
            tableOffset: runtimeTableOffset,
            tableBytes: runtimeTableBytes,
            startElementId: runtimeInfo.startId === REKART_PHYS_RAIL_RUNTIME_NULL_U32
              ? null : runtimeInfo.startId,
            finishElementId: runtimeInfo.finishId === REKART_PHYS_RAIL_RUNTIME_NULL_U32
              ? null : runtimeInfo.finishId,
            elements: runtimeInfo.records.map((record) => ({
              runtimeElementId: record.idValue,
              runtimeElementIndex: record.indexValue,
              runtimeSourceKind: record.kindValue,
            })),
          },
        } : {}),
        elementCount: graphElements.length,
        elements: graphElements,
      }
      : { flags: 0, elementCount: 0, elements: [] },
    stats: {
      entries: names.length,
      gateEntries: entryMeta.filter((entry) => entry.gate).length,
      noGateEntries: entryMeta.filter((entry) => !entry.gate).length,
      chunks: chunkCount,
      points: totalPoints,
      graphElements: graphElements.length,
      graphPoints: graphPointTotal,
      graphEdges: edgeValues.length,
      graphEdgeGates: edgeGateRecords.length,
      gateBytes: gateTableBytes,
      edgeGateBytes: edgeGateTableBytes,
      runtimeBytes: runtimeTableBytes,
    },
  };
}

function parseError(message) {
  return new TypeError(`parseRailGateBlob: ${message}`);
}

function readU32(view, offset) {
  return view.getUint32(offset, true);
}

function readF32(view, offset) {
  return view.getFloat32(offset, true);
}

function assertZero(view, offset, count, label) {
  for (let i = 0; i < count; i++) {
    if (readU32(view, offset + i * 4) !== 0) {
      throw parseError(`${label} must be zero`);
    }
  }
}

function decodeUtf8(bytes) {
  if (bytes.length === 0) return "";
  return new TextDecoder().decode(bytes);
}

function finiteValues(values, label) {
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw parseError(`${label} non-finite`);
    }
  }
}

/**
 * Parse and validate a canonical RailGateBlobV1, v2 proxy graph, or v3 official gate graph.
 * Decodes each entry back to `polylines` arrays of 9-float vertices and each
 * v2 graph element to a path/name/next/prev view.  Throws TypeError on
 * malformed blobs; the C loader must reject the same set.
 */
export function parseRailGateBlob(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw parseError("expected a Uint8Array");
  }
  if (bytes.length < REKART_PHYS_RAIL_BLOB_HEADER_BYTES) {
    throw parseError("shorter than the 64-byte header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readU32(view, 0) !== REKART_PHYS_RAIL_BLOB_MAGIC) {
    throw parseError("bad magic");
  }
  const version = readU32(view, 4);
  if (version !== REKART_PHYS_RAIL_BLOB_VERSION &&
      version !== REKART_PHYS_RAIL_BLOB_VERSION_V2 &&
      version !== REKART_PHYS_RAIL_BLOB_VERSION_V3 &&
      version !== REKART_PHYS_RAIL_BLOB_VERSION_V4 &&
      version !== REKART_PHYS_RAIL_BLOB_VERSION_V5) {
    throw parseError("bad schema version");
  }
  const headerBytes = readU32(view, 8);
  const expectedHeader =
    version === REKART_PHYS_RAIL_BLOB_VERSION_V3 ||
    version === REKART_PHYS_RAIL_BLOB_VERSION_V4 ||
    version === REKART_PHYS_RAIL_BLOB_VERSION_V5
      ? REKART_PHYS_RAIL_BLOB_HEADER_BYTES_V3
      : (version === REKART_PHYS_RAIL_BLOB_VERSION_V2
        ? REKART_PHYS_RAIL_BLOB_HEADER_BYTES_V2
        : REKART_PHYS_RAIL_BLOB_HEADER_BYTES);
  if (headerBytes !== expectedHeader) {
    throw parseError("bad header_bytes");
  }
  const totalBytes = readU32(view, 12);
  if (totalBytes !== bytes.length) {
    throw parseError("total_bytes does not match the byte length");
  }
  if (totalBytes > REKART_PHYS_RAIL_MAX_BLOB_BYTES) {
    throw parseError("blob exceeds capacity");
  }
  const entryCount = readU32(view, 20);
  const entryTableOffset = readU32(view, 24);
  const entryTableBytes = readU32(view, 28);
  const chunkTableOffset = readU32(view, 32);
  const chunkTableBytes = readU32(view, 36);
  if (entryCount > REKART_PHYS_RAIL_MAX_ENTRIES) {
    throw parseError("entry_count exceeds capacity");
  }
  if (entryTableOffset !== expectedHeader ||
      entryTableBytes !== entryCount * REKART_PHYS_RAIL_ENTRY_BYTES) {
    throw parseError("bad entry table");
  }
  if (chunkTableBytes % REKART_PHYS_RAIL_CHUNK_BYTES !== 0) {
    throw parseError("chunk_table_bytes is not a multiple of 16");
  }
  const chunkCount = chunkTableBytes / REKART_PHYS_RAIL_CHUNK_BYTES;
  if (chunkCount > REKART_PHYS_RAIL_MAX_CHUNKS) {
    throw parseError("chunk_count exceeds capacity");
  }
  if (chunkCount === 0) {
    if (chunkTableOffset !== 0) {
      throw parseError("absent chunk table must have offset 0");
    }
  } else if (chunkTableOffset !== entryTableOffset + entryTableBytes) {
    throw parseError("bad chunk table offset");
  }
  if (readU32(view, 40) !== 0) {
    throw parseError("header flags must be zero");
  }
  const dataStart = entryTableOffset + entryTableBytes + chunkTableBytes;
  const entries = [];
  const chunkViews = [];
  const meshIndices = new Set();
  let expectedChunk = 0;
  let expectedData = dataStart;
  let totalPoints = 0;
  for (let ordinal = 0; ordinal < entryCount; ordinal++) {
    const record = entryTableOffset + ordinal * REKART_PHYS_RAIL_ENTRY_BYTES;
    const meshIndex = readU32(view, record + 0);
    const entryIndex = readU32(view, record + 4);
    const pointCount = readU32(view, record + 8);
    const positionOffset = readU32(view, record + 12);
    const tangentOffset = readU32(view, record + 16);
    const upOffset = readU32(view, record + 20);
    const strideBytes = readU32(view, record + 24);
    const firstChunk = readU32(view, record + 28);
    const entryChunks = readU32(view, record + 32);
    const flags = readU32(view, record + 36);
    const queryRadius = readF32(view, record + 40);
    const gateMinDistance = readF32(view, record + 44);
    if (entryIndex !== ordinal) {
      throw parseError(`entry ${ordinal}: entry_index mismatch`);
    }
    if (meshIndices.has(meshIndex)) {
      throw parseError(`entry ${ordinal}: duplicate mesh_index`);
    }
    meshIndices.add(meshIndex);
    if (strideBytes !== REKART_PHYS_RAIL_STRIDE_BYTES) {
      throw parseError(`entry ${ordinal}: bad stride_bytes`);
    }
    if (pointCount > REKART_PHYS_RAIL_MAX_POINTS ||
        entryChunks > REKART_PHYS_RAIL_MAX_CHUNKS) {
      throw parseError(`entry ${ordinal}: count exceeds capacity`);
    }
    const gate = (flags & REKART_PHYS_RAIL_ENTRY_FLAG_GATE) !== 0;
    const noGate = (flags & REKART_PHYS_RAIL_ENTRY_FLAG_NO_GATE) !== 0;
    if ((flags & ~(REKART_PHYS_RAIL_ENTRY_FLAG_GATE |
                   REKART_PHYS_RAIL_ENTRY_FLAG_NO_GATE)) !== 0 ||
        gate === noGate) {
      throw parseError(`entry ${ordinal}: bad flag classification`);
    }
    if (!Number.isFinite(queryRadius) || queryRadius < 0 ||
        !Number.isFinite(gateMinDistance) || gateMinDistance < 0) {
      throw parseError(`entry ${ordinal}: bad gate metadata`);
    }
    assertZero(view, record + 48, 4, `entry ${ordinal} reserved`);
    const entry = {
      meshIndex,
      entryIndex,
      pointCount,
      positionOffset,
      tangentOffset,
      upOffset,
      strideBytes,
      firstChunk,
      chunkCount: entryChunks,
      flags,
      gate,
      noGate,
      queryRadius,
      gateMinDistance,
      chunks: [],
      polylines: [],
    };
    if (pointCount === 0) {
      if (entryChunks !== 0 || positionOffset !== 0 ||
          tangentOffset !== 0 || upOffset !== 0 || firstChunk !== 0) {
        throw parseError(`entry ${ordinal}: inconsistent empty entry`);
      }
    } else {
      if (entryChunks === 0 || firstChunk !== expectedChunk ||
          positionOffset !== expectedData ||
          tangentOffset !== positionOffset + pointCount * 12 ||
          upOffset !== tangentOffset + pointCount * 12) {
        throw parseError(`entry ${ordinal}: bad point/chunk layout`);
      }
      expectedData = upOffset + pointCount * 12;
      if (expectedData > totalBytes) {
        throw parseError(`entry ${ordinal}: point data out of range`);
      }
      if (expectedChunk + entryChunks > chunkCount) {
        throw parseError(`entry ${ordinal}: chunk range out of range`);
      }
      let expectedPoint = 0;
      for (let ci = 0; ci < entryChunks; ci++) {
        const chunkRecord =
          chunkTableOffset + (expectedChunk + ci) * REKART_PHYS_RAIL_CHUNK_BYTES;
        const firstPoint = readU32(view, chunkRecord + 0);
        const chunkPoints = readU32(view, chunkRecord + 4);
        if (readU32(view, chunkRecord + 8) !== 0 ||
            readU32(view, chunkRecord + 12) !== 0) {
          throw parseError(`entry ${ordinal} chunk ${ci}: reserved nonzero`);
        }
        if (chunkPoints < 2 || firstPoint !== expectedPoint ||
            firstPoint + chunkPoints > pointCount) {
          throw parseError(`entry ${ordinal} chunk ${ci}: bad range`);
        }
        const chunk = { firstPoint, pointCount: chunkPoints };
        chunkViews.push(chunk);
        entry.chunks.push(chunk);
        const polyline = [];
        for (let p = 0; p < chunkPoints; p++) {
          const pointIndex = firstPoint + p;
          const pointOffset = pointIndex * REKART_PHYS_RAIL_STRIDE_BYTES;
          const values = [
            readF32(view, positionOffset + pointOffset + 0),
            readF32(view, positionOffset + pointOffset + 4),
            readF32(view, positionOffset + pointOffset + 8),
            readF32(view, tangentOffset + pointOffset + 0),
            readF32(view, tangentOffset + pointOffset + 4),
            readF32(view, tangentOffset + pointOffset + 8),
            readF32(view, upOffset + pointOffset + 0),
            readF32(view, upOffset + pointOffset + 4),
            readF32(view, upOffset + pointOffset + 8),
          ];
          finiteValues(values, `entry ${ordinal} point ${pointIndex}`);
          polyline.push(values);
        }
        entry.polylines.push(polyline);
        expectedPoint += chunkPoints;
      }
      if (expectedPoint !== pointCount) {
        throw parseError(`entry ${ordinal}: chunks do not cover points`);
      }
      expectedChunk += entryChunks;
      totalPoints += pointCount;
      if (totalPoints > REKART_PHYS_RAIL_MAX_POINTS) {
        throw parseError("total points exceed capacity");
      }
    }
    entries.push(entry);
  }
  if (expectedChunk !== chunkCount) {
    throw parseError("orphan chunk records");
  }

  let graph = { flags: 0, elementCount: 0, elements: [] };
  if (version === REKART_PHYS_RAIL_BLOB_VERSION_V2 ||
      version === REKART_PHYS_RAIL_BLOB_VERSION_V3 ||
      version === REKART_PHYS_RAIL_BLOB_VERSION_V4 ||
      version === REKART_PHYS_RAIL_BLOB_VERSION_V5) {
    const v5 = version === REKART_PHYS_RAIL_BLOB_VERSION_V5;
    const v3 = version === REKART_PHYS_RAIL_BLOB_VERSION_V3 ||
      version === REKART_PHYS_RAIL_BLOB_VERSION_V4 || v5;
    const v4 = version === REKART_PHYS_RAIL_BLOB_VERSION_V4 || v5;
    const graphFlags = readU32(view, 44);
    const elementCount = readU32(view, 48);
    const elementTableOffset = readU32(view, 52);
    const elementTableBytes = readU32(view, 56);
    const nextTableOffset = readU32(view, 60);
    const nextTableBytes = readU32(view, 64);
    const nameTableOffset = readU32(view, 68);
    const nameTableBytes = readU32(view, 72);
    const pointTableOffset = readU32(view, 76);
    const pointTableBytes = readU32(view, 80);
    const gateTableOffset = v3 ? readU32(view, 84) : 0;
    const gateTableBytes = v3 ? readU32(view, 88) : 0;
    const startElementId = v3 ? readU32(view, 92) : 0;
    const finishElementId = v3 ? readU32(view, 96) : 0;
    const edgeGateCount = v4 ? readU32(view, 100) : 0;
    const edgeGateBytes = v4 ? readU32(view, 104) : 0;
    const runtimeTableOffset = v5 ? readU32(view, 108) : 0;
    const runtimeTableBytes = v5 ? readU32(view, 112) : 0;
    const runtimeStartId = v5 ? readU32(view, 116) : null;
    const runtimeFinishId = v5 ? readU32(view, 120) : null;
    const runtimeFlags = v5 ? readU32(view, 124) : 0;
    if (v5) {
      if ((runtimeFlags & ~REKART_PHYS_RAIL_RUNTIME_FLAG_KNOWN) !== 0) {
        throw parseError("bad v5 runtime flags");
      }
    } else if (v4) {
      assertZero(view, 108, 5, "v4 reserved");
    } else if (v3) {
      assertZero(view, 100, 7, "v3 reserved");
    } else {
      assertZero(view, 84, 3, "v2 reserved");
    }
    if ((graphFlags & ~REKART_PHYS_RAIL_GRAPH_FLAG_KNOWN) !== 0) {
      throw parseError("bad graph flags");
    }
    const present = (graphFlags & REKART_PHYS_RAIL_GRAPH_FLAG_PRESENT) !== 0;
    if (!present) {
      if (elementCount !== 0 || elementTableOffset !== 0 ||
          elementTableBytes !== 0 || nextTableOffset !== 0 ||
          nextTableBytes !== 0 || nameTableOffset !== 0 ||
          nameTableBytes !== 0 || pointTableOffset !== 0 ||
          pointTableBytes !== 0 || gateTableOffset !== 0 ||
          gateTableBytes !== 0 || edgeGateCount !== 0 ||
          edgeGateBytes !== 0 || startElementId !== 0 ||
          finishElementId !== 0 ||
          (v5 && (runtimeTableOffset !== 0 || runtimeTableBytes !== 0 ||
            runtimeStartId !== 0xFFFFFFFF ||
            runtimeFinishId !== 0xFFFFFFFF || runtimeFlags !== 0))) {
        throw parseError("absent graph has non-zero section");
      }
      if (expectedData !== totalBytes) {
        throw parseError("trailing bytes after point data");
      }
    } else {
      /* The graph is defined as the official `.1s` order + path names; both
       * writer flags are part of the contract (C requires them too). */
      if ((graphFlags & (REKART_PHYS_RAIL_GRAPH_FLAG_OFFICIAL |
                         REKART_PHYS_RAIL_GRAPH_FLAG_PATH_NAMES)) !==
          (REKART_PHYS_RAIL_GRAPH_FLAG_OFFICIAL |
           REKART_PHYS_RAIL_GRAPH_FLAG_PATH_NAMES)) {
        throw parseError("graph present without official/path-name flags");
      }
      if (elementCount === 0 || elementCount > REKART_PHYS_RAIL_MAX_GRAPH_ELEMENTS) {
        throw parseError("bad graph element_count");
      }
      if (v3 &&
          ((graphFlags & REKART_PHYS_RAIL_GRAPH_FLAG_GATE_SWEEP) === 0 ||
           startElementId >= elementCount || finishElementId >= elementCount)) {
        throw parseError("v3 graph missing gate sweep/start/finish");
      }
      if (!v3 && (graphFlags & REKART_PHYS_RAIL_GRAPH_FLAG_GATE_SWEEP) !== 0) {
        throw parseError("v2 graph must not carry gate sweep");
      }
      if (elementTableOffset !== expectedData ||
          elementTableBytes !== elementCount * REKART_PHYS_RAIL_GRAPH_ELEMENT_BYTES ||
          nextTableOffset !== elementTableOffset + elementTableBytes ||
          nextTableBytes % 4 !== 0 ||
          nameTableOffset !== nextTableOffset + nextTableBytes ||
          nameTableBytes % 4 !== 0 ||
          pointTableOffset !== nameTableOffset + nameTableBytes ||
          pointTableBytes % (3 * REKART_PHYS_RAIL_STRIDE_BYTES) !== 0) {
        throw parseError("bad graph section layout");
      }
      if (v3) {
        const expectedGateOffset = pointTableOffset + pointTableBytes;
        if (gateTableOffset !== expectedGateOffset ||
            gateTableBytes !== elementCount * REKART_PHYS_RAIL_GATE_BYTES) {
          throw parseError("bad v3 gate table layout");
        }
        if (v4) {
          if (edgeGateCount > REKART_PHYS_RAIL_MAX_GRAPH_EDGE_GATES ||
              edgeGateBytes !==
                edgeGateCount * REKART_PHYS_RAIL_EDGE_GATE_BYTES ||
              (!v5 &&
                gateTableOffset + gateTableBytes + edgeGateBytes !== totalBytes)) {
            throw parseError("bad v4 edge gate table layout");
          }
        } else if (gateTableOffset + gateTableBytes !== totalBytes) {
          throw parseError("bad v3 gate table layout");
        }
      }
      if (nextTableBytes / 4 > REKART_PHYS_RAIL_MAX_GRAPH_EDGES ||
          nameTableBytes > REKART_PHYS_RAIL_MAX_GRAPH_NAME_BYTES ||
          pointTableBytes / (3 * REKART_PHYS_RAIL_STRIDE_BYTES) >
            REKART_PHYS_RAIL_MAX_GRAPH_POINTS) {
        throw parseError("graph section exceeds capacity");
      }
      if (v3) {
        if (gateTableOffset !== pointTableOffset + pointTableBytes) {
          throw parseError("v3 gate table does not follow the point table");
        }
      } else if (pointTableOffset + pointTableBytes !== totalBytes) {
        throw parseError("graph point table does not end the blob");
      }
      let runtime = null;
      if (v5) {
        const graphSectionsEnd =
          gateTableOffset + gateTableBytes + edgeGateBytes;
        const tablePresent =
          (runtimeFlags & REKART_PHYS_RAIL_RUNTIME_FLAG_TABLE_PRESENT) !== 0;
        if (!tablePresent) {
          if (runtimeTableOffset !== 0 || runtimeTableBytes !== 0 ||
              runtimeFlags !== 0 || runtimeStartId !== 0xFFFFFFFF ||
              runtimeFinishId !== 0xFFFFFFFF ||
              graphSectionsEnd !== totalBytes) {
            throw parseError("bad v5 absent runtime table layout");
          }
          runtime = {
            present: false,
            flags: 0,
            ready: false,
            tableOffset: 0,
            tableBytes: 0,
            startId: null,
            finishId: null,
            records: Array(elementCount).fill(null).map(() => ({
              id: null,
              index: null,
              sourceKind: null,
            })),
          };
        } else {
          if (runtimeTableBytes !==
                elementCount * REKART_PHYS_RAIL_RUNTIME_RECORD_BYTES ||
              runtimeTableOffset % 4 !== 0 ||
              runtimeTableOffset !== graphSectionsEnd ||
              runtimeTableOffset + runtimeTableBytes !== totalBytes) {
            throw parseError("bad v5 runtime table layout");
          }
          const records = [];
          for (let i = 0; i < elementCount; i++) {
            const record = runtimeTableOffset +
              i * REKART_PHYS_RAIL_RUNTIME_RECORD_BYTES;
            const id = readU32(view, record + 0);
            const index = readU32(view, record + 4);
            const kind = readU32(view, record + 8);
            if (id === 0xFFFFFFFF || index === 0xFFFFFFFF) {
              if (id !== 0xFFFFFFFF || index !== 0xFFFFFFFF || kind !== 0) {
                throw parseError(`runtime element ${i}: bad null record`);
              }
              records.push({ id: null, index: null, sourceKind: null });
            } else if (kind === REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_ROAD) {
              records.push({ id, index, sourceKind: "road" });
            } else if (kind ===
                REKART_PHYS_RAIL_RUNTIME_SOURCE_KIND_BRANCH_MERGE) {
              records.push({ id, index, sourceKind: "branchMerge" });
            } else {
              throw parseError(`runtime element ${i}: bad source kind`);
            }
          }
          if ((runtimeFlags &
              REKART_PHYS_RAIL_RUNTIME_FLAG_RECORD_READY) !== 0) {
            if ((runtimeFlags &
                (REKART_PHYS_RAIL_RUNTIME_FLAG_HAS_EXTRA_NATIVE_ELEMENTS |
                 REKART_PHYS_RAIL_RUNTIME_FLAG_MAPPING_UNAVAILABLE)) !== 0) {
              throw parseError("v5 ready table has extra/mapping-unavailable flag");
            }
            const seen = new Set();
            for (let i = 0; i < elementCount; i++) {
              const record = records[i];
              if (record.id === null || record.index === null ||
                  record.index >= elementCount || record.index < 0 ||
                  seen.has(record.index)) {
                throw parseError(`runtime element ${i}: ready table not a permutation`);
              }
              seen.add(record.index);
            }
            if (runtimeStartId === 0xFFFFFFFF ||
                runtimeFinishId === 0xFFFFFFFF ||
                records[startElementId].id !== runtimeStartId ||
                records[finishElementId].id !== runtimeFinishId) {
              throw parseError("v5 ready table start/finish mismatch");
            }
          }
          runtime = {
            present: true,
            flags: runtimeFlags,
            ready: (runtimeFlags &
              REKART_PHYS_RAIL_RUNTIME_FLAG_RECORD_READY) !== 0,
            tableOffset: runtimeTableOffset,
            tableBytes: runtimeTableBytes,
            startId: runtimeStartId === 0xFFFFFFFF ? null : runtimeStartId,
            finishId: runtimeFinishId === 0xFFFFFFFF ? null : runtimeFinishId,
            records,
          };
        }
      }
      const elements = [];
      const graphPointCount = pointTableBytes / (3 * REKART_PHYS_RAIL_STRIDE_BYTES);
      let expectedGraphPoint = 0;
      let expectedName = 0;
      let expectedNextEdge = 0;
      const readGate = (offset, label) => {
        const triangles = [];
        for (let triangle = 0; triangle < 2; triangle++) {
          const vertices = [];
          for (let vertex = 0; vertex < 3; vertex++) {
            const base = offset + (triangle * 3 + vertex) * 12;
            const point = [
              readF32(view, base + 0),
              readF32(view, base + 4),
              readF32(view, base + 8),
            ];
            finiteValues(point, label);
            vertices.push(point);
          }
          triangles.push(vertices);
        }
        const tangentOffset = offset + 72;
        const tangent = [
          readF32(view, tangentOffset + 0),
          readF32(view, tangentOffset + 4),
          readF32(view, tangentOffset + 8),
        ];
        finiteValues(tangent, `${label} tangent`);
        return { triA: triangles[0], triB: triangles[1], tangent };
      };
      for (let ordinal = 0; ordinal < elementCount; ordinal++) {
        const record = elementTableOffset +
          ordinal * REKART_PHYS_RAIL_GRAPH_ELEMENT_BYTES;
        const nameOffset = readU32(view, record + 0);
        const nameBytes = readU32(view, record + 4);
        const positionOffset = readU32(view, record + 8);
        const pointCount = readU32(view, record + 12);
        const tangentOffset = readU32(view, record + 16);
        const upOffset = readU32(view, record + 20);
        const nextOffset = readU32(view, record + 24);
        const nextCount = readU32(view, record + 28);
        const prevOffset = readU32(view, record + 32);
        const prevCount = readU32(view, record + 36);
        const flags = readU32(view, record + 40);
        const parent = readU32(view, record + 44);
        const roadIndex = readU32(view, record + 48);
        const childIndex = readU32(view, record + 52);
        const surfaceId = readU32(view, record + 56);
        const meshEntryIndex = readU32(view, record + 60);
        if ((flags & ~REKART_PHYS_RAIL_ELEMENT_FLAG_KNOWN) !== 0 ||
            surfaceId > 3 ||
            (parent !== 0xFFFFFFFF && parent >= elementCount) ||
            (meshEntryIndex !== 0xFFFFFFFF && meshEntryIndex >= entryCount)) {
          throw parseError(`graph element ${ordinal}: bad metadata`);
        }
        if (pointCount > REKART_PHYS_RAIL_MAX_GRAPH_POINTS) {
          throw parseError(`graph element ${ordinal}: too many points`);
        }
        let name = "";
        if (nameBytes > 0) {
          if (nameOffset < nameTableOffset ||
              nameOffset + nameBytes > nameTableOffset + nameTableBytes ||
              nameOffset !== nameTableOffset + expectedName) {
            throw parseError(`graph element ${ordinal}: bad name range`);
          }
          name = decodeUtf8(
            bytes.subarray(nameOffset, nameOffset + nameBytes));
          expectedName += nameBytes;
        } else if (nameOffset !== 0) {
          throw parseError(`graph element ${ordinal}: empty name offset`);
        }
        if (pointCount === 0) {
          if (positionOffset !== 0 || tangentOffset !== 0 || upOffset !== 0) {
            throw parseError(`graph element ${ordinal}: empty points`);
          }
        } else {
          if (positionOffset !== pointTableOffset +
                expectedGraphPoint * REKART_PHYS_RAIL_STRIDE_BYTES * 3 ||
              tangentOffset !== positionOffset + pointCount * 12 ||
              upOffset !== tangentOffset + pointCount * 12) {
            throw parseError(`graph element ${ordinal}: bad point layout`);
          }
          expectedGraphPoint += pointCount;
          if (expectedGraphPoint > graphPointCount) {
            throw parseError(`graph element ${ordinal}: point range`);
          }
          for (let point = 0; point < pointCount; point++) {
            const offset = point * REKART_PHYS_RAIL_STRIDE_BYTES;
            finiteValues([
              readF32(view, positionOffset + offset + 0),
              readF32(view, positionOffset + offset + 4),
              readF32(view, positionOffset + offset + 8),
            ], `graph element ${ordinal} point ${point}`);
            finiteValues([
              readF32(view, tangentOffset + offset + 0),
              readF32(view, tangentOffset + offset + 4),
              readF32(view, tangentOffset + offset + 8),
            ], `graph element ${ordinal} tangent ${point}`);
            finiteValues([
              readF32(view, upOffset + offset + 0),
              readF32(view, upOffset + offset + 4),
              readF32(view, upOffset + offset + 8),
            ], `graph element ${ordinal} up ${point}`);
          }
        }
        const next = [];
        const prev = [];
        if (nextCount > 0) {
          if (nextOffset !== nextTableOffset + expectedNextEdge * 4 ||
              nextOffset + nextCount * 4 > nextTableOffset + nextTableBytes) {
            throw parseError(`graph element ${ordinal}: bad next range`);
          }
          for (let index = 0; index < nextCount; index++) {
            const target = readU32(view, nextOffset + index * 4);
            if (target >= elementCount) {
              throw parseError(`graph element ${ordinal}: next out of range`);
            }
            next.push(target);
          }
          expectedNextEdge += nextCount;
        } else if (nextOffset !== 0) {
          throw parseError(`graph element ${ordinal}: empty next offset`);
        }
        if (prevCount > 0) {
          if (prevOffset < nextTableOffset ||
              prevOffset + prevCount * 4 > nextTableOffset + nextTableBytes ||
              prevOffset !== nextTableOffset + expectedNextEdge * 4) {
            throw parseError(`graph element ${ordinal}: bad prev range`);
          }
          for (let index = 0; index < prevCount; index++) {
            const target = readU32(view, prevOffset + index * 4);
            if (target >= elementCount) {
              throw parseError(`graph element ${ordinal}: prev out of range`);
            }
            prev.push(target);
          }
          expectedNextEdge += prevCount;
        } else if (prevOffset !== 0) {
          throw parseError(`graph element ${ordinal}: empty prev offset`);
        }
        const points = [];
        for (let point = 0; point < pointCount; point++) {
          const offset = point * REKART_PHYS_RAIL_STRIDE_BYTES;
          points.push([
            readF32(view, positionOffset + offset + 0),
            readF32(view, positionOffset + offset + 4),
            readF32(view, positionOffset + offset + 8),
            readF32(view, tangentOffset + offset + 0),
            readF32(view, tangentOffset + offset + 4),
            readF32(view, tangentOffset + offset + 8),
            readF32(view, upOffset + offset + 0),
            readF32(view, upOffset + offset + 4),
            readF32(view, upOffset + offset + 8),
          ]);
        }
        let pathLength = 0;
        for (let point = 0; point + 1 < points.length; point++) {
          const dx = points[point + 1][0] - points[point][0];
          const dy = points[point + 1][1] - points[point][1];
          const dz = points[point + 1][2] - points[point][2];
          pathLength += Math.hypot(dx, dy, dz);
        }
        const element = {
          id: ordinal,
          name,
          nameBytes,
          points,
          pathLength,
          next,
          prev,
          flags,
          parent: parent === 0xFFFFFFFF ? null : parent,
          roadIndex,
          childIndex,
          surfaceId,
          meshEntryIndex: meshEntryIndex === 0xFFFFFFFF
            ? null : meshEntryIndex,
          meshIndex: meshEntryIndex === 0xFFFFFFFF
            ? null : entries[meshEntryIndex].meshIndex,
        };
        if (v3) {
          const gateRecord = gateTableOffset + ordinal * REKART_PHYS_RAIL_GATE_BYTES;
          element.gate = readGate(gateRecord + 0,
            `graph element ${ordinal} gate`);
          const finishGate = readU32(view, gateRecord + 84);
          const length = readF32(view, gateRecord + 88);
          if (finishGate > 1 || !Number.isFinite(length) || length < 0) {
            throw parseError(`graph element ${ordinal}: bad finishGate/length`);
          }
          element.finishGate = finishGate === 1;
          element.length = length;
        }
        element.edgeGates = v4
          ? {
            next: Array(element.next.length).fill(null),
            prev: Array(element.prev.length).fill(null),
          }
          : null;
        elements.push(element);
      }
      const edgeGateRecords = [];
      if (v4) {
        const seen = new Set();
        for (let index = 0; index < edgeGateCount; index++) {
          const record = gateTableOffset + gateTableBytes +
            index * REKART_PHYS_RAIL_EDGE_GATE_BYTES;
          const source = readU32(view, record + 0);
          const childIndex = readU32(view, record + 4);
          const direction = readU32(view, record + 8);
          if (source >= elementCount || direction > 1) {
            throw parseError(`edge gate ${index}: bad source/direction`);
          }
          const element = elements[source];
          const edges = direction === 0 ? element.next : element.prev;
          if (childIndex >= edges.length) {
            throw parseError(`edge gate ${index}: child index out of range`);
          }
          const key = `${source}:${direction}:${childIndex}`;
          if (seen.has(key)) {
            throw parseError(`edge gate ${index}: duplicate edge`);
          }
          seen.add(key);
          const gateOffset = record + REKART_PHYS_RAIL_EDGE_GATE_HEADER_BYTES;
          const gate = readGate(gateOffset, `edge gate ${index}`);
          const finishGate = readU32(view, gateOffset + 84);
          const length = readF32(view, gateOffset + 88);
          if (finishGate > 1 || !Number.isFinite(length) || length < 0) {
            throw parseError(`edge gate ${index}: bad finishGate/length`);
          }
          const parsed = {
            source,
            childIndex,
            direction,
            gate,
            finishGate: finishGate === 1,
            length,
          };
          edgeGateRecords.push(parsed);
          (direction === 0 ? element.edgeGates.next : element.edgeGates.prev)
            [childIndex] = parsed;
        }
      }
      if (expectedName > nameTableBytes) {
        throw parseError("graph name table exceeds its section");
      }
      /* C `rail_validate` accepts the 1-3 byte zero padding and rejects any
       * non-zero padding (`rail_all_zero`); keep the JS reader on the same
       * reject set. */
      for (let padding = expectedName; padding < nameTableBytes; padding++) {
        if (bytes[nameTableOffset + padding] !== 0) {
          throw parseError("graph name table padding must be zero");
        }
      }
      if (expectedNextEdge !== nextTableBytes / 4) {
        throw parseError("graph edge table not fully covered");
      }
      if (expectedGraphPoint !== graphPointCount) {
        throw parseError("graph point table not fully covered");
      }
      if (v5) {
        for (let ordinal = 0; ordinal < elementCount; ordinal++) {
          elements[ordinal].runtimeElementId = runtime.records[ordinal].id;
          elements[ordinal].runtimeElementIndex = runtime.records[ordinal].index;
          elements[ordinal].runtimeSourceKind =
            runtime.records[ordinal].sourceKind;
        }
      }
      const graphVersionV5 = v5 ? (edgeGateCount > 0 ? 9 : 8) : null;
      graph = {
        flags: graphFlags,
        graphVersion: v5 ? graphVersionV5 : (v4 ? 9 : (v3 ? 8 : 7)),
        edgeBinding: v5
          ? (graphVersionV5 === 9
            ? "target-gate+edge-override" : "target-gate")
          : (v4
            ? "target-gate+edge-override"
            : (v3 ? "target-gate" : null)),
        startElementId: v3 ? startElementId : null,
        finishElementId: v3 ? finishElementId : null,
        gateTableOffset,
        gateTableBytes,
        edgeGateTableOffset: v4 ? gateTableOffset + gateTableBytes : 0,
        edgeGateTableBytes: v4 ? edgeGateBytes : 0,
        edgeGateCount: v4 ? edgeGateCount : 0,
        edgeGates: edgeGateRecords,
        ...(v5 ? {
          runtime: {
            present: runtime.present,
            flags: runtime.flags,
            ready: runtime.ready,
            tableOffset: runtime.tableOffset,
            tableBytes: runtime.tableBytes,
            startElementId: runtime.startId,
            finishElementId: runtime.finishId,
            elements: runtime.records,
          },
        } : {}),
        elementCount,
        elements,
      };
    }
  } else {
    assertZero(view, 44, 5, "v1 reserved");
    if (expectedData !== totalBytes) {
      throw parseError("trailing bytes after point data");
    }
  }

  return {
    schema: REKART_PHYS_RAIL_BLOB_SCHEMA,
    magic: REKART_PHYS_RAIL_BLOB_MAGIC,
    version,
    headerBytes,
    totalBytes,
    trackId: readU32(view, 16),
    entryCount,
    entryTableOffset,
    entryTableBytes,
    chunkTableOffset,
    chunkTableBytes,
    chunkCount,
    entries,
    chunks: chunkViews,
    graph,
    stats: {
      entries: entryCount,
      gateEntries: entries.filter((entry) => entry.gate).length,
      noGateEntries: entries.filter((entry) => entry.noGate).length,
      chunks: chunkCount,
      points: totalPoints,
      graphElements: graph.elements.length,
      graphPoints: graph.elements.reduce(
        (sum, element) => sum + element.points.length, 0),
      graphEdgeGates: graph.edgeGateCount || 0,
      gateBytes: graph.gateTableBytes || 0,
      edgeGateBytes: graph.edgeGateTableBytes || 0,
    },
  };
}
