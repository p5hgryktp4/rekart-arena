/*
 * ReKart Arena — Data-First Pure-Physics Track World & In-Sandbox Geometry Engine
 *
 * Single source of truth shared across:
 *   - `arena/byoa/track-runtime.mjs` (static collision + event mesh & branching course graph extraction)
 *   - `WebClient/public/engine/arena-engine-adapter.js` (per-step dynamic world snapshots)
 *   - `arena/cli/verify-sampler-worker.mjs` (isolated local verification under 5 ms unified E2E budget @ 16 ms)
 *   - `arena/judge/sandbox-worker.mjs` (1-Car-1-Sandbox Open Judge worker, zero per-step IPC)
 *   - `arena/dashboard/replay-runner.mjs` & `arena/starter-kit/03_rl_vecenv/vec_env.mjs`
 *
 * Design principles:
 *   - Pure anonymized physics geometry only (zero RGB/pixels, zero UVs, zero textures, zero raw asset names).
 *   - Static mesh includes only physics-collidable surfaces + event trigger surfaces (strips decorative props).
 *   - Full branching `courseGraph` (all forks, shortcuts, gate bounds/widths) alongside backward-compatible `routeSections`.
 *   - Opt-in dynamic obstacle triangles (default sends compact per-obstacle AABBs + velocities; subscribing delivers exact triangles).
 *   - Lazy flat-array BVH built inside the sandbox ONLY when a spatial query helper is actually called (0 ms / 0 B cost for zero-ray samplers).
 *   - No single-nearest-hit restriction: supports all-hits rays, multi-layer heightfields, sphere overlap, AABB triangle queries, nearest-point queries, and branching course queries.
 *
 * Zero external dependencies; runs identically in Node.js and browsers.
 */

import {
  REKART_PHYS_SPECIAL_SURFACE,
  REKART_PHYS_SURFACE_CODE,
  REKART_PHYS_SURFACE_EVENT,
  specialSurfaceFromName,
  surfaceCodeFromName,
} from "./rekart-phys-rules.js";

export const ARENA_WORLD_SCHEMA = "rekart-arena-track-world/v3";
export const ARENA_DYNAMIC_WORLD_SCHEMA = "rekart-arena-dynamic-world/v1";

export const ARENA_GEOMETRY_LAYER = Object.freeze({
  STATIC_COLLISION: 1 << 0,
  STATIC_EVENT: 1 << 1,
  MOVABLE_SURFACE: 1 << 2,
  DYNAMIC_OBSTACLE: 1 << 3,
  DYNAMIC_EVENT: 1 << 4,
  ALL_COLLIDABLE: (1 << 0) | (1 << 2) | (1 << 3),
  ALL_EVENTS: (1 << 1) | (1 << 4),
  ALL: 0x1f,
});

export const ARENA_SURFACE_CODE = REKART_PHYS_SURFACE_CODE;
export const ARENA_SPECIAL_SURFACE = REKART_PHYS_SPECIAL_SURFACE;
export const ARENA_SURFACE_EVENT = REKART_PHYS_SURFACE_EVENT;

export const ARENA_RAIL_SURFACE = Object.freeze({
  NONE: 0,
  HIGH_SPEED: 1,
  SPECIAL_SPEED: 2,
});

export const ARENA_RAY_FLAGS = Object.freeze({
  NONE: 0,
  BACKFACE_CULL: 1 << 0,
  VERTICAL_GATE: 1 << 1,
});

const KTRK_HEADER_BYTES = 44;
const KTRK_MESH_HEADER_BYTES = 204;
const KTRK_VERTEX_BYTES = 20;
const KTRK_MESH_FLAG_COLLIDABLE = 0x00000001;

const RAIL_SURFACE_NAME_TO_ID = Object.freeze({
  highSpeed: ARENA_RAIL_SURFACE.HIGH_SPEED,
  kazamaspeed01: ARENA_RAIL_SURFACE.SPECIAL_SPEED,
});

const VERTICAL_GATE_COS_MIN = 0.65; // mirrors surface-event vertical gate (|normal.z| >= 0.65)

// ---------------------------------------------------------------------------
// Helpers: coordinate transform, rail surface enum, precompute subscribe
// ---------------------------------------------------------------------------

function rawPointToWorldF32(x, y, z, transform) {
  const cx = Math.fround(Number(transform && transform.centerX) || 0);
  const cy = Math.fround(Number(transform && transform.centerY) || 0);
  const gz = Math.fround(Number(transform && transform.groundZ) || 0);
  const mirrorX = Boolean(transform && transform.mirrorX);
  const fx = Math.fround(Number(x) || 0);
  const fy = Math.fround(Number(y) || 0);
  const fz = Math.fround(Number(z) || 0);
  const wx = mirrorX ? Math.fround(cx - fx) : Math.fround(fx - cx);
  const wy = Math.fround(fy - cy);
  const wz = Math.fround(fz - gz);
  return [wx, wy, wz];
}

function rawDirToWorld(dx, dy, dz, mirrorX) {
  const x = mirrorX ? -(Number(dx) || 0) : (Number(dx) || 0);
  const y = Number(dy) || 0;
  const z = Number(dz) || 0;
  const len = Math.hypot(x, y, z);
  if (!(len > 1e-12)) return [0, 1, 0];
  return [x / len, y / len, z / len];
}

function resolveRailSurfaceId(val) {
  if (Number.isInteger(val) && val >= 0) return val;
  if (typeof val === "string" && Object.prototype.hasOwnProperty.call(RAIL_SURFACE_NAME_TO_ID, val)) {
    return RAIL_SURFACE_NAME_TO_ID[val];
  }
  return ARENA_RAIL_SURFACE.NONE;
}

export function normalizePrecomputeResult(preRes) {
  let cacheBytes = 0;
  const subscribe = {
    dynamicObstacleTriangles: false,
    movableSurfaces: true,
    eventZones: true,
  };
  if (!preRes || typeof preRes !== "object") {
    return { cacheBytes, subscribe };
  }
  if (ArrayBuffer.isView(preRes)) {
    cacheBytes = preRes.byteLength;
    return { cacheBytes, subscribe };
  }
  if (preRes instanceof ArrayBuffer) {
    cacheBytes = preRes.byteLength;
    return { cacheBytes, subscribe };
  }
  if (Number.isFinite(preRes.cacheBytes) && preRes.cacheBytes >= 0) {
    cacheBytes = preRes.cacheBytes;
  }
  const sub = preRes.subscribe;
  if (sub === true || sub === "all") {
    subscribe.dynamicObstacleTriangles = true;
    subscribe.movableSurfaces = true;
    subscribe.eventZones = true;
  } else if (sub && typeof sub === "object") {
    if (sub.dynamicObstacleTriangles === true || sub.fullDynamicGeometry === true || sub.dynamicTriangles === true) {
      subscribe.dynamicObstacleTriangles = true;
    }
    if (sub.movableSurfaces === false) subscribe.movableSurfaces = false;
    if (sub.eventZones === false) subscribe.eventZones = false;
  }
  return { cacheBytes, subscribe };
}

// ---------------------------------------------------------------------------
// Anonymized Full Branching Course Graph Extractor
// ---------------------------------------------------------------------------

export function extractAnonymizedCourseGraph(graphJson, transform) {
  if (!graphJson || !Array.isArray(graphJson.elements) || graphJson.elements.length === 0) {
    return null;
  }
  const mirrorX = Boolean(transform && transform.mirrorX);
  const rawEls = graphJson.elements;
  const prevSets = Array.from({ length: rawEls.length }, () => new Set());

  for (let i = 0; i < rawEls.length; i += 1) {
    const el = rawEls[i];
    if (!el) continue;
    const nextList = Array.isArray(el.next)
      ? el.next.filter((n) => Number.isInteger(n) && n >= 0 && n < rawEls.length)
      : (Number.isInteger(el.childIndex) && el.childIndex >= 0 && el.childIndex < rawEls.length
        ? [el.childIndex]
        : []);
    for (let k = 0; k < nextList.length; k += 1) {
      prevSets[nextList[k]].add(i);
    }
  }

  const elements = new Array(rawEls.length);
  for (let i = 0; i < rawEls.length; i += 1) {
    const el = rawEls[i] || {};
    const next = Array.isArray(el.next)
      ? el.next.filter((n) => Number.isInteger(n) && n >= 0 && n < rawEls.length)
      : (Number.isInteger(el.childIndex) && el.childIndex >= 0 && el.childIndex < rawEls.length
        ? [el.childIndex]
        : []);
    const prev = [...prevSets[i]].sort((a, b) => a - b);

    const points = [];
    if (Array.isArray(el.path)) {
      for (let p = 0; p < el.path.length; p += 1) {
        const pt = el.path[p];
        if (!Array.isArray(pt) || pt.length < 3) continue;
        points.push(rawPointToWorldF32(pt[0], pt[1], pt[2], transform));
      }
    }

    let gate = null;
    if (el.gate && typeof el.gate === "object") {
      const triA = Array.isArray(el.gate.triA) && el.gate.triA.length === 3
        ? el.gate.triA.map((p) => rawPointToWorldF32(p[0], p[1], p[2], transform))
        : null;
      const triB = Array.isArray(el.gate.triB) && el.gate.triB.length === 3
        ? el.gate.triB.map((p) => rawPointToWorldF32(p[0], p[1], p[2], transform))
        : null;
      const verts = [];
      if (triA) verts.push(...triA);
      if (triB) verts.push(...triB);
      if (verts.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let maxZ = -Infinity;
        let sx = 0;
        let sy = 0;
        let sz = 0;
        for (let v = 0; v < verts.length; v += 1) {
          const p = verts[v];
          sx += p[0];
          sy += p[1];
          sz += p[2];
          if (p[0] < minX) minX = p[0];
          if (p[1] < minY) minY = p[1];
          if (p[2] < minZ) minZ = p[2];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] > maxY) maxY = p[1];
          if (p[2] > maxZ) maxZ = p[2];
        }
        const tangent = Array.isArray(el.gate.tangent) && el.gate.tangent.length >= 3
          ? rawDirToWorld(el.gate.tangent[0], el.gate.tangent[1], el.gate.tangent[2], mirrorX)
          : [0, 1, 0];
        // Horizontal span across gate vertices perpendicular to tangent gives true road/gate width.
        let rightX = tangent[1];
        let rightY = -tangent[0];
        const rLen = Math.hypot(rightX, rightY);
        if (rLen > 1e-6) {
          rightX /= rLen;
          rightY /= rLen;
        } else {
          rightX = 1;
          rightY = 0;
        }
        let minProj = Infinity;
        let maxProj = -Infinity;
        for (let v = 0; v < verts.length; v += 1) {
          const proj = verts[v][0] * rightX + verts[v][1] * rightY;
          if (proj < minProj) minProj = proj;
          if (proj > maxProj) maxProj = proj;
        }
        gate = {
          center: [sx / verts.length, sy / verts.length, sz / verts.length],
          tangent,
          min: [minX, minY, minZ],
          max: [maxX, maxY, maxZ],
          width: Math.max(0, maxProj - minProj),
          triA,
          triB,
        };
      }
    }

    if (points.length === 0 && gate) {
      points.push(gate.center);
    }

    const flags = el.flags && typeof el.flags === "object" ? el.flags : {};
    const isPortal = Boolean(
      el.isPortal === true ||
      flags.isPortal === true ||
      (typeof el.name === "string" && (el.name === "warpnext" || el.name.startsWith("warpnext:")))
    );
    elements[i] = {
      id: Number.isInteger(el.id) ? el.id : i,
      next,
      prev,
      finishGate: Boolean(el.finishGate),
      isPortal,
      branchFork: Boolean(flags.branchFork || next.length > 1),
      hasRail: Boolean(flags.hasRail),
      length: Number.isFinite(Number(el.length)) ? Number(el.length) : 0,
      roadIndex: Number.isInteger(el.roadIndex) ? el.roadIndex : 0,
      points,
      gate,
    };
  }

  let resetTriangles = new Float32Array(0);
  if (Array.isArray(graphJson.resetTriangles) && graphJson.resetTriangles.length > 0) {
    const rtris = [];
    for (let i = 0; i < graphJson.resetTriangles.length; i += 1) {
      const rt = graphJson.resetTriangles[i];
      const verts = Array.isArray(rt) ? rt : (rt && Array.isArray(rt.verts) ? rt.verts : null);
      if (!verts || verts.length < 3) continue;
      const a = rawPointToWorldF32(verts[0][0], verts[0][1], verts[0][2], transform);
      const b = rawPointToWorldF32(verts[1][0], verts[1][1], verts[1][2], transform);
      const c = rawPointToWorldF32(verts[2][0], verts[2][1], verts[2][2], transform);
      if (mirrorX) {
        rtris.push(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
      } else {
        rtris.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      }
    }
    resetTriangles = Float32Array.from(rtris);
  }

  const startElementId =
    Number.isInteger(graphJson.startElementId) &&
    graphJson.startElementId >= 0 &&
    graphJson.startElementId < elements.length
      ? graphJson.startElementId
      : 0;
  const finishElementId =
    Number.isInteger(graphJson.finishElementId) &&
    graphJson.finishElementId >= 0 &&
    graphJson.finishElementId < elements.length
      ? graphJson.finishElementId
      : startElementId;

  return {
    startElementId,
    finishElementId,
    elementCount: elements.length,
    elements,
    resetTriangles,
  };
}

// ---------------------------------------------------------------------------
// Static Track World Extractor (Physics-Collidable + Event Surfaces ONLY)
// ---------------------------------------------------------------------------

export function extractStaticTrackWorld({
  trackId = "unknown_track",
  ktkzRawBytes = null,
  transform = null,
  meshProperties = [],
  graphJson = null,
  routeSections = [],
  startPose = null,
  laps = 2,
  corridorHalfWidth = undefined,
} = {}) {
  const propByMesh = new Map();
  if (Array.isArray(meshProperties)) {
    for (let i = 0; i < meshProperties.length; i += 1) {
      const rec = meshProperties[i];
      if (rec && Number.isInteger(rec.index) && rec.index >= 0) {
        propByMesh.set(rec.index, rec);
      }
    }
  }

  const tf = {
    centerX: Math.fround(Number(transform && transform.centerX) || 0),
    centerY: Math.fround(Number(transform && transform.centerY) || 0),
    groundZ: Math.fround(Number(transform && transform.groundZ) || 0),
    mirrorX: Boolean(transform && transform.mirrorX),
  };

  let positions = new Float32Array(0);
  let indices = new Uint32Array(0);
  let triMeshIds = new Uint16Array(0);
  const meshes = [];
  let worldMinX = Infinity;
  let worldMinY = Infinity;
  let worldMinZ = Infinity;
  let worldMaxX = -Infinity;
  let worldMaxY = -Infinity;
  let worldMaxZ = -Infinity;

  if (ktkzRawBytes && ktkzRawBytes.byteLength >= KTRK_HEADER_BYTES) {
    const view = new DataView(ktkzRawBytes.buffer, ktkzRawBytes.byteOffset, ktkzRawBytes.byteLength);
    const isKtrk =
      ktkzRawBytes[0] === 0x4b &&
      ktkzRawBytes[1] === 0x54 &&
      ktkzRawBytes[2] === 0x52 &&
      ktkzRawBytes[3] === 0x4b;

    if (isKtrk) {
      const meshCount = view.getUint32(8, true);
      // Pass 1: filter to physics-collidable + event/special/movable meshes only (strips decorative props).
      const selected = [];
      let totalVerts = 0;
      let totalIndices = 0;
      let off = KTRK_HEADER_BYTES;

      for (let m = 0; m < meshCount; m += 1) {
        if (off + KTRK_MESH_HEADER_BYTES > ktkzRawBytes.byteLength) break;
        const flags = view.getUint32(off + 192, true);
        const vertCount = view.getUint32(off + 196, true);
        const indexCount = view.getUint32(off + 200, true);
        const vertOff = off + KTRK_MESH_HEADER_BYTES;
        const idxOff = vertOff + vertCount * KTRK_VERTEX_BYTES;
        off = idxOff + indexCount * 4;
        if (off > ktkzRawBytes.byteLength) break;
        if (vertCount === 0 || indexCount < 3 || (indexCount % 3) !== 0) continue;

        const prop = propByMesh.get(m) || null;
        const flagCollidable = (flags & KTRK_MESH_FLAG_COLLIDABLE) !== 0;
        const collidableOverride = Boolean(prop && prop.collidableOverride === true);
        const collidable = flagCollidable || collidableOverride;
        const movable = Boolean(prop && prop.movable === true);
        const surfaceCode =
          prop && Number.isInteger(prop.surfaceCode)
            ? prop.surfaceCode
            : (prop && typeof prop.surface === "string"
              ? surfaceCodeFromName(prop.surface)
              : ARENA_SURFACE_CODE.NONE);
        const specialSurface =
          prop && Number.isInteger(prop.specialSurface)
            ? prop.specialSurface
            : (prop && typeof prop.surface === "string"
              ? specialSurfaceFromName(prop.surface)
              : ARENA_SPECIAL_SURFACE.NONE);
        const railSurfaceId = prop ? resolveRailSurfaceId(prop.railSurface) : ARENA_RAIL_SURFACE.NONE;
        const eventKind = prop && Number.isInteger(prop.eventKind) ? prop.eventKind : ARENA_SURFACE_EVENT.NONE;
        const eventParams =
          prop && Array.isArray(prop.eventV) && prop.eventV.length >= 4
            ? [
                Number(prop.eventV[0]) || 0,
                Number(prop.eventV[1]) || 0,
                Number(prop.eventV[2]) || 0,
                Number(prop.eventV[3]) || 0,
              ]
            : [0, 0, 0, 0];

        const hasEvent = eventKind !== ARENA_SURFACE_EVENT.NONE || specialSurface !== ARENA_SPECIAL_SURFACE.NONE;
        // Strict filter: keep ONLY physics-collidable meshes, event triggers, or movable track surfaces.
        if (!collidable && !hasEvent && !movable) continue;

        const layer =
          (collidable ? ARENA_GEOMETRY_LAYER.STATIC_COLLISION : 0) |
          (hasEvent ? ARENA_GEOMETRY_LAYER.STATIC_EVENT : 0);

        selected.push({
          originalMeshIndex: m,
          vertCount,
          indexCount,
          vertOff,
          idxOff,
          collidable,
          movable,
          layer: layer || ARENA_GEOMETRY_LAYER.STATIC_COLLISION,
          surfaceCode,
          specialSurface,
          railSurfaceId,
          eventKind,
          eventParams,
        });
        totalVerts += vertCount;
        totalIndices += indexCount;
      }

      positions = new Float32Array(totalVerts * 3);
      indices = new Uint32Array(totalIndices);
      const totalTris = totalIndices / 3;
      triMeshIds = new Uint16Array(totalTris);

      let vertCursor = 0;
      let idxCursor = 0;
      let triCursor = 0;

      for (let s = 0; s < selected.length; s += 1) {
        const item = selected[s];
        const baseVert = vertCursor;
        const triStart = triCursor;
        const triCount = item.indexCount / 3;

        let bMinX = Infinity;
        let bMinY = Infinity;
        let bMinZ = Infinity;
        let bMaxX = -Infinity;
        let bMaxY = -Infinity;
        let bMaxZ = -Infinity;

        for (let v = 0; v < item.vertCount; v += 1) {
          const vBase = item.vertOff + v * KTRK_VERTEX_BYTES;
          const rx = view.getFloat32(vBase, true);
          const ry = view.getFloat32(vBase + 4, true);
          const rz = view.getFloat32(vBase + 8, true);
          const wx = tf.mirrorX ? Math.fround(tf.centerX - rx) : Math.fround(rx - tf.centerX);
          const wy = Math.fround(ry - tf.centerY);
          const wz = Math.fround(rz - tf.groundZ);
          const pOff = (vertCursor + v) * 3;
          positions[pOff] = wx;
          positions[pOff + 1] = wy;
          positions[pOff + 2] = wz;
          if (wx < bMinX) bMinX = wx;
          if (wy < bMinY) bMinY = wy;
          if (wz < bMinZ) bMinZ = wz;
          if (wx > bMaxX) bMaxX = wx;
          if (wy > bMaxY) bMaxY = wy;
          if (wz > bMaxZ) bMaxZ = wz;
        }
        vertCursor += item.vertCount;

        if (bMinX < worldMinX) worldMinX = bMinX;
        if (bMinY < worldMinY) worldMinY = bMinY;
        if (bMinZ < worldMinZ) worldMinZ = bMinZ;
        if (bMaxX > worldMaxX) worldMaxX = bMaxX;
        if (bMaxY > worldMaxY) worldMaxY = bMaxY;
        if (bMaxZ > worldMaxZ) worldMaxZ = bMaxZ;

        for (let t = 0; t < triCount; t += 1) {
          const iBase = item.idxOff + t * 12;
          const i0 = baseVert + view.getUint32(iBase, true);
          const i1 = baseVert + view.getUint32(iBase + 4, true);
          const i2 = baseVert + view.getUint32(iBase + 8, true);
          if (tf.mirrorX) {
            indices[idxCursor] = i0;
            indices[idxCursor + 1] = i2;
            indices[idxCursor + 2] = i1;
          } else {
            indices[idxCursor] = i0;
            indices[idxCursor + 1] = i1;
            indices[idxCursor + 2] = i2;
          }
          idxCursor += 3;
          triMeshIds[triCursor] = s;
          triCursor += 1;
        }

        meshes.push({
          id: s,
          originalMeshIndex: item.originalMeshIndex,
          triOffset: triStart,
          triCount,
          bounds: [bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ],
          layer: item.layer,
          collidable: item.collidable,
          movable: item.movable,
          surfaceCode: item.surfaceCode,
          specialSurface: item.specialSurface,
          railSurfaceId: item.railSurfaceId,
          eventKind: item.eventKind,
          eventParams: item.eventParams,
        });
      }
    }
  }

  const courseGraph = extractAnonymizedCourseGraph(graphJson, tf);

  if (!Number.isFinite(worldMinX)) {
    worldMinX = 0;
    worldMinY = 0;
    worldMinZ = 0;
    worldMaxX = 0;
    worldMaxY = 0;
    worldMaxZ = 0;
  }

  const out = {
    schema: ARENA_WORLD_SCHEMA,
    id: String(trackId),
    laps: Number.isInteger(laps) && laps > 0 ? laps : 2,
    coordSystem: "z-up",
    bounds: {
      min: [worldMinX, worldMinY, worldMinZ],
      max: [worldMaxX, worldMaxY, worldMaxZ],
    },
    startPose: startPose || null,
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
    positions,
    indices,
    triMeshIds,
    meshes,
    courseGraph,
    routeSections: Array.isArray(routeSections) ? routeSections : [],
  };
  if (corridorHalfWidth !== undefined) {
    out.corridorHalfWidth = corridorHalfWidth;
  }
  return out;
}

export function buildSyntheticTrackWorld({
  id = "arena_verify_track",
  laps = 2,
  corridorHalfWidth = 10,
  vertices = [],
  indices = [],
  routeSections = [],
  startPose = null,
  meshes = null,
  courseGraph = null,
} = {}) {
  const posArr = vertices instanceof Float32Array
    ? vertices
    : (() => {
        const out = new Float32Array(vertices.length * 3);
        for (let i = 0; i < vertices.length; i += 1) {
          out[i * 3] = Number(vertices[i][0]) || 0;
          out[i * 3 + 1] = Number(vertices[i][1]) || 0;
          out[i * 3 + 2] = Number(vertices[i][2]) || 0;
        }
        return out;
      })();
  const idxArr = indices instanceof Uint32Array ? indices : Uint32Array.from(indices);
  const triCount = Math.floor(idxArr.length / 3);

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < posArr.length; i += 3) {
    const x = posArr[i];
    const y = posArr[i + 1];
    const z = posArr[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }

  const resolvedMeshes = Array.isArray(meshes) && meshes.length > 0
    ? meshes
    : [
        {
          id: 0,
          originalMeshIndex: 0,
          triOffset: 0,
          triCount,
          bounds: [minX, minY, minZ, maxX, maxY, maxZ],
          layer: ARENA_GEOMETRY_LAYER.STATIC_COLLISION,
          collidable: true,
          movable: false,
          surfaceCode: ARENA_SURFACE_CODE.NONE,
          specialSurface: ARENA_SPECIAL_SURFACE.NONE,
          railSurfaceId: ARENA_RAIL_SURFACE.NONE,
          eventKind: ARENA_SURFACE_EVENT.NONE,
          eventParams: [0, 0, 0, 0],
        },
      ];

  const triMeshIds = new Uint16Array(triCount);
  for (let m = 0; m < resolvedMeshes.length; m += 1) {
    const mesh = resolvedMeshes[m];
    const start = Math.max(0, mesh.triOffset | 0);
    const end = Math.min(triCount, start + (mesh.triCount | 0));
    triMeshIds.fill(m, start, end);
  }

  let resolvedGraph = courseGraph;
  if (!resolvedGraph && Array.isArray(routeSections) && routeSections.length > 0) {
    const elements = routeSections.map((sec, idx) => {
      const pts = Array.isArray(sec.points) ? sec.points : [];
      let len = 0;
      for (let p = 0; p + 1 < pts.length; p += 1) {
        len += Math.hypot(
          pts[p + 1][0] - pts[p][0],
          pts[p + 1][1] - pts[p][1],
          pts[p + 1][2] - pts[p][2]
        );
      }
      return {
        id: Number.isInteger(sec.id) ? sec.id : idx,
        next: Array.isArray(sec.next) ? sec.next : [],
        prev: Array.isArray(sec.prev) ? sec.prev : [],
        finishGate: idx === 0,
        isPortal: Boolean(sec.isPortal),
        branchFork: Array.isArray(sec.next) && sec.next.length > 1,
        hasRail: false,
        length: len,
        roadIndex: 0,
        points: pts,
        gate: pts.length >= 2
          ? {
              center: pts[0],
              tangent: rawDirToWorld(
                pts[1][0] - pts[0][0],
                pts[1][1] - pts[0][1],
                pts[1][2] - pts[0][2],
                false
              ),
              min: [pts[0][0] - corridorHalfWidth, pts[0][1] - 1, pts[0][2]],
              max: [pts[0][0] + corridorHalfWidth, pts[0][1] + 1, pts[0][2] + 6],
              width: corridorHalfWidth * 2,
              triA: null,
              triB: null,
            }
          : null,
      };
    });
    resolvedGraph = {
      startElementId: 0,
      finishElementId: 0,
      elementCount: elements.length,
      elements,
      resetTriangles: new Float32Array(0),
    };
  }

  return {
    schema: ARENA_WORLD_SCHEMA,
    id: String(id),
    laps,
    coordSystem: "z-up",
    corridorHalfWidth,
    bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
    startPose,
    vertexCount: posArr.length / 3,
    triangleCount: triCount,
    positions: posArr,
    indices: idxArr,
    triMeshIds,
    meshes: resolvedMeshes,
    courseGraph: resolvedGraph,
    routeSections: Array.isArray(routeSections) ? routeSections : [],
  };
}

// ---------------------------------------------------------------------------
// Per-Step Dynamic World Snapshot Extractor (Opt-In Dynamic Obstacle Triangles)
// ---------------------------------------------------------------------------

export function extractDynamicWorldSnapshot(
  obstacleRuntime,
  {
    timeMs = 0,
    includeObstacleTriangles = false,
    includeMovableSurfaces = true,
    includeEventZones = true,
    opponents = [],
  } = {}
) {
  const dynItems = [];
  let dynTriangles = null;
  let dynVelocities = null;
  let dynObstacleIds = null;

  let movableSurfaces = null;
  let eventZones = null;

  if (obstacleRuntime) {
    // 1. Dynamic collidable obstacles: always compute compact per-obstacle AABB + velocity.
    const obsList = Array.isArray(obstacleRuntime.obstacles) ? obstacleRuntime.obstacles : [];
    const colMeshes = Array.isArray(obstacleRuntime.collidableMeshes) ? obstacleRuntime.collidableMeshes : [];
    const colTris = obstacleRuntime.collidableTriangles;
    const colMeta = obstacleRuntime.collidableTriangleMeta;
    const colCount = Number(obstacleRuntime.collidableTriangleCount) || 0;

    if (includeObstacleTriangles && colCount > 0 && colTris) {
      dynTriangles = new Float32Array(colTris.subarray(0, colCount * 9));
      dynVelocities = new Float32Array(colCount * 3);
      dynObstacleIds = new Uint16Array(colCount);
    }

    let obsItemId = 0;
    for (let oi = 0; oi < obsList.length; oi += 1) {
      const obs = obsList[oi];
      if (!obs || !(obs.colEnd > obs.colStart)) continue;
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      let sumVx = 0;
      let sumVy = 0;
      let sumVz = 0;
      let triCount = 0;

      for (let ci = obs.colStart; ci < obs.colEnd; ci += 1) {
        const cm = colMeshes[ci];
        if (!cm || !(cm.triCount > 0)) continue;
        const start = cm.worldTriOffset;
        const end = start + cm.triCount;
        for (let t = start; t < end; t += 1) {
          const base = t * 9;
          for (let v = 0; v < 9; v += 3) {
            const x = colTris[base + v];
            const y = colTris[base + v + 1];
            const z = colTris[base + v + 2];
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (z < minZ) minZ = z;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            if (z > maxZ) maxZ = z;
          }
          const mOff = t * 4;
          const vx = colMeta ? colMeta[mOff] : 0;
          const vy = colMeta ? colMeta[mOff + 1] : 0;
          const vz = colMeta ? colMeta[mOff + 2] : 0;
          sumVx += vx;
          sumVy += vy;
          sumVz += vz;
          if (dynVelocities && dynObstacleIds && t < colCount) {
            dynVelocities[t * 3] = vx;
            dynVelocities[t * 3 + 1] = vy;
            dynVelocities[t * 3 + 2] = vz;
            dynObstacleIds[t] = obsItemId;
          }
          triCount += 1;
        }
      }

      if (triCount > 0 && Number.isFinite(minX)) {
        dynItems.push({
          id: obsItemId,
          min: [minX, minY, minZ],
          max: [maxX, maxY, maxZ],
          center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
          velocity: [sumVx / triCount, sumVy / triCount, sumVz / triCount],
          triCount,
        });
        obsItemId += 1;
      }
    }

    // 2. Movable track surfaces (animated bridges/platforms).
    const movCount = Number(obstacleRuntime.movableTrackTriCount) || 0;
    if (includeMovableSurfaces && movCount > 0 && obstacleRuntime.movableTrackTriangles) {
      const meshIdxSet = new Set();
      const movMeshArr = obstacleRuntime.movableTrackMeshIndices;
      for (let i = 0; i < movCount; i += 1) {
        meshIdxSet.add(movMeshArr[i] >>> 0);
      }
      movableSurfaces = {
        triCount: movCount,
        triangles: new Float32Array(obstacleRuntime.movableTrackTriangles.subarray(0, movCount * 9)),
        velocities: new Float32Array(obstacleRuntime.movableTrackVel.subarray(0, movCount * 3)),
        meshIndices: new Uint32Array(movMeshArr.subarray(0, movCount)),
        overriddenMeshIndices: Uint32Array.from(meshIdxSet),
      };
    }

    // 3. Dynamic/authored event trigger zones from `.obsz`.
    const evtCount = Number(obstacleRuntime.eventTriangleCount) || 0;
    if (includeEventZones && evtCount > 0 && obstacleRuntime.eventTriangles) {
      const events = Array.isArray(obstacleRuntime.events) ? obstacleRuntime.events : [];
      const eventFlags = new Uint32Array(evtCount);
      const eventParams = new Float32Array(evtCount * 2);
      for (let ei = 0; ei < events.length; ei += 1) {
        const ev = events[ei];
        const s = Math.max(0, ev.triStart | 0);
        const e = Math.min(evtCount, s + (ev.triCount | 0));
        for (let t = s; t < e; t += 1) {
          eventFlags[t] = ev.flags >>> 0;
          eventParams[t * 2] = Number(ev.gravity) || 0;
          eventParams[t * 2 + 1] = Number(ev.scale) || 0;
        }
      }
      eventZones = {
        triCount: evtCount,
        triangles: new Float32Array(obstacleRuntime.eventTriangles.subarray(0, evtCount * 9)),
        flags: eventFlags,
        params: eventParams,
      };
    }
  }

  return {
    schema: ARENA_DYNAMIC_WORLD_SCHEMA,
    timeMs: Number(timeMs) || 0,
    opponents: Array.isArray(opponents) ? opponents : [],
    dynamicObstacles: {
      count: dynItems.length,
      items: dynItems,
      hasTriangles: Boolean(dynTriangles && dynTriangles.length > 0),
      triangles: dynTriangles,
      velocities: dynVelocities,
      obstacleIds: dynObstacleIds,
    },
    movableSurfaces,
    eventZones,
  };
}

// ---------------------------------------------------------------------------
// Compact Binary Wire Codecs (Zero JSON Bloat for TypedArray Geometry)
// ---------------------------------------------------------------------------

function align4(n) {
  return (n + 3) & ~3;
}

function typedArrayToUint8(ta) {
  if (!ta || !ta.byteLength) return new Uint8Array(0);
  return new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength);
}

function copyAlignedFloat32(u8, byteOffset, count) {
  if (!count) return new Float32Array(0);
  const copy = new Uint8Array(count * 4);
  copy.set(u8.subarray(byteOffset, byteOffset + count * 4));
  return new Float32Array(copy.buffer);
}

function copyAlignedUint32(u8, byteOffset, count) {
  if (!count) return new Uint32Array(0);
  const copy = new Uint8Array(count * 4);
  copy.set(u8.subarray(byteOffset, byteOffset + count * 4));
  return new Uint32Array(copy.buffer);
}

function copyAlignedUint16(u8, byteOffset, count) {
  if (!count) return new Uint16Array(0);
  const copy = new Uint8Array(count * 2);
  copy.set(u8.subarray(byteOffset, byteOffset + count * 2));
  return new Uint16Array(copy.buffer);
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8");

export function encodeTrackWorldBinary(trackWorld) {
  if (!trackWorld || typeof trackWorld !== "object") {
    return new Uint8Array(0);
  }
  const positions = trackWorld.positions instanceof Float32Array ? trackWorld.positions : new Float32Array(0);
  const indices = trackWorld.indices instanceof Uint32Array ? trackWorld.indices : new Uint32Array(0);
  const triMeshIds = trackWorld.triMeshIds instanceof Uint16Array ? trackWorld.triMeshIds : new Uint16Array(0);
  const resetTris =
    trackWorld.courseGraph && trackWorld.courseGraph.resetTriangles instanceof Float32Array
      ? trackWorld.courseGraph.resetTriangles
      : new Float32Array(0);

  const meta = {
    schema: trackWorld.schema || ARENA_WORLD_SCHEMA,
    id: trackWorld.id || "track",
    laps: trackWorld.laps || 2,
    coordSystem: trackWorld.coordSystem || "z-up",
    corridorHalfWidth: trackWorld.corridorHalfWidth,
    bounds: trackWorld.bounds || null,
    startPose: trackWorld.startPose || null,
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
    meshes: Array.isArray(trackWorld.meshes) ? trackWorld.meshes : [],
    courseGraph: trackWorld.courseGraph
      ? {
          startElementId: trackWorld.courseGraph.startElementId,
          finishElementId: trackWorld.courseGraph.finishElementId,
          elementCount: trackWorld.courseGraph.elementCount,
          elements: trackWorld.courseGraph.elements,
        }
      : null,
    routeSections: Array.isArray(trackWorld.routeSections) ? trackWorld.routeSections : [],
    counts: {
      posFloats: positions.length,
      idxUints: indices.length,
      triMeshCount: triMeshIds.length,
      resetFloats: resetTris.length,
    },
  };

  const jsonBytes = TEXT_ENCODER.encode(JSON.stringify(meta));
  const headerLen = 8; // magic "RKW3" (4) + jsonByteLen (4)
  const posOff = align4(headerLen + jsonBytes.byteLength);
  const idxOff = align4(posOff + positions.byteLength);
  const tmOff = align4(idxOff + indices.byteLength);
  const rstOff = align4(tmOff + triMeshIds.byteLength);
  const totalBytes = align4(rstOff + resetTris.byteLength);

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  out[0] = 0x52; // R
  out[1] = 0x4b; // K
  out[2] = 0x57; // W
  out[3] = 0x33; // 3
  dv.setUint32(4, jsonBytes.byteLength, true);
  out.set(jsonBytes, headerLen);
  out.set(typedArrayToUint8(positions), posOff);
  out.set(typedArrayToUint8(indices), idxOff);
  out.set(typedArrayToUint8(triMeshIds), tmOff);
  out.set(typedArrayToUint8(resetTris), rstOff);
  return out;
}

export function decodeTrackWorldBinary(buf) {
  if (!buf || buf.byteLength < 8) return null;
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (u8[0] !== 0x52 || u8[1] !== 0x4b || u8[2] !== 0x57 || u8[3] !== 0x33) {
    throw new Error("Invalid track world binary magic (expected RKW3)");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const jsonLen = dv.getUint32(4, true);
  const headerLen = 8;
  const meta = JSON.parse(TEXT_DECODER.decode(u8.subarray(headerLen, headerLen + jsonLen)));
  const c = meta.counts || {};
  const posOff = align4(headerLen + jsonLen);
  const positions = copyAlignedFloat32(u8, posOff, c.posFloats || 0);
  const idxOff = align4(posOff + positions.byteLength);
  const indices = copyAlignedUint32(u8, idxOff, c.idxUints || 0);
  const tmOff = align4(idxOff + indices.byteLength);
  const triMeshIds = copyAlignedUint16(u8, tmOff, c.triMeshCount || 0);
  const rstOff = align4(tmOff + triMeshIds.byteLength);
  const resetTriangles = copyAlignedFloat32(u8, rstOff, c.resetFloats || 0);

  const courseGraph = meta.courseGraph
    ? { ...meta.courseGraph, resetTriangles }
    : null;

  const out = {
    schema: meta.schema || ARENA_WORLD_SCHEMA,
    id: meta.id,
    laps: meta.laps,
    coordSystem: meta.coordSystem || "z-up",
    bounds: meta.bounds,
    startPose: meta.startPose,
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
    positions,
    indices,
    triMeshIds,
    meshes: meta.meshes || [],
    courseGraph,
    routeSections: meta.routeSections || [],
  };
  if (meta.corridorHalfWidth !== undefined) {
    out.corridorHalfWidth = meta.corridorHalfWidth;
  }
  return out;
}

export function encodeDynamicWorldBinary(dynWorld) {
  if (!dynWorld || typeof dynWorld !== "object") {
    return new Uint8Array(0);
  }
  const obs = dynWorld.dynamicObstacles || {};
  const obsTris = obs.triangles instanceof Float32Array ? obs.triangles : new Float32Array(0);
  const obsVels = obs.velocities instanceof Float32Array ? obs.velocities : new Float32Array(0);
  const obsIds = obs.obstacleIds instanceof Uint16Array ? obs.obstacleIds : new Uint16Array(0);

  const mov = dynWorld.movableSurfaces || null;
  const movTris = mov && mov.triangles instanceof Float32Array ? mov.triangles : new Float32Array(0);
  const movVels = mov && mov.velocities instanceof Float32Array ? mov.velocities : new Float32Array(0);
  const movMeshIdx = mov && mov.meshIndices instanceof Uint32Array ? mov.meshIndices : new Uint32Array(0);
  const movOverride = mov && mov.overriddenMeshIndices instanceof Uint32Array ? mov.overriddenMeshIndices : new Uint32Array(0);

  const evt = dynWorld.eventZones || null;
  const evtTris = evt && evt.triangles instanceof Float32Array ? evt.triangles : new Float32Array(0);
  const evtFlags = evt && evt.flags instanceof Uint32Array ? evt.flags : new Uint32Array(0);
  const evtParams = evt && evt.params instanceof Float32Array ? evt.params : new Float32Array(0);

  const meta = {
    schema: dynWorld.schema || ARENA_DYNAMIC_WORLD_SCHEMA,
    timeMs: Number(dynWorld.timeMs) || 0,
    opponents: Array.isArray(dynWorld.opponents) ? dynWorld.opponents : [],
    items: Array.isArray(obs.items) ? obs.items : [],
    hasTriangles: obsTris.length > 0,
    hasMovable: movTris.length > 0,
    hasEvents: evtTris.length > 0,
    counts: {
      obsTris: obsTris.length,
      obsVels: obsVels.length,
      obsIds: obsIds.length,
      movTris: movTris.length,
      movVels: movVels.length,
      movMeshIdx: movMeshIdx.length,
      movOverride: movOverride.length,
      evtTris: evtTris.length,
      evtFlags: evtFlags.length,
      evtParams: evtParams.length,
    },
  };

  const jsonBytes = TEXT_ENCODER.encode(JSON.stringify(meta));
  const headerLen = 8;
  const sections = [
    typedArrayToUint8(obsTris),
    typedArrayToUint8(obsVels),
    typedArrayToUint8(obsIds),
    typedArrayToUint8(movTris),
    typedArrayToUint8(movVels),
    typedArrayToUint8(movMeshIdx),
    typedArrayToUint8(movOverride),
    typedArrayToUint8(evtTris),
    typedArrayToUint8(evtFlags),
    typedArrayToUint8(evtParams),
  ];

  const offsets = new Array(sections.length);
  let cursor = align4(headerLen + jsonBytes.byteLength);
  for (let i = 0; i < sections.length; i += 1) {
    offsets[i] = cursor;
    cursor = align4(cursor + sections[i].byteLength);
  }

  const out = new Uint8Array(cursor);
  const dv = new DataView(out.buffer);
  out[0] = 0x52; // R
  out[1] = 0x4b; // K
  out[2] = 0x44; // D
  out[3] = 0x31; // 1
  dv.setUint32(4, jsonBytes.byteLength, true);
  out.set(jsonBytes, headerLen);
  for (let i = 0; i < sections.length; i += 1) {
    if (sections[i].byteLength > 0) out.set(sections[i], offsets[i]);
  }
  return out;
}

export function decodeDynamicWorldBinary(buf) {
  if (!buf || buf.byteLength < 8) return null;
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (u8[0] !== 0x52 || u8[1] !== 0x4b || u8[2] !== 0x44 || u8[3] !== 0x31) {
    throw new Error("Invalid dynamic world binary magic (expected RKD1)");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const jsonLen = dv.getUint32(4, true);
  const meta = JSON.parse(TEXT_DECODER.decode(u8.subarray(8, 8 + jsonLen)));
  const c = meta.counts || {};
  let cursor = align4(8 + jsonLen);

  const readF32 = (n) => {
    const arr = copyAlignedFloat32(u8, cursor, n || 0);
    cursor = align4(cursor + arr.byteLength);
    return arr;
  };
  const readU32 = (n) => {
    const arr = copyAlignedUint32(u8, cursor, n || 0);
    cursor = align4(cursor + arr.byteLength);
    return arr;
  };
  const readU16 = (n) => {
    const arr = copyAlignedUint16(u8, cursor, n || 0);
    cursor = align4(cursor + arr.byteLength);
    return arr;
  };

  const obsTris = readF32(c.obsTris);
  const obsVels = readF32(c.obsVels);
  const obsIds = readU16(c.obsIds);
  const movTris = readF32(c.movTris);
  const movVels = readF32(c.movVels);
  const movMeshIdx = readU32(c.movMeshIdx);
  const movOverride = readU32(c.movOverride);
  const evtTris = readF32(c.evtTris);
  const evtFlags = readU32(c.evtFlags);
  const evtParams = readF32(c.evtParams);

  const items = Array.isArray(meta.items) ? meta.items : [];
  return {
    schema: meta.schema || ARENA_DYNAMIC_WORLD_SCHEMA,
    timeMs: Number(meta.timeMs) || 0,
    opponents: Array.isArray(meta.opponents) ? meta.opponents : [],
    dynamicObstacles: {
      count: items.length,
      items,
      hasTriangles: obsTris.length > 0,
      triangles: obsTris.length > 0 ? obsTris : null,
      velocities: obsVels.length > 0 ? obsVels : null,
      obstacleIds: obsIds.length > 0 ? obsIds : null,
    },
    movableSurfaces: movTris.length > 0
      ? {
          triCount: movTris.length / 9,
          triangles: movTris,
          velocities: movVels,
          meshIndices: movMeshIdx,
          overriddenMeshIndices: movOverride,
        }
      : null,
    eventZones: evtTris.length > 0
      ? {
          triCount: evtTris.length / 9,
          triangles: evtTris,
          flags: evtFlags,
          params: evtParams,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Flat Typed-Array BVH (Lazy-Built Inside Sandbox, Zero Hot-Loop Allocations)
// ---------------------------------------------------------------------------

const BVH_LEAF_MAX_TRIS = 8;
const BVH_MAX_DEPTH = 48;

function buildFlatBvh(positions, indices, triMeshIds, meshes) {
  const triCount = Math.floor(indices.length / 3);
  if (triCount === 0) {
    return null;
  }

  const triBounds = new Float32Array(triCount * 6);
  const triCentroids = new Float32Array(triCount * 3);
  const triLayers = new Uint8Array(triCount);
  const triOrder = new Uint32Array(triCount);

  for (let t = 0; t < triCount; t += 1) {
    triOrder[t] = t;
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;

    const ax = positions[i0];
    const ay = positions[i0 + 1];
    const az = positions[i0 + 2];
    const bx = positions[i1];
    const by = positions[i1 + 1];
    const bz = positions[i1 + 2];
    const cx = positions[i2];
    const cy = positions[i2 + 1];
    const cz = positions[i2 + 2];

    const minX = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
    const minY = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
    const minZ = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz);
    const maxX = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
    const maxY = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
    const maxZ = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);

    const bOff = t * 6;
    triBounds[bOff] = minX;
    triBounds[bOff + 1] = minY;
    triBounds[bOff + 2] = minZ;
    triBounds[bOff + 3] = maxX;
    triBounds[bOff + 4] = maxY;
    triBounds[bOff + 5] = maxZ;

    const cOff = t * 3;
    triCentroids[cOff] = (minX + maxX) * 0.5;
    triCentroids[cOff + 1] = (minY + maxY) * 0.5;
    triCentroids[cOff + 2] = (minZ + maxZ) * 0.5;

    const mIdx = triMeshIds[t];
    const mesh = meshes[mIdx];
    triLayers[t] = mesh ? (mesh.layer & 0xff) : ARENA_GEOMETRY_LAYER.STATIC_COLLISION;
  }

  const maxNodes = Math.max(2, triCount * 2);
  const nodeBounds = new Float32Array(maxNodes * 6);
  const nodeLeft = new Int32Array(maxNodes);
  const nodeRightOrCount = new Int32Array(maxNodes); // >= 0: right child node; < 0: leaf tri count = -val
  const nodeLayerMask = new Uint8Array(maxNodes);
  let nodeCount = 1;

  // Iterative build stack: [nodeIdx, start, end, depth]
  const buildStack = new Int32Array(BVH_MAX_DEPTH * 8 + 64);
  let sp = 0;
  buildStack[sp++] = 0;
  buildStack[sp++] = 0;
  buildStack[sp++] = triCount;
  buildStack[sp++] = 0;

  while (sp > 0) {
    const depth = buildStack[--sp];
    const end = buildStack[--sp];
    const start = buildStack[--sp];
    const nodeIdx = buildStack[--sp];
    const count = end - start;

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMinZ = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;
    let cMaxZ = -Infinity;
    let layerMask = 0;

    for (let i = start; i < end; i += 1) {
      const t = triOrder[i];
      const bOff = t * 6;
      const x0 = triBounds[bOff];
      const y0 = triBounds[bOff + 1];
      const z0 = triBounds[bOff + 2];
      const x1 = triBounds[bOff + 3];
      const y1 = triBounds[bOff + 4];
      const z1 = triBounds[bOff + 5];
      if (x0 < minX) minX = x0;
      if (y0 < minY) minY = y0;
      if (z0 < minZ) minZ = z0;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
      if (z1 > maxZ) maxZ = z1;

      const cOff = t * 3;
      const cx = triCentroids[cOff];
      const cy = triCentroids[cOff + 1];
      const cz = triCentroids[cOff + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;

      layerMask |= triLayers[t];
    }

    const nb = nodeIdx * 6;
    nodeBounds[nb] = minX;
    nodeBounds[nb + 1] = minY;
    nodeBounds[nb + 2] = minZ;
    nodeBounds[nb + 3] = maxX;
    nodeBounds[nb + 4] = maxY;
    nodeBounds[nb + 5] = maxZ;
    nodeLayerMask[nodeIdx] = layerMask;

    if (count <= BVH_LEAF_MAX_TRIS || depth >= BVH_MAX_DEPTH) {
      nodeLeft[nodeIdx] = start;
      nodeRightOrCount[nodeIdx] = -count;
      continue;
    }

    const ex = cMaxX - cMinX;
    const ey = cMaxY - cMinY;
    const ez = cMaxZ - cMinZ;
    let axis = 0;
    let extent = ex;
    if (ey > extent) {
      axis = 1;
      extent = ey;
    }
    if (ez > extent) {
      axis = 2;
      extent = ez;
    }

    let mid = start + (count >> 1);
    if (extent > 1e-6) {
      const pivot = (axis === 0 ? cMinX + cMaxX : axis === 1 ? cMinY + cMaxY : cMinZ + cMaxZ) * 0.5;
      let left = start;
      let right = end - 1;
      while (left <= right) {
        const cVal = triCentroids[triOrder[left] * 3 + axis];
        if (cVal < pivot) {
          left += 1;
        } else {
          const tmp = triOrder[left];
          triOrder[left] = triOrder[right];
          triOrder[right] = tmp;
          right -= 1;
        }
      }
      if (left > start && left < end) {
        mid = left;
      }
    }

    const leftIdx = nodeCount;
    const rightIdx = nodeCount + 1;
    nodeCount += 2;
    nodeLeft[nodeIdx] = leftIdx;
    nodeRightOrCount[nodeIdx] = rightIdx;

    buildStack[sp++] = rightIdx;
    buildStack[sp++] = mid;
    buildStack[sp++] = end;
    buildStack[sp++] = depth + 1;

    buildStack[sp++] = leftIdx;
    buildStack[sp++] = start;
    buildStack[sp++] = mid;
    buildStack[sp++] = depth + 1;
  }

  return {
    nodeCount,
    nodeBounds: nodeBounds.subarray(0, nodeCount * 6),
    nodeLeft: nodeLeft.subarray(0, nodeCount),
    nodeRightOrCount: nodeRightOrCount.subarray(0, nodeCount),
    nodeLayerMask: nodeLayerMask.subarray(0, nodeCount),
    triOrder,
    triLayers,
  };
}

// ---------------------------------------------------------------------------
// Low-Level Geometric Intersections (Zero Allocations)
// ---------------------------------------------------------------------------

function rayAabbIntersect(ox, oy, oz, invDx, invDy, invDz, minX, minY, minZ, maxX, maxY, maxZ, tMax) {
  let t0 = (minX - ox) * invDx;
  let t1 = (maxX - ox) * invDx;
  let tNear = t0 < t1 ? t0 : t1;
  let tFar = t0 < t1 ? t1 : t0;

  t0 = (minY - oy) * invDy;
  t1 = (maxY - oy) * invDy;
  const tyNear = t0 < t1 ? t0 : t1;
  const tyFar = t0 < t1 ? t1 : t0;
  if (tyNear > tNear) tNear = tyNear;
  if (tyFar < tFar) tFar = tyFar;

  t0 = (minZ - oz) * invDz;
  t1 = (maxZ - oz) * invDz;
  const tzNear = t0 < t1 ? t0 : t1;
  const tzFar = t0 < t1 ? t1 : t0;
  if (tzNear > tNear) tNear = tzNear;
  if (tzFar < tFar) tFar = tzFar;

  if (!(tFar >= 0 && tNear <= tFar && tNear <= tMax)) return -1;
  return tNear >= 0 ? tNear : 0;
}

// Returns distance >= 0 on hit (and writes normal into outN[0..2]), or -1 on miss.
function rayTriangleIntersect(
  ox, oy, oz,
  dx, dy, dz,
  maxDist,
  ax, ay, az,
  bx, by, bz,
  cx, cy, cz,
  cullBackface,
  verticalGate,
  outN
) {
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;

  const px = dy * e2z - dz * e2y;
  const py = dz * e2x - dx * e2z;
  const pz = dx * e2y - dy * e2x;

  const det = e1x * px + e1y * py + e1z * pz;
  if (!(det <= -1e-4 || det >= 1e-4)) return -1;

  const invDet = 1.0 / det;
  const tx = ox - ax;
  const ty = oy - ay;
  const tz = oz - az;
  const u = (tx * px + ty * py + tz * pz) * invDet;
  if (!(u >= 0 && u <= 1)) return -1;

  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * invDet;
  if (!(v >= 0 && u + v <= 1)) return -1;

  const dist = (e2x * qx + e2y * qy + e2z * qz) * invDet;
  if (!(dist >= 0 && dist <= maxDist)) return -1;

  // Canonical right-handed face normal: normalize(e1 x e2)
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const nLen = Math.hypot(nx, ny, nz);
  if (!(nLen > 1e-12)) return -1;
  const invN = 1.0 / nLen;
  const unx = nx * invN;
  const uny = ny * invN;
  const unz = nz * invN;

  if (cullBackface && (unx * dx + uny * dy + unz * dz) > 0) return -1;
  if (verticalGate && Math.abs(unz) < VERTICAL_GATE_COS_MIN) return -1;

  outN[0] = unx;
  outN[1] = uny;
  outN[2] = unz;
  return dist;
}

// Ray-AABB with outward face normal for unsubscribed dynamic obstacle AABBs.
function rayAabbWithNormal(ox, oy, oz, dx, dy, dz, invDx, invDy, invDz, minX, minY, minZ, maxX, maxY, maxZ, tMax, outN) {
  let tNear = -Infinity;
  let tFar = Infinity;
  let hitAxis = 0;
  let hitSign = -1;

  // X
  let t0 = (minX - ox) * invDx;
  let t1 = (maxX - ox) * invDx;
  let s = -1;
  if (t0 > t1) {
    const tmp = t0;
    t0 = t1;
    t1 = tmp;
    s = 1;
  }
  if (t0 > tNear) {
    tNear = t0;
    hitAxis = 0;
    hitSign = s;
  }
  if (t1 < tFar) tFar = t1;
  if (tNear > tFar || tFar < 0) return -1;

  // Y
  t0 = (minY - oy) * invDy;
  t1 = (maxY - oy) * invDy;
  s = -1;
  if (t0 > t1) {
    const tmp = t0;
    t0 = t1;
    t1 = tmp;
    s = 1;
  }
  if (t0 > tNear) {
    tNear = t0;
    hitAxis = 1;
    hitSign = s;
  }
  if (t1 < tFar) tFar = t1;
  if (tNear > tFar || tFar < 0) return -1;

  // Z
  t0 = (minZ - oz) * invDz;
  t1 = (maxZ - oz) * invDz;
  s = -1;
  if (t0 > t1) {
    const tmp = t0;
    t0 = t1;
    t1 = tmp;
    s = 1;
  }
  if (t0 > tNear) {
    tNear = t0;
    hitAxis = 2;
    hitSign = s;
  }
  if (t1 < tFar) tFar = t1;
  if (tNear > tFar || tFar < 0) return -1;

  const dist = tNear >= 0 ? tNear : 0;
  if (dist > tMax) return -1;
  outN[0] = hitAxis === 0 ? hitSign : 0;
  outN[1] = hitAxis === 1 ? hitSign : 0;
  outN[2] = hitAxis === 2 ? hitSign : 0;
  return dist;
}

// Point-to-AABB squared distance.
function pointAabbDist2(px, py, pz, minX, minY, minZ, maxX, maxY, maxZ) {
  let dx = 0;
  let dy = 0;
  let dz = 0;
  if (px < minX) dx = minX - px;
  else if (px > maxX) dx = px - maxX;
  if (py < minY) dy = minY - py;
  else if (py > maxY) dy = py - maxY;
  if (pz < minZ) dz = minZ - pz;
  else if (pz > maxZ) dz = pz - maxZ;
  return dx * dx + dy * dy + dz * dz;
}

// Exact Ericson closest point on triangle ABC to point P.
// Writes closest point to outPt[0..2] and returns squared distance.
function closestPointOnTriangle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, outPt) {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    outPt[0] = ax;
    outPt[1] = ay;
    outPt[2] = az;
    const dx = px - ax;
    const dy = py - ay;
    const dz = pz - az;
    return dx * dx + dy * dy + dz * dz;
  }

  const bpx = px - bx;
  const bpy = py - by;
  const bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    outPt[0] = bx;
    outPt[1] = by;
    outPt[2] = bz;
    const dx = px - bx;
    const dy = py - by;
    const dz = pz - bz;
    return dx * dx + dy * dy + dz * dz;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const qx = ax + v * abx;
    const qy = ay + v * aby;
    const qz = az + v * abz;
    outPt[0] = qx;
    outPt[1] = qy;
    outPt[2] = qz;
    const dx = px - qx;
    const dy = py - qy;
    const dz = pz - qz;
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx;
  const cpy = py - cy;
  const cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    outPt[0] = cx;
    outPt[1] = cy;
    outPt[2] = cz;
    const dx = px - cx;
    const dy = py - cy;
    const dz = pz - cz;
    return dx * dx + dy * dy + dz * dz;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const qx = ax + w * acx;
    const qy = ay + w * acy;
    const qz = az + w * acz;
    outPt[0] = qx;
    outPt[1] = qy;
    outPt[2] = qz;
    const dx = px - qx;
    const dy = py - qy;
    const dz = pz - qz;
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    const qx = bx + w * (cx - bx);
    const qy = by + w * (cy - by);
    const qz = bz + w * (cz - bz);
    outPt[0] = qx;
    outPt[1] = qy;
    outPt[2] = qz;
    const dx = px - qx;
    const dy = py - qy;
    const dz = pz - qz;
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1.0 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const qx = ax + abx * v + acx * w;
  const qy = ay + aby * v + acy * w;
  const qz = az + abz * v + acz * w;
  outPt[0] = qx;
  outPt[1] = qy;
  outPt[2] = qz;
  const dx = px - qx;
  const dy = py - qy;
  const dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

function triangleNormal(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  return len > 1e-12 ? [nx / len, ny / len, nz / len] : [0, 0, 1];
}

// ---------------------------------------------------------------------------
// Course Projection Helper (Supports Both Mainline routeSections & Full Branching courseGraph)
// ---------------------------------------------------------------------------

function projectPointOnPolylineList(px, py, pz, items, isGraphElements) {
  let bestDist2 = Infinity;
  let best = null;
  let totalSegs = 0;

  for (let si = 0; si < items.length; si += 1) {
    const sec = items[si];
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
        const secId = sec.id != null ? sec.id : si;
        best = {
          sectionId: secId,
          elementId: isGraphElements ? secId : (sec.elementId != null ? sec.elementId : secId),
          segmentIndex: totalSegs,
          segmentT: t,
          point: [cx, cy, cz],
          tangent: [abx / len, aby / len, abz / len],
          distance: Math.sqrt(d2),
          surfaceTag: sec.surfaceTag || "normal",
          next: Array.isArray(sec.next) ? sec.next : [],
          prev: Array.isArray(sec.prev) ? sec.prev : [],
          branchFork: Boolean(sec.branchFork || (Array.isArray(sec.next) && sec.next.length > 1)),
          finishGate: Boolean(sec.finishGate),
          isPortal: Boolean(sec.isPortal),
          gateWidth: sec.gate && Number.isFinite(sec.gate.width) ? sec.gate.width : null,
        };
      }
      totalSegs += 1;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Optional Lazy WASM SIMD128 BVH Accelerator (`WebClient/public/assets/arena_bvh.wasm`)
// ---------------------------------------------------------------------------

let cachedWasmBvhModule = undefined; // undefined = not attempted, null = unavailable, WebAssembly.Module = ready

export function setArenaBvhWasmBytes(wasmBytes) {
  if (!wasmBytes) {
    cachedWasmBvhModule = null;
    return false;
  }
  try {
    cachedWasmBvhModule = wasmBytes instanceof WebAssembly.Module ? wasmBytes : new WebAssembly.Module(wasmBytes);
    return true;
  } catch {
    cachedWasmBvhModule = null;
    return false;
  }
}

function getCachedWasmBvhModule() {
  if (cachedWasmBvhModule !== undefined) return cachedWasmBvhModule;
  cachedWasmBvhModule = null;
  try {
    if (typeof process === "undefined" || typeof process.getBuiltinModule !== "function") {
      return null;
    }
    const fsMod = process.getBuiltinModule("node:fs");
    const urlMod = process.getBuiltinModule("node:url");
    const pathMod = process.getBuiltinModule("node:path");
    if (!fsMod || !urlMod || !pathMod) return null;
    const hereDir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    const wasmPath = pathMod.resolve(hereDir, "..", "assets", "arena_bvh.wasm");
    if (!fsMod.existsSync(wasmPath)) return null;
    const bytes = fsMod.readFileSync(wasmPath);
    cachedWasmBvhModule = new WebAssembly.Module(bytes);
  } catch {
    cachedWasmBvhModule = null;
  }
  return cachedWasmBvhModule;
}

function createWasmBvhHandle(positions, indices, triMeshIds, meshes) {
  const mod = getCachedWasmBvhModule();
  if (!mod) return null;
  const triCount = Math.floor(indices.length / 3);
  const vertCount = Math.floor(positions.length / 3);
  if (triCount === 0 || vertCount === 0) return null;

  try {
    const inst = new WebAssembly.Instance(mod, {});
    const ex = inst.exports;
    if (
      !ex ||
      !ex.memory ||
      typeof ex.bvh_alloc !== "function" ||
      typeof ex.bvh_build !== "function" ||
      typeof ex.bvh_cast_rays_batch !== "function" ||
      typeof ex.bvh_cast_heightfield_batch !== "function"
    ) {
      return null;
    }

    ex.bvh_reset();
    const posPtr = ex.bvh_alloc(positions.byteLength);
    const idxPtr = ex.bvh_alloc(indices.byteLength);
    const layerPtr = ex.bvh_alloc(triCount);
    const meshIdPtr = ex.bvh_alloc(triCount * 2);
    if (!posPtr || !idxPtr || !layerPtr || !meshIdPtr) return null;

    new Float32Array(ex.memory.buffer, posPtr, positions.length).set(positions);
    new Uint32Array(ex.memory.buffer, idxPtr, indices.length).set(indices);
    const layersU8 = new Uint8Array(ex.memory.buffer, layerPtr, triCount);
    for (let t = 0; t < triCount; t += 1) {
      const m = meshes[triMeshIds[t]];
      layersU8[t] = m ? (m.layer & 0xff) : ARENA_GEOMETRY_LAYER.STATIC_COLLISION;
    }
    const meshIdsU16 = new Uint16Array(ex.memory.buffer, meshIdPtr, triCount);
    meshIdsU16.set(triMeshIds.subarray(0, triCount));

    const nodeCount = ex.bvh_build(posPtr, vertCount, idxPtr, triCount, layerPtr, meshIdPtr);
    if (!nodeCount) return null;

    // Reusable scratch buffers allocated lazily after the permanent BVH
    let batchCap = 0;
    let origPtr = 0;
    let dirPtr = 0;
    let maxDistPtr = 0;
    let outDistPtr = 0;
    let outNormPtr = 0;
    let outTriPtr = 0;
    let skipPtr = 0;
    let skipCap = 0;

    function ensureBatchScratch(n) {
      if (n <= batchCap) return true;
      const cap = Math.max(256, n);
      origPtr = ex.bvh_alloc(cap * 3 * 4);
      dirPtr = ex.bvh_alloc(cap * 3 * 4);
      maxDistPtr = ex.bvh_alloc(cap * 4);
      outDistPtr = ex.bvh_alloc(cap * 4);
      outNormPtr = ex.bvh_alloc(cap * 3 * 4);
      outTriPtr = ex.bvh_alloc(cap * 4);
      if (!origPtr || !dirPtr || !maxDistPtr || !outDistPtr || !outNormPtr || !outTriPtr) {
        return false;
      }
      batchCap = cap;
      return true;
    }

    function setSkipMeshIds(localMeshIds) {
      if (!localMeshIds || localMeshIds.length === 0) {
        ex.bvh_set_skip_meshes(0, 0);
        return;
      }
      if (localMeshIds.length > skipCap) {
        skipCap = Math.max(32, localMeshIds.length);
        skipPtr = ex.bvh_alloc(skipCap * 2);
      }
      if (!skipPtr) return;
      new Uint16Array(ex.memory.buffer, skipPtr, localMeshIds.length).set(localMeshIds);
      ex.bvh_set_skip_meshes(skipPtr, localMeshIds.length);
    }

    return {
      nodeCount,
      setSkipMeshIds,
      castRays(origins, dirs, maxDist, n, flags, staticMask) {
        if (!ensureBatchScratch(n)) return null;
        const memBuf = ex.memory.buffer;
        const oF32 = new Float32Array(memBuf, origPtr, n * 3);
        const dF32 = new Float32Array(memBuf, dirPtr, n * 3);
        if (origins instanceof Float32Array) {
          oF32.set(origins.subarray(0, n * 3));
        } else {
          for (let i = 0; i < n; i += 1) {
            const o = origins[i];
            const b = i * 3;
            oF32[b] = Number(o[0]) || 0;
            oF32[b + 1] = Number(o[1]) || 0;
            oF32[b + 2] = Number(o[2]) || 0;
          }
        }
        if (dirs instanceof Float32Array) {
          dF32.set(dirs.subarray(0, n * 3));
        } else {
          for (let i = 0; i < n; i += 1) {
            const d = dirs[i];
            const b = i * 3;
            dF32[b] = Number(d[0]) || 0;
            dF32[b + 1] = Number(d[1]) || 0;
            dF32[b + 2] = Number(d[2]) || 0;
          }
        }
        let useDistPtr = 0;
        let scalarDist = 0;
        if (maxDist instanceof Float32Array) {
          new Float32Array(memBuf, maxDistPtr, n).set(maxDist.subarray(0, n));
          useDistPtr = maxDistPtr;
        } else if (Array.isArray(maxDist)) {
          const mdF32 = new Float32Array(memBuf, maxDistPtr, n);
          for (let i = 0; i < n; i += 1) mdF32[i] = Number(maxDist[i]) || 0;
          useDistPtr = maxDistPtr;
        } else {
          scalarDist = Number(maxDist) || 0;
        }

        ex.bvh_cast_rays_batch(
          origPtr,
          dirPtr,
          useDistPtr,
          scalarDist,
          n,
          flags >>> 0,
          staticMask >>> 0,
          outDistPtr,
          outNormPtr,
          outTriPtr
        );

        const curBuf = ex.memory.buffer;
        return {
          origins: new Float32Array(curBuf, origPtr, n * 3),
          dirs: new Float32Array(curBuf, dirPtr, n * 3),
          dists: new Float32Array(curBuf, outDistPtr, n),
          norms: new Float32Array(curBuf, outNormPtr, n * 3),
          tris: new Int32Array(curBuf, outTriPtr, n),
        };
      },
      castHeightfield(points, n, zRefOffset, maxDrop, flags, staticMask, zMin, zMax) {
        if (!ensureBatchScratch(n)) return null;
        const memBuf = ex.memory.buffer;
        const pF32 = new Float32Array(memBuf, origPtr, n * 3);
        if (points instanceof Float32Array) {
          pF32.set(points.subarray(0, n * 3));
        } else {
          for (let i = 0; i < n; i += 1) {
            const pt = points[i];
            const b = i * 3;
            pF32[b] = Number(pt[0]) || 0;
            pF32[b + 1] = Number(pt[1]) || 0;
            pF32[b + 2] = Number.isFinite(Number(pt[2])) ? Number(pt[2]) : 0;
          }
        }
        const loZ = Number.isFinite(zMin) ? zMin : -1e30;
        const hiZ = Number.isFinite(zMax) ? zMax : 1e30;
        ex.bvh_cast_heightfield_batch(
          origPtr,
          n,
          zRefOffset,
          maxDrop,
          flags >>> 0,
          staticMask >>> 0,
          loZ,
          hiZ,
          outDistPtr,
          outNormPtr,
          outTriPtr
        );
        const curBuf = ex.memory.buffer;
        return {
          points: new Float32Array(curBuf, origPtr, n * 3),
          dists: new Float32Array(curBuf, outDistPtr, n),
          norms: new Float32Array(curBuf, outNormPtr, n * 3),
          tris: new Int32Array(curBuf, outTriPtr, n),
        };
      },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// In-Sandbox Zero-IPC Optional World Query Engine
// ---------------------------------------------------------------------------

export function createSandboxWorldQueryEngine(trackWorld, engineOpts = {}) {
  const world = trackWorld && typeof trackWorld === "object" ? trackWorld : null;
  const allowWasmBvh = engineOpts.useWasmBvh !== false;
  const positions = world && world.positions instanceof Float32Array ? world.positions : new Float32Array(0);
  const indices = world && world.indices instanceof Uint32Array ? world.indices : new Uint32Array(0);
  const triMeshIds = world && world.triMeshIds instanceof Uint16Array ? world.triMeshIds : new Uint16Array(0);
  const meshes = world && Array.isArray(world.meshes) ? world.meshes : [];
  const routeSections = world && Array.isArray(world.routeSections) ? world.routeSections : [];
  const courseGraph = world && world.courseGraph ? world.courseGraph : null;

  // Map original KTKZ mesh index -> local compact mesh record for movable surfaces metadata lookup.
  const meshByOriginalIndex = new Map();
  for (let i = 0; i < meshes.length; i += 1) {
    if (Number.isInteger(meshes[i].originalMeshIndex)) {
      meshByOriginalIndex.set(meshes[i].originalMeshIndex, meshes[i]);
    }
  }

  let bvh = null;
  let wasmBvh = undefined; // undefined = not yet attempted, null = unavailable
  let queryCount = 0;
  const travStack = new Int32Array(128);
  const scratchNormal = new Float32Array(3);
  const scratchPt = new Float32Array(3);

  let dynamicWorld = {
    schema: ARENA_DYNAMIC_WORLD_SCHEMA,
    timeMs: 0,
    opponents: [],
    dynamicObstacles: { count: 0, items: [], hasTriangles: false, triangles: null, velocities: null, obstacleIds: null },
    movableSurfaces: null,
    eventZones: null,
  };
  let overriddenStaticMeshOriginalSet = null;

  function syncWasmSkipMeshes() {
    if (!wasmBvh) return;
    if (!overriddenStaticMeshOriginalSet || overriddenStaticMeshOriginalSet.size === 0) {
      wasmBvh.setSkipMeshIds(null);
      return;
    }
    const skipIds = [];
    for (const origIdx of overriddenStaticMeshOriginalSet) {
      const m = meshByOriginalIndex.get(origIdx);
      if (m && Number.isInteger(m.id)) skipIds.push(m.id);
    }
    wasmBvh.setSkipMeshIds(skipIds);
  }

  function ensureWasmBvh() {
    if (!allowWasmBvh) return null;
    if (wasmBvh === undefined) {
      wasmBvh = indices.length >= 3 ? createWasmBvhHandle(positions, indices, triMeshIds, meshes) : null;
      if (wasmBvh) syncWasmSkipMeshes();
    }
    return wasmBvh;
  }

  function ensureBvh() {
    if (bvh === null && indices.length >= 3) {
      bvh = buildFlatBvh(positions, indices, triMeshIds, meshes);
    }
    return bvh;
  }

  function hasActiveDynamicGeometry(layerMask) {
    const mov = dynamicWorld && dynamicWorld.movableSurfaces;
    if ((layerMask & ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE) !== 0 && mov && mov.triCount > 0 && mov.triangles) {
      return true;
    }
    const dynObs = dynamicWorld && dynamicWorld.dynamicObstacles;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE) !== 0 && dynObs) {
      if ((dynObs.hasTriangles && dynObs.triangles && dynObs.triangles.length >= 9) ||
          (Array.isArray(dynObs.items) && dynObs.items.length > 0)) {
        return true;
      }
    }
    const evz = dynamicWorld && dynamicWorld.eventZones;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT) !== 0 && evz && evz.triCount > 0 && evz.triangles) {
      return true;
    }
    return false;
  }

  function makeStaticHit(dist, ox, oy, oz, dx, dy, dz, nx, ny, nz, triIdx) {
    const mIdx = triMeshIds[triIdx];
    const mesh = meshes[mIdx];
    return {
      hit: true,
      distance: dist,
      normal: [nx, ny, nz],
      point: [ox + dx * dist, oy + dy * dist, oz + dz * dist],
      layer: mesh ? mesh.layer : ARENA_GEOMETRY_LAYER.STATIC_COLLISION,
      meshId: mIdx,
      triangleIndex: triIdx,
      surfaceCode: mesh ? mesh.surfaceCode : ARENA_SURFACE_CODE.NONE,
      specialSurface: mesh ? mesh.specialSurface : ARENA_SPECIAL_SURFACE.NONE,
      railSurfaceId: mesh ? mesh.railSurfaceId : ARENA_RAIL_SURFACE.NONE,
      eventKind: mesh ? mesh.eventKind : ARENA_SURFACE_EVENT.NONE,
      velocity: [0, 0, 0],
    };
  }

  function castSingleRay(ox, oy, oz, rdx, rdy, rdz, maxDist, flags, layerMask, allHits, maxHitsPerRay) {
    if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz)) {
      return allHits ? [] : { hit: false, distance: null, normal: null, point: null };
    }
    const dLen = Math.hypot(rdx, rdy, rdz);
    if (!Number.isFinite(dLen) || !(dLen > 1e-12) || !Number.isFinite(maxDist) || !(maxDist > 0)) {
      return allHits ? [] : { hit: false, distance: null, normal: null, point: null };
    }
    const dx = rdx / dLen;
    const dy = rdy / dLen;
    const dz = rdz / dLen;
    const invDx = Math.abs(dx) > 1e-12 ? 1.0 / dx : (dx >= 0 ? 1e30 : -1e30);
    const invDy = Math.abs(dy) > 1e-12 ? 1.0 / dy : (dy >= 0 ? 1e30 : -1e30);
    const invDz = Math.abs(dz) > 1e-12 ? 1.0 / dz : (dz >= 0 ? 1e30 : -1e30);
    const cullBackface = (flags & ARENA_RAY_FLAGS.BACKFACE_CULL) !== 0;
    const verticalGate = (flags & ARENA_RAY_FLAGS.VERTICAL_GATE) !== 0;

    const hits = allHits ? [] : null;
    let bestDist = maxDist;
    let bestHit = null;

    const recordHit = (hitObj) => {
      if (allHits) {
        hits.push(hitObj);
      } else if (hitObj.distance <= bestDist) {
        bestDist = hitObj.distance;
        bestHit = hitObj;
      }
    };

    // 1. Static collision + static event layers via lazy BVH
    const staticMask = layerMask & (ARENA_GEOMETRY_LAYER.STATIC_COLLISION | ARENA_GEOMETRY_LAYER.STATIC_EVENT);
    if (staticMask !== 0) {
      const tree = ensureBvh();
      if (tree) {
        const { nodeBounds, nodeLeft, nodeRightOrCount, nodeLayerMask, triOrder, triLayers } = tree;
        let sp = 0;
        if (
          (nodeLayerMask[0] & staticMask) !== 0 &&
          rayAabbIntersect(
            ox, oy, oz, invDx, invDy, invDz,
            nodeBounds[0], nodeBounds[1], nodeBounds[2],
            nodeBounds[3], nodeBounds[4], nodeBounds[5],
            allHits ? maxDist : bestDist
          ) >= 0
        ) {
          travStack[sp++] = 0;
        }
        while (sp > 0) {
          const nIdx = travStack[--sp];
          const rc = nodeRightOrCount[nIdx];
          if (rc < 0) {
            const start = nodeLeft[nIdx];
            const end = start - rc;
            for (let i = start; i < end; i += 1) {
              const t = triOrder[i];
              if ((triLayers[t] & staticMask) === 0) continue;
              if (overriddenStaticMeshOriginalSet) {
                const m = meshes[triMeshIds[t]];
                if (m && overriddenStaticMeshOriginalSet.has(m.originalMeshIndex)) continue;
              }
              const i0 = indices[t * 3] * 3;
              const i1 = indices[t * 3 + 1] * 3;
              const i2 = indices[t * 3 + 2] * 3;
              const d = rayTriangleIntersect(
                ox, oy, oz, dx, dy, dz,
                allHits ? maxDist : bestDist,
                positions[i0], positions[i0 + 1], positions[i0 + 2],
                positions[i1], positions[i1 + 1], positions[i1 + 2],
                positions[i2], positions[i2 + 1], positions[i2 + 2],
                cullBackface, verticalGate, scratchNormal
              );
              if (d >= 0) {
                recordHit(
                  makeStaticHit(d, ox, oy, oz, dx, dy, dz, scratchNormal[0], scratchNormal[1], scratchNormal[2], t)
                );
              }
            }
          } else {
            const lIdx = nodeLeft[nIdx];
            const rIdx = rc;
            const limit = allHits ? maxDist : bestDist;
            let dl = -1;
            let dr = -1;
            if ((nodeLayerMask[lIdx] & staticMask) !== 0) {
              const lb = lIdx * 6;
              dl = rayAabbIntersect(
                ox, oy, oz, invDx, invDy, invDz,
                nodeBounds[lb], nodeBounds[lb + 1], nodeBounds[lb + 2],
                nodeBounds[lb + 3], nodeBounds[lb + 4], nodeBounds[lb + 5],
                limit
              );
            }
            if ((nodeLayerMask[rIdx] & staticMask) !== 0) {
              const rb = rIdx * 6;
              dr = rayAabbIntersect(
                ox, oy, oz, invDx, invDy, invDz,
                nodeBounds[rb], nodeBounds[rb + 1], nodeBounds[rb + 2],
                nodeBounds[rb + 3], nodeBounds[rb + 4], nodeBounds[rb + 5],
                limit
              );
            }
            if (dl >= 0 && dr >= 0) {
              // Visit nearer child first for tighter bestDist pruning.
              if (dl <= dr) {
                travStack[sp++] = rIdx;
                travStack[sp++] = lIdx;
              } else {
                travStack[sp++] = lIdx;
                travStack[sp++] = rIdx;
              }
            } else if (dl >= 0) {
              travStack[sp++] = lIdx;
            } else if (dr >= 0) {
              travStack[sp++] = rIdx;
            }
          }
        }
      }
    }

    // 2. Movable track surfaces layer
    const mov = dynamicWorld && dynamicWorld.movableSurfaces;
    if ((layerMask & ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE) !== 0 && mov && mov.triCount > 0 && mov.triangles) {
      const tris = mov.triangles;
      const vels = mov.velocities;
      const mIdxs = mov.meshIndices;
      for (let t = 0; t < mov.triCount; t += 1) {
        const b = t * 9;
        const d = rayTriangleIntersect(
          ox, oy, oz, dx, dy, dz,
          allHits ? maxDist : bestDist,
          tris[b], tris[b + 1], tris[b + 2],
          tris[b + 3], tris[b + 4], tris[b + 5],
          tris[b + 6], tris[b + 7], tris[b + 8],
          cullBackface, verticalGate, scratchNormal
        );
        if (d >= 0) {
          const origIdx = mIdxs ? mIdxs[t] : -1;
          const meshMeta = meshByOriginalIndex.get(origIdx) || null;
          recordHit({
            hit: true,
            distance: d,
            normal: [scratchNormal[0], scratchNormal[1], scratchNormal[2]],
            point: [ox + dx * d, oy + dy * d, oz + dz * d],
            layer: ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE,
            meshId: meshMeta ? meshMeta.id : origIdx,
            triangleIndex: t,
            surfaceCode: meshMeta ? meshMeta.surfaceCode : ARENA_SURFACE_CODE.NONE,
            specialSurface: meshMeta ? meshMeta.specialSurface : ARENA_SPECIAL_SURFACE.NONE,
            railSurfaceId: meshMeta ? meshMeta.railSurfaceId : ARENA_RAIL_SURFACE.NONE,
            eventKind: meshMeta ? meshMeta.eventKind : ARENA_SURFACE_EVENT.NONE,
            velocity: vels ? [vels[t * 3], vels[t * 3 + 1], vels[t * 3 + 2]] : [0, 0, 0],
          });
        }
      }
    }

    // 3. Dynamic collidable obstacles layer (exact triangles if subscribed, AABB fallback otherwise)
    const dynObs = dynamicWorld && dynamicWorld.dynamicObstacles;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE) !== 0 && dynObs) {
      if (dynObs.hasTriangles && dynObs.triangles && dynObs.triangles.length >= 9) {
        const tris = dynObs.triangles;
        const vels = dynObs.velocities;
        const obsIds = dynObs.obstacleIds;
        const triCount = tris.length / 9;
        for (let t = 0; t < triCount; t += 1) {
          const b = t * 9;
          const d = rayTriangleIntersect(
            ox, oy, oz, dx, dy, dz,
            allHits ? maxDist : bestDist,
            tris[b], tris[b + 1], tris[b + 2],
            tris[b + 3], tris[b + 4], tris[b + 5],
            tris[b + 6], tris[b + 7], tris[b + 8],
            cullBackface, verticalGate, scratchNormal
          );
          if (d >= 0) {
            recordHit({
              hit: true,
              distance: d,
              normal: [scratchNormal[0], scratchNormal[1], scratchNormal[2]],
              point: [ox + dx * d, oy + dy * d, oz + dz * d],
              layer: ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE,
              meshId: obsIds ? obsIds[t] : 0,
              triangleIndex: t,
              surfaceCode: ARENA_SURFACE_CODE.NONE,
              specialSurface: ARENA_SPECIAL_SURFACE.NONE,
              railSurfaceId: ARENA_RAIL_SURFACE.NONE,
              eventKind: ARENA_SURFACE_EVENT.NONE,
              velocity: vels ? [vels[t * 3], vels[t * 3 + 1], vels[t * 3 + 2]] : [0, 0, 0],
            });
          }
        }
      } else if (Array.isArray(dynObs.items) && dynObs.items.length > 0) {
        for (let i = 0; i < dynObs.items.length; i += 1) {
          const item = dynObs.items[i];
          const d = rayAabbWithNormal(
            ox, oy, oz, dx, dy, dz, invDx, invDy, invDz,
            item.min[0], item.min[1], item.min[2],
            item.max[0], item.max[1], item.max[2],
            allHits ? maxDist : bestDist,
            scratchNormal
          );
          if (d >= 0) {
            if (verticalGate && Math.abs(scratchNormal[2]) < VERTICAL_GATE_COS_MIN) continue;
            recordHit({
              hit: true,
              distance: d,
              normal: [scratchNormal[0], scratchNormal[1], scratchNormal[2]],
              point: [ox + dx * d, oy + dy * d, oz + dz * d],
              layer: ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE,
              meshId: item.id,
              triangleIndex: -1,
              isAabbProxy: true,
              surfaceCode: ARENA_SURFACE_CODE.NONE,
              specialSurface: ARENA_SPECIAL_SURFACE.NONE,
              railSurfaceId: ARENA_RAIL_SURFACE.NONE,
              eventKind: ARENA_SURFACE_EVENT.NONE,
              velocity: Array.isArray(item.velocity) ? item.velocity : [0, 0, 0],
            });
          }
        }
      }
    }

    // 4. Dynamic event trigger zones layer
    const evz = dynamicWorld && dynamicWorld.eventZones;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT) !== 0 && evz && evz.triCount > 0 && evz.triangles) {
      const tris = evz.triangles;
      const eFlags = evz.flags;
      for (let t = 0; t < evz.triCount; t += 1) {
        const b = t * 9;
        const d = rayTriangleIntersect(
          ox, oy, oz, dx, dy, dz,
          allHits ? maxDist : bestDist,
          tris[b], tris[b + 1], tris[b + 2],
          tris[b + 3], tris[b + 4], tris[b + 5],
          tris[b + 6], tris[b + 7], tris[b + 8],
          cullBackface, verticalGate, scratchNormal
        );
        if (d >= 0) {
          recordHit({
            hit: true,
            distance: d,
            normal: [scratchNormal[0], scratchNormal[1], scratchNormal[2]],
            point: [ox + dx * d, oy + dy * d, oz + dz * d],
            layer: ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT,
            meshId: 0,
            triangleIndex: t,
            surfaceCode: ARENA_SURFACE_CODE.NONE,
            specialSurface: ARENA_SPECIAL_SURFACE.NONE,
            railSurfaceId: ARENA_RAIL_SURFACE.NONE,
            eventKind: eFlags ? eFlags[t] : 1,
            velocity: [0, 0, 0],
          });
        }
      }
    }

    if (allHits) {
      hits.sort((a, b) => a.distance - b.distance);
      // Collapse shared-edge double-hits on the exact same mesh/layer at identical distance & normal.
      const deduped = [];
      for (let i = 0; i < hits.length; i += 1) {
        const h = hits[i];
        let isDup = false;
        for (let k = deduped.length - 1; k >= 0; k -= 1) {
          const prev = deduped[k];
          if (h.distance - prev.distance > 1e-4) break;
          if (
            prev.layer === h.layer &&
            prev.meshId === h.meshId &&
            (prev.normal[0] * h.normal[0] + prev.normal[1] * h.normal[1] + prev.normal[2] * h.normal[2]) > 0.99
          ) {
            isDup = true;
            break;
          }
        }
        if (!isDup) {
          deduped.push(h);
          if (Number.isInteger(maxHitsPerRay) && maxHitsPerRay > 0 && deduped.length >= maxHitsPerRay) {
            break;
          }
        }
      }
      return deduped;
    }
    return bestHit || { hit: false, distance: null, normal: null, point: null };
  }

  function queryRaysBatch(origins, dirs, maxDist, optsOrFlags = 0) {
    queryCount += 1;
    const isFlatOrig = origins instanceof Float32Array;
    const isFlatDirs = dirs instanceof Float32Array;
    const nOrig = isFlatOrig ? Math.floor(origins.length / 3) : (Array.isArray(origins) ? origins.length : 0);
    const nDirs = isFlatDirs ? Math.floor(dirs.length / 3) : (Array.isArray(dirs) ? dirs.length : 0);
    const n = Math.min(nOrig, nDirs);

    const isObj = optsOrFlags && typeof optsOrFlags === "object";
    const flags = isObj ? (Number(optsOrFlags.flags) || 0) : (Number(optsOrFlags) || 0);
    const allHits = Boolean(isObj && optsOrFlags.allHits === true);
    const packed = Boolean(isObj && optsOrFlags.packed === true);
    const layerMask = isObj && Number.isInteger(optsOrFlags.layerMask)
      ? optsOrFlags.layerMask
      : (allHits ? ARENA_GEOMETRY_LAYER.ALL : ARENA_GEOMETRY_LAYER.ALL_COLLIDABLE);
    const maxHitsPerRay = isObj && Number.isInteger(optsOrFlags.maxHitsPerRay) ? optsOrFlags.maxHitsPerRay : 0;

    const isArrDist = Array.isArray(maxDist) || maxDist instanceof Float32Array;
    const scalarDist = Number(maxDist) || 0;
    const staticMask = layerMask & (ARENA_GEOMETRY_LAYER.STATIC_COLLISION | ARENA_GEOMETRY_LAYER.STATIC_EVENT);
    const dynMask = layerMask & (
      ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE |
      ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE |
      ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT
    );

    // Fast WASM SIMD128 batch path for nearest-hit raycasts (sub-millisecond for 2048 rays!)
    if (!allHits && n > 0 && staticMask !== 0) {
      const wb = ensureWasmBvh();
      if (wb) {
        const wRes = wb.castRays(origins, dirs, maxDist, n, flags, staticMask);
        if (wRes) {
          const needDyn = dynMask !== 0 && hasActiveDynamicGeometry(dynMask);
          if (packed) {
            const distances = new Float32Array(wRes.dists);
            const normals = new Float32Array(wRes.norms);
            const triangles = new Int32Array(wRes.tris);
            const meshIds = new Int32Array(n);
            const layers = new Uint8Array(n);
            const surfaceCodes = new Uint8Array(n);
            const specialSurfaces = new Uint8Array(n);
            const eventKinds = new Uint8Array(n);
            for (let i = 0; i < n; i += 1) {
              const t = triangles[i];
              if (t >= 0) {
                const mIdx = triMeshIds[t];
                const mesh = meshes[mIdx];
                meshIds[i] = mIdx;
                layers[i] = mesh ? mesh.layer : ARENA_GEOMETRY_LAYER.STATIC_COLLISION;
                surfaceCodes[i] = mesh ? mesh.surfaceCode : ARENA_SURFACE_CODE.NONE;
                specialSurfaces[i] = mesh ? mesh.specialSurface : ARENA_SPECIAL_SURFACE.NONE;
                eventKinds[i] = mesh ? mesh.eventKind : ARENA_SURFACE_EVENT.NONE;
              } else {
                meshIds[i] = -1;
              }
              if (needDyn) {
                const b = i * 3;
                const lim = distances[i] >= 0 ? distances[i] : (isArrDist ? (Number(maxDist[i]) || 0) : scalarDist);
                const dh = castSingleRay(
                  wRes.origins[b], wRes.origins[b + 1], wRes.origins[b + 2],
                  wRes.dirs[b], wRes.dirs[b + 1], wRes.dirs[b + 2],
                  lim, flags, dynMask, false, 0
                );
                if (dh && dh.hit && (distances[i] < 0 || dh.distance <= distances[i])) {
                  distances[i] = dh.distance;
                  normals[b] = dh.normal[0];
                  normals[b + 1] = dh.normal[1];
                  normals[b + 2] = dh.normal[2];
                  triangles[i] = dh.triangleIndex;
                  meshIds[i] = dh.meshId;
                  layers[i] = dh.layer;
                  surfaceCodes[i] = dh.surfaceCode;
                  specialSurfaces[i] = dh.specialSurface;
                  eventKinds[i] = dh.eventKind;
                }
              }
            }
            return {
              count: n,
              distances,
              normals,
              triangles,
              meshIds,
              layers,
              surfaceCodes,
              specialSurfaces,
              eventKinds,
            };
          }

          const out = new Array(n);
          const wOrig = wRes.origins;
          const wDirs = wRes.dirs;
          const wDists = wRes.dists;
          const wNorms = wRes.norms;
          const wTris = wRes.tris;
          for (let i = 0; i < n; i += 1) {
            const b = i * 3;
            const ox = wOrig[b], oy = wOrig[b + 1], oz = wOrig[b + 2];
            const rdx = wDirs[b], rdy = wDirs[b + 1], rdz = wDirs[b + 2];
            const t = wTris[i];
            let best = null;
            if (t >= 0) {
              const dLen = Math.hypot(rdx, rdy, rdz) || 1;
              const invL = 1.0 / dLen;
              best = makeStaticHit(
                wDists[i],
                ox, oy, oz,
                rdx * invL, rdy * invL, rdz * invL,
                wNorms[b], wNorms[b + 1], wNorms[b + 2],
                t
              );
            }
            if (needDyn) {
              const lim = best ? best.distance : (isArrDist ? (Number(maxDist[i]) || 0) : scalarDist);
              const dh = castSingleRay(ox, oy, oz, rdx, rdy, rdz, lim, flags, dynMask, false, 0);
              if (dh && dh.hit && (!best || dh.distance <= best.distance)) {
                best = dh;
              }
            }
            out[i] = best || { hit: false, distance: null, normal: null, point: null };
          }
          return out;
        }
      }
    }

    if (packed && !allHits) {
      const distances = new Float32Array(n).fill(-1);
      const normals = new Float32Array(n * 3);
      const triangles = new Int32Array(n).fill(-1);
      const meshIds = new Int32Array(n).fill(-1);
      const layers = new Uint8Array(n);
      const surfaceCodes = new Uint8Array(n);
      const specialSurfaces = new Uint8Array(n);
      const eventKinds = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        const b = i * 3;
        const ox = isFlatOrig ? origins[b] : (Number(origins[i][0]) || 0);
        const oy = isFlatOrig ? origins[b + 1] : (Number(origins[i][1]) || 0);
        const oz = isFlatOrig ? origins[b + 2] : (Number(origins[i][2]) || 0);
        const dx = isFlatDirs ? dirs[b] : (Number(dirs[i][0]) || 0);
        const dy = isFlatDirs ? dirs[b + 1] : (Number(dirs[i][1]) || 0);
        const dz = isFlatDirs ? dirs[b + 2] : (Number(dirs[i][2]) || 0);
        const md = isArrDist ? (Number(maxDist[i]) || 0) : scalarDist;
        const h = castSingleRay(ox, oy, oz, dx, dy, dz, md, flags, layerMask, false, 0);
        if (h && h.hit) {
          distances[i] = h.distance;
          normals[b] = h.normal[0];
          normals[b + 1] = h.normal[1];
          normals[b + 2] = h.normal[2];
          triangles[i] = h.triangleIndex;
          meshIds[i] = h.meshId;
          layers[i] = h.layer;
          surfaceCodes[i] = h.surfaceCode;
          specialSurfaces[i] = h.specialSurface;
          eventKinds[i] = h.eventKind;
        }
      }
      return {
        count: n,
        distances,
        normals,
        triangles,
        meshIds,
        layers,
        surfaceCodes,
        specialSurfaces,
        eventKinds,
      };
    }

    const out = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const b = i * 3;
      const ox = isFlatOrig ? origins[b] : (Number(origins[i][0]) || 0);
      const oy = isFlatOrig ? origins[b + 1] : (Number(origins[i][1]) || 0);
      const oz = isFlatOrig ? origins[b + 2] : (Number(origins[i][2]) || 0);
      const dx = isFlatDirs ? dirs[b] : (Number(dirs[i][0]) || 0);
      const dy = isFlatDirs ? dirs[b + 1] : (Number(dirs[i][1]) || 0);
      const dz = isFlatDirs ? dirs[b + 2] : (Number(dirs[i][2]) || 0);
      const md = isArrDist ? (Number(maxDist[i]) || 0) : scalarDist;
      out[i] = castSingleRay(ox, oy, oz, dx, dy, dz, md, flags, layerMask, allHits, maxHitsPerRay);
    }
    return out;
  }

  function queryRaysAllBatch(origins, dirs, maxDist, opts = {}) {
    const o = opts && typeof opts === "object" ? opts : {};
    return queryRaysBatch(origins, dirs, maxDist, {
      flags: o.flags || 0,
      layerMask: Number.isInteger(o.layerMask) ? o.layerMask : ARENA_GEOMETRY_LAYER.ALL,
      allHits: true,
      maxHitsPerRay: Number.isInteger(o.maxHitsPerRay) ? o.maxHitsPerRay : 0,
    });
  }

  function queryHeightfieldBatch(points, opts = {}) {
    queryCount += 1;
    const isFlat = points instanceof Float32Array;
    const n = isFlat ? Math.floor(points.length / 3) : (Array.isArray(points) ? points.length : 0);
    const o = opts && typeof opts === "object" ? opts : {};
    const zRefOffset = Number.isFinite(Number(o.zRefOffset)) ? Number(o.zRefOffset) : 50;
    const maxDrop = Number.isFinite(Number(o.maxDrop)) ? Number(o.maxDrop) : 200;
    const flags = Number(o.flags) || 0;
    const allHits = Boolean(o.allHits === true);
    const packed = Boolean(o.packed === true);
    const layerMask = Number.isInteger(o.layerMask)
      ? o.layerMask
      : (allHits ? ARENA_GEOMETRY_LAYER.ALL : ARENA_GEOMETRY_LAYER.ALL_COLLIDABLE);
    const zMin = Number.isFinite(Number(o.zMin)) ? Number(o.zMin) : -Infinity;
    const zMax = Number.isFinite(Number(o.zMax)) ? Number(o.zMax) : Infinity;
    const maxHitsPerPoint = Number.isInteger(o.maxHitsPerPoint) ? o.maxHitsPerPoint : 0;

    const staticMask = layerMask & (ARENA_GEOMETRY_LAYER.STATIC_COLLISION | ARENA_GEOMETRY_LAYER.STATIC_EVENT);
    const dynMask = layerMask & (
      ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE |
      ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE |
      ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT
    );

    if (!allHits && n > 0 && staticMask !== 0) {
      const wb = ensureWasmBvh();
      if (wb) {
        const wRes = wb.castHeightfield(points, n, zRefOffset, maxDrop, flags, staticMask, zMin, zMax);
        if (wRes) {
          const needDyn = dynMask !== 0 && hasActiveDynamicGeometry(dynMask);
          if (packed) {
            const distances = new Float32Array(wRes.dists);
            const normals = new Float32Array(wRes.norms);
            const triangles = new Int32Array(wRes.tris);
            const zValues = new Float32Array(n).fill(Number.NaN);
            const surfaceCodes = new Uint8Array(n);
            const specialSurfaces = new Uint8Array(n);
            const eventKinds = new Uint8Array(n);
            for (let i = 0; i < n; i += 1) {
              const b = i * 3;
              const zStart = wRes.points[b + 2] + zRefOffset;
              const t = triangles[i];
              if (t >= 0) {
                zValues[i] = zStart - distances[i];
                const mesh = meshes[triMeshIds[t]];
                surfaceCodes[i] = mesh ? mesh.surfaceCode : ARENA_SURFACE_CODE.NONE;
                specialSurfaces[i] = mesh ? mesh.specialSurface : ARENA_SPECIAL_SURFACE.NONE;
                eventKinds[i] = mesh ? mesh.eventKind : ARENA_SURFACE_EVENT.NONE;
              }
              if (needDyn) {
                const lim = distances[i] >= 0 ? distances[i] : maxDrop;
                const dh = castSingleRay(wRes.points[b], wRes.points[b + 1], zStart, 0, 0, -1, lim, flags, dynMask, false, 0);
                if (dh && dh.hit && dh.point[2] >= zMin && dh.point[2] <= zMax && (distances[i] < 0 || dh.distance <= distances[i])) {
                  distances[i] = dh.distance;
                  zValues[i] = dh.point[2];
                  normals[b] = dh.normal[0];
                  normals[b + 1] = dh.normal[1];
                  normals[b + 2] = dh.normal[2];
                  triangles[i] = dh.triangleIndex;
                  surfaceCodes[i] = dh.surfaceCode;
                  specialSurfaces[i] = dh.specialSurface;
                  eventKinds[i] = dh.eventKind;
                }
              }
            }
            return { count: n, z: zValues, distances, normals, triangles, surfaceCodes, specialSurfaces, eventKinds };
          }

          const out = new Array(n);
          for (let i = 0; i < n; i += 1) {
            const b = i * 3;
            const x = wRes.points[b];
            const y = wRes.points[b + 1];
            const zStart = wRes.points[b + 2] + zRefOffset;
            const t = wRes.tris[i];
            let best = null;
            if (t >= 0) {
              const d = wRes.dists[i];
              const h = makeStaticHit(d, x, y, zStart, 0, 0, -1, wRes.norms[b], wRes.norms[b + 1], wRes.norms[b + 2], t);
              best = { ...h, z: h.point[2] };
            }
            if (needDyn) {
              const lim = best ? best.distance : maxDrop;
              const dh = castSingleRay(x, y, zStart, 0, 0, -1, lim, flags, dynMask, false, 0);
              if (dh && dh.hit && dh.point && dh.point[2] >= zMin && dh.point[2] <= zMax && (!best || dh.distance <= best.distance)) {
                best = { ...dh, z: dh.point[2] };
              }
            }
            out[i] = best || { hit: false, z: null, normal: null, point: null, distance: null };
          }
          return out;
        }
      }
    }

    if (packed && !allHits) {
      const zValues = new Float32Array(n).fill(Number.NaN);
      const distances = new Float32Array(n).fill(-1);
      const normals = new Float32Array(n * 3);
      const triangles = new Int32Array(n).fill(-1);
      const surfaceCodes = new Uint8Array(n);
      const specialSurfaces = new Uint8Array(n);
      const eventKinds = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        const b = i * 3;
        const x = isFlat ? points[b] : (Number(points[i][0]) || 0);
        const y = isFlat ? points[b + 1] : (Number(points[i][1]) || 0);
        const zBase = isFlat ? points[b + 2] : (Number.isFinite(Number(points[i][2])) ? Number(points[i][2]) : 0);
        const zStart = zBase + zRefOffset;
        const h = castSingleRay(x, y, zStart, 0, 0, -1, maxDrop, flags, layerMask, false, 0);
        if (h && h.hit && h.point && h.point[2] >= zMin && h.point[2] <= zMax) {
          distances[i] = h.distance;
          zValues[i] = h.point[2];
          normals[b] = h.normal[0];
          normals[b + 1] = h.normal[1];
          normals[b + 2] = h.normal[2];
          triangles[i] = h.triangleIndex;
          surfaceCodes[i] = h.surfaceCode;
          specialSurfaces[i] = h.specialSurface;
          eventKinds[i] = h.eventKind;
        }
      }
      return { count: n, z: zValues, distances, normals, triangles, surfaceCodes, specialSurfaces, eventKinds };
    }

    const out = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const b = i * 3;
      const x = isFlat ? points[b] : (Number(points[i][0]) || 0);
      const y = isFlat ? points[b + 1] : (Number(points[i][1]) || 0);
      const zStart = (isFlat ? points[b + 2] : (Number.isFinite(Number(points[i][2])) ? Number(points[i][2]) : 0)) + zRefOffset;
      if (allHits) {
        const rawHits = castSingleRay(x, y, zStart, 0, 0, -1, maxDrop, flags, layerMask, true, 0);
        const filtered = [];
        for (let k = 0; k < rawHits.length; k += 1) {
          const h = rawHits[k];
          const hz = h.point[2];
          if (hz < zMin || hz > zMax) continue;
          filtered.push({ ...h, z: hz });
          if (maxHitsPerPoint > 0 && filtered.length >= maxHitsPerPoint) break;
        }
        out[i] = filtered;
      } else {
        const h = castSingleRay(x, y, zStart, 0, 0, -1, maxDrop, flags, layerMask, false, 0);
        if (h && h.hit && h.point && h.point[2] >= zMin && h.point[2] <= zMax) {
          out[i] = { ...h, z: h.point[2] };
        } else {
          out[i] = { hit: false, z: null, normal: null, point: null, distance: null };
        }
      }
    }
    return out;
  }

  function queryAabbTriangles(min, max, opts = {}) {
    queryCount += 1;
    const o = opts && typeof opts === "object" ? opts : {};
    const layerMask = Number.isInteger(o.layerMask) ? o.layerMask : ARENA_GEOMETRY_LAYER.ALL_COLLIDABLE;
    const maxTriangles = Number.isInteger(o.maxTriangles) && o.maxTriangles > 0 ? o.maxTriangles : 1024;
    const minX = Number(min[0]) || 0;
    const minY = Number(min[1]) || 0;
    const minZ = Number(min[2]) || 0;
    const maxX = Number(max[0]) || 0;
    const maxY = Number(max[1]) || 0;
    const maxZ = Number(max[2]) || 0;

    const results = [];

    const triAabbOverlaps = (ax, ay, az, bx, by, bz, cx, cy, cz) => {
      const tMinX = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
      const tMaxX = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
      if (tMaxX < minX || tMinX > maxX) return false;
      const tMinY = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
      const tMaxY = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
      if (tMaxY < minY || tMinY > maxY) return false;
      const tMinZ = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz);
      const tMaxZ = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);
      return !(tMaxZ < minZ || tMinZ > maxZ);
    };

    const staticMask = layerMask & (ARENA_GEOMETRY_LAYER.STATIC_COLLISION | ARENA_GEOMETRY_LAYER.STATIC_EVENT);
    if (staticMask !== 0) {
      const tree = ensureBvh();
      if (tree) {
        const { nodeBounds, nodeLeft, nodeRightOrCount, nodeLayerMask, triOrder, triLayers } = tree;
        let sp = 0;
        if (
          (nodeLayerMask[0] & staticMask) !== 0 &&
          !(nodeBounds[3] < minX || nodeBounds[0] > maxX ||
            nodeBounds[4] < minY || nodeBounds[1] > maxY ||
            nodeBounds[5] < minZ || nodeBounds[2] > maxZ)
        ) {
          travStack[sp++] = 0;
        }
        while (sp > 0 && results.length < maxTriangles) {
          const nIdx = travStack[--sp];
          const rc = nodeRightOrCount[nIdx];
          if (rc < 0) {
            const start = nodeLeft[nIdx];
            const end = start - rc;
            for (let i = start; i < end && results.length < maxTriangles; i += 1) {
              const t = triOrder[i];
              if ((triLayers[t] & staticMask) === 0) continue;
              const mIdx = triMeshIds[t];
              const mesh = meshes[mIdx];
              if (overriddenStaticMeshOriginalSet && mesh && overriddenStaticMeshOriginalSet.has(mesh.originalMeshIndex)) {
                continue;
              }
              const i0 = indices[t * 3] * 3;
              const i1 = indices[t * 3 + 1] * 3;
              const i2 = indices[t * 3 + 2] * 3;
              const ax = positions[i0];
              const ay = positions[i0 + 1];
              const az = positions[i0 + 2];
              const bx = positions[i1];
              const by = positions[i1 + 1];
              const bz = positions[i1 + 2];
              const cx = positions[i2];
              const cy = positions[i2 + 1];
              const cz = positions[i2 + 2];
              if (!triAabbOverlaps(ax, ay, az, bx, by, bz, cx, cy, cz)) continue;
              results.push({
                a: [ax, ay, az],
                b: [bx, by, bz],
                c: [cx, cy, cz],
                normal: triangleNormal(ax, ay, az, bx, by, bz, cx, cy, cz),
                layer: mesh ? mesh.layer : ARENA_GEOMETRY_LAYER.STATIC_COLLISION,
                meshId: mIdx,
                triangleIndex: t,
                surfaceCode: mesh ? mesh.surfaceCode : ARENA_SURFACE_CODE.NONE,
                specialSurface: mesh ? mesh.specialSurface : ARENA_SPECIAL_SURFACE.NONE,
                railSurfaceId: mesh ? mesh.railSurfaceId : ARENA_RAIL_SURFACE.NONE,
                eventKind: mesh ? mesh.eventKind : ARENA_SURFACE_EVENT.NONE,
                velocity: [0, 0, 0],
              });
            }
          } else {
            const lIdx = nodeLeft[nIdx];
            const rIdx = rc;
            if ((nodeLayerMask[rIdx] & staticMask) !== 0) {
              const rb = rIdx * 6;
              if (!(nodeBounds[rb + 3] < minX || nodeBounds[rb] > maxX ||
                    nodeBounds[rb + 4] < minY || nodeBounds[rb + 1] > maxY ||
                    nodeBounds[rb + 5] < minZ || nodeBounds[rb + 2] > maxZ)) {
                travStack[sp++] = rIdx;
              }
            }
            if ((nodeLayerMask[lIdx] & staticMask) !== 0) {
              const lb = lIdx * 6;
              if (!(nodeBounds[lb + 3] < minX || nodeBounds[lb] > maxX ||
                    nodeBounds[lb + 4] < minY || nodeBounds[lb + 1] > maxY ||
                    nodeBounds[lb + 5] < minZ || nodeBounds[lb + 2] > maxZ)) {
                travStack[sp++] = lIdx;
              }
            }
          }
        }
      }
    }

    const pushFlatTriangles = (tris, vels, count, layer, getMeta) => {
      for (let t = 0; t < count && results.length < maxTriangles; t += 1) {
        const b = t * 9;
        const ax = tris[b];
        const ay = tris[b + 1];
        const az = tris[b + 2];
        const bx = tris[b + 3];
        const by = tris[b + 4];
        const bz = tris[b + 5];
        const cx = tris[b + 6];
        const cy = tris[b + 7];
        const cz = tris[b + 8];
        if (!triAabbOverlaps(ax, ay, az, bx, by, bz, cx, cy, cz)) continue;
        const meta = getMeta(t);
        results.push({
          a: [ax, ay, az],
          b: [bx, by, bz],
          c: [cx, cy, cz],
          normal: triangleNormal(ax, ay, az, bx, by, bz, cx, cy, cz),
          layer,
          meshId: meta.meshId,
          triangleIndex: t,
          surfaceCode: meta.surfaceCode,
          specialSurface: meta.specialSurface,
          railSurfaceId: meta.railSurfaceId,
          eventKind: meta.eventKind,
          velocity: vels ? [vels[t * 3], vels[t * 3 + 1], vels[t * 3 + 2]] : [0, 0, 0],
        });
      }
    };

    const mov = dynamicWorld && dynamicWorld.movableSurfaces;
    if ((layerMask & ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE) !== 0 && mov && mov.triCount > 0 && mov.triangles) {
      pushFlatTriangles(mov.triangles, mov.velocities, mov.triCount, ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE, (t) => {
        const origIdx = mov.meshIndices ? mov.meshIndices[t] : -1;
        const mm = meshByOriginalIndex.get(origIdx) || null;
        return {
          meshId: mm ? mm.id : origIdx,
          surfaceCode: mm ? mm.surfaceCode : ARENA_SURFACE_CODE.NONE,
          specialSurface: mm ? mm.specialSurface : ARENA_SPECIAL_SURFACE.NONE,
          railSurfaceId: mm ? mm.railSurfaceId : ARENA_RAIL_SURFACE.NONE,
          eventKind: mm ? mm.eventKind : ARENA_SURFACE_EVENT.NONE,
        };
      });
    }

    const dynObs = dynamicWorld && dynamicWorld.dynamicObstacles;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE) !== 0 && dynObs) {
      if (dynObs.hasTriangles && dynObs.triangles) {
        pushFlatTriangles(
          dynObs.triangles,
          dynObs.velocities,
          dynObs.triangles.length / 9,
          ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE,
          (t) => ({
            meshId: dynObs.obstacleIds ? dynObs.obstacleIds[t] : 0,
            surfaceCode: ARENA_SURFACE_CODE.NONE,
            specialSurface: ARENA_SPECIAL_SURFACE.NONE,
            railSurfaceId: ARENA_RAIL_SURFACE.NONE,
            eventKind: ARENA_SURFACE_EVENT.NONE,
          })
        );
      } else if (Array.isArray(dynObs.items)) {
        for (let i = 0; i < dynObs.items.length && results.length < maxTriangles; i += 1) {
          const item = dynObs.items[i];
          if (item.max[0] < minX || item.min[0] > maxX ||
              item.max[1] < minY || item.min[1] > maxY ||
              item.max[2] < minZ || item.min[2] > maxZ) continue;
          // Emit compact AABB descriptor entry with `isAabbProxy: true` so callers know exact bounds even without subscribing.
          results.push({
            isAabbProxy: true,
            min: item.min,
            max: item.max,
            center: item.center,
            layer: ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE,
            meshId: item.id,
            triangleIndex: -1,
            surfaceCode: ARENA_SURFACE_CODE.NONE,
            specialSurface: ARENA_SPECIAL_SURFACE.NONE,
            railSurfaceId: ARENA_RAIL_SURFACE.NONE,
            eventKind: ARENA_SURFACE_EVENT.NONE,
            velocity: Array.isArray(item.velocity) ? item.velocity : [0, 0, 0],
          });
        }
      }
    }

    const evz = dynamicWorld && dynamicWorld.eventZones;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT) !== 0 && evz && evz.triCount > 0 && evz.triangles) {
      pushFlatTriangles(evz.triangles, null, evz.triCount, ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT, (t) => ({
        meshId: 0,
        surfaceCode: ARENA_SURFACE_CODE.NONE,
        specialSurface: ARENA_SPECIAL_SURFACE.NONE,
        railSurfaceId: ARENA_RAIL_SURFACE.NONE,
        eventKind: evz.flags ? evz.flags[t] : 1,
      }));
    }

    return results;
  }

  function querySphereOverlap(center, radius, opts = {}) {
    queryCount += 1;
    const o = opts && typeof opts === "object" ? opts : {};
    const layerMask = Number.isInteger(o.layerMask) ? o.layerMask : ARENA_GEOMETRY_LAYER.ALL_COLLIDABLE;
    const maxHits = Number.isInteger(o.maxHits) && o.maxHits > 0 ? o.maxHits : 256;
    const r = Math.max(0, Number(radius) || 0);
    const r2 = r * r;
    const px = Number(center[0]) || 0;
    const py = Number(center[1]) || 0;
    const pz = Number(center[2]) || 0;
    const out = [];

    const staticMask = layerMask & (ARENA_GEOMETRY_LAYER.STATIC_COLLISION | ARENA_GEOMETRY_LAYER.STATIC_EVENT);
    if (staticMask !== 0) {
      const tree = ensureBvh();
      if (tree) {
        const { nodeBounds, nodeLeft, nodeRightOrCount, nodeLayerMask, triOrder, triLayers } = tree;
        let sp = 0;
        if (
          (nodeLayerMask[0] & staticMask) !== 0 &&
          pointAabbDist2(px, py, pz, nodeBounds[0], nodeBounds[1], nodeBounds[2], nodeBounds[3], nodeBounds[4], nodeBounds[5]) <= r2
        ) {
          travStack[sp++] = 0;
        }
        while (sp > 0) {
          const nIdx = travStack[--sp];
          const rc = nodeRightOrCount[nIdx];
          if (rc < 0) {
            const start = nodeLeft[nIdx];
            const end = start - rc;
            for (let i = start; i < end; i += 1) {
              const t = triOrder[i];
              if ((triLayers[t] & staticMask) === 0) continue;
              const mIdx = triMeshIds[t];
              const mesh = meshes[mIdx];
              if (overriddenStaticMeshOriginalSet && mesh && overriddenStaticMeshOriginalSet.has(mesh.originalMeshIndex)) {
                continue;
              }
              const i0 = indices[t * 3] * 3;
              const i1 = indices[t * 3 + 1] * 3;
              const i2 = indices[t * 3 + 2] * 3;
              const d2 = closestPointOnTriangle(
                px, py, pz,
                positions[i0], positions[i0 + 1], positions[i0 + 2],
                positions[i1], positions[i1 + 1], positions[i1 + 2],
                positions[i2], positions[i2 + 1], positions[i2 + 2],
                scratchPt
              );
              if (d2 <= r2) {
                out.push({
                  hit: true,
                  distance: Math.sqrt(d2),
                  point: [scratchPt[0], scratchPt[1], scratchPt[2]],
                  normal: triangleNormal(
                    positions[i0], positions[i0 + 1], positions[i0 + 2],
                    positions[i1], positions[i1 + 1], positions[i1 + 2],
                    positions[i2], positions[i2 + 1], positions[i2 + 2]
                  ),
                  layer: mesh ? mesh.layer : ARENA_GEOMETRY_LAYER.STATIC_COLLISION,
                  meshId: mIdx,
                  triangleIndex: t,
                  surfaceCode: mesh ? mesh.surfaceCode : ARENA_SURFACE_CODE.NONE,
                  specialSurface: mesh ? mesh.specialSurface : ARENA_SPECIAL_SURFACE.NONE,
                  railSurfaceId: mesh ? mesh.railSurfaceId : ARENA_RAIL_SURFACE.NONE,
                  eventKind: mesh ? mesh.eventKind : ARENA_SURFACE_EVENT.NONE,
                  velocity: [0, 0, 0],
                });
              }
            }
          } else {
            const lIdx = nodeLeft[nIdx];
            const rIdx = rc;
            if ((nodeLayerMask[rIdx] & staticMask) !== 0) {
              const rb = rIdx * 6;
              if (pointAabbDist2(px, py, pz, nodeBounds[rb], nodeBounds[rb + 1], nodeBounds[rb + 2], nodeBounds[rb + 3], nodeBounds[rb + 4], nodeBounds[rb + 5]) <= r2) {
                travStack[sp++] = rIdx;
              }
            }
            if ((nodeLayerMask[lIdx] & staticMask) !== 0) {
              const lb = lIdx * 6;
              if (pointAabbDist2(px, py, pz, nodeBounds[lb], nodeBounds[lb + 1], nodeBounds[lb + 2], nodeBounds[lb + 3], nodeBounds[lb + 4], nodeBounds[lb + 5]) <= r2) {
                travStack[sp++] = lIdx;
              }
            }
          }
        }
      }
    }

    const scanFlat = (tris, vels, count, layer, getMeta) => {
      for (let t = 0; t < count; t += 1) {
        const b = t * 9;
        const d2 = closestPointOnTriangle(
          px, py, pz,
          tris[b], tris[b + 1], tris[b + 2],
          tris[b + 3], tris[b + 4], tris[b + 5],
          tris[b + 6], tris[b + 7], tris[b + 8],
          scratchPt
        );
        if (d2 <= r2) {
          const meta = getMeta(t);
          out.push({
            hit: true,
            distance: Math.sqrt(d2),
            point: [scratchPt[0], scratchPt[1], scratchPt[2]],
            normal: triangleNormal(
              tris[b], tris[b + 1], tris[b + 2],
              tris[b + 3], tris[b + 4], tris[b + 5],
              tris[b + 6], tris[b + 7], tris[b + 8]
            ),
            layer,
            meshId: meta.meshId,
            triangleIndex: t,
            surfaceCode: meta.surfaceCode,
            specialSurface: meta.specialSurface,
            railSurfaceId: meta.railSurfaceId,
            eventKind: meta.eventKind,
            velocity: vels ? [vels[t * 3], vels[t * 3 + 1], vels[t * 3 + 2]] : [0, 0, 0],
          });
        }
      }
    };

    const mov = dynamicWorld && dynamicWorld.movableSurfaces;
    if ((layerMask & ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE) !== 0 && mov && mov.triCount > 0 && mov.triangles) {
      scanFlat(mov.triangles, mov.velocities, mov.triCount, ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE, (t) => {
        const origIdx = mov.meshIndices ? mov.meshIndices[t] : -1;
        const mm = meshByOriginalIndex.get(origIdx) || null;
        return {
          meshId: mm ? mm.id : origIdx,
          surfaceCode: mm ? mm.surfaceCode : ARENA_SURFACE_CODE.NONE,
          specialSurface: mm ? mm.specialSurface : ARENA_SPECIAL_SURFACE.NONE,
          railSurfaceId: mm ? mm.railSurfaceId : ARENA_RAIL_SURFACE.NONE,
          eventKind: mm ? mm.eventKind : ARENA_SURFACE_EVENT.NONE,
        };
      });
    }

    const dynObs = dynamicWorld && dynamicWorld.dynamicObstacles;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE) !== 0 && dynObs) {
      if (dynObs.hasTriangles && dynObs.triangles) {
        scanFlat(dynObs.triangles, dynObs.velocities, dynObs.triangles.length / 9, ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE, (t) => ({
          meshId: dynObs.obstacleIds ? dynObs.obstacleIds[t] : 0,
          surfaceCode: ARENA_SURFACE_CODE.NONE,
          specialSurface: ARENA_SPECIAL_SURFACE.NONE,
          railSurfaceId: ARENA_RAIL_SURFACE.NONE,
          eventKind: ARENA_SURFACE_EVENT.NONE,
        }));
      } else if (Array.isArray(dynObs.items)) {
        for (let i = 0; i < dynObs.items.length; i += 1) {
          const item = dynObs.items[i];
          const d2 = pointAabbDist2(
            px, py, pz,
            item.min[0], item.min[1], item.min[2],
            item.max[0], item.max[1], item.max[2]
          );
          if (d2 <= r2) {
            const cx = Math.max(item.min[0], Math.min(px, item.max[0]));
            const cy = Math.max(item.min[1], Math.min(py, item.max[1]));
            const cz = Math.max(item.min[2], Math.min(pz, item.max[2]));
            const nx = px - cx;
            const ny = py - cy;
            const nz = pz - cz;
            const nLen = Math.hypot(nx, ny, nz);
            out.push({
              hit: true,
              distance: Math.sqrt(d2),
              point: [cx, cy, cz],
              normal: nLen > 1e-6 ? [nx / nLen, ny / nLen, nz / nLen] : [0, 0, 1],
              layer: ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE,
              meshId: item.id,
              triangleIndex: -1,
              isAabbProxy: true,
              surfaceCode: ARENA_SURFACE_CODE.NONE,
              specialSurface: ARENA_SPECIAL_SURFACE.NONE,
              railSurfaceId: ARENA_RAIL_SURFACE.NONE,
              eventKind: ARENA_SURFACE_EVENT.NONE,
              velocity: Array.isArray(item.velocity) ? item.velocity : [0, 0, 0],
            });
          }
        }
      }
    }

    const evz = dynamicWorld && dynamicWorld.eventZones;
    if ((layerMask & ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT) !== 0 && evz && evz.triCount > 0 && evz.triangles) {
      scanFlat(evz.triangles, null, evz.triCount, ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT, (t) => ({
        meshId: 0,
        surfaceCode: ARENA_SURFACE_CODE.NONE,
        specialSurface: ARENA_SPECIAL_SURFACE.NONE,
        railSurfaceId: ARENA_RAIL_SURFACE.NONE,
        eventKind: evz.flags ? evz.flags[t] : 1,
      }));
    }

    out.sort((a, b) => a.distance - b.distance);
    if (out.length > maxHits) out.length = maxHits;
    return out;
  }

  function queryNearestPoint(point, opts = {}) {
    queryCount += 1;
    const o = opts && typeof opts === "object" ? opts : {};
    const layerMask = Number.isInteger(o.layerMask) ? o.layerMask : ARENA_GEOMETRY_LAYER.ALL_COLLIDABLE;
    const maxDist = Number.isFinite(Number(o.maxDist)) && Number(o.maxDist) > 0 ? Number(o.maxDist) : 50;
    const px = Number(point[0]) || 0;
    const py = Number(point[1]) || 0;
    const pz = Number(point[2]) || 0;

    let bestDist2 = maxDist * maxDist;
    let best = null;

    const staticMask = layerMask & (ARENA_GEOMETRY_LAYER.STATIC_COLLISION | ARENA_GEOMETRY_LAYER.STATIC_EVENT);
    if (staticMask !== 0) {
      const tree = ensureBvh();
      if (tree) {
        const { nodeBounds, nodeLeft, nodeRightOrCount, nodeLayerMask, triOrder, triLayers } = tree;
        let sp = 0;
        if (
          (nodeLayerMask[0] & staticMask) !== 0 &&
          pointAabbDist2(px, py, pz, nodeBounds[0], nodeBounds[1], nodeBounds[2], nodeBounds[3], nodeBounds[4], nodeBounds[5]) <= bestDist2
        ) {
          travStack[sp++] = 0;
        }
        while (sp > 0) {
          const nIdx = travStack[--sp];
          const rc = nodeRightOrCount[nIdx];
          if (rc < 0) {
            const start = nodeLeft[nIdx];
            const end = start - rc;
            for (let i = start; i < end; i += 1) {
              const t = triOrder[i];
              if ((triLayers[t] & staticMask) === 0) continue;
              const mIdx = triMeshIds[t];
              const mesh = meshes[mIdx];
              if (overriddenStaticMeshOriginalSet && mesh && overriddenStaticMeshOriginalSet.has(mesh.originalMeshIndex)) {
                continue;
              }
              const i0 = indices[t * 3] * 3;
              const i1 = indices[t * 3 + 1] * 3;
              const i2 = indices[t * 3 + 2] * 3;
              const d2 = closestPointOnTriangle(
                px, py, pz,
                positions[i0], positions[i0 + 1], positions[i0 + 2],
                positions[i1], positions[i1 + 1], positions[i1 + 2],
                positions[i2], positions[i2 + 1], positions[i2 + 2],
                scratchPt
              );
              if (d2 <= bestDist2) {
                bestDist2 = d2;
                best = {
                  hit: true,
                  distance: Math.sqrt(d2),
                  point: [scratchPt[0], scratchPt[1], scratchPt[2]],
                  normal: triangleNormal(
                    positions[i0], positions[i0 + 1], positions[i0 + 2],
                    positions[i1], positions[i1 + 1], positions[i1 + 2],
                    positions[i2], positions[i2 + 1], positions[i2 + 2]
                  ),
                  layer: mesh ? mesh.layer : ARENA_GEOMETRY_LAYER.STATIC_COLLISION,
                  meshId: mIdx,
                  triangleIndex: t,
                  surfaceCode: mesh ? mesh.surfaceCode : ARENA_SURFACE_CODE.NONE,
                  specialSurface: mesh ? mesh.specialSurface : ARENA_SPECIAL_SURFACE.NONE,
                  railSurfaceId: mesh ? mesh.railSurfaceId : ARENA_RAIL_SURFACE.NONE,
                  eventKind: mesh ? mesh.eventKind : ARENA_SURFACE_EVENT.NONE,
                  velocity: [0, 0, 0],
                };
              }
            }
          } else {
            const lIdx = nodeLeft[nIdx];
            const rIdx = rc;
            let dl = Infinity;
            let dr = Infinity;
            if ((nodeLayerMask[lIdx] & staticMask) !== 0) {
              const lb = lIdx * 6;
              dl = pointAabbDist2(px, py, pz, nodeBounds[lb], nodeBounds[lb + 1], nodeBounds[lb + 2], nodeBounds[lb + 3], nodeBounds[lb + 4], nodeBounds[lb + 5]);
            }
            if ((nodeLayerMask[rIdx] & staticMask) !== 0) {
              const rb = rIdx * 6;
              dr = pointAabbDist2(px, py, pz, nodeBounds[rb], nodeBounds[rb + 1], nodeBounds[rb + 2], nodeBounds[rb + 3], nodeBounds[rb + 4], nodeBounds[rb + 5]);
            }
            if (dl <= bestDist2 && dr <= bestDist2) {
              if (dl <= dr) {
                travStack[sp++] = rIdx;
                travStack[sp++] = lIdx;
              } else {
                travStack[sp++] = lIdx;
                travStack[sp++] = rIdx;
              }
            } else if (dl <= bestDist2) {
              travStack[sp++] = lIdx;
            } else if (dr <= bestDist2) {
              travStack[sp++] = rIdx;
            }
          }
        }
      }
    }

    // Check dynamic layers within current best radius
    const dynMask = layerMask & (
      ARENA_GEOMETRY_LAYER.MOVABLE_SURFACE |
      ARENA_GEOMETRY_LAYER.DYNAMIC_OBSTACLE |
      ARENA_GEOMETRY_LAYER.DYNAMIC_EVENT
    );
    if (dynMask !== 0) {
      const dynHits = querySphereOverlap(point, Math.sqrt(bestDist2), { layerMask: dynMask, maxHits: 1 });
      if (dynHits.length > 0 && dynHits[0].distance * dynHits[0].distance <= bestDist2) {
        best = dynHits[0];
      }
    }

    return best || { hit: false, distance: null, point: null, normal: null };
  }

  function queryCourseNearest(point, opts = {}) {
    queryCount += 1;
    const px = Number(point && point[0]) || 0;
    const py = Number(point && point[1]) || 0;
    const pz = Number(point && point[2]) || 0;
    const o = opts && typeof opts === "object" ? opts : {};

    if ((o.allBranches === true || Array.isArray(o.elementIds)) && courseGraph && Array.isArray(courseGraph.elements) && courseGraph.elements.length > 0) {
      const subset = Array.isArray(o.elementIds)
        ? o.elementIds.map((id) => courseGraph.elements[id]).filter(Boolean)
        : courseGraph.elements;
      const res = projectPointOnPolylineList(px, py, pz, subset, true);
      if (res) return res;
    }

    if (routeSections.length > 0) {
      const res = projectPointOnPolylineList(px, py, pz, routeSections, false);
      if (res) return res;
    }

    if (courseGraph && Array.isArray(courseGraph.elements) && courseGraph.elements.length > 0) {
      const res = projectPointOnPolylineList(px, py, pz, courseGraph.elements, true);
      if (res) return res;
    }

    throw new Error("queryCourseNearest requires loaded routeSections or courseGraph topology");
  }

  function queryCourseGraph() {
    queryCount += 1;
    return courseGraph;
  }

  function getStaticGeometry() {
    queryCount += 1;
    return world;
  }

  function getTrackWorld() {
    queryCount += 1;
    return world;
  }

  function getDynamicWorld() {
    return dynamicWorld;
  }

  function setDynamicWorld(nextDyn) {
    if (nextDyn && typeof nextDyn === "object") {
      dynamicWorld = nextDyn;
      const ov = nextDyn.movableSurfaces && nextDyn.movableSurfaces.overriddenMeshIndices;
      if (ov && ov.length > 0) {
        overriddenStaticMeshOriginalSet = new Set(ov);
      } else {
        overriddenStaticMeshOriginalSet = null;
      }
    } else {
      overriddenStaticMeshOriginalSet = null;
    }
    syncWasmSkipMeshes();
  }

  function prepareSpatialIndex() {
    const wb = ensureWasmBvh();
    if (wb) return true;
    ensureBvh();
    return Boolean(bvh);
  }

  function hasSpatialIndex() {
    return bvh !== null || (wasmBvh !== undefined && wasmBvh !== null);
  }

  function hasWasmBvh() {
    return wasmBvh !== undefined && wasmBvh !== null;
  }

  function getQueryCount() {
    return queryCount;
  }

  return Object.freeze({
    // Constants exposed conveniently on the helper object
    LAYER: ARENA_GEOMETRY_LAYER,
    SURFACE_CODE: ARENA_SURFACE_CODE,
    SPECIAL_SURFACE: ARENA_SPECIAL_SURFACE,
    SURFACE_EVENT: ARENA_SURFACE_EVENT,
    RAIL_SURFACE: ARENA_RAIL_SURFACE,
    RAY_FLAGS: ARENA_RAY_FLAGS,
    // Spatial queries (all optional, lazy-BVH, zero IPC, no single-nearest-hit limit)
    queryRaysBatch,
    queryRaysAllBatch,
    queryHeightfieldBatch,
    queryAabbTriangles,
    querySphereOverlap,
    queryNearestPoint,
    queryCourseNearest,
    queryCourseGraph,
    // World accessors
    getStaticGeometry,
    getTrackWorld,
    getDynamicWorld,
    // Lifecycle (internal runtime / optional explicit warmup during precompute)
    prepareSpatialIndex,
    hasSpatialIndex,
    hasWasmBvh,
    getQueryCount,
    setDynamicWorld,
  });
}
