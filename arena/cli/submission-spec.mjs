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
  ARENA_DEFAULT_DECISION_STEP_DT_MS,
  ARENA_MAX_MODEL_STEP_DT_MS,
  ARENA_MAX_PRE_GO_SETTLE_MS,
  ARENA_MIN_MODEL_STEP_DT_MS,
  ARENA_MIN_PRE_GO_SETTLE_MS,
  ARENA_PHYSICS_STEP_DT_MS,
  ARENA_STEP_DT_MS,
  ARENA_SUPPORTED_ENGINE_IDS,
  arenaDurationMsToSteps,
  computeArenaDecisionStride,
  isSupportedArenaEngineId,
  isValidArenaModelStepDtMs,
  normalizeArenaModelStepDtMs,
  resolveArenaLeaderboardId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
export {
  arenaDurationMsToSteps,
  computeArenaDecisionStride,
  isValidArenaModelStepDtMs,
  normalizeArenaModelStepDtMs,
};
import {
  extractInputTimelineFromKsvxCar,
} from "../../WebClient/public/play/ksvx-codec.js";
import { parseKsvxBytes } from "../../WebClient/public/play/ksvx-bin.js";
import {
  validateArenaColorPreferenceInput,
  validateArenaDriverPreferenceInput,
} from "../../WebClient/public/play/arena-appearance.js";
import { hashKartId } from "../byoa/canonical-hash.mjs";

export const ARENA_SUBMISSION_SCHEMA = "rekart-arena-submission/v2";
export const ARENA_SUBMISSION_KINDS = Object.freeze(["model", "tas"]);
export const ARENA_COORDINATE_FRAMES = Object.freeze(["native", "web-mirrored"]);
export const ARENA_BATTLE_BOARD_KEYS = Object.freeze(new Set(["battle_single", "battle_classic", "battle_hard", "battle_popular"]));

export function normalizeArenaCoordinateFrame(raw, fallback = null) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const v = String(raw).trim().toLowerCase();
  if (v === "native" || v === "web-mirrored") return v;
  return null;
}
export const ARENA_TEE_ATTESTATION_SCHEMA = "rekart-arena-tee-attestation/v1";
export const ARENA_TEE_ENVELOPE_SCHEMA = "rekart-arena-tee-envelope/v1";
export const TEAM_SLUG_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidTeamSlug(slug) {
  return typeof slug === "string" && TEAM_SLUG_RX.test(slug) && !slug.includes("..");
}

export const ARENA_LIMITS = Object.freeze({
  PHYSICS_STEP_DT_MS: ARENA_PHYSICS_STEP_DT_MS, // 8 ms (125 Hz) unified competition physics frame
  DEFAULT_MODEL_STEP_DT_MS: ARENA_DEFAULT_DECISION_STEP_DT_MS, // 16 ms (62.5 Hz) default model decision interval
  MIN_MODEL_STEP_DT_MS: ARENA_MIN_MODEL_STEP_DT_MS, // 8 ms (125 Hz)
  MAX_MODEL_STEP_DT_MS: ARENA_MAX_MODEL_STEP_DT_MS, // 496 ms (62 * 8 ms <= 500 ms engine frame clamp)
  STEP_DT_MS: ARENA_STEP_DT_MS, // 16 ms backward-compat alias (default model decision interval)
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

  // Compute & unified end-to-end latency budgets (single-core CPU deterministic per decision step, identical across all intervals)
  MAX_SAMPLER_PRECOMPUTE_MS: 5000, // 5 s (includes optional precompute.onnx)
  MAX_MODEL_MACS: 100_000_000, // 100M MACs/step anti-DoS static guardrail
  MAX_PRECOMPUTE_MODEL_MACS: 5_000_000_000, // 5B MACs one-shot per track (bounded by 5 s timer)
  MAX_E2E_STEP_P99_MS: 5.0, // Unified E2E P99 gate (sampler + model)
  MAX_E2E_STEP_HARD_KILL_MS: 60.0, // Unified single-step hard kill

  // ONNX bounds
  ONNX_OPSET_MIN: 17,
  ONNX_OPSET_MAX: 21,
  ONNX_IR_VERSION_MIN: 4,
  ONNX_IR_VERSION_MAX: 12,

  // Native open-loop TAS input tape guardrails (Time Trial only; unrestricted frequency >= 1 ms)
  TAS_MIN_STEP_DT_MS: 1, // 1000 Hz ceiling (integer ms aligned with engine clock)
  TAS_MAX_STEP_DT_MS: 500, // 2 Hz floor (native rekart_phys step ceiling)
  TAS_MAX_DURATION_MS: 384_000, // 6.4 min TT cap
  TAS_MAX_STEPS: 384_000, // Allows full 384 s even at 1 ms / 1000 Hz
  TAS_MAX_EVENTS_PER_STEP: 16, // Anti-DoS cap on ordered intra-step actionEvents
  TAS_MAX_EVAL_WALL_MS: 30_000, // 30 s wall-time cap per track
  TAS_MAX_TRACKS: 64, // Max per-track .ksvx entries in one multi-track TAS bundle
  TAS_MIN_PRE_GO_SETTLE_MS: ARENA_MIN_PRE_GO_SETTLE_MS,
  TAS_MAX_PRE_GO_SETTLE_MS: ARENA_MAX_PRE_GO_SETTLE_MS,
  TAS_MIN_SCENE_CLOCK_AT_GO_MS: 0,
  TAS_MAX_SCENE_CLOCK_AT_GO_MS: ARENA_MAX_PRE_GO_SETTLE_MS,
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

  // Submission kind: "model" (default, 16 ms closed-loop ONNX) or "tas" (unrestricted-frequency TT input tape)
  const rawSubmissionKind =
    manifest.submissionKind !== undefined ? String(manifest.submissionKind).trim().toLowerCase() : "model";
  const submissionKind = ARENA_SUBMISSION_KINDS.includes(rawSubmissionKind) ? rawSubmissionKind : "model";
  if (manifest.submissionKind !== undefined && !ARENA_SUBMISSION_KINDS.includes(rawSubmissionKind)) {
    errors.push({
      code: "MANIFEST_INVALID_SUBMISSION_KIND",
      message: `manifest.submissionKind must be one of ${ARENA_SUBMISSION_KINDS.join(", ")}, got "${String(manifest.submissionKind)}"`,
    });
  }

  // Optional official in-game setting: dual-boost auto trigger (`AutoBoost`, default engine policy when omitted)
  let dualBoostAuto = null;
  if (manifest.dualBoostAuto !== undefined && manifest.dualBoostAuto !== null) {
    if (typeof manifest.dualBoostAuto !== "boolean") {
      errors.push({
        code: "MANIFEST_INVALID_DUAL_BOOST_AUTO",
        message: `manifest.dualBoostAuto must be a boolean when provided, got ${typeof manifest.dualBoostAuto}`,
      });
    } else {
      dualBoostAuto = manifest.dualBoostAuto;
    }
  }

  // Optional entrant character & paint preferences (`driverId`/`preferredDriverId`, `officialColorId`/`preferredColorId`)
  const rawDriverPref = manifest.preferredDriverId !== undefined ? manifest.preferredDriverId : manifest.driverId;
  const driverPrefCheck = validateArenaDriverPreferenceInput(rawDriverPref);
  if (!driverPrefCheck.ok) {
    errors.push({
      code: "MANIFEST_INVALID_DRIVER_ID",
      message: `manifest.driverId invalid: ${driverPrefCheck.error}`,
    });
  }
  const preferredDriverId = driverPrefCheck.value;

  const rawColorPref = manifest.preferredColorId !== undefined ? manifest.preferredColorId : manifest.officialColorId;
  const colorPrefCheck = validateArenaColorPreferenceInput(rawColorPref);
  if (!colorPrefCheck.ok) {
    errors.push({
      code: "MANIFEST_INVALID_OFFICIAL_COLOR_ID",
      message: `manifest.officialColorId invalid: ${colorPrefCheck.error}`,
    });
  }
  const preferredColorId = colorPrefCheck.value;

  if (submissionKind === "tas" && opts.boardKey && ARENA_BATTLE_BOARD_KEYS.has(String(opts.boardKey))) {
    errors.push({
      code: "TAS_BATTLE_FORBIDDEN",
      message: `Native TAS submissions are only permitted on Time Trial boards (disallowed on "${opts.boardKey}")`,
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

  // Native TAS branch: unrestricted frequency (integer dtMs >= 1 or variable) + .ksvx input replay(s), no ONNX/sampler required
  if (submissionKind === "tas") {
    let tasStepDtMs = null;
    if (manifest.stepDtMs !== undefined && manifest.stepDtMs !== null) {
      const n = Number(manifest.stepDtMs);
      if (!Number.isInteger(n) || n < ARENA_LIMITS.TAS_MIN_STEP_DT_MS || n > ARENA_LIMITS.TAS_MAX_STEP_DT_MS) {
        errors.push({
          code: "INVALID_STEP_DT",
          message: `TAS stepDtMs must be null (variable) or an integer in [${ARENA_LIMITS.TAS_MIN_STEP_DT_MS}, ${ARENA_LIMITS.TAS_MAX_STEP_DT_MS}], got ${manifest.stepDtMs}`,
        });
      } else {
        tasStepDtMs = n;
      }
    }

    let timingMode = null;
    if (manifest.timingMode !== undefined && manifest.timingMode !== null) {
      const tm = String(manifest.timingMode).trim().toLowerCase();
      if (tm !== "fixed" && tm !== "variable") {
        errors.push({
          code: "MANIFEST_INVALID_TIMING_MODE",
          message: `manifest.timingMode must be "fixed" or "variable", got "${String(manifest.timingMode)}"`,
        });
      } else {
        timingMode = tm;
      }
    }

    if (manifest.declaredTas === false) {
      errors.push({
        code: "MANIFEST_INVALID_DECLARED_TAS",
        message: 'manifest.declaredTas cannot be false when submissionKind is "tas"',
      });
    } else if (manifest.declaredTas !== undefined && typeof manifest.declaredTas !== "boolean") {
      errors.push({
        code: "MANIFEST_INVALID_DECLARED_TAS",
        message: `manifest.declaredTas must be a boolean when provided, got ${typeof manifest.declaredTas}`,
      });
    }

    let tasPreGoSettleMs = null;
    if (manifest.preGoSettleMs !== undefined && manifest.preGoSettleMs !== null) {
      const rawSettle = manifest.preGoSettleMs;
      if (
        typeof rawSettle !== "number" ||
        !Number.isInteger(rawSettle) ||
        rawSettle < ARENA_LIMITS.TAS_MIN_PRE_GO_SETTLE_MS ||
        rawSettle > ARENA_LIMITS.TAS_MAX_PRE_GO_SETTLE_MS
      ) {
        errors.push({
          code: "MANIFEST_INVALID_PRE_GO_SETTLE_MS",
          message: `manifest.preGoSettleMs must be an integer in [${ARENA_LIMITS.TAS_MIN_PRE_GO_SETTLE_MS}, ${ARENA_LIMITS.TAS_MAX_PRE_GO_SETTLE_MS}], got ${String(rawSettle)}`,
        });
      } else {
        tasPreGoSettleMs = rawSettle;
      }
    }

    let tasSceneClockAtGoMs = null;
    if (manifest.sceneClockAtGoMs !== undefined && manifest.sceneClockAtGoMs !== null) {
      const rawScene = manifest.sceneClockAtGoMs;
      if (
        typeof rawScene !== "number" ||
        !Number.isInteger(rawScene) ||
        rawScene < ARENA_LIMITS.TAS_MIN_SCENE_CLOCK_AT_GO_MS ||
        rawScene > ARENA_LIMITS.TAS_MAX_SCENE_CLOCK_AT_GO_MS
      ) {
        errors.push({
          code: "MANIFEST_INVALID_SCENE_CLOCK_MS",
          message: `manifest.sceneClockAtGoMs must be an integer in [${ARENA_LIMITS.TAS_MIN_SCENE_CLOCK_AT_GO_MS}, ${ARENA_LIMITS.TAS_MAX_SCENE_CLOCK_AT_GO_MS}], got ${String(rawScene)}`,
        });
      } else {
        tasSceneClockAtGoMs = rawScene;
      }
    }

    let tasReplayPath = null;
    let tasTrackId = null;
    if (manifest.replay !== undefined && manifest.replay !== null) {
      let rawReplayPath = "";
      if (typeof manifest.replay === "string") {
        rawReplayPath = manifest.replay.trim();
      } else if (typeof manifest.replay === "object" && !Array.isArray(manifest.replay)) {
        rawReplayPath = String(manifest.replay.path || manifest.replay.entry || "").trim();
        if (typeof manifest.replay.trackId === "string" && manifest.replay.trackId.trim()) {
          tasTrackId = manifest.replay.trackId.trim();
        }
      } else {
        errors.push({
          code: "MANIFEST_INVALID_TAS_REPLAY",
          message: "manifest.replay must be a relative .ksvx path string or { path, trackId? } object",
        });
      }
      if (rawReplayPath) {
        const normReplay = normalizeRelPath(rawReplayPath);
        if (!normReplay.ok) {
          errors.push({
            code: "MANIFEST_INVALID_TAS_REPLAY",
            message: `manifest.replay path invalid: ${normReplay.message}`,
          });
        } else if (path.posix.extname(normReplay.path).toLowerCase() !== ".ksvx") {
          errors.push({
            code: "MANIFEST_UNSUPPORTED_TAS_EXT",
            message: `TAS replay "${normReplay.path}" must be a .ksvx file`,
          });
        } else {
          tasReplayPath = normReplay.path;
        }
      } else if (errors.length === 0) {
        errors.push({
          code: "MANIFEST_INVALID_TAS_REPLAY",
          message: "manifest.replay path must be a non-empty .ksvx relative path",
        });
      }
    }

    let tasTracks = null;
    if (manifest.tracks !== undefined && manifest.tracks !== null) {
      if (typeof manifest.tracks !== "object" || Array.isArray(manifest.tracks)) {
        errors.push({
          code: "MANIFEST_INVALID_TAS_TRACKS",
          message: "manifest.tracks must be an object mapping trackId -> relative .ksvx path",
        });
      } else {
        const entries = Object.entries(manifest.tracks);
        if (entries.length > ARENA_LIMITS.TAS_MAX_TRACKS) {
          errors.push({
            code: "MANIFEST_TOO_MANY_TAS_TRACKS",
            message: `manifest.tracks contains ${entries.length} entries, exceeding cap ${ARENA_LIMITS.TAS_MAX_TRACKS}`,
          });
        } else {
          tasTracks = {};
          for (const [rawTid, rawVal] of entries) {
            const tid = String(rawTid || "").trim();
            if (!tid || tid.length > 128 || tid.includes("..") || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(tid)) {
              errors.push({
                code: "MANIFEST_INVALID_TAS_TRACKS",
                message: `Invalid trackId "${rawTid}" in manifest.tracks`,
              });
              continue;
            }
            const rawP = typeof rawVal === "string"
              ? rawVal.trim()
              : (rawVal && typeof rawVal === "object" ? String(rawVal.path || "").trim() : "");
            const normP = normalizeRelPath(rawP);
            if (!normP.ok) {
              errors.push({
                code: "MANIFEST_INVALID_TAS_REPLAY",
                message: `manifest.tracks["${tid}"] path invalid: ${normP.message}`,
              });
              continue;
            }
            if (path.posix.extname(normP.path).toLowerCase() !== ".ksvx") {
              errors.push({
                code: "MANIFEST_UNSUPPORTED_TAS_EXT",
                message: `manifest.tracks["${tid}"] ("${normP.path}") must be a .ksvx file`,
              });
              continue;
            }
            tasTracks[tid] = normP.path;
          }
          if (Object.keys(tasTracks).length === 0) {
            tasTracks = null;
          }
        }
      }
    }

    if (!tasReplayPath && !tasTracks) {
      errors.push({
        code: "MANIFEST_MISSING_TAS_REPLAY",
        message: 'TAS submission manifest must specify "replay" (.ksvx) and/or non-empty "tracks" map',
      });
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
        submissionKind: "tas",
        team,
        engineId,
        leaderboardId,
        kartId,
        driverId: preferredDriverId,
        officialColorId: preferredColorId,
        dualBoostAuto,
        samplerPath: null,
        samplerFormat: null,
        modelPath: null,
        declaredOpset: null,
        modelIoHints: null,
        precomputeModelPath: null,
        precomputeModelOpset: null,
        obsBytes: 0,
        hiddenStateBytes: 0,
        declaredTas: true,
        coordinateFrame: null,
        stepDtMs: tasStepDtMs,
        timingMode,
        preGoSettleMs: tasPreGoSettleMs,
        sceneClockAtGoMs: tasSceneClockAtGoMs,
        tasReplayPath,
        tasTrackId,
        tasTracks,
        controlMask: ARENA_LIMITS.CONTROL_MASK,
      },
    };
  }

  // Closed-loop model decision interval `stepDtMs`: positive integer multiple of 8 ms in [8, 496] (default 16 ms).
  // Explicit `null` is rejected for closed-loop models (only legal for variable-dt native TAS).
  let modelStepDtMs = ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS;
  if (manifest.stepDtMs !== undefined) {
    if (!isValidArenaModelStepDtMs(manifest.stepDtMs)) {
      errors.push({
        code: "INVALID_STEP_DT",
        message: `stepDtMs must be a positive integer multiple of ${ARENA_LIMITS.PHYSICS_STEP_DT_MS} in [${ARENA_LIMITS.MIN_MODEL_STEP_DT_MS}, ${ARENA_LIMITS.MAX_MODEL_STEP_DT_MS}], got ${manifest.stepDtMs}`,
      });
    } else {
      modelStepDtMs = Math.trunc(Number(manifest.stepDtMs));
    }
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

  // Optional coordinateFrame declaration ("native" | "web-mirrored"); omitted => null (Judge defaults to "native", or "web-mirrored" for legacy pre-2026-12-21 jobs)
  let declaredCoordinateFrame = null;
  if (manifest.coordinateFrame !== undefined && manifest.coordinateFrame !== null) {
    if (typeof manifest.coordinateFrame !== "string") {
      errors.push({
        code: "MANIFEST_INVALID_COORDINATE_FRAME",
        message: `manifest.coordinateFrame must be a string (${ARENA_COORDINATE_FRAMES.join(" | ")}) when provided, got ${typeof manifest.coordinateFrame}`,
      });
    } else {
      const normFrame = normalizeArenaCoordinateFrame(manifest.coordinateFrame, null);
      if (!normFrame) {
        errors.push({
          code: "MANIFEST_INVALID_COORDINATE_FRAME",
          message: `manifest.coordinateFrame "${manifest.coordinateFrame}" invalid (allowed: ${ARENA_COORDINATE_FRAMES.join(", ")})`,
        });
      } else {
        declaredCoordinateFrame = normFrame;
      }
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
      submissionKind: "model",
      team,
      engineId,
      leaderboardId,
      kartId,
      driverId: preferredDriverId,
      officialColorId: preferredColorId,
      dualBoostAuto,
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
      coordinateFrame: declaredCoordinateFrame,
      stepDtMs: modelStepDtMs,
      decisionStepDtMs: modelStepDtMs,
      physicsStepDtMs: ARENA_LIMITS.PHYSICS_STEP_DT_MS,
      decisionStride: computeArenaDecisionStride(modelStepDtMs, ARENA_LIMITS.PHYSICS_STEP_DT_MS),
      timingMode: "fixed",
      tasReplayPath: null,
      tasTrackId: null,
      tasTracks: null,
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

/**
 * Resolve which relative `.ksvx` file in a `submissionKind === "tas"` manifest
 * supplies the input tape for a given `trackId`.
 */
export function resolveTasReplayRelPathForTrack(normalizedManifest, trackId = null) {
  if (!normalizedManifest || normalizedManifest.submissionKind !== "tas") return null;
  const cleanTid = trackId ? String(trackId).trim() : "";
  if (cleanTid && normalizedManifest.tasTracks && typeof normalizedManifest.tasTracks === "object") {
    if (Object.prototype.hasOwnProperty.call(normalizedManifest.tasTracks, cleanTid)) {
      return normalizedManifest.tasTracks[cleanTid];
    }
    const lowerTid = cleanTid.toLowerCase();
    for (const [k, v] of Object.entries(normalizedManifest.tasTracks)) {
      if (k.toLowerCase() === lowerTid) return v;
    }
  }
  if (normalizedManifest.tasReplayPath) {
    if (!cleanTid || !normalizedManifest.tasTrackId || normalizedManifest.tasTrackId.toLowerCase() === cleanTid.toLowerCase()) {
      return normalizedManifest.tasReplayPath;
    }
    // Single-file TAS targeting another trackId does not satisfy an unrelated track
    return null;
  }
  if (!cleanTid && normalizedManifest.tasTracks) {
    const keys = Object.keys(normalizedManifest.tasTracks);
    if (keys.length > 0) return normalizedManifest.tasTracks[keys[0]];
  }
  return null;
}

/**
 * Parse and strictly validate a `.ksvx` (`ksvx/v1.0` / `ksvx/v1.1`) input tape
 * for native TAS submission (`submissionKind === "tas"`).
 *
 * Security invariant: extracts ONLY per-step `{ dtMs, mask7Bit, actionEvents }`
 * (plus optional official player option `meta.dualBoostAuto`). Never trusts
 * pose, velocity, lap, or finish time recorded inside the uploaded file.
 */
export function validateTasReplayBytes(rawBytes, opts = {}) {
  const relPath = String(opts.relPath || "replay.ksvx");
  const errors = [];
  const warnings = [];

  if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
    return {
      ok: false,
      errors: [{ code: "TAS_REPLAY_EMPTY", message: `${relPath}: TAS replay file is empty` }],
      warnings,
      trackId: null,
      kartId: null,
      dualBoostAuto: null,
      preGoSettleMs: null,
      sceneClockAtGoMs: null,
      coordinateFrame: null,
      refGoQuatWxyz: null,
      refGoQuatMirrored: false,
      timeline: null,
      timingSummary: null,
    };
  }

  const parsed = parseKsvxBytes(rawBytes);
  if (!parsed.ok || !parsed.doc) {
    for (const msg of parsed.errors || ["Invalid .ksvx document"]) {
      errors.push({ code: "TAS_INVALID_KSVX", message: `${relPath}: ${msg}` });
    }
    return {
      ok: false,
      errors,
      warnings: (parsed.warnings || []).map((w) => ({ code: "TAS_KSVX_WARNING", message: `${relPath}: ${w}` })),
      trackId: null,
      kartId: null,
      dualBoostAuto: null,
      preGoSettleMs: null,
      sceneClockAtGoMs: null,
      coordinateFrame: null,
      refGoQuatWxyz: null,
      refGoQuatMirrored: false,
      timeline: null,
      timingSummary: null,
    };
  }
  for (const w of parsed.warnings || []) {
    warnings.push({ code: "TAS_KSVX_WARNING", message: `${relPath}: ${w}` });
  }

  const doc = parsed.doc;
  const car = Array.isArray(doc.cars) && doc.cars.length > 0 ? doc.cars[0] : null;
  if (!car || !Array.isArray(car.frames) || car.frames.length < 2) {
    errors.push({
      code: "TAS_REPLAY_NO_STEPS",
      message: `${relPath}: .ksvx replay must contain at least 1 input step (>= 2 frames)`,
    });
    return {
      ok: false,
      errors,
      warnings,
      trackId: doc.trackId || null,
      kartId: (car && car.kartId) || null,
      dualBoostAuto: null,
      preGoSettleMs: null,
      sceneClockAtGoMs: null,
      coordinateFrame: doc.coordinateFrame || null,
      refGoQuatWxyz: null,
      refGoQuatMirrored: false,
      timeline: null,
      timingSummary: null,
    };
  }

  if (opts.expectedTrackId && doc.trackId && String(doc.trackId).trim().toLowerCase() !== String(opts.expectedTrackId).trim().toLowerCase()) {
    errors.push({
      code: "TAS_TRACK_MISMATCH",
      message: `${relPath}: .ksvx trackId "${doc.trackId}" does not match expected track "${opts.expectedTrackId}"`,
    });
  }

  const timeline = extractInputTimelineFromKsvxCar(car, doc.stepDtMs);
  const steps = Array.isArray(timeline.steps) ? timeline.steps : [];
  if (steps.length === 0) {
    errors.push({
      code: "TAS_REPLAY_NO_STEPS",
      message: `${relPath}: extracted input timeline has 0 steps`,
    });
  } else if (steps.length > ARENA_LIMITS.TAS_MAX_STEPS) {
    errors.push({
      code: "TAS_STEPS_EXCEEDED",
      message: `${relPath}: step count ${steps.length} exceeds cap ${ARENA_LIMITS.TAS_MAX_STEPS}`,
    });
  }

  let minStepDtMs = Infinity;
  let maxStepDtMs = 0;
  let totalDurationMs = 0;
  let maxEventsPerStep = 0;
  let nonIntegerDtHit = null;
  let outOfRangeDtHit = null;
  let eventCapHit = null;
  const sanitizedSteps = new Array(steps.length);

  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    const dt = Number(st.dtMs);
    if (!Number.isInteger(dt)) {
      if (nonIntegerDtHit === null) nonIntegerDtHit = { step: i, dt };
    } else if (dt < ARENA_LIMITS.TAS_MIN_STEP_DT_MS || dt > ARENA_LIMITS.TAS_MAX_STEP_DT_MS) {
      if (outOfRangeDtHit === null) outOfRangeDtHit = { step: i, dt };
    } else {
      if (dt < minStepDtMs) minStepDtMs = dt;
      if (dt > maxStepDtMs) maxStepDtMs = dt;
      totalDurationMs += dt;
    }

    const mask7Bit = (Number(st.mask7Bit) | 0) & ARENA_LIMITS.CONTROL_MASK;
    let actionEvents = null;
    if (Array.isArray(st.actionEvents)) {
      if (st.actionEvents.length > ARENA_LIMITS.TAS_MAX_EVENTS_PER_STEP) {
        if (eventCapHit === null) eventCapHit = { step: i, count: st.actionEvents.length };
      }
      if (st.actionEvents.length > maxEventsPerStep) maxEventsPerStep = st.actionEvents.length;
      actionEvents = st.actionEvents.map((ev) => ({
        action: ev.action,
        down: Boolean(ev.down),
        ...(Number.isInteger(ev.timeMs) ? { timeMs: ev.timeMs } : {}),
      }));
    }
    sanitizedSteps[i] = {
      step: i,
      dtMs: dt,
      mask7Bit,
      ...(actionEvents !== null ? { actionEvents } : {}),
    };
  }

  if (nonIntegerDtHit) {
    errors.push({
      code: "TAS_NON_INTEGER_STEP_DT",
      message: `${relPath}: step[${nonIntegerDtHit.step}].dtMs (${nonIntegerDtHit.dt}) must be a positive integer millisecond`,
    });
  }
  if (outOfRangeDtHit) {
    errors.push({
      code: "TAS_INVALID_STEP_DT",
      message: `${relPath}: step[${outOfRangeDtHit.step}].dtMs (${outOfRangeDtHit.dt}) outside [${ARENA_LIMITS.TAS_MIN_STEP_DT_MS}, ${ARENA_LIMITS.TAS_MAX_STEP_DT_MS}]`,
    });
  }
  if (totalDurationMs > ARENA_LIMITS.TAS_MAX_DURATION_MS) {
    errors.push({
      code: "TAS_DURATION_EXCEEDED",
      message: `${relPath}: total duration ${totalDurationMs} ms exceeds cap ${ARENA_LIMITS.TAS_MAX_DURATION_MS} ms`,
    });
  }
  if (eventCapHit) {
    errors.push({
      code: "TAS_ACTION_EVENTS_EXCEEDED",
      message: `${relPath}: step[${eventCapHit.step}] has ${eventCapHit.count} actionEvents, exceeding anti-DoS cap ${ARENA_LIMITS.TAS_MAX_EVENTS_PER_STEP}`,
    });
  }

  const isFixed = Number.isFinite(minStepDtMs) && minStepDtMs === maxStepDtMs;
  const fixedDtMs = isFixed ? minStepDtMs : null;
  const effectiveSampleRateHz =
    steps.length > 0 && totalDurationMs > 0
      ? Math.round(((steps.length * 1000) / totalDurationMs) * 100) / 100
      : null;
  const sampleRateHz = fixedDtMs !== null ? Math.round((1000 / fixedDtMs) * 100) / 100 : null;
  const timingSummary = {
    timingMode: isFixed ? "fixed" : "variable",
    stepDtMs: fixedDtMs,
    sampleRateHz,
    effectiveSampleRateHz,
    minStepDtMs: Number.isFinite(minStepDtMs) ? minStepDtMs : null,
    maxStepDtMs: maxStepDtMs > 0 ? maxStepDtMs : null,
    stepCount: steps.length,
    durationMs: totalDurationMs,
    hasActionEvents: Boolean(timeline.hasActionEvents),
    maxEventsPerStep,
  };

  const dualBoostAuto =
    doc.meta && typeof doc.meta.dualBoostAuto === "boolean" ? doc.meta.dualBoostAuto : null;

  let preGoSettleMs = null;
  if (doc.meta && doc.meta.preGoSettleMs !== undefined && doc.meta.preGoSettleMs !== null) {
    const rawSettle = doc.meta.preGoSettleMs;
    if (
      typeof rawSettle !== "number" ||
      !Number.isInteger(rawSettle) ||
      rawSettle < ARENA_LIMITS.TAS_MIN_PRE_GO_SETTLE_MS ||
      rawSettle > ARENA_LIMITS.TAS_MAX_PRE_GO_SETTLE_MS
    ) {
      errors.push({
        code: "TAS_INVALID_PRE_GO_SETTLE_MS",
        message: `${relPath}: meta.preGoSettleMs must be an integer in [${ARENA_LIMITS.TAS_MIN_PRE_GO_SETTLE_MS}, ${ARENA_LIMITS.TAS_MAX_PRE_GO_SETTLE_MS}], got ${String(rawSettle)}`,
      });
    } else {
      preGoSettleMs = rawSettle;
    }
  }

  let sceneClockAtGoMs = null;
  if (doc.meta && doc.meta.sceneClockAtGoMs !== undefined && doc.meta.sceneClockAtGoMs !== null) {
    const rawScene = doc.meta.sceneClockAtGoMs;
    if (
      typeof rawScene !== "number" ||
      !Number.isInteger(rawScene) ||
      rawScene < ARENA_LIMITS.TAS_MIN_SCENE_CLOCK_AT_GO_MS ||
      rawScene > ARENA_LIMITS.TAS_MAX_SCENE_CLOCK_AT_GO_MS
    ) {
      errors.push({
        code: "TAS_INVALID_SCENE_CLOCK_MS",
        message: `${relPath}: meta.sceneClockAtGoMs must be an integer in [${ARENA_LIMITS.TAS_MIN_SCENE_CLOCK_AT_GO_MS}, ${ARENA_LIMITS.TAS_MAX_SCENE_CLOCK_AT_GO_MS}], got ${String(rawScene)}`,
      });
    } else {
      sceneClockAtGoMs = rawScene;
    }
  }

  let refGoQuatWxyz = null;
  const f0 = Array.isArray(car.frames[0]) ? car.frames[0] : null;
  if (f0 && f0.length >= 8) {
    const qw = Number(f0[4]);
    const qx = Number(f0[5]);
    const qy = Number(f0[6]);
    const qz = Number(f0[7]);
    if (Number.isFinite(qw) && Number.isFinite(qx) && Number.isFinite(qy) && Number.isFinite(qz)) {
      const qLen = Math.hypot(qw, qx, qy, qz);
      if (Number.isFinite(qLen) && qLen >= 0.5 && qLen <= 1.5) {
        const nz = (v) => (v === 0 ? 0 : v);
        refGoQuatWxyz = [nz(qw), nz(qx), nz(qy), nz(qz)];
      }
    }
  }
  const refGoQuatMirrored = Boolean(
    doc.coordinateFrame === "web-mirrored" && (!doc.transform || doc.transform.mirrorX !== false)
  );

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    trackId: doc.trackId || null,
    kartId: car.kartId || null,
    dualBoostAuto,
    preGoSettleMs,
    sceneClockAtGoMs,
    coordinateFrame: doc.coordinateFrame || null,
    refGoQuatWxyz,
    refGoQuatMirrored,
    timeline: {
      ...timingSummary,
      ...(refGoQuatWxyz ? { refGoQuatWxyz, refGoQuatMirrored } : {}),
      ...(preGoSettleMs !== null ? { preGoSettleMs } : {}),
      ...(sceneClockAtGoMs !== null ? { sceneClockAtGoMs } : {}),
      steps: sanitizedSteps,
    },
    timingSummary,
  };
}

export function formatTasTimingLabel(timingSummary) {
  if (!timingSummary || typeof timingSummary !== "object") return "";
  if (timingSummary.timingMode === "variable" || timingSummary.stepDtMs === null) {
    const hz = Number(timingSummary.effectiveSampleRateHz);
    if (Number.isFinite(hz) && hz > 0) {
      return `var (~${Math.round(hz)}Hz)`;
    }
    return "var-dt";
  }
  const dt = Number(timingSummary.stepDtMs);
  if (Number.isFinite(dt) && dt > 0) {
    const hz = Math.round((1000 / dt) * 10) / 10;
    const hzStr = Number.isInteger(hz) ? `${hz}Hz` : `${hz.toFixed(1)}Hz`;
    return `${hzStr}`;
  }
  return "";
}
