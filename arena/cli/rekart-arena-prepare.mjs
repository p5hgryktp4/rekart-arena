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
  ARENA_COORDINATE_FRAMES,
  ARENA_LIMITS,
  ARENA_SUBMISSION_SCHEMA,
  FORBIDDEN_FILE_EXTENSIONS,
  formatTasTimingLabel,
  isValidArenaModelStepDtMs,
  normalizeArenaCoordinateFrame,
  validateManifest,
  validateTasReplayBytes,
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

  const tasReplaySrc = opts.tasReplayPath ? path.resolve(opts.tasReplayPath) : "";
  const rawTasTracks =
    opts.tasTrackPaths && typeof opts.tasTrackPaths === "object" && !Array.isArray(opts.tasTrackPaths)
      ? opts.tasTrackPaths
      : null;
  const isTasSubmission = Boolean(
    opts.submissionKind === "tas" ||
      tasReplaySrc ||
      (rawTasTracks && Object.keys(rawTasTracks).length > 0)
  );
  const dualBoostAutoOpt =
    typeof opts.dualBoostAuto === "boolean" ? opts.dualBoostAuto : null;

  const samplerSrc = opts.samplerPath ? path.resolve(opts.samplerPath) : "";
  const modelSrc = opts.modelPath ? path.resolve(opts.modelPath) : "";
  const precomputeModelSrc = opts.precomputeModelPath ? path.resolve(opts.precomputeModelPath) : "";
  const outDir = opts.outDir ? path.resolve(opts.outDir) : "";
  const team = String(opts.team || "").trim();
  const engineId = String(opts.engineId || ARENA_ENGINE_IDS.PRIMARY).trim();
  const explicitKartId = typeof opts.kartId === "string" && opts.kartId.trim() ? opts.kartId.trim() : "";
  const kartId = explicitKartId || "demo_kart";
  const declaredTas = Boolean(opts.declaredTas);
  let coordinateFrameOpt = null;
  if (!isTasSubmission && opts.coordinateFrame !== undefined && opts.coordinateFrame !== null && opts.coordinateFrame !== "") {
    const normFrame = normalizeArenaCoordinateFrame(opts.coordinateFrame, null);
    if (!normFrame) {
      errors.push({
        code: "MANIFEST_INVALID_COORDINATE_FRAME",
        message: `coordinateFrame "${opts.coordinateFrame}" invalid (allowed: ${ARENA_COORDINATE_FRAMES.join(", ")})`,
      });
    } else {
      coordinateFrameOpt = normFrame;
    }
  }
  const rawStepDtOpt =
    opts.stepDtMs !== undefined && opts.stepDtMs !== null && opts.stepDtMs !== ""
      ? opts.stepDtMs
      : null;
  let modelStepDtMs = ARENA_LIMITS.DEFAULT_MODEL_STEP_DT_MS;
  if (!isTasSubmission && rawStepDtOpt !== null) {
    if (!isValidArenaModelStepDtMs(rawStepDtOpt)) {
      errors.push({
        code: "INVALID_STEP_DT",
        message: `stepDtMs must be a positive integer multiple of ${ARENA_LIMITS.PHYSICS_STEP_DT_MS} in [${ARENA_LIMITS.MIN_MODEL_STEP_DT_MS}, ${ARENA_LIMITS.MAX_MODEL_STEP_DT_MS}], got ${rawStepDtOpt}`,
      });
    } else {
      modelStepDtMs = Math.trunc(Number(rawStepDtOpt));
    }
  }
  const overwrite = Boolean(opts.overwrite);
  const extraFiles = Array.isArray(opts.extraFiles) ? opts.extraFiles : [];

  if (isTasSubmission) {
    if (!outDir) {
      errors.push({
        code: "PREPARE_MISSING_OUT_DIR",
        message: "Missing required --out <submission-dir>",
      });
    }
    const tasFilesToCopy = [];
    let singleDestRel = null;
    let singleTrackId = null;
    const tracksMap = {};
    let inferredKartId = "";
    let inferredDualBoostAuto = null;
    let primaryTimingSummary = null;

    if (tasReplaySrc) {
      if (!fs.existsSync(tasReplaySrc) || !fs.statSync(tasReplaySrc).isFile()) {
        errors.push({
          code: "PREPARE_MISSING_TAS_REPLAY",
          message: `TAS .ksvx replay file not found: "${opts.tasReplayPath || ""}"`,
        });
      } else if (path.extname(tasReplaySrc).toLowerCase() !== ".ksvx") {
        errors.push({
          code: "MANIFEST_UNSUPPORTED_TAS_EXT",
          message: `TAS replay "${tasReplaySrc}" must end with .ksvx`,
        });
      } else {
        const bytes = new Uint8Array(fs.readFileSync(tasReplaySrc));
        const check = validateTasReplayBytes(bytes, { relPath: path.basename(tasReplaySrc) });
        if (!check.ok) {
          errors.push(...check.errors);
        } else {
          warnings.push(...check.warnings);
          singleDestRel = "replay.ksvx";
          singleTrackId = check.trackId || null;
          if (!inferredKartId && check.kartId) inferredKartId = check.kartId;
          if (inferredDualBoostAuto === null && typeof check.dualBoostAuto === "boolean") {
            inferredDualBoostAuto = check.dualBoostAuto;
          }
          primaryTimingSummary = check.timingSummary;
          tasFilesToCopy.push({ src: tasReplaySrc, destRel: singleDestRel });
        }
      }
    }

    if (rawTasTracks) {
      for (const [rawTid, rawPath] of Object.entries(rawTasTracks)) {
        const tid = String(rawTid || "").trim();
        const absP = rawPath ? path.resolve(String(rawPath)) : "";
        if (!tid || !absP || !fs.existsSync(absP) || !fs.statSync(absP).isFile()) {
          errors.push({
            code: "PREPARE_MISSING_TAS_REPLAY",
            message: `TAS track replay not found for "${tid}": "${rawPath || ""}"`,
          });
          continue;
        }
        if (path.extname(absP).toLowerCase() !== ".ksvx") {
          errors.push({
            code: "MANIFEST_UNSUPPORTED_TAS_EXT",
            message: `TAS replay for "${tid}" ("${absP}") must end with .ksvx`,
          });
          continue;
        }
        const bytes = new Uint8Array(fs.readFileSync(absP));
        const check = validateTasReplayBytes(bytes, { relPath: path.basename(absP), expectedTrackId: tid });
        if (!check.ok) {
          errors.push(...check.errors);
          continue;
        }
        warnings.push(...check.warnings);
        const destRel = `replays/${tid}.ksvx`;
        tracksMap[tid] = destRel;
        if (!inferredKartId && check.kartId) inferredKartId = check.kartId;
        if (inferredDualBoostAuto === null && typeof check.dualBoostAuto === "boolean") {
          inferredDualBoostAuto = check.dualBoostAuto;
        }
        if (!primaryTimingSummary) primaryTimingSummary = check.timingSummary;
        tasFilesToCopy.push({ src: absP, destRel });
      }
    }

    if (tasFilesToCopy.length === 0 && errors.length === 0) {
      errors.push({
        code: "PREPARE_MISSING_TAS_REPLAY",
        message: "TAS submission requires --tas <replay.ksvx> and/or --tas-track <trackId>=<replay.ksvx>",
      });
    }
    if (errors.length > 0) {
      return { ok: false, errors, warnings, outDir, manifest: null, onnxSummary: null, tasSummary: null, verifyResult: null };
    }

    const resolvedKartId = explicitKartId || inferredKartId || "demo_kart";
    const effectiveDualBoostAuto = dualBoostAutoOpt !== null ? dualBoostAutoOpt : inferredDualBoostAuto;
    const manifest = {
      schema: ARENA_SUBMISSION_SCHEMA,
      submissionKind: "tas",
      team,
      engineId,
      kartId: resolvedKartId,
      declaredTas: true,
      speedTier: ARENA_LIMITS.SPEED_TIER,
      ...(primaryTimingSummary
        ? {
            timingMode: primaryTimingSummary.timingMode,
            stepDtMs: primaryTimingSummary.stepDtMs,
          }
        : {}),
      ...(effectiveDualBoostAuto !== null ? { dualBoostAuto: effectiveDualBoostAuto } : {}),
      ...(singleDestRel
        ? { replay: singleTrackId ? { path: singleDestRel, trackId: singleTrackId } : singleDestRel }
        : {}),
      ...(Object.keys(tracksMap).length > 0 ? { tracks: tracksMap } : {}),
    };

    const blacklist =
      opts.blacklist !== undefined
        ? opts.blacklist
        : loadOptionalJson(path.join(DEFAULT_BYOA_DIR, "banned-karts.json"));
    const officialHashes =
      opts.officialHashes !== undefined
        ? opts.officialHashes
        : loadOptionalJson(path.join(DEFAULT_BYOA_DIR, "official-hashes.json"));

    const manifestCheck = validateManifest(manifest, { blacklist, officialHashes });
    if (!manifestCheck.ok) {
      return {
        ok: false,
        errors: manifestCheck.errors,
        warnings: [...warnings, ...(manifestCheck.warnings || [])],
        outDir,
        manifest,
        onnxSummary: null,
        tasSummary: primaryTimingSummary,
        verifyResult: null,
      };
    }
    warnings.push(...(manifestCheck.warnings || []));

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
          onnxSummary: null,
          tasSummary: primaryTimingSummary,
          verifyResult: null,
        };
      }
    } else {
      fs.mkdirSync(outDir, { recursive: true });
    }

    for (const item of tasFilesToCopy) {
      const destPath = path.join(outDir, item.destRel);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(item.src, destPath);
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
          onnxSummary: null,
          tasSummary: primaryTimingSummary,
          verifyResult,
        };
      }
    }

    return {
      ok: true,
      errors: [],
      warnings,
      outDir,
      files: ["manifest.json", ...tasFilesToCopy.map((f) => f.destRel)],
      manifest,
      onnxSummary: null,
      tasSummary: primaryTimingSummary,
      verifyResult,
    };
  }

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
    stepDtMs: modelStepDtMs,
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
  if (dualBoostAutoOpt !== null) {
    manifest.dualBoostAuto = dualBoostAutoOpt;
  }
  if (coordinateFrameOpt !== null) {
    manifest.coordinateFrame = coordinateFrameOpt;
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
    tasReplayPath: "",
    tasTrackPaths: {},
    outDir: "",
    team: "",
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    kartId: "",
    stepDtMs: null,
    coordinateFrame: null,
    declaredTas: false,
    dualBoostAuto: null,
    extraFiles: [],
    overwrite: false,
    runVerify: false,
    packDir: "",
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
    else if (a === "--dual-boost-auto" && argv[i + 1]) {
      const v = String(argv[++i]).trim().toLowerCase();
      if (v === "true" || v === "1" || v === "yes") args.dualBoostAuto = true;
      else if (v === "false" || v === "0" || v === "no") args.dualBoostAuto = false;
      else throw new Error(`Invalid --dual-boost-auto value "${v}" (expected true or false)`);
    }
    else if (a === "--tas" && argv[i + 1]) args.tasReplayPath = argv[++i];
    else if (a === "--tas-track" && argv[i + 1]) {
      const spec = String(argv[++i]);
      const eq = spec.indexOf("=");
      if (eq <= 0 || eq === spec.length - 1) {
        throw new Error(`--tas-track requires <trackId>=<file.ksvx>, got "${spec}"`);
      }
      args.tasTrackPaths[spec.slice(0, eq).trim()] = spec.slice(eq + 1).trim();
    }
    else if (a === "--sampler" && argv[i + 1]) args.samplerPath = argv[++i];
    else if (a === "--model" && argv[i + 1]) args.modelPath = argv[++i];
    else if (a === "--precompute-model" && argv[i + 1]) args.precomputeModelPath = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.outDir = argv[++i];
    else if (a === "--team" && argv[i + 1]) args.team = argv[++i];
    else if (a === "--engine" && argv[i + 1]) args.engineId = argv[++i];
    else if (a === "--kart-id" && argv[i + 1]) args.kartId = argv[++i];
    else if ((a === "--step-dt" || a === "--step-dt-ms") && argv[i + 1]) args.stepDtMs = Number(argv[++i]);
    else if (a === "--coordinate-frame" && argv[i + 1]) args.coordinateFrame = String(argv[++i]).trim();
    else if (a === "--pack" && argv[i + 1]) args.packDir = argv[++i];
    else if (a === "--kartsim-path" && argv[i + 1]) args.kartsimPath = argv[++i];
    else if (a === "--extra" && argv[i + 1]) args.extraFiles.push(argv[++i]);
    else throw new Error(`Unknown argument for prepare: ${a}`);
  }
  return args;
}

function printUsage() {
  console.log(`ReKart Arena Submission Assembler (\`rekart-arena prepare\`)

Usage:
  # Closed-loop AI model submission (unified 8 ms physics; self-chosen decision interval 8..496 ms, default 16 ms):
  node arena/cli/rekart-arena.mjs prepare \\
    --sampler <sampler.mjs|sampler.wasm> \\
    --model <model.onnx> \\
    --team <team-slug> \\
    --out <submission-dir> [options]

  # Unrestricted-frequency open-loop TAS submission (Time Trial only, .ksvx input tape):
  node arena/cli/rekart-arena.mjs prepare \\
    --tas <replay.ksvx> \\
    --team <team-slug> \\
    --out <submission-dir> [options]

Options:
  --tas <file.ksvx>               Native TAS .ksvx input replay (unrestricted dtMs >= 1 ms + actionEvents)
  --tas-track <id>=<file.ksvx>    Per-track TAS .ksvx mapping for multi-track TT boards (repeatable)
  --dual-boost-auto <true|false>  Official in-game dual-boost auto trigger setting (default: kart/ksvx default)
  --kart-id <id>                  Official kart ID (default: inferred from .ksvx for TAS, or demo_kart)
  --step-dt <ms>                  Model decision interval: positive multiple of 8 in 8..496 (default: 16)
  --coordinate-frame <frame>      Observation coordinate frame: native (default) or web-mirrored (compat)
  --engine <id>                   Target engine: rekart_phys (default) or kartsim
  --precompute-model <f>          Optional one-shot per-track precompute.onnx model (<= 5s / 128 MB)
  --declared-tas                  Self-declare TAS on model submissions (tagged TAS on time-trial boards)
  --extra <file>                  Include an additional local helper file (repeatable)
  --pack <dir>                    Optional BYOA pack dir forwarded to --verify
  --force                         Overwrite existing files in --out directory
  --verify                        Immediately run full local pre-flight verification
  --kartsim-path <file>           External KartSim wrapper (when --verify with --engine kartsim)
  --json                          Emit structured JSON summary to stdout
`);
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const hasTas = Boolean(args.tasReplayPath || Object.keys(args.tasTrackPaths).length > 0);
  const hasModel = Boolean(args.samplerPath && args.modelPath);
  if (args.help || (!hasTas && !hasModel) || !args.team || !args.outDir) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const res = await prepareSubmissionDir({
    submissionKind: hasTas ? "tas" : "model",
    tasReplayPath: args.tasReplayPath || undefined,
    tasTrackPaths: Object.keys(args.tasTrackPaths).length > 0 ? args.tasTrackPaths : undefined,
    samplerPath: args.samplerPath || undefined,
    modelPath: args.modelPath || undefined,
    precomputeModelPath: args.precomputeModelPath || undefined,
    outDir: args.outDir,
    team: args.team,
    engineId: args.engineId,
    kartId: args.kartId || undefined,
    stepDtMs: args.stepDtMs !== null ? args.stepDtMs : undefined,
    coordinateFrame: args.coordinateFrame || undefined,
    declaredTas: args.declaredTas,
    dualBoostAuto: args.dualBoostAuto,
    extraFiles: args.extraFiles,
    overwrite: args.overwrite,
    runVerify: args.runVerify,
    verifyOpts: {
      engineId: args.engineId,
      packDir: args.packDir || undefined,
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
  } else if (res.manifest && res.manifest.submissionKind === "tas") {
    const timingLabel = formatTasTimingLabel(res.tasSummary) || "custom";
    console.log(
      `PREPARED TAS ${res.outDir} (team=${res.manifest.team}, engine=${res.manifest.engineId}, kartId=${res.manifest.kartId}, timing=${timingLabel}, steps=${res.tasSummary ? res.tasSummary.stepCount : 0}, actionEvents=${Boolean(res.tasSummary && res.tasSummary.hasActionEvents)}, dualBoostAuto=${res.manifest.dualBoostAuto === undefined ? "default" : res.manifest.dualBoostAuto})`
    );
    if (!args.runVerify) {
      console.log(`Next step: node arena/cli/rekart-arena.mjs verify ${res.outDir}`);
    }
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
