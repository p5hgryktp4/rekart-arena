#!/usr/bin/env node
/*
 * ReKart Arena — Submission Directory Assembler (`rekart-arena prepare`)
 *
 * Turns a competitor's raw sampler (`sampler.mjs` or `sampler.wasm`) and trained
 * `model.onnx` into a schema-valid `rekart-arena-submission/v2` directory ready
 * for `verify`, `pack`, and `submit`/`upload`:
 *   - Automatically inspects `model.onnx` via pure-JS `auditOnnxModel` to derive
 *     `model.opset`, `obsBytes`, `hiddenStateBytes`, and MACs budget compliance.
 *   - Validates `team`, `engineId`, and `kartId` against default BYOA blacklist
 *     and official-hashes.json.
 *   - Copies sampler, model, and optional extra helper files cleanly and emits
 *     `manifest.json`.
 *   - Optionally runs full pre-flight `verifySubmission` (`--verify`).
 *
 * Zero external npm dependencies; Node.js built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ARENA_ENGINE_IDS } from "../../WebClient/public/engine/arena-engine-adapter.js";
import { auditOnnxModel } from "./onnx-static-audit.mjs";
import {
  ALLOWED_SAMPLER_EXTENSIONS,
  ARENA_LIMITS,
  ARENA_SUBMISSION_SCHEMA,
  FORBIDDEN_FILE_EXTENSIONS,
  validateManifest,
} from "./submission-spec.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BYOA_DIR = path.resolve(__dirname, "..", "byoa");

function loadOptionalJson(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    return null;
  }
  return null;
}

function resolveOnnxOpset(summary) {
  const imports = Array.isArray(summary && summary.opsetImports) ? summary.opsetImports : [];
  const defaultDomain = imports.find((x) => x && (x.domain === "" || x.domain === "ai.onnx"));
  if (defaultDomain && Number.isInteger(Number(defaultDomain.version))) {
    return Number(defaultDomain.version);
  }
  if (imports.length > 0 && Number.isInteger(Number(imports[0].version))) {
    return Number(imports[0].version);
  }
  return ARENA_LIMITS.ONNX_OPSET_MIN;
}

export async function prepareSubmissionDir(opts = {}) {
  const errors = [];
  const warnings = [];

  const samplerSrc = opts.samplerPath ? path.resolve(opts.samplerPath) : "";
  const modelSrc = opts.modelPath ? path.resolve(opts.modelPath) : "";
  const precomputeModelSrc = opts.precomputeModelPath ? path.resolve(opts.precomputeModelPath) : "";
  const outDir = opts.outDir ? path.resolve(opts.outDir) : "";
  const team = String(opts.team || "").trim();
  const engineId = String(opts.engineId || ARENA_ENGINE_IDS.PRIMARY).trim();
  const kartId = String(opts.kartId || "demo_kart").trim();
  const declaredTas = Boolean(opts.declaredTas);
  const overwrite = Boolean(opts.overwrite);
  const extraFiles = Array.isArray(opts.extraFiles) ? opts.extraFiles : [];

  if (!samplerSrc || !fs.existsSync(samplerSrc) || !fs.statSync(samplerSrc).isFile()) {
    errors.push({
      code: "PREPARE_MISSING_SAMPLER",
      message: `Sampler file not found: "${opts.samplerPath || ""}"`,
    });
  }
  if (!modelSrc || !fs.existsSync(modelSrc) || !fs.statSync(modelSrc).isFile()) {
    errors.push({
      code: "PREPARE_MISSING_MODEL",
      message: `ONNX model file not found: "${opts.modelPath || ""}"`,
    });
  }
  if (precomputeModelSrc && (!fs.existsSync(precomputeModelSrc) || !fs.statSync(precomputeModelSrc).isFile())) {
    errors.push({
      code: "PREPARE_MISSING_PRECOMPUTE_MODEL",
      message: `ONNX precompute model file not found: "${opts.precomputeModelPath || ""}"`,
    });
  }
  if (!outDir) {
    errors.push({
      code: "PREPARE_MISSING_OUT_DIR",
      message: "Missing required --out <submission-dir>",
    });
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings, outDir, manifest: null, onnxSummary: null, verifyResult: null };
  }

  const samplerExt = path.extname(samplerSrc).toLowerCase();
  if (!ALLOWED_SAMPLER_EXTENSIONS.includes(samplerExt)) {
    errors.push({
      code: "MANIFEST_UNSUPPORTED_SAMPLER_EXT",
      message: `Sampler "${samplerSrc}" must end with ${ALLOWED_SAMPLER_EXTENSIONS.join(" or ")}`,
    });
  }
  const modelExt = path.extname(modelSrc).toLowerCase();
  if (modelExt !== ".onnx") {
    errors.push({
      code: "MANIFEST_UNSUPPORTED_MODEL_EXT",
      message: `Model "${modelSrc}" must end with .onnx`,
    });
  }

  // Validate optional extra helper files before touching output directory
  const resolvedExtras = [];
  const seenDestNames = new Set([
    "manifest.json",
    samplerExt === ".wasm" ? "sampler.wasm" : "sampler.mjs",
    "model.onnx",
    ...(precomputeModelSrc ? ["precompute.onnx"] : []),
  ]);
  for (const rawExtra of extraFiles) {
    const absExtra = path.resolve(rawExtra);
    if (!fs.existsSync(absExtra) || !fs.statSync(absExtra).isFile()) {
      errors.push({
        code: "PREPARE_MISSING_EXTRA",
        message: `Extra file not found: "${rawExtra}"`,
      });
      continue;
    }
    const base = path.basename(absExtra);
    const ext = path.extname(base).toLowerCase();
    if (FORBIDDEN_FILE_EXTENSIONS.includes(ext)) {
      errors.push({
        code: "FORBIDDEN_FILE_EXTENSION",
        message: `Extra file "${base}" has forbidden extension "${ext}"`,
      });
      continue;
    }
    if (seenDestNames.has(base)) {
      errors.push({
        code: "PREPARE_DUPLICATE_FILE",
        message: `Extra file "${base}" conflicts with another submission entry`,
      });
      continue;
    }
    seenDestNames.add(base);
    resolvedExtras.push({ src: absExtra, destName: base });
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, outDir, manifest: null, onnxSummary: null, verifyResult: null };
  }

  // Statically inspect & audit model.onnx so obsBytes / hiddenStateBytes / opset are exact
  const modelBytes = fs.readFileSync(modelSrc);
  const onnxAudit = auditOnnxModel(modelBytes);
  if (!onnxAudit.ok) {
    return {
      ok: false,
      errors: onnxAudit.errors,
      warnings: onnxAudit.warnings || [],
      outDir,
      manifest: null,
      onnxSummary: onnxAudit.summary || null,
      verifyResult: null,
    };
  }
  warnings.push(...(onnxAudit.warnings || []));

  let precomputeAudit = null;
  if (precomputeModelSrc) {
    const preBytes = fs.readFileSync(precomputeModelSrc);
    precomputeAudit = auditOnnxModel(preBytes, { mode: "precompute" });
    if (!precomputeAudit.ok) {
      return {
        ok: false,
        errors: precomputeAudit.errors,
        warnings: [...warnings, ...(precomputeAudit.warnings || [])],
        outDir,
        manifest: null,
        onnxSummary: onnxAudit.summary || null,
        verifyResult: null,
      };
    }
    warnings.push(...(precomputeAudit.warnings || []));
  }

  const summary = onnxAudit.summary;
  const opset = resolveOnnxOpset(summary);
  const obsBytes =
    Number.isInteger(opts.obsBytes) && opts.obsBytes > 0
      ? opts.obsBytes
      : Number(summary.obsInputBytes) || 0;
  const hiddenStateBytes =
    Number.isInteger(opts.hiddenStateBytes) && opts.hiddenStateBytes >= 0
      ? opts.hiddenStateBytes
      : Number(summary.hiddenStateBytes) || 0;

  const samplerDestName = samplerExt === ".wasm" ? "sampler.wasm" : "sampler.mjs";
  const samplerFormat = samplerExt === ".wasm" ? "wasi" : "mjs";

  const manifest = {
    schema: ARENA_SUBMISSION_SCHEMA,
    team,
    engineId,
    kartId,
    stepDtMs: ARENA_LIMITS.STEP_DT_MS,
    speedTier: ARENA_LIMITS.SPEED_TIER,
    sampler: {
      path: samplerDestName,
      format: samplerFormat,
    },
    model: {
      path: "model.onnx",
      opset,
    },
    obsBytes,
    hiddenStateBytes,
  };
  if (precomputeModelSrc && precomputeAudit) {
    manifest.precomputeModel = {
      path: "precompute.onnx",
      opset: resolveOnnxOpset(precomputeAudit.summary),
    };
  }
  if (declaredTas) {
    manifest.declaredTas = true;
  }

  const blacklist =
    opts.blacklist !== undefined
      ? opts.blacklist
      : loadOptionalJson(path.join(DEFAULT_BYOA_DIR, "banned-karts.json"));
  const officialHashes =
    opts.officialHashes !== undefined
      ? opts.officialHashes
      : loadOptionalJson(path.join(DEFAULT_BYOA_DIR, "official-hashes.json"));

  const manifestCheck = validateManifest(manifest, {
    blacklist,
    officialHashes,
  });
  if (!manifestCheck.ok) {
    return {
      ok: false,
      errors: manifestCheck.errors,
      warnings: [...warnings, ...(manifestCheck.warnings || [])],
      outDir,
      manifest,
      onnxSummary: summary,
      verifyResult: null,
    };
  }
  warnings.push(...(manifestCheck.warnings || []));

  // Guard against silently clobbering a non-empty output directory unless --force
  if (fs.existsSync(outDir)) {
    const existing = fs.readdirSync(outDir);
    if (existing.length > 0 && !overwrite) {
      return {
        ok: false,
        errors: [
          {
            code: "PREPARE_OUT_DIR_NOT_EMPTY",
            message: `Output directory "${outDir}" is not empty (pass --force to overwrite)`,
          },
        ],
        warnings,
        outDir,
        manifest,
        onnxSummary: summary,
        verifyResult: null,
      };
    }
  } else {
    fs.mkdirSync(outDir, { recursive: true });
  }

  fs.copyFileSync(samplerSrc, path.join(outDir, samplerDestName));
  fs.copyFileSync(modelSrc, path.join(outDir, "model.onnx"));
  if (precomputeModelSrc) {
    fs.copyFileSync(precomputeModelSrc, path.join(outDir, "precompute.onnx"));
  }
  for (const extra of resolvedExtras) {
    fs.copyFileSync(extra.src, path.join(outDir, extra.destName));
  }
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  let verifyResult = null;
  if (opts.runVerify) {
    const { verifySubmission } = await import("./rekart-arena-verify.mjs");
    verifyResult = await verifySubmission(outDir, opts.verifyOpts || {});
    if (!verifyResult.ok) {
      return {
        ok: false,
        errors: verifyResult.errors || [{ code: "VERIFY_FAILED", message: "Pre-flight verify failed" }],
        warnings: [...warnings, ...(verifyResult.warnings || [])],
        outDir,
        manifest,
        onnxSummary: summary,
        verifyResult,
      };
    }
  }

  return {
    ok: true,
    errors: [],
    warnings,
    outDir,
    files: [
      "manifest.json",
      samplerDestName,
      "model.onnx",
      ...(precomputeModelSrc ? ["precompute.onnx"] : []),
      ...resolvedExtras.map((e) => e.destName),
    ],
    manifest,
    onnxSummary: {
      opset,
      obsInputBytes: summary.obsInputBytes,
      hiddenStateBytes: summary.hiddenStateBytes,
      totalMacs: summary.totalMacs,
      parameterCount: summary.parameterCount,
      nodeCount: summary.nodeCount,
    },
    verifyResult,
  };
}

function parseCliArgs(argv) {
  const args = {
    samplerPath: "",
    modelPath: "",
    precomputeModelPath: "",
    outDir: "",
    team: "",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: "demo_kart",
    declaredTas: false,
    extraFiles: [],
    overwrite: false,
    runVerify: false,
    kartsimPath: "",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--json") args.json = true;
    else if (a === "--force" || a === "--overwrite") args.overwrite = true;
    else if (a === "--verify") args.runVerify = true;
    else if (a === "--declared-tas") args.declaredTas = true;
    else if (a === "--sampler" && argv[i + 1]) args.samplerPath = argv[++i];
    else if (a === "--model" && argv[i + 1]) args.modelPath = argv[++i];
    else if (a === "--precompute-model" && argv[i + 1]) args.precomputeModelPath = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.outDir = argv[++i];
    else if (a === "--team" && argv[i + 1]) args.team = argv[++i];
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--kart-id" && argv[i + 1]) args.kartId = argv[++i];
    else if (a === "--kartsim-path" && argv[i + 1]) args.kartsimPath = argv[++i];
    else if (a === "--extra" && argv[i + 1]) args.extraFiles.push(argv[++i]);
    else throw new Error(`Unknown argument for prepare: ${a}`);
  }
  return args;
}

function printUsage() {
  console.log(`ReKart Arena Submission Assembler (\`rekart-arena prepare\`)

Usage:
  node arena/cli/rekart-arena.mjs prepare \\
    --sampler <sampler.mjs|sampler.wasm> \\
    --model <model.onnx> \\
    --team <team-slug> \\
    --out <submission-dir> [options]

Options:
  --kart-id <id>          Official kart ID (default: demo_kart)
  --engine <id>           Target engine: rekart_phys (default) or kartsim
  --precompute-model <f>  Optional one-shot per-track precompute.onnx model (<= 5s / 128 MB)
  --declared-tas          Self-declare TAS submission (tagged TAS on time-trial boards)
  --extra <file>          Include an additional local helper file (repeatable)
  --force                 Overwrite existing files in --out directory
  --verify                Immediately run full local pre-flight verification
  --kartsim-path <file>   External KartSim wrapper (when --verify with --engine kartsim)
  --json                  Emit structured JSON summary to stdout
`);
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || !args.samplerPath || !args.modelPath || !args.team || !args.outDir) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const res = await prepareSubmissionDir({
    samplerPath: args.samplerPath,
    modelPath: args.modelPath,
    precomputeModelPath: args.precomputeModelPath || undefined,
    outDir: args.outDir,
    team: args.team,
    engineId: args.engineId,
    kartId: args.kartId,
    declaredTas: args.declaredTas,
    extraFiles: args.extraFiles,
    overwrite: args.overwrite,
    runVerify: args.runVerify,
    verifyOpts: {
      engineId: args.engineId,
      kartsimPath: args.kartsimPath || undefined,
    },
  });

  if (!res.ok) {
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error("FAIL rekart-arena prepare:");
      for (const e of res.errors) {
        console.error(`  [${e.code}] ${e.message}`);
      }
    }
    process.exit(1);
  }

  if (args.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `PREPARED ${res.outDir} (team=${res.manifest.team}, engine=${res.manifest.engineId}, kartId=${res.manifest.kartId}, opset=${res.onnxSummary.opset}, obsBytes=${res.manifest.obsBytes}, hiddenStateBytes=${res.manifest.hiddenStateBytes}, macs=${res.onnxSummary.totalMacs})`
    );
    if (!args.runVerify) {
      console.log(`Next step: node arena/cli/rekart-arena.mjs verify ${res.outDir}`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  runCli().catch((err) => {
    console.error(`FAIL rekart-arena prepare: ${err.message || err}`);
    process.exit(1);
  });
}
