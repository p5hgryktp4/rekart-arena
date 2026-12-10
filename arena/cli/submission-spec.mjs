/*
 * ReKart Arena — Submission Specification & Static Hygiene Gate
 *
 * Single source of truth for submission schema, hard compute/size/latency caps,
 * manifest validation, forbidden file/import scanning, and official ONNX
 * operator whitelist. Zero external npm dependencies.
 */

import path from "node:path";
import {
  ARENA_CONTROL_BITS,
  ARENA_STEP_DT_MS,
  ARENA_SUPPORTED_ENGINE_IDS,
  arenaDurationMsToSteps,
  isSupportedArenaEngineId,
  resolveArenaLeaderboardId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
export { arenaDurationMsToSteps };
import { hashKartId } from "../byoa/canonical-hash.mjs";

export const ARENA_SUBMISSION_SCHEMA = "rekart-arena-submission/v2";
export const ARENA_TEE_ATTESTATION_SCHEMA = "rekart-arena-tee-attestation/v1";
export const ARENA_TEE_ENVELOPE_SCHEMA = "rekart-arena-tee-envelope/v1";
export const TEAM_SLUG_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidTeamSlug(slug) {
  return typeof slug === "string" && TEAM_SLUG_RX.test(slug) && !slug.includes("..");
}

export const ARENA_LIMITS = Object.freeze({
  STEP_DT_MS: ARENA_STEP_DT_MS, // 16 ms (62.5 Hz)
  CONTROL_MASK_BITS: 7,
  CONTROL_MASK: ARENA_CONTROL_BITS.MASK, // 0x7F (V1 Exceed enabled)
  SPEED_TIER: "official_default",

  // Package & memory budgets (Route A: AMD SEV-SNP multi-core CPU TEE)
  MAX_PACKAGE_BYTES: 67_108_864, // 64 MB
  MAX_SAMPLER_STATIC_CACHE_BYTES: 134_217_728, // 128 MB
  MAX_OBS_BYTES: 262_144, // 256 KB (native dtype bytes across all obs inputs)
  MAX_HIDDEN_STATE_BYTES: 65_536, // 64 KB (sum across all recurrent state tensors)
  MAX_SANDBOX_MEMORY_BYTES: 1_073_741_824, // 1 GB per car sandbox
  MAX_SANDBOX_MEMORY_MB: 1024,

  // Compute & unified end-to-end latency budgets (single-core CPU deterministic @ 16 ms / 62.5 Hz)
  MAX_SAMPLER_PRECOMPUTE_MS: 5000, // 5 s (includes optional precompute.onnx)
  MAX_MODEL_MACS: 100_000_000, // 100M MACs/step anti-DoS static guardrail
  MAX_PRECOMPUTE_MODEL_MACS: 5_000_000_000, // 5B MACs one-shot per track (bounded by 5 s timer)
  MAX_E2E_STEP_P99_MS: 5.0, // Unified E2E P99 gate (sampler + model)
  MAX_E2E_STEP_HARD_KILL_MS: 15.0, // Unified single-step hard kill

  // ONNX bounds
  ONNX_OPSET_MIN: 17,
  ONNX_OPSET_MAX: 21,
  ONNX_IR_VERSION_MIN: 4,
  ONNX_IR_VERSION_MAX: 12,
});

export const ALLOWED_SAMPLER_FORMATS = Object.freeze(["mjs", "wasi", "wasm"]);
export const ALLOWED_SAMPLER_EXTENSIONS = Object.freeze([".mjs", ".wasm"]);

export const FORBIDDEN_FILE_EXTENSIONS = Object.freeze([
  ".pt",
  ".pth",
  ".pkl",
  ".pickle",
  ".ckpt",
  ".joblib",
  ".npy",
  ".npz",
  ".safetensors",
  ".so",
  ".dll",
  ".dylib",
  ".exe",
  ".bat",
  ".cmd",
  ".sh",
  ".ps1",
  ".py",
  ".pyc",
  ".pyo",
  ".pyd",
  ".node",
]);

export const FORBIDDEN_INLINE_KART_PARAM_KEYS = Object.freeze([
  "kartParams",
  "kart_params",
  "kartPhysics",
  "kart_physics",
  "customKart",
  "custom_kart",
  "kartOverride",
  "kart_override",
  "overrideParams",
  "override_params",
  "customPhysics",
  "custom_physics",
  "kartSpec",
  "kart_spec",
  "kartConfig",
  "kart_config",
  "physics",
  "core",
  "runtime",
  "speedTierOverride",
  "speed_tier_override",
]);

export const FORBIDDEN_SAMPLER_IMPORTS = Object.freeze([
  "node:http",
  "node:https",
  "node:http2",
  "node:net",
  "node:tls",
  "node:dgram",
  "node:dns",
  "node:fs",
  "node:fs/promises",
  "node:child_process",
  "node:cluster",
  "node:worker_threads",
  "node:vm",
  "node:os",
  "node:process",
  "node:inspector",
  "node:v8",
  "node:module",
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dgram",
  "dns",
  "fs",
  "fs/promises",
  "child_process",
  "cluster",
  "worker_threads",
  "vm",
  "os",
  "process",
  "ws",
  "undici",
  "axios",
  "node-fetch",
  "got",
  "onnxruntime-node",
  "onnxruntime-web",
  "onnxruntime",
  "@tensorflow/tfjs",
  "@tensorflow/tfjs-node",
  "torch",
  "pytorch",
]);

export const ONNX_ALLOWED_DOMAINS = Object.freeze(new Set(["", "ai.onnx"]));

// Official standard ONNX (ai.onnx Opset 17-21) operator whitelist.
// Deliberately excludes CustomOps, Loop/Scan (unbounded execution), Einsum (arbitrary
// contractions bypassing static MAC bounds), and Python/Tree extensions.
export const ONNX_ALLOWED_OPS = Object.freeze(
  new Set([
    // Linear, MatMul, Convolution, Quantized GEMM/Conv
    "Gemm",
    "MatMul",
    "Conv",
    "ConvTranspose",
    "QLinearMatMul",
    "QLinearConv",
    "MatMulInteger",
    "ConvInteger",
    "QuantizeLinear",
    "DequantizeLinear",
    "DynamicQuantizeLinear",

    // Normalization & Pooling
    "BatchNormalization",
    "LayerNormalization",
    "InstanceNormalization",
    "GroupNormalization",
    "LpNormalization",
    "LRN",
    "MaxPool",
    "AveragePool",
    "GlobalAveragePool",
    "GlobalMaxPool",

    // Activations
    "Relu",
    "LeakyRelu",
    "PRelu",
    "Elu",
    "Selu",
    "Celu",
    "Sigmoid",
    "HardSigmoid",
    "Tanh",
    "Gelu",
    "HardSwish",
    "Mish",
    "Softplus",
    "Softsign",
    "Softmax",
    "LogSoftmax",
    "Clip",
    "ThresholdedRelu",

    // Elementwise Math & Logic
    "Add",
    "Sub",
    "Mul",
    "Div",
    "Pow",
    "Sqrt",
    "Abs",
    "Neg",
    "Exp",
    "Log",
    "Reciprocal",
    "Floor",
    "Ceil",
    "Round",
    "Sign",
    "Sin",
    "Cos",
    "Atan",
    "Erf",
    "Min",
    "Max",
    "Mean",
    "Sum",
    "Where",
    "Equal",
    "Greater",
    "GreaterOrEqual",
    "Less",
    "LessOrEqual",
    "And",
    "Or",
    "Not",
    "BitShift",
    "Cast",
    "IsNaN",
    "IsInf",

    // Reductions & Selection
    "ReduceMean",
    "ReduceSum",
    "ReduceMax",
    "ReduceMin",
    "ReduceProd",
    "ReduceL1",
    "ReduceL2",
    "ReduceLogSum",
    "ReduceLogSumExp",
    "ArgMax",
    "ArgMin",
    "TopK",

    // Single-step Recurrent cells
    "GRU",
    "LSTM",
    "RNN",

    // Tensor Shape, Indexing & Data Movement
    "Reshape",
    "Transpose",
    "Flatten",
    "Squeeze",
    "Unsqueeze",
    "Concat",
    "Split",
    "Slice",
    "Gather",
    "GatherElements",
    "GatherND",
    "ScatterElements",
    "ScatterND",
    "Pad",
    "Expand",
    "Tile",
    "Shape",
    "Size",
    "Constant",
    "ConstantOfShape",
    "Identity",
    "Dropout",
    "Resize",
    "DepthToSpace",
    "SpaceToDepth",
    "Range",
    "OneHot",
    "Trilu",
    "CumSum",
    "NonZero",
    "Scatter",
  ])
);

export function normalizeRelPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { ok: false, code: "INVALID_PATH", message: "Path must be a non-empty string" };
  }
  if (rawPath.includes("\0")) {
    return { ok: false, code: "INVALID_PATH", message: `Path contains NUL byte: ${rawPath}` };
  }
  if (rawPath.includes("\\")) {
    return { ok: false, code: "INVALID_PATH", message: `Backslashes forbidden in archive path: ${rawPath}` };
  }
  if (rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
    return { ok: false, code: "PATH_TRAVERSAL", message: `Absolute path forbidden: ${rawPath}` };
  }
  const normalized = path.posix.normalize(rawPath).replace(/^\.\//, "");
  if (normalized === ".." || normalized.startsWith("../") || normalized === ".") {
    return { ok: false, code: "PATH_TRAVERSAL", message: `Path traversal forbidden: ${rawPath}` };
  }
  return { ok: true, path: normalized };
}

export function detectForbiddenBinaryMagic(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) {
    return null;
  }
  // ZIP / PyTorch .pt archive magic: PK\x03\x04, PK\x05\x06, PK\x07\x08
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  ) {
    return {
      code: "FORBIDDEN_PYTORCH_OR_ZIP_MAGIC",
      message: "Detected ZIP/PyTorch archive magic header (PK) where raw model/asset is required",
    };
  }
  // Python Pickle protocol 2..5 header: 0x80 followed by protocol byte 2..5
  if (bytes[0] === 0x80 && bytes[1] >= 0x02 && bytes[1] <= 0x05) {
    return {
      code: "FORBIDDEN_PICKLE_MAGIC",
      message: `Detected Python pickle magic header (protocol ${bytes[1]})`,
    };
  }
  return null;
}

function stripJsComments(source) {
  let out = "";
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function scanSamplerSource(sourceText, relPath = "sampler.mjs") {
  const errors = [];
  if (typeof sourceText !== "string") {
    return {
      ok: false,
      errors: [{ code: "SAMPLER_UNREADABLE", message: `${relPath}: sampler source must be UTF-8 text` }],
    };
  }

  const stripped = stripJsComments(sourceText);
  const forbiddenImportSet = new Set(FORBIDDEN_SAMPLER_IMPORTS);

  // Static ES import specifiers: import ... from "spec" / import "spec"
  const importRx = /\bimport\s+(?:[^"'()]*?\bfrom\s+)?["']([^"']+)["']/g;
  for (let m; (m = importRx.exec(stripped)) !== null; ) {
    const spec = m[1].trim();
    if (forbiddenImportSet.has(spec) || spec.startsWith("node:") || /^https?:\/\//i.test(spec)) {
      errors.push({
        code: "FORBIDDEN_SAMPLER_IMPORT",
        message: `${relPath}: forbidden module import "${spec}"`,
      });
    }
  }

  // Dynamic import() or CommonJS require()
  if (/\bimport\s*\(/.test(stripped)) {
    errors.push({
      code: "FORBIDDEN_DYNAMIC_IMPORT",
      message: `${relPath}: dynamic import() is forbidden in sandboxed sampler`,
    });
  }
  if (/\brequire\s*\(/.test(stripped)) {
    errors.push({
      code: "FORBIDDEN_REQUIRE",
      message: `${relPath}: require() is forbidden in sandboxed sampler`,
    });
  }

  // Network, process, host module, reflection, and dynamic code execution APIs
  const bannedPatterns = [
    { rx: /\bfetch\b/, code: "FORBIDDEN_NETWORK_API", label: "fetch" },
    { rx: /\bWebSocket\b/, code: "FORBIDDEN_NETWORK_API", label: "WebSocket" },
    { rx: /\bXMLHttpRequest\b/, code: "FORBIDDEN_NETWORK_API", label: "XMLHttpRequest" },
    { rx: /\bEventSource\b/, code: "FORBIDDEN_NETWORK_API", label: "EventSource" },
    { rx: /\bprocess\b/, code: "FORBIDDEN_HOST_API", label: "process" },
    { rx: /\bchild_process\b/, code: "FORBIDDEN_HOST_API", label: "child_process" },
    {
      rx: /["'`](?:node:)?(?:child_process|fs|fs\/promises|net|http|https|http2|tls|dgram|dns|vm|worker_threads|module|os|process|inspector|v8)["'`]/,
      code: "FORBIDDEN_HOST_API",
      label: "forbidden host/network module reference",
    },
    { rx: /\bglobalThis\b/, code: "FORBIDDEN_SANDBOX_ESCAPE", label: "globalThis" },
    { rx: /\bwindow\b/, code: "FORBIDDEN_SANDBOX_ESCAPE", label: "window" },
    { rx: /\bglobal\s*(?:\.|\[)/, code: "FORBIDDEN_SANDBOX_ESCAPE", label: "global" },
    {
      rx: /\bconstructor\s*(?:\.\s*constructor|\[)|\bconstructor\b\s*\.\s*prototype|\[\s*["'`]constructor["'`]\s*\]/,
      code: "FORBIDDEN_SANDBOX_ESCAPE",
      label: "constructor reflection escape",
    },
    { rx: /__proto__|Object\s*\.\s*(?:getPrototypeOf|setPrototypeOf)/, code: "FORBIDDEN_SANDBOX_ESCAPE", label: "prototype escape" },
    { rx: /\bReflect\b/, code: "FORBIDDEN_SANDBOX_ESCAPE", label: "Reflect" },
    { rx: /\bProxy\b/, code: "FORBIDDEN_SANDBOX_ESCAPE", label: "Proxy" },
    { rx: /\beval\s*\(/, code: "FORBIDDEN_DYNAMIC_EXEC", label: "eval()" },
    { rx: /\bnew\s+Function\b|\bFunction\s*\(/, code: "FORBIDDEN_DYNAMIC_EXEC", label: "Function()" },
    { rx: /\bDeno\s*\.|\bBun\s*\./, code: "FORBIDDEN_HOST_API", label: "runtime host global" },
  ];

  for (const pat of bannedPatterns) {
    if (pat.rx.test(stripped)) {
      errors.push({
        code: pat.code,
        message: `${relPath}: forbidden API usage (${pat.label}) in sandboxed sampler`,
      });
    }
  }

  return { ok: errors.length === 0, errors };
}

export function normalizeBlacklist(blacklistInput) {
  const banned = new Set();
  const addEntry = (item) => {
    if (typeof item === "string" && item.trim()) {
      banned.add(item.trim().toLowerCase());
    } else if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim()) {
      banned.add(item.id.trim().toLowerCase());
    }
  };
  if (!blacklistInput) return banned;
  if (blacklistInput instanceof Set) {
    for (const k of blacklistInput) addEntry(k);
    return banned;
  }
  if (Array.isArray(blacklistInput)) {
    for (const k of blacklistInput) addEntry(k);
    return banned;
  }
  if (typeof blacklistInput === "object") {
    const arr =
      blacklistInput.bannedIds ||
      blacklistInput.bannedKartIds ||
      blacklistInput.banned_kart_ids ||
      blacklistInput.blacklist ||
      blacklistInput.karts ||
      [];
    if (Array.isArray(arr)) {
      for (const k of arr) addEntry(k);
    }
  }
  return banned;
}

export function validateManifest(manifest, opts = {}) {
  const errors = [];
  const warnings = [];

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return {
      ok: false,
      errors: [{ code: "MANIFEST_INVALID_JSON", message: "manifest.json must be a JSON object" }],
      warnings,
      normalized: null,
    };
  }

  if (manifest.schema !== ARENA_SUBMISSION_SCHEMA) {
    errors.push({
      code: "MANIFEST_SCHEMA_MISMATCH",
      message: `Expected schema "${ARENA_SUBMISSION_SCHEMA}", got "${String(manifest.schema)}"`,
    });
  }

  const team = typeof manifest.team === "string" ? manifest.team.trim() : "";
  if (!isValidTeamSlug(team)) {
    errors.push({
      code: "MANIFEST_INVALID_TEAM",
      message:
        'manifest.team must be 1-64 chars matching /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ without ".."',
    });
  }

  const engineId = typeof manifest.engineId === "string" ? manifest.engineId.trim() : "";
  if (!isSupportedArenaEngineId(engineId)) {
    errors.push({
      code: "MANIFEST_UNSUPPORTED_ENGINE",
      message: `Unsupported engineId "${engineId}" (allowed: ${ARENA_SUPPORTED_ENGINE_IDS.join(", ")})`,
    });
  } else if (opts.expectedEngineId && engineId !== opts.expectedEngineId) {
    errors.push({
      code: "MANIFEST_ENGINE_MISMATCH",
      message: `manifest.engineId "${engineId}" does not match requested --engine "${opts.expectedEngineId}"`,
    });
  }

  const kartId = typeof manifest.kartId === "string" ? manifest.kartId.trim() : "";
  if (!kartId || kartId.length > 128) {
    errors.push({
      code: "MANIFEST_INVALID_KART_ID",
      message: "manifest.kartId must be a non-empty string (<= 128 chars)",
    });
  }

  // Reject any inline custom kart physics overrides anywhere at top-level or nested under `kart`
  for (const key of FORBIDDEN_INLINE_KART_PARAM_KEYS) {
    if (Object.prototype.hasOwnProperty.call(manifest, key)) {
      errors.push({
        code: "INLINE_KART_PARAMS_FORBIDDEN",
        message: `Inline custom kart physics field "${key}" is forbidden; submit only official kartId`,
      });
    }
  }
  if (manifest.kart && typeof manifest.kart === "object") {
    errors.push({
      code: "INLINE_KART_PARAMS_FORBIDDEN",
      message: 'Inline "kart" object is forbidden; submit only string "kartId"',
    });
  }

  // Check banned kart blacklist (case-insensitive, supports BYOA banned-karts.json + id-regex rules)
  const bannedSet = normalizeBlacklist(opts.blacklist);
  let isBannedKart = Boolean(kartId && bannedSet.has(kartId.toLowerCase()));
  if (!isBannedKart && kartId && opts.blacklist && typeof opts.blacklist === "object" && Array.isArray(opts.blacklist.rules)) {
    for (const rule of opts.blacklist.rules) {
      if (rule && rule.kind === "id-regex" && typeof rule.pattern === "string") {
        const rx = new RegExp(rule.pattern, rule.flags || "i");
        if (rx.test(kartId)) {
          isBannedKart = true;
          break;
        }
      }
    }
  }
  if (isBannedKart) {
    errors.push({
      code: "BANNED_KART_ID",
      message: `kartId "${kartId}" is on the competition banned-kart blacklist`,
    });
  }

  // Check kartId against official-hashes.json (`kartsByIdHash` or built-in "demo_kart")
  if (kartId && opts.officialHashes && typeof opts.officialHashes === "object") {
    const idLower = kartId.toLowerCase();
    const idHash = hashKartId(idLower);
    const demoIdHash =
      opts.officialHashes.demoPack && typeof opts.officialHashes.demoPack.kartIdSha256 === "string"
        ? opts.officialHashes.demoPack.kartIdSha256.toLowerCase()
        : "";
    const kartsMap =
      opts.officialHashes.kartsByIdHash && typeof opts.officialHashes.kartsByIdHash === "object"
        ? opts.officialHashes.kartsByIdHash
        : {};
    const isKnownKart =
      idLower === "demo_kart" ||
      (demoIdHash && idHash === demoIdHash) ||
      Object.prototype.hasOwnProperty.call(kartsMap, idHash);
    if (!isKnownKart) {
      errors.push({
        code: "UNKNOWN_KART_ID",
        message: `kartId "${kartId}" is not recognized in official-hashes.json (sha256=${idHash.slice(0, 12)}...) and is not "demo_kart"`,
      });
    }
  }

  // Optional step / speed / action space declarations must match official rules
  if (manifest.stepDtMs !== undefined && Number(manifest.stepDtMs) !== ARENA_LIMITS.STEP_DT_MS) {
    errors.push({
      code: "INVALID_STEP_DT",
      message: `stepDtMs must be ${ARENA_LIMITS.STEP_DT_MS}, got ${manifest.stepDtMs}`,
    });
  }
  if (
    manifest.speedTier !== undefined &&
    manifest.speedTier !== "official_default" &&
    manifest.speedTier !== "default"
  ) {
    errors.push({
      code: "INVALID_SPEED_TIER",
      message: `speedTier must be "official_default", got "${String(manifest.speedTier)}"`,
    });
  }

  // Sampler descriptor
  let samplerPath = "";
  let samplerFormat = "";
  if (typeof manifest.sampler === "string") {
    samplerPath = manifest.sampler.trim();
  } else if (manifest.sampler && typeof manifest.sampler === "object" && !Array.isArray(manifest.sampler)) {
    samplerPath = String(manifest.sampler.path || manifest.sampler.entry || "").trim();
    samplerFormat = String(manifest.sampler.format || manifest.sampler.type || "").trim().toLowerCase();
  }
  const normSampler = normalizeRelPath(samplerPath);
  if (!normSampler.ok) {
    errors.push({
      code: "MANIFEST_INVALID_SAMPLER",
      message: `manifest.sampler path invalid: ${normSampler.message}`,
    });
  } else {
    samplerPath = normSampler.path;
    const ext = path.posix.extname(samplerPath).toLowerCase();
    if (!ALLOWED_SAMPLER_EXTENSIONS.includes(ext)) {
      errors.push({
        code: "MANIFEST_UNSUPPORTED_SAMPLER_EXT",
        message: `Sampler "${samplerPath}" must end with ${ALLOWED_SAMPLER_EXTENSIONS.join(" or ")}`,
      });
    }
    if (!samplerFormat) {
      samplerFormat = ext === ".wasm" ? "wasi" : "mjs";
    } else if (!ALLOWED_SAMPLER_FORMATS.includes(samplerFormat)) {
      errors.push({
        code: "MANIFEST_UNSUPPORTED_SAMPLER_FORMAT",
        message: `Sampler format "${samplerFormat}" invalid (allowed: ${ALLOWED_SAMPLER_FORMATS.join(", ")})`,
      });
    }
  }

  // Model descriptor (+ optional explicit obsInputs/hiddenInputs/statePairs & optional precomputeModel)
  let modelPath = "";
  let declaredOpset = null;
  let declaredObsInputs = null;
  let declaredHiddenInputs = null;
  let declaredStatePairs = null;
  let precomputeModelPath = null;
  let precomputeModelOpset = null;

  if (typeof manifest.model === "string") {
    modelPath = manifest.model.trim();
  } else if (manifest.model && typeof manifest.model === "object" && !Array.isArray(manifest.model)) {
    modelPath = String(manifest.model.path || manifest.model.entry || "").trim();
    if (manifest.model.opset !== undefined) {
      declaredOpset = Number(manifest.model.opset);
    }
    if (manifest.model.obsInputs !== undefined) {
      if (!Array.isArray(manifest.model.obsInputs) || !manifest.model.obsInputs.every((s) => typeof s === "string" && s.trim())) {
        errors.push({
          code: "MANIFEST_INVALID_MODEL_IO",
          message: "manifest.model.obsInputs must be an array of non-empty tensor names",
        });
      } else {
        declaredObsInputs = manifest.model.obsInputs.map((s) => s.trim());
      }
    }
    if (manifest.model.hiddenInputs !== undefined) {
      if (!Array.isArray(manifest.model.hiddenInputs) || !manifest.model.hiddenInputs.every((s) => typeof s === "string" && s.trim())) {
        errors.push({
          code: "MANIFEST_INVALID_MODEL_IO",
          message: "manifest.model.hiddenInputs must be an array of non-empty tensor names",
        });
      } else {
        declaredHiddenInputs = manifest.model.hiddenInputs.map((s) => s.trim());
      }
    }
    if (manifest.model.statePairs !== undefined) {
      if (!Array.isArray(manifest.model.statePairs)) {
        errors.push({
          code: "MANIFEST_INVALID_MODEL_IO",
          message: "manifest.model.statePairs must be an array of { in, out } pairs",
        });
      } else {
        const parsedPairs = [];
        for (const pair of manifest.model.statePairs) {
          let inName = "";
          let outName = "";
          if (Array.isArray(pair) && pair.length === 2) {
            inName = String(pair[0] || "").trim();
            outName = String(pair[1] || "").trim();
          } else if (pair && typeof pair === "object") {
            inName = String(pair.in || pair.input || "").trim();
            outName = String(pair.out || pair.output || "").trim();
          }
          if (!inName || !outName) {
            errors.push({
              code: "MANIFEST_INVALID_MODEL_IO",
              message: "Each entry in manifest.model.statePairs must provide non-empty { in, out } tensor names",
            });
          } else {
            parsedPairs.push({ in: inName, out: outName });
          }
        }
        declaredStatePairs = parsedPairs;
      }
    }
    if (typeof manifest.model.precomputePath === "string" && manifest.model.precomputePath.trim()) {
      precomputeModelPath = manifest.model.precomputePath.trim();
    }
  }
  const normModel = normalizeRelPath(modelPath);
  if (!normModel.ok) {
    errors.push({
      code: "MANIFEST_INVALID_MODEL",
      message: `manifest.model path invalid: ${normModel.message}`,
    });
  } else {
    modelPath = normModel.path;
    if (path.posix.extname(modelPath).toLowerCase() !== ".onnx") {
      errors.push({
        code: "MANIFEST_UNSUPPORTED_MODEL_EXT",
        message: `Model "${modelPath}" must be an .onnx file`,
      });
    }
  }
  if (
    declaredOpset !== null &&
    (!Number.isInteger(declaredOpset) ||
      declaredOpset < ARENA_LIMITS.ONNX_OPSET_MIN ||
      declaredOpset > ARENA_LIMITS.ONNX_OPSET_MAX)
  ) {
    errors.push({
      code: "MANIFEST_UNSUPPORTED_OPSET",
      message: `Declared model opset ${declaredOpset} outside [${ARENA_LIMITS.ONNX_OPSET_MIN}, ${ARENA_LIMITS.ONNX_OPSET_MAX}]`,
    });
  }

  // Optional one-shot per-track precompute.onnx descriptor
  if (manifest.precomputeModel !== undefined && manifest.precomputeModel !== null) {
    if (typeof manifest.precomputeModel === "string") {
      precomputeModelPath = manifest.precomputeModel.trim();
    } else if (typeof manifest.precomputeModel === "object" && !Array.isArray(manifest.precomputeModel)) {
      precomputeModelPath = String(manifest.precomputeModel.path || manifest.precomputeModel.entry || "").trim();
      if (manifest.precomputeModel.opset !== undefined) {
        precomputeModelOpset = Number(manifest.precomputeModel.opset);
      }
    } else {
      errors.push({
        code: "MANIFEST_INVALID_PRECOMPUTE_MODEL",
        message: "manifest.precomputeModel must be a relative .onnx path string or { path, opset } object",
      });
    }
  }
  if (precomputeModelPath !== null) {
    const normPre = normalizeRelPath(precomputeModelPath);
    if (!normPre.ok) {
      errors.push({
        code: "MANIFEST_INVALID_PRECOMPUTE_MODEL",
        message: `manifest.precomputeModel path invalid: ${normPre.message}`,
      });
      precomputeModelPath = null;
    } else {
      precomputeModelPath = normPre.path;
      if (path.posix.extname(precomputeModelPath).toLowerCase() !== ".onnx") {
        errors.push({
          code: "MANIFEST_UNSUPPORTED_MODEL_EXT",
          message: `precomputeModel "${precomputeModelPath}" must be an .onnx file`,
        });
      }
    }
  }
  if (
    precomputeModelOpset !== null &&
    (!Number.isInteger(precomputeModelOpset) ||
      precomputeModelOpset < ARENA_LIMITS.ONNX_OPSET_MIN ||
      precomputeModelOpset > ARENA_LIMITS.ONNX_OPSET_MAX)
  ) {
    errors.push({
      code: "MANIFEST_UNSUPPORTED_OPSET",
      message: `Declared precomputeModel opset ${precomputeModelOpset} outside [${ARENA_LIMITS.ONNX_OPSET_MIN}, ${ARENA_LIMITS.ONNX_OPSET_MAX}]`,
    });
  }

  // Observation & recurrent hidden-state byte caps
  const obsBytes = Number(manifest.obsBytes);
  if (!Number.isInteger(obsBytes) || obsBytes <= 0) {
    errors.push({
      code: "MANIFEST_INVALID_OBS_BYTES",
      message: `manifest.obsBytes must be a positive integer, got ${manifest.obsBytes}`,
    });
  } else if (obsBytes > ARENA_LIMITS.MAX_OBS_BYTES) {
    errors.push({
      code: "OBS_BYTES_EXCEEDED",
      message: `manifest.obsBytes (${obsBytes}) exceeds limit ${ARENA_LIMITS.MAX_OBS_BYTES} (${Math.round(ARENA_LIMITS.MAX_OBS_BYTES / 1024)} KB)`,
    });
  }

  const hiddenStateBytes = Number(manifest.hiddenStateBytes);
  if (!Number.isInteger(hiddenStateBytes) || hiddenStateBytes < 0) {
    errors.push({
      code: "MANIFEST_INVALID_HIDDEN_STATE_BYTES",
      message: `manifest.hiddenStateBytes must be a non-negative integer, got ${manifest.hiddenStateBytes}`,
    });
  } else if (hiddenStateBytes > ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES) {
    errors.push({
      code: "HIDDEN_STATE_TOO_LARGE",
      message: `manifest.hiddenStateBytes (${hiddenStateBytes}) exceeds limit ${ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES} (${Math.round(ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES / 1024)} KB)`,
    });
  }

  // Optional TAS self-declaration (never disqualifies; emits tag="TAS", confidence="declared")
  let declaredTas = false;
  if (manifest.declaredTas !== undefined) {
    if (typeof manifest.declaredTas !== "boolean") {
      errors.push({
        code: "MANIFEST_INVALID_DECLARED_TAS",
        message: `manifest.declaredTas must be a boolean when provided, got ${typeof manifest.declaredTas}`,
      });
    } else {
      declaredTas = manifest.declaredTas;
    }
  }

  const leaderboardId = isSupportedArenaEngineId(engineId)
    ? resolveArenaLeaderboardId(engineId, opts.boardKey || "default")
    : null;

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    normalized: {
      schema: ARENA_SUBMISSION_SCHEMA,
      team,
      engineId,
      leaderboardId,
      kartId,
      samplerPath,
      samplerFormat,
      modelPath,
      declaredOpset,
      modelIoHints:
        declaredObsInputs || declaredHiddenInputs || declaredStatePairs
          ? {
              obsInputs: declaredObsInputs,
              hiddenInputs: declaredHiddenInputs,
              statePairs: declaredStatePairs,
            }
          : null,
      precomputeModelPath,
      precomputeModelOpset,
      obsBytes,
      hiddenStateBytes,
      declaredTas,
      stepDtMs: ARENA_LIMITS.STEP_DT_MS,
      controlMask: ARENA_LIMITS.CONTROL_MASK,
    },
  };
}

export function scanSubmissionEntries(entriesMap, opts = {}) {
  const errors = [];
  const warnings = [];
  const forbiddenExtSet = new Set(FORBIDDEN_FILE_EXTENSIONS);
  const archiveBytes = Number(opts.archiveBytes) || 0;
  const maxPkgMb = Math.round(ARENA_LIMITS.MAX_PACKAGE_BYTES / (1024 * 1024));

  if (archiveBytes > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    errors.push({
      code: "PACKAGE_TOO_LARGE",
      message: `Submission archive size (${archiveBytes} bytes) exceeds ${maxPkgMb} MB cap (${ARENA_LIMITS.MAX_PACKAGE_BYTES} bytes)`,
    });
  }

  let totalUncompressedBytes = 0;
  const cleanFiles = new Map();

  for (const [rawPath, bytes] of entriesMap.entries()) {
    const norm = normalizeRelPath(rawPath);
    if (!norm.ok) {
      errors.push({ code: norm.code, message: norm.message });
      continue;
    }
    const rel = norm.path;
    const base = path.posix.basename(rel);
    if (base === ".DS_Store" || rel.startsWith("__MACOSX/")) {
      continue;
    }
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    totalUncompressedBytes += u8.byteLength;
    cleanFiles.set(rel, u8);

    const ext = path.posix.extname(rel).toLowerCase();
    if (forbiddenExtSet.has(ext)) {
      errors.push({
        code: "FORBIDDEN_FILE_EXTENSION",
        message: `Forbidden file "${rel}" (extension "${ext}" is disallowed in submissions)`,
      });
    }

    // Check pickle/zip magic inside all non-README files (catches renamed .pt/.pkl files)
    const magicHit = detectForbiddenBinaryMagic(u8);
    if (magicHit) {
      errors.push({
        code: magicHit.code,
        message: `${rel}: ${magicHit.message}`,
      });
    }

    // Static source scan on any JS/MJS file included in package
    if (ext === ".mjs" || ext === ".js" || ext === ".cjs") {
      const srcText = Buffer.from(u8).toString("utf8");
      const srcScan = scanSamplerSource(srcText, rel);
      if (!srcScan.ok) {
        errors.push(...srcScan.errors);
      }
    }
  }

  if (totalUncompressedBytes > ARENA_LIMITS.MAX_PACKAGE_BYTES) {
    errors.push({
      code: "PACKAGE_TOO_LARGE",
      message: `Submission total size (${totalUncompressedBytes} bytes) exceeds ${maxPkgMb} MB cap (${ARENA_LIMITS.MAX_PACKAGE_BYTES} bytes)`,
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    totalUncompressedBytes,
    archiveBytes,
    files: cleanFiles,
  };
}
