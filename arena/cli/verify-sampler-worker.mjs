#!/usr/bin/env node
/*
 * ReKart Arena — Process-Isolated Sampler Worker for Pre-Flight Verification
 *
 * Executes user `sampler.mjs` inside a dedicated child OS process with:
 *   - Stripped environment variables (`env: {}`) and isolated empty cwd
 *   - Hijacked stdout (user `console.log` redirected to stderr)
 *   - Length-prefixed JSON control channel on stdin (fd 0) / stdout (fd 1)
 *   - Synchronous read-only geometry query channel on fd 3 (request) / fd 4 (response)
 *     restricted exclusively to the 4 official Arena v2 primitives:
 *       queryRaysBatch / queryHeightfieldBatch / queryCourseNearest / getStaticGeometry
 *
 * Zero external npm dependencies; Node.js built-ins only.
 */

import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

// Capture tamper-proof timing handle before any competitor sampler module loads.
const perfNow = performance.now.bind(performance);

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const ALLOWED_QUERY_METHODS = new Set([
  "queryRaysBatch",
  "queryHeightfieldBatch",
  "queryCourseNearest",
  "getStaticGeometry",
]);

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

function writeSyncAll(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    try {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    } catch (err) {
      if (err && (err.code === "EAGAIN" || err.code === "EINTR")) continue;
      throw err;
    }
  }
}

function readSyncExact(fd, len) {
  const out = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    try {
      const n = fs.readSync(fd, out, offset, len - offset, null);
      if (n === 0) throw new Error("Geometry IPC pipe closed unexpectedly");
      offset += n;
    } catch (err) {
      if (err && (err.code === "EAGAIN" || err.code === "EINTR")) continue;
      throw err;
    }
  }
  return out;
}

let stepPipeWaitMs = 0;

function syncGeometryRpc(method, args) {
  if (!ALLOWED_QUERY_METHODS.has(method)) {
    throw new Error(`Forbidden geometry RPC method "${method}"`);
  }
  const payload = Buffer.from(JSON.stringify({ method, args }), "utf8");
  const hdr = Buffer.allocUnsafe(5);
  hdr.writeUInt32BE(payload.length + 1, 0);
  hdr[4] = 1; // JSON tag
  const tw0 = perfNow();
  writeSyncAll(3, Buffer.concat([hdr, payload]));

  const respHdr = readSyncExact(4, 4);
  const respLen = respHdr.readUInt32BE(0);
  if (respLen === 0 || respLen > MAX_FRAME_BYTES) {
    throw new Error(`Invalid geometry RPC response frame length: ${respLen}`);
  }
  const respBuf = readSyncExact(4, respLen);
  stepPipeWaitMs += perfNow() - tw0;
  const resp = JSON.parse(respBuf.toString("utf8"));
  if (!resp.ok) {
    throw new Error(String(resp.error || `Geometry query ${method} failed`));
  }
  return resp.result;
}

function syncBinaryHeightfieldRpc(points, opts = {}) {
  const n = Array.isArray(points) ? points.length : 0;
  // Binary tag 2: [u32 n, f32 zRefOffset, f32 maxDrop, i32 flags, f32[3*n] points]
  const bodyLen = 1 + 4 + 4 + 4 + 4 + n * 12;
  const frame = Buffer.allocUnsafe(4 + bodyLen);
  frame.writeUInt32BE(bodyLen, 0);
  frame[4] = 2;
  frame.writeUInt32LE(n, 5);
  frame.writeFloatLE(Number.isFinite(opts.zRefOffset) ? opts.zRefOffset : 50, 9);
  frame.writeFloatLE(Number.isFinite(opts.maxDrop) ? opts.maxDrop : 200, 13);
  frame.writeInt32LE(Number.isFinite(opts.flags) ? opts.flags : 0, 17);
  let off = 21;
  for (let i = 0; i < n; i += 1) {
    const pt = points[i];
    frame.writeFloatLE(Number(pt[0]) || 0, off);
    frame.writeFloatLE(Number(pt[1]) || 0, off + 4);
    frame.writeFloatLE(Number(pt[2]) || 0, off + 8);
    off += 12;
  }
  const tw0 = perfNow();
  writeSyncAll(3, frame);

  const respHdr = readSyncExact(4, 4);
  const respLen = respHdr.readUInt32BE(0);
  if (respLen < 1 || respLen > MAX_FRAME_BYTES) {
    throw new Error(`Invalid binary heightfield RPC response length: ${respLen}`);
  }
  const respBuf = readSyncExact(4, respLen);
  stepPipeWaitMs += perfNow() - tw0;
  if (respBuf[0] !== 2) {
    const errObj = JSON.parse(respBuf.subarray(1).toString("utf8"));
    throw new Error(String(errObj.error || "Heightfield binary RPC failed"));
  }
  const count = respBuf.readUInt32LE(1);
  const out = new Array(count);
  let roff = 5;
  for (let i = 0; i < count; i += 1) {
    const hitFlag = respBuf[roff];
    roff += 1;
    if (!hitFlag) {
      out[i] = { hit: false, z: null, distance: null, normal: null, point: null };
    } else {
      const z = respBuf.readFloatLE(roff);
      const dist = respBuf.readFloatLE(roff + 4);
      const nx = respBuf.readFloatLE(roff + 8);
      const ny = respBuf.readFloatLE(roff + 12);
      const nz = respBuf.readFloatLE(roff + 16);
      const px = respBuf.readFloatLE(roff + 20);
      const py = respBuf.readFloatLE(roff + 24);
      const pz = respBuf.readFloatLE(roff + 28);
      roff += 32;
      out[i] = {
        hit: true,
        z,
        distance: dist,
        normal: Number.isFinite(nx) ? [nx, ny, nz] : null,
        point: Number.isFinite(px) ? [px, py, pz] : null,
      };
    }
  }
  return out;
}

function syncBinaryRaysRpc(origins, dirs, maxDist, flags = 0) {
  const n = Math.min(Array.isArray(origins) ? origins.length : 0, Array.isArray(dirs) ? dirs.length : 0);
  // Binary tag 3: [u32 n, i32 flags, f32[7*n] (ox,oy,oz, dx,dy,dz, maxDist)]
  const bodyLen = 1 + 4 + 4 + n * 28;
  const frame = Buffer.allocUnsafe(4 + bodyLen);
  frame.writeUInt32BE(bodyLen, 0);
  frame[4] = 3;
  frame.writeUInt32LE(n, 5);
  frame.writeInt32LE(Number.isFinite(flags) ? flags : 0, 9);
  let off = 13;
  const isArrDist = Array.isArray(maxDist);
  const scalarDist = Number(maxDist) || 0;
  for (let i = 0; i < n; i += 1) {
    const o = origins[i];
    const d = dirs[i];
    frame.writeFloatLE(Number(o[0]) || 0, off);
    frame.writeFloatLE(Number(o[1]) || 0, off + 4);
    frame.writeFloatLE(Number(o[2]) || 0, off + 8);
    frame.writeFloatLE(Number(d[0]) || 0, off + 12);
    frame.writeFloatLE(Number(d[1]) || 0, off + 16);
    frame.writeFloatLE(Number(d[2]) || 0, off + 20);
    frame.writeFloatLE(isArrDist ? Number(maxDist[i]) || 0 : scalarDist, off + 24);
    off += 28;
  }
  const tw0 = perfNow();
  writeSyncAll(3, frame);

  const respHdr = readSyncExact(4, 4);
  const respLen = respHdr.readUInt32BE(0);
  if (respLen < 1 || respLen > MAX_FRAME_BYTES) {
    throw new Error(`Invalid binary rays RPC response length: ${respLen}`);
  }
  const respBuf = readSyncExact(4, respLen);
  stepPipeWaitMs += perfNow() - tw0;
  if (respBuf[0] !== 3) {
    const errObj = JSON.parse(respBuf.subarray(1).toString("utf8"));
    throw new Error(String(errObj.error || "Rays binary RPC failed"));
  }
  const count = respBuf.readUInt32LE(1);
  const out = new Array(count);
  let roff = 5;
  for (let i = 0; i < count; i += 1) {
    const hitFlag = respBuf[roff];
    roff += 1;
    if (!hitFlag) {
      out[i] = { hit: false, distance: null, normal: null, point: null };
    } else {
      const dist = respBuf.readFloatLE(roff);
      const nx = respBuf.readFloatLE(roff + 4);
      const ny = respBuf.readFloatLE(roff + 8);
      const nz = respBuf.readFloatLE(roff + 12);
      const px = respBuf.readFloatLE(roff + 16);
      const py = respBuf.readFloatLE(roff + 20);
      const pz = respBuf.readFloatLE(roff + 24);
      roff += 28;
      out[i] = {
        hit: true,
        distance: dist,
        normal: Number.isFinite(nx) ? [nx, ny, nz] : null,
        point: Number.isFinite(px) ? [px, py, pz] : null,
      };
    }
  }
  return out;
}

function unpackRayHits(packed) {
  if (!Array.isArray(packed)) return [];
  const out = new Array(packed.length);
  for (let i = 0; i < packed.length; i += 1) {
    const row = packed[i];
    if (!row || !row[0]) {
      out[i] = { hit: false, distance: null, normal: null, point: null };
    } else {
      out[i] = {
        hit: true,
        distance: row[1],
        normal: row[2] !== null ? [row[2], row[3], row[4]] : null,
        point: row[5] !== null ? [row[5], row[6], row[7]] : null,
      };
    }
  }
  return out;
}

function unpackHeightfieldHits(packed) {
  if (!Array.isArray(packed)) return [];
  const out = new Array(packed.length);
  for (let i = 0; i < packed.length; i += 1) {
    const row = packed[i];
    if (!row || !row[0]) {
      out[i] = { hit: false, z: null, distance: null, normal: null, point: null };
    } else {
      out[i] = {
        hit: true,
        z: row[1],
        distance: row[2],
        normal: row[3] !== null ? [row[3], row[4], row[5]] : null,
        point: row[6] !== null ? [row[6], row[7], row[8]] : null,
      };
    }
  }
  return out;
}

let cachedStaticGeometry = null;
let samplerHandle = null;

function syncBinaryCourseNearestRpc(point) {
  // Binary tag 4: [f32 px, py, pz] -> [u8 tag=4, u8 found, i32 segmentIndex, f64 segmentT, f64 distance, f64[3] point, f64[3] tangent, u16 secIdLen, u16 tagLen, utf8...]
  const frame = Buffer.allocUnsafe(4 + 1 + 12);
  frame.writeUInt32BE(13, 0);
  frame[4] = 4;
  frame.writeFloatLE(Number(point && point[0]) || 0, 5);
  frame.writeFloatLE(Number(point && point[1]) || 0, 9);
  frame.writeFloatLE(Number(point && point[2]) || 0, 13);
  const tw0 = perfNow();
  writeSyncAll(3, frame);

  const respHdr = readSyncExact(4, 4);
  const respLen = respHdr.readUInt32BE(0);
  if (respLen < 1 || respLen > MAX_FRAME_BYTES) {
    throw new Error(`Invalid binary courseNearest RPC response length: ${respLen}`);
  }
  const respBuf = readSyncExact(4, respLen);
  stepPipeWaitMs += perfNow() - tw0;
  if (respBuf[0] !== 4) {
    const errObj = JSON.parse(respBuf.subarray(1).toString("utf8"));
    throw new Error(String(errObj.error || "courseNearest binary RPC failed"));
  }
  if (!respBuf[1]) return null;
  const segmentIndex = respBuf.readInt32LE(2);
  const segmentT = respBuf.readDoubleLE(6);
  const distance = respBuf.readDoubleLE(14);
  const px = respBuf.readDoubleLE(22);
  const py = respBuf.readDoubleLE(30);
  const pz = respBuf.readDoubleLE(38);
  const tx = respBuf.readDoubleLE(46);
  const ty = respBuf.readDoubleLE(54);
  const tz = respBuf.readDoubleLE(62);
  const secIdLen = respBuf.readUInt16LE(70);
  const tagLen = respBuf.readUInt16LE(72);
  const secIdRaw = respBuf.subarray(74, 74 + secIdLen).toString("utf8");
  const surfaceTag = respBuf.subarray(74 + secIdLen, 74 + secIdLen + tagLen).toString("utf8");
  const sectionId = /^\d+$/.test(secIdRaw) ? Number(secIdRaw) : secIdRaw;
  return {
    sectionId,
    segmentIndex,
    segmentT,
    point: [px, py, pz],
    tangent: [tx, ty, tz],
    distance,
    surfaceTag,
  };
}

const readOnlyQueries = Object.freeze({
  queryRaysBatch(origins, dirs, maxDist, flags = 0) {
    return syncBinaryRaysRpc(origins, dirs, maxDist, flags);
  },
  queryHeightfieldBatch(points, opts = {}) {
    return syncBinaryHeightfieldRpc(points, opts);
  },
  queryCourseNearest(point) {
    return syncBinaryCourseNearestRpc(point);
  },
  getStaticGeometry() {
    if (cachedStaticGeometry !== null) return cachedStaticGeometry;
    cachedStaticGeometry = syncGeometryRpc("getStaticGeometry", {});
    return cachedStaticGeometry;
  },
});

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

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "init") {
    try {
      const samplerPath = String(msg.samplerPath || "");
      const url = `${pathToFileURL(samplerPath).href}?run=${encodeURIComponent(String(msg.runTag || "v"))}`;
      const mod = await import(url);
      if (typeof mod.createSampler === "function") {
        const inst = mod.createSampler();
        samplerHandle = {
          precompute: (geo) => (typeof inst.precompute === "function" ? inst.precompute(geo) : undefined),
          sample: (frame, queries, opponents = []) => inst.sample(frame, queries, opponents),
        };
      } else {
        if (typeof mod.sample !== "function") {
          throw new Error('sampler.mjs must export function "sample(frameState, queries, opponents)"');
        }
        if (typeof mod.precompute !== "function") {
          throw new Error('sampler.mjs must export function "precompute(staticGeometry)"');
        }
        samplerHandle = {
          precompute: (geo) => mod.precompute(geo),
          sample: (frame, queries, opponents = []) => mod.sample(frame, queries, opponents),
        };
      }
      writeControlFrame({ type: "ready" });
    } catch (err) {
      writeControlFrame({ type: "error", code: "SAMPLER_LOAD_FAILED", message: err.message });
    }
    return;
  }

  if (msg.type === "precompute") {
    try {
      cachedStaticGeometry = msg.staticGeometry || null;
      const t0 = perfNow();
      const preRes = samplerHandle.precompute(cachedStaticGeometry);
      const precomputeMs = perfNow() - t0;
      let cacheBytes = 0;
      if (preRes && typeof preRes === "object") {
        if (ArrayBuffer.isView(preRes)) cacheBytes = preRes.byteLength;
        else if (preRes instanceof ArrayBuffer) cacheBytes = preRes.byteLength;
        else if (Number.isFinite(preRes.cacheBytes)) cacheBytes = preRes.cacheBytes;
      }
      writeControlFrame({ type: "precompute_done", precomputeMs, cacheBytes });
    } catch (err) {
      writeControlFrame({ type: "error", code: "SAMPLER_PRECOMPUTE_ERROR", message: err.message });
    }
    return;
  }

  if (msg.type === "sample") {
    try {
      stepPipeWaitMs = 0;
      const t0 = perfNow();
      const opponents = Array.isArray(msg.opponents) ? msg.opponents : [];
      const rawSample = samplerHandle.sample(msg.frame, readOnlyQueries, opponents);
      const workerSampleMs = perfNow() - t0;
      const workerComputeMs = Math.max(0, workerSampleMs - stepPipeWaitMs);
      const extracted = extractObsTypedArray(rawSample);
      if (!extracted) {
        writeControlFrame({
          type: "sample_invalid",
          workerSampleMs,
          workerComputeMs,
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
        workerComputeMs,
      });
    } catch (err) {
      writeControlFrame({ type: "error", code: "SAMPLER_STEP_ERROR", message: err.message });
    }
    return;
  }

  if (msg.type === "shutdown") {
    process.exit(0);
  }
}

let rxBuffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  rxBuffer = rxBuffer.length === 0 ? chunk : Buffer.concat([rxBuffer, chunk]);
  while (rxBuffer.length >= 4) {
    const frameLen = rxBuffer.readUInt32BE(0);
    if (frameLen === 0 || frameLen > MAX_FRAME_BYTES) {
      process.exit(2);
    }
    if (rxBuffer.length < 4 + frameLen) break;
    const payload = rxBuffer.subarray(4, 4 + frameLen);
    rxBuffer = rxBuffer.subarray(4 + frameLen);
    let parsed;
    try {
      parsed = JSON.parse(payload.toString("utf8"));
    } catch {
      process.exit(2);
    }
    void handleMessage(parsed);
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
