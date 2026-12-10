#!/usr/bin/env node
/*
 * ReKart Arena — Process-Isolated Sampler Worker for Pre-Flight Verification
 *
 * Executes user `sampler.mjs` OR `sampler.wasm` (WASI preview1) inside a dedicated
 * child OS process with:
 *   - Stripped environment variables (`env: {}`) and isolated empty cwd
 *   - Hijacked stdout (user `console.log` redirected to stderr)
 *   - Length-prefixed binary/JSON control channel on stdin (fd 0) / stdout (fd 1)
 *   - Data-First in-sandbox world & WASM SIMD128 BVH geometry helpers (zero per-step IPC):
 *       - `precompute(trackWorld, vehicleSpec, precomputeCtx)` receives anonymized static
 *         mesh, branching `courseGraph`, read-only `vehicleSpec`, and optional `precompute.onnx`
 *         runner (`precomputeCtx.runPrecomputeModel(inputs)`).
 *       - `sample(frameState, queries, opponents, dynamicWorld)` returns either a single
 *         native TypedArray or a named map `{ inputName: TypedArray }` (native bytes <= 256 KB).
 *
 * Zero external npm dependencies; Node.js built-ins only.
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
  deserializeObsFromIpc,
  extractSamplerOutput,
  serializeObsForIpc,
} from "./onnx-runtime-bridge.mjs";
import { createWasiSamplerHandle } from "./wasi-sampler-runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Capture tamper-proof timing handle before any competitor sampler module loads.
const perfNow = performance.now.bind(performance);

const MAX_FRAME_BYTES = 256 * 1024 * 1024;

// Capture private stdout writer before redirecting user console/stdout to stderr.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => process.stderr.write(...args);
console.log = (...args) => process.stderr.write(`${args.join(" ")}\n`);
console.info = (...args) => process.stderr.write(`${args.join(" ")}\n`);

function writeControlFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  rawStdoutWrite(Buffer.concat([header, payload]));
}

function align4(n) {
  return (n + 3) & ~3;
}

let cachedTrackWorld = null;
let cachedVehicleSpec = null;
let hasPrecomputeModel = false;
let precomputeModelActive = false;
let precomputeModelInvoked = false;
let precomputeModelOutputBytes = 0;
let pendingPrecomputeModelReq = null;
let inFlightPrecomputePromise = null;
let queryEngine = createSandboxWorldQueryEngine(null);
let samplerHandle = null;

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

function createPrecomputeContext() {
  return Object.freeze({
    hasPrecomputeModel,
    async runPrecomputeModel(inputs) {
      if (!hasPrecomputeModel) {
        throw new Error("No precomputeModel is declared in manifest.json");
      }
      if (!precomputeModelActive) {
        throw new Error("runPrecomputeModel() may only be called during precompute()");
      }
      if (precomputeModelInvoked) {
        throw new Error("runPrecomputeModel() may only be invoked once per track");
      }
      const extracted = extractSamplerOutput(inputs);
      if (!extracted) {
        throw new Error("runPrecomputeModel(inputs) requires a TypedArray or named map { inputName: TypedArray }");
      }
      precomputeModelInvoked = true;
      const serialized = serializeObsForIpc(extracted);
      const runPromise = (async () => {
        const resp = await new Promise((resolve, reject) => {
          pendingPrecomputeModelReq = { resolve, reject };
          writeControlFrame({ type: "precompute_model_run", inputs: serialized });
        });
        if (!resp || !resp.ok) {
          throw new Error((resp && resp.message) || "precompute.onnx execution failed");
        }
        const outExtracted = deserializeObsFromIpc(resp.outputs);
        if (!outExtracted) {
          throw new Error("precompute.onnx returned empty outputs");
        }
        precomputeModelOutputBytes += outExtracted.totalBytes;
        return outExtracted.kind === "map" ? outExtracted.tensors : { output: outExtracted.tensor };
      })();
      inFlightPrecomputePromise = runPromise;
      try {
        return await runPromise;
      } finally {
        if (inFlightPrecomputePromise === runPromise) inFlightPrecomputePromise = null;
      }
    },
  });
}

async function runPrecompute(trackWorld) {
  try {
    cachedTrackWorld = trackWorld || null;
    queryEngine = createSandboxWorldQueryEngine(cachedTrackWorld);
    precomputeModelActive = true;
    precomputeModelInvoked = false;
    precomputeModelOutputBytes = 0;
    const preCtx = createPrecomputeContext();
    const t0 = perfNow();
    let preRes;
    try {
      preRes = await samplerHandle.precompute(cachedTrackWorld, cachedVehicleSpec, preCtx);
      // Ensure any unawaited runPrecomputeModel() settles inside the timed 5s/128MB budget!
      if (inFlightPrecomputePromise) {
        await inFlightPrecomputePromise;
      }
    } finally {
      precomputeModelActive = false;
      if (inFlightPrecomputePromise) {
        try {
          await inFlightPrecomputePromise;
        } catch {
          // ignore cleanup rejection
        }
      }
    }
    const precomputeMs = perfNow() - t0;
    const { cacheBytes, subscribe } = normalizePrecomputeResult(preRes);
    writeControlFrame({
      type: "precompute_done",
      precomputeMs,
      cacheBytes: Math.max(cacheBytes, precomputeModelOutputBytes),
      precomputeModelInvoked,
      precomputeModelOutputBytes,
      subscribe,
      hasSpatialIndex: queryEngine.hasSpatialIndex(),
    });
  } catch (err) {
    precomputeModelActive = false;
    writeControlFrame({
      type: "error",
      code: err.code || "SAMPLER_PRECOMPUTE_ERROR",
      message: err.message || String(err),
    });
  }
}

function runSample(frame, opponents, dynamicWorld) {
  try {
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
    queryEngine.setDynamicWorld(dyn);

    const t0 = perfNow();
    const rawSample = samplerHandle.sample(frame, queryEngine, safeOpps, dyn);
    const workerSampleMs = perfNow() - t0;
    const extracted = extractSamplerOutput(rawSample);
    if (!extracted) {
      writeControlFrame({
        type: "sample_invalid",
        workerSampleMs,
        workerComputeMs: workerSampleMs,
        message:
          "sampler.sample() must return a TypedArray (Float32Array/Uint8Array/Uint16Array/Int32Array/BigInt64Array) or named map { inputName: TypedArray }",
      });
      return;
    }
    const serialized = serializeObsForIpc(extracted);
    writeControlFrame({
      type: "sample_done",
      ...serialized,
      workerSampleMs,
      workerComputeMs: workerSampleMs,
      hasSpatialIndex: queryEngine.hasSpatialIndex(),
    });
  } catch (err) {
    writeControlFrame({
      type: "error",
      code: err.code || "SAMPLER_STEP_ERROR",
      message: err.message || String(err),
    });
  }
}

async function handleJsonMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "precompute_model_result") {
    if (pendingPrecomputeModelReq) {
      const p = pendingPrecomputeModelReq;
      pendingPrecomputeModelReq = null;
      p.resolve(msg);
    }
    return;
  }

  if (msg.type === "init") {
    try {
      const samplerPath = path.resolve(String(msg.samplerPath || ""));
      cachedVehicleSpec = msg.vehicleSpec ? deepFreezeJson(msg.vehicleSpec) : null;
      hasPrecomputeModel = Boolean(msg.hasPrecomputeModel);

      if (samplerPath.toLowerCase().endsWith(".wasm")) {
        const wasmBytes = new Uint8Array(fs.readFileSync(samplerPath));
        samplerHandle = await createWasiSamplerHandle(wasmBytes, {
          obsInputs: Array.isArray(msg.obsInputs) ? msg.obsInputs : null,
        });
      } else {
        const url = `${pathToFileURL(samplerPath).href}?run=${encodeURIComponent(String(msg.runTag || "v"))}`;
        const mod = await import(url);
        if (typeof mod.createSampler === "function") {
          const inst = mod.createSampler();
          if (!inst || typeof inst.sample !== "function") {
            throw new Error(
              'createSampler() must return an object with "sample(frameState, queries, opponents, dynamicWorld)"'
            );
          }
          samplerHandle = {
            precompute: (geo, veh, ctx) =>
              typeof inst.precompute === "function" ? inst.precompute(geo, veh, ctx) : undefined,
            sample: (frame, queries, opponents = [], dynamicWorld = null) =>
              inst.sample(frame, queries, opponents, dynamicWorld),
          };
        } else {
          if (typeof mod.sample !== "function") {
            throw new Error(
              'sampler.mjs must export function "sample(frameState, queries, opponents, dynamicWorld)"'
            );
          }
          if (typeof mod.precompute !== "function") {
            throw new Error('sampler.mjs must export function "precompute(trackWorld, vehicleSpec, precomputeCtx)"');
          }
          samplerHandle = {
            precompute: (geo, veh, ctx) => mod.precompute(geo, veh, ctx),
            sample: (frame, queries, opponents = [], dynamicWorld = null) =>
              mod.sample(frame, queries, opponents, dynamicWorld),
          };
        }
      }
      writeControlFrame({ type: "ready", isWasi: Boolean(samplerHandle && samplerHandle.isWasi) });
    } catch (err) {
      writeControlFrame({
        type: "error",
        code: err.code || "SAMPLER_LOAD_FAILED",
        message: err.message || String(err),
      });
    }
    return;
  }

  if (msg.type === "precompute") {
    await runPrecompute(msg.staticGeometry || null);
    return;
  }

  if (msg.type === "sample") {
    runSample(msg.frame, msg.opponents, null);
    return;
  }

  if (msg.type === "shutdown") {
    process.exit(0);
  }
}

async function handleFrame(payloadBuf) {
  if (!payloadBuf || payloadBuf.length === 0) return;

  // Binary TrackWorld ("RKW3") triggers precompute directly with typed-array geometry.
  if (
    payloadBuf.length >= 8 &&
    payloadBuf[0] === 0x52 &&
    payloadBuf[1] === 0x4b &&
    payloadBuf[2] === 0x57 &&
    payloadBuf[3] === 0x33
  ) {
    try {
      const trackWorld = decodeTrackWorldBinary(payloadBuf);
      await runPrecompute(trackWorld);
    } catch (err) {
      writeControlFrame({ type: "error", code: "SAMPLER_PRECOMPUTE_ERROR", message: err.message });
    }
    return;
  }

  // Binary Sample frame ("RKS1"): [4B "RKS1"][u32LE metaJsonLen][metaJson][aligned RKD1 dynamicWorld]
  if (
    payloadBuf.length >= 8 &&
    payloadBuf[0] === 0x52 &&
    payloadBuf[1] === 0x4b &&
    payloadBuf[2] === 0x53 &&
    payloadBuf[3] === 0x31
  ) {
    try {
      const jsonLen = payloadBuf.readUInt32LE(4);
      const meta = JSON.parse(payloadBuf.subarray(8, 8 + jsonLen).toString("utf8"));
      const dynOff = align4(8 + jsonLen);
      const dyn = dynOff + 8 <= payloadBuf.length
        ? decodeDynamicWorldBinary(payloadBuf.subarray(dynOff))
        : null;
      runSample(meta.frame, meta.opponents, dyn);
    } catch (err) {
      writeControlFrame({ type: "error", code: "SAMPLER_STEP_ERROR", message: err.message });
    }
    return;
  }

  // Standard JSON control frame
  let parsed;
  try {
    parsed = JSON.parse(payloadBuf.toString("utf8"));
  } catch {
    process.exit(2);
    return;
  }
  await handleJsonMessage(parsed);
}

let rxBuf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
  while (rxBuf.length >= 4) {
    const len = rxBuf.readUInt32BE(0);
    if (len === 0 || len > MAX_FRAME_BYTES) {
      process.exit(2);
    }
    if (rxBuf.length < 4 + len) break;
    const body = rxBuf.subarray(4, 4 + len);
    rxBuf = rxBuf.subarray(4 + len);
    void handleFrame(body);
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
