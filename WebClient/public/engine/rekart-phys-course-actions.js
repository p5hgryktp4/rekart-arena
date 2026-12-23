/*
 * Course actions (pure module, no `window`/DOM).
 *
 * Two REKART_PHYS pose producers live here:
 *
 *  1. `warpnext` teleport pose:
 *     `A' = A - 0.2*B`, `col1 = -B`, `col0 = n(cross(col1, +Z))`,
 *     `col2 = n(cross(col0, col1))`.  The element record's tangent is
 *     the forward tangent.
 *
 *  2. Recorded-element respawn pose:
 *     `pos = position + 0.1*tangent`,
 *     `col0 = -cross(tangent, up)`, `col1 = -tangent`, `col2 = up`.
 *
 * 3. `'리셋'` / `'retire'` surface mesh set (`track-surfaces.json`).
 *
 * Axis / quaternion convention (verified in `rekart-phys-backend.js`,
 * `camera-follow.js` and `tests/modern/test-rekart-phys-modern-parity.js`
 * `axesFromOrientation`):
 *
 *   body->world 3x3 columns are `[right, -forward, up]`,
 *   quaternion is `[w, x, y, z]`,
 *   right   = ( 1-2(yy+zz), 2(xy+wz),  2(xz-wy) ),
 *   up      = ( 2(xz+wy),   2(yz-wx),  1-2(xx+yy) ),
 *   forward = ( -2(xy-wz), -(1-2(xx+zz)), -2(yz+wx) ).
 *
 * Hence `right = -cross(forward, up)`, matching the `-cross(b, c)` column
 * basis convention.  The quaternion returned by `basisToQuaternion` is `[w,x,y,z]`.
 */

const WARP_POSITION_BACKOFF = 0.2;
const RESPAWN_POSITION_OFFSET = 0.1;
const EPSILON = 1e-9;
const ORTHO_EPSILON = 1e-6;

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function readPathPoint(point) {
  if (!Array.isArray(point) || point.length < 9 ||
      !point.slice(0, 9).every(isFiniteNumber)) {
    return null;
  }
  return {
    position: [point[0], point[1], point[2]],
    tangent: [point[3], point[4], point[5]],
    up: [point[6], point[7], point[8]],
  };
}

function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function length(a) {
  return Math.sqrt(dot(a, a));
}

/* Unit vector normalize; a zero-length input has no usable direction,
 * so this returns null (callers apply the documented fallback). */
function normalize(a) {
  const len = length(a);
  if (!Number.isFinite(len) || len <= EPSILON) return null;
  return [a[0] / len, a[1] / len, a[2] / len];
}

/* Deterministic perpendicular for a degenerate basis: pick the world axis the
 * direction is least aligned with.  This is a defensive fallback only; the
 * pinned course data is orthonormal. */
function perpendicular(direction) {
  const abs = direction.map((value) => Math.abs(value));
  const axis = abs[0] <= abs[1] && abs[0] <= abs[2]
    ? [1, 0, 0]
    : (abs[1] <= abs[2] ? [0, 1, 0] : [0, 0, 1]);
  return normalize(cross(direction, axis));
}

/* Build an orthonormal (right, up) pair around a forward tangent, engine
 * order `right = -cross(forward, up)` => `up = cross(right, -forward)`. */
function orthonormalFrame(forward, upHint) {
  const f = normalize(forward);
  if (f === null) return null;
  const col1 = [-f[0], -f[1], -f[2]];
  let right = null;
  if (Array.isArray(upHint)) {
    const u = normalize(upHint);
    if (u !== null) {
      const c = cross(f, u);
      const candidate = normalize([-c[0], -c[1], -c[2]]);
      if (candidate !== null) right = candidate;
    }
  }
  if (right === null) {
    const z = [0, 0, 1];
    right = normalize(cross(col1, z)) || perpendicular(col1);
  }
  /* Use the authored up vector directly when it is already orthogonal to the
   * forward tangent, else re-derive the orthonormal up from the other two columns. */
  let up = null;
  if (Array.isArray(upHint)) {
    const u = normalize(upHint);
    if (u !== null && Math.abs(dot(u, f)) <= ORTHO_EPSILON) up = u;
  }
  if (up === null) up = normalize(cross(right, col1));
  if (up === null) return null;
  return {
    right: normalize(right),
    forward: f,
    up,
  };
}

/**
 * Body->world quaternion `[w, x, y, z]` from the engine axes
 * `[right, -forward, up]` (row-major columns).
 */
export function basisToQuaternion(right, forward, up) {
  if (!Array.isArray(right) || !Array.isArray(forward) || !Array.isArray(up)) {
    return null;
  }
  if (![...right, ...forward, ...up].every(isFiniteNumber)) return null;
  const m00 = right[0];
  const m10 = right[1];
  const m20 = right[2];
  const m01 = -forward[0];
  const m11 = -forward[1];
  const m21 = -forward[2];
  const m02 = up[0];
  const m12 = up[1];
  const m22 = up[2];
  const trace = m00 + m11 + m22;
  let w;
  let x;
  let y;
  let z;
  if (trace > 0) {
    const s = Math.sqrt(Math.max(0, trace + 1)) * 2;
    w = 0.25 * s;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(Math.max(0, 1 + m00 - m11 - m22)) * 2;
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(Math.max(0, 1 + m11 - m00 - m22)) * 2;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(Math.max(0, 1 + m22 - m00 - m11)) * 2;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  const out = [w, x, y, z];
  const len = Math.sqrt(w * w + x * x + y * y + z * z);
  if (!Number.isFinite(len) || len <= EPSILON) return null;
  return out.map((value) => value / len);
}

/**
 * Map an official `.1s` course graph (raw asset space) to the physics world
 * with the SAME transform as `railPolylineToWorld` / `kart_track_scene_world_vertex`
 * (`x' = cx - x` when mirrored else `x - cx`, `y' = y - cy`, `z' = z - gz`).
 * Directions (tangent/up) use the linear part: an x-reflection when mirrored.
 * `computeWarpnextPose` / `computeCourseRespawnPose` are frame-agnostic, so the
 * product must feed them this world copy (the backend `respawn` writes world
 * coordinates).  Returns null for an unusable graph/transform.
 */
export function courseGraphToWorld(graph, transform) {
  if (!graph || !Array.isArray(graph.elements) || !transform) return null;
  const cx = Number(transform.centerX);
  const cy = Number(transform.centerY);
  const gz = Number(transform.groundZ);
  if (!isFiniteNumber(cx) || !isFiniteNumber(cy) || !isFiniteNumber(gz)) return null;
  const mirror = !!transform.mirrorX;
  const mapRecord = (point) => {
    if (!Array.isArray(point) || point.length < 9 ||
        !point.slice(0, 9).every(isFiniteNumber)) {
      return point;
    }
    return [
      mirror ? cx - point[0] : point[0] - cx,
      point[1] - cy,
      point[2] - gz,
      mirror ? -point[3] : point[3], point[4], point[5],
      mirror ? -point[6] : point[6], point[7], point[8],
    ];
  };
  const mapResetTriangle = (tri) => {
    if (!Array.isArray(tri) || tri.length < 3) return null;
    const verts = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < 3; i += 1) {
      const p = tri[i];
      if (!Array.isArray(p) || p.length < 3 ||
          !isFiniteNumber(p[0]) || !isFiniteNumber(p[1]) || !isFiniteNumber(p[2])) {
        return null;
      }
      const wx = mirror ? cx - p[0] : p[0] - cx;
      const wy = p[1] - cy;
      const wz = p[2] - gz;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy;
      if (wy > maxY) maxY = wy;
      if (wz < minZ) minZ = wz;
      if (wz > maxZ) maxZ = wz;
      verts.push([wx, wy, wz]);
    }
    return { a: verts[0], b: verts[1], c: verts[2], min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
  };
  const resetTriangles = Array.isArray(graph.resetTriangles)
    ? graph.resetTriangles.map(mapResetTriangle).filter(Boolean)
    : [];
  const mapped = {
    ...graph,
    elements: graph.elements.map((element) => (element && Array.isArray(element.path)
      ? { ...element, path: element.path.map(mapRecord) }
      : element)),
  };
  if (resetTriangles.length > 0) {
    mapped.resetTriangles = resetTriangles;
  }
  return mapped;
}

/**
 * Segment-vs-triangle test against authored reset-gate triangles (world space).
 * Returns `{ triangleIndex, t }` on hit, else `null`.
 */
export function findCourseResetTriangleHit(worldGraph, prevPos, currPos) {
  const tris = worldGraph && Array.isArray(worldGraph.resetTriangles)
    ? worldGraph.resetTriangles
    : null;
  if (!tris || tris.length === 0 ||
      !Array.isArray(prevPos) || prevPos.length < 3 ||
      !Array.isArray(currPos) || currPos.length < 3) {
    return null;
  }
  const ox = prevPos[0], oy = prevPos[1], oz = prevPos[2];
  const nx = currPos[0], ny = currPos[1], nz = currPos[2];
  if (!isFiniteNumber(ox) || !isFiniteNumber(oy) || !isFiniteNumber(oz) ||
      !isFiniteNumber(nx) || !isFiniteNumber(ny) || !isFiniteNumber(nz)) {
    return null;
  }
  const dx = nx - ox, dy = ny - oy, dz = nz - oz;
  const distSq = dx * dx + dy * dy + dz * dz;
  if (distSq < 1e-12) return null; // ignore zero-motion; no upper distance cap
  const sMinX = ox < nx ? ox : nx, sMaxX = ox > nx ? ox : nx;
  const sMinY = oy < ny ? oy : ny, sMaxY = oy > ny ? oy : ny;
  const sMinZ = oz < nz ? oz : nz, sMaxZ = oz > nz ? oz : nz;

  let bestT = Infinity;
  let bestIdx = -1;
  for (let i = 0; i < tris.length; i += 1) {
    const tri = tris[i];
    if (!tri || !tri.min || !tri.max) continue;
    if (sMaxX < tri.min[0] || sMinX > tri.max[0] ||
        sMaxY < tri.min[1] || sMinY > tri.max[1] ||
        sMaxZ < tri.min[2] || sMinZ > tri.max[2]) {
      continue;
    }
    const a = tri.a, b = tri.b, c = tri.c;
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
    const e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -1e-4 && det < 1e-4) continue; // determinant epsilon 1e-4
    const invDet = 1.0 / det;
    const tx = ox - a[0], ty = oy - a[1], tz = oz - a[2];
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < 0.0 || u > 1.0) continue;
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * invDet;
    if (v < 0.0 || u + v > 1.0) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t >= 0.0 && t <= 1.0 && t < bestT) {
      bestT = t;
      bestIdx = i;
    }
  }
  return bestIdx >= 0 ? { triangleIndex: bestIdx, t: bestT } : null;
}

function elementAt(graph, elementId) {
  if (!graph || !Array.isArray(graph.elements) || !Number.isInteger(elementId) ||
      elementId < 0) {
    return null;
  }
  const direct = graph.elements[elementId];
  if (direct && (direct.id === undefined || direct.id === elementId)) {
    return direct;
  }
  return graph.elements.find((element) => element && element.id === elementId) || null;
}

function isWarpElement(element) {
  return !!element && typeof element.name === "string" &&
    (element.name === "warpnext" || element.name.startsWith("warpnext:"));
}

/**
 * Warp pose.  `elementId` is the *current* course element; the target is
 * the element's first forward child (`next[0]`), read from its `path[0]`
 * record `[px,py,pz, tx,ty,tz, ux,uy,uz]`.
 *
 * Returns `null` when the element is not `warpnext`, has no forward child, or
 * the target record/pose is unusable.
 */
export function computeWarpnextPose(graph, elementId) {
  const current = elementAt(graph, elementId);
  if (!isWarpElement(current)) return null;
  if (!Array.isArray(current.next) || current.next.length === 0) return null;
  const targetId = current.next[0];
  const target = elementAt(graph, targetId);
  if (!target) return null;
  const record = readPathPoint(Array.isArray(target.path) ? target.path[0] : null);
  if (record === null) return null;
  const frame = orthonormalFrame(record.tangent, [0, 0, 1]);
  if (frame === null) return null;
  const orientation = basisToQuaternion(frame.right, frame.forward, frame.up);
  if (orientation === null) return null;
  const b = frame.forward;
  return {
    position: [
      record.position[0] - WARP_POSITION_BACKOFF * b[0],
      record.position[1] - WARP_POSITION_BACKOFF * b[1],
      record.position[2] - WARP_POSITION_BACKOFF * b[2],
    ],
    right: frame.right,
    forward: b,
    up: frame.up,
    orientation,
    elementId,
    targetElementId: targetId,
  };
}

/**
 * Recorded-element respawn pose.  `elementId` is the current
 * course element and its `path[0]` carries `[pos, tangent, up]`.
 */
export function computeCourseRespawnPose(graph, elementId) {
  const element = elementAt(graph, elementId);
  if (!element) return null;
  const record = readPathPoint(Array.isArray(element.path) ? element.path[0] : null);
  if (record === null) return null;
  const tangent = normalize(record.tangent);
  if (tangent === null) return null;
  const frame = orthonormalFrame(tangent, record.up);
  if (frame === null) return null;
  const orientation = basisToQuaternion(frame.right, frame.forward, frame.up);
  if (orientation === null) return null;
  return {
    position: [
      record.position[0] + RESPAWN_POSITION_OFFSET * tangent[0],
      record.position[1] + RESPAWN_POSITION_OFFSET * tangent[1],
      record.position[2] + RESPAWN_POSITION_OFFSET * tangent[2],
    ],
    right: frame.right,
    forward: frame.forward,
    up: frame.up,
    orientation,
    elementId,
  };
}

/**
 * Mesh indices authored as `'리셋'` (reset) or `'retire'` surfaces for one
 * `track-surfaces.json` track entry (`{ meshes: [...] }`).
 */
export function buildResetSurfaceMeshSet(surfacesTrackEntry) {
  const out = new Set();
  if (!surfacesTrackEntry || !Array.isArray(surfacesTrackEntry.meshes)) {
    return out;
  }
  for (const mesh of surfacesTrackEntry.meshes) {
    if (!mesh || !Number.isInteger(mesh.index) || mesh.index < 0) continue;
    if (mesh.surface === "리셋" || mesh.surface === "retire") {
      out.add(mesh.index);
    }
  }
  return out;
}

/**
 * Derive the race floor Z (in physics world coordinates) for checkpoint capture
 * and fall-respawn detection.  Prefers the minimum Z across official
 * `graph.elements[*].path` points (converted by `groundZ` and capped at 0),
 * falling back to `0` for `legacyFallback` or `min(0, trackMinZ - groundZ)`.
 */
export function computeCourseFloorZ({
  graph,
  trackMinZ,
  groundZ,
  legacyFallback = false,
} = {}) {
  const gZ = isFiniteNumber(groundZ) ? groundZ : 0;
  let pathMinZ = Infinity;
  if (graph && Array.isArray(graph.elements)) {
    for (const element of graph.elements) {
      if (!element || !Array.isArray(element.path)) continue;
      for (const point of element.path) {
        if (!Array.isArray(point) || point.length < 3 ||
            !isFiniteNumber(point[2])) {
          continue;
        }
        const z = point[2] - gZ;
        if (z < pathMinZ) pathMinZ = z;
      }
    }
  }
  if (Number.isFinite(pathMinZ)) return Math.min(0, pathMinZ);
  if (legacyFallback === true) return 0;
  if (isFiniteNumber(trackMinZ)) return Math.min(0, trackMinZ - gZ);
  return 0;
}

/**
 * Single source of truth for the out-of-bounds fall respawn Z threshold
 * shared between the player loop and local AI opponents (`app.js` /
 * `race-ai-session.js`).  Never compare kart Z directly against `courseFloorZ`
 * (spline minimum), which sits at road level `~0 m` on standard flat tracks.
 */
export function computeFallRespawnZ(courseFloorZ, groundZ) {
  const worldMinZ = isFiniteNumber(courseFloorZ) ? courseFloorZ : 0;
  const nativeFallZ = isFiniteNumber(groundZ) ? (-5.0 - groundZ) : (worldMinZ - 30);
  return Math.min(nativeFallZ, worldMinZ - 5);
}

/**
 * Warp sequencer (`warpSeq8550`) elapsed-ms step thresholds after the
 * `"warpnext:in:next"` latch (`500`, `2500`, `3000`, `4000` ms).
 */
export const WARPNEXT_PHASE_THRESHOLDS_MS = Object.freeze({
  CAMERA_SWITCH: 500,
  PRE_TELEPORT: 2500,
  TELEPORT: 3000,
  COMPLETE: 4000,
});
export const WARPNEXT_FADE_MS = 500;

/**
 * Pure REKART_PHYS warp screen-fade curve (white overlay)
 * around the `500 ms` camera cut and `3000 ms` teleport:
 *   - 0..500 ms:     0 -> 1 fade out to white before camera cut
 *   - 500..1000 ms:  1 -> 0 fade in onto `"warpnextcamera_cam"`
 *   - 2500..3000 ms: 0 -> 1 fade out to white before teleport
 *   - 3000..3500 ms: 1 -> 0 fade in back onto chase camera
 */
export function evaluateWarpnextFadeOpacity(elapsedMs, active = true) {
  if (!active || !isFiniteNumber(elapsedMs) || elapsedMs < 0) return 0;
  if (elapsedMs < WARPNEXT_PHASE_THRESHOLDS_MS.CAMERA_SWITCH) {
    return Math.min(1, elapsedMs / WARPNEXT_FADE_MS);
  }
  if (elapsedMs < WARPNEXT_PHASE_THRESHOLDS_MS.CAMERA_SWITCH + WARPNEXT_FADE_MS) {
    return Math.max(0, 1 - (elapsedMs - WARPNEXT_PHASE_THRESHOLDS_MS.CAMERA_SWITCH) / WARPNEXT_FADE_MS);
  }
  if (elapsedMs < WARPNEXT_PHASE_THRESHOLDS_MS.PRE_TELEPORT) {
    return 0;
  }
  if (elapsedMs < WARPNEXT_PHASE_THRESHOLDS_MS.TELEPORT) {
    return Math.min(1, (elapsedMs - WARPNEXT_PHASE_THRESHOLDS_MS.PRE_TELEPORT) / WARPNEXT_FADE_MS);
  }
  if (elapsedMs < WARPNEXT_PHASE_THRESHOLDS_MS.TELEPORT + WARPNEXT_FADE_MS) {
    return Math.max(0, 1 - (elapsedMs - WARPNEXT_PHASE_THRESHOLDS_MS.TELEPORT) / WARPNEXT_FADE_MS);
  }
  return 0;
}

/**
 * Boost terminal-velocity lock bit (`rekart_phys_boost.h`), held
 * active during warp phases 1..3 until SetPose at 3000 ms.
 */
export const REKART_PHYS_BOOST_FLAG_CONTROL_LOCK = 0x00000200;

function cloneFiniteVec(values, len) {
  if (!Array.isArray(values) || values.length !== len) return null;
  for (let i = 0; i < len; i += 1) {
    if (!isFiniteNumber(values[i])) return null;
  }
  return values.slice();
}

function cloneWarpPose(pose) {
  if (!pose || typeof pose !== "object") return null;
  const position = cloneFiniteVec(pose.position, 3);
  const right = cloneFiniteVec(pose.right, 3);
  const forward = cloneFiniteVec(pose.forward, 3);
  const up = cloneFiniteVec(pose.up, 3);
  const orientation = cloneFiniteVec(pose.orientation, 4);
  if (!position || !right || !forward || !up || !orientation) return null;
  return {
    position,
    right,
    forward,
    up,
    orientation,
    elementId: pose.elementId,
    targetElementId: pose.targetElementId,
  };
}

/**
 * Normalize a track `<warp>` config.
 * Missing or non-`"fairy"` tracks fail closed to `"deferred"`.
 */
export function normalizeWarpConfig(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      inType: "",
      outType: "",
      outTime: 0,
      outFovAdjust: false,
      outFovBase: 0,
    };
  }
  const inType = typeof raw.inType === "string" ? raw.inType : "";
  const outType = typeof raw.outType === "string" ? raw.outType : "";
  const outTime = Number.isFinite(raw.outTime) && raw.outTime > 0
    ? Math.floor(raw.outTime) : 0;
  const outFovAdjust = raw.outFovAdjust === true;
  const outFovBase = Number.isFinite(raw.outFovBase) && raw.outFovBase > 0
    ? raw.outFovBase : 0;
  return {
    inType,
    outType,
    outTime,
    outFovAdjust,
    outFovBase,
  };
}

/**
 * Pure 6-state warp sequencer for `"warpnext:in:next"`:
 *   - `inType === "fairy"` (tracks initialized with `phase = 5`):
 *     immediate 0 ms teleport (`setPrev=1, zeroVel=0`) preserving velocity/boost,
 *     advancing `phase = 6` for `outType === "fairy"` FOV ramp until
 *     `dt > outTime` restores `phase = 5`.
 *   - Otherwise (deferred `0..4`, `phase = 0`):
 *     phases 1..3 hold `flag14C = false` and `flag1C0 = true` until
 *     `dt >= 3000 ms` emits `teleportPose` (`zeroVel = 1`); phase 4 finishes
 *     at `dt >= 4000 ms`.
 */
export function createWarpnextSequencer(initialConfig = null) {
  let config = normalizeWarpConfig(initialConfig);
  const isFairy = () => config.inType === "fairy";
  let phase = isFairy() ? 5 : 0;
  let elapsedMs = 0;
  let elementId = null;
  let pose = null;
  let pendingImmediatePose = null;
  let flag14C = true;
  let flag1C0 = false;

  const fairyFovRampSnapshot = () => {
    if (!isFairy() || phase !== 6 || config.outType !== "fairy" ||
        !config.outFovAdjust || config.outFovBase <= 0) {
      return null;
    }
    return {
      active: true,
      enabled: true,
      elapsedMs,
      durationMs: config.outTime,
      divisorMs: config.outFovBase,
    };
  };

  const snapshot = () => {
    if (isFairy()) {
      return {
        active: phase === 6,
        phase,
        elapsedMs,
        elementId,
        flag14C: true,
        flag1C0: false,
        blocksStageAction: false,
        cameraCutActive: false,
        cameraElapsedMs: 0,
        fadeOpacity: 0,
        mode: "fairy",
        fairyFovRamp: fairyFovRampSnapshot(),
      };
    }
    const active = phase !== 0;
    const cameraCutActive = phase === 2 || phase === 3;
    return {
      active,
      phase,
      elapsedMs,
      elementId,
      flag14C,
      flag1C0,
      blocksStageAction: phase === 1 || phase === 2 || phase === 3,
      cameraCutActive,
      cameraElapsedMs: cameraCutActive
        ? Math.max(0, elapsedMs - WARPNEXT_PHASE_THRESHOLDS_MS.CAMERA_SWITCH)
        : 0,
      fadeOpacity: evaluateWarpnextFadeOpacity(elapsedMs, active),
      mode: "deferred",
      fairyFovRamp: null,
    };
  };

  const reset = () => {
    phase = isFairy() ? 5 : 0;
    elapsedMs = 0;
    elementId = null;
    pose = null;
    pendingImmediatePose = null;
    flag14C = true;
    flag1C0 = false;
  };

  const configure = (nextConfig = null) => {
    config = normalizeWarpConfig(nextConfig);
    reset();
    return snapshot();
  };

  const trigger = (nextElementId, nextPose) => {
    if (isFairy()) {
      if (phase !== 5) return false;
      if (!Number.isInteger(nextElementId) || nextElementId < 0) return false;
      const cloned = cloneWarpPose(nextPose);
      if (cloned === null) return false;
      phase = 6;
      elapsedMs = 0;
      elementId = nextElementId;
      pose = null;
      pendingImmediatePose = cloned;
      flag14C = true;
      flag1C0 = false;
      return true;
    }
    if (phase !== 0) return false;
    if (!Number.isInteger(nextElementId) || nextElementId < 0) return false;
    const cloned = cloneWarpPose(nextPose);
    if (cloned === null) return false;
    phase = 1;
    elapsedMs = 0;
    elementId = nextElementId;
    pose = cloned;
    pendingImmediatePose = null;
    flag14C = false;
    flag1C0 = true;
    return true;
  };

  const consumeImmediateWarp = () => {
    if (!pendingImmediatePose) return null;
    const out = pendingImmediatePose;
    pendingImmediatePose = null;
    return out;
  };

  const advance = (dtMs) => {
    if (isFairy()) {
      if (phase !== 6 || !isFiniteNumber(dtMs) || dtMs <= 0) {
        return { ...snapshot(), prevPhase: phase, teleportPose: null, completed: false };
      }
      const prevPhase = phase;
      elapsedMs += dtMs;
      let completed = false;
      if (config.outType !== "fairy" || elapsedMs > config.outTime) {
        reset();
        completed = true;
      }
      return { ...snapshot(), prevPhase, teleportPose: null, completed };
    }
    if (phase === 0 || !isFiniteNumber(dtMs) || dtMs <= 0) {
      return { ...snapshot(), prevPhase: phase, teleportPose: null, completed: false };
    }
    const prevPhase = phase;
    elapsedMs += dtMs;
    let teleportPose = null;
    let completed = false;
    if (phase === 1 && elapsedMs >= WARPNEXT_PHASE_THRESHOLDS_MS.CAMERA_SWITCH) {
      phase = 2;
    }
    if (phase === 2 && elapsedMs >= WARPNEXT_PHASE_THRESHOLDS_MS.PRE_TELEPORT) {
      phase = 3;
    }
    if (phase === 3 && elapsedMs >= WARPNEXT_PHASE_THRESHOLDS_MS.TELEPORT) {
      phase = 4;
      flag1C0 = false;
      teleportPose = cloneWarpPose(pose);
    }
    if (phase === 4 && elapsedMs >= WARPNEXT_PHASE_THRESHOLDS_MS.COMPLETE) {
      reset();
      completed = true;
    }
    return { ...snapshot(), prevPhase, teleportPose, completed };
  };

  return { trigger, advance, reset, snapshot, configure, consumeImmediateWarp };
}

function sampleWarpCameraPosition(cameraSpec, elapsedMs) {
  const base = cloneFiniteVec(cameraSpec && cameraSpec.position, 3);
  if (!base) return null;
  const trans = cameraSpec.transKeys;
  const keys = trans && Array.isArray(trans.keys) ? trans.keys : null;
  if (!keys || keys.length === 0) return base;
  const durationMs = Number(trans.durationMs);
  const rawT = isFiniteNumber(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const t = Number.isFinite(durationMs) && durationMs > 0
    ? (rawT % durationMs)
    : rawT;
  const first = keys[0];
  if (!Array.isArray(first) || first.length < 4) return base;
  if (t <= first[0]) return [first[1], first[2], first[3]];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return [last[1], last[2], last[3]];
  for (let i = 0; i < keys.length - 1; i += 1) {
    const k0 = keys[i];
    const k1 = keys[i + 1];
    if (!Array.isArray(k0) || !Array.isArray(k1) || k0.length < 4 || k1.length < 4) {
      continue;
    }
    if (t >= k0[0] && t <= k1[0]) {
      const span = k1[0] - k0[0];
      const f = span > 0 ? (t - k0[0]) / span : 0;
      const pos = [
        k0[1] + (k1[1] - k0[1]) * f,
        k0[2] + (k1[2] - k0[2]) * f,
        k0[3] + (k1[3] - k0[3]) * f,
      ];
      return pos.every(isFiniteNumber) ? pos : base;
    }
  }
  return base;
}

/**
 * Evaluate a `warpnext-cameras.json` entry (scene camera `"warpnextcamera_cam"`)
 * into physics-world `[position, forward, up, fov]` using the exact
 * `kart_track_scene_world_vertex` transform (`courseGraphToWorld` convention).
 */
export function evaluateWarpnextCameraPose(cameraSpec, transform, elapsedMs = 0) {
  if (!cameraSpec || typeof cameraSpec !== "object" ||
      !transform || typeof transform !== "object") {
    return { valid: false, reason: "camera-spec-missing" };
  }
  const rawPos = sampleWarpCameraPosition(cameraSpec, elapsedMs);
  const rawFwd = cloneFiniteVec(cameraSpec.forward, 3);
  const rawUp = cloneFiniteVec(cameraSpec.up, 3);
  const cx = Number(transform.centerX);
  const cy = Number(transform.centerY);
  const gz = Number(transform.groundZ);
  const fov = Number(cameraSpec.fov);
  if (!rawPos || !rawFwd || !rawUp ||
      !isFiniteNumber(cx) || !isFiniteNumber(cy) || !isFiniteNumber(gz) ||
      !isFiniteNumber(fov) || !(fov > 0 && fov < 180)) {
    return { valid: false, reason: "camera-fields-invalid" };
  }
  const mirror = Boolean(transform.mirrorX);
  const position = [
    mirror ? cx - rawPos[0] : rawPos[0] - cx,
    rawPos[1] - cy,
    rawPos[2] - gz,
  ];
  const fwdWorld = normalize([
    mirror ? -rawFwd[0] : rawFwd[0],
    rawFwd[1],
    rawFwd[2],
  ]);
  const upHint = normalize([
    mirror ? -rawUp[0] : rawUp[0],
    rawUp[1],
    rawUp[2],
  ]);
  if (!fwdWorld || !upHint) {
    return { valid: false, reason: "camera-basis-degenerate" };
  }
  const d = dot(fwdWorld, upHint);
  const upWorld = normalize([
    upHint[0] - fwdWorld[0] * d,
    upHint[1] - fwdWorld[1] * d,
    upHint[2] - fwdWorld[2] * d,
  ]);
  if (!upWorld || !position.every(isFiniteNumber)) {
    return { valid: false, reason: "camera-basis-degenerate" };
  }
  return {
    valid: true,
    position,
    forward: fwdWorld,
    up: upWorld,
    fov,
    fovMode: "horizontal",
  };
}

/**
 * License & Challenge single-lap `finishGate` detector (single truth for
 * WebClient `app.js`, `extractCourseCenterline`, and `ai/export_tracks.mjs`).
 *
 * Course graphs mark a dedicated finish gate with `finishGate=true`
 * (`<road final='end'>`). In `rail.c`, `finishGate`
 * only fires finish when `record_counter == lap_target`.
 * - Authored 1-lap open courses (non-loop tracks)
 *   have `officialLapCount === 1`.
 * - License exams (authored without explicit `lap`)
 *   and other challenge/scenario open courses
 *   are absent from standard lap tables, so `track-properties.json` assigns
 *   `lapSource = "default"` (`lapCount = 3`), yet their graph has a
 *   `finishGate=true` finish gate and no multi-lap `"goalin"` loop.
 * - Multi-lap `finishGate` circuits are authored with
 *   `lapCount = 2, lapSource = "authored"` (and a post-`finishGate` `"goalin"` loop)
 *   and MUST remain multi-lap courses.
 */
export function isSingleLapFinishGateCourse(graph, officialLapCount = null, lapSource = null) {
  if (!graph || !Array.isArray(graph.elements)) return false;
  const hasFinishGate = graph.elements.some((el) => el && el.finishGate === true);
  if (!hasFinishGate) return false;
  if (officialLapCount === 1) return true;
  if (lapSource === "authored") return false;
  if (lapSource === "default") return true;
  return !graph.elements.some(
    (el) => el && typeof el.nodeName === "string" &&
      el.nodeName.toLowerCase().includes("goalin"),
  );
}

/**
 * Official 3-phase course respawn timing thresholds (strict `>` comparison
 * after the next-frame timestamp stamp):
 *   - Phase 0: idle (`locked=false, ghosted=false, collidable=true`)
 *   - Phase 1: pre-teleport lock (`elapsedMs <= 500` after stamp; `> 500` -> phase 2 + warpPose)
 *   - Phase 2: post-teleport lock (`elapsedMs <= 1000`; `> 1000` -> phase 3 + unlock)
 *   - Phase 3: post-unfreeze ghost (`elapsedMs <= 2000`; `> 2000` -> phase 0 + collidable)
 */
export const COURSE_RESPAWN_TELEPORT_MS = 500;
export const COURSE_RESPAWN_UNFREEZE_MS = 1000;
export const COURSE_RESPAWN_GHOST_END_MS = 2000;
export const COURSE_RESPAWN_COUNTDOWN_MS = COURSE_RESPAWN_UNFREEZE_MS;
export const COURSE_RESPAWN_COOLDOWN_MS =
  COURSE_RESPAWN_GHOST_END_MS - COURSE_RESPAWN_UNFREEZE_MS;

export function evaluateCourseRespawnGhostOpacity(elapsedMs = 0) {
  const t = isFiniteNumber(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  return 0.38 + 0.14 * (0.5 + 0.5 * Math.cos(t * 0.025));
}

/**
 * Pure 3-phase course respawn state machine shared across player, AI, Arena,
 * and replay hydration.
 */
export function createCourseRespawnSequencer({
  teleportMs = undefined,
  unfreezeMs = undefined,
  ghostEndMs = undefined,
  countdownMs = COURSE_RESPAWN_COUNTDOWN_MS,
  cooldownMs = COURSE_RESPAWN_COOLDOWN_MS,
} = {}) {
  const resolvedUnfreezeMs = isFiniteNumber(unfreezeMs) && unfreezeMs > 0
    ? unfreezeMs
    : (isFiniteNumber(countdownMs) && countdownMs > 0
        ? countdownMs
        : COURSE_RESPAWN_UNFREEZE_MS);
  const resolvedTeleportMs = isFiniteNumber(teleportMs) && teleportMs >= 0 && teleportMs <= resolvedUnfreezeMs
    ? teleportMs
    : Math.min(COURSE_RESPAWN_TELEPORT_MS, resolvedUnfreezeMs);
  const resolvedGhostEndMs = isFiniteNumber(ghostEndMs) && ghostEndMs >= resolvedUnfreezeMs
    ? ghostEndMs
    : (isFiniteNumber(cooldownMs) && cooldownMs >= 0
        ? resolvedUnfreezeMs + cooldownMs
        : COURSE_RESPAWN_GHOST_END_MS);

  let phase = 0;
  let t894Stamped = false;
  let reason = null;
  let elapsedMs = 0;

  const snapshot = () => {
    const active = phase !== 0;
    const locked = phase === 1 || phase === 2;
    const ghosted = active;
    const remainingMs = locked ? Math.max(0, resolvedUnfreezeMs - elapsedMs) : 0;
    const cooldownRemainingMs = phase === 3
      ? Math.max(0, resolvedGhostEndMs - elapsedMs)
      : 0;
    return {
      phase,
      t894Stamped,
      active,
      locked,
      ghosted,
      collidable: !ghosted,
      reason,
      elapsedMs,
      remainingMs,
      countdownMs: resolvedUnfreezeMs,
      teleportMs: resolvedTeleportMs,
      unfreezeMs: resolvedUnfreezeMs,
      ghostEndMs: resolvedGhostEndMs,
      cooldownRemainingMs,
      opacity: ghosted ? evaluateCourseRespawnGhostOpacity(elapsedMs) : 1,
    };
  };

  const reset = () => {
    phase = 0;
    t894Stamped = false;
    reason = null;
    elapsedMs = 0;
  };

  const trigger = (nextReason = "manual-reset", { bypassCooldown = false } = {}) => {
    if (phase === 1 || phase === 2) return false;
    // Standard course reset gates all triggers on phase 0 (paired with a mid-air
    // negative-Z clamp). Host fall recovery permits bypassCooldown during phase 3
    // as a safety extension; the host caller suppresses duplicate reset-gauge
    // settlement whenever prevPhase !== 0.
    if (phase === 3 && !bypassCooldown) return false;
    phase = 1;
    t894Stamped = false;
    reason = typeof nextReason === "string" && nextReason ? nextReason : "manual-reset";
    elapsedMs = 0;
    return true;
  };

  /* Delegate restore-failure fallback: release lock while preserving phase-3
   * ghost/cooldown window until > ghostEndMs. */
  const completeLockToGhost = () => {
    if (phase === 1 || phase === 2) {
      phase = 3;
      t894Stamped = true;
      elapsedMs = resolvedUnfreezeMs;
      if (resolvedGhostEndMs <= resolvedUnfreezeMs) {
        reset();
      }
    }
  };

  const advance = (dtMs) => {
    const prevPhase = phase;
    if (!isFiniteNumber(dtMs) || dtMs <= 0 || phase === 0) {
      return {
        ...snapshot(),
        prevPhase,
        stamped: false,
        shouldTeleport: false,
        shouldUnfreeze: false,
        ghostEnded: false,
        readyToRestore: false,
        completedReason: null,
      };
    }

    if (phase === 1 && !t894Stamped) {
      t894Stamped = true;
      elapsedMs = 0;
      return {
        ...snapshot(),
        prevPhase,
        stamped: true,
        shouldTeleport: false,
        shouldUnfreeze: false,
        ghostEnded: false,
        readyToRestore: false,
        completedReason: null,
      };
    }

    elapsedMs += dtMs;
    let shouldTeleport = false;
    let shouldUnfreeze = false;
    let ghostEnded = false;
    let completedReason = null;

    if (phase === 1 && elapsedMs > resolvedTeleportMs) {
      phase = 2;
      shouldTeleport = true;
    }
    if (phase === 2 && elapsedMs > resolvedUnfreezeMs) {
      phase = 3;
      shouldUnfreeze = true;
      completedReason = reason;
    }
    if (phase === 3 && elapsedMs > resolvedGhostEndMs) {
      if (completedReason === null) completedReason = reason;
      phase = 0;
      t894Stamped = false;
      reason = null;
      elapsedMs = 0;
      ghostEnded = true;
    }

    return {
      ...snapshot(),
      prevPhase,
      stamped: false,
      shouldTeleport,
      shouldUnfreeze,
      ghostEnded,
      readyToRestore: shouldUnfreeze,
      completedReason,
    };
  };

  return { trigger, advance, reset, snapshot, completeLockToGhost };
}

/**
 * Pure REKART_PHYS `"fairy"` phase-6 FOV ramp
 * (`fov = max(65, baseFov * (elapsedMs / divisorMs))`).
 */
export function evaluateFairyFovRamp({
  active = false,
  enabled = true,
  elapsedMs = 0,
  durationMs = 0,
  divisorMs = 0,
  baseFov = 90,
  minFov = 65,
} = {}) {
  if (!active || !enabled) return null;
  if (!isFiniteNumber(elapsedMs) || !isFiniteNumber(durationMs) ||
      !isFiniteNumber(divisorMs) || !isFiniteNumber(baseFov) ||
      !isFiniteNumber(minFov)) {
    return null;
  }
  if (elapsedMs > durationMs) {
    return { active: false, factor: 1, fov: baseFov };
  }
  const factor = divisorMs > 0 ? Math.max(0, elapsedMs) / divisorMs : 1;
  return {
    active: true,
    factor,
    fov: Math.max(minFov, baseFov * factor),
  };
}
