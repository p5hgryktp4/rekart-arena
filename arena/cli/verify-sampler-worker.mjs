#!/usr/bin/env node
/*
 * ReKart Arena — Process-Isolated Sampler Worker for Pre-Flight Verification
 *
 * Executes user `sampler.mjs` inside a dedicated child OS process with:
 *   - Stripped environment variables (`env: {}`) and isolated empty cwd
 *   - Hijacked stdout (user `console.log` redirected to stderr)
 *   - Length-prefixed binary/JSON control channel on stdin (fd 0) / stdout (fd 1)
 *   - Data-First in-sandbox world & optional lazy-BVH geometry helpers (zero per-step IPC):
 *       - `precompute(trackWorld)` receives full anonymized static collision + event mesh
 *         and branching `courseGraph` once via compact binary frame (`RKW3`)
 *       - `sample(frameState, queries, opponents, dynamicWorld)` runs all user code AND any
 *         optional built-in spatial queries under ONE unified `0.5 ms` step timer.
 *
 * Zero external npm dependencies; Node.js built-ins only.
 */

import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createSandboxWorldQueryEngine,
  decodeDynamicWorldBinary,
  decodeTrackWorldBinary,
  normalizePrecomputeResult,
} from "../../WebClient/public/engine/arena-world-geometry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Capture tamper-proof timing handle before any competitor sampler module loads.
const perfNow = performance.now.bind(performance);

const MAX_FRAME_BYTES = 64 * 1024 * 1024;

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
let queryEngine = createSandboxWorldQueryEngine(null);
let samplerHandle = null;

function extractObsTypedArray(sampleResult) {
  const raw =
    sampleResult &&
    typeof sampleResult === "object" &&
    !(sampleResult instanceof Float32Array) &&
    !(sampleResult instanceof Uint8Array)
      ? sampleResult.obs
      : sampleResult;
  if (raw instanceof Float32Array) {
    return { arr: raw, dtype: "f32" };
  }
  if (raw instanceof Uint8Array) {
    return { arr: raw, dtype: "u8" };
  }
  return null;
}

async function runPrecompute(trackWorld) {
  try {
    cachedTrackWorld = trackWorld || null;
    queryEngine = createSandboxWorldQueryEngine(cachedTrackWorld);
    const t0 = perfNow();
    const preRes = await samplerHandle.precompute(cachedTrackWorld);
    const precomputeMs = perfNow() - t0;
    const { cacheBytes, subscribe } = normalizePrecomputeResult(preRes);
    writeControlFrame({
      type: "precompute_done",
      precomputeMs,
      cacheBytes,
      subscribe,
      hasSpatialIndex: queryEngine.hasSpatialIndex(),
    });
  } catch (err) {
    writeControlFrame({ type: "error", code: "SAMPLER_PRECOMPUTE_ERROR", message: err.message });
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
    const extracted = extractObsTypedArray(rawSample);
    if (!extracted) {
      writeControlFrame({
        type: "sample_invalid",
        workerSampleMs,
        workerComputeMs: workerSampleMs,
        message: "sampler.sample() must return Float32Array or Uint8Array",
      });
      return;
    }
    const { arr, dtype } = extracted;
    const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    writeControlFrame({
      type: "sample_done",
      dtype,
      byteLength: arr.byteLength,
      obsBase64: bytes.toString("base64"),
      workerSampleMs,
      workerComputeMs: workerSampleMs,
      hasSpatialIndex: queryEngine.hasSpatialIndex(),
    });
  } catch (err) {
    writeControlFrame({ type: "error", code: "SAMPLER_STEP_ERROR", message: err.message });
  }
}

async function handleJsonMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "init") {
    try {
      const samplerPath = path.resolve(String(msg.samplerPath || ""));
      const url = `${pathToFileURL(samplerPath).href}?run=${encodeURIComponent(String(msg.runTag || "v"))}`;
      const mod = await import(url);
      if (typeof mod.createSampler === "function") {
        const inst = mod.createSampler();
        if (!inst || typeof inst.sample !== "function") {
          throw new Error('createSampler() must return an object with "sample(frameState, queries, opponents, dynamicWorld)"');
        }
        samplerHandle = {
          precompute: (geo) => (typeof inst.precompute === "function" ? inst.precompute(geo) : undefined),
          sample: (frame, queries, opponents = [], dynamicWorld = null) =>
            inst.sample(frame, queries, opponents, dynamicWorld),
        };
      } else {
        if (typeof mod.sample !== "function") {
          throw new Error('sampler.mjs must export function "sample(frameState, queries, opponents, dynamicWorld)"');
        }
        if (typeof mod.precompute !== "function") {
          throw new Error('sampler.mjs must export function "precompute(trackWorld)"');
        }
        samplerHandle = {
          precompute: (geo) => mod.precompute(geo),
          sample: (frame, queries, opponents = [], dynamicWorld = null) =>
            mod.sample(frame, queries, opponents, dynamicWorld),
        };
      }
      writeControlFrame({ type: "ready" });
    } catch (err) {
      writeControlFrame({ type: "error", code: "SAMPLER_LOAD_FAILED", message: err.message });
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
