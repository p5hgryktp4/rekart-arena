/*
 * ReKart Arena — Single Authoritative BYOA Track Physics Runtime Loader
 *
 * Shared by:
 *   - `arena/cli/rekart-arena-verify.mjs` (`verify`, `vec_env.mjs`, `train-starter.mjs`)
 *   - `arena/dashboard/replay-runner.mjs` (`replay`, Studio recorder)
 *   - `arena/judge/race-runner.mjs` (Open Judge TT & Battle)
 *
 * Builds the complete `rekart_phys.wasm` track bundle from a local BYOA pack:
 *   - `ktkzBytes` (`tracks/<id>.ktkz`)
 *   - `railBlobBytes` (official v8/v9 course-gate + rail blob with `closeLoop: true`
 *     so the C core tracks checkpoints, laps, and finish deterministically)
 *   - `sidecarBytes` (surface codes + rail-surface bindings + track properties)
 *   - `obsData` + `movableTrackMeshes` (`tracks/obs_<id>.obsz` dynamic obstacles,
 *     movable track surfaces, and event objects)
 *   - `startPose` (exact right-handed `bodyToWorld = [right, -forward, up]`)
 *   - `staticGeometry` (`routeSections` centerline in the active track frame)
 *
 * Zero external npm dependencies (Node.js built-ins + local ESM modules only).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import {
  buildTrackRailBlob,
  buildTrackSidecar,
  trackSceneTransform,
} from "../../WebClient/public/engine/rekart-phys-track.js";
import { parseObsz } from "../../WebClient/public/engine/rekart-phys-obstacles.js";
import {
  nativeStartPoseFromTrackStart,
  startPoseFromTrackStart,
} from "../../WebClient/public/engine/physics-backend.js";
import { surfaceCodeFromName } from "../../WebClient/public/engine/rekart-phys-rules.js";
import { courseGraphToWorld } from "../../WebClient/public/engine/rekart-phys-course-actions.js";
import { extractStaticTrackWorld } from "../../WebClient/public/engine/arena-world-geometry.js";
import {
  extractCanonicalTrackBinary,
  hashKartId,
  hashKartPhysics,
} from "./canonical-hash.mjs";
import {
  applyOfficialKartCollisionBounds,
  resolveOfficialKartRuntimeSpec,
  resolvePackTrackWarpConfig,
} from "./official-hashes.mjs";

export const KART_ID_SHA256_PREFIX = "sha256:";
const HEX64_RX = /^[0-9a-f]{64}$/;

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function readJsonIfExists(filePath) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function resolveContainedFile(baseDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const root = path.resolve(baseDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return full;
}

function f32CleanZero(v) {
  const x = Math.fround(v);
  return Object.is(x, -0) ? 0 : x;
}

function f32Cross3(a, b) {
  const f32 = Math.fround;
  return [
    f32(f32(a[1] * b[2]) - f32(a[2] * b[1])),
    f32(f32(a[2] * b[0]) - f32(a[0] * b[2])),
    f32(f32(a[0] * b[1]) - f32(a[1] * b[0])),
  ];
}

function f32Normalize3(v) {
  const f32 = Math.fround;
  const lenSq = f32(f32(f32(v[0] * v[0]) + f32(v[1] * v[1])) + f32(v[2] * v[2]));
  const len = f32(Math.sqrt(lenSq));
  if (!(len > 0)) return [0, 0, 0];
  return [f32(v[0] / len), f32(v[1] / len), f32(v[2] / len)];
}

function quatWxyzFromBasisF32(m) {
  const f32 = Math.fround;
  const trace = f32(f32(m[0][0] + m[1][1]) + m[2][2]);
  let w;
  let x;
  let y;
  let z;
  if (trace > 0) {
    const s = f32(Math.sqrt(f32(trace + 1.0)) * 2.0);
    w = f32(0.25 * s);
    x = f32(f32(m[2][1] - m[1][2]) / s);
    y = f32(f32(m[0][2] - m[2][0]) / s);
    z = f32(f32(m[1][0] - m[0][1]) / s);
  } else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    const s = f32(Math.sqrt(f32(f32(f32(1.0 + m[0][0]) - m[1][1]) - m[2][2])) * 2.0);
    w = f32(f32(m[2][1] - m[1][2]) / s);
    x = f32(0.25 * s);
    y = f32(f32(m[0][1] + m[1][0]) / s);
    z = f32(f32(m[0][2] + m[2][0]) / s);
  } else if (m[1][1] > m[2][2]) {
    const s = f32(Math.sqrt(f32(f32(f32(1.0 + m[1][1]) - m[0][0]) - m[2][2])) * 2.0);
    w = f32(f32(m[0][2] - m[2][0]) / s);
    x = f32(f32(m[0][1] + m[1][0]) / s);
    y = f32(0.25 * s);
    z = f32(f32(m[1][2] + m[2][1]) / s);
  } else {
    const s = f32(Math.sqrt(f32(f32(f32(1.0 + m[2][2]) - m[0][0]) - m[1][1])) * 2.0);
    w = f32(f32(m[1][0] - m[0][1]) / s);
    x = f32(f32(m[0][2] + m[2][0]) / s);
    y = f32(f32(m[1][2] + m[2][1]) / s);
    z = f32(0.25 * s);
  }
  return [f32CleanZero(w), f32CleanZero(x), f32CleanZero(y), f32CleanZero(z)];
}

/**
 * Reconstruct the exact native start pose when a BYOA pack's `track-start.json`
 * omits the `.native` block (older packs or stripped manifests).
 * Uses `graph.elements[startElementId].path[0] - 0.05 * tangent` in IEEE-754
 * float32 (bit-exact 0-ULP for all official speed/item tracks) when consistent
 * with the inverse legacy scene transform, falling back to the inverse transform.
 */
export function resolveNativeStartRecord(startRec, rawEntry, courseGraph = null) {
  if (!startRec || typeof startRec !== "object") return null;
  if (startRec.native && typeof startRec.native === "object") return startRec;
  if (
    startRec.status !== "official" ||
    !Array.isArray(startRec.position) ||
    !Array.isArray(startRec.forward) ||
    !Array.isArray(startRec.up)
  ) {
    return null;
  }
  const legacyTransform = trackSceneTransform({
    ...rawEntry,
    mirrorX: Boolean(rawEntry && rawEntry.mirrorX),
  });
  const mirrorX = Boolean(legacyTransform.mirrorX);
  const invPos = [
    mirrorX
      ? legacyTransform.centerX - Number(startRec.position[0])
      : legacyTransform.centerX + Number(startRec.position[0]),
    legacyTransform.centerY + Number(startRec.position[1]),
    legacyTransform.groundZ + Number(startRec.position[2]),
  ];
  let nativePos = null;
  let nativeDir = null;
  const startEl =
    courseGraph &&
    Array.isArray(courseGraph.elements) &&
    Number.isInteger(courseGraph.startElementId)
      ? courseGraph.elements[courseGraph.startElementId]
      : null;
  const p0 = startEl && Array.isArray(startEl.path) ? startEl.path[0] : null;
  if (Array.isArray(p0) && p0.length >= 6) {
    const f32 = Math.fround;
    const pathDir = [f32(Number(p0[3])), f32(Number(p0[4])), f32(Number(p0[5]))];
    const recDir = [
      f32(mirrorX ? -Number(startRec.forward[0]) : Number(startRec.forward[0])),
      f32(Number(startRec.forward[1])),
      f32(Number(startRec.forward[2])),
    ];
    const backScale = f32(0.05);
    const gPos = [
      f32(f32(Number(p0[0])) + f32(f32(-recDir[0]) * backScale)),
      f32(f32(Number(p0[1])) + f32(f32(-recDir[1]) * backScale)),
      f32(f32(Number(p0[2])) + f32(f32(-recDir[2]) * backScale)),
    ];
    const dirErr = Math.hypot(recDir[0] - pathDir[0], recDir[1] - pathDir[1], recDir[2] - pathDir[2]);
    const dist = Math.hypot(gPos[0] - invPos[0], gPos[1] - invPos[1], gPos[2] - invPos[2]);
    if (Number.isFinite(dist) && dist < 0.01 && Number.isFinite(dirErr) && dirErr < 1e-4) {
      nativePos = [f32CleanZero(gPos[0]), f32CleanZero(gPos[1]), f32CleanZero(gPos[2])];
      nativeDir = recDir;
    }
  }
  // Fail closed when exact 0-ULP course-graph reconstruction is unavailable:
  // never silently feed an approximate/drifted pose into native-coordinate TAS physics.
  if (!nativePos || !nativeDir) return null;
  const nativeBackward = [
    Math.fround(-nativeDir[0]),
    Math.fround(-nativeDir[1]),
    Math.fround(-nativeDir[2]),
  ];
  const nativeRight = f32Normalize3(f32Cross3(nativeBackward, [0.0, 0.0, 1.0]));
  const nativeUp = f32Normalize3(f32Cross3(nativeRight, nativeBackward));
  const orientation = quatWxyzFromBasisF32([
    [nativeRight[0], nativeBackward[0], nativeUp[0]],
    [nativeRight[1], nativeBackward[1], nativeUp[1]],
    [nativeRight[2], nativeBackward[2], nativeUp[2]],
  ]);
  return {
    ...startRec,
    native: {
      position: nativePos,
      forward: [f32CleanZero(nativeDir[0]), f32CleanZero(nativeDir[1]), f32CleanZero(nativeDir[2])],
      right: [f32CleanZero(nativeRight[0]), f32CleanZero(nativeRight[1]), f32CleanZero(nativeRight[2])],
      up: [f32CleanZero(nativeUp[0]), f32CleanZero(nativeUp[1]), f32CleanZero(nativeUp[2])],
      orientation,
      groundZ: nativePos[2],
    },
  };
}

function rawPointToWorld(pt, transform) {
  const dx = Number(pt[0]) - transform.centerX;
  const wx = transform.mirrorX ? -dx : dx;
  const wy = Number(pt[1]) - transform.centerY;
  const wz = Number(pt[2]) - transform.groundZ;
  return [wx, wy, wz];
}

/**
 * Scan uncompressed KTRK v2 mesh headers into `{ meshNames, meshIndexByName }`.
 */
function scanKtrkMeshNames(ktkzBytes) {
  const meshNames = [];
  const meshIndexByName = new Map();
  let rawKtrk;
  try {
    rawKtrk = extractCanonicalTrackBinary("ktkz", ktkzBytes);
  } catch {
    return { meshNames, meshIndexByName, rawKtrk: null };
  }
  if (
    !Buffer.isBuffer(rawKtrk) ||
    rawKtrk.byteLength < 44 ||
    rawKtrk[0] !== 0x4b ||
    rawKtrk[1] !== 0x54 ||
    rawKtrk[2] !== 0x52 ||
    rawKtrk[3] !== 0x4b
  ) {
    return { meshNames, meshIndexByName, rawKtrk: null };
  }
  const meshCount = rawKtrk.readUInt32LE(8);
  let off = 44;
  for (let m = 0; m < meshCount; m += 1) {
    if (off + 204 > rawKtrk.byteLength) break;
    let end = off;
    const limit = off + 96;
    while (end < limit && rawKtrk[end] !== 0) end += 1;
    const name = end > off ? rawKtrk.subarray(off, end).toString("utf8") : "";
    meshNames.push(name);
    if (name && !meshIndexByName.has(name)) {
      meshIndexByName.set(name, m);
    }
    const vertCount = rawKtrk.readUInt32LE(off + 196);
    const indexCount = rawKtrk.readUInt32LE(off + 200);
    off += 204 + vertCount * 20 + indexCount * 4;
  }
  return { meshNames, meshIndexByName, rawKtrk };
}

/**
 * Extract the centerline polyline (`routeSections`) in the active world frame
 * from `tracks/graph_<trackId>.json`.
 */
export function extractRouteSectionsFromGraph(graphJson, transform) {
  if (!graphJson || !Array.isArray(graphJson.elements) || graphJson.elements.length === 0) {
    return [];
  }
  const elements = graphJson.elements;
  const gateCenterWorld = (el) => {
    if (!el || !el.gate) return null;
    const pts = [];
    if (Array.isArray(el.gate.triA)) pts.push(...el.gate.triA);
    if (Array.isArray(el.gate.triB)) pts.push(...el.gate.triB);
    if (pts.length === 0) return null;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (const p of pts) {
      sx += Number(p[0]) || 0;
      sy += Number(p[1]) || 0;
      sz += Number(p[2]) || 0;
    }
    return rawPointToWorld([sx / pts.length, sy / pts.length, sz / pts.length], transform);
  };

  const isWarpnextElement = (el) =>
    Boolean(
      el &&
      typeof el.name === "string" &&
      (el.name === "warpnext" || el.name.startsWith("warpnext:"))
    );

  const startIdx =
    Number.isInteger(graphJson.startElementId) &&
    graphJson.startElementId >= 0 &&
    graphJson.startElementId < elements.length
      ? graphJson.startElementId
      : 0;
  const mainIds = [];
  const visited = new Set();
  let cur = startIdx;
  while (Number.isInteger(cur) && cur >= 0 && cur < elements.length && !visited.has(cur)) {
    visited.add(cur);
    mainIds.push(cur);
    const el = elements[cur];
    if (el && Array.isArray(el.next) && el.next.length > 0 && Number.isInteger(el.next[0])) {
      cur = el.next[0];
    } else if (el && Number.isInteger(el.childIndex) && !Array.isArray(el.next)) {
      cur = el.childIndex;
    } else {
      cur = -1;
    }
  }

  const trimmedPaths = new Map();
  for (let i = 0; i < mainIds.length; i += 1) {
    const el = elements[mainIds[i]];
    if (!el || !Array.isArray(el.path) || el.path.length === 0) continue;
    if (isWarpnextElement(el) && el.path.length > 1) {
      trimmedPaths.set(mainIds[i], el.path.slice(0, 1));
      continue;
    }
    if (i + 1 < mainIds.length) {
      const nxt = elements[mainIds[i + 1]];
      if (
        nxt &&
        (el.roadIndex ?? 0) !== (nxt.roadIndex ?? 0) &&
        Array.isArray(nxt.path) &&
        nxt.path.length > 0
      ) {
        const nStart = rawPointToWorld(nxt.path[0], transform);
        const eEnd = rawPointToWorld(el.path[el.path.length - 1], transform);
        const endGap = Math.hypot(eEnd[0] - nStart[0], eEnd[1] - nStart[1], eEnd[2] - nStart[2]);
        if (endGap > 30.0) {
          let bestK = el.path.length - 1;
          let bestD = endGap;
          for (let k = 0; k < el.path.length; k += 1) {
            const p = rawPointToWorld(el.path[k], transform);
            const d = Math.hypot(p[0] - nStart[0], p[1] - nStart[1], p[2] - nStart[2]);
            if (d < bestD) {
              bestD = d;
              bestK = k;
            }
          }
          if (bestK < el.path.length - 1 && bestD < endGap * 0.75 && endGap - bestD > 20.0) {
            trimmedPaths.set(mainIds[i], el.path.slice(0, bestK + 1));
          }
        }
      }
    }
  }

  const points = [];
  const pushPoint = (pt) => {
    if (!pt) return;
    if (points.length > 0) {
      const prev = points[points.length - 1];
      if (Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) < 1e-3) return;
    }
    points.push(pt);
  };

  for (const id of mainIds) {
    const el = elements[id];
    const pathPts = trimmedPaths.has(id)
      ? trimmedPaths.get(id)
      : el && Array.isArray(el.path)
        ? el.path
        : null;
    if (pathPts && pathPts.length > 0) {
      for (const rawPt of pathPts) {
        if (Array.isArray(rawPt) && rawPt.length >= 3) {
          pushPoint(rawPointToWorld(rawPt, transform));
        }
      }
    } else {
      pushPoint(gateCenterWorld(el));
    }
  }

  if (points.length >= 2) {
    const first = points[0];
    const last = points[points.length - 1];
    const closeDist = Math.hypot(last[0] - first[0], last[1] - first[1], last[2] - first[2]);
    if (cur === startIdx || (closeDist > 0.5 && closeDist <= 80.0)) {
      points.push([...first]);
    }
  }
  if (points.length < 2) return [];
  return [
    {
      id: 0,
      points,
      next: [0],
      prev: [0],
      surfaceTag: "normal",
    },
  ];
}

function isUsableCourseGraph(graph) {
  return Boolean(graph && Array.isArray(graph.elements) && graph.elements.length > 0);
}

function mergeMeshProperties(surfRec, railSurfacesRec, meshNames) {
  const byIndex = new Map();
  const recordAt = (index) => {
    let rec = byIndex.get(index);
    if (!rec) {
      rec = { index, collidableOverride: false };
      byIndex.set(index, rec);
    }
    return rec;
  };

  if (surfRec && Array.isArray(surfRec.meshes)) {
    for (const m of surfRec.meshes) {
      if (!m || !Number.isInteger(m.index) || m.index < 0) continue;
      const rec = recordAt(m.index);
      rec.surface = m.surface;
      rec.descriptorKind =
        m.descriptorKind === undefined
          ? m.surfaceCode || surfaceCodeFromName(m.surface)
            ? "code"
            : null
          : m.descriptorKind;
      rec.movable = m.movable === true;
      rec.eventKind = m.eventKind;
      rec.eventV = m.eventV;
      if (m.collidableOverride === true) rec.collidableOverride = true;
    }
  }

  if (railSurfacesRec && typeof railSurfacesRec === "object" && meshNames.length > 0) {
    for (const [meshName, surfaceId] of Object.entries(railSurfacesRec)) {
      for (let i = 0; i < meshNames.length; i += 1) {
        if (meshNames[i] === meshName) {
          recordAt(i).railSurface = surfaceId;
        }
      }
    }
  }

  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function extractMovableTrackMeshesFromSurfaces(surfRec) {
  if (!surfRec || !Array.isArray(surfRec.meshes) || surfRec.meshes.length === 0) return null;
  const map = new Map();
  for (let i = 0; i < surfRec.meshes.length; i += 1) {
    const entry = surfRec.meshes[i];
    if (
      !entry ||
      entry.movable !== true ||
      typeof entry.name !== "string" ||
      !Number.isInteger(entry.index) ||
      entry.index < 0
    ) {
      continue;
    }
    map.set(entry.name, entry.index);
  }
  return map.size > 0 ? map : null;
}

function readObszJsonIfExists(obsPath) {
  const st = safeStat(obsPath);
  if (!st || !st.isFile()) return null;
  try {
    const buf = fs.readFileSync(obsPath);
    return parseObsz(buf);
  } catch {
    return null;
  }
}

/**
 * Load a complete, simulation-ready track runtime bundle from a local BYOA pack
 * directory (`tracks.json` + `.ktkz` + sidecars + official v8/v9 `railBlobBytes`
 * + `obs_<id>.obsz`).
 *
 * Returns `null` if the pack has no `tracks.json` or the selected track is
 * procedural (e.g. demo pack). Throws if `trackId` is explicitly requested and
 * missing or corrupt when `strictTrackLookup === true`.
 */
export function loadByoaTrackRuntime({
  packDir,
  trackId = null,
  strictTrackLookup = true,
  nativeCoordinates = true,
} = {}) {
  if (!packDir) return null;
  const resolvedPack = path.resolve(packDir);
  if (!safeStat(resolvedPack)?.isDirectory()) {
    if (strictTrackLookup) {
      throw new Error(`BYOA pack directory does not exist: ${resolvedPack}`);
    }
    return null;
  }

  const tracksDoc = readJsonIfExists(path.join(resolvedPack, "tracks.json"));
  if (!tracksDoc || !tracksDoc.tracks || typeof tracksDoc.tracks !== "object") {
    return null;
  }

  const selectedId = trackId || tracksDoc.default || Object.keys(tracksDoc.tracks)[0];
  const rawEntry = selectedId ? tracksDoc.tracks[selectedId] : null;
  if (trackId && !rawEntry) {
    if (strictTrackLookup) {
      throw new Error(`Track "${trackId}" not found in ${path.join(resolvedPack, "tracks.json")}`);
    }
    return null;
  }
  if (!rawEntry || typeof rawEntry.ktkz !== "string" || !rawEntry.ktkz.length || rawEntry.procedural) {
    return null;
  }

  const ktkzPath = resolveContainedFile(resolvedPack, rawEntry.ktkz);
  if (!safeStat(ktkzPath)?.isFile()) {
    throw new Error(`Track "${selectedId}" missing geometry file: ${ktkzPath}`);
  }
  const ktkzBytes = new Uint8Array(fs.readFileSync(ktkzPath));
  const { meshNames, meshIndexByName, rawKtrk } = scanKtrkMeshNames(ktkzBytes);

  const trackStartDoc = readJsonIfExists(path.join(resolvedPack, "track-start.json"));
  const trackPropsDoc = readJsonIfExists(path.join(resolvedPack, "track-properties.json"));
  const trackSurfacesDoc = readJsonIfExists(path.join(resolvedPack, "track-surfaces.json"));
  const railSurfacesDoc = readJsonIfExists(path.join(resolvedPack, "rail-surfaces.json"));
  const railPolylineDoc = readJsonIfExists(path.join(resolvedPack, "rail-polyline.json"));
  const warpConfigDoc = readJsonIfExists(path.join(resolvedPack, "warp-config.json"));
  const warpCamerasDoc = readJsonIfExists(path.join(resolvedPack, "warpnext-cameras.json"));
  const graphJson = readJsonIfExists(
    resolveContainedFile(resolvedPack, `tracks/graph_${selectedId}.json`)
  );
  const obsData = readObszJsonIfExists(
    resolveContainedFile(resolvedPack, `tracks/obs_${selectedId}.obsz`)
  );

  const railDocForBuilder =
    railPolylineDoc && typeof railPolylineDoc === "object" && railPolylineDoc.tracks
      ? railPolylineDoc
      : { version: 8, tracks: {}, elementGraphs: {} };
  const rpGraph =
    railDocForBuilder.elementGraphs && railDocForBuilder.elementGraphs[selectedId];
  const railGraph = isUsableCourseGraph(rpGraph)
    ? rpGraph
    : isUsableCourseGraph(graphJson)
      ? graphJson
      : null;

  const rawStartRec = trackStartDoc && trackStartDoc.tracks ? trackStartDoc.tracks[selectedId] || null : null;
  const nativeStartRec = nativeCoordinates
    ? resolveNativeStartRecord(rawStartRec, rawEntry, isUsableCourseGraph(graphJson) ? graphJson : railGraph)
    : null;
  const startRec = nativeStartRec || rawStartRec;
  const useNativeCoords = Boolean(nativeCoordinates && startRec && startRec.native);
  if (nativeCoordinates && !useNativeCoords) {
    const err = new Error(
      `Native coordinate start pose unavailable for track "${selectedId}" (track-start.json lacks .native and exact course-graph start element)`
    );
    err.code = "NATIVE_START_POSE_UNAVAILABLE";
    throw err;
  }

  const entry = {
    id: selectedId,
    ktkz: rawEntry.ktkz,
    textures: null,
    archive: null,
    meshCount: rawEntry.meshCount,
    vertexCount: rawEntry.vertexCount,
    triangleCount: rawEntry.triangleCount,
    collidableMeshCount: rawEntry.collidableMeshCount,
    bounds: rawEntry.bounds,
    cMin: useNativeCoords ? [0, 0, 0] : rawEntry.cMin,
    cMax: useNativeCoords ? [0, 0, 0] : rawEntry.cMax,
    cGroundZ: useNativeCoords ? 0 : rawEntry.cGroundZ,
    mirrorX: useNativeCoords ? false : Boolean(rawEntry.mirrorX),
    legacyCourse: rawEntry.legacyCourse !== false,
  };

  const renderEntryMin = Array.isArray(rawEntry && rawEntry.cMin)
    ? rawEntry.cMin
    : (rawEntry && rawEntry.bounds && Array.isArray(rawEntry.bounds.min) ? rawEntry.bounds.min : null);
  const renderEntryMax = Array.isArray(rawEntry && rawEntry.cMax)
    ? rawEntry.cMax
    : (rawEntry && rawEntry.bounds && Array.isArray(rawEntry.bounds.max) ? rawEntry.bounds.max : null);
  const renderTransform =
    renderEntryMin && renderEntryMax
      ? trackSceneTransform({
          ...rawEntry,
          cMin: renderEntryMin,
          cMax: renderEntryMax,
          cGroundZ: Number(rawEntry && rawEntry.cGroundZ) || 0,
          mirrorX: Boolean(rawEntry && rawEntry.mirrorX),
        })
      : { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false };
  const transform = useNativeCoords
    ? { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false }
    : trackSceneTransform(entry);
  const propsRec = trackPropsDoc && trackPropsDoc.tracks ? trackPropsDoc.tracks[selectedId] || null : null;
  const surfRec = trackSurfacesDoc && trackSurfacesDoc.tracks ? trackSurfacesDoc.tracks[selectedId] || null : null;
  const railSurfacesRec =
    railSurfacesDoc && railSurfacesDoc.tracks ? railSurfacesDoc.tracks[selectedId] || null : null;

  const meshProperties = mergeMeshProperties(surfRec, railSurfacesRec, meshNames);
  const movableTrackMeshes = extractMovableTrackMeshesFromSurfaces(surfRec);

  let railBlobBytes = null;
  try {
    railBlobBytes = buildTrackRailBlob({
      trackId: selectedId,
      railDoc: railDocForBuilder,
      transform,
      meshIndexByName,
      graph: railGraph,
      graphMode: "official",
      closeLoop: true,
    });
  } catch {
    railBlobBytes = buildTrackRailBlob({
      trackId: selectedId,
      railDoc: railDocForBuilder,
      transform,
      meshIndexByName,
      graph: null,
      graphMode: "none",
    });
  }

  const sidecarBytes = buildTrackSidecar({
    trackId: selectedId,
    entry,
    properties: propsRec ? { ...propsRec, lapSource: propsRec.lapSource || "authored" } : null,
    meshProperties,
    railBlob: railBlobBytes,
    playable: true,
    isDefault: selectedId === tracksDoc.default,
  }).bytes;

  let startPose;
  if (useNativeCoords) {
    startPose = nativeStartPoseFromTrackStart(startRec);
  } else if (startRec && startRec.status === "official") {
    startPose = startPoseFromTrackStart(startRec);
  } else {
    const rgt = Array.isArray(startRec && startRec.right) ? startRec.right : [1, 0, 0];
    const fwd = Array.isArray(startRec && startRec.forward) ? startRec.forward : [0, 1, 0];
    const up = Array.isArray(startRec && startRec.up) ? startRec.up : [0, 0, 1];
    startPose = {
      position: Array.isArray(startRec && startRec.position) ? startRec.position : [0, 0, 0.5],
      orientation: Array.isArray(startRec && startRec.orientation) ? startRec.orientation : [1, 0, 0, 0],
      velocity: [0, 0, 0],
      right: rgt,
      up,
      forward: fwd,
      bodyToWorld: [rgt[0], -fwd[0], up[0], rgt[1], -fwd[1], up[1], rgt[2], -fwd[2], up[2]],
    };
  }

  const routeGraph = isUsableCourseGraph(graphJson) ? graphJson : railGraph;
  const worldCourseGraph = routeGraph ? courseGraphToWorld(routeGraph, transform) : null;
  const warpConfig = resolvePackTrackWarpConfig(selectedId, {
    warpConfig: warpConfigDoc,
    warpCameras: warpCamerasDoc,
  });
  const routeSections = extractRouteSectionsFromGraph(routeGraph, transform);
  const laps =
    propsRec && Number.isInteger(propsRec.lapCount) && propsRec.lapCount > 0
      ? propsRec.lapCount
      : rawEntry.laps || 2;
  const staticGeometry = extractStaticTrackWorld({
    trackId: selectedId,
    ktkzRawBytes: rawKtrk,
    transform,
    meshProperties,
    graphJson: routeGraph,
    routeSections,
    startPose,
    laps,
  });

  let cachedMirroredStaticGeometry = useNativeCoords ? null : staticGeometry;
  const getMirroredStaticGeometry = () => {
    if (cachedMirroredStaticGeometry) return cachedMirroredStaticGeometry;
    let mirroredStartPose = null;
    if (rawStartRec && rawStartRec.status === "official") {
      mirroredStartPose = startPoseFromTrackStart(rawStartRec);
    } else if (rawStartRec) {
      const rgt = Array.isArray(rawStartRec.right) ? rawStartRec.right : [1, 0, 0];
      const fwd = Array.isArray(rawStartRec.forward) ? rawStartRec.forward : [0, 1, 0];
      const up = Array.isArray(rawStartRec.up) ? rawStartRec.up : [0, 0, 1];
      mirroredStartPose = {
        position: Array.isArray(rawStartRec.position) ? rawStartRec.position : [0, 0, 0.5],
        orientation: Array.isArray(rawStartRec.orientation) ? rawStartRec.orientation : [1, 0, 0, 0],
        velocity: [0, 0, 0],
        right: rgt,
        up,
        forward: fwd,
        bodyToWorld: [rgt[0], -fwd[0], up[0], rgt[1], -fwd[1], up[1], rgt[2], -fwd[2], up[2]],
      };
    }
    const mirroredRouteSections = extractRouteSectionsFromGraph(routeGraph, renderTransform);
    cachedMirroredStaticGeometry = extractStaticTrackWorld({
      trackId: selectedId,
      ktkzRawBytes: rawKtrk,
      transform: renderTransform,
      meshProperties,
      graphJson: routeGraph,
      routeSections: mirroredRouteSections,
      startPose: mirroredStartPose,
      laps,
    });
    return cachedMirroredStaticGeometry;
  };

  return {
    id: selectedId,
    trackId: selectedId,
    ktkzBytes,
    sidecarBytes,
    railBlobBytes,
    obsData,
    movableTrackMeshes,
    startPose,
    staticGeometry,
    routeSections,
    courseGraph: routeGraph,
    worldCourseGraph,
    warpConfig,
    laps,
    transform,
    renderTransform,
    getMirroredStaticGeometry,
    coordinateFrame: useNativeCoords ? "native" : "web-mirrored",
    fromByoaPack: true,
  };
}

function parseKartIdHashRef(kartId, explicitHash = null) {
  if (typeof kartId === "string") {
    const trimmed = kartId.trim();
    if (trimmed.toLowerCase().startsWith(KART_ID_SHA256_PREFIX)) {
      const hex = trimmed.slice(KART_ID_SHA256_PREFIX.length).trim().toLowerCase();
      if (HEX64_RX.test(hex)) return hex;
    }
  }
  if (typeof explicitHash === "string" && HEX64_RX.test(explicitHash.trim().toLowerCase())) {
    return explicitHash.trim().toLowerCase();
  }
  return null;
}

function safeHashKartPhysics(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  try {
    return hashKartPhysics(spec);
  } catch {
    return null;
  }
}

/**
 * Resolve a kart specification from a local BYOA pack directory by either:
 *   1. Direct `<packDir>/karts/<kartId>.json` (exact or lowercase filename), or
 *   2. Privacy-preserving `sha256:<64-hex>` kart ID hash (`kartIdSha256`) and/or
 *      canonical `kartPhysicsSha256` match across `<packDir>/karts/*.json`.
 *
 * Allows public `.ksvx` golden benchmarks to reference official karts strictly
 * by SHA-256 without storing any commercial kart IDs in plaintext.
 */
export function resolveByoaKartSpec({
  packDir,
  kartId = null,
  kartIdSha256 = null,
  kartPhysicsSha256 = null,
} = {}) {
  if (!packDir) return null;
  const resolvedPack = path.resolve(packDir);
  const kartsDir = path.join(resolvedPack, "karts");
  if (!safeStat(kartsDir)?.isDirectory()) return null;

  const cleanId = typeof kartId === "string" ? kartId.trim() : "";
  // Never overwrite an explicit `demo_kart` car with document-level hash metadata.
  if (cleanId === "demo_kart") return null;

  const isHashRef = cleanId.toLowerCase().startsWith(KART_ID_SHA256_PREFIX);
  const targetIdHash = parseKartIdHashRef(cleanId, isHashRef || !cleanId ? kartIdSha256 : null);
  const targetPhysHash =
    (isHashRef || !cleanId) &&
    typeof kartPhysicsSha256 === "string" &&
    HEX64_RX.test(kartPhysicsSha256.trim().toLowerCase())
      ? kartPhysicsSha256.trim().toLowerCase()
      : null;

  if (cleanId && !isHashRef) {
    for (const cand of [cleanId, cleanId.toLowerCase()]) {
      let full;
      try {
        full = resolveContainedFile(kartsDir, `${cand}.json`);
      } catch {
        continue;
      }
      if (safeStat(full)?.isFile()) {
        const rawSpec = readJsonIfExists(full);
        if (rawSpec && typeof rawSpec === "object" && !Array.isArray(rawSpec)) {
          const boundsSpec = applyOfficialKartCollisionBounds(cand, rawSpec).kart;
          const physHash = safeHashKartPhysics(boundsSpec);
          const spec = resolveOfficialKartRuntimeSpec(cand, rawSpec).kart;
          return {
            kartId: cand,
            spec,
            kartIdSha256: hashKartId(cand),
            kartPhysicsSha256: physHash,
            physicsHashMatched:
              targetPhysHash && physHash ? physHash === targetPhysHash : null,
            matchedBy: "kartId",
          };
        }
      }
    }
    return null;
  }

  if (!targetIdHash && !targetPhysHash) return null;

  let entries;
  try {
    entries = fs.readdirSync(kartsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  // Pass 1: match by filename stem SHA-256 without reading unrelated JSON files.
  if (targetIdHash) {
    for (const ent of entries) {
      if (!ent.name.endsWith(".json")) continue;
      const stem = ent.name.slice(0, -5);
      if (!stem) continue;
      const idHash = hashKartId(stem);
      if (idHash !== targetIdHash) continue;
      const fullPath = path.join(kartsDir, ent.name);
      if (!safeStat(fullPath)?.isFile()) continue;
      const rawSpec = readJsonIfExists(fullPath);
      if (rawSpec && typeof rawSpec === "object" && !Array.isArray(rawSpec)) {
        const boundsSpec = applyOfficialKartCollisionBounds(stem, rawSpec, { kartIdSha256: idHash }).kart;
        const physHash = safeHashKartPhysics(boundsSpec);
        const spec = resolveOfficialKartRuntimeSpec(stem, rawSpec, { kartIdSha256: idHash }).kart;
        return {
          kartId: stem,
          spec,
          kartIdSha256: idHash,
          kartPhysicsSha256: physHash,
          physicsHashMatched:
            targetPhysHash && physHash ? physHash === targetPhysHash : null,
          matchedBy: "kartIdSha256",
        };
      }
    }
  }

  // Pass 2: fallback match by canonical physics SHA-256 (resilient to stray/malformed JSONs).
  if (targetPhysHash) {
    for (const ent of entries) {
      if (!ent.name.endsWith(".json")) continue;
      const stem = ent.name.slice(0, -5);
      if (!stem) continue;
      const fullPath = path.join(kartsDir, ent.name);
      if (!safeStat(fullPath)?.isFile()) continue;
      const rawSpec = readJsonIfExists(fullPath);
      const boundsSpec =
        rawSpec && typeof rawSpec === "object" && !Array.isArray(rawSpec)
          ? applyOfficialKartCollisionBounds(stem, rawSpec).kart
          : rawSpec;
      const physHash = safeHashKartPhysics(boundsSpec);
      if (physHash && physHash === targetPhysHash) {
        const spec = resolveOfficialKartRuntimeSpec(stem, rawSpec).kart;
        return {
          kartId: stem,
          spec,
          kartIdSha256: hashKartId(stem),
          kartPhysicsSha256: physHash,
          physicsHashMatched: true,
          matchedBy: "kartPhysicsSha256",
        };
      }
    }
  }

  return null;
}
