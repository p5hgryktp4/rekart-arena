/*
 * ReKart Arena — Unified ONNX Tensor Contract & Runtime Bridge
 *
 * Single source of truth shared across:
 *   - `arena/judge/sandbox-worker.mjs` (1-Car-1-Sandbox TEE worker)
 *   - `arena/cli/rekart-arena-verify.mjs` & `arena/cli/verify-sampler-worker.mjs`
 *   - `arena/dashboard/replay-runner.mjs`
 *
 * Guarantees:
 *   - Native dtype & true N-D shape preservation (`float32`, `uint8`, `int8`,
 *     `float16`, `uint16`, `int16`, `int32`, `int64`, `bool`) — NEVER forces
 *     `Float32Array.from` or hardcoded 2D `[1, len]` shapes.
 *   - Supports both legacy single TypedArray returns AND named multi-input maps
 *     (`{ img: Float32Array, ego: Float32Array, opp: Float32Array }`, etc.).
 *   - Supports single and multi-tensor recurrent hidden states (3D GRU `h_in/h_out`,
 *     LSTM `(h_in/h_out, c_in/c_out)`, etc.) with guaranteed Step-0 zero-tensor
 *     binding on `onnxruntime-node`, Python ORT, and pure-JS runners.
 *   - Supports one-shot `precompute.onnx` (`mode: "precompute"`).
 *
 * Zero required npm dependencies; `onnxruntime-node` is loaded dynamically when present.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import {
  ONNX_DTYPE_INFO,
  classifyOnnxModelIo,
  createSimpleOnnxRunner,
  float16BitsToFloat32,
  float32ToFloat16Bits,
  parseOnnxModelProto,
} from "./onnx-static-audit.mjs";
import { ARENA_LIMITS } from "./submission-spec.mjs";

const HAS_FLOAT16_ARRAY = typeof globalThis.Float16Array === "function";
const NODE_REQUIRE = createRequire(import.meta.url);
const JUDGE_ORT_FALLBACK_PATH = "/opt/rekart-runtimes/onnxruntime/node_modules/onnxruntime-node";

/**
 * Decode 7-bit control mask from policy output logits across ALL native dtypes
 * (including IEEE-754 float16 bit-encoded Uint16Array from onnxruntime-node / Python ORT).
 */
export function logitsToActionMask7Bit(logits, elemType = 1) {
  let mask = 0;
  const n = Math.min(7, logits ? logits.length : 0);
  const isFp16Bits = elemType === 10 && logits instanceof Uint16Array;
  for (let i = 0; i < n; i += 1) {
    const val = isFp16Bits ? float16BitsToFloat32(logits[i]) : Number(logits[i]);
    if (Number.isFinite(val) && val > 0) {
      mask |= 1 << i;
    }
  }
  return mask & 0x7f;
}

export function isSupportedObsTypedArray(val) {
  if (!val || !ArrayBuffer.isView(val)) return false;
  if (
    val instanceof Float32Array ||
    val instanceof Uint8Array ||
    val instanceof Int8Array ||
    val instanceof Uint16Array ||
    val instanceof Int16Array ||
    val instanceof Int32Array ||
    val instanceof BigInt64Array
  ) {
    return true;
  }
  if (HAS_FLOAT16_ARRAY && val instanceof globalThis.Float16Array) {
    return true;
  }
  return false;
}

export function typedArrayTag(arr) {
  if (arr instanceof Float32Array) return "f32";
  if (arr instanceof Uint8Array) return "u8";
  if (arr instanceof Int8Array) return "i8";
  if (arr instanceof Uint16Array) return "u16";
  if (arr instanceof Int16Array) return "i16";
  if (arr instanceof Int32Array) return "i32";
  if (arr instanceof BigInt64Array) return "i64";
  if (HAS_FLOAT16_ARRAY && arr instanceof globalThis.Float16Array) return "f16";
  return "f32";
}

export function typedArrayFromTagAndBuffer(tag, rawBuf) {
  const copy = new Uint8Array(rawBuf.byteLength);
  copy.set(rawBuf);
  switch (tag) {
    case "u8":
      return copy;
    case "i8":
      return new Int8Array(copy.buffer);
    case "u16":
      return new Uint16Array(copy.buffer);
    case "i16":
      return new Int16Array(copy.buffer);
    case "i32":
      return new Int32Array(copy.buffer);
    case "i64":
      return new BigInt64Array(copy.buffer);
    case "f16":
      return HAS_FLOAT16_ARRAY ? new globalThis.Float16Array(copy.buffer) : new Uint16Array(copy.buffer);
    case "f32":
    default:
      return new Float32Array(copy.buffer);
  }
}

export function makeZeroTypedArrayForOnnx(elemType, numel) {
  const n = Math.max(0, Math.trunc(Number(numel) || 0));
  switch (elemType) {
    case 2:
    case 9:
      return new Uint8Array(n);
    case 3:
      return new Int8Array(n);
    case 4:
      return new Uint16Array(n);
    case 5:
      return new Int16Array(n);
    case 6:
      return new Int32Array(n);
    case 7:
      return new BigInt64Array(n);
    case 10:
      return new Uint16Array(n); // IEEE-754 float16 bit-level representation for ORT/WASI/JS
    case 1:
    default:
      return new Float32Array(n);
  }
}

export function coerceTypedArrayForOnnx(arr, elemType, expectedNumel, tensorName = "input") {
  if (!isSupportedObsTypedArray(arr)) {
    throw new Error(`Input "${tensorName}" must be a TypedArray`);
  }
  if (expectedNumel > 0 && arr.length !== expectedNumel) {
    throw new Error(
      `Input "${tensorName}" element count mismatch: got ${arr.length}, expected ${expectedNumel}`
    );
  }
  switch (elemType) {
    case 1: // FLOAT
      if (arr instanceof Float32Array) return arr;
      if (HAS_FLOAT16_ARRAY && arr instanceof globalThis.Float16Array) {
        return Float32Array.from(arr);
      }
      return Float32Array.from(arr, (v) => Number(v));
    case 2: // UINT8
      if (arr instanceof Uint8Array) return arr;
      return Uint8Array.from(arr, (v) => Number(v));
    case 3: // INT8
      if (arr instanceof Int8Array) return arr;
      return Int8Array.from(arr, (v) => Number(v));
    case 4: // UINT16
      if (arr instanceof Uint16Array) return arr;
      return Uint16Array.from(arr, (v) => Number(v));
    case 5: // INT16
      if (arr instanceof Int16Array) return arr;
      return Int16Array.from(arr, (v) => Number(v));
    case 6: // INT32
      if (arr instanceof Int32Array) return arr;
      return Int32Array.from(arr, (v) => Math.trunc(Number(v)));
    case 7: // INT64
      if (arr instanceof BigInt64Array) return arr;
      return BigInt64Array.from(arr, (v) => BigInt(Math.trunc(Number(v))));
    case 9: // BOOL
      if (arr instanceof Uint8Array) return arr;
      return Uint8Array.from(arr, (v) => (v ? 1 : 0));
    case 10: { // FLOAT16
      if (arr instanceof Uint16Array) return arr;
      if (HAS_FLOAT16_ARRAY && arr instanceof globalThis.Float16Array) {
        return new Uint16Array(arr.buffer, arr.byteOffset, arr.length);
      }
      const out = new Uint16Array(arr.length);
      for (let i = 0; i < arr.length; i += 1) {
        out[i] = float32ToFloat16Bits(Number(arr[i]));
      }
      return out;
    }
    default:
      return arr instanceof Float32Array ? arr : Float32Array.from(arr, (v) => Number(v));
  }
}

export function unpackPackedObsBuffer(rawBytes, obsInputs) {
  const rawU8 = rawBytes instanceof Uint8Array
    ? rawBytes
    : new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  if (!Array.isArray(obsInputs) || obsInputs.length === 0) {
    return null;
  }
  const map = {};
  let cursor = 0;
  for (const inp of obsInputs) {
    const need = inp.byteSize;
    if (cursor + need > rawU8.byteLength) {
      throw new Error(
        `Packed observation buffer (${rawU8.byteLength} B) truncated for input "${inp.name}" (needs ${need} B at offset ${cursor})`
      );
    }
    const copy = new Uint8Array(need);
    copy.set(rawU8.subarray(cursor, cursor + need));
    cursor += need;
    switch (inp.elemType) {
      case 2:
      case 9:
        map[inp.name] = copy;
        break;
      case 3:
        map[inp.name] = new Int8Array(copy.buffer);
        break;
      case 4:
      case 10:
        map[inp.name] = new Uint16Array(copy.buffer);
        break;
      case 5:
        map[inp.name] = new Int16Array(copy.buffer);
        break;
      case 6:
        map[inp.name] = new Int32Array(copy.buffer);
        break;
      case 7:
        map[inp.name] = new BigInt64Array(copy.buffer);
        break;
      case 1:
      default:
        map[inp.name] = new Float32Array(copy.buffer);
        break;
    }
  }
  return map;
}

/**
 * Normalize return value of `sampler.sample(...)`:
 *   1. Single TypedArray (`Float32Array`, `Uint8Array`, `Uint16Array`, `Int32Array`, `BigInt64Array`, ...)
 *   2. Named tensor map (`{ img: Float32Array, ego: Float32Array, opp: Float32Array }`)
 *   3. Wrapper object (`{ obs: TypedArray | NamedMap, debugPrimitives?: ... }`)
 */
export function extractSamplerOutput(sampleResult) {
  if (!sampleResult) return null;

  if (isSupportedObsTypedArray(sampleResult)) {
    return {
      kind: "single",
      tensor: sampleResult,
      tensors: null,
      totalBytes: sampleResult.byteLength,
      debugPrimitives: null,
    };
  }

  if (typeof sampleResult !== "object" || Array.isArray(sampleResult)) {
    return null;
  }

  let debugPrimitives = null;
  let candidate = sampleResult;
  if (Object.prototype.hasOwnProperty.call(sampleResult, "obs") && !isSupportedObsTypedArray(sampleResult)) {
    debugPrimitives = sampleResult.debugPrimitives || null;
    candidate = sampleResult.obs;
    if (isSupportedObsTypedArray(candidate)) {
      return {
        kind: "single",
        tensor: candidate,
        tensors: null,
        totalBytes: candidate.byteLength,
        debugPrimitives,
      };
    }
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return null;
    }
  }

  const keys = Object.keys(candidate);
  if (keys.length === 0) return null;
  const tensors = {};
  let totalBytes = 0;
  for (const k of keys) {
    if (k === "debugPrimitives") {
      if (!debugPrimitives) debugPrimitives = candidate[k];
      continue;
    }
    const v = candidate[k];
    if (!isSupportedObsTypedArray(v)) {
      return null;
    }
    tensors[k] = v;
    totalBytes += v.byteLength;
  }
  const tensorNames = Object.keys(tensors);
  if (tensorNames.length === 0) return null;

  return {
    kind: "map",
    tensor: null,
    tensors,
    totalBytes,
    debugPrimitives,
  };
}

export function validateFiniteTypedArray(arr, elemType = 0, label = "obs") {
  if (arr instanceof Float32Array || (HAS_FLOAT16_ARRAY && arr instanceof globalThis.Float16Array)) {
    for (let i = 0; i < arr.length; i += 1) {
      if (!Number.isFinite(arr[i])) {
        return `${label}[${i}] is non-finite (${arr[i]})`;
      }
    }
  } else if (elemType === 10 && arr instanceof Uint16Array) {
    for (let i = 0; i < arr.length; i += 1) {
      const f = float16BitsToFloat32(arr[i]);
      if (!Number.isFinite(f)) {
        return `${label}[${i}] (float16) is non-finite`;
      }
    }
  }
  return null;
}

export function validateSamplerOutput(extracted, { maxObsBytes = ARENA_LIMITS.MAX_OBS_BYTES, io = null } = {}) {
  if (!extracted || extracted.totalBytes <= 0) {
    return {
      ok: false,
      code: "SAMPLER_INVALID_RETURN",
      message:
        "sampler.sample() must return a non-empty TypedArray (Float32Array/Uint8Array/Int32Array/BigInt64Array/Uint16Array) or a named map { inputName: TypedArray }",
    };
  }
  if (extracted.totalBytes > maxObsBytes) {
    return {
      ok: false,
      code: "OBS_BYTES_EXCEEDED",
      message: `sampler returned ${extracted.totalBytes} bytes (limit ${maxObsBytes} bytes)`,
    };
  }

  const inputTypeByName = new Map();
  if (io && Array.isArray(io.obsInputs)) {
    for (const inp of io.obsInputs) inputTypeByName.set(inp.name, inp);
  }

  if (extracted.kind === "single") {
    const singleSpec = io && Array.isArray(io.obsInputs) && io.obsInputs.length === 1 ? io.obsInputs[0] : null;
    const err = validateFiniteTypedArray(extracted.tensor, singleSpec ? singleSpec.elemType : 0, "obs");
    if (err) return { ok: false, code: "OBS_NON_FINITE", message: err };
    return { ok: true };
  }

  for (const [name, arr] of Object.entries(extracted.tensors)) {
    const spec = inputTypeByName.get(name);
    const err = validateFiniteTypedArray(arr, spec ? spec.elemType : 0, `obs.${name}`);
    if (err) return { ok: false, code: "OBS_NON_FINITE", message: err };
  }
  if (io && Array.isArray(io.obsInputs) && io.obsInputs.length > 0) {
    for (const inp of io.obsInputs) {
      const arr = extracted.tensors[inp.name];
      if (!arr) {
        return {
          ok: false,
          code: "OBS_MISSING_INPUT",
          message: `sampler map missing required ONNX observation input "${inp.name}"`,
        };
      }
      const expectedNumel = inp.dims.reduce((p, d) => p * Math.max(1, d), 1);
      if (expectedNumel > 0 && arr.length !== expectedNumel) {
        return {
          ok: false,
          code: "OBS_SHAPE_MISMATCH",
          message: `sampler input "${inp.name}" has ${arr.length} elements, expected ${expectedNumel} (dims [${inp.dims.join(",")}])`,
        };
      }
    }
  }
  return { ok: true };
}

export function hashObsPayload(extracted) {
  const h = crypto.createHash("sha256");
  if (!extracted) return h.digest("hex");
  if (extracted.kind === "single") {
    const arr = extracted.tensor;
    h.update(typedArrayTag(arr));
    h.update(":");
    h.update(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
    return h.digest("hex");
  }
  const names = Object.keys(extracted.tensors).sort();
  for (const name of names) {
    const arr = extracted.tensors[name];
    h.update(name);
    h.update(":");
    h.update(typedArrayTag(arr));
    h.update(":");
    h.update(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
    h.update("|");
  }
  return h.digest("hex");
}

export function serializeObsForIpc(extracted) {
  if (extracted.kind === "single") {
    const arr = extracted.tensor;
    const raw = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    return {
      kind: "single",
      dtype: typedArrayTag(arr),
      byteLength: arr.byteLength,
      obsBase64: raw.toString("base64"),
    };
  }
  const tensors = {};
  for (const [name, arr] of Object.entries(extracted.tensors)) {
    const raw = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    tensors[name] = {
      dtype: typedArrayTag(arr),
      byteLength: arr.byteLength,
      dataBase64: raw.toString("base64"),
    };
  }
  return {
    kind: "map",
    byteLength: extracted.totalBytes,
    tensors,
  };
}

export function deserializeObsFromIpc(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.kind === "map" && payload.tensors && typeof payload.tensors === "object") {
    const tensors = {};
    let totalBytes = 0;
    for (const [name, entry] of Object.entries(payload.tensors)) {
      const rawBuf = Buffer.from(entry.dataBase64, "base64");
      const arr = typedArrayFromTagAndBuffer(entry.dtype, rawBuf);
      tensors[name] = arr;
      totalBytes += arr.byteLength;
    }
    return {
      kind: "map",
      tensor: null,
      tensors,
      totalBytes,
      debugPrimitives: null,
    };
  }
  if (typeof payload.obsBase64 === "string") {
    const rawBuf = Buffer.from(payload.obsBase64, "base64");
    const arr = typedArrayFromTagAndBuffer(payload.dtype || "f32", rawBuf);
    return {
      kind: "single",
      tensor: arr,
      tensors: null,
      totalBytes: arr.byteLength,
      debugPrimitives: null,
    };
  }
  return null;
}

export function obsPayloadToRunnerInput(extracted) {
  if (!extracted) return null;
  return extracted.kind === "map" ? extracted.tensors : extracted.tensor;
}

export function computeHiddenStateBytes(hiddenStateOrMap) {
  if (!hiddenStateOrMap) return 0;
  if (ArrayBuffer.isView(hiddenStateOrMap)) return hiddenStateOrMap.byteLength;
  if (typeof hiddenStateOrMap === "object") {
    let total = 0;
    for (const v of Object.values(hiddenStateOrMap)) {
      if (ArrayBuffer.isView(v)) total += v.byteLength;
    }
    return total;
  }
  return 0;
}

/**
 * Create an `onnxruntime-node` runner using exact parsed ONNX dims/dtypes.
 * Fixes the Step-0 hidden-state bug by zero-initializing ALL recurrent state inputs
 * on step 0 (and preserving multi-input named feeds & native dtypes).
 */
function makeOrtTensor(Tensor, ortType, typed, dims) {
  const t = new Tensor(ortType, typed, dims);
  // Node 24+ exposes globalThis.Float16Array; onnxruntime-common wraps float16
  // Uint16Array into Float16Array, which current onnxruntime-node N-API bindings
  // misread as 0 bytes / wrong typedarray enum. Preserve Uint16Array cpuData when so.
  if (
    ortType === "float16" &&
    typed instanceof Uint16Array &&
    HAS_FLOAT16_ARRAY &&
    t &&
    t.cpuData instanceof globalThis.Float16Array
  ) {
    t.cpuData = typed;
  }
  return t;
}

async function loadOnnxRuntimeNodeModule() {
  // 1. CJS require respects NODE_PATH (e.g. /opt/rekart-runtimes/onnxruntime/node_modules in Dockerfile.judge)
  try {
    const mod = NODE_REQUIRE("onnxruntime-node");
    if (mod) return mod;
  } catch {
    // ignore and try fallbacks
  }
  // 2. Explicit production container path fallback
  try {
    if (fs.existsSync(JUDGE_ORT_FALLBACK_PATH)) {
      const mod = NODE_REQUIRE(JUDGE_ORT_FALLBACK_PATH);
      if (mod) return mod;
    }
  } catch {
    // ignore
  }
  // 3. Standard ESM resolution fallback
  try {
    return await import("onnxruntime-node");
  } catch {
    return null;
  }
}

export async function tryCreateOnnxRuntimeNodeRunner(modelBytes, opts = {}) {
  let ort = opts.ortModule || null;
  if (!ort) {
    ort = await loadOnnxRuntimeNodeModule();
    if (!ort) return null;
  }
  const InferenceSession = ort.InferenceSession || (ort.default && ort.default.InferenceSession);
  const Tensor = ort.Tensor || (ort.default && ort.default.Tensor);
  if (!InferenceSession || !Tensor) return null;

  const u8 = modelBytes instanceof Uint8Array ? modelBytes : new Uint8Array(modelBytes);
  const modelProto = opts.modelProto || parseOnnxModelProto(u8);
  const io = classifyOnnxModelIo(modelProto, {
    mode: opts.mode || "policy",
    ioHints: opts.ioHints || null,
  });

  const session = await InferenceSession.create(u8, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });

  return {
    backend: "onnxruntime-node",
    io,
    async run(obsInput, hiddenStateInput = null) {
      const feeds = {};

      // 1. Bind ALL observation / precompute inputs with exact dims & native dtype
      const isNamedMap =
        obsInput &&
        typeof obsInput === "object" &&
        !ArrayBuffer.isView(obsInput) &&
        !Array.isArray(obsInput);

      let resolvedObsMap = null;
      if (isNamedMap) {
        resolvedObsMap = obsInput;
      } else if (io.obsInputs.length === 1) {
        resolvedObsMap = { [io.obsInputs[0].name]: obsInput };
      } else if (io.obsInputs.length > 1 && ArrayBuffer.isView(obsInput)) {
        resolvedObsMap = unpackPackedObsBuffer(obsInput, io.obsInputs);
      } else if (io.inputs.length > 0) {
        resolvedObsMap = { [io.inputs[0].name]: obsInput };
      }

      for (const inp of io.obsInputs) {
        const raw = resolvedObsMap ? resolvedObsMap[inp.name] : null;
        if (!raw) {
          throw new Error(`Missing required ONNX input "${inp.name}"`);
        }
        const dims = inp.dims.length > 0 ? inp.dims : [1, raw.length];
        const numel = dims.reduce((p, d) => p * Math.max(1, d), 1);
        const typed = coerceTypedArrayForOnnx(raw, inp.elemType, numel, inp.name);
        const dtypeInfo = ONNX_DTYPE_INFO[inp.elemType] || ONNX_DTYPE_INFO[1];
        feeds[inp.name] = makeOrtTensor(Tensor, dtypeInfo.ortType, typed, dims);
      }

      // 2. Bind ALL recurrent hidden-state inputs — ALWAYS zero-initialized on step 0!
      const isHiddenMap =
        hiddenStateInput &&
        typeof hiddenStateInput === "object" &&
        !ArrayBuffer.isView(hiddenStateInput) &&
        !Array.isArray(hiddenStateInput);

      for (let si = 0; si < io.statePairs.length; si += 1) {
        const pair = io.statePairs[si];
        const dims = pair.dims;
        const numel = dims.reduce((p, d) => p * Math.max(1, d), 1);
        let rawH = null;
        if (isHiddenMap) {
          rawH = hiddenStateInput[pair.inName] || (pair.outName ? hiddenStateInput[pair.outName] : null) || null;
        } else if (si === 0 && hiddenStateInput && ArrayBuffer.isView(hiddenStateInput)) {
          rawH = hiddenStateInput;
        }
        const typedH = rawH
          ? coerceTypedArrayForOnnx(rawH, pair.elemType, numel, pair.inName)
          : makeZeroTypedArrayForOnnx(pair.elemType, numel);
        const dtypeInfo = ONNX_DTYPE_INFO[pair.elemType] || ONNX_DTYPE_INFO[1];
        feeds[pair.inName] = makeOrtTensor(Tensor, dtypeInfo.ortType, typedH, dims);
      }

      const res = await session.run(feeds);

      const outputs = {};
      for (const outSpec of io.outputs) {
        const t = res[outSpec.name];
        if (t && t.data) outputs[outSpec.name] = t.data;
      }

      if (io.mode === "precompute") {
        return {
          logits: null,
          hiddenState: null,
          hiddenStates: null,
          outputs,
        };
      }

      const primaryOutName = io.primaryOutput ? io.primaryOutput.name : (io.outputs[0] && io.outputs[0].name);
      const logitsTensor = primaryOutName ? res[primaryOutName] : null;
      let hiddenStates = null;
      if (io.statePairs.length > 0) {
        hiddenStates = {};
        for (const pair of io.statePairs) {
          if (!pair.outName) continue;
          const outT = res[pair.outName];
          if (outT && outT.data) {
            hiddenStates[pair.inName] = outT.data;
          }
        }
      }
      const firstHidden =
        io.statePairs.length > 0 && hiddenStates ? hiddenStates[io.statePairs[0].inName] || null : null;

      return {
        logits: logitsTensor && logitsTensor.data ? logitsTensor.data : new Float32Array(7),
        hiddenState: firstHidden,
        hiddenStates,
        outputs,
      };
    },
    async dispose() {
      if (session && typeof session.release === "function") {
        try {
          await session.release();
        } catch {
          // ignore
        }
      }
    },
  };
}

export async function createUnifiedOnnxRunner(modelBytes, opts = {}) {
  const u8 = modelBytes instanceof Uint8Array ? modelBytes : new Uint8Array(modelBytes);
  const modelProto = opts.modelProto || parseOnnxModelProto(u8);
  const requestedRuntime = String(opts.onnxRuntime || process.env.REKART_ONNX_RUNTIME || "")
    .trim()
    .toLowerCase();
  const forcePureJs = opts.preferPureJs === true || requestedRuntime === "pure-js";

  // Prefer native single-core onnxruntime-node FIRST whenever installed so Judge, Verify,
  // and Replay execute identical compiled CPU kernels (pure-JS fallback only when ORT absent
  // or explicitly requested).
  if (!forcePureJs) {
    const ortRunner = await tryCreateOnnxRuntimeNodeRunner(u8, { ...opts, modelProto });
    if (ortRunner) return ortRunner;
    if (requestedRuntime === "onnxruntime-node") {
      throw new Error("onnxruntime-node was explicitly requested but is not installed");
    }
  }

  const simpleRunner = createSimpleOnnxRunner(modelProto, {
    mode: opts.mode || "policy",
    ioHints: opts.ioHints || null,
  });
  if (simpleRunner && simpleRunner.supported) {
    return {
      backend: "pure-js-onnx",
      io: simpleRunner.io,
      run(obs, hiddenState) {
        return simpleRunner.run(obs, hiddenState);
      },
      async dispose() {},
    };
  }

  if (forcePureJs) {
    const fallbackOrt = await tryCreateOnnxRuntimeNodeRunner(u8, { ...opts, modelProto });
    if (fallbackOrt) return fallbackOrt;
  }

  const unsupported =
    simpleRunner && Array.isArray(simpleRunner.unsupportedOps)
      ? simpleRunner.unsupportedOps.join(", ")
      : "unknown";
  throw new Error(`ONNX model uses ops not supported by built-in pure-JS runner: ${unsupported}`);
}
