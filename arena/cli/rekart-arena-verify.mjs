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
 *   - Executes user `sampler.mjs` OR `sampler.wasm` (WASI preview1, zero preopens,
 *     capability-restricted stdout/stdin/fs) inside a dedicated child OS process
 *     (`verify-sampler-worker.mjs`) with stripped `env`, isolated empty `cwd`,
 *     and zero-IPC in-sandbox Data-First track world + WASM SIMD128 BVH helpers.
 *   - Supports `--static-only` explicitly (labeled `PASS (STATIC-ONLY)`) when skipping
 *     live rollout.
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
  ARENA_DEFAULT_DECISION_STEP_DT_MS,
  ARENA_DEFAULT_PRE_GO_SETTLE_MS,
  ARENA_ENGINE_IDS,
  ARENA_PHYSICS_STEP_DT_MS,
  ARENA_STANDING_GO_OBSTACLE_CLOCK_MS,
  ARENA_STEP_DT_MS,
  ARENA_TA_IDEAL_PRE_GO_SETTLE_MS,
  arenaDurationMsToSteps,
  buildReadOnlyVehicleSpec,
  computeArenaDecisionStride,
  createArenaEngine,
  normalizeArenaModelStepDtMs,
  probeStandingGoSettleMs,
  resolveArenaCarResetOptions,
  resolveArenaLeaderboardId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { mirrorOrientationQuat } from "../../WebClient/public/engine/coord-frame.js";

export const DEFAULT_VERIFY_DURATION_MS = 2048; // ~2.0 s smoke rollout at default 16 ms decision interval (128 model decisions)
export const DEFAULT_VERIFY_STEPS = arenaDurationMsToSteps(DEFAULT_VERIFY_DURATION_MS, ARENA_DEFAULT_DECISION_STEP_DT_MS);
export const RECOMMENDED_FULL_LAP_DURATION_MS = 288_000; // 4.8 min (36000 physics steps @ 8 ms; 18000 decisions @ 16 ms)
export const RECOMMENDED_FULL_LAP_STEPS = arenaDurationMsToSteps(RECOMMENDED_FULL_LAP_DURATION_MS, ARENA_PHYSICS_STEP_DT_MS);
import {
  encodeDynamicWorldBinary,
  encodeTrackWorldBinary,
  extractStaticTrackWorld,
} from "../../WebClient/public/engine/arena-world-geometry.js";
import * as trackCodec from "../../WebClient/public/engine/rekart-phys-track.js";
import { unzipSync, zipSync } from "../../WebClient/public/vendor/fflate.js";

import {
  resolveOfficialKartRuntimeSpec,
  loadDefaultBlacklist,
  loadDefaultOfficialHashes,
} from "../byoa/official-hashes.mjs";
import { loadByoaTrackRuntime } from "../byoa/track-runtime.mjs";
import {
  ARENA_LIMITS,
  formatTasTimingLabel,
  normalizeArenaCoordinateFrame,
  normalizeRelPath,
  resolveTasReplayRelPathForTrack,
  scanSubmissionEntries,
  validateManifest,
  validateTasReplayBytes,
} from "./submission-spec.mjs";
import { auditOnnxModel, classifyOnnxModelIo, createSimpleOnnxRunner } from "./onnx-static-audit.mjs";
import {
  coerceTypedArrayForOnnx,
  computeHiddenStateBytes,
  deserializeObsFromIpc,
  extractSamplerOutput,
  hashObsPayload,
  logitsToActionMask7Bit,
  obsPayloadToRunnerInput,
  serializeObsForIpc,
  tryCreateOnnxRuntimeNodeRunner,
  unpackPackedObsBuffer,
  validateSamplerOutput,
} from "./onnx-runtime-bridge.mjs";
import { validateWasmSamplerModule } from "./wasi-sampler-runtime.mjs";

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
const MAX_IPC_FRAME_BYTES = 256 * 1024 * 1024;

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

  const routeSections = [
    {
      id: 0,
      points: routePoints,
      next: [],
      prev: [],
      surfaceTag: "normal",
    },
  ];
  const staticGeometry = extractStaticTrackWorld({
    trackId: "arena_verify_track",
    ktkzRawBytes: raw,
    transform: trackCodec.trackSceneTransform(entry),
    meshProperties: [],
    graphJson: null,
    routeSections,
    startPose,
    laps: 2,
    corridorHalfWidth: halfWidth,
  });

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

function resolveSafePackFile(packDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const root = path.resolve(packDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected in BYOA pack: ${relPath}`);
  }
  return full;
}

function loadByoaPackSelection({ packDir, trackId = null, kartId = "demo_kart", nativeCoordinates = true }) {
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
      loadedKart = resolveOfficialKartRuntimeSpec(
        kartId,
        JSON.parse(fs.readFileSync(kartFile, "utf8"))
      ).kart;
      loadedKartFromPack = true;
    } else if (kartId !== "demo_kart") {
      throw new Error(`Kart "${kartId}" not found at ${kartFile} inside BYOA pack`);
    }
  }

  const loadedTrack = loadByoaTrackRuntime({
    packDir: resolvedPack,
    trackId,
    strictTrackLookup: true,
    nativeCoordinates,
  });

  return { loadedKart, loadedKartFromPack, loadedTrack };
}

export async function createLiveArenaTestEngine({
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  kartId = "demo_kart",
  packDir = null,
  trackId = null,
  kartsimPath = null,
  dualBoostAuto = null,
  nativeCoordinates = true,
  stepDtMs = null,
  strictWiring = false,
  quietWiringWarnings = false,
} = {}) {
  const assets = loadDefaultEngineAssets();
  let kartSpec = assets.demoKart;
  let kartFromPack = false;
  let trackBundle = assets.synthTrack;
  let trackFromPack = false;

  if (packDir) {
    const sel = loadByoaPackSelection({ packDir, trackId, kartId, nativeCoordinates });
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
    await engine.init({ stepDtMs: ARENA_PHYSICS_STEP_DT_MS });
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
      vehicleSpec: engine.vehicleSpec || buildReadOnlyVehicleSpec(kartId, { ...kartSpec, geometry: kartGeom }, null),
      startPose: trackBundle.startPose,
      transform: trackBundle.transform || null,
      trackId: trackBundle.trackId,
      kartId,
      kartFromPack,
      trackFromPack,
      wiringDiagnostics: null,
    };
  }

  const effectiveKartRuntime =
    typeof dualBoostAuto === "boolean"
      ? { ...(kartSpec.runtime || {}), dualBoosterSetAutoOption: dualBoostAuto }
      : kartSpec.runtime;

  const engine = await createArenaEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: assets.wasmSha,
    staticGeometry: trackBundle.staticGeometry,
    strictWiring,
    quietWiringWarnings,
    backendContext: {
      purpose: "product",
      wasmBytes: assets.wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: assets.wasmSha },
      kart: {
        id: kartId,
        ...(kartSpec.paramStatus !== undefined ? { paramStatus: kartSpec.paramStatus } : {}),
        ...(Number.isInteger(kartSpec.engineGrade) ? { engineGrade: kartSpec.engineGrade } : {}),
        ...(Number.isInteger(kartSpec.itemId) ? { itemId: kartSpec.itemId } : {}),
        ...(Number.isInteger(kartSpec.speedSlotCapacity) && kartSpec.speedSlotCapacity > 0
          ? { speedSlotCapacity: kartSpec.speedSlotCapacity }
          : {}),
        core: kartSpec.core,
        runtime: effectiveKartRuntime,
        geometry: kartGeom,
      },
      track: {
        id: trackBundle.trackId,
        ktkzBytes: trackBundle.ktkzBytes,
        sidecarBytes: trackBundle.sidecarBytes,
        railBlobBytes: trackBundle.railBlobBytes || null,
        obsData: trackBundle.obsData || null,
        transform: trackBundle.transform || null,
        movableTrackMeshes: trackBundle.movableTrackMeshes || null,
        courseGraph: trackBundle.courseGraph || null,
        worldCourseGraph: trackBundle.worldCourseGraph || null,
        warpConfig: trackBundle.warpConfig || null,
        startPose: trackBundle.startPose,
        lapCount: Number(trackBundle.laps) || 2,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: Number(trackBundle.laps) || 2 },
    },
  });
  await engine.init(Number.isFinite(Number(stepDtMs)) && Number(stepDtMs) > 0 ? { stepDtMs: Math.trunc(Number(stepDtMs)) } : undefined);
  return {
    engine,
    staticGeometry: trackBundle.staticGeometry,
    vehicleSpec: engine.vehicleSpec || buildReadOnlyVehicleSpec(kartId, { ...kartSpec, geometry: kartGeom }, null),
    startPose: trackBundle.startPose,
    transform: trackBundle.transform || null,
    trackId: trackBundle.trackId,
    kartId,
    kartFromPack,
    trackFromPack,
    wiringDiagnostics: typeof engine.getTrackWiringDiagnostics === "function" ? engine.getTrackWiringDiagnostics() : null,
  };
}

/** Canonical alias for contestant scripts & agents creating a fully wired Arena track session. */
export const createArenaTrackSession = createLiveArenaTestEngine;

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
// Process-Isolated Sampler Worker Host (Zero-IPC In-Sandbox World Geometry)
// ---------------------------------------------------------------------------

function writeLengthPrefixedFrame(stream, obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(payload.length, 0);
  stream.write(Buffer.concat([hdr, payload]));
}

function writeLengthPrefixedRaw(stream, rawBytes) {
  const buf = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(buf.length, 0);
  stream.write(Buffer.concat([hdr, buf]));
}

function encodeSampleFrameBinary(frame, opponents, dynamicWorld) {
  const metaJson = Buffer.from(JSON.stringify({ frame, opponents: opponents || [] }), "utf8");
  const dynBytes = dynamicWorld ? encodeDynamicWorldBinary(dynamicWorld) : new Uint8Array(0);
  const alignedDynOff = (8 + metaJson.length + 3) & ~3;
  const totalLen = alignedDynOff + dynBytes.byteLength;
  const out = Buffer.alloc(totalLen);
  out[0] = 0x52; // R
  out[1] = 0x4b; // K
  out[2] = 0x53; // S
  out[3] = 0x31; // 1
  out.writeUInt32LE(metaJson.length, 4);
  metaJson.copy(out, 8);
  if (dynBytes.byteLength > 0) {
    Buffer.from(dynBytes.buffer, dynBytes.byteOffset, dynBytes.byteLength).copy(out, alignedDynOff);
  }
  return out;
}

function createIsolatedSamplerClient({
  samplerPath,
  cwd,
  runTag,
  vehicleSpec = null,
  hasPrecomputeModel = false,
  obsInputs = null,
  onPrecomputeModelRun = null,
}) {
  const child = spawn(process.execPath, [SAMPLER_WORKER_PATH], {
    cwd,
    env: {}, // Stripped environment variables
    stdio: ["pipe", "pipe", "pipe"],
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
  let hostPrecomputeActive = false;
  let hostPrecomputeModelCalls = 0;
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
      if (msg.type === "precompute_model_run") {
        (async () => {
          try {
            if (!hostPrecomputeActive) {
              throw new Error("precompute_model_run rejected outside active precompute() phase");
            }
            if (hostPrecomputeModelCalls >= 1) {
              throw new Error("precompute_model_run may only be invoked once per track");
            }
            if (typeof onPrecomputeModelRun !== "function") {
              throw new Error("No precompute.onnx runner configured");
            }
            hostPrecomputeModelCalls += 1;
            const inExtracted = deserializeObsFromIpc(msg.inputs);
            const outMap = await onPrecomputeModelRun(obsPayloadToRunnerInput(inExtracted));
            const outExtracted = extractSamplerOutput(outMap);
            if (!outExtracted) {
              throw new Error("precompute.onnx produced no valid output tensors");
            }
            writeLengthPrefixedFrame(child.stdin, {
              type: "precompute_model_result",
              ok: true,
              outputs: serializeObsForIpc(outExtracted),
            });
          } catch (err) {
            if (!closed && child.stdin.writable) {
              writeLengthPrefixedFrame(child.stdin, {
                type: "precompute_model_result",
                ok: false,
                message: err && err.message ? err.message : String(err),
              });
            }
          }
        })();
        continue;
      }
      if (pendingResolve) {
        const res = pendingResolve;
        clearPending();
        res(msg);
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

  function sendRawAndWait(rawBytes, timeoutMs) {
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
      writeLengthPrefixedRaw(child.stdin, rawBytes);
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
      const resp = await sendAndWait(
        {
          type: "init",
          samplerPath,
          runTag,
          vehicleSpec,
          hasPrecomputeModel,
          obsInputs,
        },
        5000
      );
      if (resp.type !== "ready") {
        const err = new Error(resp.message || "Failed to initialize sampler worker");
        if (resp.code) err.code = resp.code;
        throw err;
      }
    },
    async precompute(staticGeometry) {
      const t0 = performance.now();
      hostPrecomputeActive = true;
      hostPrecomputeModelCalls = 0;
      let resp;
      try {
        resp = staticGeometry
          ? await sendRawAndWait(
              encodeTrackWorldBinary(staticGeometry),
              ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS + 2000
            )
          : await sendAndWait(
              { type: "precompute", staticGeometry: null },
              ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS + 2000
            );
      } finally {
        hostPrecomputeActive = false;
      }
      const hostPreMs = performance.now() - t0;
      if (resp.type !== "precompute_done") {
        const err = new Error(resp.message || "sampler.precompute() failed in isolated worker");
        if (resp.code) err.code = resp.code;
        throw err;
      }
      return {
        precomputeMs: Math.max(Number(resp.precomputeMs) || 0, hostPreMs),
        cacheBytes: Number(resp.cacheBytes) || 0,
        precomputeModelInvoked: Boolean(resp.precomputeModelInvoked),
        precomputeModelOutputBytes: Number(resp.precomputeModelOutputBytes) || 0,
        subscribe: resp.subscribe || {
          dynamicObstacleTriangles: false,
          movableSurfaces: true,
          eventZones: true,
        },
        hasSpatialIndex: Boolean(resp.hasSpatialIndex),
      };
    },
    async sample(frame, opponents = [], dynamicWorld = null) {
      const t0 = performance.now();
      const resp = dynamicWorld
        ? await sendRawAndWait(encodeSampleFrameBinary(frame, opponents, dynamicWorld), 2000)
        : await sendAndWait({ type: "sample", frame, opponents }, 2000);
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
        const err = new Error(resp.message || "sampler.sample() failed in isolated worker");
        if (resp.code) err.code = resp.code;
        throw err;
      }
      const obsPayload = deserializeObsFromIpc(resp);
      const pureComputeMs = Number.isFinite(resp.workerSampleMs)
        ? resp.workerSampleMs
        : hostSampleMs;
      return {
        ok: true,
        obs: obsPayload,
        samplerMs: pureComputeMs,
        hostSampleMs,
      };
    },
    dispose,
  };
}

// ---------------------------------------------------------------------------
// Optional Local Python ONNX Runtime Bridge (multi-input, native dtype, multi-state)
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

ORT_TO_NP = {
    "tensor(float)": np.float32,
    "tensor(uint8)": np.uint8,
    "tensor(int8)": np.int8,
    "tensor(uint16)": np.uint16,
    "tensor(int16)": np.int16,
    "tensor(int32)": np.int32,
    "tensor(int64)": np.int64,
    "tensor(bool)": np.bool_,
    "tensor(float16)": np.float16,
    "tensor(double)": np.float64,
}
NP_TO_TAG = {
    np.dtype(np.float32): "f32",
    np.dtype(np.uint8): "u8",
    np.dtype(np.int8): "i8",
    np.dtype(np.uint16): "u16",
    np.dtype(np.int16): "i16",
    np.dtype(np.int32): "i32",
    np.dtype(np.int64): "i64",
    np.dtype(np.bool_): "u8",
    np.dtype(np.float16): "u16",
}

model_path = sys.argv[1]
try:
    so = ort.SessionOptions()
    so.intra_op_num_threads = 1
    so.inter_op_num_threads = 1
    sess = ort.InferenceSession(model_path, sess_options=so, providers=["CPUExecutionProvider"])
    inps = sess.get_inputs()
    outs = sess.get_outputs()
    inp_meta = {i.name: (ORT_TO_NP.get(i.type, np.float32), [int(d) if isinstance(d, int) else 1 for d in i.shape]) for i in inps}
    sys.stdout.write(json.dumps({
        "ready": True,
        "inputs": [{"name": i.name, "type": i.type, "shape": inp_meta[i.name][1]} for i in inps],
        "outputs": [{"name": o.name, "type": o.type, "shape": [int(d) if isinstance(d, int) else 1 for d in o.shape]} for o in outs],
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
    feed = {}
    tensors_req = req.get("tensors") or {}
    for inp in inps:
        np_dt, shape = inp_meta[inp.name]
        if inp.name in tensors_req and tensors_req[inp.name] is not None:
            raw = base64.b64decode(tensors_req[inp.name])
            feed[inp.name] = np.frombuffer(raw, dtype=np_dt).reshape(shape)
        else:
            feed[inp.name] = np.zeros(shape, dtype=np_dt)
    t0 = time.perf_counter()
    res = sess.run(None, feed)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    out_map = {}
    for o, arr in zip(outs, res):
        a = np.ascontiguousarray(arr)
        tag = NP_TO_TAG.get(a.dtype, "f32")
        if tag == "f32" and a.dtype != np.float32:
            a = a.astype(np.float32)
        out_map[o.name] = {
            "dtype": tag,
            "dataBase64": base64.b64encode(a.tobytes()).decode("ascii"),
        }
    sys.stdout.write(json.dumps({"ok": True, "outputs": out_map, "elapsedMs": elapsed_ms}) + "\\n")
    sys.stdout.flush()
`;

async function tryCreatePythonOrtRunner(modelPath, modelProto, opts = {}) {
  const io = classifyOnnxModelIo(modelProto, {
    mode: opts.mode || "policy",
    ioHints: opts.ioHints || null,
  });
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
    let pendingLineReject = null;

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
          io,
          async run(obsInput, hiddenStateInput = null) {
            const tensors = {};
            const isNamed =
              obsInput && typeof obsInput === "object" && !ArrayBuffer.isView(obsInput) && !Array.isArray(obsInput);
            let resolvedObs = null;
            if (isNamed) {
              resolvedObs = obsInput;
            } else if (io.obsInputs.length === 1) {
              resolvedObs = { [io.obsInputs[0].name]: obsInput };
            } else if (io.obsInputs.length > 1 && ArrayBuffer.isView(obsInput)) {
              resolvedObs = unpackPackedObsBuffer(obsInput, io.obsInputs);
            }
            for (const inp of io.obsInputs) {
              const raw = resolvedObs ? resolvedObs[inp.name] : null;
              if (!raw) throw new Error(`Missing required ONNX input "${inp.name}"`);
              const numel = inp.dims.reduce((p, d) => p * Math.max(1, d), 1);
              const typed = coerceTypedArrayForOnnx(raw, inp.elemType, numel, inp.name);
              tensors[inp.name] = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength).toString("base64");
            }
            const isHiddenMap =
              hiddenStateInput &&
              typeof hiddenStateInput === "object" &&
              !ArrayBuffer.isView(hiddenStateInput) &&
              !Array.isArray(hiddenStateInput);
            for (let si = 0; si < io.statePairs.length; si += 1) {
              const pair = io.statePairs[si];
              let arr = null;
              if (isHiddenMap) arr = hiddenStateInput[pair.inName] || null;
              else if (si === 0 && ArrayBuffer.isView(hiddenStateInput)) arr = hiddenStateInput;
              if (arr) {
                const numel = pair.dims.reduce((p, d) => p * Math.max(1, d), 1);
                const typedH = coerceTypedArrayForOnnx(arr, pair.elemType, numel, pair.inName);
                tensors[pair.inName] = Buffer.from(typedH.buffer, typedH.byteOffset, typedH.byteLength).toString("base64");
              } else {
                tensors[pair.inName] = null;
              }
            }
            const resp = await new Promise((res, rej) => {
              pendingLineResolve = res;
              pendingLineReject = rej;
              child.stdin.write(JSON.stringify({ cmd: "run", tensors }) + "\n", (err) => {
                if (err) {
                  pendingLineResolve = null;
                  pendingLineReject = null;
                  rej(err);
                }
              });
            });
            const decodedOutputs = {};
            for (const [name, entry] of Object.entries(resp.outputs || {})) {
              const dec = deserializeObsFromIpc({ kind: "single", dtype: entry.dtype, obsBase64: entry.dataBase64 });
              if (dec) decodedOutputs[name] = dec.tensor;
            }
            if (io.mode === "precompute") {
              return {
                logits: null,
                hiddenState: null,
                hiddenStates: null,
                outputs: decodedOutputs,
                elapsedMs: Number(resp.elapsedMs) || 0,
              };
            }
            const primaryOutName = io.primaryOutput ? io.primaryOutput.name : (io.outputs[0] && io.outputs[0].name);
            const logits = primaryOutName ? decodedOutputs[primaryOutName] : new Float32Array(7);
            let hiddenStates = null;
            if (io.statePairs.length > 0) {
              hiddenStates = {};
              for (const pair of io.statePairs) {
                if (pair.outName && decodedOutputs[pair.outName]) {
                  hiddenStates[pair.inName] = decodedOutputs[pair.outName];
                }
              }
            }
            const firstHidden =
              io.statePairs.length > 0 && hiddenStates ? hiddenStates[io.statePairs[0].inName] || null : null;
            return {
              logits,
              hiddenState: firstHidden,
              hiddenStates,
              outputs: decodedOutputs,
              elapsedMs: Number(resp.elapsedMs) || 0,
            };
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
        pendingLineReject = null;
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
      if (pendingLineReject) {
        const rej = pendingLineReject;
        pendingLineResolve = null;
        pendingLineReject = null;
        rej(err);
      }
      finish({ available: false, reason: err.message });
    });

    child.on("exit", (code, signal) => {
      if (pendingLineReject) {
        const rej = pendingLineReject;
        pendingLineResolve = null;
        pendingLineReject = null;
        rej(new Error(`python3 onnxruntime bridge exited unexpectedly (code=${code}, signal=${signal})`));
      }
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
  const rawSteps = opts.steps !== undefined && opts.steps !== null && opts.steps !== "" ? Number(opts.steps) : NaN;
  const rawDur =
    opts.durationMs !== undefined && opts.durationMs !== null && opts.durationMs !== ""
      ? Number(opts.durationMs)
      : NaN;
  const steps =
    Number.isFinite(rawSteps) && rawSteps > 0
      ? Math.max(1, Math.trunc(rawSteps))
      : Number.isFinite(rawDur) && rawDur > 0
        ? arenaDurationMsToSteps(rawDur, ARENA_STEP_DT_MS)
        : DEFAULT_VERIFY_STEPS;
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
      message: `Submission archive size (${loaded.archiveBytes} bytes) exceeds ${Math.round(ARENA_LIMITS.MAX_PACKAGE_BYTES / (1024 * 1024))} MB cap (${ARENA_LIMITS.MAX_PACKAGE_BYTES} bytes)`,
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

  // Native open-loop TAS submission verification branch (unrestricted frequency + .ksvx input tape; no ONNX/sampler)
  if (norm && norm.submissionKind === "tas") {
    report.phases.onnxAudit = { ok: true, skipped: true, reason: "tas-replay" };
    const tasFilesToValidate = [];
    if (norm.tasReplayPath) {
      tasFilesToValidate.push({ relPath: norm.tasReplayPath, expectedTrackId: norm.tasTrackId || null });
    }
    if (norm.tasTracks) {
      for (const [tid, rel] of Object.entries(norm.tasTracks)) {
        if (!tasFilesToValidate.some((x) => x.relPath === rel && x.expectedTrackId === tid)) {
          tasFilesToValidate.push({ relPath: rel, expectedTrackId: tid });
        }
      }
    }

    const validatedTasFiles = new Map();
    for (const item of tasFilesToValidate) {
      const fileBytes = scan.files.get(item.relPath);
      if (!fileBytes) {
        errors.push({
          code: "MISSING_TAS_REPLAY_FILE",
          message: `TAS replay file "${item.relPath}" not found in submission`,
        });
        continue;
      }
      const tasCheck = validateTasReplayBytes(fileBytes, {
        relPath: item.relPath,
        expectedTrackId: item.expectedTrackId || undefined,
      });
      if (!tasCheck.ok) {
        errors.push(...tasCheck.errors);
      } else {
        validatedTasFiles.set(item.relPath, tasCheck);
      }
      warnings.push(...(tasCheck.warnings || []));
    }

    const requestedTrack = opts.trackId || norm.tasTrackId || null;
    const primaryRel = resolveTasReplayRelPathForTrack(norm, requestedTrack) || (tasFilesToValidate[0] && tasFilesToValidate[0].relPath) || null;
    const primaryTas = primaryRel ? validatedTasFiles.get(primaryRel) : null;

    report.phases.tasReplay = {
      ok: errors.length === 0 && Boolean(primaryTas),
      fileCount: validatedTasFiles.size,
      primaryFile: primaryRel,
      timingSummary: primaryTas ? primaryTas.timingSummary : null,
    };

    if (errors.length > 0 || !primaryTas) {
      return report;
    }

    if (staticOnly) {
      report.staticOnly = true;
      report.statusLabel = "PASS (STATIC-ONLY)";
      report.phases.liveRollout = { ok: true, status: "static-only-skipped", mode: "tas-static-only" };
      report.phases.determinism = { ok: true, status: "static-only-skipped", mode: "tas-static-only" };
      report.metrics = {
        submissionKind: "tas",
        timingSummary: primaryTas.timingSummary,
        stepDtMs: primaryTas.timingSummary.stepDtMs,
        timingMode: primaryTas.timingSummary.timingMode,
        stepsExecuted: 0,
        trackId: opts.trackId || primaryTas.trackId || null,
      };
      report.ok = true;
      return report;
    }

    const effectiveDualBoostAuto =
      typeof norm.dualBoostAuto === "boolean"
        ? norm.dualBoostAuto
        : (typeof primaryTas.dualBoostAuto === "boolean" ? primaryTas.dualBoostAuto : null);
    const effectiveTrackId = opts.trackId || primaryTas.trackId || null;
    const timeline = primaryTas.timeline;
    const allSteps = timeline.steps;
    const maxRunSteps = opts.steps !== undefined && opts.steps !== null && opts.steps !== ""
      ? Math.min(allSteps.length, Math.max(1, Math.trunc(Number(opts.steps))))
      : (opts.packDir ? allSteps.length : Math.min(allSteps.length, DEFAULT_VERIFY_STEPS));
    const useNativeCoords = Boolean(opts.packDir && primaryTas.coordinateFrame !== "web-mirrored");

    let engineHandle = null;
    try {
      const engineBundle = await createLiveArenaTestEngine({
        engineId: norm.engineId,
        kartId: norm.kartId,
        packDir: opts.packDir || null,
        trackId: effectiveTrackId,
        kartsimPath: opts.kartsimPath || null,
        dualBoostAuto: effectiveDualBoostAuto,
        nativeCoordinates: useNativeCoords,
        stepDtMs: timeline.stepDtMs || timeline.minStepDtMs || ARENA_STEP_DT_MS,
      });
      const { engine, startPose, trackFromPack } = engineBundle;
      engineHandle = engine;

      const hasMirrorX = Boolean(engineBundle.transform && engineBundle.transform.mirrorX);
      const explicitPreGoSettleMs = Number.isInteger(norm.preGoSettleMs)
        ? norm.preGoSettleMs
        : (Number.isInteger(primaryTas.preGoSettleMs) ? primaryTas.preGoSettleMs : null);
      const explicitSceneClockAtGoMs = Number.isInteger(norm.sceneClockAtGoMs)
        ? norm.sceneClockAtGoMs
        : (Number.isInteger(primaryTas.sceneClockAtGoMs) ? primaryTas.sceneClockAtGoMs : null);
      let resolvedPreGoSettleMs =
        explicitPreGoSettleMs !== null ? explicitPreGoSettleMs : ARENA_DEFAULT_PRE_GO_SETTLE_MS;
      let resolvedSceneClockAtGoMs =
        explicitSceneClockAtGoMs !== null
          ? explicitSceneClockAtGoMs
          : (explicitPreGoSettleMs !== null ? explicitPreGoSettleMs : ARENA_STANDING_GO_OBSTACLE_CLOCK_MS);
      let verifyProbeRes = null;
      if (
        explicitPreGoSettleMs === null &&
        norm.engineId === ARENA_ENGINE_IDS.PRIMARY &&
        trackFromPack &&
        Array.isArray(primaryTas.refGoQuatWxyz) &&
        primaryTas.refGoQuatWxyz.length >= 4
      ) {
        const alignedRefQuat = mirrorOrientationQuat(
          primaryTas.refGoQuatWxyz,
          Boolean(primaryTas.refGoQuatMirrored) !== hasMirrorX
        );
        verifyProbeRes = probeStandingGoSettleMs({
          engine,
          startPose,
          seedStartLine: true,
          refGoQuatWxyz: alignedRefQuat,
        });
        resolvedPreGoSettleMs = verifyProbeRes.preGoSettleMs;
      }

      const executeTasPass = (
        passLimitSteps,
        settleMs = resolvedPreGoSettleMs,
        sceneClockMs = resolvedSceneClockAtGoMs
      ) => {
        const resetOpts = resolveArenaCarResetOptions({
          engineId: norm.engineId,
          startPose,
          fromByoaPack: trackFromPack,
          standingStart: true,
          preGoSettleMs: settleMs,
          sceneClockAtGoMs: sceneClockMs,
        });
        let frame = engine.reset(resetOpts);
        const ks = { left: false, right: false, up: false, down: false, shift: false, ctrl: false, exceed: false };
        let sv = 0;
        let simMs = 0;
        let finishTimeMs = null;
        let finished = false;
        const t0 = performance.now();
        const traceHashes = [];

        for (let i = 0; i < passLimitSteps; i += 1) {
          const st = allSteps[i];
          if (Array.isArray(st.actionEvents)) {
            for (let eIdx = 0; eIdx < st.actionEvents.length; eIdx += 1) {
              const ev = st.actionEvents[eIdx];
              const d = Boolean(ev.down);
              switch (ev.action) {
                case 0: ks.left = d; sv = d ? 1 : (ks.right ? -1 : 0); break;
                case 1: ks.right = d; sv = d ? -1 : (ks.left ? 1 : 0); break;
                case 2: ks.up = d; break;
                case 3: ks.down = d; break;
                case 4: ks.shift = d; break;
                case 5: ks.ctrl = d; break;
                case 8: ks.exceed = d; break;
                default: break;
              }
            }
            const stepSteer = hasMirrorX ? -sv : sv;
            frame = engine.step(st.dtMs, st.mask7Bit, {
              actionEvents: st.actionEvents,
              steer: stepSteer,
            });
          } else {
            frame = engine.step(st.dtMs, st.mask7Bit);
          }
          simMs += st.dtMs;
          if (!finished && frame && frame.finished === true) {
            finished = true;
            finishTimeMs = simMs;
          }
          if (i < 64 || i === passLimitSteps - 1 || (i % 256) === 0) {
            traceHashes.push(
              `${i}:${simMs}:${Math.round((frame.position[0] || 0) * 1e4)},${Math.round((frame.position[1] || 0) * 1e4)},${Math.round((frame.position[2] || 0) * 1e4)}:${Math.round((frame.speedKmh || 0) * 1e3)}`
            );
          }
          if ((i & 511) === 511 && performance.now() - t0 > ARENA_LIMITS.TAS_MAX_EVAL_WALL_MS) {
            throw Object.assign(
              new Error(`TAS live verification exceeded ${ARENA_LIMITS.TAS_MAX_EVAL_WALL_MS} ms wall-time cap`),
              { code: "TAS_WALL_TIMEOUT" }
            );
          }
        }
        return {
          elapsedMs: performance.now() - t0,
          stepsExecuted: passLimitSteps,
          simMs,
          finished,
          finishTimeMs,
          finalSpeedKmh: Number(((frame && frame.speedKmh) || 0).toFixed(2)),
          finalLap: Number((frame && frame.lap) || 0),
          traceDigest: crypto.createHash("sha256").update(traceHashes.join("|")).digest("hex"),
        };
      };

      let run1 = executeTasPass(maxRunSteps);
      const obsRt = engine && engine.obstacleRuntime ? engine.obstacleRuntime : null;
      const hasDynamicScene = Boolean(
        obsRt &&
          ((Number(obsRt.movableTriangleCount) || 0) > 0 ||
            (Number(obsRt.collidableTriangleCount) || 0) > 0 ||
            (Number(obsRt.eventTriangleCount) || 0) > 0)
      );
      if (
        !run1.finished &&
        maxRunSteps === allSteps.length &&
        norm.engineId === ARENA_ENGINE_IDS.PRIMARY &&
        trackFromPack
      ) {
        if (
          explicitPreGoSettleMs === null &&
          (!verifyProbeRes || (!verifyProbeRes.matched && verifyProbeRes.tier !== "tier0-flat"))
        ) {
          const retry7000 = executeTasPass(
            maxRunSteps,
            ARENA_TA_IDEAL_PRE_GO_SETTLE_MS,
            resolvedSceneClockAtGoMs
          );
          if (retry7000.finished) {
            run1 = retry7000;
            resolvedPreGoSettleMs = ARENA_TA_IDEAL_PRE_GO_SETTLE_MS;
          }
        }
        if (!run1.finished && hasDynamicScene && explicitSceneClockAtGoMs === null) {
          const candSettleMs =
            explicitPreGoSettleMs !== null
              ? explicitPreGoSettleMs
              : (verifyProbeRes &&
                verifyProbeRes.matched &&
                verifyProbeRes.tier !== "tier0-exact" &&
                verifyProbeRes.tier !== "tier0-flat"
                  ? verifyProbeRes.preGoSettleMs
                  : ARENA_TA_IDEAL_PRE_GO_SETTLE_MS);
          const candSceneClockMs =
            explicitPreGoSettleMs !== null
              ? ARENA_STANDING_GO_OBSTACLE_CLOCK_MS
              : (verifyProbeRes &&
                verifyProbeRes.matched &&
                verifyProbeRes.preGoSettleMs !== ARENA_STANDING_GO_OBSTACLE_CLOCK_MS
                  ? verifyProbeRes.preGoSettleMs
                  : ARENA_TA_IDEAL_PRE_GO_SETTLE_MS);
          if (
            candSettleMs !== resolvedPreGoSettleMs ||
            candSceneClockMs !== resolvedSceneClockAtGoMs
          ) {
            const retryScene = executeTasPass(maxRunSteps, candSettleMs, candSceneClockMs);
            if (retryScene.finished) {
              run1 = retryScene;
              resolvedPreGoSettleMs = candSettleMs;
              resolvedSceneClockAtGoMs = candSceneClockMs;
            }
          }
        }
      }
      const detSteps = Math.min(maxRunSteps, 256);
      const run2 = executeTasPass(detSteps);
      const run1DetCheck = detSteps === maxRunSteps ? run1 : executeTasPass(detSteps);
      const detOk = run1DetCheck.traceDigest === run2.traceDigest;

      report.steps = maxRunSteps;
      report.phases.liveRollout = {
        ok: true,
        mode: "tas-replay",
        stepsExecuted: run1.stepsExecuted,
        simMs: run1.simMs,
        finished: run1.finished,
        finishTimeMs: run1.finishTimeMs,
        evalWallMs: Number(run1.elapsedMs.toFixed(2)),
        trackId: engineBundle.trackId,
      };
      report.phases.determinism = {
        ok: detOk,
        stepsMatched: detOk ? detSteps : 0,
        stepsChecked: detSteps,
        digest: run2.traceDigest.slice(0, 16),
      };
      if (!detOk) {
        errors.push({
          code: "NONDETERMINISTIC_TAS_REPLAY",
          message: "TAS replay failed determinism check across two identical passes",
        });
      }
      report.metrics = {
        submissionKind: "tas",
        runnerMode: "tas-replay",
        samplerFormat: "ksvx",
        trackId: engineBundle.trackId,
        timingSummary: primaryTas.timingSummary,
        timingMode: primaryTas.timingSummary.timingMode,
        stepDtMs: primaryTas.timingSummary.stepDtMs,
        timingLabel: formatTasTimingLabel(primaryTas.timingSummary),
        stepsExecuted: run1.stepsExecuted,
        simMs: run1.simMs,
        finished: run1.finished,
        finishTimeMs: run1.finishTimeMs,
        finalSpeedKmh: run1.finalSpeedKmh,
        evalWallMs: Number(run1.elapsedMs.toFixed(2)),
        dualBoostAuto: effectiveDualBoostAuto,
      };
      report.ok = errors.length === 0;
      report.statusLabel = report.ok ? "PASS" : "FAIL";
      return report;
    } catch (err) {
      errors.push({
        code: (err && err.code) || "TAS_LIVE_VERIFY_FAILED",
        message: String((err && err.message) || err),
      });
      return report;
    } finally {
      if (engineHandle && typeof engineHandle.dispose === "function") {
        try { engineHandle.dispose(); } catch {}
      }
    }
  }

  const samplerBytes = norm && norm.samplerPath ? scan.files.get(norm.samplerPath) : null;
  const modelBytes = norm && norm.modelPath ? scan.files.get(norm.modelPath) : null;
  const precomputeModelBytes =
    norm && norm.precomputeModelPath ? scan.files.get(norm.precomputeModelPath) : null;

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
  if (norm && norm.precomputeModelPath && !precomputeModelBytes) {
    errors.push({
      code: "MISSING_PRECOMPUTE_MODEL_FILE",
      message: `Declared precomputeModel "${norm.precomputeModelPath}" not found in submission`,
    });
  }

  // Phase 3: ONNX static audit (policy model + optional one-shot precompute.onnx)
  let onnxAudit = null;
  let precomputeAudit = null;
  if (modelBytes) {
    onnxAudit = auditOnnxModel(modelBytes, { ioHints: norm ? norm.modelIoHints : null });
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
  if (precomputeModelBytes) {
    precomputeAudit = auditOnnxModel(precomputeModelBytes, { mode: "precompute" });
    report.phases.precomputeAudit = {
      ok: precomputeAudit.ok,
      summary: precomputeAudit.summary,
    };
    if (!precomputeAudit.ok) {
      errors.push(...precomputeAudit.errors);
    }
    warnings.push(...precomputeAudit.warnings);
  }

  if (errors.length > 0) {
    return report;
  }

  // Phase 4 & 5: Live physics rollout + benchmark + determinism replay
  let tempSandboxDir = null;
  let workerEmptyCwd = null;
  let engineHandle = null;
  let activeModelDispose = null;
  let precomputeModelDispose = null;

  try {
    const isWasmSampler = norm.samplerPath.endsWith(".wasm");
    if (isWasmSampler) {
      const wasmCheck = await validateWasmSamplerModule(samplerBytes);
      if (!wasmCheck.ok) {
        errors.push({ code: wasmCheck.code, message: wasmCheck.message });
        return report;
      }
      if (staticOnly) {
        warnings.push({
          code: "STATIC_ONLY_SKIPPED_LIVE",
          message:
            "Live rollout and determinism replay were skipped for sampler.wasm because --static-only was explicitly specified",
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
    const precomputeModelFilePath = norm.precomputeModelPath
      ? path.join(tempSandboxDir, norm.precomputeModelPath)
      : null;

    // Select model runner cleanly separating native ORT vs zero-dependency pure-JS path
    const preferPureJs = Boolean(opts.preferPureJsOnnx);
    const jsRunner = createSimpleOnnxRunner(onnxAudit.model, {
      mode: "policy",
      ioHints: norm.modelIoHints,
    });
    let activeModelRunner = null;
    let runnerMode = "pure-js-onnx";

    if (!preferPureJs) {
      const nodeOrt = await tryCreateOnnxRuntimeNodeRunner(modelBytes, {
        modelProto: onnxAudit.model,
        mode: "policy",
        ioHints: norm.modelIoHints,
        ortModule: opts.ortModule || null,
      });
      if (nodeOrt) {
        runnerMode = "onnxruntime-node";
        activeModelDispose = () => nodeOrt.dispose();
        activeModelRunner = {
          mode: "onnxruntime-node",
          io: nodeOrt.io,
          async run(obs, hState) {
            const t0 = performance.now();
            const out = await nodeOrt.run(obs, hState);
            return { ...out, elapsedMs: performance.now() - t0 };
          },
        };
      }
    }

    if (!activeModelRunner && jsRunner.supported) {
      runnerMode = "pure-js-onnx";
      activeModelRunner = {
        mode: "pure-js-onnx",
        io: jsRunner.io,
        async run(obs, hState) {
          const t0 = performance.now();
          const out = jsRunner.run(obs, hState);
          return { ...out, elapsedMs: performance.now() - t0 };
        },
      };
    } else if (!activeModelRunner) {
      let pyProbe = { available: false, reason: "disabled" };
      if (!disablePythonOrt) {
        pyProbe = await tryCreatePythonOrtRunner(modelFilePath, onnxAudit.model, {
          mode: "policy",
          ioHints: norm.modelIoHints,
        });
      }
      if (pyProbe.available) {
        activeModelDispose = () => pyProbe.dispose();
        runnerMode = "python-onnxruntime";
        activeModelRunner = pyProbe;
      } else if (!allowStaticModelFallback) {
        errors.push({
          code: "LIVE_INFERENCE_UNVERIFIED",
          message: `Model uses ONNX ops unsupported by pure-JS runner (${jsRunner.unsupportedOps.join(", ")}) and neither onnxruntime-node nor Python onnxruntime is available (${pyProbe.reason}). Install onnxruntime-node or Python onnxruntime, or pass --allow-static-model-fallback for static-only model verification.`,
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
          message: `Model uses ops unsupported by pure-JS runner (${jsRunner.unsupportedOps.join(", ")}) and ORT is unavailable; running sampler live with static-model-fallback (model inference timing is NOT verified)`,
        });
      }
    }

    // Optional one-shot per-track precompute.onnx runner
    let precomputeModelRunner = null;
    if (precomputeModelBytes && precomputeAudit && precomputeAudit.ok) {
      if (!preferPureJs) {
        const nodePreOrt = await tryCreateOnnxRuntimeNodeRunner(precomputeModelBytes, {
          modelProto: precomputeAudit.model,
          mode: "precompute",
          ortModule: opts.ortModule || null,
        });
        if (nodePreOrt) {
          precomputeModelDispose = () => nodePreOrt.dispose();
          precomputeModelRunner = nodePreOrt;
        }
      }
      if (!precomputeModelRunner) {
        const jsPre = createSimpleOnnxRunner(precomputeAudit.model, { mode: "precompute" });
        if (jsPre.supported) {
          precomputeModelRunner = {
            async run(inputs) {
              return jsPre.run(inputs, null);
            },
          };
        } else if (!disablePythonOrt && precomputeModelFilePath) {
          const pyPre = await tryCreatePythonOrtRunner(precomputeModelFilePath, precomputeAudit.model, {
            mode: "precompute",
          });
          if (pyPre.available) {
            precomputeModelDispose = () => pyPre.dispose();
            precomputeModelRunner = pyPre;
          }
        }
      }
      if (!precomputeModelRunner && !allowStaticModelFallback) {
        errors.push({
          code: "PRECOMPUTE_MODEL_UNVERIFIED",
          message: "precompute.onnx uses ops unsupported by pure-JS runner and no ONNX Runtime is available",
        });
        return report;
      }
    }

    // Unified 8 ms official physics frame + per-model self-chosen decision interval `stepDtMs` (default 16 ms).
    const physicsStepDtMs = ARENA_PHYSICS_STEP_DT_MS;
    const decisionStepDtMs = normalizeArenaModelStepDtMs(norm.stepDtMs, ARENA_DEFAULT_DECISION_STEP_DT_MS);
    const decisionStride = computeArenaDecisionStride(decisionStepDtMs, physicsStepDtMs);
    const effectiveDecisionSteps =
      Number.isFinite(rawSteps) && rawSteps > 0
        ? Math.max(1, Math.trunc(rawSteps))
        : Number.isFinite(rawDur) && rawDur > 0
          ? arenaDurationMsToSteps(rawDur, decisionStepDtMs)
          : DEFAULT_VERIFY_STEPS;
    report.steps = effectiveDecisionSteps;

    // Create live engine (`rekart_phys.wasm` primary or BYOE `kartsim` secondary) at unified 8 ms physics step.
    const explicitNativeOpt =
      typeof opts.nativeCoordinates === "boolean" ? opts.nativeCoordinates : null;
    const effectiveCoordinateFrame =
      normalizeArenaCoordinateFrame(norm.coordinateFrame, null) ||
      normalizeArenaCoordinateFrame(opts.coordinateFrame, null) ||
      (explicitNativeOpt === false ? "web-mirrored" : "native");
    const useNativeCoords = effectiveCoordinateFrame !== "web-mirrored";

    const engineBundle = await createLiveArenaTestEngine({
      engineId: norm.engineId,
      kartId: norm.kartId,
      packDir: opts.packDir || null,
      trackId: opts.trackId || null,
      dualBoostAuto: typeof norm.dualBoostAuto === "boolean" ? norm.dualBoostAuto : null,
      nativeCoordinates: useNativeCoords,
      stepDtMs: physicsStepDtMs,
      kartsimPath: opts.kartsimPath || null,
    });
    const { engine, staticGeometry, vehicleSpec, startPose, trackFromPack } = engineBundle;
    engineHandle = engine;
    const aiResetOpts = resolveArenaCarResetOptions({
      engineId: norm.engineId,
      startPose,
      fromByoaPack: Boolean(trackFromPack),
      standingStart: true,
    });

    const HOST_IPC_HARD_KILL_CEILING_MS = ciTimingTolerance ? 500 : 150;
    const EXTREME_SINGLE_STEP_HANG_MS = ciTimingTolerance ? 2000 : 120;
    const effectiveE2eHardKillMs = ciTimingTolerance
      ? Math.max(ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS, 100)
      : ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS;
    const policyIo = onnxAudit.summary;

    async function executeSingleRun(runLabel, { doWarmup = true, checkLatency = true } = {}) {
      const worker = createIsolatedSamplerClient({
        samplerPath: samplerFilePath,
        cwd: workerEmptyCwd,
        runTag: runLabel,
        vehicleSpec,
        hasPrecomputeModel: Boolean(precomputeModelRunner),
        obsInputs: policyIo.obsInputs,
        onPrecomputeModelRun: precomputeModelRunner
          ? async (inputs) => {
              const out = await precomputeModelRunner.run(inputs, null);
              return out.outputs || {};
            }
          : null,
      });

      try {
        await worker.init();
        const pre = await worker.precompute(staticGeometry);
        const sub = pre.subscribe || {
          dynamicObstacleTriangles: false,
          movableSurfaces: true,
          eventZones: true,
        };
        const readDyn = () =>
          typeof engine.getDynamicWorld === "function"
            ? engine.getDynamicWorld({
                includeObstacleTriangles: Boolean(sub.dynamicObstacleTriangles),
                includeMovableSurfaces: sub.movableSurfaces !== false,
                includeEventZones: sub.eventZones !== false,
                opponents: [],
              })
            : null;
        if (checkLatency && pre.precomputeMs > ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS) {
          errors.push({
            code: "SAMPLER_PRECOMPUTE_TIMEOUT",
            message: `sampler.precompute took ${pre.precomputeMs.toFixed(3)} ms (limit ${ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS} ms)`,
          });
        }
        if (pre.cacheBytes > ARENA_LIMITS.MAX_SAMPLER_STATIC_CACHE_BYTES) {
          errors.push({
            code: "SAMPLER_STATIC_CACHE_EXCEEDED",
            message: `sampler static cache (${pre.cacheBytes} bytes) exceeds ${Math.round(ARENA_LIMITS.MAX_SAMPLER_STATIC_CACHE_BYTES / (1024 * 1024))} MB limit`,
          });
        }

        // Brief warmup before timing so V8 JIT + lazy WASM BVH stabilize.
        if (doWarmup) {
          const wFrame = { ...engine.reset(aiResetOpts), timeMs: 0, stepDtMs: decisionStepDtMs };
          const wDyn = readDyn();
          for (let w = 0; w < 16; w += 1) {
            const wRes = await worker.sample(wFrame, [], wDyn);
            if (!wRes.ok) {
              errors.push({ code: wRes.code, message: wRes.message });
              return null;
            }
            if (!ciTimingTolerance && wRes.samplerMs > HOST_IPC_HARD_KILL_CEILING_MS) break;
            if (w >= 3 && wRes.samplerMs > effectiveE2eHardKillMs) break;
            if (activeModelRunner) await activeModelRunner.run(obsPayloadToRunnerInput(wRes.obs), null);
          }
        }

        let frame = { ...engine.reset(aiResetOpts), timeMs: 0 };
        let hiddenState = null;
        const samplerTimesMs = [];
        const modelTimesMs = [];
        const e2eTimesMs = [];
        const trace = [];
        let physicsStepsExecuted = 0;
        let maxObsBytes = 0;
        let maxHiddenBytes = 0;
        let hardKillTriggered = false;
        let e2eHardKillHits = 0;
        const requiredHardKillHits = ciTimingTolerance
          ? Math.min(effectiveDecisionSteps, 3)
          : effectiveDecisionSteps <= 2
            ? 1
            : 2;

        for (let stepIdx = 0; stepIdx < effectiveDecisionSteps; stepIdx += 1) {
          const dynWorld = readDyn();
          const modelFrame = { ...frame, stepDtMs: decisionStepDtMs };
          const sRes = await worker.sample(modelFrame, [], dynWorld);
          if (!sRes.ok) {
            errors.push({
              code: sRes.code || "SAMPLER_INVALID_RETURN",
              message: `Step ${stepIdx}: ${sRes.message}`,
            });
            return null;
          }

          const obsPayload = sRes.obs;
          const samplerMs =
            sRes.hostSampleMs > HOST_IPC_HARD_KILL_CEILING_MS
              ? Math.max(sRes.samplerMs, sRes.hostSampleMs)
              : sRes.samplerMs;

          if (obsPayload.totalBytes > maxObsBytes) maxObsBytes = obsPayload.totalBytes;
          const obsCheck = validateSamplerOutput(obsPayload, {
            maxObsBytes: ARENA_LIMITS.MAX_OBS_BYTES,
            io: policyIo,
          });
          if (!obsCheck.ok) {
            errors.push({ code: obsCheck.code, message: `Step ${stepIdx}: ${obsCheck.message}` });
            return null;
          }

          let actionMask = ARENA_CONTROL_BITS.UP;
          let modelMs = 0;
          if (activeModelRunner) {
            const out = await activeModelRunner.run(obsPayloadToRunnerInput(obsPayload), hiddenState);
            modelMs = out.elapsedMs;
            if (!out.logits || out.logits.length < 7) {
              errors.push({
                code: "MODEL_INVALID_OUTPUT",
                message: `Step ${stepIdx}: model must output >= 7 action logits, got ${out.logits ? out.logits.length : 0}`,
              });
              return null;
            }
            const logitsElemType = policyIo.primaryOutput ? policyIo.primaryOutput.elemType : 1;
            actionMask = logitsToActionMask7Bit(out.logits, logitsElemType);
            const nextHidden = out.hiddenStates || out.hiddenState || null;
            if (nextHidden) {
              hiddenState = nextHidden;
              const hBytes = computeHiddenStateBytes(hiddenState);
              if (hBytes > maxHiddenBytes) maxHiddenBytes = hBytes;
              if (hBytes > ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES) {
                errors.push({
                  code: "HIDDEN_STATE_TOO_LARGE",
                  message: `Step ${stepIdx}: recurrent state (${hBytes} bytes) exceeds ${Math.round(ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES / 1024)} KB limit`,
                });
                return null;
              }
            }
          }

          const e2eMs = samplerMs + modelMs;
          samplerTimesMs.push(samplerMs);
          if (activeModelRunner) modelTimesMs.push(modelMs);
          e2eTimesMs.push(e2eMs);

          // Unified E2E single-step hard kill (Route A: 60 ms @ 16 ms step)
          if (checkLatency && e2eMs > effectiveE2eHardKillMs) {
            e2eHardKillHits += 1;
            if (
              !hardKillTriggered &&
              (e2eMs > EXTREME_SINGLE_STEP_HANG_MS || e2eHardKillHits >= requiredHardKillHits)
            ) {
              hardKillTriggered = true;
              errors.push({
                code: "E2E_STEP_HARD_KILL",
                message: `Step ${stepIdx}: e2e step took ${e2eMs.toFixed(3)} ms (sampler=${samplerMs.toFixed(3)} ms, model=${modelMs.toFixed(3)} ms; hard kill ${ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS} ms)`,
              });
            }
          }

          for (let sub = 0; sub < decisionStride; sub += 1) {
            frame = engine.step(physicsStepDtMs, actionMask);
            physicsStepsExecuted += 1;
          }
          trace.push({
            step: stepIdx,
            obsBytes: obsPayload.totalBytes,
            obsSha256: hashObsPayload(obsPayload),
            actionMask,
            frame,
          });

          if (hardKillTriggered && stepIdx >= 2) {
            break;
          }
        }

        return {
          precomputeMs: pre.precomputeMs,
          precomputeModelInvoked: pre.precomputeModelInvoked,
          maxObsBytes,
          maxHiddenBytes,
          physicsStepsExecuted,
          samplerP50Ms: percentile(samplerTimesMs, 0.5),
          samplerP99Ms: percentile(samplerTimesMs, 0.99),
          samplerMaxMs: Math.max(0, ...samplerTimesMs),
          modelP50Ms: activeModelRunner ? percentile(modelTimesMs, 0.5) : null,
          modelP99Ms: activeModelRunner ? percentile(modelTimesMs, 0.99) : null,
          modelMaxMs: activeModelRunner ? Math.max(0, ...modelTimesMs) : null,
          e2eP50Ms: percentile(e2eTimesMs, 0.5),
          e2eP99Ms: percentile(e2eTimesMs, 0.99),
          e2eMaxMs: Math.max(0, ...e2eTimesMs),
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

    // Unified Route A E2E P99 gate (5.0 ms per decision, identical for every stepDtMs).
    const e2eP99Cap = ciTimingTolerance
      ? Math.max(ARENA_LIMITS.MAX_E2E_STEP_P99_MS, 45.0)
      : ARENA_LIMITS.MAX_E2E_STEP_P99_MS;
    const e2eP50CiCap = Math.max(ARENA_LIMITS.MAX_E2E_STEP_P99_MS * 2, 10.0);

    if (
      run1.e2eP99Ms > e2eP99Cap ||
      (ciTimingTolerance && run1.e2eP50Ms > e2eP50CiCap)
    ) {
      errors.push({
        code: "E2E_STEP_P99_EXCEEDED",
        message: `e2e P99 ${run1.e2eP99Ms.toFixed(3)} ms (samplerP99=${run1.samplerP99Ms.toFixed(3)} ms, modelP99=${run1.modelP99Ms !== null ? run1.modelP99Ms.toFixed(3) : "N/A"} ms) exceeds unified limit ${ARENA_LIMITS.MAX_E2E_STEP_P99_MS} ms`,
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
      wiringDiagnostics: engineBundle.wiringDiagnostics || null,
      coordinateFrame: effectiveCoordinateFrame,
      samplerFormat: norm.samplerFormat,
      runnerMode,
      physicsStepDtMs,
      stepDtMs: decisionStepDtMs,
      decisionStepDtMs,
      decisionStride,
      stepsExecuted: run1.trace.length,
      physicsStepsExecuted: run1.physicsStepsExecuted,
      precomputeMs: Number(run1.precomputeMs.toFixed(3)),
      precomputeModelInvoked: run1.precomputeModelInvoked,
      samplerP50Ms: Number(run1.samplerP50Ms.toFixed(4)),
      samplerP99Ms: Number(run1.samplerP99Ms.toFixed(4)),
      samplerMaxMs: Number(run1.samplerMaxMs.toFixed(4)),
      modelP50Ms: run1.modelP50Ms !== null ? Number(run1.modelP50Ms.toFixed(4)) : null,
      modelP99Ms: run1.modelP99Ms !== null ? Number(run1.modelP99Ms.toFixed(4)) : null,
      modelMaxMs: run1.modelMaxMs !== null ? Number(run1.modelMaxMs.toFixed(4)) : null,
      e2eP50Ms: Number(run1.e2eP50Ms.toFixed(4)),
      e2eP99Ms: Number(run1.e2eP99Ms.toFixed(4)),
      e2eMaxMs: Number(run1.e2eMaxMs.toFixed(4)),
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
      samplerFormat: norm.samplerFormat,
      samplerIsolatedProcess: true,
    };

    // Run 2 (bit-for-bit determinism replay check on a fresh cold worker — does not re-enforce latency)
    if (run1.trace.length === effectiveDecisionSteps) {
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
    if (typeof precomputeModelDispose === "function") {
      try {
        await precomputeModelDispose();
      } catch {
        // ignore
      }
    }
    if (typeof activeModelDispose === "function") {
      try {
        await activeModelDispose();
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
    steps: null,
    blacklistPath: null,
    officialHashesPath: null,
    noDefaultByoa: false,
    staticOnly: false,
    allowStaticModelFallback: false,
    preferPureJsOnnx: false,
    engineId: null,
    coordinateFrame: null,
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
    else if (a === "--pure-js") args.preferPureJsOnnx = true;
    else if (a === "--steps" && argv[i + 1]) args.steps = Number(argv[++i]);
    else if (a === "--pack" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--track" && argv[i + 1]) args.trackId = argv[++i];
    else if (a === "--blacklist" && argv[i + 1]) args.blacklistPath = argv[++i];
    else if (a === "--official-hashes" && argv[i + 1]) args.officialHashesPath = argv[++i];
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--coordinate-frame" && argv[i + 1]) args.coordinateFrame = String(argv[++i]).trim();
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
  --steps <N>                     Model decision steps for live rollout (unified ${ARENA_PHYSICS_STEP_DT_MS}ms physics; default: ${DEFAULT_VERIFY_STEPS}, ~${(DEFAULT_VERIFY_DURATION_MS / 1000).toFixed(1)}s @ 16ms)
  --pack <dir>                    Optional BYOA cache dir to load real kart/track physics
  --track <trackId>               Track ID inside --pack (default: pack default)
  --blacklist <json>              Additional/override banned kartId JSON blacklist
  --official-hashes <json>        Override official-hashes.json manifest path
  --no-default-byoa               Disable automatic loading of default BYOA blacklist & official hashes
  --static-only                   Allow static-only audit of sampler.wasm (reports PASS (STATIC-ONLY))
  --allow-static-model-fallback   Allow live sampler check when ONNX ops lack pure-JS/ORT execution
  --engine <id>                   Require engineId ("rekart_phys" | "kartsim")
  --coordinate-frame <frame>      Override observation coordinate frame ("native" | "web-mirrored") when omitted in manifest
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
    ...(args.steps !== null ? { steps: args.steps } : {}),
    packDir: args.packDir,
    trackId: args.trackId,
    blacklist,
    officialHashes,
    noDefaultByoa: args.noDefaultByoa,
    staticOnly: args.staticOnly,
    allowStaticModelFallback: args.allowStaticModelFallback,
    preferPureJsOnnx: args.preferPureJsOnnx,
    engineId: args.engineId,
    coordinateFrame: args.coordinateFrame || undefined,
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
    if (p.onnxAudit.skipped) {
      console.log(`  onnxAudit   : SKIPPED (${p.onnxAudit.reason || "tas-replay"})`);
    } else if (p.onnxAudit.summary) {
      const o = p.onnxAudit.summary;
      console.log(
        `  onnxAudit   : ${p.onnxAudit.ok ? "OK" : "FAIL"} (opset=${o.opsetImports.map((x) => x.version).join(",")}, macs=${o.totalMacs}, h_state=${o.hiddenStateBytes} B, ops=[${o.opTypes.join(",")}])`
      );
    } else {
      console.log(`  onnxAudit   : ${p.onnxAudit.ok ? "OK" : "FAIL"}`);
    }
    if (p.tasReplay) {
      const ts = p.tasReplay.timingSummary;
      console.log(
        `  tasReplay   : ${p.tasReplay.ok ? "OK" : "FAIL"} (files=${p.tasReplay.fileCount}, timing=${ts ? formatTasTimingLabel(ts) : "n/a"}, steps=${ts ? ts.stepCount : 0}, actionEvents=${Boolean(ts && ts.hasActionEvents)})`
      );
    }
    if (report.metrics && report.metrics.submissionKind === "tas") {
      const mt = report.metrics;
      console.log(
        `  liveRollout : ${p.liveRollout.ok ? "OK" : "FAIL"} (${mt.stepsExecuted} steps, timing=${mt.timingLabel || "custom"}, track=${mt.trackId}, finished=${mt.finished}, finishMs=${mt.finishTimeMs ?? "-"}, wall=${mt.evalWallMs}ms, finalSpeed=${mt.finalSpeedKmh} km/h)`
      );
    } else if (report.metrics) {
      const mt = report.metrics;
      const modelP99Label = mt.modelP99Ms !== null ? `${mt.modelP99Ms}ms` : "N/A(static-fallback)";
      const e2eP99Label = mt.e2eP99Ms !== null ? `${mt.e2eP99Ms}ms` : "N/A(static-fallback)";
      console.log(
        `  liveRollout : ${p.liveRollout.ok ? "OK" : "FAIL"} (${mt.stepsExecuted} steps @ ${mt.stepDtMs}ms, runtime=${mt.runnerMode}, sampler=${mt.samplerFormat}, track=${mt.trackId}, pre=${mt.precomputeMs}ms, samplerP99=${mt.samplerP99Ms}ms, modelP99=${modelP99Label}, e2eP99=${e2eP99Label}, obs=${mt.obsBytesObserved} B, finalSpeed=${mt.finalSpeedKmh} km/h)`
      );
    } else if (p.liveRollout.status) {
      console.log(`  liveRollout : ${p.liveRollout.ok ? "SKIPPED" : "FAIL"} (${p.liveRollout.status})`);
    }
    console.log(
      `  determinism : ${p.determinism.ok ? (p.determinism.status === "static-only-skipped" ? "SKIPPED" : "OK") : "FAIL"}${p.determinism.stepsMatched ? ` (${p.determinism.stepsMatched}/${p.determinism.stepsChecked || report.steps} bit-exact)` : ""}`
    );
    if (report.ok && report.metrics && report.metrics.submissionKind !== "tas" && report.metrics.stepsExecuted <= DEFAULT_VERIFY_STEPS * 2) {
      console.log(
        `  note        : verify is a ${report.metrics.stepsExecuted}-step (~${((report.metrics.stepsExecuted * report.metrics.stepDtMs) / 1000).toFixed(1)}s) compliance & budget smoke check only; to test full-lap completion, run \`rekart-arena replay --submission ${report.target} --pack ./.rekart-arena-cache --track village_R01 --steps ${RECOMMENDED_FULL_LAP_STEPS} --no-serve --json\`.`
      );
    }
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
