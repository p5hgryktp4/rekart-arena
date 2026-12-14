/*
 * ReKart Arena — Restricted WASI Preview1 Sampler Runtime (`sampler.wasm`)
 *
 * Executes compiled C / Rust / Zig `sampler.wasm` modules inside Node's built-in
 * `node:wasi` preview1 sandbox with:
 *   - ZERO filesystem preopens (`preopens: {}`)
 *   - ZERO host environment variables (`env: {}`) and empty `args: []`
 *   - Hard WASM linear-memory ceiling (`MAX_WASI_MEMORY_BYTES = 256 MB`)
 *   - High-speed native `arena_env` host query imports backed by `arena_bvh.wasm` SIMD128
 *   - Binary `ArenaFrameV1` (40 x float32 = 160 B) + packed opponents + `RKW3` TrackWorld
 *   - Native single-tensor & multi-input packed observation output unpacking
 *
 * Shared across `arena/cli/verify-sampler-worker.mjs`, `arena/judge/sandbox-worker.mjs`,
 * and `arena/dashboard/replay-runner.mjs`. Zero external npm dependencies.
 */

import { encodeTrackWorldBinary } from "../../WebClient/public/engine/arena-world-geometry.js";
import { ARENA_LIMITS } from "./submission-spec.mjs";
import { unpackPackedObsBuffer } from "./onnx-runtime-bridge.mjs";

export const WASI_FRAME_FLOATS = 40;
export const WASI_FRAME_BYTES = WASI_FRAME_FLOATS * 4; // 160 B
export const WASI_OPPONENT_FLOATS = 16;
export const WASI_OPPONENT_BYTES = WASI_OPPONENT_FLOATS * 4; // 64 B
export const MAX_WASI_OPPONENTS = 8;
export const MAX_WASI_MEMORY_BYTES = 256 * 1024 * 1024; // 256 MB (inside 1 GB sandbox)

const TEXT_ENCODER = new TextEncoder();

export function packArenaFrameV1(frame, outF32) {
  const f = frame && typeof frame === "object" ? frame : {};
  const pos = Array.isArray(f.position) ? f.position : [0, 0, 0];
  const ori = Array.isArray(f.orientation) ? f.orientation : [1, 0, 0, 0];
  const vel = Array.isArray(f.velocity) ? f.velocity : [0, 0, 0];
  const ang = Array.isArray(f.angularVelocity) ? f.angularVelocity : [0, 0, 0];
  const fwd = Array.isArray(f.forward) ? f.forward : [0, -1, 0];
  const rgt = Array.isArray(f.right) ? f.right : [1, 0, 0];
  const up = Array.isArray(f.up) ? f.up : [0, 0, 1];

  outF32[0] = Number(pos[0]) || 0;
  outF32[1] = Number(pos[1]) || 0;
  outF32[2] = Number(pos[2]) || 0;
  outF32[3] = Number(ori[0]) || 0;
  outF32[4] = Number(ori[1]) || 0;
  outF32[5] = Number(ori[2]) || 0;
  outF32[6] = Number(ori[3]) || 0;
  outF32[7] = Number(vel[0]) || 0;
  outF32[8] = Number(vel[1]) || 0;
  outF32[9] = Number(vel[2]) || 0;
  outF32[10] = Number(ang[0]) || 0;
  outF32[11] = Number(ang[1]) || 0;
  outF32[12] = Number(ang[2]) || 0;
  outF32[13] = Number(fwd[0]) || 0;
  outF32[14] = Number(fwd[1]) || 0;
  outF32[15] = Number(fwd[2]) || 0;
  outF32[16] = Number(rgt[0]) || 0;
  outF32[17] = Number(rgt[1]) || 0;
  outF32[18] = Number(rgt[2]) || 0;
  outF32[19] = Number(up[0]) || 0;
  outF32[20] = Number(up[1]) || 0;
  outF32[21] = Number(up[2]) || 0;
  outF32[22] = Number(f.forwardSpeed) || 0;
  outF32[23] = Number(f.lateralSpeed) || 0;
  outF32[24] = Number(f.speedKmh) || 0;
  outF32[25] = Number(f.steerAngleRad) || 0;
  outF32[26] = Number(f.driftGauge) || 0;
  outF32[27] = Number(f.driftGaugeCommitted) || 0;
  outF32[28] = Number(f.driftGaugePending) || 0;
  outF32[29] = Number(f.nitroSlots) || 0;
  outF32[30] = Number(f.boostRemainingMs) || 0;
  outF32[31] = Number(f.miniBoostWindowMs) || 0;
  outF32[32] = Number(f.miniBoostActiveMs) || 0;
  outF32[33] = Number(f.exceedGauge) || 0;
  outF32[34] = Number(f.lap) || 0;
  outF32[35] = Number(f.lapProgress) || 0;
  outF32[36] = Number(f.timeMs) || 0;

  let flags = 0;
  if (f.grounded) flags |= 1 << 0;
  if (f.drifting) flags |= 1 << 1;
  if (f.boostActive) flags |= 1 << 2;
  if (f.miniBoostReady) flags |= 1 << 3;
  if (f.dualBoostActive) flags |= 1 << 4;
  if (f.wallContact) flags |= 1 << 5;
  if (f.exceedActive) flags |= 1 << 6;
  if (f.exceedUsable) flags |= 1 << 7;
  if (f.finished) flags |= 1 << 8;
  if (f.driftSlipActive) flags |= 1 << 9;
  outF32[37] = flags;
  outF32[38] = Number(f.groundSurfaceCode) || 0;
  outF32[39] = Number.isInteger(Number(f.courseElementId)) ? Number(f.courseElementId) : -1;
}

export function packArenaOpponentsV1(opponents, outF32) {
  const list = Array.isArray(opponents) ? opponents : [];
  const count = Math.min(MAX_WASI_OPPONENTS, list.length);
  for (let i = 0; i < count; i += 1) {
    const opp = list[i] || {};
    const base = i * WASI_OPPONENT_FLOATS;
    const pos = Array.isArray(opp.position) ? opp.position : [0, 0, 0];
    const ori = Array.isArray(opp.orientation) ? opp.orientation : [1, 0, 0, 0];
    const vel = Array.isArray(opp.velocity) ? opp.velocity : [0, 0, 0];
    const he = Array.isArray(opp.halfExtents) ? opp.halfExtents : [0.754264, 1.095991, 0.42];
    outF32[base + 0] = Number(opp.slotIndex) || 0;
    outF32[base + 1] = Number(pos[0]) || 0;
    outF32[base + 2] = Number(pos[1]) || 0;
    outF32[base + 3] = Number(pos[2]) || 0;
    outF32[base + 4] = Number(ori[0]) || 0;
    outF32[base + 5] = Number(ori[1]) || 0;
    outF32[base + 6] = Number(ori[2]) || 0;
    outF32[base + 7] = Number(ori[3]) || 0;
    outF32[base + 8] = Number(vel[0]) || 0;
    outF32[base + 9] = Number(vel[1]) || 0;
    outF32[base + 10] = Number(vel[2]) || 0;
    outF32[base + 11] = Number(opp.speedKmh) || 0;
    outF32[base + 12] = Number(opp.lapProgress) || 0;
    outF32[base + 13] = Number(he[0]) || 0.754264;
    outF32[base + 14] = Number(he[1]) || 1.095991;
    outF32[base + 15] = Number(he[2]) || 0.42;
  }
  return count;
}

export async function validateWasmSamplerModule(wasmBytes) {
  const u8 = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  if (
    u8.byteLength < 8 ||
    u8[0] !== 0x00 ||
    u8[1] !== 0x61 ||
    u8[2] !== 0x73 ||
    u8[3] !== 0x6d
  ) {
    return { ok: false, code: "INVALID_SAMPLER_WASM", message: "sampler.wasm missing valid WASM magic header" };
  }
  let mod;
  try {
    mod = await WebAssembly.compile(u8);
  } catch (err) {
    return { ok: false, code: "INVALID_SAMPLER_WASM", message: `sampler.wasm failed to compile: ${err.message}` };
  }
  const exportsMeta = WebAssembly.Module.exports(mod);
  const exportsList = exportsMeta.map((e) => e.name);
  const importsList = WebAssembly.Module.imports(mod);
  for (const imp of importsList) {
    if (imp.module !== "wasi_snapshot_preview1" && imp.module !== "arena_env") {
      return {
        ok: false,
        code: "FORBIDDEN_WASM_IMPORT",
        message: `sampler.wasm imports forbidden module "${imp.module}.${imp.name}" (allowed: wasi_snapshot_preview1, arena_env)`,
      };
    }
  }
  const hasMemory = exportsMeta.some((e) => e.name === "memory" && e.kind === "memory");
  const hasPrecompute = exportsMeta.some(
    (e) => (e.name === "precompute" || e.name === "arena_precompute") && e.kind === "function"
  );
  const hasSample = exportsMeta.some(
    (e) => (e.name === "sample" || e.name === "arena_sample") && e.kind === "function"
  );
  if (!hasPrecompute || !hasSample) {
    return {
      ok: false,
      code: "MISSING_SAMPLER_WASM_EXPORTS",
      message: `sampler.wasm must export precompute & sample (found: ${exportsList.join(", ")})`,
    };
  }
  if (!hasMemory) {
    return {
      ok: false,
      code: "MISSING_SAMPLER_WASM_MEMORY",
      message: 'sampler.wasm must export linear "memory"',
    };
  }
  return { ok: true, module: mod, exportsList, importsList };
}

/**
 * Instantiate a sandboxed WASI preview1 `sampler.wasm` and wrap it into the standard
 * `{ precompute(trackWorld, vehicleSpec), sample(frame, queries, opponents, dynamicWorld) }`
 * interface used by both `verify` and `sandbox-worker`.
 */
export async function createWasiSamplerHandle(wasmBytes, opts = {}) {
  const check = await validateWasmSamplerModule(wasmBytes);
  if (!check.ok) {
    const err = new Error(check.message);
    err.code = check.code;
    throw err;
  }

  const maxMemoryBytes = Number.isFinite(opts.maxMemoryBytes) ? opts.maxMemoryBytes : MAX_WASI_MEMORY_BYTES;
  const maxObsBytes = Number.isFinite(opts.maxObsBytes) ? opts.maxObsBytes : ARENA_LIMITS.MAX_OBS_BYTES;
  const obsInputs = Array.isArray(opts.obsInputs) ? opts.obsInputs : null;

  const { WASI } = await import("node:wasi");
  const wasi = new WASI({
    version: "preview1",
    args: [],
    env: {},
    preopens: {}, // Strictly zero host filesystem access
    stdout: 2,    // NEVER bind fd 1 to raw IPC stdout!
    stderr: 2,
    returnOnExit: true,
  });

  let activeQueries = null;
  let memory = null;

  function assertMemoryBudget() {
    if (memory && memory.buffer.byteLength > maxMemoryBytes) {
      const err = new Error(
        `WASI sampler memory (${memory.buffer.byteLength} B) exceeded cap (${maxMemoryBytes} B)`
      );
      err.code = "WASI_MEMORY_LIMIT_EXCEEDED";
      throw err;
    }
  }

  function checkWasmRange(ptr, byteLen, align = 4) {
    if (!memory) return false;
    const p = ptr >>> 0;
    if (p === 0 && byteLen > 0) return false;
    if (align > 1 && (p & (align - 1)) !== 0) return false;
    if (p + byteLen > memory.buffer.byteLength) return false;
    return true;
  }

  // Strict fail-closed WASI capability allowlist:
  //   - ONLY args_get, args_sizes_get, environ_get, environ_sizes_get, fd_write(fd===2),
  //     fd_fdstat_get(fd===2), deterministic clock_time_get(0n) / clock_res_get(1ms),
  //     and no-op sched_yield are permitted.
  //   - proc_exit & proc_raise trap cleanly with JS errors (NEVER killing the host process via SIGKILL!).
  //   - EVERY other WASI preview1 syscall (fd_close, fd_renumber, fd_read, fd_pread, fd_pwrite,
  //     poll_oneoff, random_get, path_*, sock_*, fd_prestat_*, etc.) fails closed with EBADF/ENOTCAPABLE.
  const WASI_EBADF = 8;
  const WASI_ENOTCAPABLE = 76;
  const ALLOWED_PASSTHROUGH = new Set([
    "args_get",
    "args_sizes_get",
    "environ_get",
    "environ_sizes_get",
  ]);
  const rawWasiImport = wasi.wasiImport;
  const safeWasiImport = {};
  for (const [fnName, origFn] of Object.entries(rawWasiImport)) {
    if (ALLOWED_PASSTHROUGH.has(fnName)) {
      safeWasiImport[fnName] = origFn;
    } else if (fnName === "fd_write") {
      safeWasiImport[fnName] = (fd, ...rest) => {
        if ((fd | 0) !== 2) return WASI_EBADF;
        return origFn(2, ...rest);
      };
    } else if (fnName === "fd_fdstat_get") {
      safeWasiImport[fnName] = (fd, ...rest) => {
        if ((fd | 0) !== 2) return WASI_EBADF;
        return origFn(2, ...rest);
      };
    } else if (fnName === "clock_time_get") {
      safeWasiImport[fnName] = (_clockId, _precision, timePtr) => {
        if (memory && checkWasmRange(timePtr, 8, 8)) {
          new DataView(memory.buffer).setBigUint64(timePtr >>> 0, 0n, true);
          return 0;
        }
        return WASI_ENOTCAPABLE;
      };
    } else if (fnName === "clock_res_get") {
      safeWasiImport[fnName] = (_clockId, resPtr) => {
        if (memory && checkWasmRange(resPtr, 8, 8)) {
          new DataView(memory.buffer).setBigUint64(resPtr >>> 0, 1_000_000n, true);
          return 0;
        }
        return WASI_ENOTCAPABLE;
      };
    } else if (fnName === "sched_yield") {
      safeWasiImport[fnName] = () => 0;
    } else if (fnName === "proc_exit") {
      safeWasiImport[fnName] = (code) => {
        const err = new Error(`WASI sampler invoked forbidden proc_exit(${code | 0})`);
        err.code = "WASI_PROC_EXIT";
        throw err;
      };
    } else if (fnName === "proc_raise") {
      safeWasiImport[fnName] = (sig) => {
        const err = new Error(`WASI sampler invoked forbidden proc_raise(${sig | 0})`);
        err.code = "WASI_PROC_RAISE";
        throw err;
      };
    } else {
      safeWasiImport[fnName] = () => WASI_EBADF;
    }
  }

  const arenaEnvImports = {
    // query_rays_batch(origPtr, dirPtr, maxDistF32, rayCount, flags, layerMask, outPtr) -> hitCount
    // Writes float32[5] per ray at outPtr: [distance (-1 on miss), nx, ny, nz, surfaceCode]
    query_rays_batch(origPtr, dirPtr, maxDist, rayCount, flags, layerMask, outPtr) {
      if (!activeQueries || !memory || rayCount <= 0) return 0;
      const n = Math.min(4096, rayCount >>> 0);
      if (
        !checkWasmRange(origPtr, n * 12, 4) ||
        !checkWasmRange(dirPtr, n * 12, 4) ||
        !checkWasmRange(outPtr, n * 20, 4)
      ) {
        return -1;
      }
      const buf = memory.buffer;
      const origins = new Float32Array(buf, origPtr >>> 0, n * 3);
      const dirs = new Float32Array(buf, dirPtr >>> 0, n * 3);
      const res = activeQueries.queryRaysBatch(origins, dirs, maxDist, {
        flags: flags >>> 0,
        layerMask: layerMask >>> 0,
        packed: true,
      });
      const out = new Float32Array(memory.buffer, outPtr >>> 0, n * 5);
      let hits = 0;
      for (let i = 0; i < n; i += 1) {
        const b5 = i * 5;
        const b3 = i * 3;
        const d = res.distances[i];
        out[b5] = d;
        if (d >= 0) {
          hits += 1;
          out[b5 + 1] = res.normals[b3];
          out[b5 + 2] = res.normals[b3 + 1];
          out[b5 + 3] = res.normals[b3 + 2];
          out[b5 + 4] = res.surfaceCodes[i];
        } else {
          out[b5 + 1] = 0;
          out[b5 + 2] = 0;
          out[b5 + 3] = 0;
          out[b5 + 4] = 0;
        }
      }
      return hits;
    },

    // query_heightfield_batch(ptsPtr, count, zRefOffset, maxDrop, flags, layerMask, outPtr) -> hitCount
    // Writes float32[5] per point at outPtr: [z (NaN on miss), nx, ny, nz, surfaceCode]
    query_heightfield_batch(ptsPtr, count, zRefOffset, maxDrop, flags, layerMask, outPtr) {
      if (!activeQueries || !memory || count <= 0) return 0;
      const n = Math.min(4096, count >>> 0);
      if (!checkWasmRange(ptsPtr, n * 12, 4) || !checkWasmRange(outPtr, n * 20, 4)) {
        return -1;
      }
      const pts = new Float32Array(memory.buffer, ptsPtr >>> 0, n * 3);
      const res = activeQueries.queryHeightfieldBatch(pts, {
        zRefOffset,
        maxDrop,
        flags: flags >>> 0,
        layerMask: layerMask >>> 0,
        packed: true,
      });
      const out = new Float32Array(memory.buffer, outPtr >>> 0, n * 5);
      let hits = 0;
      for (let i = 0; i < n; i += 1) {
        const b5 = i * 5;
        const b3 = i * 3;
        const z = res.z[i];
        out[b5] = z;
        if (Number.isFinite(z)) {
          hits += 1;
          out[b5 + 1] = res.normals[b3];
          out[b5 + 2] = res.normals[b3 + 1];
          out[b5 + 3] = res.normals[b3 + 2];
          out[b5 + 4] = res.surfaceCodes[i];
        } else {
          out[b5 + 1] = 0;
          out[b5 + 2] = 0;
          out[b5 + 3] = 0;
          out[b5 + 4] = 0;
        }
      }
      return hits;
    },

    // query_course_nearest(px, py, pz, outPtr) -> 1 on hit, 0 on miss
    // Writes float32[9]: [distance, cx, cy, cz, tx, ty, tz, elementId, gateWidth]
    query_course_nearest(px, py, pz, outPtr) {
      if (!activeQueries || !memory) return 0;
      if (!checkWasmRange(outPtr, 9 * 4, 4)) return -1;
      try {
        const near = activeQueries.queryCourseNearest([px, py, pz]);
        if (!near || !Array.isArray(near.point) || !Array.isArray(near.tangent)) return 0;
        const out = new Float32Array(memory.buffer, outPtr >>> 0, 9);
        out[0] = Number(near.distance) || 0;
        out[1] = Number(near.point[0]) || 0;
        out[2] = Number(near.point[1]) || 0;
        out[3] = Number(near.point[2]) || 0;
        out[4] = Number(near.tangent[0]) || 0;
        out[5] = Number(near.tangent[1]) || 0;
        out[6] = Number(near.tangent[2]) || 0;
        out[7] = Number.isInteger(near.elementId) ? near.elementId : (Number(near.sectionId) || 0);
        out[8] = Number.isFinite(near.gateWidth) ? near.gateWidth : 0;
        return 1;
      } catch {
        return 0;
      }
    },
  };

  const instance = await WebAssembly.instantiate(check.module, {
    wasi_snapshot_preview1: safeWasiImport,
    arena_env: arenaEnvImports,
  });

  const ex = instance.exports;
  // Bind memory & verify ceiling BEFORE running _initialize() so clock_time_get / libc init works cleanly!
  memory = ex.memory;
  assertMemoryBudget();
  if (typeof ex._initialize === "function") {
    wasi.initialize(instance);
    assertMemoryBudget();
  }

  const precomputeFn = typeof ex.arena_precompute === "function" ? ex.arena_precompute : ex.precompute;
  const sampleFn = typeof ex.arena_sample === "function" ? ex.arena_sample : ex.sample;
  const allocFn =
    typeof ex.arena_alloc === "function"
      ? ex.arena_alloc
      : typeof ex.alloc === "function"
        ? ex.alloc
        : typeof ex.malloc === "function"
          ? ex.malloc
          : null;
  const freeFn =
    typeof ex.arena_free === "function"
      ? ex.arena_free
      : typeof ex.free === "function"
        ? ex.free
        : null;

  function safeAlloc(byteLen, align = 4, label = "buffer") {
    const ptr = allocFn(byteLen) >>> 0;
    assertMemoryBudget();
    if (ptr === 0 || !checkWasmRange(ptr, byteLen, align)) {
      const err = new Error(`WASI sampler allocation failed or out-of-bounds for ${label} (ptr=${ptr}, bytes=${byteLen})`);
      err.code = "WASI_ALLOC_FAILED";
      throw err;
    }
    return ptr;
  }

  // Allocate reusable staging buffers in WASM linear memory
  let framePtr = 0;
  let oppPtr = 0;
  let outPtr = 0;
  let staticVehPtr = 0;
  let staticVehCap = 0;
  let outCap = maxObsBytes;
  const declaredObsBytes =
    obsInputs && obsInputs.length > 0
      ? obsInputs.reduce((sum, inp) => sum + (Number(inp.byteLength) || 0), 0)
      : 0;
  const minStaticOutBytes =
    declaredObsBytes > 0 && declaredObsBytes <= maxObsBytes ? declaredObsBytes : 64;

  if (allocFn) {
    framePtr = safeAlloc(WASI_FRAME_BYTES, 4, "frame");
    oppPtr = safeAlloc(MAX_WASI_OPPONENTS * WASI_OPPONENT_BYTES, 4, "opponents");
    outPtr = safeAlloc(outCap, 4, "obs_out");
  } else {
    // Fallback for minimal freestanding modules without an allocator:
    // validate every returned static pointer strictly against memory bounds & alignment.
    if (typeof ex.arena_frame_ptr === "function") {
      const p = ex.arena_frame_ptr() >>> 0;
      if (!checkWasmRange(p, WASI_FRAME_BYTES, 4)) {
        const err = new Error(`WASI arena_frame_ptr() returned invalid/OOB pointer ${p}`);
        err.code = "WASI_INVALID_POINTER";
        throw err;
      }
      framePtr = p;
    }
    if (typeof ex.arena_opp_ptr === "function") {
      const p = ex.arena_opp_ptr() >>> 0;
      if (!checkWasmRange(p, MAX_WASI_OPPONENTS * WASI_OPPONENT_BYTES, 4)) {
        const err = new Error(`WASI arena_opp_ptr() returned invalid/OOB pointer ${p}`);
        err.code = "WASI_INVALID_POINTER";
        throw err;
      }
      oppPtr = p;
    }
    if (typeof ex.arena_out_ptr === "function") {
      const p = ex.arena_out_ptr() >>> 0;
      if (!checkWasmRange(p, minStaticOutBytes, 4)) {
        const err = new Error(`WASI arena_out_ptr() returned invalid/OOB pointer ${p}`);
        err.code = "WASI_INVALID_POINTER";
        throw err;
      }
      outPtr = p;
      outCap = Math.min(maxObsBytes, memory.buffer.byteLength - p);
    }
    if (typeof ex.arena_veh_ptr === "function") {
      const p = ex.arena_veh_ptr() >>> 0;
      const cap =
        typeof ex.arena_veh_cap === "function"
          ? ex.arena_veh_cap() >>> 0
          : Math.max(0, memory.buffer.byteLength - p);
      if (cap === 0 || !checkWasmRange(p, cap, 1)) {
        const err = new Error(`WASI arena_veh_ptr() returned invalid/OOB range ptr=${p} cap=${cap}`);
        err.code = "WASI_INVALID_POINTER";
        throw err;
      }
      staticVehPtr = p;
      staticVehCap = cap;
    }
  }

  function decodeRawObsBytes(rawSlice) {
    const copy = new Uint8Array(rawSlice.byteLength);
    copy.set(rawSlice);
    if (obsInputs && obsInputs.length > 1) {
      return unpackPackedObsBuffer(copy, obsInputs);
    }
    if (obsInputs && obsInputs.length === 1) {
      const elemType = obsInputs[0].elemType;
      const elemBytes =
        elemType === 2 || elemType === 3 || elemType === 9
          ? 1
          : elemType === 4 || elemType === 5 || elemType === 10
            ? 2
            : elemType === 7
              ? 8
              : 4;
      if (copy.byteLength % elemBytes !== 0) {
        const err = new Error(
          `WASI sampler returned ${copy.byteLength} B which is not aligned to ${elemBytes}-byte dtype for input "${obsInputs[0].name}"`
        );
        err.code = "SAMPLER_INVALID_RETURN";
        throw err;
      }
      switch (elemType) {
        case 2:
        case 9:
          return copy;
        case 3:
          return new Int8Array(copy.buffer);
        case 4:
        case 10:
          return new Uint16Array(copy.buffer);
        case 5:
          return new Int16Array(copy.buffer);
        case 6:
          return new Int32Array(copy.buffer);
        case 7:
          return new BigInt64Array(copy.buffer);
        case 1:
        default:
          return new Float32Array(copy.buffer);
      }
    }
    return copy.byteLength % 4 === 0 ? new Float32Array(copy.buffer) : copy;
  }

  return {
    isWasi: true,
    exportsList: check.exportsList,
    precompute(trackWorld, vehicleSpec = null) {
      let worldPtr = 0;
      let worldLen = 0;
      let vehPtr = 0;
      let vehLen = 0;
      let vehAllocated = false;
      try {
        if (allocFn && trackWorld) {
          const worldBin = encodeTrackWorldBinary(trackWorld);
          if (worldBin.byteLength > 0) {
            worldPtr = safeAlloc(worldBin.byteLength, 1, "trackWorld");
            new Uint8Array(memory.buffer, worldPtr, worldBin.byteLength).set(worldBin);
            worldLen = worldBin.byteLength;
          }
        }
        if (vehicleSpec && (allocFn || (staticVehPtr > 0 && staticVehCap > 0))) {
          const vehBytes = TEXT_ENCODER.encode(JSON.stringify(vehicleSpec));
          if (vehBytes.byteLength > 0) {
            if (allocFn) {
              vehPtr = safeAlloc(vehBytes.byteLength, 1, "vehicleSpec");
              vehAllocated = true;
            } else {
              if (vehBytes.byteLength > staticVehCap || !checkWasmRange(staticVehPtr, vehBytes.byteLength, 1)) {
                const err = new Error(
                  `WASI static vehicleSpec buffer too small (${staticVehCap}B < ${vehBytes.byteLength}B)`
                );
                err.code = "WASI_ALLOC_FAILED";
                throw err;
              }
              vehPtr = staticVehPtr;
            }
            new Uint8Array(memory.buffer, vehPtr, vehBytes.byteLength).set(vehBytes);
            vehLen = vehBytes.byteLength;
          }
        }
        const ret = precomputeFn(worldPtr, worldLen, vehPtr, vehLen) | 0;
        assertMemoryBudget();
        if (ret < 0) {
          const err = new Error(`WASI sampler precompute returned error code ${ret}`);
          err.code = "SAMPLER_PRECOMPUTE_ERROR";
          throw err;
        }
        // Account for actual WASM linear memory allocated during precompute (cannot evade 128 MB cap by returning 0)
        const linearMemBytes = memory ? memory.buffer.byteLength : 0;
        return {
          cacheBytes: Math.max(ret, linearMemBytes),
          subscribe: {
            dynamicObstacleTriangles: false,
            movableSurfaces: true,
            eventZones: true,
          },
        };
      } finally {
        if (freeFn) {
          if (worldPtr) freeFn(worldPtr);
          if (vehAllocated && vehPtr) freeFn(vehPtr);
        }
      }
    },
    sample(frameState, queries, opponents = [], _dynamicWorld = null) {
      activeQueries = queries || null;
      if (framePtr > 0) {
        const frameView = new Float32Array(memory.buffer, framePtr, WASI_FRAME_FLOATS);
        packArenaFrameV1(frameState, frameView);
      }
      let oppCount = 0;
      if (oppPtr > 0 && Array.isArray(opponents) && opponents.length > 0) {
        const oppView = new Float32Array(memory.buffer, oppPtr, MAX_WASI_OPPONENTS * WASI_OPPONENT_FLOATS);
        oppCount = packArenaOpponentsV1(opponents, oppView);
      }
      const written = sampleFn(framePtr, WASI_FRAME_BYTES, oppPtr, oppCount, outPtr, outCap) | 0;
      assertMemoryBudget();
      if (
        written <= 0 ||
        written > outCap ||
        !checkWasmRange(outPtr, written, 1)
      ) {
        const err = new Error(
          `WASI sampler sample() returned invalid byte count ${written} (expected 1..${outCap}, outPtr=${outPtr})`
        );
        err.code = written > outCap ? "OBS_BYTES_EXCEEDED" : "SAMPLER_INVALID_RETURN";
        throw err;
      }
      const rawSlice = new Uint8Array(memory.buffer, outPtr, written);
      return decodeRawObsBytes(rawSlice);
    },
  };
}
