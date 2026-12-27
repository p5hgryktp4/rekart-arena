#!/usr/bin/env node
/*
 * ReKart Arena — 1-Car-1-Sandbox Isolated Worker Process (`D-REKART-ARENA-V2`).
 *
 * Runs ONE competitor car controller inside a dedicated child OS process with:
 *   - Stripped environment variables and isolated empty working directory
 *   - Narrow length-prefixed JSON IPC over stdin/stdout (stdout hijacked so bot
 *     `console.log` cannot corrupt framing)
 *   - Data-First in-sandbox pure-physics TrackWorld (`RKW3`) + DynamicWorld (`RKD1`)
 *     and optional zero-IPC lazy-BVH geometry helpers (all-hits, non-ray, branching graph)
 *   - Output constrained to a single 7-bit control mask (0..127) per 16ms step
 *
 * Zero external dependencies; Node.js built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createSandboxWorldQueryEngine,
  decodeDynamicWorldBinary,
  decodeTrackWorldBinary,
  normalizePrecomputeResult,
} from "../../WebClient/public/engine/arena-world-geometry.js";
import {
  ARENA_LIMITS,
  scanSamplerSource,
  validateManifest,
} from "../cli/submission-spec.mjs";
import { auditOnnxModel } from "../cli/onnx-static-audit.mjs";
import {
  computeHiddenStateBytes,
  createUnifiedOnnxRunner,
  extractSamplerOutput,
  logitsToActionMask7Bit,
  obsPayloadToRunnerInput,
  validateSamplerOutput,
} from "../cli/onnx-runtime-bridge.mjs";
import { createWasiSamplerHandle } from "../cli/wasi-sampler-runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Capture tamper-proof monotonic clock before any competitor code loads.
const perfNow = performance.now.bind(performance);
const BITS = Object.freeze({
  UP: 1 << 0,
  DOWN: 1 << 1,
  LEFT: 1 << 2,
  RIGHT: 1 << 3,
  SHIFT: 1 << 4,
  CTRL: 1 << 5,
  EXCEED_X: 1 << 6,
  MASK: 0x7f,
});

const MAX_HOST_FRAME_BYTES = 128 * 1024 * 1024;
const MAX_OBS_BYTES = ARENA_LIMITS.MAX_OBS_BYTES;
const MAX_HIDDEN_STATE_BYTES = ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES;
const MAX_STATIC_CACHE_BYTES = ARENA_LIMITS.MAX_SAMPLER_STATIC_CACHE_BYTES;
const MAX_PRECOMPUTE_MS = ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS;

// Capture private raw stdout writer before redirecting console/stdout to stderr.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => process.stderr.write(...args);
console.log = (...args) => process.stderr.write(`${args.join(" ")}\n`);
console.info = (...args) => process.stderr.write(`${args.join(" ")}\n`);

function writeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  rawStdoutWrite(Buffer.concat([header, payload]));
}

function writeRawBytes(buf) {
  rawStdoutWrite(buf);
}

let rxBuffer = Buffer.alloc(0);
let nextReqId = 1;
const pendingQueries = new Map();
let botStepFn = null;
let botInitMeta = null;
let hostileSpec = null;
let loadedTrackWorld = null;
let localWorldEngine = createSandboxWorldQueryEngine(null);
let workerSubscribe = {
  dynamicObstacleTriangles: false,
  movableSurfaces: true,
  eventZones: true,
};

function sendGeometryQuery(method, args = {}) {
  const reqId = nextReqId++;
  return new Promise((resolve, reject) => {
    pendingQueries.set(reqId, { resolve, reject });
    writeFrame({ type: "query", reqId, method, args });
  });
}

function hasLocalWorld() {
  return loadedTrackWorld !== null;
}

const queryContext = Object.freeze({
  LAYER: localWorldEngine.LAYER,
  SURFACE_CODE: localWorldEngine.SURFACE_CODE,
  SPECIAL_SURFACE: localWorldEngine.SPECIAL_SURFACE,
  SURFACE_EVENT: localWorldEngine.SURFACE_EVENT,
  RAIL_SURFACE: localWorldEngine.RAIL_SURFACE,
  RAY_FLAGS: localWorldEngine.RAY_FLAGS,
  queryRaysBatch(origins, dirs, maxDist, optsOrFlags = 0) {
    if (hasLocalWorld()) return localWorldEngine.queryRaysBatch(origins, dirs, maxDist, optsOrFlags);
    return sendGeometryQuery("queryRaysBatch", { origins, dirs, maxDist, flags: optsOrFlags });
  },
  queryRaysAllBatch(origins, dirs, maxDist, opts = {}) {
    return localWorldEngine.queryRaysAllBatch(origins, dirs, maxDist, opts);
  },
  queryHeightfieldBatch(points, options = {}) {
    if (hasLocalWorld()) return localWorldEngine.queryHeightfieldBatch(points, options);
    return sendGeometryQuery("queryHeightfieldBatch", { points, options });
  },
  queryAabbTriangles(min, max, opts = {}) {
    return localWorldEngine.queryAabbTriangles(min, max, opts);
  },
  querySphereOverlap(center, radius, opts = {}) {
    return localWorldEngine.querySphereOverlap(center, radius, opts);
  },
  queryNearestPoint(point, opts = {}) {
    return localWorldEngine.queryNearestPoint(point, opts);
  },
  queryCourseNearest(point, opts = {}) {
    if (hasLocalWorld()) return localWorldEngine.queryCourseNearest(point, opts);
    return sendGeometryQuery("queryCourseNearest", { point });
  },
  queryCourseGraph() {
    return localWorldEngine.queryCourseGraph();
  },
  getStaticGeometry() {
    if (hasLocalWorld()) return localWorldEngine.getStaticGeometry();
    return sendGeometryQuery("getStaticGeometry", {});
  },
  getTrackWorld() {
    return localWorldEngine.getTrackWorld();
  },
  getDynamicWorld() {
    return localWorldEngine.getDynamicWorld();
  },
});

const syncQueryFds = (() => {
  const raw = String(process.env.REKART_SANDBOX_SYNC_QUERY_FDS || "").trim();
  if (!raw) return null;
  const parts = raw.split(",").map((v) => Number.parseInt(v, 10));
  if (parts.length !== 2 || !Number.isInteger(parts[0]) || !Number.isInteger(parts[1])) {
    return null;
  }
  return { rxFd: parts[0], txFd: parts[1] };
})();

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    try {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset, null);
      if (written <= 0) {
        throw new Error("sync IPC write returned 0 bytes");
      }
      offset += written;
    } catch (err) {
      if (err && (err.code === "EAGAIN" || err.code === "EINTR")) continue;
      throw err;
    }
  }
}

function readExactSync(fd, byteCount) {
  const out = Buffer.allocUnsafe(byteCount);
  let offset = 0;
  while (offset < byteCount) {
    try {
      const n = fs.readSync(fd, out, offset, byteCount - offset, null);
      if (n === 0) {
        throw new Error("sync IPC pipe closed unexpectedly");
      }
      offset += n;
    } catch (err) {
      if (err && (err.code === "EAGAIN" || err.code === "EINTR")) continue;
      throw err;
    }
  }
  return out;
}

function sendGeometryQuerySync(method, args = {}) {
  if (!syncQueryFds) {
    throw new Error("synchronous geometry query channel is unavailable");
  }
  const reqId = nextReqId++;
  const payload = Buffer.from(JSON.stringify({ type: "query", reqId, method, args }), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  writeAllSync(syncQueryFds.txFd, Buffer.concat([header, payload]));

  const respHdr = readExactSync(syncQueryFds.rxFd, 4);
  const respLen = respHdr.readUInt32BE(0);
  if (respLen === 0 || respLen > MAX_HOST_FRAME_BYTES) {
    throw new Error(`invalid sync query response length ${respLen}`);
  }
  const respBuf = readExactSync(syncQueryFds.rxFd, respLen);
  const resp = JSON.parse(respBuf.toString("utf8"));
  if (!resp || resp.type !== "query_result" || resp.reqId !== reqId) {
    throw new Error("mismatched sync query response");
  }
  if (!resp.ok) {
    throw new Error(String(resp.error || "query failed"));
  }
  return resp.result;
}

const syncQueryContext = Object.freeze({
  queryRaysBatch(origins, dirs, maxDist, flags = 0) {
    return sendGeometryQuerySync("queryRaysBatch", { origins, dirs, maxDist, flags });
  },
  queryHeightfieldBatch(points, options = {}) {
    return sendGeometryQuerySync("queryHeightfieldBatch", { points, options });
  },
  queryCourseNearest(point) {
    return sendGeometryQuerySync("queryCourseNearest", { point });
  },
  getStaticGeometry() {
    return sendGeometryQuerySync("getStaticGeometry", {});
  },
});

function normalizeSubmissionRelPath(rawRel) {
  const cleaned = String(rawRel || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!cleaned || cleaned.endsWith("/")) return null;
  const parts = cleaned.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`unsafe submission relative path "${rawRel}"`);
    }
  }
  return parts.join("/");
}

function resolveSafeSubpath(baseDir, relPath) {
  const normalized = normalizeSubmissionRelPath(relPath);
  if (!normalized) {
    throw new Error(`invalid submission path "${relPath}"`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, normalized);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  if (!resolvedTarget.startsWith(prefix)) {
    throw new Error(`submission path escapes root directory: "${relPath}"`);
  }
  return resolvedTarget;
}

function deepFreezeJson(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) deepFreezeJson(obj[i]);
    return Object.freeze(obj);
  }
  for (const val of Object.values(obj)) {
    deepFreezeJson(val);
  }
  return Object.freeze(obj);
}

function unwrapSubmissionSamplerModule(mod) {
  if (typeof mod.createSampler === "function") {
    const inst = mod.createSampler();
    if (!inst || typeof inst.sample !== "function") {
      throw new Error("createSampler() must return an object with sample(frameState, queries, opponents, dynamicWorld)");
    }
    return {
      precompute: (geo, veh, ctx) =>
        typeof inst.precompute === "function" ? inst.precompute(geo, veh, ctx) : undefined,
      sample: (frame, queries, opponents, dyn) => inst.sample(frame, queries, opponents, dyn),
    };
  }
  if (typeof mod.sample !== "function") {
    throw new Error('sampler.mjs must export function "sample(frameState, queries, opponents, dynamicWorld)"');
  }
  return {
    precompute: (geo, veh, ctx) =>
      typeof mod.precompute === "function" ? mod.precompute(geo, veh, ctx) : undefined,
    sample: (frame, queries, opponents, dyn) => mod.sample(frame, queries, opponents, dyn),
  };
}

function buildZipEntryMap(rawEntries) {
  const entries = new Map();
  for (const [rawName, u8] of Object.entries(rawEntries)) {
    if (rawName.endsWith("/")) continue;
    const norm = normalizeSubmissionRelPath(rawName);
    if (!norm) continue;
    entries.set(norm, u8 instanceof Uint8Array ? u8 : new Uint8Array(u8));
  }
  if (!entries.has("manifest.json")) {
    const manifestKeys = [...entries.keys()].filter(
      (k) => k.endsWith("/manifest.json") && k.split("/").length === 2
    );
    if (manifestKeys.length === 1) {
      const prefix = `${manifestKeys[0].split("/")[0]}/`;
      const stripped = new Map();
      for (const [k, v] of entries.entries()) {
        if (k.startsWith(prefix)) {
          stripped.set(k.slice(prefix.length), v);
        }
      }
      return stripped;
    }
  }
  return entries;
}

function extractManifestIoHints(manifestObj) {
  const m = manifestObj && typeof manifestObj.model === "object" ? manifestObj.model : null;
  if (!m) return null;
  if (!m.obsInputs && !m.hiddenInputs && !m.statePairs) return null;
  return {
    obsInputs: Array.isArray(m.obsInputs) ? m.obsInputs : null,
    hiddenInputs: Array.isArray(m.hiddenInputs) ? m.hiddenInputs : null,
    statePairs: Array.isArray(m.statePairs)
      ? m.statePairs.map((p) =>
          Array.isArray(p) ? { in: p[0], out: p[1] } : { in: p.in || p.input, out: p.out || p.output }
        )
      : null,
  };
}

function resolveManifestPrecomputeModelRel(manifestObj) {
  if (!manifestObj || typeof manifestObj !== "object") return null;
  if (typeof manifestObj.precomputeModel === "string" && manifestObj.precomputeModel.trim()) {
    return normalizeSubmissionRelPath(manifestObj.precomputeModel.trim());
  }
  if (manifestObj.precomputeModel && typeof manifestObj.precomputeModel === "object") {
    const p = String(manifestObj.precomputeModel.path || manifestObj.precomputeModel.entry || "").trim();
    return p ? normalizeSubmissionRelPath(p) : null;
  }
  if (manifestObj.model && typeof manifestObj.model === "object" && typeof manifestObj.model.precomputePath === "string") {
    return normalizeSubmissionRelPath(manifestObj.model.precomputePath.trim());
  }
  return null;
}

async function initializeSubmissionBot(spec, staticGeometry, vehicleSpec = null) {
  let manifestObj;
  let samplerMod = null;
  let samplerWasmBytes = null;
  let modelBytes;
  let precomputeModelBytes = null;

  if (spec.kind === "submission-zip") {
    let zipU8;
    if (typeof spec.zipBase64 === "string" && spec.zipBase64.length > 0) {
      const buf = Buffer.from(spec.zipBase64, "base64");
      zipU8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } else if (typeof spec.zipPath === "string" && spec.zipPath.length > 0) {
      const buf = fs.readFileSync(spec.zipPath);
      zipU8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      throw new Error("submission-zip requires zipBase64 or zipPath");
    }

    const fflateUrl = pathToFileURL(
      path.resolve(__dirname, "..", "..", "WebClient", "public", "vendor", "fflate.js")
    ).href;
    const { unzipSync } = await import(fflateUrl);
    let entries;
    try {
      entries = buildZipEntryMap(unzipSync(zipU8));
    } finally {
      // Zeroize raw archive bytes in RAM immediately after in-memory extraction.
      zipU8.fill(0);
    }

    const manifestBytes = entries.get("manifest.json");
    if (!manifestBytes) {
      throw new Error("submission-zip missing manifest.json");
    }
    manifestObj = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
    const manCheck = validateManifest(manifestObj);
    if (!manCheck.ok) {
      const first = manCheck.errors[0];
      throw new Error(`Invalid manifest.json: ${(first && first.code) || "INVALID_MANIFEST"} - ${(first && first.message) || ""}`);
    }
    const norm = manCheck.normalized;
    const samplerRel = normalizeSubmissionRelPath(norm.samplerPath);
    const modelRel = normalizeSubmissionRelPath(norm.modelPath);
    const preModelRel = norm.precomputeModelPath ? normalizeSubmissionRelPath(norm.precomputeModelPath) : null;
    const samplerBytes = entries.get(samplerRel);
    const rawModelBytes = entries.get(modelRel);
    if (!samplerBytes) {
      throw new Error(`submission-zip missing sampler "${samplerRel}"`);
    }
    if (!rawModelBytes) {
      throw new Error(`submission-zip missing model "${modelRel}"`);
    }
    if (preModelRel) {
      precomputeModelBytes = entries.get(preModelRel) || null;
      if (!precomputeModelBytes) {
        throw new Error(`submission-zip missing precomputeModel "${preModelRel}"`);
      }
    }
    // Enforce JS source static security scan on ALL .mjs/.js/.cjs entries BEFORE importing any code!
    for (const [entryRel, entryBytes] of entries.entries()) {
      const low = entryRel.toLowerCase();
      if (low.endsWith(".mjs") || low.endsWith(".js") || low.endsWith(".cjs")) {
        const scan = scanSamplerSource(Buffer.from(entryBytes).toString("utf8"), entryRel);
        if (!scan.ok) {
          const first = scan.errors[0];
          throw new Error(`Blocked sampler source "${entryRel}": ${(first && first.code) || "FORBIDDEN_SAMPLER_IMPORT"} - ${(first && first.message) || ""}`);
        }
      }
    }
    modelBytes = rawModelBytes;
    if (samplerRel.toLowerCase().endsWith(".wasm")) {
      samplerWasmBytes = samplerBytes;
    } else {
      // Defer importing sampler.mjs until AFTER ONNX static audits pass below.
      spec._deferredSamplerDataUrl = `data:text/javascript;base64,${Buffer.from(samplerBytes).toString("base64")}`;
    }
    spec._normalizedIoHints = norm.modelIoHints || null;
  } else {
    const dirPath = path.resolve(String(spec.dirPath || spec.path || ""));
    if (!dirPath) {
      throw new Error("submission-dir requires dirPath");
    }
    const manifestPath = resolveSafeSubpath(dirPath, "manifest.json");
    manifestObj = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const manCheck = validateManifest(manifestObj);
    if (!manCheck.ok) {
      const first = manCheck.errors[0];
      throw new Error(`Invalid manifest.json: ${(first && first.code) || "INVALID_MANIFEST"} - ${(first && first.message) || ""}`);
    }
    const norm = manCheck.normalized;
    const samplerRel = norm.samplerPath;
    const modelRel = norm.modelPath;
    const preModelRel = norm.precomputeModelPath || null;
    const samplerPath = resolveSafeSubpath(dirPath, samplerRel);
    const modelPath = resolveSafeSubpath(dirPath, modelRel);
    modelBytes = new Uint8Array(fs.readFileSync(modelPath));
    if (preModelRel) {
      const prePath = resolveSafeSubpath(dirPath, preModelRel);
      precomputeModelBytes = new Uint8Array(fs.readFileSync(prePath));
    }
    // Recursively walk dirPath (rejecting symlinks) and scan EVERY .mjs/.js/.cjs file
    // so sibling relative imports (e.g. `import "./helper.mjs"`) cannot smuggle forbidden imports!
    const scanDirRecursive = (curDir, relPrefix = "") => {
      const dirEntries = fs.readdirSync(curDir, { withFileTypes: true });
      for (const ent of dirEntries) {
        const full = path.join(curDir, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isSymbolicLink()) {
          throw new Error(`Symlink forbidden inside submission-dir: "${rel}"`);
        }
        if (ent.isDirectory()) {
          scanDirRecursive(full, rel);
        } else if (ent.isFile()) {
          const low = ent.name.toLowerCase();
          if (low.endsWith(".mjs") || low.endsWith(".js") || low.endsWith(".cjs")) {
            const srcText = fs.readFileSync(full, "utf8");
            const scan = scanSamplerSource(srcText, rel);
            if (!scan.ok) {
              const first = scan.errors[0];
              throw new Error(`Blocked sampler source "${rel}": ${(first && first.code) || "FORBIDDEN_SAMPLER_IMPORT"} - ${(first && first.message) || ""}`);
            }
          }
        }
      }
    };
    scanDirRecursive(dirPath);
    if (String(samplerRel).toLowerCase().endsWith(".wasm")) {
      samplerWasmBytes = new Uint8Array(fs.readFileSync(samplerPath));
    } else {
      spec._deferredSamplerFileUrl = pathToFileURL(samplerPath).href;
    }
    spec._normalizedIoHints = norm.modelIoHints || null;
  }

  // Mandatory fail-closed ONNX static security & compute audit INSIDE the TEE sandbox
  // BEFORE creating any ONNX Runtime session (blocks data_location=1 external-data file reads,
  // custom domains, Loop/Scan/Einsum/FunctionProto, dynamic shapes, >100M MACs, >256KB obs, >64KB state).
  const ioHints = spec._normalizedIoHints || extractManifestIoHints(manifestObj);
  const policyAudit = auditOnnxModel(modelBytes, { mode: "policy", ioHints });
  if (!policyAudit.ok) {
    const first = policyAudit.errors[0];
    throw new Error(`ONNX policy audit failed: ${(first && first.code) || "ONNX_AUDIT_FAILED"} - ${(first && first.message) || ""}`);
  }
  let precomputeAudit = null;
  if (precomputeModelBytes) {
    precomputeAudit = auditOnnxModel(precomputeModelBytes, { mode: "precompute" });
    if (!precomputeAudit.ok) {
      const first = precomputeAudit.errors[0];
      throw new Error(`precompute.onnx audit failed: ${(first && first.code) || "ONNX_AUDIT_FAILED"} - ${(first && first.message) || ""}`);
    }
  }

  const modelRunner = await createUnifiedOnnxRunner(modelBytes, {
    ...spec,
    modelProto: policyAudit.model,
    mode: "policy",
    ioHints,
  });

  let precomputeModelRunner = null;
  if (precomputeModelBytes) {
    precomputeModelRunner = await createUnifiedOnnxRunner(precomputeModelBytes, {
      ...spec,
      modelProto: precomputeAudit ? precomputeAudit.model : undefined,
      mode: "precompute",
    });
  }

  if (!samplerWasmBytes) {
    const importUrl = spec._deferredSamplerDataUrl || spec._deferredSamplerFileUrl;
    samplerMod = await import(importUrl);
  }

  const sampler = samplerWasmBytes
    ? await createWasiSamplerHandle(samplerWasmBytes, {
        obsInputs: modelRunner.io ? modelRunner.io.obsInputs : null,
      })
    : unwrapSubmissionSamplerModule(samplerMod);

  const activeWorld = loadedTrackWorld || staticGeometry || null;
  if (!hasLocalWorld() && activeWorld) {
    loadedTrackWorld = activeWorld;
    localWorldEngine = createSandboxWorldQueryEngine(activeWorld);
  }

  const frozenVehicleSpec = vehicleSpec ? deepFreezeJson(vehicleSpec) : null;
  let precomputeActive = true;
  let precomputeInvoked = false;
  let precomputeOutputBytes = 0;
  let inFlightPrecomputePromise = null;
  const precomputeCtx = Object.freeze({
    hasPrecomputeModel: Boolean(precomputeModelRunner),
    async runPrecomputeModel(inputs) {
      if (!precomputeModelRunner) {
        throw new Error("No precomputeModel is declared in manifest.json");
      }
      if (!precomputeActive) {
        throw new Error("runPrecomputeModel() may only be called during precompute()");
      }
      if (precomputeInvoked) {
        throw new Error("runPrecomputeModel() may only be invoked once per track");
      }
      precomputeInvoked = true;
      const runPromise = (async () => {
        const out = await precomputeModelRunner.run(inputs, null);
        const outputs = out && out.outputs ? out.outputs : {};
        for (const v of Object.values(outputs)) {
          if (ArrayBuffer.isView(v)) precomputeOutputBytes += v.byteLength;
        }
        if (precomputeOutputBytes > MAX_STATIC_CACHE_BYTES) {
          throw new Error(`precompute.onnx output ${precomputeOutputBytes}B exceeded ${MAX_STATIC_CACHE_BYTES}B limit`);
        }
        return outputs;
      })();
      inFlightPrecomputePromise = runPromise;
      try {
        return await runPromise;
      } finally {
        if (inFlightPrecomputePromise === runPromise) inFlightPrecomputePromise = null;
      }
    },
  });

  const preStartMs = perfNow();
  let preRes;
  try {
    preRes = await sampler.precompute(activeWorld, frozenVehicleSpec, precomputeCtx);
    // Ensure any unawaited precompute.onnx call settles INSIDE the timed 5s/128MB budget!
    if (inFlightPrecomputePromise) {
      await inFlightPrecomputePromise;
    }
  } finally {
    precomputeActive = false;
    if (inFlightPrecomputePromise) {
      try {
        await inFlightPrecomputePromise;
      } catch {
        // ignore
      }
    }
    if (precomputeModelRunner && typeof precomputeModelRunner.dispose === "function") {
      try {
        await precomputeModelRunner.dispose();
      } catch {
        // ignore
      }
    }
  }
  const preElapsedMs = perfNow() - preStartMs;
  if (preElapsedMs > MAX_PRECOMPUTE_MS) {
    throw new Error(`sampler precompute ${preElapsedMs.toFixed(1)}ms exceeded ${MAX_PRECOMPUTE_MS}ms limit`);
  }
  const { cacheBytes, subscribe } = normalizePrecomputeResult(preRes);
  const effectiveCacheBytes = Math.max(cacheBytes, precomputeOutputBytes);
  if (effectiveCacheBytes > MAX_STATIC_CACHE_BYTES) {
    throw new Error(`sampler static cache ${effectiveCacheBytes}B exceeded ${MAX_STATIC_CACHE_BYTES}B limit`);
  }
  workerSubscribe = subscribe;

  // Step-0 hiddenState starts null; `createUnifiedOnnxRunner` deterministically zero-initializes
  // ALL recurrent state inputs (`h_in`, `c_in`, etc.) with exact ONNX dims & native dtype!
  let hiddenState = null;

  return async function stepSubmission(frame, opponents, _ctx, _stepIndex, dynamicWorld) {
    const safeOpps = Array.isArray(opponents) ? opponents : [];
    const dyn = dynamicWorld || {
      schema: "rekart-arena-dynamic-world/v1",
      timeMs: Number(frame && frame.timeMs) || 0,
      opponents: safeOpps,
      dynamicObstacles: { count: 0, items: [], hasTriangles: false, triangles: null, velocities: null, obstacleIds: null },
      movableSurfaces: null,
      eventZones: null,
    };
    dyn.opponents = safeOpps;
    localWorldEngine.setDynamicWorld(dyn);

    const activeQueries = hasLocalWorld() ? localWorldEngine : syncQueryContext;
    const rawSample = await sampler.sample(frame, activeQueries, safeOpps, dyn);
    const obsPayload = extractSamplerOutput(rawSample);
    const check = validateSamplerOutput(obsPayload, {
      maxObsBytes: MAX_OBS_BYTES,
      io: modelRunner.io || null,
    });
    if (!check.ok) {
      throw new Error(check.message);
    }

    const out = await modelRunner.run(obsPayloadToRunnerInput(obsPayload), hiddenState);
    if (!out || !out.logits || out.logits.length < 7) {
      throw new Error("ONNX model must emit at least 7 action logits");
    }
    const nextHidden = out.hiddenStates || out.hiddenState || null;
    if (nextHidden) {
      const hBytes = computeHiddenStateBytes(nextHidden);
      if (hBytes > MAX_HIDDEN_STATE_BYTES) {
        throw new Error(`hidden state ${hBytes}B exceeded ${MAX_HIDDEN_STATE_BYTES}B limit`);
      }
      hiddenState = nextHidden;
    }
    const logitsElemType = modelRunner.io && modelRunner.io.primaryOutput ? modelRunner.io.primaryOutput.elemType : 1;
    return logitsToActionMask7Bit(out.logits, logitsElemType);
  };
}

function createBuiltinPolicy(policyName, params = {}) {
  let cachedStaticGeom = null;
  let probedQueries = false;

  switch (policyName) {
    case "straight":
      return () => BITS.UP;

    case "stall":
      return () => 0;

    case "steer_left":
      return (_frame, _opponents, _ctx, stepIndex) =>
        stepIndex >= (Number(params.turnAfterStep) || 6) ? (BITS.UP | BITS.LEFT) : BITS.UP;

    case "steer_right":
      return (_frame, _opponents, _ctx, stepIndex) =>
        stepIndex >= (Number(params.turnAfterStep) || 6) ? (BITS.UP | BITS.RIGHT) : BITS.UP;

    case "drift_demo":
      return (_frame, _opponents, _ctx, stepIndex) => {
        if (stepIndex < 10) return BITS.UP;
        if (stepIndex < 18) return BITS.UP | BITS.LEFT | BITS.SHIFT | BITS.EXCEED_X;
        if (stepIndex < 24) return BITS.UP | BITS.RIGHT;
        return BITS.UP | BITS.CTRL;
      };

    case "course_follower":
      return async (frame, _opponents, ctx, stepIndex) => {
        const nearest = await ctx.queryCourseNearest(frame.position);
        if (stepIndex === 0) {
          await ctx.queryRaysBatch(
            [[frame.position[0], frame.position[1], frame.position[2] + 2]],
            [[0, 0, -1]],
            20
          );
        }
        const pt = nearest && Array.isArray(nearest.point) ? nearest.point : frame.position;
        const dx = (Number(pt[0]) || 0) - (Number(frame.position[0]) || 0);
        const dy = (Number(pt[1]) || 0) - (Number(frame.position[1]) || 0);
        const dz = (Number(pt[2]) || 0) - (Number(frame.position[2]) || 0);
        let mask = BITS.UP;
        // Native basis: frame.right = up x forward points to the kart's LEFT
        // (bodyToWorld = [right, -forward, up], det = +1), so +dot(delta, right) means steer LEFT.
        const leftAxis = Array.isArray(frame.right) ? frame.right : [1, 0, 0];
        const lateralErrLeft = dx * leftAxis[0] + dy * leftAxis[1] + dz * leftAxis[2];
        if (lateralErrLeft > 0.35) mask |= BITS.LEFT;
        else if (lateralErrLeft < -0.35) mask |= BITS.RIGHT;
        return mask;
      };

    case "query_probe":
      return async (frame, _opponents, ctx) => {
        if (!probedQueries) {
          cachedStaticGeom = await ctx.getStaticGeometry();
          const nearest = await ctx.queryCourseNearest(frame.position);
          const rays = await ctx.queryRaysBatch(
            [[frame.position[0], frame.position[1], frame.position[2] + 3]],
            [[0, 0, -1]],
            30
          );
          const hf = await ctx.queryHeightfieldBatch([[frame.position[0], frame.position[1], 0]]);
          probedQueries = Boolean(
            cachedStaticGeom && nearest && Array.isArray(rays) && rays.length === 1 && Array.isArray(hf) && hf.length === 1
          );
        }
        return probedQueries ? BITS.UP : 0;
      };

    default:
      throw new Error(`unknown builtin policy "${policyName}"`);
  }
}

async function initializeBot(initMsg) {
  botInitMeta = {
    carId: initMsg.carId,
    slotIndex: initMsg.slotIndex,
    kartMeta: initMsg.kartMeta || null,
    trackSummary: initMsg.trackSummary || null,
  };
  const spec = initMsg.botSpec || { kind: "builtin", policy: "straight" };

  if (spec.kind === "hostile") {
    hostileSpec = spec;
    botStepFn = () => BITS.UP;
    return;
  }

  if (spec.kind === "builtin") {
    botStepFn = createBuiltinPolicy(spec.policy || "straight", spec.params || {});
    return;
  }

  if (spec.kind === "inline") {
    if (typeof spec.code !== "string" || spec.code.length === 0) {
      throw new Error("inline bot requires non-empty code string");
    }
    const factory = new Function(
      "BITS",
      "initMeta",
      `"use strict";\n${spec.code}\nreturn typeof step === "function" ? step : null;`
    );
    const fn = factory(BITS, Object.freeze({ ...botInitMeta }));
    if (typeof fn !== "function") {
      throw new Error("inline bot code must define a function named step(frame, opponents, ctx, stepIndex)");
    }
    botStepFn = fn;
    return;
  }

  if (spec.kind === "module") {
    const modUrl = pathToFileURL(String(spec.modulePath || "")).href;
    const mod = await import(modUrl);
    if (typeof mod.createBot === "function") {
      const instance = await mod.createBot(botInitMeta, spec.params || {});
      botStepFn = typeof instance === "function" ? instance : instance.step.bind(instance);
    } else if (typeof mod.step === "function") {
      botStepFn = mod.step;
    } else {
      throw new Error("bot module must export createBot() or step()");
    }
    return;
  }

  if (spec.kind === "submission-dir" || spec.kind === "submission-zip") {
    botStepFn = await initializeSubmissionBot(
      spec,
      initMsg.staticGeometry || null,
      initMsg.vehicleSpec || initMsg.kartMeta || null
    );
    return;
  }

  throw new Error(`unsupported botSpec kind "${spec.kind}"`);
}

async function handleHostileStep(stepMsg) {
  const triggerStep = Number.isInteger(hostileSpec.triggerStep) ? hostileSpec.triggerStep : 0;
  if (stepMsg.stepIndex < triggerStep) {
    writeFrame({ type: "action", stepIndex: stepMsg.stepIndex, mask: BITS.UP });
    return;
  }

  switch (hostileSpec.attack) {
    case "infinite_loop": {
      // Spin forever until sandbox host kills this OS process via SIGKILL.
      // eslint-disable-next-line no-constant-condition
      while (true) {
        // busy spin
      }
    }
    case "oversized_ipc": {
      const blob = "X".repeat(128 * 1024);
      writeFrame({ type: "action", stepIndex: stepMsg.stepIndex, mask: BITS.UP, blob });
      return;
    }
    case "malformed_ipc": {
      const garbage = Buffer.from("{not-valid-json!!!", "utf8");
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUInt32BE(garbage.length, 0);
      writeRawBytes(Buffer.concat([hdr, garbage]));
      return;
    }
    case "invalid_mask": {
      writeFrame({ type: "action", stepIndex: stepMsg.stepIndex, mask: 255 });
      return;
    }
    case "extra_action_fields": {
      writeFrame({
        type: "action",
        stepIndex: stepMsg.stepIndex,
        mask: BITS.UP,
        leakedWeights: "unauthorized-payload",
      });
      return;
    }
    case "forbidden_query": {
      await sendGeometryQuery("getOpponentWeights", { targetSlot: 0 });
      writeFrame({ type: "action", stepIndex: stepMsg.stepIndex, mask: BITS.UP });
      return;
    }
    default:
      writeFrame({ type: "action", stepIndex: stepMsg.stepIndex, mask: BITS.UP });
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "query_result") {
    const entry = pendingQueries.get(msg.reqId);
    if (!entry) return;
    pendingQueries.delete(msg.reqId);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(String(msg.error || "query failed")));
    return;
  }

  if (msg.type === "init") {
    try {
      await initializeBot(msg);
      // Warm up JSON serializer before signaling ready to minimize first-step latency.
      JSON.stringify({ type: "action", stepIndex: 0, mask: 0 });
      writeFrame({ type: "ready", subscribe: workerSubscribe });
    } catch {
      writeFrame({ type: "error", code: "INIT_FAILED" });
      process.exit(1);
    }
    return;
  }

  if (msg.type === "step") {
    try {
      if (hostileSpec) {
        await handleHostileStep(msg);
        return;
      }
      const stepStartedMs = perfNow();
      const opps = Array.isArray(msg.opponents) ? msg.opponents : [];
      const dyn = msg.dynamicWorld || null;
      if (dyn) {
        dyn.opponents = opps;
        localWorldEngine.setDynamicWorld(dyn);
      }
      const rawMask = await botStepFn(
        msg.frame,
        opps,
        queryContext,
        msg.stepIndex,
        dyn
      );
      const workerMs = Math.max(0, Number((perfNow() - stepStartedMs).toFixed(4)));
      const mask = typeof rawMask === "number" ? rawMask : 0;
      writeFrame({ type: "action", stepIndex: msg.stepIndex, mask, workerMs });
    } catch {
      writeFrame({ type: "error", code: "STEP_EXCEPTION" });
      process.exit(1);
    }
    return;
  }

  if (msg.type === "shutdown") {
    try {
      writeFrame({
        type: "stats",
        localQueries: typeof localWorldEngine.getQueryCount === "function" ? localWorldEngine.getQueryCount() : 0,
        hasSpatialIndex: typeof localWorldEngine.hasSpatialIndex === "function" ? localWorldEngine.hasSpatialIndex() : false,
      });
    } catch {
      // Ignore pipe write errors on shutdown.
    }
    process.exit(0);
  }
}

function handleIncomingFrame(payloadBuf) {
  // Binary TrackWorld ("RKW3") sent once prior to init.
  if (
    payloadBuf.length >= 8 &&
    payloadBuf[0] === 0x52 &&
    payloadBuf[1] === 0x4b &&
    payloadBuf[2] === 0x57 &&
    payloadBuf[3] === 0x33
  ) {
    try {
      loadedTrackWorld = decodeTrackWorldBinary(payloadBuf);
      localWorldEngine = createSandboxWorldQueryEngine(loadedTrackWorld);
    } catch {
      process.exit(2);
    }
    return;
  }

  // Binary Step frame ("RKS1"): [4B "RKS1"][u32LE metaJsonLen][metaJson][aligned RKD1 dynamicWorld]
  if (
    payloadBuf.length >= 8 &&
    payloadBuf[0] === 0x52 &&
    payloadBuf[1] === 0x4b &&
    payloadBuf[2] === 0x53 &&
    payloadBuf[3] === 0x31
  ) {
    let meta;
    let dyn = null;
    try {
      const jsonLen = payloadBuf.readUInt32LE(4);
      meta = JSON.parse(payloadBuf.subarray(8, 8 + jsonLen).toString("utf8"));
      const dynOff = (8 + jsonLen + 3) & ~3;
      if (dynOff + 8 <= payloadBuf.length) {
        dyn = decodeDynamicWorldBinary(payloadBuf.subarray(dynOff));
      }
    } catch {
      process.exit(2);
      return;
    }
    void handleMessage({
      type: "step",
      stepIndex: meta.stepIndex,
      frame: meta.frame,
      opponents: meta.opponents,
      dynamicWorld: dyn,
    });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(payloadBuf.toString("utf8"));
  } catch {
    process.exit(2);
    return;
  }
  void handleMessage(parsed);
}

process.stdin.on("data", (chunk) => {
  rxBuffer = rxBuffer.length === 0 ? chunk : Buffer.concat([rxBuffer, chunk]);
  while (rxBuffer.length >= 4) {
    const frameLen = rxBuffer.readUInt32BE(0);
    if (frameLen === 0 || frameLen > MAX_HOST_FRAME_BYTES) {
      process.exit(2);
    }
    if (rxBuffer.length < 4 + frameLen) break;
    const payloadBuf = rxBuffer.subarray(4, 4 + frameLen);
    rxBuffer = rxBuffer.subarray(4 + frameLen);
    handleIncomingFrame(payloadBuf);
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
