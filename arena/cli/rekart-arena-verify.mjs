#!/usr/bin/env node
/*
 * ReKart Arena — Pre-Flight Submission Verifier & ZIP Packer CLI
 *
 * Usage:
 *   node arena/cli/rekart-arena-verify.mjs <path-to-dir-or-zip> [options]
 *   node arena/cli/rekart-arena-verify.mjs --pack-zip <dir> --out <submission.zip> [--json]
 *
 * Security & verification guarantees:
 *   - Default-loads `arena/byoa/banned-karts.json` and `arena/byoa/official-hashes.json`
 *     (unless `--no-default-byoa` is passed) so banned karts and fabricated kartIds
 *     fail closed automatically.
 *   - Executes user `sampler.mjs` inside a dedicated child OS process
 *     (`verify-sampler-worker.mjs`) with stripped `env`, isolated empty `cwd`,
 *     and narrow 4-primitive read-only geometry IPC.
 *   - Fails closed on `sampler.wasm` (`WASM_SAMPLER_RUNTIME_REQUIRED`) unless
 *     `--static-only` is explicitly requested (labeled `PASS (STATIC-ONLY)`).
 *   - Fails closed on ONNX ops unsupported by the pure-JS runner
 *     (`LIVE_INFERENCE_UNVERIFIED`) unless local Python `onnxruntime` succeeds or
 *     `--allow-static-model-fallback` is explicitly requested (never fakes PASS metrics).
 *   - Supports `--pack <byoa-dir>` and `--track <trackId>` to load genuine BYOA
 *     kart physics & track geometry into `rekart_phys.wasm`.
 *
 * Zero external npm dependencies.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  ARENA_CONTROL_BITS,
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
  createArenaEngine,
  resolveArenaLeaderboardId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import * as trackCodec from "../../WebClient/public/engine/rekart-phys-track.js";
import { unzipSync, zipSync } from "../../WebClient/public/vendor/fflate.js";

import {
  loadDefaultBlacklist,
  loadDefaultOfficialHashes,
} from "../byoa/official-hashes.mjs";
import {
  ARENA_LIMITS,
  normalizeRelPath,
  scanSubmissionEntries,
  validateManifest,
} from "./submission-spec.mjs";
import { auditOnnxModel, createSimpleOnnxRunner } from "./onnx-static-audit.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WEBCLIENT_ROOT = path.join(REPO_ROOT, "WebClient");
const DEFAULT_WASM_PATH = path.join(WEBCLIENT_ROOT, "public", "assets", "rekart_phys.wasm");
const DEFAULT_DEMO_KART_PATH = path.join(
  WEBCLIENT_ROOT,
  "public",
  "assets",
  "demo-pack",
  "karts",
  "demo_kart.json"
);
const SAMPLER_WORKER_PATH = path.join(__dirname, "verify-sampler-worker.mjs");
const MAX_IPC_FRAME_BYTES = 16 * 1024 * 1024;
const ALLOWED_WORKER_QUERIES = new Set([
  "queryRaysBatch",
  "queryHeightfieldBatch",
  "queryCourseNearest",
  "getStaticGeometry",
]);

// ---------------------------------------------------------------------------
// Synthetic Verification Track Builder (Straight + Sweeping Turn + Corridor Walls)
// ---------------------------------------------------------------------------

function wrapKtkz(rawBuf) {
  const compressed = zlib.deflateRawSync(rawBuf);
  const container = Buffer.alloc(8 + compressed.length);
  container.write("KTKZ", 0, "ascii");
  container.writeUInt32LE(rawBuf.length, 4);
  compressed.copy(container, 8);
  return new Uint8Array(container);
}

/**
 * Build a deterministic synthetic Arena track whose raw vertices lie strictly
 * within [0, 2000)^2, centered around (300, 500) -> world [-300..+300, -500..+500].
 * Includes a flat road floor at Z=0 and corridor walls along a straight + sweeping
 * right turn so ray, heightfield, and course-nearest queries all return rich geometry.
 */
export function buildSyntheticArenaTrack() {
  const minX = 0;
  const maxX = 600;
  const minY = 0;
  const maxY = 1000;
  const cx = (minX + maxX) * 0.5; // 300
  const cy = (minY + maxY) * 0.5; // 500

  const routePoints = [
    [0, 150, 0],
    [0, 60, 0],
    [0, -20, 0],
    [16, -85, 0],
    [54, -140, 0],
    [110, -180, 0],
    [180, -200, 0],
  ];

  const vertices = [
    [minX, minY, 0, 0, 0],
    [maxX, minY, 0, 1, 0],
    [maxX, maxY, 0, 1, 1],
    [minX, maxY, 0, 0, 1],
  ];
  const indices = [0, 1, 2, 0, 2, 3];

  const halfWidth = 18.0;
  const wallHeight = 6.0;
  for (let i = 0; i + 1 < routePoints.length; i += 1) {
    const p0 = routePoints[i];
    const p1 = routePoints[i + 1];
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy) || 1;
    const rx = -dy / len;
    const ry = dx / len;

    for (const side of [-1, 1]) {
      const ax = p0[0] + rx * halfWidth * side + cx;
      const ay = p0[1] + ry * halfWidth * side + cy;
      const bx = p1[0] + rx * halfWidth * side + cx;
      const by = p1[1] + ry * halfWidth * side + cy;
      const base = vertices.length;
      vertices.push([ax, ay, 0, 0, 0]);
      vertices.push([bx, by, 0, 1, 0]);
      vertices.push([bx, by, wallHeight, 1, 1]);
      vertices.push([ax, ay, wallHeight, 0, 1]);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }
  }

  const triCount = indices.length / 3;
  const bytes = 44 + 204 + vertices.length * 20 + indices.length * 4;
  const raw = Buffer.alloc(bytes);
  raw.write("KTRK", 0, "ascii");
  raw.writeUInt32LE(2, 4);
  raw.writeUInt32LE(1, 8);
  raw.writeUInt32LE(vertices.length, 12);
  raw.writeUInt32LE(triCount, 16);

  const bMin = [minX, minY, 0];
  const bMax = [maxX, maxY, wallHeight];
  for (let axis = 0; axis < 3; axis += 1) {
    raw.writeFloatLE(bMin[axis], 20 + axis * 4);
    raw.writeFloatLE(bMax[axis], 32 + axis * 4);
  }

  let offset = 44;
  raw.write("ARENA_VERIFY_TRACK_0", offset, 48, "ascii");
  raw.write("arena_verify_road", offset + 96, 96, "ascii");
  raw.writeUInt32LE(1, offset + 192);
  raw.writeUInt32LE(vertices.length, offset + 196);
  raw.writeUInt32LE(indices.length, offset + 200);
  offset += 204;

  for (const v of vertices) {
    for (let c = 0; c < 5; c += 1) {
      raw.writeFloatLE(v[c], offset);
      offset += 4;
    }
  }
  for (const idx of indices) {
    raw.writeUInt32LE(idx, offset);
    offset += 4;
  }

  const entry = {
    id: "arena_verify_track",
    ktkz: "tracks/arena_verify_track.ktkz",
    textures: null,
    archive: null,
    meshCount: 1,
    vertexCount: vertices.length,
    triangleCount: triCount,
    collidableMeshCount: 1,
    bounds: { min: bMin, max: bMax },
    cMin: bMin,
    cMax: bMax,
    cGroundZ: 0,
    mirrorX: false,
  };

  const sidecarBytes = trackCodec.buildTrackSidecar({
    trackId: entry.id,
    entry,
    properties: null,
    meshProperties: [],
    railBlob: null,
    playable: true,
    isDefault: true,
  }).bytes;

  const startPose = {
    position: [0, 120, 0.25],
    orientation: [1, 0, 0, 0],
    velocity: [0, 0, 0],
    right: [1, 0, 0],
    up: [0, 0, 1],
    forward: [0, -1, 0],
    bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  };

  const staticGeometry = {
    id: "arena_verify_track",
    laps: 2,
    coordSystem: "z-up",
    corridorHalfWidth: halfWidth,
    routeSections: [
      {
        id: 0,
        points: routePoints,
        next: [],
        prev: [],
        surfaceTag: "normal",
      },
    ],
    startPose,
  };

  return {
    ktkzBytes: wrapKtkz(raw),
    sidecarBytes,
    startPose,
    staticGeometry,
    laps: 2,
    trackId: "arena_verify_track",
  };
}

let cachedDefaultAssets = null;
function loadDefaultEngineAssets() {
  if (cachedDefaultAssets) return cachedDefaultAssets;
  if (!fs.existsSync(DEFAULT_WASM_PATH)) {
    throw new Error(`Missing rekart_phys.wasm at ${DEFAULT_WASM_PATH}`);
  }
  if (!fs.existsSync(DEFAULT_DEMO_KART_PATH)) {
    throw new Error(`Missing demo_kart.json at ${DEFAULT_DEMO_KART_PATH}`);
  }
  const wasmBytes = fs.readFileSync(DEFAULT_WASM_PATH);
  const wasmSha = crypto.createHash("sha256").update(wasmBytes).digest("hex");
  const demoKart = JSON.parse(fs.readFileSync(DEFAULT_DEMO_KART_PATH, "utf8"));
  const synthTrack = buildSyntheticArenaTrack();
  cachedDefaultAssets = { wasmBytes, wasmSha, demoKart, synthTrack };
  return cachedDefaultAssets;
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function resolveSafePackFile(packDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const root = path.resolve(packDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected in BYOA pack: ${relPath}`);
  }
  return full;
}

function rawPointToWorld(pt, transform) {
  const dx = Number(pt[0]) - transform.centerX;
  const wx = transform.mirrorX ? -dx : dx;
  const wy = Number(pt[1]) - transform.centerY;
  const wz = Number(pt[2]) - transform.groundZ;
  return [wx, wy, wz];
}

function extractRouteSectionsFromGraph(graphJson, transform) {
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
    Boolean(el && typeof el.name === "string" && (el.name === "warpnext" || el.name.startsWith("warpnext:")));

  const startIdx =
    Number.isInteger(graphJson.startElementId) && graphJson.startElementId >= 0 && graphJson.startElementId < elements.length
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
      if (nxt && (el.roadIndex ?? 0) !== (nxt.roadIndex ?? 0) && Array.isArray(nxt.path) && nxt.path.length > 0) {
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
    const pathPts = trimmedPaths.has(id) ? trimmedPaths.get(id) : (el && Array.isArray(el.path) ? el.path : null);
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
    if (closeDist > 0.5 && closeDist <= 80.0) {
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

function loadByoaPackSelection({ packDir, trackId = null, kartId = "demo_kart" }) {
  const resolvedPack = path.resolve(packDir);
  if (!fs.existsSync(resolvedPack) || !fs.statSync(resolvedPack).isDirectory()) {
    throw new Error(`BYOA pack directory does not exist: ${resolvedPack}`);
  }

  let loadedKart = null;
  let loadedKartFromPack = false;
  if (kartId) {
    if (!/^[A-Za-z0-9_.-]+$/.test(kartId)) {
      throw new Error(`Invalid kartId for BYOA pack lookup: "${kartId}"`);
    }
    const kartFile = resolveSafePackFile(resolvedPack, `karts/${kartId}.json`);
    if (fs.existsSync(kartFile)) {
      loadedKart = JSON.parse(fs.readFileSync(kartFile, "utf8"));
      loadedKartFromPack = true;
    } else if (kartId !== "demo_kart") {
      throw new Error(`Kart "${kartId}" not found at ${kartFile} inside BYOA pack`);
    }
  }

  let loadedTrack = null;
  const tracksDoc = readJsonIfExists(path.join(resolvedPack, "tracks.json"));
  if (tracksDoc && tracksDoc.tracks) {
    const selectedId = trackId || tracksDoc.default || Object.keys(tracksDoc.tracks)[0];
    const rawEntry = selectedId ? tracksDoc.tracks[selectedId] : null;
    if (trackId && !rawEntry) {
      throw new Error(`Track "${trackId}" not found in ${path.join(resolvedPack, "tracks.json")}`);
    }
    if (rawEntry && typeof rawEntry.ktkz === "string" && rawEntry.ktkz.length > 0 && !rawEntry.procedural) {
      const ktkzPath = resolveSafePackFile(resolvedPack, rawEntry.ktkz);
      if (!fs.existsSync(ktkzPath)) {
        throw new Error(`Track "${selectedId}" missing geometry file: ${ktkzPath}`);
      }
      const ktkzBytes = new Uint8Array(fs.readFileSync(ktkzPath));
      const trackStartDoc = readJsonIfExists(path.join(resolvedPack, "track-start.json"));
      const trackPropsDoc = readJsonIfExists(path.join(resolvedPack, "track-properties.json"));
      const trackSurfacesDoc = readJsonIfExists(path.join(resolvedPack, "track-surfaces.json"));
      const railPolylineDoc = readJsonIfExists(path.join(resolvedPack, "rail-polyline.json"));
      const graphJson = readJsonIfExists(resolveSafePackFile(resolvedPack, `tracks/graph_${selectedId}.json`));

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
        cMin: rawEntry.cMin,
        cMax: rawEntry.cMax,
        cGroundZ: rawEntry.cGroundZ,
        mirrorX: Boolean(rawEntry.mirrorX),
        legacyCourse: rawEntry.legacyCourse !== false,
      };

      const transform = trackCodec.trackSceneTransform(entry);
      const propsRec = trackPropsDoc && trackPropsDoc.tracks ? trackPropsDoc.tracks[selectedId] || null : null;
      const surfRec = trackSurfacesDoc && trackSurfacesDoc.tracks ? trackSurfacesDoc.tracks[selectedId] || null : null;
      const railGraph =
        railPolylineDoc && railPolylineDoc.elementGraphs ? railPolylineDoc.elementGraphs[selectedId] || null : null;
      const railBlob = railPolylineDoc
        ? trackCodec.buildTrackRailBlob({
            trackId: selectedId,
            railDoc: railPolylineDoc,
            transform,
            graph: railGraph,
          })
        : null;

      const sidecarBytes = trackCodec.buildTrackSidecar({
        trackId: selectedId,
        entry,
        properties: propsRec
          ? { ...propsRec, lapSource: propsRec.lapSource || "authored" }
          : null,
        meshProperties: surfRec && Array.isArray(surfRec.meshes) ? surfRec.meshes : [],
        railBlob,
        playable: true,
        isDefault: selectedId === tracksDoc.default,
      }).bytes;

      const startRec = trackStartDoc && trackStartDoc.tracks ? trackStartDoc.tracks[selectedId] || null : null;
      const rgt = Array.isArray(startRec && startRec.right) ? startRec.right : [1, 0, 0];
      const fwd = Array.isArray(startRec && startRec.forward) ? startRec.forward : [0, 1, 0];
      const up = Array.isArray(startRec && startRec.up) ? startRec.up : [0, 0, 1];
      const startPose = {
        position: Array.isArray(startRec && startRec.position) ? startRec.position : [0, 0, 0.5],
        orientation: Array.isArray(startRec && startRec.orientation) ? startRec.orientation : [1, 0, 0, 0],
        velocity: [0, 0, 0],
        right: rgt,
        up,
        forward: fwd,
        bodyToWorld: [rgt[0], -fwd[0], up[0], rgt[1], -fwd[1], up[1], rgt[2], -fwd[2], up[2]],
      };

      const routeSections = extractRouteSectionsFromGraph(graphJson, transform);
      const laps = propsRec && Number.isInteger(propsRec.lapCount) ? propsRec.lapCount : rawEntry.laps || 2;
      const staticGeometry = {
        id: selectedId,
        laps,
        coordSystem: "z-up",
        routeSections,
        startPose,
      };
      loadedTrack = {
        trackId: selectedId,
        ktkzBytes,
        sidecarBytes,
        startPose,
        staticGeometry,
        laps,
        transform,
        fromByoaPack: true,
      };
    }
  }

  return { loadedKart, loadedKartFromPack, loadedTrack };
}

export async function createLiveArenaTestEngine({
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  kartId = "demo_kart",
  packDir = null,
  trackId = null,
  kartsimPath = null,
} = {}) {
  const assets = loadDefaultEngineAssets();
  let kartSpec = assets.demoKart;
  let kartFromPack = false;
  let trackBundle = assets.synthTrack;
  let trackFromPack = false;

  if (packDir) {
    const sel = loadByoaPackSelection({ packDir, trackId, kartId });
    if (sel.loadedKart) {
      kartSpec = sel.loadedKart;
      kartFromPack = sel.loadedKartFromPack;
    }
    if (sel.loadedTrack) {
      trackBundle = sel.loadedTrack;
      trackFromPack = true;
    }
  }

  const kartGeom =
    kartSpec.geometry && Number.isFinite(kartSpec.geometry.halfWidth) && Number.isFinite(kartSpec.geometry.halfLength)
      ? { halfWidth: kartSpec.geometry.halfWidth, halfLength: kartSpec.geometry.halfLength }
      : { halfWidth: 0.754264, halfLength: 1.095991 };

  if (engineId === ARENA_ENGINE_IDS.SECONDARY) {
    const engine = await createArenaEngine({
      engineId: ARENA_ENGINE_IDS.SECONDARY,
      kartsimPath: kartsimPath || undefined,
    });
    await engine.init();
    await engine.loadTrack({
      id: trackBundle.staticGeometry.id,
      laps: trackBundle.laps || 2,
      vertices: [0, 0, 0, 200, 0, 0, 200, 400, 0],
      indices: [0, 1, 2],
      surfaceTags: ["normal"],
      routeSections: trackBundle.staticGeometry.routeSections,
      startPose: trackBundle.startPose,
    });
    await engine.loadKart({ id: kartId, ...kartSpec });
    return {
      engine,
      staticGeometry: trackBundle.staticGeometry,
      startPose: trackBundle.startPose,
      transform: trackBundle.transform || null,
      trackId: trackBundle.trackId,
      kartId,
      kartFromPack,
      trackFromPack,
    };
  }

  const engine = await createArenaEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: assets.wasmSha,
    staticGeometry: trackBundle.staticGeometry,
    backendContext: {
      purpose: "product",
      wasmBytes: assets.wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: assets.wasmSha },
      kart: {
        id: kartId,
        core: kartSpec.core,
        runtime: kartSpec.runtime,
        geometry: kartGeom,
      },
      track: {
        id: trackBundle.trackId,
        ktkzBytes: trackBundle.ktkzBytes,
        sidecarBytes: trackBundle.sidecarBytes,
        startPose: trackBundle.startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
      ground: { enabled: true },
      race: { laps: trackBundle.laps || 2 },
    },
  });
  await engine.init();
  return {
    engine,
    staticGeometry: trackBundle.staticGeometry,
    startPose: trackBundle.startPose,
    transform: trackBundle.transform || null,
    trackId: trackBundle.trackId,
    kartId,
    kartFromPack,
    trackFromPack,
  };
}

// ---------------------------------------------------------------------------
// Directory & ZIP Loader / Packer
// ---------------------------------------------------------------------------

function walkDirectoryFiles(rootDir) {
  const entries = new Map();
  function walk(dir) {
    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.isSymbolicLink()) {
        throw new Error(`Symbolic link forbidden in submission directory: ${path.join(dir, d.name)}`);
      }
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        walk(full);
      } else if (d.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join("/");
        entries.set(rel, new Uint8Array(fs.readFileSync(full)));
      }
    }
  }
  walk(rootDir);
  return entries;
}

function loadSubmissionEntries(targetPath) {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Submission path does not exist: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (st.isDirectory()) {
    return {
      sourceKind: "directory",
      resolvedPath: resolved,
      archiveBytes: 0,
      entries: walkDirectoryFiles(resolved),
    };
  }

  const rawBuf = fs.readFileSync(resolved);
  const archiveBytes = rawBuf.byteLength;
  const isZipMagic =
    rawBuf.length >= 4 &&
    rawBuf[0] === 0x50 &&
    rawBuf[1] === 0x4b &&
    rawBuf[2] === 0x03 &&
    rawBuf[3] === 0x04;
  if (!isZipMagic && !resolved.toLowerCase().endsWith(".zip")) {
    throw new Error(`Target file is neither a directory nor a .zip archive: ${resolved}`);
  }

  if (archiveBytes > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    return {
      sourceKind: "zip",
      resolvedPath: resolved,
      archiveBytes,
      entries: new Map(),
      oversizedArchiveOnly: true,
    };
  }

  const rawUnzipped = unzipSync(new Uint8Array(rawBuf));
  const entries = new Map();
  for (const [k, v] of Object.entries(rawUnzipped)) {
    if (k.endsWith("/")) continue;
    entries.set(k, v instanceof Uint8Array ? v : new Uint8Array(v));
  }

  if (!entries.has("manifest.json")) {
    const keys = [...entries.keys()];
    if (keys.length > 0 && keys.every((k) => k.includes("/"))) {
      const firstSeg = keys[0].split("/")[0];
      const prefix = `${firstSeg}/`;
      if (keys.every((k) => k.startsWith(prefix)) && entries.has(`${prefix}manifest.json`)) {
        const unwrapped = new Map();
        for (const [k, v] of entries.entries()) {
          unwrapped.set(k.slice(prefix.length), v);
        }
        return { sourceKind: "zip", resolvedPath: resolved, archiveBytes, entries: unwrapped };
      }
    }
  }

  return { sourceKind: "zip", resolvedPath: resolved, archiveBytes, entries };
}

export function packSubmissionZip(dirPath, outZipPath) {
  const resolvedDir = path.resolve(dirPath);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`--pack-zip expects an existing directory: ${resolvedDir}`);
  }
  const entries = walkDirectoryFiles(resolvedDir);
  const zipInput = {};
  let totalUncompressed = 0;
  for (const [rel, bytes] of entries.entries()) {
    const norm = normalizeRelPath(rel);
    if (!norm.ok) throw new Error(norm.message);
    if (path.posix.basename(norm.path) === ".DS_Store") continue;
    zipInput[norm.path] = bytes;
    totalUncompressed += bytes.byteLength;
  }
  const zipped = zipSync(zipInput, { level: 6 });
  const resolvedOut = path.resolve(outZipPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, zipped);
  const sha256 = crypto.createHash("sha256").update(zipped).digest("hex");
  return {
    outPath: resolvedOut,
    fileCount: Object.keys(zipInput).length,
    totalUncompressedBytes: totalUncompressed,
    zipBytes: zipped.byteLength,
    sha256,
  };
}

// ---------------------------------------------------------------------------
// Process-Isolated Sampler Worker Host (Child Process + fd3/fd4 Read-Only IPC)
// ---------------------------------------------------------------------------

function packRayHits(hits) {
  if (!Array.isArray(hits)) return [];
  const out = new Array(hits.length);
  for (let i = 0; i < hits.length; i += 1) {
    const h = hits[i];
    if (!h || !h.hit) {
      out[i] = [0];
    } else {
      const n = Array.isArray(h.normal) ? h.normal : null;
      const p = Array.isArray(h.point) ? h.point : null;
      out[i] = [
        1,
        Number.isFinite(h.distance) ? h.distance : null,
        n ? n[0] : null,
        n ? n[1] : null,
        n ? n[2] : null,
        p ? p[0] : null,
        p ? p[1] : null,
        p ? p[2] : null,
      ];
    }
  }
  return out;
}

function packHeightfieldHits(hits) {
  if (!Array.isArray(hits)) return [];
  const out = new Array(hits.length);
  for (let i = 0; i < hits.length; i += 1) {
    const h = hits[i];
    if (!h || !h.hit) {
      out[i] = [0];
    } else {
      const n = Array.isArray(h.normal) ? h.normal : null;
      const p = Array.isArray(h.point) ? h.point : null;
      out[i] = [
        1,
        Number.isFinite(h.z) ? h.z : null,
        Number.isFinite(h.distance) ? h.distance : null,
        n ? n[0] : null,
        n ? n[1] : null,
        n ? n[2] : null,
        p ? p[0] : null,
        p ? p[1] : null,
        p ? p[2] : null,
      ];
    }
  }
  return out;
}

function writeLengthPrefixedFrame(stream, obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(payload.length, 0);
  stream.write(Buffer.concat([hdr, payload]));
}

function createIsolatedSamplerClient({ samplerPath, cwd, queries, runTag }) {
  const child = spawn(process.execPath, [SAMPLER_WORKER_PATH], {
    cwd,
    env: {}, // Stripped environment variables
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });

  let closed = false;
  let pendingResolve = null;
  let pendingReject = null;
  let pendingTimer = null;
  let stderrTail = "";
  const childClosePromise = new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    child.once("close", finish);
    child.once("exit", () => {
      const t = setTimeout(finish, 25);
      if (typeof t.unref === "function") t.unref();
    });
    if (child.exitCode !== null || child.signalCode !== null) finish();
  });

  // Ignore broken-pipe stream errors during forced shutdown.
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  if (child.stdio[3]) child.stdio[3].on("error", () => {});
  if (child.stdio[4]) child.stdio[4].on("error", () => {});

  const clearPending = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pendingResolve = null;
    pendingReject = null;
  };

  const failPending = (err) => {
    if (pendingReject) {
      const rej = pendingReject;
      clearPending();
      rej(err);
    }
  };

  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  // Control responses from worker stdout (fd 1)
  let ctrlRx = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    ctrlRx = ctrlRx.length === 0 ? chunk : Buffer.concat([ctrlRx, chunk]);
    while (ctrlRx.length >= 4) {
      const len = ctrlRx.readUInt32BE(0);
      if (len === 0 || len > MAX_IPC_FRAME_BYTES) {
        failPending(new Error(`Sampler worker sent invalid control frame length ${len}`));
        dispose();
        return;
      }
      if (ctrlRx.length < 4 + len) break;
      const body = ctrlRx.subarray(4, 4 + len);
      ctrlRx = ctrlRx.subarray(4 + len);
      let msg;
      try {
        msg = JSON.parse(body.toString("utf8"));
      } catch (err) {
        failPending(new Error(`Sampler worker sent malformed JSON: ${err.message}`));
        dispose();
        return;
      }
      if (pendingResolve) {
        const res = pendingResolve;
        clearPending();
        res(msg);
      }
    }
  });

  // Synchronous read-only geometry query server on fd 3 -> fd 4 (JSON tag 1 + binary fast-paths 2/3/4)
  let queryRx = Buffer.alloc(0);
  let stepQueryComputeMs = 0;
  child.stdio[3].on("data", (chunk) => {
    queryRx = queryRx.length === 0 ? chunk : Buffer.concat([queryRx, chunk]);
    while (queryRx.length >= 4) {
      const len = queryRx.readUInt32BE(0);
      if (len === 0 || len > MAX_IPC_FRAME_BYTES) {
        dispose();
        return;
      }
      if (queryRx.length < 4 + len) break;
      const body = queryRx.subarray(4, 4 + len);
      queryRx = queryRx.subarray(4 + len);
      const tag = body[0];

      if (tag === 2) {
        // Binary queryHeightfieldBatch (Float32 compact wire < 8.5 KB for 256 pts -> single atomic pipe write)
        try {
          const n = body.readUInt32LE(1);
          const zRefOffset = body.readFloatLE(5);
          const maxDrop = body.readFloatLE(9);
          const flags = body.readInt32LE(13);
          const pts = new Array(n);
          let off = 17;
          for (let i = 0; i < n; i += 1) {
            pts[i] = [body.readFloatLE(off), body.readFloatLE(off + 4), body.readFloatLE(off + 8)];
            off += 12;
          }
          const tq0 = performance.now();
          const hits = queries.queryHeightfieldBatch(pts, { zRefOffset, maxDrop, flags });
          stepQueryComputeMs += performance.now() - tq0;
          let hitCount = 0;
          for (let i = 0; i < hits.length; i += 1) if (hits[i] && hits[i].hit) hitCount += 1;
          const respBodyLen = 1 + 4 + hits.length + hitCount * 32;
          const out = Buffer.allocUnsafe(4 + respBodyLen);
          out.writeUInt32BE(respBodyLen, 0);
          out[4] = 2;
          out.writeUInt32LE(hits.length, 5);
          let roff = 9;
          for (let i = 0; i < hits.length; i += 1) {
            const h = hits[i];
            if (!h || !h.hit) {
              out[roff++] = 0;
            } else {
              out[roff++] = 1;
              out.writeFloatLE(Number.isFinite(h.z) ? h.z : Number.NaN, roff);
              out.writeFloatLE(Number.isFinite(h.distance) ? h.distance : Number.NaN, roff + 4);
              const nr = Array.isArray(h.normal) ? h.normal : null;
              const pt = Array.isArray(h.point) ? h.point : null;
              out.writeFloatLE(nr ? nr[0] : Number.NaN, roff + 8);
              out.writeFloatLE(nr ? nr[1] : Number.NaN, roff + 12);
              out.writeFloatLE(nr ? nr[2] : Number.NaN, roff + 16);
              out.writeFloatLE(pt ? pt[0] : Number.NaN, roff + 20);
              out.writeFloatLE(pt ? pt[1] : Number.NaN, roff + 24);
              out.writeFloatLE(pt ? pt[2] : Number.NaN, roff + 28);
              roff += 32;
            }
          }
          child.stdio[4].write(out);
        } catch (err) {
          const errPayload = Buffer.from(JSON.stringify({ ok: false, error: err.message }), "utf8");
          const hdr = Buffer.allocUnsafe(5);
          hdr.writeUInt32BE(errPayload.length + 1, 0);
          hdr[4] = 0;
          child.stdio[4].write(Buffer.concat([hdr, errPayload]));
        }
        continue;
      }

      if (tag === 3) {
        // Binary queryRaysBatch (Float32 compact wire)
        try {
          const n = body.readUInt32LE(1);
          const flags = body.readInt32LE(5);
          const origins = new Array(n);
          const dirs = new Array(n);
          const maxDists = new Array(n);
          let off = 9;
          for (let i = 0; i < n; i += 1) {
            origins[i] = [body.readFloatLE(off), body.readFloatLE(off + 4), body.readFloatLE(off + 8)];
            dirs[i] = [body.readFloatLE(off + 12), body.readFloatLE(off + 16), body.readFloatLE(off + 20)];
            maxDists[i] = body.readFloatLE(off + 24);
            off += 28;
          }
          const tq0 = performance.now();
          const hits = queries.queryRaysBatch(origins, dirs, maxDists, flags);
          stepQueryComputeMs += performance.now() - tq0;
          let hitCount = 0;
          for (let i = 0; i < hits.length; i += 1) if (hits[i] && hits[i].hit) hitCount += 1;
          const respBodyLen = 1 + 4 + hits.length + hitCount * 28;
          const out = Buffer.allocUnsafe(4 + respBodyLen);
          out.writeUInt32BE(respBodyLen, 0);
          out[4] = 3;
          out.writeUInt32LE(hits.length, 5);
          let roff = 9;
          for (let i = 0; i < hits.length; i += 1) {
            const h = hits[i];
            if (!h || !h.hit) {
              out[roff++] = 0;
            } else {
              out[roff++] = 1;
              out.writeFloatLE(Number.isFinite(h.distance) ? h.distance : Number.NaN, roff);
              const nr = Array.isArray(h.normal) ? h.normal : null;
              const pt = Array.isArray(h.point) ? h.point : null;
              out.writeFloatLE(nr ? nr[0] : Number.NaN, roff + 4);
              out.writeFloatLE(nr ? nr[1] : Number.NaN, roff + 8);
              out.writeFloatLE(nr ? nr[2] : Number.NaN, roff + 12);
              out.writeFloatLE(pt ? pt[0] : Number.NaN, roff + 16);
              out.writeFloatLE(pt ? pt[1] : Number.NaN, roff + 20);
              out.writeFloatLE(pt ? pt[2] : Number.NaN, roff + 24);
              roff += 28;
            }
          }
          child.stdio[4].write(out);
        } catch (err) {
          const errPayload = Buffer.from(JSON.stringify({ ok: false, error: err.message }), "utf8");
          const hdr = Buffer.allocUnsafe(5);
          hdr.writeUInt32BE(errPayload.length + 1, 0);
          hdr[4] = 0;
          child.stdio[4].write(Buffer.concat([hdr, errPayload]));
        }
        continue;
      }

      if (tag === 4) {
        // Binary queryCourseNearest (tag=4, 12B float32 point in -> compact float64 struct out)
        try {
          const pt = [body.readFloatLE(1), body.readFloatLE(5), body.readFloatLE(9)];
          const tq0 = performance.now();
          const res = queries.queryCourseNearest(pt);
          stepQueryComputeMs += performance.now() - tq0;
          if (!res) {
            const out = Buffer.allocUnsafe(6);
            out.writeUInt32BE(2, 0);
            out[4] = 4;
            out[5] = 0;
            child.stdio[4].write(out);
          } else {
            const secIdBuf = Buffer.from(String(res.sectionId ?? ""), "utf8");
            const tagBuf = Buffer.from(String(res.surfaceTag ?? ""), "utf8");
            const respBodyLen = 74 + secIdBuf.length + tagBuf.length;
            const out = Buffer.allocUnsafe(4 + respBodyLen);
            out.writeUInt32BE(respBodyLen, 0);
            out[4] = 4;
            out[5] = 1;
            out.writeInt32LE(res.segmentIndex | 0, 6);
            out.writeDoubleLE(Number(res.segmentT) || 0, 10);
            out.writeDoubleLE(Number(res.distance) || 0, 18);
            out.writeDoubleLE(Number(res.point?.[0]) || 0, 26);
            out.writeDoubleLE(Number(res.point?.[1]) || 0, 34);
            out.writeDoubleLE(Number(res.point?.[2]) || 0, 42);
            out.writeDoubleLE(Number(res.tangent?.[0]) || 0, 50);
            out.writeDoubleLE(Number(res.tangent?.[1]) || 0, 58);
            out.writeDoubleLE(Number(res.tangent?.[2]) || 0, 66);
            out.writeUInt16LE(secIdBuf.length, 74);
            out.writeUInt16LE(tagBuf.length, 76);
            secIdBuf.copy(out, 78);
            tagBuf.copy(out, 78 + secIdBuf.length);
            child.stdio[4].write(out);
          }
        } catch (err) {
          const errPayload = Buffer.from(JSON.stringify({ ok: false, error: err.message }), "utf8");
          const hdr = Buffer.allocUnsafe(5);
          hdr.writeUInt32BE(errPayload.length + 1, 0);
          hdr[4] = 0;
          child.stdio[4].write(Buffer.concat([hdr, errPayload]));
        }
        continue;
      }

      let req;
      try {
        req = JSON.parse(body.subarray(1).toString("utf8"));
      } catch {
        writeLengthPrefixedFrame(child.stdio[4], { ok: false, error: "Malformed geometry RPC" });
        continue;
      }
      const method = req && typeof req.method === "string" ? req.method : "";
      if (!ALLOWED_WORKER_QUERIES.has(method)) {
        writeLengthPrefixedFrame(child.stdio[4], {
          ok: false,
          error: `Forbidden geometry RPC method "${method}"`,
        });
        continue;
      }
      try {
        const args = req.args || {};
        let result;
        const tq0 = performance.now();
        if (method === "queryRaysBatch") {
          result = packRayHits(queries.queryRaysBatch(args.origins, args.dirs, args.maxDist, args.flags || 0));
        } else if (method === "queryHeightfieldBatch") {
          result = packHeightfieldHits(queries.queryHeightfieldBatch(args.points, args.opts || {}));
        } else if (method === "queryCourseNearest") {
          result = queries.queryCourseNearest(args.point);
        } else if (method === "getStaticGeometry") {
          result = queries.getStaticGeometry();
        }
        stepQueryComputeMs += performance.now() - tq0;
        writeLengthPrefixedFrame(child.stdio[4], { ok: true, result });
      } catch (err) {
        writeLengthPrefixedFrame(child.stdio[4], { ok: false, error: err.message });
      }
    }
  });

  child.on("exit", (code, signal) => {
    closed = true;
    failPending(
      new Error(
        `Sampler worker exited unexpectedly (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail.trim()}` : ""}`
      )
    );
  });

  function sendAndWait(msg, timeoutMs) {
    if (closed) return Promise.reject(new Error("Sampler worker is closed"));
    return new Promise((resolve, reject) => {
      pendingResolve = resolve;
      pendingReject = reject;
      pendingTimer = setTimeout(() => {
        const err = new Error(`Sampler worker timed out after ${timeoutMs} ms`);
        err.code = "SAMPLER_WORKER_TIMEOUT";
        dispose();
        reject(err);
      }, timeoutMs);
      writeLengthPrefixedFrame(child.stdin, msg);
    });
  }

  function dispose() {
    clearPending();
    if (!closed) {
      closed = true;
      try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          writeLengthPrefixedFrame(child.stdin, { type: "shutdown" });
          child.stdin.end();
        }
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 80);
      if (typeof killTimer.unref === "function") killTimer.unref();
      childClosePromise.then(() => clearTimeout(killTimer));
    }
    return Promise.race([
      childClosePromise,
      new Promise((resolve) => {
        const cap = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 500);
        if (typeof cap.unref === "function") cap.unref();
      }),
    ]);
  }

  return {
    async init() {
      const resp = await sendAndWait({ type: "init", samplerPath, runTag }, 5000);
      if (resp.type !== "ready") {
        throw new Error(resp.message || "Failed to initialize sampler worker");
      }
    },
    async precompute(staticGeometry) {
      const t0 = performance.now();
      const resp = await sendAndWait(
        { type: "precompute", staticGeometry },
        ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS + 1000
      );
      const hostPreMs = performance.now() - t0;
      if (resp.type !== "precompute_done") {
        throw new Error(resp.message || "sampler.precompute() failed in isolated worker");
      }
      return {
        precomputeMs: Math.max(Number(resp.precomputeMs) || 0, hostPreMs),
        cacheBytes: Number(resp.cacheBytes) || 0,
      };
    },
    async sample(frame) {
      stepQueryComputeMs = 0;
      const t0 = performance.now();
      const resp = await sendAndWait({ type: "sample", frame }, 500);
      const hostSampleMs = performance.now() - t0;
      if (resp.type === "sample_invalid") {
        return {
          ok: false,
          code: "SAMPLER_INVALID_RETURN",
          message: resp.message,
          samplerMs: Math.max(Number(resp.workerSampleMs) || 0, hostSampleMs),
        };
      }
      if (resp.type !== "sample_done") {
        throw new Error(resp.message || "sampler.sample() failed in isolated worker");
      }
      const rawBuf = Buffer.from(resp.obsBase64, "base64");
      let obs;
      if (resp.dtype === "u8") {
        obs = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength).slice();
      } else {
        const copy = new Uint8Array(rawBuf.byteLength);
        copy.set(rawBuf);
        obs = new Float32Array(copy.buffer);
      }
      const pureComputeMs = Number.isFinite(resp.workerComputeMs)
        ? resp.workerComputeMs + stepQueryComputeMs
        : Number.isFinite(resp.workerSampleMs)
          ? resp.workerSampleMs
          : hostSampleMs;
      return {
        ok: true,
        obs,
        samplerMs: pureComputeMs,
        hostSampleMs,
      };
    },
    dispose,
  };
}

// ---------------------------------------------------------------------------
// Optional Local Python ONNX Runtime Bridge (when pure-JS runner lacks an op)
// ---------------------------------------------------------------------------

const PYTHON_ORT_BRIDGE_SCRIPT = `
import base64, json, sys, time
try:
    import numpy as np
    import onnxruntime as ort
except Exception as exc:
    sys.stdout.write(json.dumps({"ready": False, "error": str(exc)}) + "\\n")
    sys.stdout.flush()
    sys.exit(0)

model_path = sys.argv[1]
try:
    so = ort.SessionOptions()
    so.intra_op_num_threads = 1
    so.inter_op_num_threads = 1
    sess = ort.InferenceSession(model_path, sess_options=so, providers=["CPUExecutionProvider"])
    inps = sess.get_inputs()
    outs = sess.get_outputs()
    sys.stdout.write(json.dumps({
        "ready": True,
        "inputs": [{"name": i.name, "shape": [int(d) if isinstance(d, int) else 1 for d in i.shape]} for i in inps],
        "outputs": [{"name": o.name, "shape": [int(d) if isinstance(d, int) else 1 for d in o.shape]} for o in outs],
    }) + "\\n")
    sys.stdout.flush()
except Exception as exc:
    sys.stdout.write(json.dumps({"ready": False, "error": str(exc)}) + "\\n")
    sys.stdout.flush()
    sys.exit(0)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    if req.get("cmd") == "close":
        break
    obs_bytes = base64.b64decode(req["obsBase64"])
    obs_arr = np.frombuffer(obs_bytes, dtype=np.float32).reshape(inps[0].shape)
    feed = {inps[0].name: obs_arr}
    if len(inps) > 1:
        if req.get("hBase64"):
            h_bytes = base64.b64decode(req["hBase64"])
            feed[inps[1].name] = np.frombuffer(h_bytes, dtype=np.float32).reshape(inps[1].shape)
        else:
            feed[inps[1].name] = np.zeros(inps[1].shape, dtype=np.float32)
    t0 = time.perf_counter()
    res = sess.run(None, feed)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    logits = np.asarray(res[0], dtype=np.float32).reshape(-1)
    h_out = np.asarray(res[1], dtype=np.float32).reshape(-1) if len(res) > 1 else None
    sys.stdout.write(json.dumps({
        "ok": True,
        "logitsBase64": base64.b64encode(logits.tobytes()).decode("ascii"),
        "hBase64": base64.b64encode(h_out.tobytes()).decode("ascii") if h_out is not None else None,
        "elapsedMs": elapsed_ms,
    }) + "\\n")
    sys.stdout.flush()
`;

async function tryCreatePythonOrtRunner(modelPath) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };

    const child = spawn("python3", ["-u", "-c", PYTHON_ORT_BRIDGE_SCRIPT, modelPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let lineBuf = "";
    let pendingLineResolve = null;

    const handleLine = (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        if (!settled) {
          child.kill("SIGKILL");
          finish({ available: false, reason: "Invalid python onnxruntime banner" });
        }
        return;
      }
      if (!settled) {
        if (!msg.ready) {
          child.kill("SIGKILL");
          finish({ available: false, reason: msg.error || "onnxruntime unavailable" });
          return;
        }
        finish({
          available: true,
          runnerMode: "python-onnxruntime",
          async run(obsTypedArray, hiddenStateArray = null) {
            const obsF32 =
              obsTypedArray instanceof Float32Array ? obsTypedArray : Float32Array.from(obsTypedArray);
            const obsBuf = Buffer.from(obsF32.buffer, obsF32.byteOffset, obsF32.byteLength);
            const hBuf =
              hiddenStateArray instanceof Float32Array
                ? Buffer.from(hiddenStateArray.buffer, hiddenStateArray.byteOffset, hiddenStateArray.byteLength)
                : null;
            const resp = await new Promise((res, rej) => {
              pendingLineResolve = res;
              child.stdin.write(
                JSON.stringify({
                  cmd: "run",
                  obsBase64: obsBuf.toString("base64"),
                  hBase64: hBuf ? hBuf.toString("base64") : null,
                }) + "\n",
                (err) => {
                  if (err) rej(err);
                }
              );
            });
            const lBuf = Buffer.from(resp.logitsBase64, "base64");
            const lCopy = new Uint8Array(lBuf.byteLength);
            lCopy.set(lBuf);
            const logits = new Float32Array(lCopy.buffer);
            let hiddenState = null;
            if (resp.hBase64) {
              const hb = Buffer.from(resp.hBase64, "base64");
              const hCopy = new Uint8Array(hb.byteLength);
              hCopy.set(hb);
              hiddenState = new Float32Array(hCopy.buffer);
            }
            return { logits, hiddenState, elapsedMs: Number(resp.elapsedMs) || 0 };
          },
          async dispose() {
            const closePromise = new Promise((resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) {
                resolve();
                return;
              }
              child.once("close", resolve);
              const t = setTimeout(resolve, 300);
              if (typeof t.unref === "function") t.unref();
            });
            try {
              child.stdin.write(JSON.stringify({ cmd: "close" }) + "\n");
            } catch {
              // ignore
            }
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            await closePromise;
          },
        });
        return;
      }
      if (pendingLineResolve) {
        const cb = pendingLineResolve;
        pendingLineResolve = null;
        cb(msg);
      }
    };

    child.stdout.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8");
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.on("error", (err) => {
      finish({ available: false, reason: err.message });
    });

    child.on("exit", () => {
      finish({ available: false, reason: "python3 onnxruntime exited before ready" });
    });

    setTimeout(() => {
      if (!settled) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({ available: false, reason: "python3 onnxruntime startup timeout" });
      }
    }, 3000);
  });
}

// ---------------------------------------------------------------------------
// Live Rollout & Determinism Benchmark Helpers
// ---------------------------------------------------------------------------

function percentile(values, p) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

function logitsToActionMask7Bit(logits) {
  let mask = 0;
  const n = Math.min(7, logits.length);
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(logits[i]) && logits[i] > 0) {
      mask |= 1 << i;
    }
  }
  return mask & ARENA_CONTROL_BITS.MASK;
}

function hashTypedArray(arr) {
  const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  return crypto.createHash("sha256").update(view).digest("hex");
}

function validateObsValues(obs) {
  if (obs instanceof Float32Array) {
    for (let i = 0; i < obs.length; i += 1) {
      if (!Number.isFinite(obs[i])) {
        return `obs[${i}] is non-finite (${obs[i]})`;
      }
    }
  }
  return null;
}

function buildReadOnlyQueries(engine, staticGeometry) {
  return Object.freeze({
    queryRaysBatch: (origins, dirs, maxDist, flags = 0) =>
      engine.queryRaysBatch(origins, dirs, maxDist, flags),
    queryHeightfieldBatch: (points, opts) => engine.queryHeightfieldBatch(points, opts),
    queryCourseNearest: (point) => engine.queryCourseNearest(point),
    getStaticGeometry: () => staticGeometry,
  });
}

async function validateWasmSamplerBinary(wasmBytes) {
  if (
    wasmBytes.byteLength < 8 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
  ) {
    return { ok: false, code: "INVALID_SAMPLER_WASM", message: "sampler.wasm missing valid WASM magic header" };
  }
  const mod = await WebAssembly.compile(wasmBytes);
  const exportsList = WebAssembly.Module.exports(mod).map((e) => e.name);
  const hasPrecompute = exportsList.includes("precompute") || exportsList.includes("arena_precompute");
  const hasSample = exportsList.includes("sample") || exportsList.includes("arena_sample");
  if (!hasPrecompute || !hasSample) {
    return {
      ok: false,
      code: "MISSING_SAMPLER_WASM_EXPORTS",
      message: `sampler.wasm must export precompute & sample (found: ${exportsList.join(", ")})`,
    };
  }
  return { ok: true, exportsList };
}

function framesEqualExact(a, b) {
  if (a.timeMs !== b.timeMs) return `timeMs ${a.timeMs} !== ${b.timeMs}`;
  if (!Object.is(a.speedKmh, b.speedKmh)) return `speedKmh ${a.speedKmh} !== ${b.speedKmh}`;
  if (!Object.is(a.forwardSpeed, b.forwardSpeed)) return `forwardSpeed ${a.forwardSpeed} !== ${b.forwardSpeed}`;
  if (!Object.is(a.lateralSpeed, b.lateralSpeed)) return `lateralSpeed ${a.lateralSpeed} !== ${b.lateralSpeed}`;
  for (let i = 0; i < 3; i += 1) {
    if (!Object.is(a.position[i], b.position[i])) return `position[${i}] ${a.position[i]} !== ${b.position[i]}`;
    if (!Object.is(a.velocity[i], b.velocity[i])) return `velocity[${i}] ${a.velocity[i]} !== ${b.velocity[i]}`;
  }
  for (let i = 0; i < 4; i += 1) {
    if (!Object.is(a.orientation[i], b.orientation[i])) {
      return `orientation[${i}] ${a.orientation[i]} !== ${b.orientation[i]}`;
    }
  }
  return null;
}

function safeRmDirSync(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (err) {
    if (err && (err.code === "EBUSY" || err.code === "EPERM" || err.code === "ENOTEMPTY")) {
      return;
    }
    throw err;
  }
}

function mergeBlacklists(defaultBl, customBl) {
  if (!defaultBl) return customBl || null;
  if (!customBl) return defaultBl;
  const mergedIds = [];
  const pushFrom = (src) => {
    if (!src) return;
    if (Array.isArray(src)) {
      mergedIds.push(...src);
    } else if (src instanceof Set) {
      mergedIds.push(...src);
    } else if (typeof src === "object") {
      const arr =
        src.bannedIds || src.bannedKartIds || src.banned_kart_ids || src.blacklist || src.karts || [];
      if (Array.isArray(arr)) mergedIds.push(...arr);
    }
  };
  pushFrom(defaultBl);
  pushFrom(customBl);
  const rules = [
    ...(Array.isArray(defaultBl.rules) ? defaultBl.rules : []),
    ...(Array.isArray(customBl.rules) ? customBl.rules : []),
  ];
  return { bannedIds: mergedIds, rules };
}

// ---------------------------------------------------------------------------
// Main Verification Entrypoint
// ---------------------------------------------------------------------------

export async function verifySubmission(targetPath, opts = {}) {
  const steps = Math.max(1, Math.trunc(Number(opts.steps) || 64));
  const noDefaultByoa = Boolean(opts.noDefaultByoa);
  const staticOnly = Boolean(opts.staticOnly);
  const allowStaticModelFallback = Boolean(opts.allowStaticModelFallback);
  const disablePythonOrt = Boolean(opts.disablePythonOrt);
  // Strict official latency caps are ALWAYS enforced by default. Only shared multi-tenant
  // CI runners may opt in via explicit option or REKART_ARENA_CI_TIMING_TOLERANCE=1.
  const ciTimingTolerance =
    opts.ciTimingTolerance !== undefined
      ? Boolean(opts.ciTimingTolerance)
      : process.env.REKART_ARENA_CI_TIMING_TOLERANCE === "1";

  const errors = [];
  const warnings = [];
  const report = {
    ok: false,
    statusLabel: "FAIL",
    staticOnly: false,
    staticModelFallback: false,
    target: path.resolve(targetPath),
    steps,
    phases: {
      packageScan: { ok: false },
      manifest: { ok: false },
      onnxAudit: { ok: false },
      liveRollout: { ok: false },
      determinism: { ok: false },
    },
    metrics: null,
    errors,
    warnings,
  };

  let loaded;
  try {
    loaded = loadSubmissionEntries(targetPath);
  } catch (err) {
    errors.push({ code: "LOAD_FAILED", message: err.message });
    return report;
  }

  // Phase 1: Package size & static file hygiene
  if (loaded.oversizedArchiveOnly) {
    errors.push({
      code: "PACKAGE_TOO_LARGE",
      message: `Submission archive size (${loaded.archiveBytes} bytes) exceeds 32 MB cap (${ARENA_LIMITS.MAX_PACKAGE_BYTES} bytes)`,
    });
    report.phases.packageScan = {
      ok: false,
      sourceKind: loaded.sourceKind,
      archiveBytes: loaded.archiveBytes,
      totalUncompressedBytes: loaded.archiveBytes,
    };
    return report;
  }

  const scan = scanSubmissionEntries(loaded.entries, { archiveBytes: loaded.archiveBytes });
  report.phases.packageScan = {
    ok: scan.ok,
    sourceKind: loaded.sourceKind,
    fileCount: scan.files.size,
    archiveBytes: scan.archiveBytes,
    totalUncompressedBytes: scan.totalUncompressedBytes,
  };
  if (!scan.ok) {
    errors.push(...scan.errors);
  }
  warnings.push(...scan.warnings);

  // Phase 2: Manifest validation + default BYOA blacklist & official-hashes check
  const manifestBytes = scan.files.get("manifest.json");
  if (!manifestBytes) {
    errors.push({ code: "MISSING_MANIFEST", message: "Submission is missing manifest.json at archive root" });
    return report;
  }

  let manifestObj;
  try {
    manifestObj = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
  } catch (err) {
    errors.push({ code: "MANIFEST_INVALID_JSON", message: `Failed to parse manifest.json: ${err.message}` });
    return report;
  }

  let effectiveBlacklist = opts.blacklist || null;
  let effectiveOfficialHashes = opts.officialHashes || null;
  if (!noDefaultByoa) {
    try {
      const defBl = loadDefaultBlacklist();
      effectiveBlacklist = mergeBlacklists(defBl, opts.blacklist || null);
    } catch (err) {
      errors.push({ code: "BYOA_BLACKLIST_LOAD_FAILED", message: err.message });
    }
    if (!effectiveOfficialHashes) {
      try {
        effectiveOfficialHashes = loadDefaultOfficialHashes();
      } catch (err) {
        errors.push({ code: "BYOA_HASHES_LOAD_FAILED", message: err.message });
      }
    }
  }

  const manifestCheck = validateManifest(manifestObj, {
    blacklist: effectiveBlacklist,
    officialHashes: effectiveOfficialHashes,
    expectedEngineId: opts.engineId || null,
    boardKey: opts.boardKey || "verify",
  });
  report.phases.manifest = {
    ok: manifestCheck.ok,
    normalized: manifestCheck.normalized,
    defaultByoaLoaded: !noDefaultByoa,
  };
  if (!manifestCheck.ok) {
    errors.push(...manifestCheck.errors);
  }
  warnings.push(...manifestCheck.warnings);

  const norm = manifestCheck.normalized;
  const samplerBytes = norm && norm.samplerPath ? scan.files.get(norm.samplerPath) : null;
  const modelBytes = norm && norm.modelPath ? scan.files.get(norm.modelPath) : null;

  if (!samplerBytes) {
    errors.push({
      code: "MISSING_SAMPLER_FILE",
      message: `Sampler file "${norm ? norm.samplerPath : ""}" not found in submission`,
    });
  }
  if (!modelBytes) {
    errors.push({
      code: "MISSING_MODEL_FILE",
      message: `Model file "${norm ? norm.modelPath : ""}" not found in submission`,
    });
  }

  // Phase 3: ONNX static audit
  let onnxAudit = null;
  if (modelBytes) {
    onnxAudit = auditOnnxModel(modelBytes);
    report.phases.onnxAudit = {
      ok: onnxAudit.ok,
      summary: onnxAudit.summary,
    };
    if (!onnxAudit.ok) {
      errors.push(...onnxAudit.errors);
    }
    warnings.push(...onnxAudit.warnings);

    if (
      onnxAudit.ok &&
      norm &&
      norm.declaredOpset !== null &&
      !onnxAudit.summary.opsetImports.some((o) => o.version === norm.declaredOpset)
    ) {
      warnings.push({
        code: "MANIFEST_OPSET_DIFFERS",
        message: `manifest.model.opset=${norm.declaredOpset} differs from model opset_import`,
      });
    }
  }

  if (errors.length > 0) {
    return report;
  }

  // Phase 4 & 5: Live physics rollout + benchmark + determinism replay
  let tempSandboxDir = null;
  let workerEmptyCwd = null;
  let engineHandle = null;
  let pyOrtHandle = null;

  try {
    const isWasmSampler = norm.samplerPath.endsWith(".wasm");
    if (isWasmSampler) {
      const wasmCheck = await validateWasmSamplerBinary(samplerBytes);
      if (!wasmCheck.ok) {
        errors.push({ code: wasmCheck.code, message: wasmCheck.message });
        return report;
      }
      if (!staticOnly) {
        errors.push({
          code: "WASM_SAMPLER_RUNTIME_REQUIRED",
          message:
            "sampler.wasm cannot be executed in the zero-dependency JS verifier; live rollout is unverified. Run inside the WASI judge runtime or pass --static-only for static-only header/export checks.",
        });
        report.phases.liveRollout = {
          ok: false,
          status: "wasm-runtime-required",
          exports: wasmCheck.exportsList,
        };
        report.phases.determinism = { ok: false, status: "wasm-runtime-required" };
        return report;
      }
      warnings.push({
        code: "STATIC_ONLY_SKIPPED_LIVE",
        message: "Live rollout and determinism replay were skipped for sampler.wasm because --static-only was explicitly specified",
      });
      report.staticOnly = true;
      report.statusLabel = "PASS (STATIC-ONLY)";
      report.phases.liveRollout = {
        ok: true,
        status: "static-only-skipped",
        mode: "wasi-static-only",
        exports: wasmCheck.exportsList,
      };
      report.phases.determinism = {
        ok: true,
        status: "static-only-skipped",
        mode: "wasi-static-only",
      };
      report.ok = true;
      return report;
    }

    // Materialize submission files into an isolated temporary sandbox directory
    tempSandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-verify-"));
    workerEmptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-worker-cwd-"));
    for (const [rel, u8] of scan.files.entries()) {
      const dest = path.join(tempSandboxDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, u8);
    }
    const samplerFilePath = path.join(tempSandboxDir, norm.samplerPath);
    const modelFilePath = path.join(tempSandboxDir, norm.modelPath);

    // Select model runner: pure-JS -> optional local Python onnxruntime -> fail-closed unless opted into static fallback
    const jsRunner = createSimpleOnnxRunner(onnxAudit.model);
    let activeModelRunner = null;
    let runnerMode = "pure-js-onnx";

    if (jsRunner.supported) {
      activeModelRunner = {
        mode: "pure-js-onnx",
        async run(obs, hState) {
          const t0 = performance.now();
          const out = jsRunner.run(obs, hState);
          return { ...out, elapsedMs: performance.now() - t0 };
        },
      };
    } else {
      let pyProbe = { available: false, reason: "disabled" };
      if (!disablePythonOrt) {
        pyProbe = await tryCreatePythonOrtRunner(modelFilePath);
      }
      if (pyProbe.available) {
        pyOrtHandle = pyProbe;
        runnerMode = "python-onnxruntime";
        activeModelRunner = pyProbe;
      } else if (!allowStaticModelFallback) {
        errors.push({
          code: "LIVE_INFERENCE_UNVERIFIED",
          message: `Model uses ONNX ops unsupported by pure-JS runner (${jsRunner.unsupportedOps.join(", ")}) and local Python onnxruntime is unavailable (${pyProbe.reason}). Install onnxruntime or pass --allow-static-model-fallback for static-only model verification.`,
        });
        report.phases.liveRollout = {
          ok: false,
          status: "live-inference-unverified",
          unsupportedOps: jsRunner.unsupportedOps,
        };
        report.phases.determinism = { ok: false, status: "live-inference-unverified" };
        return report;
      } else {
        runnerMode = "static-model-fallback";
        report.staticModelFallback = true;
        warnings.push({
          code: "STATIC_MODEL_FALLBACK",
          message: `Model uses ops unsupported by pure-JS runner (${jsRunner.unsupportedOps.join(", ")}) and Python onnxruntime is unavailable; running sampler live with static-model-fallback (model inference timing is NOT verified)`,
        });
      }
    }

    // Create live engine (`rekart_phys.wasm` primary or BYOE `kartsim` secondary)
    const engineBundle = await createLiveArenaTestEngine({
      engineId: norm.engineId,
      kartId: norm.kartId,
      packDir: opts.packDir || null,
      trackId: opts.trackId || null,
      kartsimPath: opts.kartsimPath || null,
    });
    const { engine, staticGeometry } = engineBundle;
    engineHandle = engine;
    const queries = buildReadOnlyQueries(engine, staticGeometry);

    const HOST_IPC_HARD_KILL_CEILING_MS = ciTimingTolerance ? 500 : 50;
    const EXTREME_SINGLE_STEP_HANG_MS = ciTimingTolerance ? 2000 : 25;
    const effectiveSamplerHardKillMs = ciTimingTolerance
      ? Math.max(ARENA_LIMITS.MAX_SAMPLER_STEP_HARD_KILL_MS, 15)
      : ARENA_LIMITS.MAX_SAMPLER_STEP_HARD_KILL_MS;
    const effectiveE2eHardKillMs = ciTimingTolerance
      ? Math.max(ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS, 40)
      : ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS;

    async function executeSingleRun(runLabel, { doWarmup = true, checkLatency = true } = {}) {
      const worker = createIsolatedSamplerClient({
        samplerPath: samplerFilePath,
        cwd: workerEmptyCwd,
        queries,
        runTag: runLabel,
      });

      try {
        await worker.init();
        const pre = await worker.precompute(staticGeometry);
        if (checkLatency && pre.precomputeMs > ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS) {
          errors.push({
            code: "SAMPLER_PRECOMPUTE_TIMEOUT",
            message: `sampler.precompute took ${pre.precomputeMs.toFixed(3)} ms (limit ${ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS} ms)`,
          });
        }
        if (pre.cacheBytes > ARENA_LIMITS.MAX_SAMPLER_STATIC_CACHE_BYTES) {
          errors.push({
            code: "SAMPLER_STATIC_CACHE_EXCEEDED",
            message: `sampler static cache (${pre.cacheBytes} bytes) exceeds 64 MB limit`,
          });
        }

        // Brief warmup (32 calls) before timing so V8 JIT + IPC pipes stabilize.
        // Never abort on cold w=0..2 JIT spikes; abort early once a persistently slow sampler is obvious.
        if (doWarmup) {
          const wFrame = engine.reset({ immediateRelease: true });
          for (let w = 0; w < 32; w += 1) {
            const wRes = await worker.sample(wFrame);
            if (!wRes.ok) {
              errors.push({ code: wRes.code, message: wRes.message });
              return null;
            }
            if (!ciTimingTolerance && wRes.samplerMs > HOST_IPC_HARD_KILL_CEILING_MS) break;
            if (w >= 3 && wRes.samplerMs > effectiveSamplerHardKillMs) break;
            if (activeModelRunner) await activeModelRunner.run(wRes.obs, null);
          }
        }

        let frame = engine.reset({ immediateRelease: true });
        let hiddenState = null;
        const samplerTimesMs = [];
        const modelTimesMs = [];
        const e2eTimesMs = [];
        const trace = [];
        let maxObsBytes = 0;
        let maxHiddenBytes = 0;
        let hardKillTriggered = false;
        let samplerHardKillHits = 0;
        let e2eHardKillHits = 0;
        const requiredHardKillHits = ciTimingTolerance ? Math.min(steps, 3) : steps <= 2 ? 1 : 2;

        for (let stepIdx = 0; stepIdx < steps; stepIdx += 1) {
          const sRes = await worker.sample(frame);
          if (!sRes.ok) {
            errors.push({
              code: sRes.code || "SAMPLER_INVALID_RETURN",
              message: `Step ${stepIdx}: ${sRes.message}`,
            });
            return null;
          }

          const obs = sRes.obs;
          // Anti-forge host wall-clock ceiling (workerComputeMs already uses a closed-over tamper-proof
          // perfNow() handle, so normal multi-hop CI pipe scheduling jitter < 50ms is not miscounted).
          const samplerMs =
            sRes.hostSampleMs > HOST_IPC_HARD_KILL_CEILING_MS
              ? Math.max(sRes.samplerMs, sRes.hostSampleMs)
              : sRes.samplerMs;

          if (obs.byteLength > maxObsBytes) maxObsBytes = obs.byteLength;
          if (obs.byteLength > ARENA_LIMITS.MAX_OBS_BYTES) {
            errors.push({
              code: "OBS_BYTES_EXCEEDED",
              message: `Step ${stepIdx}: sampler returned ${obs.byteLength} bytes (limit ${ARENA_LIMITS.MAX_OBS_BYTES} bytes)`,
            });
            return null;
          }
          const obsValErr = validateObsValues(obs);
          if (obsValErr) {
            errors.push({ code: "OBS_NON_FINITE", message: `Step ${stepIdx}: ${obsValErr}` });
            return null;
          }

          let actionMask = ARENA_CONTROL_BITS.UP;
          let modelMs = 0;
          if (activeModelRunner) {
            const out = await activeModelRunner.run(obs, hiddenState);
            modelMs = out.elapsedMs;
            if (!out.logits || out.logits.length < 7) {
              errors.push({
                code: "MODEL_INVALID_OUTPUT",
                message: `Step ${stepIdx}: model must output >= 7 action logits, got ${out.logits ? out.logits.length : 0}`,
              });
              return null;
            }
            actionMask = logitsToActionMask7Bit(out.logits);
            if (out.hiddenState) {
              hiddenState = out.hiddenState;
              if (hiddenState.byteLength > maxHiddenBytes) maxHiddenBytes = hiddenState.byteLength;
              if (hiddenState.byteLength > ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES) {
                errors.push({
                  code: "HIDDEN_STATE_TOO_LARGE",
                  message: `Step ${stepIdx}: h_out (${hiddenState.byteLength} bytes) exceeds 16 KB limit`,
                });
                return null;
              }
            }
          }

          const e2eMs = samplerMs + modelMs;
          samplerTimesMs.push(samplerMs);
          if (activeModelRunner) modelTimesMs.push(modelMs);
          e2eTimesMs.push(e2eMs);

          if (checkLatency) {
            if (samplerMs > effectiveSamplerHardKillMs) {
              samplerHardKillHits += 1;
              if (
                !hardKillTriggered &&
                (samplerMs > EXTREME_SINGLE_STEP_HANG_MS || samplerHardKillHits >= requiredHardKillHits)
              ) {
                hardKillTriggered = true;
                errors.push({
                  code: "SAMPLER_STEP_HARD_KILL",
                  message: `Step ${stepIdx}: sampler took ${samplerMs.toFixed(3)} ms (hard kill ${ARENA_LIMITS.MAX_SAMPLER_STEP_HARD_KILL_MS} ms)`,
                });
              }
            }
            if (e2eMs > effectiveE2eHardKillMs) {
              e2eHardKillHits += 1;
              if (
                !hardKillTriggered &&
                (e2eMs > EXTREME_SINGLE_STEP_HANG_MS || e2eHardKillHits >= requiredHardKillHits)
              ) {
                hardKillTriggered = true;
                errors.push({
                  code: "E2E_STEP_HARD_KILL",
                  message: `Step ${stepIdx}: e2e step took ${e2eMs.toFixed(3)} ms (hard kill ${ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS} ms)`,
                });
              }
            }
          }

          frame = engine.step(ARENA_STEP_DT_MS, actionMask);
          trace.push({
            step: stepIdx,
            obsBytes: obs.byteLength,
            obsSha256: hashTypedArray(obs),
            actionMask,
            frame,
          });

          if (hardKillTriggered && stepIdx >= 2) {
            break;
          }
        }

        return {
          precomputeMs: pre.precomputeMs,
          maxObsBytes,
          maxHiddenBytes,
          samplerP50Ms: percentile(samplerTimesMs, 0.5),
          samplerP99Ms: percentile(samplerTimesMs, 0.99),
          samplerMaxMs: Math.max(0, ...samplerTimesMs),
          modelP50Ms: activeModelRunner ? percentile(modelTimesMs, 0.5) : null,
          modelP99Ms: activeModelRunner ? percentile(modelTimesMs, 0.99) : null,
          modelMaxMs: activeModelRunner ? Math.max(0, ...modelTimesMs) : null,
          e2eP50Ms: activeModelRunner ? percentile(e2eTimesMs, 0.5) : null,
          e2eP99Ms: activeModelRunner ? percentile(e2eTimesMs, 0.99) : null,
          e2eMaxMs: activeModelRunner ? Math.max(0, ...e2eTimesMs) : null,
          finalFrame: frame,
          trace,
        };
      } finally {
        await worker.dispose();
      }
    }

    // Run 1 (timed + warmup)
    const run1 = await executeSingleRun("run1", { doWarmup: true, checkLatency: true });
    if (!run1) {
      return report;
    }

    const samplerP99Cap = ciTimingTolerance
      ? Math.max(ARENA_LIMITS.MAX_SAMPLER_STEP_P99_MS, 4.0)
      : ARENA_LIMITS.MAX_SAMPLER_STEP_P99_MS;
    const modelP99Cap = ciTimingTolerance
      ? Math.max(ARENA_LIMITS.MAX_MODEL_STEP_P99_MS, 10.0)
      : ARENA_LIMITS.MAX_MODEL_STEP_P99_MS;
    const e2eP99Cap = ciTimingTolerance
      ? Math.max(ARENA_LIMITS.MAX_E2E_STEP_P99_MS, 12.0)
      : ARENA_LIMITS.MAX_E2E_STEP_P99_MS;

    if (
      run1.samplerP99Ms > samplerP99Cap ||
      (ciTimingTolerance && run1.samplerP50Ms > ARENA_LIMITS.MAX_SAMPLER_STEP_P99_MS)
    ) {
      errors.push({
        code: "SAMPLER_STEP_P99_EXCEEDED",
        message: `sampler P99 ${run1.samplerP99Ms.toFixed(3)} ms (P50 ${run1.samplerP50Ms.toFixed(3)} ms) exceeds limit ${ARENA_LIMITS.MAX_SAMPLER_STEP_P99_MS} ms`,
      });
    }
    if (
      run1.modelP99Ms !== null &&
      (run1.modelP99Ms > modelP99Cap ||
        (ciTimingTolerance && run1.modelP50Ms > ARENA_LIMITS.MAX_MODEL_STEP_P99_MS))
    ) {
      errors.push({
        code: "MODEL_STEP_P99_EXCEEDED",
        message: `model P99 ${run1.modelP99Ms.toFixed(3)} ms exceeds limit ${ARENA_LIMITS.MAX_MODEL_STEP_P99_MS} ms`,
      });
    }
    if (
      run1.e2eP99Ms !== null &&
      (run1.e2eP99Ms > e2eP99Cap ||
        (ciTimingTolerance && run1.e2eP50Ms > ARENA_LIMITS.MAX_E2E_STEP_P99_MS))
    ) {
      errors.push({
        code: "E2E_STEP_P99_EXCEEDED",
        message: `e2e P99 ${run1.e2eP99Ms.toFixed(3)} ms exceeds limit ${ARENA_LIMITS.MAX_E2E_STEP_P99_MS} ms`,
      });
    }

    report.metrics = {
      engineId: norm.engineId,
      engineSha256: engine.engineSha256 || "",
      leaderboardId: resolveArenaLeaderboardId(norm.engineId, opts.boardKey || "verify"),
      trackId: engineBundle.trackId,
      kartId: engineBundle.kartId,
      kartFromPack: engineBundle.kartFromPack,
      trackFromPack: engineBundle.trackFromPack,
      stepDtMs: ARENA_STEP_DT_MS,
      stepsExecuted: run1.trace.length,
      precomputeMs: Number(run1.precomputeMs.toFixed(3)),
      samplerP50Ms: Number(run1.samplerP50Ms.toFixed(4)),
      samplerP99Ms: Number(run1.samplerP99Ms.toFixed(4)),
      samplerMaxMs: Number(run1.samplerMaxMs.toFixed(4)),
      modelP50Ms: run1.modelP50Ms !== null ? Number(run1.modelP50Ms.toFixed(4)) : null,
      modelP99Ms: run1.modelP99Ms !== null ? Number(run1.modelP99Ms.toFixed(4)) : null,
      modelMaxMs: run1.modelMaxMs !== null ? Number(run1.modelMaxMs.toFixed(4)) : null,
      e2eP50Ms: run1.e2eP50Ms !== null ? Number(run1.e2eP50Ms.toFixed(4)) : null,
      e2eP99Ms: run1.e2eP99Ms !== null ? Number(run1.e2eP99Ms.toFixed(4)) : null,
      e2eMaxMs: run1.e2eMaxMs !== null ? Number(run1.e2eMaxMs.toFixed(4)) : null,
      obsBytesObserved: run1.maxObsBytes,
      hiddenStateBytesObserved: Math.max(run1.maxHiddenBytes, onnxAudit.summary.hiddenStateBytes),
      totalMacs: onnxAudit.summary.totalMacs,
      finalSpeedKmh: Number(run1.finalFrame.speedKmh.toFixed(3)),
      finalPosition: run1.finalFrame.position.map((v) => Number(v.toFixed(4))),
    };

    const liveRolloutErrorsBeforeDet = errors.length;
    report.phases.liveRollout = {
      ok: liveRolloutErrorsBeforeDet === 0,
      status: activeModelRunner ? "live-verified" : "static-model-fallback",
      runnerMode,
      samplerIsolatedProcess: true,
    };

    // Run 2 (bit-for-bit determinism replay check on a fresh cold worker — does not re-enforce latency)
    if (run1.trace.length === steps) {
      const run2 = await executeSingleRun("run2", { doWarmup: false, checkLatency: false });
      if (run2 && run2.trace.length === run1.trace.length) {
        let mismatch = null;
        for (let i = 0; i < run1.trace.length; i += 1) {
          const a = run1.trace[i];
          const b = run2.trace[i];
          if (a.obsSha256 !== b.obsSha256) {
            mismatch = `Step ${i}: observation bytes differed between identical runs (${a.obsSha256.slice(0, 12)} vs ${b.obsSha256.slice(0, 12)})`;
            break;
          }
          if (a.actionMask !== b.actionMask) {
            mismatch = `Step ${i}: actionMask differed (${a.actionMask} vs ${b.actionMask})`;
            break;
          }
          const fDiff = framesEqualExact(a.frame, b.frame);
          if (fDiff) {
            mismatch = `Step ${i}: physics frame differed (${fDiff})`;
            break;
          }
        }
        if (mismatch) {
          errors.push({ code: "NON_DETERMINISTIC_ROLLOUT", message: mismatch });
          report.phases.determinism = { ok: false, mismatch };
        } else {
          report.phases.determinism = { ok: true, stepsMatched: run1.trace.length };
        }
      }
    }
  } catch (err) {
    errors.push({ code: err.code || "LIVE_ROLLOUT_ERROR", message: err.message });
  } finally {
    if (pyOrtHandle && typeof pyOrtHandle.dispose === "function") {
      try {
        await pyOrtHandle.dispose();
      } catch {
        // ignore
      }
    }
    if (engineHandle && typeof engineHandle.dispose === "function") {
      try {
        engineHandle.dispose();
      } catch {
        // ignore
      }
    }
    safeRmDirSync(tempSandboxDir);
    safeRmDirSync(workerEmptyCwd);
  }

  report.ok = errors.length === 0;
  if (report.ok) {
    if (report.staticOnly) report.statusLabel = "PASS (STATIC-ONLY)";
    else if (report.staticModelFallback) report.statusLabel = "PASS (STATIC-MODEL-FALLBACK)";
    else report.statusLabel = "PASS";
  } else {
    report.statusLabel = "FAIL";
  }
  return report;
}

// ---------------------------------------------------------------------------
// CLI Driver
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const args = {
    target: null,
    packZipDir: null,
    outPath: null,
    packDir: null,
    trackId: null,
    steps: 64,
    blacklistPath: null,
    officialHashesPath: null,
    noDefaultByoa: false,
    staticOnly: false,
    allowStaticModelFallback: false,
    engineId: null,
    kartsimPath: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--json") args.json = true;
    else if (a === "--no-default-byoa") args.noDefaultByoa = true;
    else if (a === "--static-only") args.staticOnly = true;
    else if (a === "--allow-static-model-fallback") args.allowStaticModelFallback = true;
    else if (a === "--steps" && argv[i + 1]) args.steps = Number(argv[++i]);
    else if (a === "--pack" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--track" && argv[i + 1]) args.trackId = argv[++i];
    else if (a === "--blacklist" && argv[i + 1]) args.blacklistPath = argv[++i];
    else if (a === "--official-hashes" && argv[i + 1]) args.officialHashesPath = argv[++i];
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--kartsim-path" && argv[i + 1]) args.kartsimPath = argv[++i];
    else if (a === "--pack-zip" && argv[i + 1]) args.packZipDir = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.outPath = argv[++i];
    else if (!a.startsWith("-") && !args.target) args.target = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function printUsage() {
  console.log(`ReKart Arena Pre-Flight Verifier CLI

Usage:
  node arena/cli/rekart-arena-verify.mjs <path-to-dir-or-zip> [options]
  node arena/cli/rekart-arena-verify.mjs --pack-zip <dir> --out <submission.zip>

Options:
  --steps <N>                     Live rollout steps at 32ms (default: 64)
  --pack <dir>                    Optional BYOA cache dir to load real kart/track physics
  --track <trackId>               Track ID inside --pack (default: pack default)
  --blacklist <json>              Additional/override banned kartId JSON blacklist
  --official-hashes <json>        Override official-hashes.json manifest path
  --no-default-byoa               Disable automatic loading of default BYOA blacklist & official hashes
  --static-only                   Allow static-only audit of sampler.wasm (reports PASS (STATIC-ONLY))
  --allow-static-model-fallback   Allow live sampler check when ONNX ops lack pure-JS/ORT execution
  --engine <id>                   Require engineId ("rekart_phys" | "kartsim")
  --kartsim-path <path>           External BYOE module path when using --engine kartsim
  --json                          Output structured JSON report
`);
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || (!args.target && !args.packZipDir)) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  if (args.packZipDir) {
    const outPath = args.outPath || `${path.resolve(args.packZipDir)}.zip`;
    const packed = packSubmissionZip(args.packZipDir, outPath);
    if (args.json) {
      console.log(JSON.stringify({ ok: true, ...packed }, null, 2));
    } else {
      console.log(
        `PACKED ${packed.outPath} (${packed.fileCount} files, ${packed.zipBytes} bytes zip, sha256=${packed.sha256.slice(0, 16)}...)`
      );
    }
    process.exit(0);
  }

  let blacklist = null;
  if (args.blacklistPath) {
    blacklist = JSON.parse(fs.readFileSync(path.resolve(args.blacklistPath), "utf8"));
  }
  let officialHashes = null;
  if (args.officialHashesPath) {
    officialHashes = JSON.parse(fs.readFileSync(path.resolve(args.officialHashesPath), "utf8"));
  }

  const report = await verifySubmission(args.target, {
    steps: args.steps,
    packDir: args.packDir,
    trackId: args.trackId,
    blacklist,
    officialHashes,
    noDefaultByoa: args.noDefaultByoa,
    staticOnly: args.staticOnly,
    allowStaticModelFallback: args.allowStaticModelFallback,
    engineId: args.engineId,
    kartsimPath: args.kartsimPath,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${report.statusLabel} rekart-arena-verify target=${report.target}`);
    const p = report.phases;
    console.log(
      `  packageScan : ${p.packageScan.ok ? "OK" : "FAIL"} (${p.packageScan.fileCount || 0} files, ${p.packageScan.totalUncompressedBytes || 0} B)`
    );
    if (p.manifest.normalized) {
      const m = p.manifest.normalized;
      console.log(
        `  manifest    : ${p.manifest.ok ? "OK" : "FAIL"} (team=${m.team}, engine=${m.engineId}, kart=${m.kartId}, board=${m.leaderboardId})`
      );
    } else {
      console.log(`  manifest    : ${p.manifest.ok ? "OK" : "FAIL"}`);
    }
    if (p.onnxAudit.summary) {
      const o = p.onnxAudit.summary;
      console.log(
        `  onnxAudit   : ${p.onnxAudit.ok ? "OK" : "FAIL"} (opset=${o.opsetImports.map((x) => x.version).join(",")}, macs=${o.totalMacs}, h_state=${o.hiddenStateBytes} B, ops=[${o.opTypes.join(",")}])`
      );
    } else {
      console.log(`  onnxAudit   : ${p.onnxAudit.ok ? "OK" : "FAIL"}`);
    }
    if (report.metrics) {
      const mt = report.metrics;
      const modelP99Label = mt.modelP99Ms !== null ? `${mt.modelP99Ms}ms` : "N/A(static-fallback)";
      const e2eP99Label = mt.e2eP99Ms !== null ? `${mt.e2eP99Ms}ms` : "N/A(static-fallback)";
      console.log(
        `  liveRollout : ${p.liveRollout.ok ? "OK" : "FAIL"} (${mt.stepsExecuted} steps @ ${mt.stepDtMs}ms, track=${mt.trackId}, pre=${mt.precomputeMs}ms, samplerP99=${mt.samplerP99Ms}ms, modelP99=${modelP99Label}, e2eP99=${e2eP99Label}, obs=${mt.obsBytesObserved} B, finalSpeed=${mt.finalSpeedKmh} km/h)`
      );
    } else if (p.liveRollout.status) {
      console.log(`  liveRollout : ${p.liveRollout.ok ? "SKIPPED" : "FAIL"} (${p.liveRollout.status})`);
    }
    console.log(
      `  determinism : ${p.determinism.ok ? (p.determinism.status === "static-only-skipped" ? "SKIPPED" : "OK") : "FAIL"}${p.determinism.stepsMatched ? ` (${p.determinism.stepsMatched}/${report.steps} bit-exact)` : ""}`
    );
    for (const w of report.warnings) {
      console.log(`  WARN [${w.code}] ${w.message}`);
    }
    for (const e of report.errors) {
      console.log(`  FAIL [${e.code}] ${e.message}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  runCli().catch((err) => {
    console.error("FAIL rekart-arena-verify:", err.message || err);
    process.exit(1);
  });
}
