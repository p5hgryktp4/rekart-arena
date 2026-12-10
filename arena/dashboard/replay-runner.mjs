/*
 * ReKart Arena — Unified Replay Recorder, `.ksv` Importer & Catalog Manager
 *
 * Supports:
 *   1. Recording 32 ms physics replays in 3 modes:
 *        - `"tt"`     : 1 car solo time-trial rollout with optional debug primitives
 *        - `"battle"` : 2..8 cars simultaneous race with native collision & slipstream
 *        - `"ghost"`  : 2..8 cars independent zero-collision runs merged onto one timeline
 *   2. Lossless `.ksv` export via `buildGhostRecordFromFrames` + `encodeGhostTapesToKsv`
 *      and `.ksv` import via `parseKsvFile` + `ksvToGhostTapes` (single & multi-car).
 *   3. Replay discovery & safe ID-validated loading across `<replaysDir>/` and
 *      `<runsDir>/<runId>/replays/` (supporting both `.replay.json` and standalone `.ksv`).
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
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
  createArenaEngine,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { legacySnapshotToCallerData } from "../../WebClient/public/engine/rekart-phys-backend.js";
import {
  computeStartGridPose,
  resetDraftState,
  rotMatrixFromSnapshot,
  stepDraftState,
  stepKartPairCollision,
} from "../../WebClient/public/engine/rekart-phys-multiplayer.js";
import {
  buildTrackRailBlob,
  buildTrackSidecar,
  trackSceneTransform,
} from "../../WebClient/public/engine/rekart-phys-track.js";
import {
  GHOST_FLAGS,
  frameCount,
  readFrame,
} from "../../WebClient/public/play/ghost-schema.js";
import {
  encodeGhostTapesToKsv,
  ksvToGhostTapes,
  parseKsvFile,
} from "../../WebClient/public/play/ksv-codec.js";
import { unzipSync } from "../../WebClient/public/vendor/fflate.js";

import {
  createSimpleOnnxRunner,
  parseOnnxModelProto,
} from "../cli/onnx-static-audit.mjs";
import { buildSyntheticArenaTrack } from "../cli/rekart-arena-verify.mjs";
import {
  buildGhostRecordFromFrames,
  generateBattleStartGrid,
  loadDefaultRekartPhysAssets,
} from "../judge/race-runner.mjs";

export const REPLAY_SCHEMA = "rekart-arena-replay/v1";

export const REPLAY_FRAME_FIELDS = Object.freeze([
  "tMs",
  "x",
  "y",
  "z",
  "qw",
  "qx",
  "qy",
  "qz",
  "vx",
  "vy",
  "vz",
  "speedKmh",
  "mask",
  "driftGauge",
  "nitroSlots",
  "boostActive",
  "miniBoostReady",
  "dualBoostReady",
  "exceedGauge",
  "exceedActive",
  "drifting",
  "grounded",
  "lap",
  "lapProgress",
]);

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

const BOOST_FLAG_DRAFT_BIT = 1 << 7;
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
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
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

function atomicWriteJson(filePath, obj) {
  atomicWriteFile(filePath, JSON.stringify(obj) + "\n", "utf8");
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
// Pack Track & Kart Loader (aligned with BYOA pack schema)
// ---------------------------------------------------------------------------

function rawPointToWorld(pt, transform) {
  const dx = Number(pt[0]) - transform.centerX;
  const wx = transform.mirrorX ? -dx : dx;
  const wy = Number(pt[1]) - transform.centerY;
  const wz = Number(pt[2]) - transform.groundZ;
  return [wx, wy, wz];
}

function extractRouteSectionsFromGraph(graphJson, transform) {
  if (!graphJson || !Array.isArray(graphJson.elements) || graphJson.elements.length === 0) {
    return [];
  }
  const elements = graphJson.elements;
  const gateCenterWorld = (el) => {
    if (!el || !el.gate) return null;
    const pts = [];
    if (Array.isArray(el.gate.triA)) pts.push(...el.gate.triA);
    if (Array.isArray(el.gate.triB)) pts.push(...el.gate.triB);
    if (pts.length === 0) return null;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (const p of pts) {
      sx += Number(p[0]) || 0;
      sy += Number(p[1]) || 0;
      sz += Number(p[2]) || 0;
    }
    return rawPointToWorld([sx / pts.length, sy / pts.length, sz / pts.length], transform);
  };

  const startIdx =
    Number.isInteger(graphJson.startElementId) &&
    graphJson.startElementId >= 0 &&
    graphJson.startElementId < elements.length
      ? graphJson.startElementId
      : 0;
  const visited = new Set();
  const points = [];
  const pushPoint = (pt) => {
    if (!pt) return;
    if (points.length > 0) {
      const prev = points[points.length - 1];
      if (Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) < 1e-3) return;
    }
    points.push(pt);
  };

  let cur = startIdx;
  while (Number.isInteger(cur) && cur >= 0 && cur < elements.length && !visited.has(cur)) {
    visited.add(cur);
    const el = elements[cur];
    if (el && Array.isArray(el.path) && el.path.length > 0) {
      for (const rawPt of el.path) {
        if (Array.isArray(rawPt) && rawPt.length >= 3) {
          pushPoint(rawPointToWorld(rawPt, transform));
        }
      }
    } else {
      pushPoint(gateCenterWorld(el));
    }
    if (el && Array.isArray(el.next) && el.next.length > 0 && Number.isInteger(el.next[0])) {
      cur = el.next[0];
    } else if (el && Number.isInteger(el.childIndex) && !Array.isArray(el.next)) {
      cur = el.childIndex;
    } else {
      cur = -1;
    }
  }

  if (points.length >= 2) {
    const first = points[0];
    const last = points[points.length - 1];
    const closeDist = Math.hypot(last[0] - first[0], last[1] - first[1], last[2] - first[2]);
    if (cur === startIdx || (closeDist > 0.5 && closeDist <= 25.0)) {
      points.push([...first]);
    }
  }
  if (points.length < 2) return [];
  return [
    {
      id: 0,
      points,
      next: [0],
      prev: [0],
      surfaceTag: "normal",
    },
  ];
}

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

function loadTrackBundleForReplay({ packDir = null, trackId = null } = {}) {
  if (packDir) {
    const resolvedPack = path.resolve(packDir);
    if (!safeStat(resolvedPack)?.isDirectory()) {
      throw new Error(`BYOA pack directory does not exist: ${resolvedPack}`);
    }
    const tracksDoc = readJsonIfExists(path.join(resolvedPack, "tracks.json"));
    if (tracksDoc && tracksDoc.tracks) {
      const selectedId = trackId || tracksDoc.default || Object.keys(tracksDoc.tracks)[0];
      const rawEntry = selectedId ? tracksDoc.tracks[selectedId] : null;
      if (trackId && !rawEntry) {
        throw new Error(`Track "${trackId}" not found in ${path.join(resolvedPack, "tracks.json")}`);
      }
      if (rawEntry && typeof rawEntry.ktkz === "string" && rawEntry.ktkz.length > 0 && !rawEntry.procedural) {
        const ktkzPath = resolveContainedFile(resolvedPack, rawEntry.ktkz);
        if (!safeStat(ktkzPath)?.isFile()) {
          throw new Error(`Track "${selectedId}" missing geometry file: ${ktkzPath}`);
        }
        const ktkzBytes = new Uint8Array(fs.readFileSync(ktkzPath));
        const trackStartDoc = readJsonIfExists(path.join(resolvedPack, "track-start.json"));
        const trackPropsDoc = readJsonIfExists(path.join(resolvedPack, "track-properties.json"));
        const trackSurfacesDoc = readJsonIfExists(path.join(resolvedPack, "track-surfaces.json"));
        const railPolylineDoc = readJsonIfExists(path.join(resolvedPack, "rail-polyline.json"));
        const graphJson = readJsonIfExists(
          resolveContainedFile(resolvedPack, `tracks/graph_${selectedId}.json`)
        );

        const entry = {
          id: selectedId,
          ktkz: rawEntry.ktkz,
          textures: null,
          archive: null,
          meshCount: rawEntry.meshCount,
          vertexCount: rawEntry.vertexCount,
          triangleCount: rawEntry.triangleCount,
          collidableMeshCount: rawEntry.collidableMeshCount,
          bounds: rawEntry.bounds,
          cMin: rawEntry.cMin,
          cMax: rawEntry.cMax,
          cGroundZ: rawEntry.cGroundZ,
          mirrorX: Boolean(rawEntry.mirrorX),
          legacyCourse: rawEntry.legacyCourse !== false,
        };

        const transform = trackSceneTransform(entry);
        const propsRec = trackPropsDoc && trackPropsDoc.tracks ? trackPropsDoc.tracks[selectedId] || null : null;
        const surfRec = trackSurfacesDoc && trackSurfacesDoc.tracks ? trackSurfacesDoc.tracks[selectedId] || null : null;
        const railGraph =
          railPolylineDoc && railPolylineDoc.elementGraphs
            ? railPolylineDoc.elementGraphs[selectedId] || null
            : null;
        const railBlob = railPolylineDoc
          ? buildTrackRailBlob({
              trackId: selectedId,
              railDoc: railPolylineDoc,
              transform,
              graph: railGraph,
            })
          : null;

        const sidecarBytes = buildTrackSidecar({
          trackId: selectedId,
          entry,
          properties: propsRec ? { ...propsRec, lapSource: propsRec.lapSource || "authored" } : null,
          meshProperties: surfRec && Array.isArray(surfRec.meshes) ? surfRec.meshes : [],
          railBlob,
          playable: true,
          isDefault: selectedId === tracksDoc.default,
        }).bytes;

        const startRec = trackStartDoc && trackStartDoc.tracks ? trackStartDoc.tracks[selectedId] || null : null;
        const rgt = Array.isArray(startRec && startRec.right) ? startRec.right : [1, 0, 0];
        const fwd = Array.isArray(startRec && startRec.forward) ? startRec.forward : [0, 1, 0];
        const up = Array.isArray(startRec && startRec.up) ? startRec.up : [0, 0, 1];
        const startPose = {
          position: Array.isArray(startRec && startRec.position) ? startRec.position : [0, 0, 0.5],
          orientation: Array.isArray(startRec && startRec.orientation) ? startRec.orientation : [1, 0, 0, 0],
          velocity: [0, 0, 0],
          right: rgt,
          up,
          forward: fwd,
          bodyToWorld: [rgt[0], -fwd[0], up[0], rgt[1], -fwd[1], up[1], rgt[2], -fwd[2], up[2]],
        };

        const routeSections = extractRouteSectionsFromGraph(graphJson, transform);
        const laps = propsRec && Number.isInteger(propsRec.lapCount) ? propsRec.lapCount : rawEntry.laps || 2;
        const staticGeometry = {
          id: selectedId,
          laps,
          coordSystem: "z-up",
          routeSections,
          startPose,
        };

        return {
          trackId: selectedId,
          ktkzBytes,
          sidecarBytes,
          startPose,
          staticGeometry,
          laps,
          transform,
          fromByoaPack: true,
        };
      }
    }
  }

  const synth = buildSyntheticArenaTrack();
  return {
    ...synth,
    trackId: trackId || synth.trackId,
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
      return { kartId: cleanId, spec: parsed };
    }
    // Try lowercase match for case-insensitive convenience
    const lowerFile = resolveContainedFile(resolvedPack, `karts/${cleanId.toLowerCase()}.json`);
    if (safeStat(lowerFile)?.isFile()) {
      const parsed = JSON.parse(fs.readFileSync(lowerFile, "utf8"));
      return { kartId: cleanId.toLowerCase(), spec: parsed };
    }
    if (cleanId !== "demo_kart") {
      throw new Error(`Kart "${cleanId}" not found in BYOA pack: ${path.join(resolvedPack, "karts")}`);
    }
  }
  return { kartId: "demo_kart", spec: defaults.demoKart };
}

// ---------------------------------------------------------------------------
// Submission Controller Loader (reuses onnx-static-audit pure-JS runner)
// ---------------------------------------------------------------------------

function logitsToActionMask7Bit(logits) {
  let mask = 0;
  const n = Math.min(7, logits ? logits.length : 0);
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(logits[i]) && logits[i] > 0) {
      mask |= 1 << i;
    }
  }
  return mask & ARENA_CONTROL_BITS.MASK;
}

async function tryCreateOnnxRuntimeNodeRunner(modelBytes) {
  let ort;
  try {
    ort = await import("onnxruntime-node");
  } catch {
    return null;
  }
  const InferenceSession = ort.InferenceSession || (ort.default && ort.default.InferenceSession);
  const Tensor = ort.Tensor || (ort.default && ort.default.Tensor);
  if (!InferenceSession || !Tensor) return null;

  const session = await InferenceSession.create(modelBytes, {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
  const inputNames = Array.isArray(session.inputNames) ? session.inputNames : [];
  const outputNames = Array.isArray(session.outputNames) ? session.outputNames : [];
  const hiddenRx = /^(?:h_state|h_in|h_out|c_in|c_out|hx|cx|hy|cy|hidden(?:_state|_in|_out)?|state(?:_in|_out)?|rnn_state)(?:[_.\-]\w+)?$/i;
  const hiddenInputName = inputNames.find((n) => hiddenRx.test(n)) || null;
  const primaryInputName = inputNames.find((n) => n !== hiddenInputName) || inputNames[0];
  const hiddenOutputName = outputNames.find((n) => hiddenRx.test(n)) || null;
  const primaryOutputName = outputNames.find((n) => n !== hiddenOutputName) || outputNames[0];

  return {
    backend: "onnxruntime-node",
    async run(obs, hiddenState) {
      const f32Arr = obs instanceof Float32Array ? obs : Float32Array.from(obs);
      const feeds = {
        [primaryInputName]: new Tensor("float32", f32Arr, [1, f32Arr.length]),
      };
      if (hiddenInputName && hiddenState) {
        const h32 = hiddenState instanceof Float32Array ? hiddenState : Float32Array.from(hiddenState);
        feeds[hiddenInputName] = new Tensor("float32", h32, [1, h32.length]);
      }
      const res = await session.run(feeds);
      const logitsTensor = res[primaryOutputName];
      const hOutTensor = hiddenOutputName ? res[hiddenOutputName] : null;
      return {
        logits: logitsTensor && logitsTensor.data ? logitsTensor.data : new Float32Array(7),
        hiddenState: hOutTensor && hOutTensor.data ? hOutTensor.data : null,
      };
    },
  };
}

async function createOnnxInferenceRunner(modelBytes) {
  const modelProto = parseOnnxModelProto(modelBytes);
  const simple = createSimpleOnnxRunner(modelProto);
  if (simple && simple.supported) {
    return {
      backend: "pure-js-onnx",
      run(obs, hiddenState) {
        return simple.run(obs, hiddenState);
      },
    };
  }
  const ortRunner = await tryCreateOnnxRuntimeNodeRunner(modelBytes);
  if (ortRunner) return ortRunner;
  const unsupported =
    simple && Array.isArray(simple.unsupportedOps) ? simple.unsupportedOps.join(", ") : "unknown";
  throw new Error(`ONNX model uses ops unsupported by built-in pure-JS runner: ${unsupported}`);
}

function extractSampleOutput(rawSample) {
  if (rawSample instanceof Float32Array || rawSample instanceof Uint8Array) {
    const debugPrimitives =
      rawSample.debugPrimitives !== undefined && rawSample.debugPrimitives !== null
        ? rawSample.debugPrimitives
        : null;
    return { obs: rawSample, debugPrimitives };
  }
  if (rawSample && typeof rawSample === "object") {
    const obs = rawSample.obs;
    if (obs instanceof Float32Array || obs instanceof Uint8Array) {
      const debugPrimitives =
        rawSample.debugPrimitives !== undefined && rawSample.debugPrimitives !== null
          ? rawSample.debugPrimitives
          : null;
      return { obs, debugPrimitives };
    }
  }
  throw new Error("sampler.sample() must return Float32Array, Uint8Array, or { obs, debugPrimitives? }");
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
  if (rawEntry.botSpec && rawEntry.botSpec.kind === "builtin") {
    return {
      kind: "builtin",
      policy: String(rawEntry.botSpec.policy || "straight"),
      label: rawEntry.label || rawEntry.team || `builtin_${idx + 1}`,
      team: rawEntry.team || rawEntry.label || `builtin_${idx + 1}`,
      kartId: rawEntry.kartId || defaultKartId || "demo_kart",
      driverId: rawEntry.driverId || "demo_driver",
      slot: idx,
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
    label: rawEntry.label || null,
    team: rawEntry.team || null,
    kartId: rawEntry.kartId || defaultKartId || null,
    driverId: rawEntry.driverId || "demo_driver",
    slot: idx,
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

async function loadSubmissionController(entrySpec, staticGeometry) {
  if (entrySpec.kind === "builtin") {
    return {
      label: entrySpec.label,
      team: entrySpec.team,
      kartId: entrySpec.kartId || "demo_kart",
      driverId: entrySpec.driverId || "demo_driver",
      async step() {
        const mask = entrySpec.policy === "idle" ? 0 : ARENA_CONTROL_BITS.UP;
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
    const samplerPath = resolveContainedFile(subRoot, samplerRel);
    const modelPath = resolveContainedFile(subRoot, modelRel);

    if (!safeStat(samplerPath)?.isFile()) {
      throw new Error(`Submission missing sampler at ${samplerPath}`);
    }
    if (!safeStat(modelPath)?.isFile()) {
      throw new Error(`Submission missing ONNX model at ${modelPath}`);
    }

    const importTag = `${Date.now()}_${entrySpec.slot}_${crypto.randomBytes(3).toString("hex")}`;
    const samplerMod = await import(`${pathToFileURL(samplerPath).href}?replay=${importTag}`);
    let sampler;
    if (typeof samplerMod.createSampler === "function") {
      const inst = samplerMod.createSampler();
      if (!inst || typeof inst.sample !== "function") {
        throw new Error(`createSampler() in ${samplerPath} did not return a sample() method`);
      }
      sampler = {
        precompute: (geo) => (typeof inst.precompute === "function" ? inst.precompute(geo) : undefined),
        sample: (frame, queries, opps) => inst.sample(frame, queries, opps),
      };
    } else if (typeof samplerMod.sample === "function") {
      sampler = {
        precompute: (geo) => (typeof samplerMod.precompute === "function" ? samplerMod.precompute(geo) : undefined),
        sample: (frame, queries, opps) => samplerMod.sample(frame, queries, opps),
      };
    } else {
      throw new Error(`Submission sampler ${samplerPath} must export sample() or createSampler()`);
    }

    const modelBytes = new Uint8Array(fs.readFileSync(modelPath));
    const onnxRunner = await createOnnxInferenceRunner(modelBytes);
    const hiddenFloats = Math.max(0, Math.floor((Number(manifest.hiddenStateBytes) || 0) / 4));
    let hiddenState = hiddenFloats > 0 ? new Float32Array(hiddenFloats) : null;

    await sampler.precompute(staticGeometry);

    const team = String(entrySpec.team || manifest.team || path.basename(entrySpec.sourcePath));
    const label = String(entrySpec.label || team);
    const kartId = String(entrySpec.kartId || manifest.kartId || "demo_kart");

    return {
      label,
      team,
      kartId,
      driverId: entrySpec.driverId || "demo_driver",
      async step(frameState, queries, opponents) {
        const rawSample = await sampler.sample(frameState, queries, opponents);
        const { obs, debugPrimitives } = extractSampleOutput(rawSample);
        const out = await onnxRunner.run(obs, hiddenState);
        if (hiddenFloats > 0 && out && out.hiddenState) {
          hiddenState =
            out.hiddenState instanceof Float32Array
              ? out.hiddenState
              : Float32Array.from(out.hiddenState);
        }
        const mask = logitsToActionMask7Bit(out ? out.logits : null);
        return { mask, debugPrimitives };
      },
      dispose() {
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

function buildCollideEntity(car) {
  const s = car.rawSnapshot;
  const m = car.kartMeta || {
    mass: 100.0,
    invMass: 0.01,
    halfWidth: 0.754264,
    halfLength: 1.095991,
    antiCollideBalance: 1.0,
    chargeAntiCollideBalance: 1.0,
  };
  return {
    pos: s.position,
    rot: rotMatrixFromSnapshot(s),
    vel: s.velocity || [0, 0, 0],
    angvel: s.angularVelocity || [0, 0, 0],
    mass: m.mass,
    invMass: m.invMass,
    scaleX: m.halfWidth,
    scaleY: m.halfLength,
    halfX: m.halfWidth,
    halfY: m.halfLength,
    f218: 1.0,
    f21c: 1.0,
    antiCollideBalance: m.antiCollideBalance,
    chargeAntiCollideBalance: m.chargeAntiCollideBalance,
    collidable: 1,
    active: s.released !== false ? 1 : 0,
    team: 0,
    chargerActive: Boolean(
      car.engine.backend &&
        typeof car.engine.backend.chargerActive === "function" &&
        car.engine.backend.chargerActive()
    ),
  };
}

function packFrameTuple(frame, mask, rawSnapshot = null, aiTelem = null) {
  const pos = Array.isArray(frame.position) ? frame.position : [0, 0, 0];
  const quat = normalizeUnitQuat(frame.orientation);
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
    round5(quat[0]),
    round5(quat[1]),
    round5(quat[2]),
    round5(quat[3]),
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
  slotIndex,
  fallbackGridPose,
  enableGridSlot,
}) {
  const assets = loadDefaultRekartPhysAssets();
  const draftState = { active: false, draftActive: false, chargingVisual: false };
  let activeStartPose = (enableGridSlot && fallbackGridPose) ? fallbackGridPose : track.startPose;

  const kartGeom =
    kartSpec.geometry &&
    Number.isFinite(kartSpec.geometry.halfWidth) &&
    Number.isFinite(kartSpec.geometry.halfLength)
      ? { halfWidth: kartSpec.geometry.halfWidth, halfLength: kartSpec.geometry.halfLength }
      : { halfWidth: 0.754264, halfLength: 1.095991 };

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
        core: kartSpec.core,
        runtime: kartSpec.runtime,
        geometry: kartGeom,
      },
      track: {
        id: track.trackId,
        ktkzBytes: track.ktkzBytes,
        sidecarBytes: track.sidecarBytes,
        startPose: activeStartPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
      ground: { enabled: true },
      race: { laps: Number(track.laps) || 2 },
    },
  });

  const initInfo = await engine.init();
  const backend = engine.backend;
  const mp = backend && typeof backend.mpExports === "function" ? backend.mpExports() : null;
  const kartMeta =
    backend && typeof backend.kartPhysicsMeta === "function" ? backend.kartPhysicsMeta() : null;

  if (enableGridSlot && mp) {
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

  const initialFrame = engine.reset({
    startPose: activeStartPose,
    immediateRelease: true,
  });
  if (mp) resetDraftState(mp);

  const rawSnapshot = backend && typeof backend.snapshot === "function" ? backend.snapshot() : null;
  const aiTelem = backend && typeof backend.aiTelemetry === "function" ? backend.aiTelemetry() : null;

  const queries = Object.freeze({
    queryRaysBatch: (origins, dirs, maxDist, flags = 0) =>
      engine.queryRaysBatch(origins, dirs, maxDist, flags),
    queryHeightfieldBatch: (points, opts = {}) =>
      engine.queryHeightfieldBatch(points, opts),
    queryCourseNearest: (pt) => engine.queryCourseNearest(pt),
    getStaticGeometry: () => engine.getStaticGeometry(),
  });

  return {
    engine,
    backend,
    mp,
    kartMeta,
    draftState,
    queries,
    engineSha256: initInfo.engineSha256 || assets.wasmSha256,
    initialFrame: { ...initialFrame, timeMs: 0 },
    rawSnapshot,
    aiTelem,
  };
}

function finalizeCarRecord(car) {
  let maxSpeed = 0;
  let speedSum = 0;
  for (let i = 0; i < car.packedFrames.length; i += 1) {
    const s = Number(car.packedFrames[i][11]) || 0;
    if (s > maxSpeed) maxSpeed = s;
    speedSum += s;
  }
  const avgSpeed = car.packedFrames.length > 0 ? speedSum / car.packedFrames.length : 0;
  return {
    slot: car.slot,
    label: car.label,
    team: car.team,
    kartId: car.kartId,
    driverId: car.driverId,
    color: CAR_PALETTE[car.slot % CAR_PALETTE.length],
    finished: car.finished,
    finishTimeMs: car.finished ? car.finishTimeMs : null,
    distanceMeters: round4(car.distanceMeters),
    maxSpeedKmh: round4(maxSpeed),
    avgSpeedKmh: round4(avgSpeed),
    collisionCount: car.collisionCount,
    draftSteps: car.draftActiveSteps,
    frames: car.packedFrames,
    debugFrames: car.debugFrames.length > 0 ? car.debugFrames : null,
  };
}

function encodeReplayKsv(carsWithPublicFrames, track, replayId) {
  const playable = carsWithPublicFrames.filter((c) => c.publicFrames.length >= 2);
  if (playable.length === 0) return null;

  const ghostRecords = playable.map((c) => {
    const rec = buildGhostRecordFromFrames({
      trackId: track.trackId,
      kartId: c.kartId,
      driverId: c.driverId,
      physicsBackend: ARENA_ENGINE_IDS.PRIMARY,
      frames: c.publicFrames,
      masks: c.masks,
      stepDtMs: ARENA_STEP_DT_MS,
      riderName: c.label,
    });
    if (track.transform && rec.ksvMeta) {
      rec.ksvMeta.coordinateSpace = "web-track";
      rec.ksvMeta.trackTransform = { ...track.transform };
    }
    return rec;
  });

  return encodeGhostTapesToKsv(ghostRecords, {
    trackId: track.trackId,
    trackTransform: track.transform || null,
    title: `ReKart Arena ${replayId}`,
    description: `mode=${playable.length > 1 ? "multi" : "tt"}`,
    playerNames: playable.map((c) => c.label),
  });
}

// ---------------------------------------------------------------------------
// Public Recorder API (`tt`, `battle`, `ghost`)
// ---------------------------------------------------------------------------

/**
 * Record a deterministic 32 ms replay across `"tt"` (1 car), `"battle"` (2..8 cars
 * with collision & slipstream), or `"ghost"` (2..8 independent cars merged onto one
 * synchronized timeline). Writes `<outDir>/<replayId>.replay.json` + `.ksv` atomically
 * when `outDir` is provided.
 */
export async function recordReplay({
  mode = "tt",
  entries = [],
  trackId = null,
  kartId = null,
  packDir = null,
  maxSteps = 600,
  outDir = null,
  replayId = null,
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

  const stepsLimit = Math.max(1, Math.min(30000, Math.trunc(Number(maxSteps) || 600)));
  const track = loadTrackBundleForReplay({ packDir, trackId });
  const resolvedReplayId = replayId ? sanitizeSlug(replayId, "replay") : generateReplayId(track.trackId, cleanMode);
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
      const ctrl = await loadSubmissionController(normalizedSpecs[i], track.staticGeometry);
      controllers.push(ctrl);
    }

    if (cleanMode === "ghost") {
      // Independent zero-collision rollouts merged onto one synchronized timeline
      for (let i = 0; i < controllers.length; i += 1) {
        const ctrl = controllers[i];
        const loadedKart = loadKartSpecForReplay({ packDir, kartId: ctrl.kartId });
        const inst = await createReplayCarInstance({
          track,
          kartId: loadedKart.kartId,
          kartSpec: loadedKart.spec,
          slotIndex: 0,
          fallbackGridPose: null,
          enableGridSlot: false,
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

        try {
          for (let stepIdx = 0; stepIdx < stepsLimit; stepIdx += 1) {
            if (car.finished) break;
            const stepRes = await ctrl.step(car.currentFrame, inst.queries, []);
            const mask = stepRes.mask & ARENA_CONTROL_BITS.MASK;
            const nextFrame = inst.engine.step(ARENA_STEP_DT_MS, mask);
            const simTimeMs = (stepIdx + 1) * ARENA_STEP_DT_MS;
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
            if (stepRes.debugPrimitives !== null) {
              car.debugFrames.push({ tMs: simTimeMs, step: stepIdx + 1, primitives: stepRes.debugPrimitives });
            }
            if (stamped.finished === true) {
              car.finished = true;
              car.finishTimeMs = simTimeMs;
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
      // `"tt"` (1 car) or `"battle"` (2..8 cars simultaneous with native collision & slipstream)
      const isBattle = cleanMode === "battle";
      const gridPoses = isBattle ? generateBattleStartGrid(track.startPose, controllers.length) : [track.startPose];

      for (let i = 0; i < controllers.length; i += 1) {
        const ctrl = controllers[i];
        const loadedKart = loadKartSpecForReplay({ packDir, kartId: ctrl.kartId });
        const inst = await createReplayCarInstance({
          track,
          kartId: loadedKart.kartId,
          kartSpec: loadedKart.spec,
          slotIndex: isBattle ? i : 0,
          fallbackGridPose: gridPoses[i],
          enableGridSlot: isBattle,
        });
        if (!engineSha256) engineSha256 = inst.engineSha256;

        carStates.push({
          slot: i,
          label: ctrl.label,
          team: ctrl.team,
          kartId: loadedKart.kartId,
          driverId: ctrl.driverId,
          controller: ctrl,
          engine: inst.engine,
          backend: inst.backend,
          mp: inst.mp,
          kartMeta: inst.kartMeta,
          draftState: inst.draftState,
          queries: inst.queries,
          rawSnapshot: inst.rawSnapshot,
          overlapLatches: new Uint32Array(controllers.length),
          frameHitIntensity: 0,
          collisionCount: 0,
          draftActiveSteps: 0,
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

      for (let stepIdx = 0; stepIdx < stepsLimit; stepIdx += 1) {
        const activeCars = carStates.filter((c) => !c.finished);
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
        }));

        // Update slipstream / draft state before physics step
        if (enableMpPhysics) {
          const nowBeforeStepMs = stepIdx * ARENA_STEP_DT_MS;
          for (let i = 0; i < carStates.length; i += 1) {
            const self = carStates[i];
            if (self.finished || !self.mp || !self.rawSnapshot || self.rawSnapshot.released === false) {
              self.draftState.active = false;
              self.draftState.draftActive = false;
              self.draftState.chargingVisual = false;
              continue;
            }
            const peers = [];
            for (let j = 0; j < carStates.length; j += 1) {
              if (i === j) continue;
              const other = carStates[j];
              if (!other.rawSnapshot || !Array.isArray(other.rawSnapshot.position)) continue;
              peers.push({
                pos: other.rawSnapshot.position,
                forward: other.rawSnapshot.forward || [0, -1, 0],
                interactable: other.rawSnapshot.released !== false && !other.finished,
              });
            }
            const draftRes = stepDraftState(
              self.mp,
              {
                pos: self.rawSnapshot.position,
                speedKmh: (Number(self.rawSnapshot.speed) || 0) * 3.6,
                isReset: false,
                draftTickMs: self.kartMeta ? self.kartMeta.draftTickMs : 0,
              },
              peers,
              nowBeforeStepMs
            );
            self.draftState.active = draftRes.active;
            self.draftState.draftActive = draftRes.draftActive;
            self.draftState.chargingVisual = draftRes.chargingVisual;
            if (draftRes.active) {
              totalDraftSteps += 1;
              self.draftActiveSteps += 1;
            }
          }
        }

        // Step controllers and advance physics
        const steppedThisTick = [];
        for (let k = 0; k < activeCars.length; k += 1) {
          const c = activeCars[k];
          const opponents = isBattle ? publicRoster.filter((p) => p.slotIndex !== c.slot) : [];
          const stepRes = await c.controller.step(c.currentFrame, c.queries, opponents);
          const mask = stepRes.mask & ARENA_CONTROL_BITS.MASK;

          const nextFrame = c.engine.step(ARENA_STEP_DT_MS, mask);
          const simTimeMs = (stepIdx + 1) * ARENA_STEP_DT_MS;
          const stamped = { ...nextFrame, timeMs: simTimeMs };
          const dx = stamped.position[0] - c.lastPos[0];
          const dy = stamped.position[1] - c.lastPos[1];
          const dz = stamped.position[2] - c.lastPos[2];
          c.distanceMeters += Math.hypot(dx, dy, dz);
          c.lastPos = stamped.position.slice();
          c.currentFrame = stamped;
          c.publicFrames.push(stamped);
          c.masks.push(mask);
          c.rawSnapshot = c.backend && typeof c.backend.snapshot === "function" ? c.backend.snapshot() : null;
          const telem = c.backend && typeof c.backend.aiTelemetry === "function" ? c.backend.aiTelemetry() : null;
          c.packedFrames.push(packFrameTuple(stamped, mask, c.rawSnapshot, telem));
          if (stepRes.debugPrimitives !== null) {
            c.debugFrames.push({ tMs: simTimeMs, step: stepIdx + 1, primitives: stepRes.debugPrimitives });
          }
          if (stamped.finished === true) {
            c.finished = true;
            c.finishTimeMs = simTimeMs;
          }
          steppedThisTick.push(c);
        }

        // Resolve pairwise kart-to-kart collisions in battle mode
        if (enableMpPhysics && steppedThisTick.length > 0) {
          const n = carStates.length;
          const dvSums = Array.from({ length: n }, () => [0, 0, 0]);
          const dwSums = Array.from({ length: n }, () => [0, 0, 0]);
          const collidedAny = new Uint8Array(n);

          const entities = carStates.map((c) => {
            c.frameHitIntensity = 0;
            const activeForCollide = !c.finished && c.rawSnapshot && c.rawSnapshot.released !== false;
            return activeForCollide ? buildCollideEntity(c) : null;
          });

          for (let i = 0; i < n; i += 1) {
            for (let j = i + 1; j < n; j += 1) {
              const a = carStates[i];
              const b = carStates[j];
              if (!entities[i] || !entities[j]) {
                a.overlapLatches[j] = 0;
                b.overlapLatches[i] = 0;
                continue;
              }
              const resA = stepKartPairCollision(primaryMp, entities[i], entities[j], {
                peerIsAi: 0,
                overlapLatchPrev: a.overlapLatches[j],
                prevHitIntensity: a.frameHitIntensity,
                disablePingScale: 1,
              });
              const resB = stepKartPairCollision(primaryMp, entities[j], entities[i], {
                peerIsAi: 0,
                overlapLatchPrev: b.overlapLatches[i],
                prevHitIntensity: b.frameHitIntensity,
                disablePingScale: 1,
              });
              a.overlapLatches[j] = resA.overlapLatchNext;
              b.overlapLatches[i] = resB.overlapLatchNext;
              if (resA.collided || resB.collided) collisionEvents += 1;
              if (resA.collided) {
                collidedAny[i] = 1;
                a.collisionCount += 1;
                dvSums[i][0] += resA.dv[0];
                dvSums[i][1] += resA.dv[1];
                dvSums[i][2] += resA.dv[2];
                dwSums[i][0] += resA.dw[0];
                dwSums[i][1] += resA.dw[1];
                dwSums[i][2] += resA.dw[2];
                a.frameHitIntensity = Math.max(a.frameHitIntensity, resA.hitIntensity || 0);
              }
              if (resB.collided) {
                collidedAny[j] = 1;
                b.collisionCount += 1;
                dvSums[j][0] += resB.dv[0];
                dvSums[j][1] += resB.dv[1];
                dvSums[j][2] += resB.dv[2];
                dwSums[j][0] += resB.dw[0];
                dwSums[j][1] += resB.dw[1];
                dwSums[j][2] += resB.dw[2];
                b.frameHitIntensity = Math.max(b.frameHitIntensity, resB.hitIntensity || 0);
              }
            }
          }

          for (let i = 0; i < n; i += 1) {
            if (!collidedAny[i]) continue;
            const c = carStates[i];
            if (c.backend && typeof c.backend.applyKartImpulse === "function") {
              c.backend.applyKartImpulse(dvSums[i], dwSums[i]);
            }
            const newVel = [
              c.currentFrame.velocity[0] + dvSums[i][0],
              c.currentFrame.velocity[1] + dvSums[i][1],
              c.currentFrame.velocity[2] + dvSums[i][2],
            ];
            const newAngVel = [
              c.currentFrame.angularVelocity[0] + dwSums[i][0],
              c.currentFrame.angularVelocity[1] + dwSums[i][1],
              c.currentFrame.angularVelocity[2] + dwSums[i][2],
            ];
            const newSpeed = Math.hypot(newVel[0], newVel[1], newVel[2]);
            const updatedFrame = {
              ...c.currentFrame,
              velocity: newVel,
              angularVelocity: newAngVel,
              forwardSpeed: dot3(newVel, c.currentFrame.forward),
              lateralSpeed: dot3(newVel, c.currentFrame.right),
              speedKmh: newSpeed * 3.6,
            };
            c.currentFrame = updatedFrame;
            c.publicFrames[c.publicFrames.length - 1] = updatedFrame;
            if (c.rawSnapshot) {
              c.rawSnapshot = {
                ...c.rawSnapshot,
                velocity: newVel,
                angularVelocity: newAngVel,
                speed: newSpeed,
              };
            }
            const lastIdx = c.packedFrames.length - 1;
            const lastMask = c.masks[c.masks.length - 1] || 0;
            const telem = c.backend && typeof c.backend.aiTelemetry === "function" ? c.backend.aiTelemetry() : null;
            c.packedFrames[lastIdx] = packFrameTuple(updatedFrame, lastMask, c.rawSnapshot, telem);
          }
        }
      }
    }

    const encodedKsv = encodeReplayKsv(carStates, track, resolvedReplayId);
    const ksvBytes = encodedKsv ? Buffer.from(encodedKsv.bytes) : null;

    let durationMs = 0;
    const finalizedCars = carStates.map((c) => {
      const lastT = c.packedFrames.length > 0 ? c.packedFrames[c.packedFrames.length - 1][0] : 0;
      if (lastT > durationMs) durationMs = lastT;
      return finalizeCarRecord(c);
    });

    const replay = {
      schema: REPLAY_SCHEMA,
      replayId: resolvedReplayId,
      mode: cleanMode,
      source: "recorded",
      createdAt: new Date().toISOString(),
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256,
      trackId: track.trackId,
      laps: Number(track.laps) || 2,
      stepDtMs: ARENA_STEP_DT_MS,
      durationMs,
      coordinateSpace: track.transform ? "web-track" : "raw-ksv",
      coordinateFrame: track.transform && track.transform.mirrorX ? "web-mirrored" : "native",
      transform: track.transform ? { ...track.transform } : null,
      frameFields: [...REPLAY_FRAME_FIELDS],
      cars: finalizedCars,
      meta: {
        ksvFile: ksvBytes ? `${resolvedReplayId}.ksv` : null,
        ksvBytes: ksvBytes ? ksvBytes.byteLength : 0,
        collisionEvents,
        draftSteps: totalDraftSteps,
      },
    };

    let jsonPath = null;
    let ksvPath = null;
    if (outDir) {
      const resolvedOut = path.resolve(outDir);
      fs.mkdirSync(resolvedOut, { recursive: true });
      jsonPath = resolveContainedFile(resolvedOut, `${resolvedReplayId}.replay.json`);
      atomicWriteJson(jsonPath, replay);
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
      jsonPath,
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
} = {}) {
  const u8 = toUint8Array(ksvBytes);
  const parsed = parseKsvFile(u8);
  const trackId = String(parsed.trackId || "unknown_track").trim() || "unknown_track";
  const trackTransform = resolvePackTrackTransform(packDir, trackId);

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
      const q = normalizeUnitQuat(f.orientation);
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
        round5(q[0]),
        round5(q[1]),
        round5(q[2]),
        round5(q[3]),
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
      slot: idx,
      label,
      team: (typeof ksvMeta.club === "string" && ksvMeta.club.trim()) || label,
      kartId: tape.kartId || "demo_kart",
      driverId: tape.driverId || "demo_driver",
      color: CAR_PALETTE[idx % CAR_PALETTE.length],
      finished: finishTimeMs > 0,
      finishTimeMs: finishTimeMs > 0 ? finishTimeMs : null,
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
    laps: 0,
    stepDtMs: 100,
    durationMs,
    coordinateSpace: trackTransform ? "web-track" : "raw-ksv",
    coordinateFrame: trackTransform && trackTransform.mirrorX ? "web-mirrored" : "native",
    transform: trackTransform ? { ...trackTransform } : null,
    frameFields: [...REPLAY_FRAME_FIELDS],
    cars,
    meta: {
      fileName: path.basename(String(fileName || "imported.ksv")),
      ksvFile: `${resolvedReplayId}.ksv`,
      ksvBytes: u8.byteLength,
      ksvVersion: parsed.version,
      title: parsed.title || "",
      bestTimeMs: Number(parsed.bestTimeMs) || 0,
    },
  };

  let jsonPath = null;
  let ksvPath = null;
  const ksvBuffer = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
  if (outDir) {
    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    jsonPath = resolveContainedFile(resolvedOut, `${resolvedReplayId}.replay.json`);
    atomicWriteJson(jsonPath, replay);
    ksvPath = resolveContainedFile(resolvedOut, `${resolvedReplayId}.ksv`);
    atomicWriteFile(ksvPath, ksvBuffer);
  }

  return {
    ok: true,
    replayId: resolvedReplayId,
    replay,
    ksvBytes: ksvBuffer,
    jsonPath,
    ksvPath,
  };
}

// ---------------------------------------------------------------------------
// Replay Catalog Discovery & Safe Loader
// ---------------------------------------------------------------------------

function summarizeReplayDoc(doc, { replayId, hasKsv, runId = null }) {
  const cars = Array.isArray(doc.cars)
    ? doc.cars.map((c, i) => ({
        slot: Number.isInteger(c.slot) ? c.slot : i,
        label: String(c.label || `Car ${i + 1}`),
        kartId: String(c.kartId || "demo_kart"),
        finishTimeMs: Number.isFinite(Number(c.finishTimeMs)) ? Number(c.finishTimeMs) : null,
        finished: Boolean(c.finished),
        maxSpeedKmh: Number.isFinite(Number(c.maxSpeedKmh)) ? Number(c.maxSpeedKmh) : 0,
      }))
    : [];

  const summary = {
    replayId,
    mode: String(doc.mode || (cars.length > 1 ? "battle" : "tt")),
    trackId: String(doc.trackId || "unknown_track"),
    createdAt: doc.createdAt || null,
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
    if (ent.name.endsWith(".replay.json")) {
      const stem = ent.name.slice(0, -".replay.json".length);
      if (isValidReplayId(stem)) jsonByStem.set(stem, path.join(dirPath, ent.name));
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
    const jsonPath = resolveContainedFile(resolvedDir, `${stem}.replay.json`);
    const ksvPath = resolveContainedFile(resolvedDir, `${stem}.ksv`);
    const hasJson = Boolean(safeStat(jsonPath)?.isFile());
    const hasKsv = Boolean(safeStat(ksvPath)?.isFile());
    if (!hasJson && !hasKsv) return null;
    return {
      replayId,
      runId,
      jsonPath: hasJson ? jsonPath : null,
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
