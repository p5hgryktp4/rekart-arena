/*
 * ReKart Arena — Unified Replay Recorder, `.ksv` Importer & Catalog Manager
 *
 * Supports:
 *   1. Recording 8 ms (125 Hz) physics replays (with per-submission decision stride) in 3 modes:
 *        - `"tt"`     : 1 car solo time-trial rollout with optional debug primitives
 *        - `"battle"` : 2..8 cars simultaneous race with native collision & slipstream
 *        - `"ghost"`  : 2..8 cars independent zero-collision runs merged onto one timeline
 *   2. Lossless `.ksv` export via `buildGhostRecordFromFrames` + `exportRaceToKsv`
 *      and `.ksv` import via `parseKsvFile` + `ksvToGhostTapes` (single & multi-car).
 *   3. Replay discovery & safe ID-validated loading across `<replaysDir>/` and
 *      `<runsDir>/<runId>/replays/` (supporting `.ksvx`, standalone `.ksv`, and legacy `.replay.json`).
 *
 * Zero external npm dependencies (Node.js built-ins + local ESM modules only).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARENA_CONTROL_BITS,
  ARENA_DEFAULT_DECISION_STEP_DT_MS,
  ARENA_ENGINE_IDS,
  ARENA_PHYSICS_STEP_DT_MS,
  ARENA_PUBLIC_FRAME_SCHEMA,
  ARENA_STEP_DT_MS,
  arenaDurationMsToSteps,
  buildReadOnlyVehicleSpec,
  computeArenaDecisionStride,
  createArenaEngine,
  isValidArenaModelStepDtMs,
  normalizeArenaModelStepDtMs,
  quatNormalizeWxyz,
  resolveArenaCarResetOptions,
} from "../../WebClient/public/engine/arena-engine-adapter.js";

export const DEFAULT_REPLAY_DURATION_MS = 19_200; // 19.2 s (2400 physics steps @ 8 ms)
export const MAX_REPLAY_DURATION_MS = 960_000; // 16 min hard cap (120000 physics steps @ 8 ms)
export const DEFAULT_REPLAY_MAX_STEPS = arenaDurationMsToSteps(DEFAULT_REPLAY_DURATION_MS, ARENA_PHYSICS_STEP_DT_MS);
export const HARD_REPLAY_MAX_STEPS = arenaDurationMsToSteps(MAX_REPLAY_DURATION_MS, ARENA_PHYSICS_STEP_DT_MS);
import {
  createSandboxWorldQueryEngine,
  normalizePrecomputeResult,
} from "../../WebClient/public/engine/arena-world-geometry.js";
import { legacySnapshotToCallerData } from "../../WebClient/public/engine/rekart-phys-backend.js";
import {
  REKART_PHYS_BOOST_FLAG_DRAFT,
  computeStartGridPose,
  createDraftClock,
  resetDraftState,
  resolvePreCollisionSpeedKmh,
} from "../../WebClient/public/engine/rekart-phys-multiplayer.js";
import { trackSceneTransform } from "../../WebClient/public/engine/rekart-phys-track.js";
import { resolveOfficialKartRuntimeSpec } from "../byoa/official-hashes.mjs";
import { loadByoaTrackRuntime, resolveByoaKartSpec } from "../byoa/track-runtime.mjs";
import {
  GHOST_FLAGS,
  frameCount,
  readFrame,
} from "../../WebClient/public/play/ghost-schema.js";
import {
  ksvToGhostTapes,
  parseKsvFile,
} from "../../WebClient/public/play/ksv-codec.js";
import { unzipSync } from "../../WebClient/public/vendor/fflate.js";

import {
  createUnifiedOnnxRunner,
  extractSamplerOutput,
  logitsToActionMask7Bit,
  obsPayloadToRunnerInput,
} from "../cli/onnx-runtime-bridge.mjs";
import { createWasiSamplerHandle } from "../cli/wasi-sampler-runtime.mjs";
import { buildSyntheticArenaTrack } from "../cli/rekart-arena-verify.mjs";
import {
  ARENA_POST_FINISH_COAST_MS,
  ARENA_POST_FINISH_STOP_SPEED_KMH,
  BATTLE_FINISH_COUNTDOWN_MS,
  buildGhostRecordFromFrames,
  checkCarFinished,
  exportRaceToKsv,
  generateBattleStartGrid,
  hasNonIdentityTrackTransform,
  loadDefaultRekartPhysAssets,
  stepArenaBattleMultiplayerTick,
} from "../judge/race-runner.mjs";
import {
  KSVX_BIN_MIME_TYPE,
  KSVX_FRAME_FIELDS,
  KSVX_MIME_TYPE,
  KSVX_SCHEMA,
  encodeKsvxBinary,
  isKsvxBinary,
  parseKsvxBytes,
  parseKsvxText,
  serializeKsvxDoc,
} from "../verify-physics/ksvx-codec.mjs";

export const REPLAY_SCHEMA = KSVX_SCHEMA;

export const REPLAY_FRAME_FIELDS = KSVX_FRAME_FIELDS;

const VALID_MODES = new Set(["tt", "battle", "ghost"]);
const VALID_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const VALID_RUN_ID_RX = /^[A-Za-z0-9_-]{1,80}$/;
const VALID_ASSET_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

const CAR_PALETTE = Object.freeze([
  "#3b82f6",
  "#ef4444",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#84cc16",
]);

const BOOST_FLAG_DRAFT_BIT = REKART_PHYS_BOOST_FLAG_DRAFT;
const MAX_CARS = 8;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
void __dirname;

// ---------------------------------------------------------------------------
// Utility & Path Safety Helpers
// ---------------------------------------------------------------------------

export function isValidReplayId(replayId) {
  if (typeof replayId !== "string" || !replayId) return false;
  if (
    replayId === "." ||
    replayId === ".." ||
    replayId.includes("..") ||
    replayId.includes("/") ||
    replayId.includes("\\") ||
    replayId.includes("\0")
  ) {
    return false;
  }
  return VALID_REPLAY_ID_RX.test(replayId);
}

function sanitizeSlug(raw, fallback = "replay") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned.includes("..")) return fallback;
  return cleaned;
}

function generateReplayId(prefix, mode) {
  const slug = sanitizeSlug(prefix, "track").slice(0, 32);
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    "-",
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("");
  const rand = crypto.randomBytes(2).toString("hex");
  return sanitizeSlug(`${slug}-${mode}-${stamp}-${rand}`, `replay-${rand}`);
}

function round4(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 1e4) / 1e4;
  return Object.is(r, -0) ? 0 : r;
}

function round5(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 1e5) / 1e5;
  return Object.is(r, -0) ? 0 : r;
}

function normalizeUnitQuat(q) {
  if (!Array.isArray(q) || q.length < 4) return [1, 0, 0, 0];
  const w = Number(q[0]) || 0;
  const x = Number(q[1]) || 0;
  const y = Number(q[2]) || 0;
  const z = Number(q[3]) || 0;
  const len = Math.hypot(w, x, y, z);
  if (!Number.isFinite(len) || len <= 1e-6) return [1, 0, 0, 0];
  return [w / len, x / len, y / len, z / len];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function readJsonIfExists(filePath) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;
  try {
    const buf = fs.readFileSync(filePath);
    if (isKsvxBinary(buf)) {
      const parsed = parseKsvxBytes(buf);
      return parsed.ok ? parsed.doc : null;
    }
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

function resolveContainedFile(baseDir, relPath) {
  const clean = String(relPath || "").replace(/^\/+/, "");
  const root = path.resolve(baseDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return full;
}

function atomicWriteFile(filePath, data, encoding = undefined) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  if (encoding) {
    fs.writeFileSync(tmpPath, data, encoding);
  } else {
    fs.writeFileSync(tmpPath, data);
  }
  fs.renameSync(tmpPath, filePath);
}

function atomicWriteKsvx(filePath, doc, { encoding = "kxb1" } = {}) {
  const mode = String(encoding || "kxb1").trim().toLowerCase();
  if (mode === "json") {
    atomicWriteFile(filePath, serializeKsvxDoc(doc, { pretty: false }) + "\n", "utf8");
    return;
  }
  const bin = encodeKsvxBinary(doc);
  atomicWriteFile(filePath, Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength));
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (Buffer.isBuffer(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Expected Buffer, Uint8Array, or ArrayBuffer for ksvBytes");
}

// ---------------------------------------------------------------------------
// Pack Track & Kart Loader (delegates to shared `arena/byoa/track-runtime.mjs`)
// ---------------------------------------------------------------------------

function resolvePackTrackTransform(packDir, trackId) {
  if (!packDir || !trackId || !VALID_ASSET_ID_RX.test(trackId)) return null;
  const resolvedPack = path.resolve(packDir);
  const tracksDoc = readJsonIfExists(path.join(resolvedPack, "tracks.json"));
  const rawEntry = tracksDoc && tracksDoc.tracks ? tracksDoc.tracks[trackId] : null;
  if (!rawEntry || rawEntry.procedural || !rawEntry.ktkz) return null;
  const cMin = Array.isArray(rawEntry.cMin) ? rawEntry.cMin : rawEntry.bounds?.min;
  const cMax = Array.isArray(rawEntry.cMax) ? rawEntry.cMax : rawEntry.bounds?.max;
  if (!Array.isArray(cMin) || !Array.isArray(cMax)) return null;
  return trackSceneTransform({
    cMin,
    cMax,
    cGroundZ: Number.isFinite(Number(rawEntry.cGroundZ)) ? Number(rawEntry.cGroundZ) : 0,
    mirrorX: Boolean(rawEntry.mirrorX),
  });
}

function loadTrackBundleForReplay({ packDir = null, trackId = null, nativeCoordinates = true } = {}) {
  if (packDir) {
    const loaded = loadByoaTrackRuntime({
      packDir,
      trackId,
      strictTrackLookup: true,
      nativeCoordinates: Boolean(nativeCoordinates),
    });
    if (loaded) return loaded;
  }

  const synth = buildSyntheticArenaTrack();
  return {
    ...synth,
    trackId: trackId || synth.trackId,
    railBlobBytes: null,
    obsData: null,
    movableTrackMeshes: null,
    transform: null,
    fromByoaPack: false,
  };
}

function loadKartSpecForReplay({ packDir = null, kartId = "demo_kart" } = {}) {
  const cleanId = String(kartId || "demo_kart").trim() || "demo_kart";
  if (!VALID_ASSET_ID_RX.test(cleanId)) {
    throw new Error(`Invalid kartId: "${cleanId}"`);
  }
  const defaults = loadDefaultRekartPhysAssets();
  if (packDir) {
    const resolvedPack = path.resolve(packDir);
    const kartFile = resolveContainedFile(resolvedPack, `karts/${cleanId}.json`);
    if (safeStat(kartFile)?.isFile()) {
      const parsed = JSON.parse(fs.readFileSync(kartFile, "utf8"));
      return { kartId: cleanId, spec: resolveOfficialKartRuntimeSpec(cleanId, parsed).kart };
    }
    // Try lowercase match for case-insensitive convenience
    const lowerFile = resolveContainedFile(resolvedPack, `karts/${cleanId.toLowerCase()}.json`);
    if (safeStat(lowerFile)?.isFile()) {
      const parsed = JSON.parse(fs.readFileSync(lowerFile, "utf8"));
      const lowerId = cleanId.toLowerCase();
      return { kartId: lowerId, spec: resolveOfficialKartRuntimeSpec(lowerId, parsed).kart };
    }
    if (cleanId !== "demo_kart") {
      throw new Error(`Kart "${cleanId}" not found in BYOA pack: ${path.join(resolvedPack, "karts")}`);
    }
  }
  return { kartId: "demo_kart", spec: defaults.demoKart };
}

// ---------------------------------------------------------------------------
// Submission Controller Loader (uses unified onnx-runtime-bridge)
// ---------------------------------------------------------------------------

async function createOnnxInferenceRunner(modelBytes, opts = {}) {
  return createUnifiedOnnxRunner(modelBytes, opts);
}

function extractSampleOutput(rawSample) {
  const extracted = extractSamplerOutput(rawSample);
  if (!extracted) {
    throw new Error("sampler.sample() must return a TypedArray, named map { name: TypedArray }, or { obs, debugPrimitives? }");
  }
  return {
    obs: obsPayloadToRunnerInput(extracted),
    debugPrimitives: extracted.debugPrimitives || null,
  };
}

function normalizeEntrySpec(rawEntry, idx, defaultKartId) {
  if (typeof rawEntry === "string") {
    const resolved = path.resolve(rawEntry);
    const isZip = resolved.toLowerCase().endsWith(".zip") && safeStat(resolved)?.isFile();
    return {
      kind: isZip ? "submission-zip" : "submission-dir",
      sourcePath: resolved,
      label: null,
      team: null,
      kartId: defaultKartId || null,
      driverId: "demo_driver",
      slot: idx,
    };
  }
  if (!rawEntry || typeof rawEntry !== "object") {
    throw new Error(`Invalid replay entry at index ${idx}`);
  }
  const resolvedSlot =
    Number.isInteger(rawEntry.slotIndex) && rawEntry.slotIndex >= 0 && rawEntry.slotIndex < MAX_CARS
      ? rawEntry.slotIndex
      : idx;
  const rawDecisionStepDtMs =
    rawEntry.decisionStepDtMs !== undefined ? rawEntry.decisionStepDtMs : rawEntry.stepDtMs;
  const rawDualBoostAuto = typeof rawEntry.dualBoostAuto === "boolean" ? rawEntry.dualBoostAuto : null;
  if (rawEntry.botSpec && rawEntry.botSpec.kind === "builtin") {
    return {
      kind: "builtin",
      policy: String(rawEntry.botSpec.policy || "straight"),
      params:
        rawEntry.botSpec.params && typeof rawEntry.botSpec.params === "object"
          ? rawEntry.botSpec.params
          : null,
      label: rawEntry.label || rawEntry.racerId || rawEntry.team || rawEntry.teamId || `builtin_${idx + 1}`,
      team: rawEntry.team || rawEntry.teamId || rawEntry.label || rawEntry.racerId || `builtin_${idx + 1}`,
      kartId: rawEntry.kartId || defaultKartId || "demo_kart",
      driverId: rawEntry.driverId || "demo_driver",
      slot: resolvedSlot,
      startPose: rawEntry.startPose || null,
      decisionStepDtMs: rawDecisionStepDtMs,
      dualBoostAuto: rawDualBoostAuto,
    };
  }
  const rawPath = String(
    rawEntry.submissionDir || rawEntry.submissionPath || rawEntry.dirPath || rawEntry.zipPath || rawEntry.path || ""
  ).trim();
  if (!rawPath) {
    throw new Error(`Replay entry ${idx} requires a submission directory or .zip path`);
  }
  const resolved = path.resolve(rawPath);
  const isZip = Boolean(rawEntry.zipPath) || (resolved.toLowerCase().endsWith(".zip") && safeStat(resolved)?.isFile());
  return {
    kind: isZip ? "submission-zip" : "submission-dir",
    sourcePath: resolved,
    label: rawEntry.label || rawEntry.racerId || null,
    team: rawEntry.team || rawEntry.teamId || null,
    kartId: rawEntry.kartId || defaultKartId || null,
    driverId: rawEntry.driverId || "demo_driver",
    slot: resolvedSlot,
    startPose: rawEntry.startPose || null,
    decisionStepDtMs: rawDecisionStepDtMs,
    dualBoostAuto: rawDualBoostAuto,
  };
}

function extractZipToTempDir(zipPath) {
  const rawBuf = fs.readFileSync(zipPath);
  const rawEntries = unzipSync(new Uint8Array(rawBuf));
  const fileEntries = new Map();
  for (const [k, v] of Object.entries(rawEntries)) {
    if (k.endsWith("/")) continue;
    const norm = k.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (!norm || norm.split("/").some((p) => p === "." || p === "..")) continue;
    fileEntries.set(norm, v instanceof Uint8Array ? v : new Uint8Array(v));
  }
  if (!fileEntries.has("manifest.json")) {
    const manifestKeys = [...fileEntries.keys()].filter(
      (k) => k.endsWith("/manifest.json") && k.split("/").length === 2
    );
    if (manifestKeys.length === 1) {
      const prefix = `${manifestKeys[0].split("/")[0]}/`;
      const stripped = new Map();
      for (const [k, v] of fileEntries.entries()) {
        if (k.startsWith(prefix)) stripped.set(k.slice(prefix.length), v);
      }
      fileEntries.clear();
      for (const [k, v] of stripped.entries()) fileEntries.set(k, v);
    }
  }
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-replay-sub-"));
  for (const [rel, bytes] of fileEntries.entries()) {
    const outPath = resolveContainedFile(stagingDir, rel);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, bytes);
  }
  return stagingDir;
}

async function loadSubmissionController(entrySpec, staticGeometry, packDir = null) {
  if (entrySpec.kind === "builtin") {
    const policy = String(entrySpec.policy || "straight");
    const params = entrySpec.params || {};
    let builtinStep = 0;
    const decisionStepDtMs =
      entrySpec.decisionStepDtMs !== undefined
        ? normalizeArenaModelStepDtMs(entrySpec.decisionStepDtMs, ARENA_PHYSICS_STEP_DT_MS)
        : ARENA_PHYSICS_STEP_DT_MS;
    return {
      label: entrySpec.label,
      team: entrySpec.team,
      kartId: entrySpec.kartId || "demo_kart",
      driverId: entrySpec.driverId || "demo_driver",
      dualBoostAuto: entrySpec.dualBoostAuto ?? null,
      decisionStepDtMs,
      async step() {
        const stepIndex = builtinStep;
        builtinStep += 1;
        let mask = ARENA_CONTROL_BITS.UP;
        if (policy === "idle" || policy === "stall") {
          mask = 0;
        } else if (policy === "steer_left") {
          mask =
            stepIndex >= (Number(params.turnAfterStep) || 6)
              ? (ARENA_CONTROL_BITS.UP | ARENA_CONTROL_BITS.LEFT)
              : ARENA_CONTROL_BITS.UP;
        } else if (policy === "steer_right") {
          mask =
            stepIndex >= (Number(params.turnAfterStep) || 6)
              ? (ARENA_CONTROL_BITS.UP | ARENA_CONTROL_BITS.RIGHT)
              : ARENA_CONTROL_BITS.UP;
        } else if (policy === "drift_demo") {
          if (stepIndex < 10) {
            mask = ARENA_CONTROL_BITS.UP;
          } else if (stepIndex < 18) {
            mask =
              ARENA_CONTROL_BITS.UP |
              ARENA_CONTROL_BITS.LEFT |
              ARENA_CONTROL_BITS.SHIFT |
              ARENA_CONTROL_BITS.EXCEED_X;
          } else if (stepIndex < 24) {
            mask = ARENA_CONTROL_BITS.UP | ARENA_CONTROL_BITS.RIGHT;
          } else {
            mask = ARENA_CONTROL_BITS.UP | ARENA_CONTROL_BITS.CTRL;
          }
        }
        return { mask, debugPrimitives: null };
      },
      dispose() {},
    };
  }

  let tempStagingDir = null;
  let subRoot = entrySpec.sourcePath;
  if (entrySpec.kind === "submission-zip") {
    tempStagingDir = extractZipToTempDir(entrySpec.sourcePath);
    subRoot = tempStagingDir;
  }

  try {
    if (!safeStat(subRoot)?.isDirectory()) {
      throw new Error(`Submission directory does not exist: ${subRoot}`);
    }
    const manifestPath = resolveContainedFile(subRoot, "manifest.json");
    if (!safeStat(manifestPath)?.isFile()) {
      throw new Error(`Submission missing manifest.json: ${subRoot}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const samplerRel = manifest?.sampler?.path || "sampler.mjs";
    const modelRel = manifest?.model?.path || "model.onnx";
    const preModelRel =
      typeof manifest?.precomputeModel === "string"
        ? manifest.precomputeModel
        : manifest?.precomputeModel?.path || manifest?.model?.precomputePath || null;
    const samplerPath = resolveContainedFile(subRoot, samplerRel);
    const modelPath = resolveContainedFile(subRoot, modelRel);

    if (!safeStat(samplerPath)?.isFile()) {
      throw new Error(`Submission missing sampler at ${samplerPath}`);
    }
    if (!safeStat(modelPath)?.isFile()) {
      throw new Error(`Submission missing ONNX model at ${modelPath}`);
    }

    const modelBytes = new Uint8Array(fs.readFileSync(modelPath));
    const ioHints =
      manifest?.model && (manifest.model.obsInputs || manifest.model.hiddenInputs || manifest.model.statePairs)
        ? {
            obsInputs: manifest.model.obsInputs || null,
            hiddenInputs: manifest.model.hiddenInputs || null,
            statePairs: manifest.model.statePairs || null,
          }
        : null;
    const onnxRunner = await createOnnxInferenceRunner(modelBytes, { mode: "policy", ioHints });

    let precomputeRunner = null;
    if (preModelRel) {
      const prePath = resolveContainedFile(subRoot, preModelRel);
      if (!safeStat(prePath)?.isFile()) {
        throw new Error(`Submission missing precomputeModel at ${prePath}`);
      }
      precomputeRunner = await createOnnxInferenceRunner(new Uint8Array(fs.readFileSync(prePath)), {
        mode: "precompute",
      });
    }

    let sampler;
    if (String(samplerRel).toLowerCase().endsWith(".wasm")) {
      const wasmBytes = new Uint8Array(fs.readFileSync(samplerPath));
      sampler = await createWasiSamplerHandle(wasmBytes, {
        obsInputs: onnxRunner.io ? onnxRunner.io.obsInputs : null,
      });
    } else {
      const importTag = `${Date.now()}_${entrySpec.slot}_${crypto.randomBytes(3).toString("hex")}`;
      const samplerMod = await import(`${pathToFileURL(samplerPath).href}?replay=${importTag}`);
      if (typeof samplerMod.createSampler === "function") {
        const inst = samplerMod.createSampler();
        if (!inst || typeof inst.sample !== "function") {
          throw new Error(`createSampler() in ${samplerPath} did not return a sample() method`);
        }
        sampler = {
          precompute: (geo, veh, ctx) =>
            typeof inst.precompute === "function" ? inst.precompute(geo, veh, ctx) : undefined,
          sample: (frame, queries, opps, dyn) => inst.sample(frame, queries, opps, dyn),
        };
      } else if (typeof samplerMod.sample === "function") {
        sampler = {
          precompute: (geo, veh, ctx) =>
            typeof samplerMod.precompute === "function" ? samplerMod.precompute(geo, veh, ctx) : undefined,
          sample: (frame, queries, opps, dyn) => samplerMod.sample(frame, queries, opps, dyn),
        };
      } else {
        throw new Error(`Submission sampler ${samplerPath} must export sample() or createSampler()`);
      }
    }

    const team = String(entrySpec.team || manifest.team || path.basename(entrySpec.sourcePath));
    const label = String(entrySpec.label || team);
    const kartId = String(entrySpec.kartId || manifest.kartId || "demo_kart");
    const dualBoostAuto = typeof manifest.dualBoostAuto === "boolean" ? manifest.dualBoostAuto : null;
    const loadedKart = loadKartSpecForReplay({ packDir, kartId });
    const precomputeKartSpec =
      typeof dualBoostAuto === "boolean"
        ? {
            ...loadedKart.spec,
            runtime: { ...(loadedKart.spec.runtime || {}), dualBoosterSetAutoOption: dualBoostAuto },
          }
        : loadedKart.spec;
    const vehicleSpec = buildReadOnlyVehicleSpec(loadedKart.kartId, precomputeKartSpec, null);

    let preActive = true;
    let preInvoked = false;
    let inFlightPrecomputePromise = null;
    const preCtx = Object.freeze({
      hasPrecomputeModel: Boolean(precomputeRunner),
      async runPrecomputeModel(inputs) {
        if (!precomputeRunner) throw new Error("No precomputeModel declared");
        if (!preActive) throw new Error("runPrecomputeModel() may only be called during precompute()");
        if (preInvoked) throw new Error("runPrecomputeModel() may only be invoked once per track");
        preInvoked = true;
        const p = (async () => {
          const out = await precomputeRunner.run(inputs, null);
          return out && out.outputs ? out.outputs : {};
        })();
        inFlightPrecomputePromise = p;
        try {
          return await p;
        } finally {
          if (inFlightPrecomputePromise === p) inFlightPrecomputePromise = null;
        }
      },
    });
    let preRes;
    try {
      preRes = await sampler.precompute(staticGeometry, vehicleSpec, preCtx);
      if (inFlightPrecomputePromise) {
        await inFlightPrecomputePromise;
      }
    } finally {
      preActive = false;
      if (inFlightPrecomputePromise) {
        try {
          await inFlightPrecomputePromise;
        } catch {
          // ignore
        }
      }
      if (precomputeRunner && typeof precomputeRunner.dispose === "function") {
        await precomputeRunner.dispose();
      }
    }
    const { subscribe } = normalizePrecomputeResult(preRes);
    let hiddenState = null;

    const rawConfiguredDt =
      entrySpec.decisionStepDtMs !== undefined ? entrySpec.decisionStepDtMs : manifest.stepDtMs;
    if (rawConfiguredDt !== undefined && !isValidArenaModelStepDtMs(rawConfiguredDt)) {
      throw new RangeError(
        `Submission stepDtMs (${rawConfiguredDt}) must be a positive integer multiple of ${ARENA_PHYSICS_STEP_DT_MS} in [8, 496]`
      );
    }
    const decisionStepDtMs = normalizeArenaModelStepDtMs(
      rawConfiguredDt,
      ARENA_DEFAULT_DECISION_STEP_DT_MS
    );
    const resolvedDualBoostAuto =
      typeof entrySpec.dualBoostAuto === "boolean" ? entrySpec.dualBoostAuto : dualBoostAuto;

    return {
      label,
      team,
      kartId,
      dualBoostAuto: resolvedDualBoostAuto,
      driverId: entrySpec.driverId || "demo_driver",
      decisionStepDtMs,
      subscribe,
      async step(frameState, queries, opponents, dynamicWorld) {
        const rawSample = await sampler.sample(frameState, queries, opponents, dynamicWorld);
        const { obs, debugPrimitives } = extractSampleOutput(rawSample);
        const out = await onnxRunner.run(obs, hiddenState);
        const nextHidden = out ? (out.hiddenStates || out.hiddenState || null) : null;
        if (nextHidden) {
          hiddenState = nextHidden;
        }
        const logitsElemType = onnxRunner.io && onnxRunner.io.primaryOutput ? onnxRunner.io.primaryOutput.elemType : 1;
        const mask = logitsToActionMask7Bit(out ? out.logits : null, logitsElemType);
        return { mask, debugPrimitives };
      },
      dispose() {
        if (onnxRunner && typeof onnxRunner.dispose === "function") {
          void onnxRunner.dispose();
        }
        if (tempStagingDir) {
          try {
            fs.rmSync(tempStagingDir, { recursive: true, force: true });
          } catch {
            // ignore cleanup error
          }
          tempStagingDir = null;
        }
      },
    };
  } catch (err) {
    if (tempStagingDir) {
      try {
        fs.rmSync(tempStagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Physics Engine Instantiation & Compact 24-Field Frame Packing
// ---------------------------------------------------------------------------



function extractLosslessFrameQuat(frame) {
  const q = frame && Array.isArray(frame.orientation) && frame.orientation.length >= 4 ? frame.orientation : null;
  if (!q) return [1, 0, 0, 0];
  const w = Number(q[0]) || 0;
  const x = Number(q[1]) || 0;
  const y = Number(q[2]) || 0;
  const z = Number(q[3]) || 0;
  if (frame && frame.schema === ARENA_PUBLIC_FRAME_SCHEMA) {
    const nz = (v) => (v === 0 ? 0 : v);
    return [nz(w), nz(x), nz(y), nz(z)];
  }
  return quatNormalizeWxyz([w, x, y, z]);
}

function packFrameTuple(frame, mask, rawSnapshot = null, aiTelem = null) {
  const pos = Array.isArray(frame.position) ? frame.position : [0, 0, 0];
  const quat = extractLosslessFrameQuat(frame);
  const vel = Array.isArray(frame.velocity) ? frame.velocity : [0, 0, 0];
  const dualBoostReady = Boolean(
    frame.dualBoostReady ||
      (rawSnapshot && rawSnapshot.dualBurst) ||
      (aiTelem && aiTelem.dualActive)
  );
  return [
    Math.round(Number(frame.timeMs) || 0),
    round4(pos[0]),
    round4(pos[1]),
    round4(pos[2]),
    quat[0],
    quat[1],
    quat[2],
    quat[3],
    round4(vel[0]),
    round4(vel[1]),
    round4(vel[2]),
    round4(frame.speedKmh),
    (Number(mask) | 0) & ARENA_CONTROL_BITS.MASK,
    round4(frame.driftGauge),
    Math.max(0, Math.round(Number(frame.nitroSlots) || 0)),
    frame.boostActive ? 1 : 0,
    frame.miniBoostReady ? 1 : 0,
    dualBoostReady ? 1 : 0,
    round4(frame.exceedGauge),
    frame.exceedActive ? 1 : 0,
    frame.drifting ? 1 : 0,
    frame.grounded ? 1 : 0,
    Math.max(0, Math.round(Number(frame.lap) || 0)),
    round4(frame.lapProgress),
  ];
}

async function createReplayCarInstance({
  track,
  kartId,
  kartSpec,
  dualBoostAuto = null,
  slotIndex,
  customStartPose = null,
  fallbackGridPose,
  enableGridSlot,
  enableMpDraft = false,
}) {
  const assets = loadDefaultRekartPhysAssets();
  const draftState = { active: false, draftActive: false, chargingVisual: false };
  let activeStartPose = customStartPose || ((enableGridSlot && fallbackGridPose) ? fallbackGridPose : track.startPose);

  const kartGeom =
    kartSpec.geometry &&
    Number.isFinite(kartSpec.geometry.halfWidth) &&
    Number.isFinite(kartSpec.geometry.halfLength)
      ? { halfWidth: kartSpec.geometry.halfWidth, halfLength: kartSpec.geometry.halfLength }
      : { halfWidth: 0.754264, halfLength: 1.095991 };
  const effectiveRuntime =
    typeof dualBoostAuto === "boolean"
      ? { ...(kartSpec.runtime || {}), dualBoosterSetAutoOption: dualBoostAuto }
      : kartSpec.runtime;

  const engine = await createArenaEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: assets.wasmSha256,
    staticGeometry: track.staticGeometry,
    backendContext: {
      purpose: "product",
      wasmBytes: assets.wasmBytes,
      wasmModule: assets.wasmModule,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: assets.wasmSha256 },
      callerDataProvider: (frame) => {
        const sp = activeStartPose || {};
        const fallbackSnap = {
          right: Array.isArray(sp.right) ? sp.right : [1, 0, 0],
          up: Array.isArray(sp.up) ? sp.up : [0, 0, 1],
          forward: Array.isArray(sp.forward) ? sp.forward : [0, -1, 0],
          velocity: Array.isArray(sp.velocity) ? sp.velocity : [0, 0, 0],
          speed: 0,
          grounded: true,
        };
        const snap = frame && frame.previousSnapshot ? frame.previousSnapshot : fallbackSnap;
        const mapped = legacySnapshotToCallerData(snap);
        if (!mapped || mapped.ok === false) {
          return { ok: false, reason: (mapped && mapped.reason) || "caller-data-invalid" };
        }
        return {
          ok: true,
          data: {
            ...mapped,
            DRAFT: draftState.active ? 1 : 0,
            RESERVED_FLAG_1: BOOST_FLAG_DRAFT_BIT,
          },
        };
      },
      kart: {
        id: kartId,
        ...(kartSpec.paramStatus !== undefined ? { paramStatus: kartSpec.paramStatus } : {}),
        ...(Number.isInteger(kartSpec.engineGrade) ? { engineGrade: kartSpec.engineGrade } : {}),
        ...(Number.isInteger(kartSpec.itemId) ? { itemId: kartSpec.itemId } : {}),
        ...(Number.isInteger(kartSpec.speedSlotCapacity) && kartSpec.speedSlotCapacity > 0
          ? { speedSlotCapacity: kartSpec.speedSlotCapacity }
          : {}),
        core: kartSpec.core,
        runtime: effectiveRuntime,
        geometry: kartGeom,
      },
      track: {
        id: track.trackId,
        ktkzBytes: track.ktkzBytes,
        sidecarBytes: track.sidecarBytes,
        railBlobBytes: track.railBlobBytes || null,
        obsData: track.obsData || null,
        transform: track.transform || null,
        movableTrackMeshes: track.movableTrackMeshes || null,
        courseGraph: track.courseGraph || null,
        worldCourseGraph: track.worldCourseGraph || null,
        warpConfig: track.warpConfig || null,
        startPose: activeStartPose,
        lapCount: Number(track.laps) || 2,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: Number(track.laps) || 2 },
    },
  });

  const initInfo = await engine.init({ stepDtMs: ARENA_PHYSICS_STEP_DT_MS });
  const backend = engine.backend;
  const mp = backend && typeof backend.mpExports === "function" ? backend.mpExports() : null;
  const kartMeta =
    backend && typeof backend.kartPhysicsMeta === "function" ? backend.kartPhysicsMeta() : null;

  if (!customStartPose && enableGridSlot && mp) {
    const officialPose = computeStartGridPose(mp, track.startPose, slotIndex, {
      raycastDown:
        typeof backend.queryTrackRay === "function"
          ? (orig, dir, len) => backend.queryTrackRay(orig, dir, len)
          : null,
    });
    if (officialPose) {
      activeStartPose = officialPose;
    }
  }

  const initialFrame = engine.reset(
    resolveArenaCarResetOptions({
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      startPose: activeStartPose,
      fromByoaPack: Boolean(track && track.fromByoaPack),
      standingStart: true,
    })
  );
  if (mp) resetDraftState(mp);

  const rawSnapshot = backend && typeof backend.snapshot === "function" ? backend.snapshot() : null;
  const aiTelem = backend && typeof backend.aiTelemetry === "function" ? backend.aiTelemetry() : null;

  const queries = createSandboxWorldQueryEngine(engine.getStaticGeometry());

  return {
    engine,
    backend,
    mp,
    kartMeta,
    draftState,
    queries,
    engineSha256: initInfo.engineSha256 || assets.wasmSha256,
    initialFrame: {
      ...initialFrame,
      timeMs: 0,
      ...(enableMpDraft ? { draftActive: false, draftChargeFrac: 0, draftHit: false } : {}),
    },
    rawSnapshot,
    aiTelem,
  };
}

function finalizeCarRecord(car, { totalLaps = 2, hasRail = false } = {}) {
  let maxSpeed = 0;
  let speedSum = 0;
  for (let i = 0; i < car.packedFrames.length; i += 1) {
    const s = Number(car.packedFrames[i][11]) || 0;
    if (s > maxSpeed) maxSpeed = s;
    speedSum += s;
  }
  const avgSpeed = car.packedFrames.length > 0 ? speedSum / car.packedFrames.length : 0;
  const lastFrame = car.packedFrames.length > 0 ? car.packedFrames[car.packedFrames.length - 1] : null;
  const finalLap = lastFrame ? Number(lastFrame[22]) || 0 : 0;
  const finalLapProgress = lastFrame ? round4(Number(lastFrame[23]) || 0) : 0;
  const lapsCompleted = car.finished
    ? Math.max(1, Number(totalLaps) || 2)
    : hasRail
      ? Math.max(0, finalLap - 1)
      : Math.max(0, finalLap);
  const finishMs = car.finished ? car.finishTimeMs : null;
  const lapProg = car.finished ? 1 : finalLapProgress;
  const distM = round4(car.distanceMeters);
  const debugFrames = car.debugFrames.length > 0 ? car.debugFrames : null;
  return {
    carIndex: car.slot,
    slot: car.slot,
    label: car.label,
    team: car.team,
    kartId: car.kartId,
    driverId: car.driverId,
    color: CAR_PALETTE[car.slot % CAR_PALETTE.length],
    finished: car.finished,
    finishMs,
    finishTimeMs: finishMs,
    finalLap,
    lap: finalLap,
    lapsCompleted,
    finalLapProgress: lapProg,
    lapProgress: lapProg,
    totalDistance: distM,
    distanceMeters: distM,
    maxSpeedKmh: round4(maxSpeed),
    avgSpeedKmh: round4(avgSpeed),
    collisionCount: car.collisionCount,
    draftSteps: car.draftActiveSteps,
    frames: car.packedFrames,
    debugFrames,
    meta: {
      lapsCompleted,
      collisionCount: car.collisionCount,
      draftSteps: car.draftActiveSteps,
      ...(debugFrames ? { debugFrames } : {}),
    },
  };
}

function encodeReplayKsv(carsWithPublicFrames, track, replayId) {
  const playable = carsWithPublicFrames.filter((c) => c.publicFrames.length >= 2);
  if (playable.length === 0) return null;

  const trackTransform = track && track.transform ? { ...track.transform } : null;
  const ghostRecords = playable.map((c) =>
    buildGhostRecordFromFrames({
      trackId: track.trackId,
      kartId: c.kartId,
      driverId: c.driverId,
      physicsBackend: ARENA_ENGINE_IDS.PRIMARY,
      frames: c.publicFrames,
      masks: c.masks,
      stepDtMs: ARENA_PHYSICS_STEP_DT_MS,
      riderName: c.label,
      trackTransform,
      standingStart: Boolean(track && track.fromByoaPack),
    })
  );

  return exportRaceToKsv(ghostRecords, {
    trackId: track.trackId,
    trackTransform,
    title: `ReKart Arena ${replayId}`,
    description: `mode=${playable.length > 1 ? "multi" : "tt"}`,
    playerNames: playable.map((c) => c.label),
  });
}

// ---------------------------------------------------------------------------
// Public Recorder API (`tt`, `battle`, `ghost`)
// ---------------------------------------------------------------------------

/**
 * Record a deterministic 8 ms (125 Hz) physics replay (with per-submission decision stride) across `"tt"` (1 car), `"battle"` (2..8 cars
 * with collision & slipstream), or `"ghost"` (2..8 independent cars merged onto one
 * synchronized timeline). Writes `<outDir>/<replayId>.replay.json` + `.ksv` atomically
 * when `outDir` is provided.
 */
export async function recordReplay({
  mode = "tt",
  entries = [],
  track = null,
  trackId = null,
  kartId = null,
  packDir = null,
  maxSteps = null,
  maxDurationMs = null,
  postFinishCoastMs = ARENA_POST_FINISH_COAST_MS,
  outDir = null,
  replayId = null,
  ksvxEncoding = "kxb1",
  nativeCoordinates = true,
} = {}) {
  const cleanMode = String(mode || "tt").trim().toLowerCase();
  if (!VALID_MODES.has(cleanMode)) {
    throw new Error(`Unsupported replay mode "${mode}" (expected tt, battle, or ghost)`);
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("recordReplay requires at least 1 entry");
  }
  if (cleanMode === "tt" && entries.length !== 1) {
    throw new Error(`tt mode requires exactly 1 entry (got ${entries.length}); use battle or ghost for multi-car`);
  }
  if ((cleanMode === "battle" || cleanMode === "ghost") && (entries.length < 2 || entries.length > MAX_CARS)) {
    throw new Error(`${cleanMode} mode requires 2..${MAX_CARS} entries (got ${entries.length})`);
  }

  const parsedMaxSteps =
    maxSteps !== undefined && maxSteps !== null && maxSteps !== "" ? Number(maxSteps) : NaN;
  const parsedMaxDurationMs =
    maxDurationMs !== undefined && maxDurationMs !== null && maxDurationMs !== ""
      ? Number(maxDurationMs)
      : NaN;
  const rawSteps =
    Number.isFinite(parsedMaxSteps) && parsedMaxSteps > 0
      ? Math.trunc(parsedMaxSteps)
      : Number.isFinite(parsedMaxDurationMs) && parsedMaxDurationMs > 0
        ? arenaDurationMsToSteps(parsedMaxDurationMs, ARENA_PHYSICS_STEP_DT_MS)
        : DEFAULT_REPLAY_MAX_STEPS;
  const stepsLimit = Math.max(1, Math.min(HARD_REPLAY_MAX_STEPS, rawSteps));
  const rawTrack = track || loadTrackBundleForReplay({ packDir, trackId, nativeCoordinates });
  const activeTrack = {
    ...rawTrack,
    trackId: String(rawTrack.trackId || rawTrack.id || trackId || "arena_floor"),
  };
  const resolvedReplayId = replayId ? sanitizeSlug(replayId, "replay") : generateReplayId(activeTrack.trackId, cleanMode);
  if (!isValidReplayId(resolvedReplayId)) {
    throw new Error(`Invalid replayId: "${resolvedReplayId}"`);
  }

  const normalizedSpecs = entries.map((e, i) => normalizeEntrySpec(e, i, kartId));
  const controllers = [];
  const carStates = [];
  let collisionEvents = 0;
  let totalDraftSteps = 0;
  let engineSha256 = "";

  try {
    for (let i = 0; i < normalizedSpecs.length; i += 1) {
      const ctrl = await loadSubmissionController(normalizedSpecs[i], activeTrack.staticGeometry, packDir);
      controllers.push(ctrl);
    }

    if (cleanMode === "ghost") {
      // Independent zero-collision rollouts merged onto one synchronized timeline
      for (let i = 0; i < controllers.length; i += 1) {
        const ctrl = controllers[i];
        const loadedKart = loadKartSpecForReplay({ packDir, kartId: ctrl.kartId });
        const inst = await createReplayCarInstance({
          track: activeTrack,
          kartId: loadedKart.kartId,
          kartSpec: loadedKart.spec,
          dualBoostAuto: typeof ctrl.dualBoostAuto === "boolean" ? ctrl.dualBoostAuto : null,
          slotIndex: 0,
          customStartPose: normalizedSpecs[i].startPose || null,
          fallbackGridPose: null,
          enableGridSlot: false,
          enableMpDraft: false,
        });
        if (!engineSha256) engineSha256 = inst.engineSha256;

        const car = {
          slot: i,
          label: ctrl.label,
          team: ctrl.team,
          kartId: loadedKart.kartId,
          driverId: ctrl.driverId,
          currentFrame: inst.initialFrame,
          publicFrames: [inst.initialFrame],
          masks: [0],
          packedFrames: [packFrameTuple(inst.initialFrame, 0, inst.rawSnapshot, inst.aiTelem)],
          debugFrames: [],
          distanceMeters: 0,
          lastPos: inst.initialFrame.position.slice(),
          finished: false,
          finishTimeMs: null,
          collisionCount: 0,
          draftActiveSteps: 0,
        };

        const decisionStepDtMs = normalizeArenaModelStepDtMs(
          ctrl.decisionStepDtMs,
          ARENA_DEFAULT_DECISION_STEP_DT_MS
        );
        const decisionStride = computeArenaDecisionStride(decisionStepDtMs, ARENA_PHYSICS_STEP_DT_MS);
        let lastMask = 0;

        try {
          for (let stepIdx = 0; stepIdx < stepsLimit; stepIdx += 1) {
            if (car.finished) break;
            let debugPrimitives = null;
            if (stepIdx % decisionStride === 0) {
              const stepRes = await ctrl.step(
                { ...car.currentFrame, stepDtMs: decisionStepDtMs },
                inst.queries,
                []
              );
              lastMask = stepRes.mask & ARENA_CONTROL_BITS.MASK;
              debugPrimitives = stepRes.debugPrimitives;
            }
            const mask = lastMask;
            const nextFrame = inst.engine.step(ARENA_PHYSICS_STEP_DT_MS, mask);
            const simTimeMs = (stepIdx + 1) * ARENA_PHYSICS_STEP_DT_MS;
            const stamped = { ...nextFrame, timeMs: simTimeMs };
            const dx = stamped.position[0] - car.lastPos[0];
            const dy = stamped.position[1] - car.lastPos[1];
            const dz = stamped.position[2] - car.lastPos[2];
            car.distanceMeters += Math.hypot(dx, dy, dz);
            car.lastPos = stamped.position.slice();
            car.currentFrame = stamped;
            car.publicFrames.push(stamped);
            car.masks.push(mask);
            const snap = inst.backend && typeof inst.backend.snapshot === "function" ? inst.backend.snapshot() : null;
            const telem = inst.backend && typeof inst.backend.aiTelemetry === "function" ? inst.backend.aiTelemetry() : null;
            car.packedFrames.push(packFrameTuple(stamped, mask, snap, telem));
            if (debugPrimitives !== null) {
              car.debugFrames.push({ tMs: simTimeMs, step: stepIdx + 1, primitives: debugPrimitives });
            }
            if (checkCarFinished(stamped, car.distanceMeters, activeTrack)) {
              car.finished = true;
              car.finishTimeMs = simTimeMs;
            }
          }
          if (car.finished && Number(car.finishTimeMs) > 0 && Number(postFinishCoastMs) > 0) {
            const maxCoastMs = Math.max(0, Math.trunc(Number(postFinishCoastMs)));
            let coastSimMs = car.finishTimeMs;
            const coastLimitMs = car.finishTimeMs + maxCoastMs;
            while (coastSimMs < coastLimitMs) {
              const dt = Math.min(ARENA_PHYSICS_STEP_DT_MS, coastLimitMs - coastSimMs);
              if (dt <= 0) break;
              const coastFrame = inst.engine.step(dt, 0);
              coastSimMs += dt;
              const coastStamped = { ...coastFrame, timeMs: coastSimMs };
              const snap = inst.backend && typeof inst.backend.snapshot === "function" ? inst.backend.snapshot() : null;
              const telem = inst.backend && typeof inst.backend.aiTelemetry === "function" ? inst.backend.aiTelemetry() : null;
              const packed = packFrameTuple(coastStamped, 0, snap, telem);
              car.packedFrames.push(packed);
              if (Math.abs(Number(packed[11]) || 0) < ARENA_POST_FINISH_STOP_SPEED_KMH) {
                break;
              }
            }
          }
        } finally {
          try {
            inst.engine.dispose();
          } catch {
            // ignore teardown error
          }
        }
        carStates.push(car);
      }
    } else {
      // `"tt"` (1 car) or `"battle"` (2..8 cars simultaneous with single-source Arena Battle physics)
      const isBattle = cleanMode === "battle";
      const gridPoses = isBattle ? generateBattleStartGrid(activeTrack.startPose, controllers.length) : [activeTrack.startPose];

      for (let i = 0; i < controllers.length; i += 1) {
        const ctrl = controllers[i];
        const slotIndex = isBattle ? normalizedSpecs[i].slot : 0;
        const loadedKart = loadKartSpecForReplay({ packDir, kartId: ctrl.kartId });
        const inst = await createReplayCarInstance({
          track: activeTrack,
          kartId: loadedKart.kartId,
          kartSpec: loadedKart.spec,
          dualBoostAuto: typeof ctrl.dualBoostAuto === "boolean" ? ctrl.dualBoostAuto : null,
          slotIndex,
          customStartPose: normalizedSpecs[i].startPose || null,
          fallbackGridPose: gridPoses[i],
          enableGridSlot: isBattle,
          enableMpDraft: isBattle,
        });
        if (!engineSha256) engineSha256 = inst.engineSha256;

        const decisionStepDtMs = normalizeArenaModelStepDtMs(
          ctrl.decisionStepDtMs,
          ARENA_DEFAULT_DECISION_STEP_DT_MS
        );
        const decisionStride = computeArenaDecisionStride(decisionStepDtMs, ARENA_PHYSICS_STEP_DT_MS);

        carStates.push({
          slot: slotIndex,
          slotIndex,
          label: ctrl.label,
          team: ctrl.team,
          kartId: loadedKart.kartId,
          driverId: ctrl.driverId,
          decisionStepDtMs,
          decisionStride,
          windowDraftHit: false,
          lastMask: 0,
          controller: ctrl,
          engine: inst.engine,
          backend: inst.backend,
          mp: inst.mp,
          kartMeta: inst.kartMeta,
          draftState: inst.draftState,
          queries: inst.queries,
          rawSnapshot: inst.rawSnapshot,
          overlapLatches: new Uint32Array(MAX_CARS),
          frameHitIntensity: 0,
          collisionCount: 0,
          draftActiveSteps: 0,
          draftChargingSteps: 0,
          disqualified: false,
          currentFrame: inst.initialFrame,
          publicFrames: [inst.initialFrame],
          masks: [0],
          packedFrames: [packFrameTuple(inst.initialFrame, 0, inst.rawSnapshot, inst.aiTelem)],
          debugFrames: [],
          distanceMeters: 0,
          lastPos: inst.initialFrame.position.slice(),
          finished: false,
          finishTimeMs: null,
        });
      }

      const primaryMp = carStates.find((c) => c.mp)?.mp || null;
      const enableMpPhysics = Boolean(isBattle && primaryMp && carStates.length > 1);
      const draftClock = createDraftClock();
      let firstFinishTimeMs = null;
      let raceoverDeadlineMs = null;

      for (let stepIdx = 0; stepIdx < stepsLimit; stepIdx += 1) {
        const activeCars = carStates.filter((c) => !c.finished && !c.disqualified);
        if (activeCars.length === 0) break;

        const publicRoster = carStates.map((c) => ({
          slotIndex: c.slot,
          position: c.currentFrame.position,
          orientation: c.currentFrame.orientation,
          velocity: c.currentFrame.velocity,
          speedKmh: c.currentFrame.speedKmh,
          lap: c.currentFrame.lap,
          lapProgress: c.currentFrame.lapProgress,
          finished: c.finished,
          halfExtents:
            c.kartMeta && Array.isArray(c.kartMeta.halfExtents)
              ? c.kartMeta.halfExtents.slice(0, 3)
              : [0.754264, 1.095991, 0.7],
        }));

        // Step controllers (at each car's own decisionStride) and advance unified 8 ms physics
        const simTimeMs = (stepIdx + 1) * ARENA_PHYSICS_STEP_DT_MS;
        const steppedThisTick = [];
        const preCollideSpeedBySlot = enableMpPhysics ? new Map() : null;
        for (let k = 0; k < activeCars.length; k += 1) {
          const c = activeCars[k];
          let debugPrimitives = null;
          if (stepIdx % c.decisionStride === 0) {
            const opponents = isBattle ? publicRoster.filter((p) => p.slotIndex !== c.slot) : [];
            const sub = (c.controller && c.controller.subscribe) || {};
            const dynamicWorld =
              typeof c.engine.getDynamicWorld === "function"
                ? c.engine.getDynamicWorld({
                    includeObstacleTriangles: Boolean(sub.dynamicObstacleTriangles),
                    includeMovableSurfaces: sub.movableSurfaces !== false,
                    includeEventZones: sub.eventZones !== false,
                    opponents,
                  })
                : null;
            if (c.queries && typeof c.queries.setDynamicWorld === "function") {
              c.queries.setDynamicWorld(dynamicWorld);
            }
            const modelFrame = {
              ...c.currentFrame,
              stepDtMs: c.decisionStepDtMs,
              ...(enableMpPhysics
                ? { draftHit: Boolean(c.currentFrame.draftHit || c.windowDraftHit) }
                : {}),
            };
            c.windowDraftHit = false;
            const stepRes = await c.controller.step(
              modelFrame,
              c.queries,
              opponents,
              dynamicWorld
            );
            c.lastMask = stepRes.mask & ARENA_CONTROL_BITS.MASK;
            debugPrimitives = stepRes.debugPrimitives;
          }
          const mask = c.lastMask;
          const nextFrame = c.engine.step(ARENA_PHYSICS_STEP_DT_MS, mask);
          const stamped = {
            ...nextFrame,
            timeMs: simTimeMs,
            ...(enableMpPhysics ? { draftActive: false, draftChargeFrac: 0, draftHit: false } : {}),
          };
          const dx = stamped.position[0] - c.lastPos[0];
          const dy = stamped.position[1] - c.lastPos[1];
          const dz = stamped.position[2] - c.lastPos[2];
          c.distanceMeters += Math.hypot(dx, dy, dz);
          c.lastPos = stamped.position.slice();
          c.currentFrame = stamped;
          c.publicFrames.push(stamped);
          c.masks.push(mask);
          c.rawSnapshot = c.backend && typeof c.backend.snapshot === "function" ? c.backend.snapshot() : null;
          if (preCollideSpeedBySlot) {
            preCollideSpeedBySlot.set(
              c.slot,
              resolvePreCollisionSpeedKmh(c.backend, c.rawSnapshot)
            );
          }
          const telem = c.backend && typeof c.backend.aiTelemetry === "function" ? c.backend.aiTelemetry() : null;
          c.packedFrames.push(packFrameTuple(stamped, mask, c.rawSnapshot, telem));
          if (debugPrimitives !== null) {
            c.debugFrames.push({ tMs: simTimeMs, step: stepIdx + 1, primitives: debugPrimitives });
          }
          if (checkCarFinished(stamped, c.distanceMeters, activeTrack)) {
            c.finished = true;
            c.finishTimeMs = simTimeMs;
            if (isBattle && firstFinishTimeMs === null) {
              firstFinishTimeMs = simTimeMs;
              raceoverDeadlineMs = firstFinishTimeMs + BATTLE_FINISH_COUNTDOWN_MS;
            }
          }
          steppedThisTick.push(c);
        }

        // Single-source Arena Battle multiplayer post-step pipeline (`H7` parity with `runBattleMatch`)
        if (enableMpPhysics && steppedThisTick.length > 0) {
          const tickRes = stepArenaBattleMultiplayerTick({
            primaryMp,
            carStates,
            preCollideSpeedBySlot,
            stepDtMs: ARENA_PHYSICS_STEP_DT_MS,
            draftClock,
            onCarFrameUpdated: (c) => {
              const lastIdx = c.packedFrames.length - 1;
              const lastMask = c.masks[c.masks.length - 1] || 0;
              const telem = c.backend && typeof c.backend.aiTelemetry === "function" ? c.backend.aiTelemetry() : null;
              c.packedFrames[lastIdx] = packFrameTuple(c.currentFrame, lastMask, c.rawSnapshot, telem);
            },
          });
          collisionEvents += tickRes.collisionEvents;
          totalDraftSteps += tickRes.draftSteps;
          for (const c of steppedThisTick) {
            if (c.currentFrame && c.currentFrame.draftHit) {
              c.windowDraftHit = true;
            }
          }
        }

        // Official 10s `raceover` finish countdown gate after first finisher
        if (isBattle && raceoverDeadlineMs !== null && simTimeMs >= raceoverDeadlineMs) {
          break;
        }
      }
      if (Number(postFinishCoastMs) > 0) {
        const maxCoastMs = Math.max(0, Math.trunc(Number(postFinishCoastMs)));
        for (const c of carStates) {
          if (!c.finished || c.disqualified || !(Number(c.finishTimeMs) > 0)) continue;
          let coastSimMs = c.finishTimeMs;
          const coastLimitMs = c.finishTimeMs + maxCoastMs;
          while (coastSimMs < coastLimitMs) {
            const dt = Math.min(ARENA_PHYSICS_STEP_DT_MS, coastLimitMs - coastSimMs);
            if (dt <= 0) break;
            const coastFrame = c.engine.step(dt, 0);
            coastSimMs += dt;
            const coastStamped = {
              ...coastFrame,
              timeMs: coastSimMs,
              ...(enableMpPhysics ? { draftActive: false, draftChargeFrac: 0, draftHit: false } : {}),
            };
            const snap = c.backend && typeof c.backend.snapshot === "function" ? c.backend.snapshot() : null;
            const telem = c.backend && typeof c.backend.aiTelemetry === "function" ? c.backend.aiTelemetry() : null;
            const packed = packFrameTuple(coastStamped, 0, snap, telem);
            c.packedFrames.push(packed);
            if (Math.abs(Number(packed[11]) || 0) < ARENA_POST_FINISH_STOP_SPEED_KMH) {
              break;
            }
          }
        }
      }
    }

    const encodedKsv = encodeReplayKsv(carStates, activeTrack, resolvedReplayId);
    const ksvBytes = encodedKsv ? Buffer.from(encodedKsv.bytes) : null;

    let durationMs = 0;
    const totalLaps = Number(activeTrack.laps) || 2;
    const hasRail = Boolean(activeTrack.railBlobBytes);
    const finalizedCars = carStates.map((c) => {
      const lastT = c.packedFrames.length > 0 ? c.packedFrames[c.packedFrames.length - 1][0] : 0;
      if (lastT > durationMs) durationMs = lastT;
      return finalizeCarRecord(c, { totalLaps, hasRail });
    });

    const replay = {
      schema: REPLAY_SCHEMA,
      replayId: resolvedReplayId,
      mode: cleanMode,
      source: "recorded",
      createdAt: new Date().toISOString(),
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256,
      trackId: activeTrack.trackId,
      laps: Number(activeTrack.laps) || 2,
      timingMode: "fixed",
      stepDtMs: ARENA_PHYSICS_STEP_DT_MS,
      sampleRateHz: Number((1000 / ARENA_PHYSICS_STEP_DT_MS).toFixed(4)),
      durationMs,
      coordinateSpace: hasNonIdentityTrackTransform(activeTrack.transform) ? "web-track" : "raw-ksv",
      coordinateFrame: hasNonIdentityTrackTransform(activeTrack.transform) && activeTrack.transform.mirrorX ? "web-mirrored" : "native",
      transform: activeTrack.transform ? { ...activeTrack.transform } : null,
      frameFields: [...REPLAY_FRAME_FIELDS],
      cars: finalizedCars,
      meta: {
        standingStart: Boolean(activeTrack && activeTrack.fromByoaPack),
        ksvxFile: `${resolvedReplayId}.ksvx`,
        ksvFile: ksvBytes ? `${resolvedReplayId}.ksv` : null,
        ksvBytes: ksvBytes ? ksvBytes.byteLength : 0,
        collisionEvents,
        draftSteps: totalDraftSteps,
      },
    };

    let ksvxPath = null;
    let ksvPath = null;
    if (outDir) {
      const resolvedOut = path.resolve(outDir);
      fs.mkdirSync(resolvedOut, { recursive: true });
      ksvxPath = resolveContainedFile(resolvedOut, `${resolvedReplayId}.ksvx`);
      atomicWriteKsvx(ksvxPath, replay, { encoding: ksvxEncoding });
      if (ksvBytes) {
        ksvPath = resolveContainedFile(resolvedOut, `${resolvedReplayId}.ksv`);
        atomicWriteFile(ksvPath, ksvBytes);
      }
    }

    return {
      ok: true,
      replayId: resolvedReplayId,
      replay,
      ksvBytes,
      ksvxPath,
      jsonPath: ksvxPath,
      ksvPath,
    };
  } finally {
    for (const c of carStates) {
      if (c && c.engine && typeof c.engine.dispose === "function") {
        try {
          c.engine.dispose();
        } catch {
          // ignore
        }
      }
    }
    for (const ctrl of controllers) {
      if (ctrl && typeof ctrl.dispose === "function") {
        try {
          ctrl.dispose();
        } catch {
          // ignore
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// `.ksv` Importer -> `rekart-arena-replay/v1`
// ---------------------------------------------------------------------------

function decodeStatusStreamBase64(b64) {
  if (typeof b64 !== "string" || !b64) return null;
  const buf = Buffer.from(b64, "base64");
  const count = Math.floor(buf.byteLength / 2);
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readUInt16LE(i * 2);
  }
  return out;
}

function reconstructMaskFromGhostFrame(frame, rawStatus = 0) {
  const f = Number(frame.flags) >>> 0;
  let mask = 0;
  if ((f & GHOST_FLAGS.inputThrottle) || (Number(frame.speed) || 0) > 1.0) {
    mask |= ARENA_CONTROL_BITS.UP;
  }
  if (f & GHOST_FLAGS.inputReverse) mask |= ARENA_CONTROL_BITS.DOWN;
  if ((f & GHOST_FLAGS.inputLeft) || Number(frame.steerAngle) < -0.08) {
    mask |= ARENA_CONTROL_BITS.LEFT;
  }
  if ((f & GHOST_FLAGS.inputRight) || Number(frame.steerAngle) > 0.08) {
    mask |= ARENA_CONTROL_BITS.RIGHT;
  }
  if (f & (GHOST_FLAGS.driftInput | GHOST_FLAGS.driftSlip | GHOST_FLAGS.driftTrigger)) {
    mask |= ARENA_CONTROL_BITS.SHIFT;
  }
  if (f & (GHOST_FLAGS.inputBoost | GHOST_FLAGS.boostActive)) {
    mask |= ARENA_CONTROL_BITS.CTRL;
  }
  if ((rawStatus & 0x0700) === 0 && (rawStatus & 0x8000) !== 0) {
    mask |= ARENA_CONTROL_BITS.EXCEED_X;
  }
  return mask & ARENA_CONTROL_BITS.MASK;
}

/**
 * Decode any valid single-car or multi-car `.ksv` binary into the unified
 * `rekart-arena-replay/v1` JSON structure. Optionally transforms raw KSV poses
 * into Web world coordinates when `packDir` contains `tracks.json` for the track.
 */
export function importKsvToReplay({
  ksvBytes,
  fileName = "imported.ksv",
  packDir = null,
  outDir = null,
  replayId = null,
  ksvxEncoding = "kxb1",
  nativeCoordinates = true,
} = {}) {
  const u8 = toUint8Array(ksvBytes);
  const parsed = parseKsvFile(u8);
  const trackId = String(parsed.trackId || "unknown_track").trim() || "unknown_track";
  const trackTransform = nativeCoordinates ? null : resolvePackTrackTransform(packDir, trackId);

  const { tapes } = ksvToGhostTapes(parsed, {
    fileName,
    trackTransform,
    trimCountdown: true,
  });

  const mode = tapes.length > 1 ? "battle" : "tt";
  const baseName = path.basename(String(fileName || "imported.ksv"), path.extname(String(fileName || "")));
  const resolvedReplayId = replayId
    ? sanitizeSlug(replayId, "ksv-import")
    : generateReplayId(baseName || trackId, "ksv");
  if (!isValidReplayId(resolvedReplayId)) {
    throw new Error(`Invalid replayId: "${resolvedReplayId}"`);
  }

  let durationMs = 0;
  const cars = tapes.map((tape, idx) => {
    const count = frameCount(tape.frameBuffer);
    const ksvMeta = tape.ksvMeta || {};
    const statusStream = decodeStatusStreamBase64(ksvMeta.statusStreamBase64);
    const frames = new Array(count);
    let maxSpeedKmh = 0;
    let speedSum = 0;
    let distanceMeters = 0;
    let prevPos = null;

    for (let i = 0; i < count; i += 1) {
      const f = readFrame(tape.frameBuffer, i);
      const rawStatus = statusStream && i < statusStream.length ? statusStream[i] : 0;
      const q = quatNormalizeWxyz(f.orientation);
      const speedKmh = round4((Number(f.speed) || 0) * 3.6);
      if (speedKmh > maxSpeedKmh) maxSpeedKmh = speedKmh;
      speedSum += speedKmh;
      if (prevPos) {
        distanceMeters += Math.hypot(
          f.position[0] - prevPos[0],
          f.position[1] - prevPos[1],
          f.position[2] - prevPos[2]
        );
      }
      prevPos = f.position;

      const flags = Number(f.flags) >>> 0;
      const boostActive = (flags & (GHOST_FLAGS.boostActive | GHOST_FLAGS.padBoost)) !== 0 ? 1 : 0;
      const miniBoostReady = (flags & GHOST_FLAGS.instantBoostActive) !== 0 ? 1 : 0;
      const dualBoostReady = (flags & GHOST_FLAGS.dualBurst) !== 0 ? 1 : 0;
      const exceedActive = (rawStatus & 0x0700) === 0 && (rawStatus & 0x8000) !== 0 ? 1 : 0;
      const drifting = (flags & (GHOST_FLAGS.driftSlip | GHOST_FLAGS.driftInput)) !== 0 ? 1 : 0;
      const grounded = (flags & GHOST_FLAGS.grounded) !== 0 ? 1 : 0;
      const mask = reconstructMaskFromGhostFrame(f, rawStatus);

      frames[i] = [
        Math.round(Number(f.tMs) || 0),
        round4(f.position[0]),
        round4(f.position[1]),
        round4(f.position[2]),
        q[0],
        q[1],
        q[2],
        q[3],
        round4(f.velocity[0]),
        round4(f.velocity[1]),
        round4(f.velocity[2]),
        speedKmh,
        mask,
        0,
        0,
        boostActive,
        miniBoostReady,
        dualBoostReady,
        0,
        exceedActive,
        drifting,
        grounded,
        0,
        0,
      ];
    }

    const lastT = count > 0 ? frames[count - 1][0] : 0;
    if (lastT > durationMs) durationMs = lastT;
    const finishTimeMs =
      tapes.length === 1 && Number(parsed.bestTimeMs) > 0 ? Number(parsed.bestTimeMs) : lastT;

    const label =
      (typeof ksvMeta.riderName === "string" && ksvMeta.riderName.trim()) ||
      tape.label ||
      `Racer #${idx + 1}`;

    return {
      carIndex: idx,
      slot: idx,
      label,
      team: (typeof ksvMeta.club === "string" && ksvMeta.club.trim()) || label,
      kartId: tape.kartId || "demo_kart",
      driverId: tape.driverId || "demo_driver",
      color: CAR_PALETTE[idx % CAR_PALETTE.length],
      finished: finishTimeMs > 0,
      finishMs: finishTimeMs > 0 ? finishTimeMs : null,
      finishTimeMs: finishTimeMs > 0 ? finishTimeMs : null,
      totalDistance: round4(distanceMeters),
      distanceMeters: round4(distanceMeters),
      maxSpeedKmh: round4(maxSpeedKmh),
      avgSpeedKmh: count > 0 ? round4(speedSum / count) : 0,
      collisionCount: 0,
      draftSteps: 0,
      frames,
      debugFrames: null,
    };
  });

  const replay = {
    schema: REPLAY_SCHEMA,
    replayId: resolvedReplayId,
    mode,
    source: "ksv",
    createdAt: new Date().toISOString(),
    engineId: "ksv-import",
    engineSha256: "",
    trackId,
    laps: 1,
    timingMode: "fixed",
    stepDtMs: 100,
    sampleRateHz: 10,
    durationMs,
    coordinateSpace: hasNonIdentityTrackTransform(trackTransform) ? "web-track" : "raw-ksv",
    coordinateFrame: hasNonIdentityTrackTransform(trackTransform) && trackTransform.mirrorX ? "web-mirrored" : "native",
    transform: trackTransform ? { ...trackTransform } : null,
    frameFields: [...REPLAY_FRAME_FIELDS],
    cars,
    meta: {
      fileName: path.basename(String(fileName || "imported.ksv")),
      ksvxFile: `${resolvedReplayId}.ksvx`,
      ksvFile: `${resolvedReplayId}.ksv`,
      ksvBytes: u8.byteLength,
      ksvVersion: parsed.version,
      title: parsed.title || "",
      bestTimeMs: Number(parsed.bestTimeMs) || 0,
    },
  };

  let ksvxPath = null;
  let ksvPath = null;
  const ksvBuffer = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
  if (outDir) {
    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    ksvxPath = resolveContainedFile(resolvedOut, `${resolvedReplayId}.ksvx`);
    atomicWriteKsvx(ksvxPath, replay, { encoding: ksvxEncoding });
    ksvPath = resolveContainedFile(resolvedOut, `${resolvedReplayId}.ksv`);
    atomicWriteFile(ksvPath, ksvBuffer);
  }

  return {
    ok: true,
    replayId: resolvedReplayId,
    replay,
    ksvBytes: ksvBuffer,
    ksvxPath,
    jsonPath: ksvxPath,
    ksvPath,
  };
}

/**
 * Validate and import an open `.ksvx` (or legacy `.replay.json` / `rekart-arena-replay/v1`)
 * UTF-8 JSON replay file into the Replay Studio library.
 */
export function importKsvxToReplay({
  ksvxText,
  ksvxBytes = null,
  fileName = "imported.ksvx",
  packDir = null,
  outDir = null,
  replayId = null,
  ksvxEncoding = "kxb1",
  nativeCoordinates = true,
} = {}) {
  const payload = ksvxBytes !== null && ksvxBytes !== undefined ? ksvxBytes : ksvxText;
  let parsed;
  if (Buffer.isBuffer(payload) || payload instanceof Uint8Array || payload instanceof ArrayBuffer) {
    parsed = parseKsvxBytes(payload);
  } else if (typeof payload === "string") {
    parsed = parseKsvxText(payload);
  } else if (payload && typeof payload === "object") {
    parsed = parseKsvxText(JSON.stringify(payload));
  } else {
    parsed = parseKsvxText("");
  }
  if (!parsed.ok || !parsed.doc) {
    throw new Error(`Invalid .ksvx file: ${(parsed.errors || ["Malformed .ksvx"]).join("; ")}`);
  }

  const baseName = path.basename(
    String(fileName || "imported.ksvx")
      .replace(/\.replay\.json$/i, "")
      .replace(/\.ksvx$/i, "")
      .replace(/\.json$/i, "")
  );
  const candidateId = replayId
    ? sanitizeSlug(replayId, "ksvx-import")
    : generateReplayId(baseName || parsed.doc.replayId || parsed.doc.trackId || "ksvx", "ksvx");
  if (!isValidReplayId(candidateId)) {
    throw new Error(`Invalid replayId: "${candidateId}"`);
  }

  const resolvedCars = Array.isArray(parsed.doc.cars)
    ? parsed.doc.cars.map((car) => {
        if (!packDir) return car;
        const kId = typeof car.kartId === "string" ? car.kartId.trim() : "";
        if (kId === "demo_kart") return car;
        const isHashRef = kId.toLowerCase().startsWith("sha256:");
        const meta = parsed.doc.meta && typeof parsed.doc.meta === "object" ? parsed.doc.meta : {};
        const useMetaFallback = isHashRef || !kId;
        if (useMetaFallback && (isHashRef || meta.kartIdSha256 || meta.kartPhysicsSha256)) {
          const hit = resolveByoaKartSpec({
            packDir,
            kartId: kId || null,
            kartIdSha256: meta.kartIdSha256 || null,
            kartPhysicsSha256: meta.kartPhysicsSha256 || null,
          });
          if (hit && hit.kartId) {
            return { ...car, kartId: hit.kartId };
          }
        }
        return car;
      })
    : [];

  const normalized = {
    ...parsed.doc,
    schema: parsed.doc.schema || KSVX_SCHEMA,
    replayId: candidateId,
    cars: resolvedCars,
    meta: {
      ...(parsed.doc.meta || {}),
      importedFileName: path.basename(String(fileName || "imported.ksvx")),
      ksvxFile: `${candidateId}.ksvx`,
    },
  };

  let ksvxPath = null;
  if (outDir) {
    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    ksvxPath = resolveContainedFile(resolvedOut, `${candidateId}.ksvx`);
    atomicWriteKsvx(ksvxPath, normalized, { encoding: ksvxEncoding });
  }

  return {
    ok: true,
    replayId: candidateId,
    replay: normalized,
    ksvxPath,
    jsonPath: ksvxPath,
    warnings: parsed.warnings || [],
  };
}

// ---------------------------------------------------------------------------
// Replay Catalog Discovery & Safe Loader
// ---------------------------------------------------------------------------

function summarizeReplayDoc(doc, { replayId, hasKsv, runId = null }) {
  const cars = Array.isArray(doc.cars)
    ? doc.cars.map((c, i) => {
        const rawFin = c.finishMs !== undefined && c.finishMs !== null ? c.finishMs : c.finishTimeMs;
        const finishTimeMs =
          rawFin !== null && rawFin !== undefined && Number.isFinite(Number(rawFin))
            ? Number(rawFin)
            : null;
        return {
          slot: Number.isInteger(c.slot) ? c.slot : (Number.isInteger(c.carIndex) ? c.carIndex : i),
          label: String(c.label || `Car ${i + 1}`),
          kartId: String(c.kartId || "demo_kart"),
          finishTimeMs,
          finished: Boolean(c.finished),
          maxSpeedKmh: Number.isFinite(Number(c.maxSpeedKmh)) ? Number(c.maxSpeedKmh) : 0,
        };
      })
    : [];

  const summary = {
    replayId,
    schema: String(doc.schema || KSVX_SCHEMA),
    mode: String(doc.mode || (cars.length > 1 ? "battle" : "tt")),
    trackId: String(doc.trackId || "unknown_track"),
    createdAt: doc.createdAt || null,
    timingMode: doc.timingMode || (doc.stepDtMs === null ? "variable" : "fixed"),
    stepDtMs: doc.stepDtMs === null ? null : (Number.isFinite(Number(doc.stepDtMs)) ? Number(doc.stepDtMs) : ARENA_STEP_DT_MS),
    sampleRateHz:
      doc.sampleRateHz !== undefined && doc.sampleRateHz !== null && Number.isFinite(Number(doc.sampleRateHz))
        ? Number(doc.sampleRateHz)
        : doc.stepDtMs && Number(doc.stepDtMs) > 0
          ? Number((1000 / Number(doc.stepDtMs)).toFixed(4))
          : null,
    durationMs: Number(doc.durationMs) || 0,
    cars,
    hasKsv: Boolean(hasKsv),
    source: String(doc.source || "recorded"),
  };
  if (runId) summary.runId = runId;
  return summary;
}

function summarizeStandaloneKsvFile(ksvPath, { replayId, runId = null }) {
  try {
    const st = safeStat(ksvPath);
    const bytes = fs.readFileSync(ksvPath);
    const parsed = parseKsvFile(bytes);
    const racerCount = Array.isArray(parsed.racers) ? parsed.racers.length : 0;
    let durationMs = 0;
    const cars = (parsed.racers || []).map((r, i) => {
      const sts = Array.isArray(r.stamps) ? r.stamps : [];
      const lastT = sts.length > 0 ? sts[sts.length - 1].tMs : 0;
      if (lastT > durationMs) durationMs = lastT;
      return {
        slot: i,
        label: (r.player && r.player.name && r.player.name.trim()) || `Racer #${i + 1}`,
        kartId: "demo_kart",
        finishTimeMs: racerCount === 1 && parsed.bestTimeMs > 0 ? parsed.bestTimeMs : lastT || null,
        finished: lastT > 0,
        maxSpeedKmh: 0,
      };
    });
    const summary = {
      replayId,
      mode: racerCount > 1 ? "battle" : "tt",
      trackId: String(parsed.trackId || "unknown_track"),
      createdAt: st ? st.mtime.toISOString() : null,
      durationMs,
      cars,
      hasKsv: true,
      source: "ksv",
    };
    if (runId) summary.runId = runId;
    return summary;
  } catch {
    return null;
  }
}

function scanReplayDirectory(dirPath, { runId = null, seenIds }) {
  const summaries = [];
  if (!dirPath || !safeStat(dirPath)?.isDirectory()) return summaries;

  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return summaries;
  }

  const jsonByStem = new Map();
  const ksvByStem = new Map();

  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (ent.name.toLowerCase().endsWith(".ksvx")) {
      const stem = ent.name.slice(0, -5);
      if (isValidReplayId(stem)) jsonByStem.set(stem, path.join(dirPath, ent.name));
    } else if (ent.name.endsWith(".replay.json")) {
      const stem = ent.name.slice(0, -".replay.json".length);
      if (isValidReplayId(stem) && !jsonByStem.has(stem)) {
        jsonByStem.set(stem, path.join(dirPath, ent.name));
      }
    } else if (ent.name.toLowerCase().endsWith(".ksv")) {
      const stem = ent.name.slice(0, -4);
      if (isValidReplayId(stem)) ksvByStem.set(stem, path.join(dirPath, ent.name));
    }
  }

  const makePublicId = (stem) => {
    if (!runId) return stem;
    if (stem.startsWith(`${runId}--`)) return stem;
    const combined = `${runId}--${stem}`;
    return isValidReplayId(combined) ? combined : stem;
  };

  for (const [stem, jsonPath] of jsonByStem.entries()) {
    const publicId = makePublicId(stem);
    if (seenIds.has(publicId)) continue;
    const doc = readJsonIfExists(jsonPath);
    if (!doc || typeof doc !== "object") continue;
    seenIds.add(publicId);
    summaries.push(
      summarizeReplayDoc(doc, {
        replayId: publicId,
        hasKsv: ksvByStem.has(stem),
        runId,
      })
    );
  }

  for (const [stem, ksvPath] of ksvByStem.entries()) {
    if (jsonByStem.has(stem)) continue;
    const publicId = makePublicId(stem);
    if (seenIds.has(publicId)) continue;
    const sum = summarizeStandaloneKsvFile(ksvPath, { replayId: publicId, runId });
    if (sum) {
      seenIds.add(publicId);
      summaries.push(sum);
    }
  }

  return summaries;
}

/**
 * Discover all `.replay.json` and standalone `.ksv` replays across `<replaysDir>/`
 * and `<runsDir>/<runId>/replays/`, sorted newest first.
 */
export function listReplays({ replaysDir = null, runsDir = null } = {}) {
  const seenIds = new Set();
  const results = [];

  if (replaysDir) {
    results.push(...scanReplayDirectory(path.resolve(replaysDir), { runId: null, seenIds }));
  }

  if (runsDir) {
    const resolvedRuns = path.resolve(runsDir);
    if (safeStat(resolvedRuns)?.isDirectory()) {
      let runDirs;
      try {
        runDirs = fs.readdirSync(resolvedRuns, { withFileTypes: true });
      } catch {
        runDirs = [];
      }
      for (const ent of runDirs) {
        if (!ent.isDirectory() || !VALID_RUN_ID_RX.test(ent.name)) continue;
        const subReplays = path.join(resolvedRuns, ent.name, "replays");
        results.push(...scanReplayDirectory(subReplays, { runId: ent.name, seenIds }));
      }
    }
  }

  results.sort((a, b) => {
    const ta = Date.parse(a.createdAt || "") || 0;
    const tb = Date.parse(b.createdAt || "") || 0;
    if (tb !== ta) return tb - ta;
    return String(b.replayId).localeCompare(String(a.replayId));
  });
  return results;
}

function locateReplayFiles({ replayId, replaysDir = null, runsDir = null }) {
  if (!isValidReplayId(replayId)) return null;

  const checkDir = (dirPath, stem, runId = null) => {
    if (!dirPath || !isValidReplayId(stem)) return null;
    const resolvedDir = path.resolve(dirPath);
    if (!safeStat(resolvedDir)?.isDirectory()) return null;
    const ksvxPath = resolveContainedFile(resolvedDir, `${stem}.ksvx`);
    const legacyJsonPath = resolveContainedFile(resolvedDir, `${stem}.replay.json`);
    const ksvPath = resolveContainedFile(resolvedDir, `${stem}.ksv`);
    const hasKsvx = Boolean(safeStat(ksvxPath)?.isFile());
    const hasLegacyJson = Boolean(safeStat(legacyJsonPath)?.isFile());
    const hasKsv = Boolean(safeStat(ksvPath)?.isFile());
    if (!hasKsvx && !hasLegacyJson && !hasKsv) return null;
    return {
      replayId,
      runId,
      jsonPath: hasKsvx ? ksvxPath : hasLegacyJson ? legacyJsonPath : null,
      ksvPath: hasKsv ? ksvPath : null,
    };
  };

  if (replaysDir) {
    const direct = checkDir(replaysDir, replayId, null);
    if (direct) return direct;
  }

  if (runsDir) {
    const resolvedRuns = path.resolve(runsDir);
    if (safeStat(resolvedRuns)?.isDirectory()) {
      // Fast path: `<runId>--<stem>`
      const sepIdx = replayId.indexOf("--");
      if (sepIdx > 0) {
        const candidateRunId = replayId.slice(0, sepIdx);
        const candidateStem = replayId.slice(sepIdx + 2);
        if (VALID_RUN_ID_RX.test(candidateRunId) && isValidReplayId(candidateStem)) {
          const hit = checkDir(path.join(resolvedRuns, candidateRunId, "replays"), candidateStem, candidateRunId);
          if (hit) return hit;
        }
      }
      // Fallback scan across valid run directories
      let runDirs;
      try {
        runDirs = fs.readdirSync(resolvedRuns, { withFileTypes: true });
      } catch {
        runDirs = [];
      }
      for (const ent of runDirs) {
        if (!ent.isDirectory() || !VALID_RUN_ID_RX.test(ent.name)) continue;
        const hit = checkDir(path.join(resolvedRuns, ent.name, "replays"), replayId, ent.name);
        if (hit) return hit;
      }
    }
  }

  return null;
}

/**
 * Load a full `rekart-arena-replay/v1` JSON object by safe `replayId`
 * (auto-decoding standalone `.ksv` files on the fly). Returns `null` if not found or invalid ID.
 */
export function loadReplayById({ replayId, replaysDir = null, runsDir = null, packDir = null } = {}) {
  const loc = locateReplayFiles({ replayId, replaysDir, runsDir });
  if (!loc) return null;

  if (loc.jsonPath) {
    const doc = readJsonIfExists(loc.jsonPath);
    if (!doc) return null;
    return {
      ...doc,
      replayId: loc.replayId,
      ...(loc.runId ? { runId: loc.runId } : {}),
    };
  }

  if (loc.ksvPath) {
    try {
      const bytes = fs.readFileSync(loc.ksvPath);
      const imported = importKsvToReplay({
        ksvBytes: bytes,
        fileName: path.basename(loc.ksvPath),
        packDir,
        replayId: loc.replayId,
      });
      return {
        ...imported.replay,
        ...(loc.runId ? { runId: loc.runId } : {}),
      };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Load canonical `.ksvx` (`ksvx/v1.0` / `ksvx/v1.1`) bytes by safe `replayId`
 * (automatically normalizing legacy `.replay.json` or `.ksv` replays).
 * Defaults to compact lossless `KXB1` binary (`encoding = "kxb1"`); pass
 * `encoding = "json"` for UTF-8 JSON.
 */
export function loadReplayKsvxById({ replayId, replaysDir = null, runsDir = null, packDir = null, encoding = "kxb1" } = {}) {
  const doc = loadReplayById({ replayId, replaysDir, runsDir, packDir });
  if (!doc) return null;
  try {
    const fileName = `${replayId.replace(/[^A-Za-z0-9._-]/g, "_")}.ksvx`;
    const enc = String(encoding || "kxb1").trim().toLowerCase();
    if (enc === "json") {
      const text = serializeKsvxDoc(doc, { pretty: false });
      return {
        replayId,
        fileName,
        mimeType: `${KSVX_MIME_TYPE}; charset=utf-8`,
        bytes: Buffer.from(text, "utf8"),
      };
    }
    const bin = encodeKsvxBinary(doc);
    return {
      replayId,
      fileName,
      mimeType: KSVX_BIN_MIME_TYPE,
      bytes: Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength),
    };
  } catch {
    return null;
  }
}

/**
 * Load raw `.ksv` binary bytes by safe `replayId`. Returns `{ replayId, fileName, bytes }` or `null`.
 */
export function loadReplayKsvById({ replayId, replaysDir = null, runsDir = null } = {}) {
  const loc = locateReplayFiles({ replayId, replaysDir, runsDir });
  if (!loc || !loc.ksvPath) return null;
  try {
    return {
      replayId: loc.replayId,
      fileName: path.basename(loc.ksvPath),
      bytes: fs.readFileSync(loc.ksvPath),
    };
  } catch {
    return null;
  }
}
