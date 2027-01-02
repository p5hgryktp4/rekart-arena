/*
 * ReKart Arena — Live Headless Referee Race Runner (`D-REKART-ARENA-V2` + `D-REKART-ARENA-KARTSIM-ENGINE`).
 *
 * Orchestrates:
 *   1. Single-track & multi-track Offline Time Trial with Hardest-First Fail-Fast
 *      (`scheduler.mjs`), unified `8 ms` (`125 Hz`) physics step, per-car decision stride
 *      (default `16 ms`, multiples of `8 ms` in `8..496 ms`) & V1 Exceed 7-bit control mask.
 *   2. Multi-AI Battle (up to 8 isolated 1-Car-1-Sandbox OS processes stepping in
 *      lockstep via `createArenaEngine`), symmetric grid-slot rotation, and
 *      Plackett-Luce / Elo rating updates (`matchmaker.mjs`).
 *   3. Lossless `.ksv` replay export via `encodeGhostTapesToKsv` (`ksv-codec.js`) +
 *      strict `whitelistEgress` filtering (`whitelist-egress.mjs`).
 *
 * Zero external dependencies; uses only Node.js built-ins and read-only imports
 * from `WebClient/public/{engine,play,assets}`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { Worker as NodeWorker, isMainThread, parentPort, workerData } from "node:worker_threads";

import {
  ARENA_CONTROL_BITS,
  ARENA_DEFAULT_DECISION_STEP_DT_MS,
  ARENA_DEFAULT_PRE_GO_SETTLE_MS,
  ARENA_ENGINE_IDS,
  ARENA_PHYSICS_STEP_DT_MS,
  ARENA_PUBLIC_FRAME_SCHEMA,
  ARENA_STANDING_GO_OBSTACLE_CLOCK_MS,
  ARENA_STEP_DT_MS,
  ARENA_TA_IDEAL_PRE_GO_SETTLE_MS,
  arenaDurationMsToSteps,
  assertSameEngineLeaderboard,
  assertSupportedArenaEngineId,
  buildReadOnlyVehicleSpec,
  computeArenaDecisionStride,
  createArenaEngine,
  isValidArenaModelStepDtMs,
  normalizeArenaModelStepDtMs,
  probeStandingGoSettleMs,
  quatNormalizeWxyz,
  resolveArenaCarResetOptions,
  resolveArenaLeaderboardId,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { legacySnapshotToCallerData } from "../../WebClient/public/engine/rekart-phys-backend.js";
import {
  DRAFT_STATIC_CONFIG,
  REKART_PHYS_BOOST_FLAG_DRAFT,
  computeDraftChargeFrac,
  computeStartGridPose,
  createDraftClock,
  isControlLocked1C0,
  resetDraftState,
  resolvePreCollisionSpeedKmh,
  resolveSymmetricMultiKartCollisions,
  rotMatrixFromSnapshot,
  sortRaceRankings,
  stepDraftState,
} from "../../WebClient/public/engine/rekart-phys-multiplayer.js";
import {
  buildTrackSidecar,
  trackSceneTransform,
} from "../../WebClient/public/engine/rekart-phys-track.js";
import {
  COORDINATE_FRAME_NATIVE,
  COORDINATE_FRAME_WEB_MIRRORED,
  mirrorAxialVector,
  mirrorOrientationQuat,
  mirrorPolarVector,
  nativePointToRender,
} from "../../WebClient/public/engine/coord-frame.js";
import {
  createSandboxWorldQueryEngine,
  extractStaticTrackWorld,
} from "../../WebClient/public/engine/arena-world-geometry.js";
import {
  createGhostRecord,
  flagsFromSnapshot,
  packVisualState,
} from "../../WebClient/public/play/ghost-schema.js";
import {
  encodeGhostTapesToKsv,
  parseKsvFile,
} from "../../WebClient/public/play/ksv-codec.js";
import {
  lookupLockedKartLinkedDriverId,
  normalizeArenaColorPreference,
  normalizeArenaDriverPreference,
  resolveArenaMatchAppearances,
  resolveArenaTeamAppearance,
} from "../../WebClient/public/play/arena-appearance.js";
import {
  KSVX_FRAME_FIELDS,
  KSVX_SCHEMA,
  KSVX_SCHEMA_V1_1,
  hasNonTrivialKsvxFrameEvents,
  validateKsvxDoc,
} from "../../WebClient/public/play/ksvx-codec.js";
import { unzipSync } from "../../WebClient/public/vendor/fflate.js";
import {
  lookupOfficialCharacterItemId,
  lookupOfficialKartItemId,
  resolveOfficialKartRuntimeSpec,
} from "../byoa/official-hashes.mjs";
import {
  ARENA_BATTLE_BOARD_KEYS,
  ARENA_LIMITS,
  normalizeArenaCoordinateFrame,
  resolveTasReplayRelPathForTrack,
  scanSubmissionEntries,
  validateManifest,
  validateTasReplayBytes,
} from "../cli/submission-spec.mjs";

import {
  DEFAULT_STEP_TIMEOUT_MS,
  SandboxViolationError,
  createCarSandbox,
} from "./sandbox-host.mjs";
import {
  runFailFastTimeTrial,
  sortTracksHardestFirst,
} from "./scheduler.mjs";
import {
  DAILY_BATTLE_ROUNDS,
  DEFAULT_INITIAL_RATING,
  MAX_BATTLE_SLOTS,
  buildSymmetricGridRotations,
  generateBattleStartGrid,
  planDailyBattleSchedule,
  updatePlackettLuceRatings,
} from "./matchmaker.mjs";
import {
  DEFAULT_TAS_PROBE_CONFIG,
  TAS_CLASSIFICATION_SCHEMA,
  analyzeActionTraceForTas,
  buildPerturbedStartPose,
  classifySubmissionTas,
  sanitizeTasClassification,
} from "./tas-detector.mjs";
import {
  EGRESS_ALLOWED_KEYS,
  sanitizeKsvxEgressDoc,
  whitelistEgress,
} from "./whitelist-egress.mjs";

export {
  DAILY_BATTLE_ROUNDS,
  DEFAULT_TAS_PROBE_CONFIG,
  EGRESS_ALLOWED_KEYS,
  TAS_CLASSIFICATION_SCHEMA,
  analyzeActionTraceForTas,
  buildPerturbedStartPose,
  buildSymmetricGridRotations,
  classifySubmissionTas,
  generateBattleStartGrid,
  parseKsvFile,
  planDailyBattleSchedule,
  runFailFastTimeTrial,
  sanitizeKsvxEgressDoc,
  sanitizeTasClassification,
  sortTracksHardestFirst,
  updatePlackettLuceRatings,
  whitelistEgress,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_WASM_PATH = path.join(REPO_ROOT, "WebClient", "public", "assets", "rekart_phys.wasm");
const DEFAULT_DEMO_KART_PATH = path.join(
  REPO_ROOT,
  "WebClient",
  "public",
  "assets",
  "demo-pack",
  "karts",
  "demo_kart.json"
);

let cachedRekartAssets = null;

/**
 * Load and cache the prebuilt `rekart_phys.wasm` (with precompiled WebAssembly.Module
 * and SHA-256 digest) plus the CC0 `demo_kart.json` specification.
 */
export function loadDefaultRekartPhysAssets() {
  if (cachedRekartAssets) return cachedRekartAssets;
  const wasmBytes = fs.readFileSync(DEFAULT_WASM_PATH);
  const wasmSha256 = crypto.createHash("sha256").update(wasmBytes).digest("hex");
  const wasmModule = new WebAssembly.Module(wasmBytes);
  const demoKart = JSON.parse(fs.readFileSync(DEFAULT_DEMO_KART_PATH, "utf8"));
  cachedRekartAssets = Object.freeze({
    wasmPath: DEFAULT_WASM_PATH,
    demoKartPath: DEFAULT_DEMO_KART_PATH,
    wasmBytes,
    wasmModule,
    wasmSha256,
    demoKart,
  });
  return cachedRekartAssets;
}

function wrapKtkz(raw) {
  const compressed = zlib.deflateRawSync(raw);
  const container = Buffer.alloc(8 + compressed.length);
  container.write("KTKZ", 0, "ascii");
  container.writeUInt32LE(raw.length, 4);
  compressed.copy(container, 8);
  return new Uint8Array(container);
}

/**
 * Build a deterministic, valid KTRK/KTKZ + sidecar + BYOA synthetic arena track
 * usable by both `rekart_phys.wasm` and `kartsim` BYOE engines.
 */
export function buildSyntheticArenaTrack({
  trackId = "arena_floor",
  minX = 0,
  maxX = 200,
  minY = 0,
  maxY = 400,
  laps = 1,
  targetDistanceMeters = 25,
  historicalDnfRate = 0.25,
} = {}) {
  const vertices = [
    [minX, minY, 0, 0, 0],
    [maxX, minY, 0, 0, 0],
    [maxX, maxY, 0, 0, 0],
    [minX, maxY, 0, 0, 0],
  ];
  const indices = [0, 1, 2, 0, 2, 3];
  const bytes = 44 + 204 + vertices.length * 20 + indices.length * 4;
  const raw = Buffer.alloc(bytes);
  raw.write("KTRK", 0, "ascii");
  raw.writeUInt32LE(2, 4);
  raw.writeUInt32LE(1, 8);
  raw.writeUInt32LE(4, 12);
  raw.writeUInt32LE(2, 16);
  const bMin = [minX, minY, 0];
  const bMax = [maxX, maxY, 0];
  for (let axis = 0; axis < 3; axis += 1) {
    raw.writeFloatLE(bMin[axis], 20 + axis * 4);
    raw.writeFloatLE(bMax[axis], 32 + axis * 4);
  }
  let offset = 44;
  raw.write("ARENA_FLOOR_0", offset, 48, "ascii");
  raw.write(String(trackId).slice(0, 95), offset + 96, 96, "ascii");
  raw.writeUInt32LE(1, offset + 192);
  raw.writeUInt32LE(4, offset + 196);
  raw.writeUInt32LE(6, offset + 200);
  offset += 204;
  for (const v of vertices) {
    for (let c = 0; c < 5; c += 1) {
      raw.writeFloatLE(v[c], offset);
      offset += 4;
    }
  }
  for (const idx of indices) {
    raw.writeUInt32LE(idx, offset);
    offset += 4;
  }

  const entry = {
    id: String(trackId),
    ktkz: `tracks/${trackId}.ktkz`,
    textures: null,
    archive: null,
    meshCount: 1,
    vertexCount: 4,
    triangleCount: 2,
    collidableMeshCount: 1,
    bounds: { min: bMin, max: bMax },
    cMin: bMin,
    cMax: bMax,
    cGroundZ: 0,
    mirrorX: false,
  };

  const sidecarBytes = buildTrackSidecar({
    trackId: entry.id,
    entry,
    properties: null,
    meshProperties: [],
    railBlob: null,
    playable: true,
    isDefault: true,
  }).bytes;

  // Raw vertices [0..200, 0..400] map to centered world coordinates [-100..+100, -200..+200].
  const startPose = {
    position: [0, 120, 0.25],
    orientation: [1, 0, 0, 0],
    velocity: [0, 0, 0],
    right: [1, 0, 0],
    up: [0, 0, 1],
    forward: [0, -1, 0],
    bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  };

  const routeSections = [
    {
      id: 0,
      points: [
        [0, 160, 0],
        [0, -160, 0],
      ],
      next: [],
      prev: [],
      surfaceTag: "normal",
    },
  ];

  // Also include flat BYOA geometry for KartSim secondary adapter interoperability.
  const flatVertices = [
    -100, -200, 0,
    100, -200, 0,
    100, 200, 0,
    -100, 200, 0,
  ];

  const staticGeometry = extractStaticTrackWorld({
    trackId: entry.id,
    ktkzRawBytes: raw,
    transform: trackSceneTransform(entry),
    meshProperties: [],
    graphJson: null,
    routeSections,
    startPose,
    laps,
  });

  return {
    id: String(trackId),
    trackId: String(trackId),
    laps,
    historicalDnfRate,
    ktkzBytes: wrapKtkz(raw),
    sidecarBytes,
    startPose,
    staticGeometry,
    routeSections,
    vertices: flatVertices,
    indices,
    surfaceTags: ["normal", "normal"],
    finishCondition: {
      type: "distance",
      targetMeters: Number(targetDistanceMeters) || 25,
    },
  };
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

function finiteOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeTrackTransformOption(tf) {
  if (!tf || typeof tf !== "object") return null;
  const cx = Number(tf.centerX);
  const cy = Number(tf.centerY);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  return {
    centerX: cx,
    centerY: cy,
    groundZ: finiteOrZero(tf.groundZ),
    mirrorX: Boolean(tf.mirrorX),
  };
}

export function hasNonIdentityTrackTransform(tf) {
  const norm = normalizeTrackTransformOption(tf);
  if (!norm) return false;
  return (
    Math.abs(norm.centerX) > 1e-6 ||
    Math.abs(norm.centerY) > 1e-6 ||
    Math.abs(norm.groundZ) > 1e-6 ||
    norm.mirrorX
  );
}

/**
 * Convert recorded `PublicFrameState v2` samples into a validated `rekart-ghost-lap` v1 record.
 */
export function buildGhostRecordFromFrames({
  trackId,
  kartId = "demo_kart",
  driverId = "demo_driver",
  officialColorId = 1,
  physicsBackend = ARENA_ENGINE_IDS.PRIMARY,
  frames = [],
  masks = [],
  stepDtMs = ARENA_STEP_DT_MS,
  riderName = "ReKart_AI",
  trackTransform = null,
  standingStart = true,
  maxTimeMs = null,
} = {}) {
  if (!Array.isArray(frames) || frames.length < 2) {
    throw new Error("race-runner: at least 2 recorded frames are required to build a ghost record");
  }
  const cutoffMs =
    maxTimeMs !== null && maxTimeMs !== undefined && Number.isFinite(Number(maxTimeMs)) && Number(maxTimeMs) > 0
      ? Math.round(Number(maxTimeMs))
      : null;
  const samples = [];
  let prevT = -1;
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    const m = Number(masks[i] || 0) & ARENA_CONTROL_BITS.MASK;
    let tMs =
      f.timeMs !== null && f.timeMs !== undefined && Number.isFinite(Number(f.timeMs))
        ? Math.round(Number(f.timeMs))
        : i * stepDtMs;
    if (i === 0 && tMs < 0) tMs = 0;
    if (cutoffMs !== null && i >= 2 && tMs > cutoffMs) break;
    if (tMs <= prevT && i > 0) tMs = prevT + Math.max(1, stepDtMs);
    prevT = tMs;

    const vel = Array.isArray(f.velocity) ? f.velocity.slice(0, 3).map((v) => Number(v) || 0) : [0, 0, 0];
    const speed = Number.isFinite(Number(f.speedKmh))
      ? Number(f.speedKmh) / 3.6
      : Math.hypot(vel[0], vel[1], vel[2]);
    const leftDown = Boolean(m & ARENA_CONTROL_BITS.LEFT);
    const rightDown = Boolean(m & ARENA_CONTROL_BITS.RIGHT);
    const steerAngle = rightDown ? 0.25 : (leftDown ? -0.25 : 0);

    const flags = flagsFromSnapshot({
      grounded: Boolean(f.grounded),
      driftInput: Boolean(m & ARENA_CONTROL_BITS.SHIFT),
      driftSlip: Boolean(f.drifting),
      boostActive: Boolean(f.boostActive),
      instantBoostActive: Boolean(f.miniBoostReady),
      dualBurst: Boolean(f.exceedActive),
      inputThrottle: Boolean(m & ARENA_CONTROL_BITS.UP),
      inputReverse: Boolean(m & ARENA_CONTROL_BITS.DOWN),
      inputLeft: leftDown,
      inputRight: rightDown,
      inputBoost: Boolean(m & ARENA_CONTROL_BITS.CTRL),
    });

    samples.push({
      tMs,
      position: Array.isArray(f.position) ? f.position.slice(0, 3).map((v) => Number(v) || 0) : [0, 0, 0],
      orientation: normalizeUnitQuat(f.orientation),
      velocity: vel,
      speed: Number.isFinite(speed) ? speed : 0,
      steerAngle,
      flags,
      reserved: 0,
    });
  }

  const lapTimeMs = Math.max(1, samples[samples.length - 1].tMs);
  if (samples[samples.length - 1].tMs !== lapTimeMs) {
    samples[samples.length - 1].tMs = lapTimeMs;
  }

  const resolvedColorId =
    Number.isInteger(officialColorId) && officialColorId >= 0 ? officialColorId : 1;
  const normalizedTransform = hasNonIdentityTrackTransform(trackTransform)
    ? normalizeTrackTransformOption(trackTransform)
    : null;
  const isWebTrack = Boolean(normalizedTransform);
  const ksvMeta = {
    format: "rekart-phys-ksv",
    riderName: String(riderName),
    club: "ReKartArena",
    coordinateSpace: isWebTrack ? "web-track" : "raw-ksv",
    ...(normalizedTransform ? { trackTransform: normalizedTransform } : {}),
  };

  return createGhostRecord(
    {
      trackId: String(trackId || "arena_floor"),
      kartId: String(kartId || "demo_kart"),
      driverId: String(driverId || "demo_driver"),
      officialColorId: resolvedColorId,
      physicsBackend: String(physicsBackend),
      lapTimeMs,
      sampleIntervalMs: stepDtMs,
      standingStart: Boolean(standingStart),
    },
    samples,
    {
      source: "ai",
      label: String(riderName),
      ksvMeta,
    }
  );
}

/**
 * Encode 1..8 validated `rekart-ghost-lap` records into authentic `.ksv` binary bytes.
 *
 * Defaults `ensureRekartPhysCompatible: true` so Arena exports align with official
 * client & third-party KSV viewers (7000 ms pre-GO countdown, allowed `regionCode`,
 * non-zero `kartItemId` fallback, and native KTRK coordinates when `trackTransform`
 * is present).
 */
export function exportRaceToKsv(records, options = {}) {
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  const ensureRekartPhysCompatible =
    options && options.ensureRekartPhysCompatible !== undefined
      ? Boolean(options.ensureRekartPhysCompatible)
      : true;
  const normalizedTrackTransform =
    options && options.trackTransform !== undefined && options.trackTransform !== null
      ? normalizeTrackTransformOption(options.trackTransform)
      : undefined;
  const callerKartIds = Array.isArray(options && options.kartItemIds) ? options.kartItemIds : null;
  const callerCharIds = Array.isArray(options && options.characterItemIds) ? options.characterItemIds : null;
  const resolvedKartItemIds = list.map((rec, i) => {
    if (callerKartIds && Number.isInteger(callerKartIds[i]) && callerKartIds[i] > 0) {
      return callerKartIds[i];
    }
    if (rec && Number.isInteger(rec.kartItemId) && rec.kartItemId > 0) {
      return rec.kartItemId;
    }
    return rec && typeof rec.kartId === "string" ? lookupOfficialKartItemId(rec.kartId) : 0;
  });
  const resolvedCharacterItemIds = list.map((rec, i) => {
    if (callerCharIds && Number.isInteger(callerCharIds[i]) && callerCharIds[i] > 0) {
      return callerCharIds[i];
    }
    if (rec && Number.isInteger(rec.characterItemId) && rec.characterItemId > 0) {
      return rec.characterItemId;
    }
    return rec && typeof rec.driverId === "string" ? lookupOfficialCharacterItemId(rec.driverId) : 0;
  });
  return encodeGhostTapesToKsv(list, {
    ...options,
    kartItemIds: resolvedKartItemIds,
    characterItemIds: resolvedCharacterItemIds,
    ...(normalizedTrackTransform !== undefined ? { trackTransform: normalizedTrackTransform } : {}),
    ensureRekartPhysCompatible,
  });
}

const KSVX_CAR_PALETTE = Object.freeze([
  "#3b82f6",
  "#ef4444",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#84cc16",
]);

function roundNum(v, digits = 6) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function sanitizeKsvxSlug(raw, fallback = "arena-replay") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 120);
  if (!cleaned || cleaned.includes("..")) return fallback;
  return cleaned;
}

function packCarVisualStateWord(rawSnapshot, frame, includeDraft = false) {
  if (rawSnapshot && typeof rawSnapshot === "object") {
    return packVisualState(
      includeDraft
        ? {
            ...rawSnapshot,
            draftActive: Boolean(frame && frame.draftActive),
            draftCharging: Boolean(frame && frame.draftCharging),
          }
        : rawSnapshot
    );
  }
  if (frame && typeof frame === "object") {
    return packVisualState(
      includeDraft
        ? {
            ...frame,
            draftActive: Boolean(frame.draftActive),
            draftCharging: Boolean(frame.draftCharging),
          }
        : frame
    );
  }
  return 0;
}

function extractLosslessFrameQuat(f) {
  const q = f && Array.isArray(f.orientation) && f.orientation.length >= 4 ? f.orientation : null;
  if (!q) return [1, 0, 0, 0];
  const w = Number(q[0]) || 0;
  const x = Number(q[1]) || 0;
  const y = Number(q[2]) || 0;
  const z = Number(q[3]) || 0;
  if (f && f.schema === ARENA_PUBLIC_FRAME_SCHEMA) {
    const nz = (v) => (v === 0 ? 0 : v);
    return [nz(w), nz(x), nz(y), nz(z)];
  }
  return quatNormalizeWxyz([w, x, y, z]);
}

/**
 * Build a validated, TEE-egress-sanitized canonical `ksvx/v1.0` document from
 * recorded judge car states (`PublicFrameState v2` + 7-bit control masks).
 */
export function buildKsvxDocFromCarStates({
  runId = "arena_run",
  mode = "tt",
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  engineSha256 = "",
  track = null,
  carStates = [],
  standings = null,
  stepDtMs = ARENA_STEP_DT_MS,
  timingMode = "fixed",
  boardKey = "",
  tasTag = null,
  dualBoostAuto = null,
  standingStart = undefined,
  preGoSettleMs = null,
  sceneClockAtGoMs = null,
  collisionEvents = 0,
  draftSteps = 0,
} = {}) {
  const playable = (Array.isArray(carStates) ? carStates : []).filter(
    (c) => c && Array.isArray(c.frames) && c.frames.length >= 2
  );
  if (playable.length === 0) return null;

  const trackId = String((track && (track.id || track.trackId)) || "arena_floor");
  const laps = Math.max(1, Math.trunc(Number(track && track.laps) || 1));
  const activeTransform =
    track && hasNonIdentityTrackTransform(track.transform)
      ? normalizeTrackTransformOption(track.transform)
      : null;
  const coordinateSpace = activeTransform ? "web-track" : "native";
  const coordinateFrame = activeTransform ? "web-mirrored" : "native";

  const rankByRacerId = new Map();
  const rankBySlot = new Map();
  if (Array.isArray(standings)) {
    for (const s of standings) {
      if (!s || !Number.isInteger(s.rank) || s.rank < 1) continue;
      if (s.racerId) rankByRacerId.set(String(s.racerId), s.rank);
      if (Number.isInteger(s.slotIndex) && s.slotIndex >= 0) rankBySlot.set(s.slotIndex, s.rank);
    }
  }

  const resolvedAppearances = resolveArenaMatchAppearances(
    playable.map((c, idx) => ({
      team: c.teamId || c.team || c.racerId || `team_${idx}`,
      label: c.racerId || c.label || c.teamId || `car_${idx}`,
      kartId: c.kartId || "demo_kart",
      driverId: c.driverId,
      driverSource: c.driverSource,
      preferredDriverId: c.preferredDriverId,
      officialColorId: c.officialColorId,
      preferredColorId: c.preferredColorId,
    })),
    {
      mode: mode === "battle" || playable.length > 1 ? "battle" : "tt",
      seed: `${runId}:${trackId}`,
      driverPool: resolveOptionalMainDriverPool(),
      resolveLinkedDriver: resolveOptionalLinkedDriver,
    }
  );

  let durationMs = 0;
  const cars = playable.map((c, idx) => {
    const tuples = [];
    const hasCoast = Array.isArray(c.coastFrames) && c.coastFrames.length > 0;
    const srcFrames = hasCoast ? c.frames.concat(c.coastFrames) : c.frames;
    const srcMasks = hasCoast
      ? (Array.isArray(c.masks) ? c.masks.concat(c.coastMasks || []) : [])
      : c.masks;
    const expectedStepCount = Math.max(0, srcFrames.length - 1);
    const srcFrameEvents =
      Array.isArray(c.frameEvents)
        ? (hasCoast && Array.isArray(c.coastFrameEvents)
            ? c.frameEvents.concat(c.coastFrameEvents)
            : c.frameEvents)
        : null;
    const validFrameEvents =
      Array.isArray(srcFrameEvents) && srcFrameEvents.length === expectedStepCount
        ? srcFrameEvents
        : null;
    const prePackedVisualStates =
      Array.isArray(c.webVisualStates) && c.webVisualStates.length === c.frames.length &&
      (!hasCoast || (Array.isArray(c.coastWebVisualStates) && c.coastWebVisualStates.length === c.coastFrames.length))
        ? (hasCoast ? c.webVisualStates.concat(c.coastWebVisualStates) : c.webVisualStates)
        : null;
    const webVisualStates = prePackedVisualStates
      ? prePackedVisualStates.map((w) => (Number(w) >>> 0) & 0xffff)
      : [];
    let hasAnyVisualState = prePackedVisualStates
      ? webVisualStates.some((w) => w !== 0)
      : false;
    let maxSpeedKmh = 0;
    let speedSum = 0;
    let prevT = -1;
    for (let i = 0; i < srcFrames.length; i += 1) {
      const f = srcFrames[i];
      if (!prePackedVisualStates) {
        const frameHasDraft =
          mode === "battle" ||
          typeof f?.draftActive === "boolean" ||
          typeof f?.draftCharging === "boolean";
        const w = packCarVisualStateWord(null, f, frameHasDraft);
        if (w !== 0) hasAnyVisualState = true;
        webVisualStates.push(w);
      }
      const m = Number((srcMasks && srcMasks[i]) || 0) & ARENA_CONTROL_BITS.MASK;
      let tMs =
        f && f.timeMs !== null && f.timeMs !== undefined && Number.isFinite(Number(f.timeMs))
          ? Math.round(Number(f.timeMs))
          : i * stepDtMs;
      if (i === 0 && tMs < 0) tMs = 0;
      if (i > 0 && tMs < prevT) tMs = prevT;
      prevT = tMs;

      const pos = Array.isArray(f.position) ? f.position : [0, 0, 0];
      const quat = extractLosslessFrameQuat(f);
      const vel = Array.isArray(f.velocity) ? f.velocity : [0, 0, 0];
      const speedKmh = Number.isFinite(Number(f.speedKmh))
        ? Math.max(0, Number(f.speedKmh))
        : Math.hypot(Number(vel[0]) || 0, Number(vel[1]) || 0, Number(vel[2]) || 0) * 3.6;
      if (speedKmh > maxSpeedKmh) maxSpeedKmh = speedKmh;
      speedSum += speedKmh;

      tuples.push([
        tMs,
        roundNum(pos[0], 5),
        roundNum(pos[1], 5),
        roundNum(pos[2], 5),
        quat[0],
        quat[1],
        quat[2],
        quat[3],
        roundNum(vel[0], 4),
        roundNum(vel[1], 4),
        roundNum(vel[2], 4),
        roundNum(speedKmh, 3),
        m,
        roundNum(f.driftGauge, 3),
        Math.max(0, Math.min(3, Math.trunc(Number(f.nitroSlots) || 0))),
        f.boostActive ? 1 : 0,
        f.miniBoostReady ? 1 : 0,
        (f.dualBoostActive || f.dualBoostReady) ? 1 : 0,
        roundNum(f.exceedGauge, 3),
        f.exceedActive ? 1 : 0,
        f.drifting ? 1 : 0,
        f.grounded ? 1 : 0,
        Math.max(0, Math.trunc(Number(f.lap) || 0)),
        roundNum(Math.max(0, Math.min(1, Number(f.lapProgress) || 0)), 6),
      ]);
    }

    const lastTuple = tuples[tuples.length - 1];
    if (lastTuple && lastTuple[0] > durationMs) durationMs = lastTuple[0];
    const finishMs =
      c.finished && Number.isFinite(Number(c.finishTimeMs)) && Number(c.finishTimeMs) > 0
        ? Math.round(Number(c.finishTimeMs))
        : null;
    const carGaugeCap = Number(
      c.gaugeCap ??
      (c.kartMeta && c.kartMeta.runtime && c.kartMeta.runtime.driftMaxGauge) ??
      (c.kartMeta && c.kartMeta.driftMaxGauge) ??
      (c.vehicleSpec && c.vehicleSpec.runtime && c.vehicleSpec.runtime.driftMaxGauge) ??
      (c.vehicleSpec && c.vehicleSpec.driftMaxGauge)
    );
    const carRank =
      mode === "battle"
        ? (rankByRacerId.get(String(c.racerId || "")) ??
          (Number.isInteger(c.slotIndex) ? rankBySlot.get(c.slotIndex) : undefined) ??
          (Number.isInteger(c.rank) && c.rank >= 1 ? c.rank : null))
        : null;
    const carStatus =
      mode === "battle"
        ? (c.finished ? "finished" : (c.disqualified ? "retired" : "dnf"))
        : null;
    const app = resolvedAppearances[idx];
    const carMeta = {};
    if (Number.isFinite(carGaugeCap) && carGaugeCap >= 100 && carGaugeCap <= 100_000) {
      carMeta.gaugeCap = roundNum(carGaugeCap, 3);
    }
    if (hasAnyVisualState && webVisualStates.length === tuples.length) {
      carMeta.webVisualStates = webVisualStates;
    }
    return {
      carIndex: idx,
      label: String(c.racerId || c.teamId || `car_${idx}`).slice(0, 64),
      team: String(c.teamId || c.racerId || `team_${idx}`).slice(0, 64),
      kartId: String(c.kartId || "demo_kart").slice(0, 80),
      driverId: app.driverId,
      driverSource: app.driverSource,
      officialColorId: app.officialColorId,
      color: KSVX_CAR_PALETTE[idx % KSVX_CAR_PALETTE.length],
      finished: Boolean(c.finished),
      finishMs,
      ...(carStatus ? { status: carStatus } : {}),
      ...(Number.isInteger(carRank) && carRank >= 1 ? { rank: carRank } : {}),
      finalLap: lastTuple ? lastTuple[22] : 0,
      finalLapProgress: c.finished ? 1 : (lastTuple ? lastTuple[23] : 0),
      totalDistance: roundNum(c.distanceMeters, 3),
      maxSpeedKmh: roundNum(maxSpeedKmh, 2),
      avgSpeedKmh: tuples.length > 0 ? roundNum(speedSum / tuples.length, 2) : 0,
      ...(Object.keys(carMeta).length > 0 ? { meta: carMeta } : {}),
      frames: tuples,
      ...(validFrameEvents ? { frameEvents: validFrameEvents } : {}),
      debugPrimitives: [],
    };
  });

  const cleanStepDtMs = Number.isFinite(Number(stepDtMs)) && Number(stepDtMs) > 0 ? Number(stepDtMs) : ARENA_STEP_DT_MS;
  const isVariableTiming = timingMode === "variable";
  const anyCarHasFrameEvents = cars.some((c) => Array.isArray(c.frameEvents));
  const resolvedStandingStart =
    standingStart !== undefined
      ? Boolean(standingStart)
      : engineId === ARENA_ENGINE_IDS.PRIMARY && Boolean(track && track.fromByoaPack);
  const rawDoc = {
    schema: anyCarHasFrameEvents ? KSVX_SCHEMA_V1_1 : KSVX_SCHEMA,
    replayId: sanitizeKsvxSlug(`${runId}-${trackId}`, "arena-replay"),
    mode: mode === "battle" ? "battle" : "tt",
    source: "recorded",
    createdAt: new Date().toISOString(),
    engineId,
    engineSha256: String(engineSha256 || "").trim().toLowerCase(),
    trackId,
    laps,
    timingMode: isVariableTiming ? "variable" : "fixed",
    stepDtMs: isVariableTiming ? null : cleanStepDtMs,
    sampleRateHz: isVariableTiming ? null : roundNum(1000 / cleanStepDtMs, 4),
    durationMs: Math.max(1, Math.round(durationMs)),
    coordinateSpace,
    coordinateFrame,
    transform: activeTransform,
    frameFields: [...KSVX_FRAME_FIELDS],
    cars,
    meta: {
      standingStart: resolvedStandingStart,
      collisionEvents: Math.max(0, Math.trunc(Number(collisionEvents) || 0)),
      draftSteps: Math.max(0, Math.trunc(Number(draftSteps) || 0)),
      ...(boardKey ? { boardKey: String(boardKey).slice(0, 64) } : {}),
      ...(tasTag === "AI" || tasTag === "TAS" ? { tasTag } : {}),
      ...(typeof dualBoostAuto === "boolean" ? { dualBoostAuto } : {}),
      ...(Number.isInteger(preGoSettleMs) && preGoSettleMs !== ARENA_DEFAULT_PRE_GO_SETTLE_MS
        ? { preGoSettleMs }
        : {}),
      ...(Number.isInteger(sceneClockAtGoMs) && sceneClockAtGoMs !== ARENA_STANDING_GO_OBSTACLE_CLOCK_MS
        ? { sceneClockAtGoMs }
        : {}),
    },
  };

  const checked = validateKsvxDoc(rawDoc);
  if (!checked.ok) {
    throw new Error(`race-runner: generated invalid .ksvx (${checked.errors.join("; ")})`);
  }
  return sanitizeKsvxEgressDoc(checked.normalized);
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export const BATTLE_FINISH_COUNTDOWN_MS = 10_000;
export const ARENA_POST_FINISH_COAST_MS = 3_000;
export const ARENA_POST_FINISH_STOP_SPEED_KMH = 1.0;

export function recordPostFinishCoastSteps({
  engine,
  startSimTimeMs,
  stepDtMs = ARENA_PHYSICS_STEP_DT_MS,
  coastDurationMs = ARENA_POST_FINISH_COAST_MS,
  includeMpFields = false,
} = {}) {
  const coastFrames = [];
  const coastWebVisualStates = [];
  const coastMasks = [];
  if (!engine || typeof engine.step !== "function") {
    return { coastFrames, coastWebVisualStates, coastMasks };
  }
  const cleanDt = Math.max(1, Math.trunc(Number(stepDtMs) || ARENA_PHYSICS_STEP_DT_MS));
  const maxCoastMs = Math.max(0, Math.trunc(Number(coastDurationMs) ?? ARENA_POST_FINISH_COAST_MS));
  if (maxCoastMs <= 0) {
    return { coastFrames, coastWebVisualStates, coastMasks };
  }
  let simTimeMs = Math.max(0, Math.round(Number(startSimTimeMs) || 0));
  const limitMs = simTimeMs + maxCoastMs;
  while (simTimeMs < limitMs) {
    const dt = Math.min(cleanDt, limitMs - simTimeMs);
    if (dt <= 0) break;
    const nextFrame = engine.step(dt, 0);
    simTimeMs += dt;
    const stamped = {
      ...nextFrame,
      timeMs: simTimeMs,
      ...(includeMpFields
        ? { draftActive: false, draftCharging: false, draftChargeFrac: 0, draftHit: false }
        : {}),
    };
    const snap =
      engine.backend && typeof engine.backend.snapshot === "function"
        ? engine.backend.snapshot()
        : null;
    coastFrames.push(stamped);
    coastWebVisualStates.push(packCarVisualStateWord(snap, stamped, includeMpFields));
    coastMasks.push(0);
    const speedKmh = Number.isFinite(Number(stamped.speedKmh))
      ? Math.abs(Number(stamped.speedKmh))
      : (snap && Number.isFinite(Number(snap.speed)) ? Math.abs(Number(snap.speed)) * 3.6 : 0);
    if (speedKmh < ARENA_POST_FINISH_STOP_SPEED_KMH) {
      break;
    }
  }
  return { coastFrames, coastWebVisualStates, coastMasks };
}

function getCarSlotIndex(car, fallback = 0) {
  if (car && Number.isInteger(car.slotIndex)) return car.slotIndex;
  if (car && Number.isInteger(car.slot)) return car.slot;
  return fallback;
}

function getCarBackend(car) {
  return (car && car.engine && car.engine.backend) || (car && car.backend) || null;
}

function replaceLatestRecordedCarFrame(car, nextFrame) {
  car.currentFrame = nextFrame;
  if (Array.isArray(car.frames) && car.frames.length > 0) {
    car.frames[car.frames.length - 1] = nextFrame;
  }
  if (Array.isArray(car.publicFrames) && car.publicFrames.length > 0) {
    car.publicFrames[car.publicFrames.length - 1] = nextFrame;
  }
}

function readCarCourseRecord(car) {
  const b = getCarBackend(car);
  if (!b || typeof b.courseRecord !== "function") return null;
  try {
    if (typeof b.courseRecordBridgeStatus === "function") {
      const st = b.courseRecordBridgeStatus();
      if (!st || st.ok !== true || st.runtimeReady !== 1 || st.bound !== true || st.lastStatus !== 0) {
        return null;
      }
      const slot = Number.isInteger(st.boundSlot) ? st.boundSlot : 0;
      const rec = b.courseRecord(slot);
      if (rec && rec.valid === 1 && Number.isFinite(rec.totalArc) && Number.isFinite(rec.progress)) {
        return rec;
      }
      return null;
    }
    const rec = b.courseRecord(0);
    if (rec && rec.valid === 1 && Number.isFinite(rec.totalArc) && Number.isFinite(rec.progress)) {
      return rec;
    }
  } catch {}
  return null;
}

function isCarCollidable14C(car) {
  if (!car || car.finished || car.disqualified || !car.rawSnapshot || car.rawSnapshot.released === false) {
    return false;
  }
  if (car.engine && typeof car.engine.isRespawnLocked === "function" && car.engine.isRespawnLocked()) {
    return false;
  }
  if (car.engine && typeof car.engine.getRespawnSnapshot === "function") {
    const rs = car.engine.getRespawnSnapshot();
    if (rs && rs.ghosted) return false;
  }
  if (car.engine && typeof car.engine.getWarpSnapshot === "function") {
    const ws = car.engine.getWarpSnapshot();
    if (ws && ws.flag14C === false) return false;
  }
  return true;
}

function isCarControlLocked1C0(car, raceoverLocked = false) {
  const warpSequencer = car && car.engine && typeof car.engine.getWarpSnapshot === "function"
    ? { snapshot: () => car.engine.getWarpSnapshot() }
    : null;
  return isControlLocked1C0({
    warpSequencer,
    raceoverLocked,
    snapshot: car ? car.rawSnapshot : null,
  });
}

function buildCollideEntity(car) {
  const s = car.rawSnapshot;
  const backend = getCarBackend(car);
  const m = car.kartMeta || {
    mass: 100.0,
    invMass: 0.01,
    halfWidth: 0.754264,
    halfLength: 1.095991,
    antiCollideBalance: 1.0,
    chargeAntiCollideBalance: 1.0,
  };
  const kartScale =
    backend && typeof backend.kartScale === "function"
      ? backend.kartScale()
      : null;
  const f218 = Array.isArray(kartScale) && kartScale.length >= 2 && Number.isFinite(kartScale[0]) && kartScale[0] > 0
    ? kartScale[0]
    : 1.0;
  const f21c = Array.isArray(kartScale) && kartScale.length >= 2 && Number.isFinite(kartScale[1]) && kartScale[1] > 0
    ? kartScale[1]
    : 1.0;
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
    f218,
    f21c,
    antiCollideBalance: m.antiCollideBalance,
    chargeAntiCollideBalance: m.chargeAntiCollideBalance,
    collidable: 1,
    active: s.released !== false ? 1 : 0,
    team: 0,
    chargerActive: Boolean(
      backend &&
      typeof backend.chargerActive === "function" &&
      backend.chargerActive()
    ),
  };
}

async function createConfiguredCarEngine({
  engineId,
  track,
  slotIndex = 0,
  customStartPose = null,
  fallbackGridPose = null,
  draftState = null,
  kart,
  kartId = null,
  dualBoostAuto = null,
  standingStart = true,
  preGoSettleMs = undefined,
  sceneClockAtGoMs = undefined,
  refGoQuatWxyz = null,
  stepDtMs = ARENA_STEP_DT_MS,
  kartsimPath = null,
  kartsimModule = null,
}) {
  assertSupportedArenaEngineId(engineId);

  if (engineId === ARENA_ENGINE_IDS.SECONDARY) {
    const resolvedStartPose = customStartPose || fallbackGridPose || track.startPose;
    const engine = await createArenaEngine({
      engineId: ARENA_ENGINE_IDS.SECONDARY,
      kartsimPath,
      kartsimModule,
    });
    await engine.init({ stepDtMs: ARENA_PHYSICS_STEP_DT_MS });
    await engine.loadTrack(track);
    const rawResolvedKart = kart || { id: "demo_kart", ...loadDefaultRekartPhysAssets().demoKart };
    const resolvedKart = resolveOfficialKartRuntimeSpec(
      String(rawResolvedKart.id || "demo_kart"),
      rawResolvedKart
    ).kart;
    await engine.loadKart(resolvedKart);
    const initialFrame = engine.reset(
      resolveArenaCarResetOptions({
        engineId: ARENA_ENGINE_IDS.SECONDARY,
        startPose: resolvedStartPose,
        fromByoaPack: Boolean(track.fromByoaPack),
        standingStart,
      })
    );
    return {
      engine,
      initialFrame,
      rawSnapshot: null,
      engineSha256: engine.engineSha256,
      mp: null,
      kartMeta: null,
      vehicleSpec: engine.vehicleSpec || buildReadOnlyVehicleSpec(resolvedKart.id || "demo_kart", resolvedKart, null),
      resolvedStartPose,
      settleProbe: null,
    };
  }

  const assets = loadDefaultRekartPhysAssets();
  const rawKartSpec = kart || assets.demoKart;
  const resolvedKartId = String(kartId || rawKartSpec.id || "demo_kart");
  const kartSpec = resolveOfficialKartRuntimeSpec(
    resolvedKartId,
    rawKartSpec
  ).kart;
  const activeDraftState = draftState || { active: false, draftActive: false, chargingVisual: false };
  let activeStartPose = customStartPose || fallbackGridPose || track.startPose;

  const effectiveRuntime =
    typeof dualBoostAuto === "boolean"
      ? { ...(kartSpec.runtime || {}), dualBoosterSetAutoOption: dualBoostAuto }
      : kartSpec.runtime;

  const engine = await createArenaEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: assets.wasmSha256,
    strictWiring: Boolean(track && track.fromByoaPack),
    staticGeometry: track.staticGeometry || {
      id: track.id || track.trackId,
      routeSections: track.routeSections || [],
    },
    backendContext: {
      purpose: "product",
      wasmBytes: assets.wasmBytes,
      wasmModule: assets.wasmModule,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: assets.wasmSha256 },
      ...(draftState
        ? {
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
                  DRAFT: activeDraftState.active ? 1 : 0,
                  RESERVED_FLAG_1: REKART_PHYS_BOOST_FLAG_DRAFT,
                },
              };
            },
          }
        : {}),
      kart: {
        id: resolvedKartId,
        ...(kartSpec.paramStatus !== undefined ? { paramStatus: kartSpec.paramStatus } : {}),
        ...(Number.isInteger(kartSpec.engineGrade) ? { engineGrade: kartSpec.engineGrade } : {}),
        ...(Number.isInteger(kartSpec.itemId) ? { itemId: kartSpec.itemId } : {}),
        ...(Number.isInteger(kartSpec.speedSlotCapacity) && kartSpec.speedSlotCapacity > 0
          ? { speedSlotCapacity: kartSpec.speedSlotCapacity }
          : {}),
        core: kartSpec.core,
        runtime: effectiveRuntime,
        geometry: kartSpec.geometry || { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: String(track.id || track.trackId || "arena_floor"),
        ktkzBytes: track.ktkzBytes,
        sidecarBytes: track.sidecarBytes,
        railBlobBytes: track.railBlobBytes || null,
        ...(track.railGraph !== undefined ? { railGraph: track.railGraph } : {}),
        obsData: track.obsData || null,
        transform: track.transform || null,
        movableTrackMeshes: track.movableTrackMeshes || null,
        courseGraph: track.courseGraph || null,
        worldCourseGraph: track.worldCourseGraph || null,
        warpConfig: track.warpConfig || null,
        startPose: activeStartPose,
        lapCount: Number(track.laps) || 1,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: Number(track.laps) || 1 },
    },
  });

  const initInfo = await engine.init(
    Number.isFinite(Number(stepDtMs)) && Number(stepDtMs) > 0
      ? { stepDtMs: Math.trunc(Number(stepDtMs)) }
      : undefined
  );
  const backend = engine.backend;
  const mp = backend && typeof backend.mpExports === "function" ? backend.mpExports() : null;
  const kartMeta =
    backend && typeof backend.kartPhysicsMeta === "function" ? backend.kartPhysicsMeta() : null;

  if (!customStartPose && mp) {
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

  let initialFrame;
  let settleProbe = null;
  if (
    standingStart &&
    Boolean(track.fromByoaPack) &&
    (preGoSettleMs === undefined || preGoSettleMs === null) &&
    Array.isArray(refGoQuatWxyz) &&
    refGoQuatWxyz.length >= 4
  ) {
    settleProbe = probeStandingGoSettleMs({
      engine,
      startPose: activeStartPose,
      seedStartLine: true,
      refGoQuatWxyz,
    });
    if (
      sceneClockAtGoMs !== undefined &&
      sceneClockAtGoMs !== null &&
      sceneClockAtGoMs !== ARENA_STANDING_GO_OBSTACLE_CLOCK_MS
    ) {
      initialFrame = engine.reset(
        resolveArenaCarResetOptions({
          engineId: ARENA_ENGINE_IDS.PRIMARY,
          startPose: activeStartPose,
          fromByoaPack: true,
          standingStart: true,
          preGoSettleMs: settleProbe.preGoSettleMs,
          sceneClockAtGoMs,
        })
      );
    } else {
      initialFrame = settleProbe.initialFrame;
    }
  } else {
    const resetOpts = resolveArenaCarResetOptions({
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      startPose: activeStartPose,
      fromByoaPack: Boolean(track.fromByoaPack),
      standingStart,
      preGoSettleMs,
      sceneClockAtGoMs,
    });
    initialFrame = engine.reset(resetOpts);
  }
  if (mp) {
    resetDraftState(mp);
  }
  const rawSnapshot = backend && typeof backend.snapshot === "function" ? backend.snapshot() : null;
  const vehicleSpec =
    engine.vehicleSpec ||
    buildReadOnlyVehicleSpec(String(kartSpec.id || "demo_kart"), kartSpec, kartMeta);
  return {
    engine,
    initialFrame,
    rawSnapshot,
    engineSha256: initInfo.engineSha256 || assets.wasmSha256,
    mp,
    kartMeta,
    vehicleSpec,
    resolvedStartPose: activeStartPose,
    settleProbe,
  };
}

export function checkCarFinished(frame, distanceMeters, track) {
  if (frame && frame.finished === true) return true;
  const cond = track && track.finishCondition;
  if (!cond) return false;
  if (cond.type === "distance" && distanceMeters >= Number(cond.targetMeters)) {
    return true;
  }
  if (cond.type === "laps" && Number(frame && frame.lap) >= Number(cond.laps)) {
    return true;
  }
  return false;
}

function readRacerManifestObject(racer) {
  if (!racer || typeof racer !== "object") return null;
  const spec = racer.botSpec;
  if (!spec || typeof spec !== "object") return null;

  try {
    if (spec.kind === "submission-dir") {
      const rawDir = String(spec.dirPath || spec.path || "").trim();
      if (!rawDir) return null;
      const manifestPath = path.join(path.resolve(rawDir), "manifest.json");
      if (!fs.existsSync(manifestPath)) return null;
      return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    }

    if (spec.kind === "submission-zip") {
      let localZipCopy = null;
      if (spec.zipBytes !== undefined && spec.zipBytes !== null) {
        if (Buffer.isBuffer(spec.zipBytes)) {
          localZipCopy = new Uint8Array(spec.zipBytes);
        } else if (spec.zipBytes instanceof Uint8Array) {
          localZipCopy = new Uint8Array(spec.zipBytes);
        } else if (spec.zipBytes instanceof ArrayBuffer) {
          localZipCopy = new Uint8Array(spec.zipBytes.slice(0));
        }
      } else if (typeof spec.zipBase64 === "string" && spec.zipBase64.length > 0) {
        const buf = Buffer.from(spec.zipBase64, "base64");
        localZipCopy = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } else {
        const rawZipPath = String(spec.zipPath || spec.path || "").trim();
        if (rawZipPath && fs.existsSync(rawZipPath)) {
          const buf = fs.readFileSync(path.resolve(rawZipPath));
          localZipCopy = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }
      }
      if (!localZipCopy || localZipCopy.byteLength === 0) return null;
      try {
        const rawEntries = unzipSync(localZipCopy);
        let manifestBytes = rawEntries["manifest.json"] || null;
        if (!manifestBytes) {
          const nestedKeys = Object.keys(rawEntries).filter((k) => {
            const norm = k.replace(/\\/g, "/").replace(/^\.\//, "");
            return norm.endsWith("/manifest.json") && norm.split("/").length === 2;
          });
          if (nestedKeys.length === 1) {
            manifestBytes = rawEntries[nestedKeys[0]];
          }
        }
        if (!manifestBytes) return null;
        return JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
      } finally {
        localZipCopy.fill(0);
      }
    }
  } catch {
    return null;
  }

  return null;
}

function resolveRacerDeclaredTas(racer) {
  if (!racer || typeof racer !== "object") return false;
  if (typeof racer.declaredTas === "boolean") {
    return racer.declaredTas;
  }
  const manifest = readRacerManifestObject(racer);
  return Boolean(manifest && manifest.declaredTas === true);
}

let cachedOptionalKartLinks = undefined;
function resolveOptionalLinkedDriver(kartId) {
  if (!kartId) return null;
  if (cachedOptionalKartLinks === undefined) {
    try {
      const linksPath = path.resolve(__dirname, "..", "..", "WebClient", "public", "assets", "kart-links.json");
      cachedOptionalKartLinks = fs.existsSync(linksPath)
        ? JSON.parse(fs.readFileSync(linksPath, "utf8"))
        : null;
    } catch {
      cachedOptionalKartLinks = null;
    }
  }
  return lookupLockedKartLinkedDriverId(cachedOptionalKartLinks, kartId);
}

let cachedOptionalMainDriverPool = undefined;
function resolveOptionalMainDriverPool() {
  if (cachedOptionalMainDriverPool !== undefined) return cachedOptionalMainDriverPool;
  try {
    const metaPath = path.resolve(__dirname, "..", "..", "WebClient", "public", "assets", "catalog-metadata.json");
    if (fs.existsSync(metaPath)) {
      const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (Array.isArray(raw?.classicDriverIds)) {
        const clean = [...new Set(raw.classicDriverIds.map((id) => String(id || "").trim()).filter(Boolean))];
        if (clean.length > 0) {
          cachedOptionalMainDriverPool = clean;
          return cachedOptionalMainDriverPool;
        }
      }
    }
  } catch {
    // Optional local catalog metadata; falls back to ARENA_OFFICIAL_DRIVER_POOL.
  }
  cachedOptionalMainDriverPool = null;
  return null;
}

function resolveRacerDualBoostAuto(racer) {
  if (!racer || typeof racer !== "object") return null;
  if (typeof racer.dualBoostAuto === "boolean") {
    return racer.dualBoostAuto;
  }
  const manifest = readRacerManifestObject(racer);
  return manifest && typeof manifest.dualBoostAuto === "boolean"
    ? manifest.dualBoostAuto
    : null;
}

function resolveRacerPreferredAppearance(racer) {
  if (!racer || typeof racer !== "object") {
    return { driverId: null, officialColorId: null };
  }
  const directDriver = normalizeArenaDriverPreference(racer.preferredDriverId ?? racer.driverId);
  const directColor = normalizeArenaColorPreference(racer.preferredColorId ?? racer.officialColorId);
  if (directDriver && directColor !== null) {
    return { driverId: directDriver, officialColorId: directColor };
  }
  const manifest = readRacerManifestObject(racer);
  return {
    driverId:
      directDriver ||
      (manifest ? normalizeArenaDriverPreference(manifest.preferredDriverId ?? manifest.driverId) : null),
    officialColorId:
      directColor !== null
        ? directColor
        : (manifest ? normalizeArenaColorPreference(manifest.preferredColorId ?? manifest.officialColorId) : null),
  };
}

function resolveRacerDecisionStepDtMs(racer, physicsStepDtMs = ARENA_PHYSICS_STEP_DT_MS) {
  if (!racer || typeof racer !== "object") return physicsStepDtMs;
  if (racer.decisionStepDtMs !== undefined) {
    if (!isValidArenaModelStepDtMs(racer.decisionStepDtMs)) {
      throw new Error(
        `Invalid racer.decisionStepDtMs (${racer.decisionStepDtMs}): must be a positive integer multiple of ${ARENA_PHYSICS_STEP_DT_MS} in [8, 496]`
      );
    }
    return Math.trunc(Number(racer.decisionStepDtMs));
  }
  if (racer.stepDtMs !== undefined) {
    if (!isValidArenaModelStepDtMs(racer.stepDtMs)) {
      throw new Error(
        `Invalid racer.stepDtMs (${racer.stepDtMs}): must be a positive integer multiple of ${ARENA_PHYSICS_STEP_DT_MS} in [8, 496]`
      );
    }
    return Math.trunc(Number(racer.stepDtMs));
  }
  const spec = racer.botSpec && typeof racer.botSpec === "object" ? racer.botSpec : null;
  if (spec && (spec.kind === "submission-dir" || spec.kind === "submission-zip")) {
    const manifest = readRacerManifestObject(racer);
    if (manifest && manifest.stepDtMs !== undefined) {
      if (!isValidArenaModelStepDtMs(manifest.stepDtMs)) {
        throw new Error(
          `Invalid submission manifest.stepDtMs (${manifest.stepDtMs}): must be a positive integer multiple of ${ARENA_PHYSICS_STEP_DT_MS} in [8, 496]`
        );
      }
      return Math.trunc(Number(manifest.stepDtMs));
    }
    return ARENA_DEFAULT_DECISION_STEP_DT_MS;
  }
  // Builtin synthetic test bots without an explicit decisionStepDtMs step at the loop's physics step
  return physicsStepDtMs;
}

export function resolveRacerCoordinateFrame(racer) {
  if (!racer || typeof racer !== "object") return COORDINATE_FRAME_NATIVE;
  const direct = normalizeArenaCoordinateFrame(racer.coordinateFrame, null);
  if (direct) return direct;
  const manifest = readRacerManifestObject(racer);
  const fromManifest = manifest ? normalizeArenaCoordinateFrame(manifest.coordinateFrame, null) : null;
  return fromManifest || COORDINATE_FRAME_NATIVE;
}

/**
 * Swap 7-bit control mask `LEFT (1<<2)` and `RIGHT (1<<3)` when translating a
 * `"web-mirrored"` model output back into `native` `rekart_phys` physics space.
 */
export function swapControlMaskLeftRight(mask7Bit) {
  const m = (Number(mask7Bit) | 0) & ARENA_CONTROL_BITS.MASK;
  const left = (m & ARENA_CONTROL_BITS.LEFT) !== 0;
  const right = (m & ARENA_CONTROL_BITS.RIGHT) !== 0;
  if (left === right) return m;
  return m ^ (ARENA_CONTROL_BITS.LEFT | ARENA_CONTROL_BITS.RIGHT);
}

function cleanVecZero(arr) {
  return Array.isArray(arr) ? arr.map((v) => (v === 0 ? 0 : v)) : arr;
}

/**
 * Map a single `native` `PublicFrameState` into `"web-mirrored"` `renderTransform` space
 * so a `"web-mirrored"` model inside an 8-car `native` battle observes the exact centered/mirrored
 * coordinates, orientation, vectors, `lateralSpeed`, and `steerAngleRad` it expects.
 */
export function mapNativePublicFrameToWebMirrored(frame, renderTransform) {
  if (!frame || typeof frame !== "object" || !hasNonIdentityTrackTransform(renderTransform)) {
    return frame;
  }
  const mx = Boolean(renderTransform.mirrorX);
  return {
    ...frame,
    position: Array.isArray(frame.position)
      ? cleanVecZero(nativePointToRender(frame.position, renderTransform))
      : frame.position,
    orientation: Array.isArray(frame.orientation)
      ? cleanVecZero(mirrorOrientationQuat(frame.orientation, mx))
      : frame.orientation,
    velocity: Array.isArray(frame.velocity)
      ? cleanVecZero(mirrorPolarVector(frame.velocity, mx))
      : frame.velocity,
    angularVelocity: Array.isArray(frame.angularVelocity)
      ? cleanVecZero(mirrorAxialVector(frame.angularVelocity, mx))
      : frame.angularVelocity,
    forward: Array.isArray(frame.forward)
      ? cleanVecZero(mirrorPolarVector(frame.forward, mx))
      : frame.forward,
    right: Array.isArray(frame.right)
      ? cleanVecZero(mirrorAxialVector(frame.right, mx))
      : frame.right,
    up: Array.isArray(frame.up)
      ? cleanVecZero(mirrorPolarVector(frame.up, mx))
      : frame.up,
    lateralSpeed: mx && Number.isFinite(frame.lateralSpeed)
      ? (-frame.lateralSpeed || 0)
      : frame.lateralSpeed,
    steerAngleRad: mx && Number.isFinite(frame.steerAngleRad)
      ? (-frame.steerAngleRad || 0)
      : frame.steerAngleRad,
  };
}

export function mapNativeOpponentsToWebMirrored(opponents, renderTransform) {
  if (!Array.isArray(opponents) || !hasNonIdentityTrackTransform(renderTransform)) {
    return opponents;
  }
  const mx = Boolean(renderTransform.mirrorX);
  return opponents.map((opp) => ({
    ...opp,
    position: Array.isArray(opp.position)
      ? cleanVecZero(nativePointToRender(opp.position, renderTransform))
      : opp.position,
    orientation: Array.isArray(opp.orientation)
      ? cleanVecZero(mirrorOrientationQuat(opp.orientation, mx))
      : opp.orientation,
    velocity: Array.isArray(opp.velocity)
      ? cleanVecZero(mirrorPolarVector(opp.velocity, mx))
      : opp.velocity,
  }));
}

function mapNativeAabbMinMaxToWebMirrored(minPt, maxPt, renderTransform) {
  const cx = Number(renderTransform.centerX) || 0;
  const cy = Number(renderTransform.centerY) || 0;
  const gz = Number(renderTransform.groundZ) || 0;
  const mx = Boolean(renderTransform.mirrorX);
  const x0 = mx ? cx - Number(maxPt[0]) : Number(minPt[0]) - cx;
  const x1 = mx ? cx - Number(minPt[0]) : Number(maxPt[0]) - cx;
  return {
    min: cleanVecZero([Math.min(x0, x1), Number(minPt[1]) - cy, Number(minPt[2]) - gz]),
    max: cleanVecZero([Math.max(x0, x1), Number(maxPt[1]) - cy, Number(maxPt[2]) - gz]),
  };
}

function transformTriangleFloatsToWebMirrored(tris, renderTransform) {
  if (!(tris instanceof Float32Array) || tris.length === 0) return tris;
  const cx = Math.fround(Number(renderTransform.centerX) || 0);
  const cy = Math.fround(Number(renderTransform.centerY) || 0);
  const gz = Math.fround(Number(renderTransform.groundZ) || 0);
  const mx = Boolean(renderTransform.mirrorX);
  const out = new Float32Array(tris.length);
  for (let base = 0; base + 8 < tris.length; base += 9) {
    const x0 = mx ? Math.fround(cx - tris[base]) : Math.fround(tris[base] - cx);
    const y0 = Math.fround(tris[base + 1] - cy);
    const z0 = Math.fround(tris[base + 2] - gz);
    const x1 = mx ? Math.fround(cx - tris[base + 3]) : Math.fround(tris[base + 3] - cx);
    const y1 = Math.fround(tris[base + 4] - cy);
    const z1 = Math.fround(tris[base + 5] - gz);
    const x2 = mx ? Math.fround(cx - tris[base + 6]) : Math.fround(tris[base + 6] - cx);
    const y2 = Math.fround(tris[base + 7] - cy);
    const z2 = Math.fround(tris[base + 8] - gz);
    out[base] = x0;
    out[base + 1] = y0;
    out[base + 2] = z0;
    if (mx) {
      // Flip triangle winding `(v0, v2, v1)` under X-reflection to preserve outward normal handedness.
      out[base + 3] = x2;
      out[base + 4] = y2;
      out[base + 5] = z2;
      out[base + 6] = x1;
      out[base + 7] = y1;
      out[base + 8] = z1;
    } else {
      out[base + 3] = x1;
      out[base + 4] = y1;
      out[base + 5] = z1;
      out[base + 6] = x2;
      out[base + 7] = y2;
      out[base + 8] = z2;
    }
  }
  return out;
}

function transformVelocityFloatsToWebMirrored(vels, mx) {
  if (!(vels instanceof Float32Array) || vels.length === 0) return vels;
  if (!mx) return new Float32Array(vels);
  const out = new Float32Array(vels.length);
  for (let i = 0; i + 2 < vels.length; i += 3) {
    out[i] = -vels[i] || 0;
    out[i + 1] = vels[i + 1];
    out[i + 2] = vels[i + 2];
  }
  return out;
}

export function mapNativeDynamicWorldToWebMirrored(dynamicWorld, renderTransform, mirroredOpponents = null) {
  if (!dynamicWorld || typeof dynamicWorld !== "object" || !hasNonIdentityTrackTransform(renderTransform)) {
    return dynamicWorld;
  }
  const mx = Boolean(renderTransform.mirrorX);
  const dynObs = dynamicWorld.dynamicObstacles;
  let mappedObs = dynObs;
  if (dynObs && typeof dynObs === "object") {
    const items = Array.isArray(dynObs.items)
      ? dynObs.items.map((it) => {
          const box = mapNativeAabbMinMaxToWebMirrored(it.min, it.max, renderTransform);
          return {
            ...it,
            min: box.min,
            max: box.max,
            center: Array.isArray(it.center) ? nativePointToRender(it.center, renderTransform) : it.center,
            velocity: Array.isArray(it.velocity) ? mirrorPolarVector(it.velocity, mx) : it.velocity,
          };
        })
      : [];
    mappedObs = {
      ...dynObs,
      items,
      triangles: dynObs.triangles ? transformTriangleFloatsToWebMirrored(dynObs.triangles, renderTransform) : null,
      velocities: dynObs.velocities ? transformVelocityFloatsToWebMirrored(dynObs.velocities, mx) : null,
    };
  }

  const mov = dynamicWorld.movableSurfaces;
  const mappedMovable = mov && typeof mov === "object"
    ? {
        ...mov,
        triangles: mov.triangles ? transformTriangleFloatsToWebMirrored(mov.triangles, renderTransform) : null,
        velocities: mov.velocities ? transformVelocityFloatsToWebMirrored(mov.velocities, mx) : null,
      }
    : mov;

  const evt = dynamicWorld.eventZones;
  const mappedEvents = evt && typeof evt === "object"
    ? {
        ...evt,
        triangles: evt.triangles ? transformTriangleFloatsToWebMirrored(evt.triangles, renderTransform) : null,
      }
    : evt;

  return {
    ...dynamicWorld,
    opponents: Array.isArray(mirroredOpponents)
      ? mirroredOpponents
      : mapNativeOpponentsToWebMirrored(dynamicWorld.opponents, renderTransform),
    dynamicObstacles: mappedObs,
    movableSurfaces: mappedMovable,
    eventZones: mappedEvents,
  };
}

export function transformStaticTrackWorldToWebMirrored(staticGeometry, renderTransform) {
  if (!staticGeometry || typeof staticGeometry !== "object" || !hasNonIdentityTrackTransform(renderTransform)) {
    return staticGeometry;
  }
  const cx = Math.fround(Number(renderTransform.centerX) || 0);
  const cy = Math.fround(Number(renderTransform.centerY) || 0);
  const gz = Math.fround(Number(renderTransform.groundZ) || 0);
  const mx = Boolean(renderTransform.mirrorX);

  let positions = staticGeometry.positions;
  if (positions instanceof Float32Array) {
    const nextPos = new Float32Array(positions.length);
    for (let i = 0; i + 2 < positions.length; i += 3) {
      nextPos[i] = mx ? Math.fround(cx - positions[i]) : Math.fround(positions[i] - cx);
      nextPos[i + 1] = Math.fround(positions[i + 1] - cy);
      nextPos[i + 2] = Math.fround(positions[i + 2] - gz);
    }
    positions = nextPos;
  }

  let indices = staticGeometry.indices;
  if (indices instanceof Uint32Array) {
    const nextIdx = new Uint32Array(indices.length);
    for (let i = 0; i + 2 < indices.length; i += 3) {
      nextIdx[i] = indices[i];
      nextIdx[i + 1] = mx ? indices[i + 2] : indices[i + 1];
      nextIdx[i + 2] = mx ? indices[i + 1] : indices[i + 2];
    }
    indices = nextIdx;
  }

  const bounds = staticGeometry.bounds && staticGeometry.bounds.min && staticGeometry.bounds.max
    ? mapNativeAabbMinMaxToWebMirrored(staticGeometry.bounds.min, staticGeometry.bounds.max, renderTransform)
    : staticGeometry.bounds;

  const meshes = Array.isArray(staticGeometry.meshes)
    ? staticGeometry.meshes.map((m) => {
        if (!m || !Array.isArray(m.bounds) || m.bounds.length < 6) return m;
        const box = mapNativeAabbMinMaxToWebMirrored(
          [m.bounds[0], m.bounds[1], m.bounds[2]],
          [m.bounds[3], m.bounds[4], m.bounds[5]],
          renderTransform
        );
        return {
          ...m,
          bounds: [box.min[0], box.min[1], box.min[2], box.max[0], box.max[1], box.max[2]],
        };
      })
    : staticGeometry.meshes;

  const startPose = staticGeometry.startPose && typeof staticGeometry.startPose === "object"
    ? {
        ...staticGeometry.startPose,
        ...(Array.isArray(staticGeometry.startPose.position)
          ? { position: nativePointToRender(staticGeometry.startPose.position, renderTransform) }
          : {}),
        ...(Array.isArray(staticGeometry.startPose.orientation)
          ? { orientation: mirrorOrientationQuat(staticGeometry.startPose.orientation, mx) }
          : {}),
        ...(Array.isArray(staticGeometry.startPose.forward)
          ? { forward: mirrorPolarVector(staticGeometry.startPose.forward, mx) }
          : {}),
        ...(Array.isArray(staticGeometry.startPose.right)
          ? { right: mirrorAxialVector(staticGeometry.startPose.right, mx) }
          : {}),
        ...(Array.isArray(staticGeometry.startPose.up)
          ? { up: mirrorPolarVector(staticGeometry.startPose.up, mx) }
          : {}),
      }
    : staticGeometry.startPose;

  const routeSections = Array.isArray(staticGeometry.routeSections)
    ? staticGeometry.routeSections.map((sec) => ({
        ...sec,
        points: Array.isArray(sec.points)
          ? sec.points.map((pt) => nativePointToRender(pt, renderTransform))
          : [],
      }))
    : [];

  let courseGraph = staticGeometry.courseGraph;
  if (courseGraph && typeof courseGraph === "object") {
    const elements = Array.isArray(courseGraph.elements)
      ? courseGraph.elements.map((el) => {
          let gate = el.gate;
          if (gate && typeof gate === "object") {
            const gBox = gate.min && gate.max
              ? mapNativeAabbMinMaxToWebMirrored(gate.min, gate.max, renderTransform)
              : null;
            gate = {
              ...gate,
              ...(Array.isArray(gate.center) ? { center: nativePointToRender(gate.center, renderTransform) } : {}),
              ...(Array.isArray(gate.tangent) ? { tangent: mirrorPolarVector(gate.tangent, mx) } : {}),
              ...(gBox ? { min: gBox.min, max: gBox.max } : {}),
              ...(Array.isArray(gate.triA)
                ? { triA: gate.triA.map((p) => nativePointToRender(p, renderTransform)) }
                : {}),
              ...(Array.isArray(gate.triB)
                ? { triB: gate.triB.map((p) => nativePointToRender(p, renderTransform)) }
                : {}),
            };
          }
          return {
            ...el,
            points: Array.isArray(el.points)
              ? el.points.map((pt) => nativePointToRender(pt, renderTransform))
              : [],
            gate,
          };
        })
      : [];
    const resetTriangles = courseGraph.resetTriangles instanceof Float32Array
      ? transformTriangleFloatsToWebMirrored(courseGraph.resetTriangles, renderTransform)
      : courseGraph.resetTriangles;
    courseGraph = {
      ...courseGraph,
      elements,
      resetTriangles,
    };
  }

  return {
    ...staticGeometry,
    bounds,
    startPose,
    positions,
    indices,
    meshes,
    courseGraph,
    routeSections,
  };
}

/**
 * Single-source Arena multi-car post-step physics pipeline shared by both
 * headless Judge (`runBattleMatch`) and Dashboard/CLI Replay Studio (`recordReplay`).
 *
 * Executes in native multiplayer speed-stage tick order:
 *   2. Symmetric ascending-slot sequential per-pair `rekart_phys` collisions
 *      (preserving `overlapLatches` on skip gates + dynamic `kartScale` `f218/f21c`)
 *   3. Post-collision slipstream `Draft` (stable peer slot identity, native-origin
 *      `createDraftClock`, `flag1C0`, pre-collision speed, and authoritative public
 *      self-draft fields stamped onto `currentFrame`)
 *   4. `UpdateRankings` (`courseRecord`) + `CatchupVariant1` (`applyCatchupDelta`)
 */
export function stepArenaBattleMultiplayerTick({
  primaryMp,
  carStates = [],
  preCollideSpeedBySlot = null,
  stepDtMs = ARENA_PHYSICS_STEP_DT_MS,
  draftClock,
  onCarFrameUpdated = null,
} = {}) {
  if (!primaryMp || !Array.isArray(carStates) || carStates.length < 2) {
    return { collisionEvents: 0, draftSteps: 0, draftChargingSteps: 0 };
  }

  draftClock.advance(stepDtMs);
  const draftNowMs = draftClock.now();
  const carBySlot = new Map(carStates.map((c, idx) => [getCarSlotIndex(c, idx), c]));
  const dirtyCars = new Set();
  let collisionEvents = 0;
  let draftSteps = 0;
  let draftChargingSteps = 0;

  // 2. Symmetric sequential per-pair native `rekart_phys.wasm` collisions
  //    in ascending room-slot order (preserves overlapLatches on skip gates;
  //    updates each racer's working vel/angvel immediately after each hit).
  const collideRacers = carStates.map((c, idx) => {
    c.frameHitIntensity = 0;
    return {
      slot: getCarSlotIndex(c, idx),
      entity: isCarCollidable14C(c) ? buildCollideEntity(c) : null,
      overlapLatches: c.overlapLatches,
      prevHitIntensity: 0,
    };
  });
  const colResult = resolveSymmetricMultiKartCollisions(primaryMp, collideRacers, {
    disablePingScale: true,
    applyImpulse: (selfSlot, dv, dw) => {
      const target = carBySlot.get(selfSlot);
      const backend = getCarBackend(target);
      if (backend && typeof backend.applyKartImpulse === "function") {
        backend.applyKartImpulse(dv, dw);
      }
    },
  });
  collisionEvents += colResult.totalCollisionEvents;

  for (const rRes of colResult.perRacer) {
    const c = carBySlot.get(rRes.slot);
    if (!c) continue;
    if (c.overlapLatches) {
      for (const lu of rRes.latchUpdates) {
        if (lu.slot >= 0 && lu.slot < c.overlapLatches.length) {
          c.overlapLatches[lu.slot] = lu.latchNext;
        }
      }
    }
    if (!rRes.collided) continue;
    c.collisionCount = (Number(c.collisionCount) || 0) + rRes.collisionCount;
    c.frameHitIntensity = rRes.hitIntensity || 0;
    const backend = getCarBackend(c);
    const refreshed =
      backend && typeof backend.snapshot === "function"
        ? backend.snapshot()
        : null;
    const newVel =
      refreshed && Array.isArray(refreshed.velocity)
        ? refreshed.velocity.slice()
        : (rRes.localAfter ? rRes.localAfter.vel.slice() : c.currentFrame.velocity.slice());
    const newAngVel =
      refreshed && Array.isArray(refreshed.angularVelocity)
        ? refreshed.angularVelocity.slice()
        : (rRes.localAfter ? rRes.localAfter.angvel.slice() : c.currentFrame.angularVelocity.slice());
    const newSpeed =
      refreshed && Number.isFinite(refreshed.speed)
        ? refreshed.speed
        : Math.hypot(newVel[0], newVel[1], newVel[2]);
    const updatedFrame = {
      ...c.currentFrame,
      velocity: newVel,
      angularVelocity: newAngVel,
      forwardSpeed: dot3(newVel, c.currentFrame.forward),
      lateralSpeed: dot3(newVel, c.currentFrame.right),
      speedKmh: newSpeed * 3.6,
    };
    replaceLatestRecordedCarFrame(c, updatedFrame);
    dirtyCars.add(c);
    if (refreshed) {
      c.rawSnapshot = refreshed;
    } else if (c.rawSnapshot) {
      c.rawSnapshot = {
        ...c.rawSnapshot,
        velocity: newVel,
        angularVelocity: newAngVel,
        speed: newSpeed,
      };
    }
  }

  // 3. Post-collision native slipstream Draft (multiplayer speed stage tick order):
  //    stable peer slot identity, strict native clock (`createDraftClock`), `flag1C0`,
  //    and authoritative public self-draft state stamped onto `currentFrame`.
  for (let i = 0; i < carStates.length; i += 1) {
    const self = carStates[i];
    const selfSlot = getCarSlotIndex(self, i);
    if (!self.draftState) {
      self.draftState = { active: false, draftActive: false, chargingVisual: false };
    }
    if (self.finished || self.disqualified || !self.mp || !self.rawSnapshot || self.rawSnapshot.released === false) {
      self.draftState.active = false;
      self.draftState.draftActive = false;
      self.draftState.chargingVisual = false;
      if (self.currentFrame) {
        replaceLatestRecordedCarFrame(self, {
          ...self.currentFrame,
          draftActive: false,
          draftCharging: false,
          draftChargeFrac: 0,
          draftHit: false,
        });
        dirtyCars.add(self);
      }
      continue;
    }
    const selfLocked1C0 = isCarControlLocked1C0(self, false);
    const peers = [];
    for (let j = 0; j < carStates.length; j += 1) {
      if (i === j) continue;
      const other = carStates[j];
      if (!other.rawSnapshot || !Array.isArray(other.rawSnapshot.position)) continue;
      if (other.rawSnapshot.released === false || other.finished || other.disqualified) continue;
      peers.push({
        slot: getCarSlotIndex(other, j),
        pos: other.rawSnapshot.position,
        forward: other.rawSnapshot.forward || [0, -1, 0],
        interactable: !isCarControlLocked1C0(other, false),
      });
    }
    const selfBackend = getCarBackend(self);
    const speedKmh =
      preCollideSpeedBySlot instanceof Map && preCollideSpeedBySlot.has(selfSlot)
        ? preCollideSpeedBySlot.get(selfSlot)
        : resolvePreCollisionSpeedKmh(selfBackend, self.rawSnapshot);
    const draftRes = stepDraftState(
      self.mp,
      {
        pos: self.rawSnapshot.position,
        speedKmh,
        isReset: selfLocked1C0,
        draftTickMs: self.kartMeta ? self.kartMeta.draftTickMs : 0,
      },
      peers,
      draftNowMs,
      DRAFT_STATIC_CONFIG
    );
    self.draftState.active = draftRes.active;
    self.draftState.draftActive = draftRes.draftActive;
    self.draftState.chargingVisual = draftRes.chargingVisual;
    if (draftRes.active) {
      draftSteps += 1;
      self.draftActiveSteps = (Number(self.draftActiveSteps) || 0) + 1;
    }
    if (draftRes.chargingVisual) {
      draftChargingSteps += 1;
      self.draftChargingSteps = (Number(self.draftChargingSteps) || 0) + 1;
    }
    const draftChargeFrac = computeDraftChargeFrac(draftRes, draftNowMs);
    if (self.currentFrame) {
      replaceLatestRecordedCarFrame(self, {
        ...self.currentFrame,
        draftActive: Boolean(draftRes.active),
        draftCharging: Boolean(draftRes.chargingVisual),
        draftChargeFrac,
        draftHit: Boolean(draftRes.hitThisFrame),
      });
      dirtyCars.add(self);
    }
  }

  // 4. Native `UpdateRankings` (`courseRecord`) + `CatchupVariant1` (`applyCatchupDelta`)
  //    when racers carry valid C course records (v5 course blob tracks).
  const courseRecords = carStates.map((c) => readCarCourseRecord(c));
  const allHaveValidRecords = courseRecords.every((rec) => rec !== null);
  if (allHaveValidRecords && carStates.length <= MAX_BATTLE_SLOTS) {
    const liveEntries = carStates.map((c, idx) => {
      const rec = courseRecords[idx];
      return {
        slotId: getCarSlotIndex(c, idx),
        finishTimeMs: c.finished && c.finishTimeMs > 0 ? c.finishTimeMs : 0,
        passCount: c.disqualified ? -1 : rec.counter,
        sectionIndex: c.disqualified ? 0 : rec.sectionId,
        segProgress: c.disqualified ? 0 : rec.progress,
      };
    });
    const liveRanks = sortRaceRankings(primaryMp, liveEntries);
    let leaderIdx = -1;
    for (let idx = 0; idx < carStates.length; idx += 1) {
      if (!carStates[idx].disqualified && liveRanks[idx] === 1) {
        leaderIdx = idx;
        break;
      }
    }
    if (leaderIdx >= 0) {
      const leaderArc = courseRecords[leaderIdx].totalArc;
      for (let idx = 0; idx < carStates.length; idx += 1) {
        const c = carStates[idx];
        const backend = getCarBackend(c);
        if (c.finished || c.disqualified || !backend || typeof backend.applyCatchupDelta !== "function") {
          continue;
        }
        const isLeader = idx === leaderIdx;
        backend.applyCatchupDelta(leaderArc, courseRecords[idx].totalArc, isLeader, 1);
      }
    }
  }

  if (typeof onCarFrameUpdated === "function") {
    for (const c of dirtyCars) {
      onCarFrameUpdated(c);
    }
  }

  return { collisionEvents, draftSteps, draftChargingSteps };
}

/**
 * Execute a multi-car (1..8) lockstep race with 1-Car-1-Sandbox process isolation,
 * unified `8 ms` (`125 Hz`) physics frames + per-car self-chosen decision stride
 * (`decisionStepDtMs` = positive multiple of `8 ms`, default `16 ms` for model submissions),
 * optional Plackett-Luce rating update, real `.ksv` / `.ksvx` export, and hardcoded `whitelistEgress`.
 */
export async function runBattleMatch({
  runId = `run_${Date.now()}`,
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  boardKey = "battle_pool",
  track = null,
  mirroredTrack = null,
  racers = [],
  stepDtMs = ARENA_PHYSICS_STEP_DT_MS,
  maxSteps = arenaDurationMsToSteps(2880, stepDtMs),
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  firstStepTimeoutMs = 160,
  initTimeoutMs = 8000,
  stepConcurrency = null,
  kartsimPath = null,
  kartsimModule = null,
  kart = null,
  exportKsv = true,
  exportKsvx = false,
  postFinishCoastMs = ARENA_POST_FINISH_COAST_MS,
  ratingsByTeam = {},
  extraLeakedFieldsForTest = null,
  includeTraceDiagnostics = false,
} = {}) {
  assertSupportedArenaEngineId(engineId);
  if (!Array.isArray(racers) || racers.length < 1 || racers.length > MAX_BATTLE_SLOTS) {
    throw new Error(`race-runner: expected 1..${MAX_BATTLE_SLOTS} racers`);
  }

  for (const r of racers) {
    if (r && r.engineId !== undefined) {
      assertSameEngineLeaderboard({ engineId }, { engineId: r.engineId });
    }
  }

  const activeTrack = track || buildSyntheticArenaTrack();
  const activeTrackIsNative = !hasNonIdentityTrackTransform(activeTrack.transform);
  const resolvedRenderTransform =
    (mirroredTrack &&
      hasNonIdentityTrackTransform(mirroredTrack.transform) &&
      normalizeTrackTransformOption(mirroredTrack.transform)) ||
    (hasNonIdentityTrackTransform(activeTrack.renderTransform) &&
      normalizeTrackTransformOption(activeTrack.renderTransform)) ||
    null;
  let sharedMirroredStaticGeometry = null;
  const resolveMirroredStaticGeometry = (fallbackEngine) => {
    if (sharedMirroredStaticGeometry) return sharedMirroredStaticGeometry;
    if (mirroredTrack && mirroredTrack.staticGeometry) {
      sharedMirroredStaticGeometry = mirroredTrack.staticGeometry;
      return sharedMirroredStaticGeometry;
    }
    if (typeof activeTrack.getMirroredStaticGeometry === "function") {
      sharedMirroredStaticGeometry = activeTrack.getMirroredStaticGeometry();
      if (sharedMirroredStaticGeometry) return sharedMirroredStaticGeometry;
    }
    const baseGeom =
      (fallbackEngine && typeof fallbackEngine.getStaticGeometry === "function"
        ? fallbackEngine.getStaticGeometry()
        : null) || activeTrack.staticGeometry || null;
    sharedMirroredStaticGeometry = transformStaticTrackWorldToWebMirrored(
      baseGeom,
      resolvedRenderTransform
    );
    return sharedMirroredStaticGeometry;
  };
  const leaderboardId = resolveArenaLeaderboardId(engineId, boardKey);
  const gridPoses = generateBattleStartGrid(activeTrack.startPose, racers.length);
  const activeTrackIdStr = String(activeTrack.id || activeTrack.trackId || "arena_floor");
  const matchAppearances = resolveArenaMatchAppearances(
    racers.map((r, idx) => {
      const prefs = resolveRacerPreferredAppearance(r);
      const resolvedKartId = String(
        r.kartId || (r.kart && r.kart.id) || (kart && kart.id) || "demo_kart"
      );
      return {
        team: String(r.teamId || r.racerId || `team_${idx}`),
        label: String(r.racerId || r.teamId || `car_${idx}`),
        kartId: resolvedKartId,
        driverId: prefs.driverId,
        officialColorId: prefs.officialColorId,
      };
    }),
    {
      mode: racers.length > 1 ? "battle" : "tt",
      seed: `${runId}:${activeTrackIdStr}`,
      driverPool: resolveOptionalMainDriverPool(),
      resolveLinkedDriver: resolveOptionalLinkedDriver,
    }
  );

  const carStates = [];
  let resolvedEngineSha256 = "";
  let collisionEvents = 0;
  let draftSteps = 0;
  let draftChargingSteps = 0;

  try {
    // Initialize one independent engine instance + one isolated OS sandbox process per car.
    for (let i = 0; i < racers.length; i += 1) {
      const r = racers[i];
      const slotIndex = Number.isInteger(r.slotIndex) ? r.slotIndex : i;
      const draftState = { active: false, draftActive: false, chargingVisual: false };
      const {
        engine,
        initialFrame,
        rawSnapshot,
        engineSha256,
        mp,
        kartMeta,
        vehicleSpec,
        resolvedStartPose,
      } = await createConfiguredCarEngine({
        engineId,
        track: activeTrack,
        slotIndex,
        customStartPose: r.startPose || null,
        fallbackGridPose: gridPoses[i],
        draftState: racers.length > 1 ? draftState : null,
        kart: r.kart || kart,
        kartId: r.kartId || (r.kart && r.kart.id) || (kart && kart.id) || null,
        dualBoostAuto: resolveRacerDualBoostAuto(r),
        stepDtMs,
        kartsimPath,
        kartsimModule,
      });
      if (!resolvedEngineSha256 && engineSha256) {
        resolvedEngineSha256 = engineSha256;
      }

      const racerCoordinateFrame = resolveRacerCoordinateFrame(r);
      const useWebMirroredBoundary =
        racerCoordinateFrame === COORDINATE_FRAME_WEB_MIRRORED &&
        activeTrackIsNative &&
        Boolean(resolvedRenderTransform);
      let queryProvider;
      if (useWebMirroredBoundary) {
        const mirroredGeom = resolveMirroredStaticGeometry(engine);
        const mirroredQueryEngine = createSandboxWorldQueryEngine(mirroredGeom);
        const syncMirroredDynamicWorld = () => {
          if (engine.obstacleRuntime && typeof engine.getDynamicWorld === "function") {
            const rawDyn = engine.getDynamicWorld({ includeObstacleTriangles: true });
            mirroredQueryEngine.setDynamicWorld(
              mapNativeDynamicWorldToWebMirrored(rawDyn, resolvedRenderTransform, [])
            );
          }
        };
        queryProvider = {
          queryRaysBatch: (origins, dirs, maxDist, flags) => {
            syncMirroredDynamicWorld();
            return mirroredQueryEngine.queryRaysBatch(origins, dirs, maxDist, flags);
          },
          queryHeightfieldBatch: (points, opts) => {
            syncMirroredDynamicWorld();
            return mirroredQueryEngine.queryHeightfieldBatch(points, opts);
          },
          queryCourseNearest: (pt) => mirroredQueryEngine.queryCourseNearest(pt),
          getStaticGeometry: () => mirroredQueryEngine.getStaticGeometry(),
        };
      } else {
        queryProvider = {
          queryRaysBatch: (origins, dirs, maxDist, flags) =>
            engine.queryRaysBatch(origins, dirs, maxDist, flags),
          queryHeightfieldBatch: (points, opts) =>
            engine.queryHeightfieldBatch(points, opts),
          queryCourseNearest: (pt) =>
            engine.queryCourseNearest(pt),
          getStaticGeometry: () =>
            engine.getStaticGeometry(),
        };
      }

      const sandbox = await createCarSandbox({
        carId: String(r.racerId || r.teamId || `car_${i}`),
        slotIndex,
        botSpec: r.botSpec || { kind: "builtin", policy: "straight" },
        kartMeta: { id: String(r.kartId || "demo_kart") },
        vehicleSpec,
        trackSummary: { trackId: activeTrack.id || activeTrack.trackId, laps: activeTrack.laps || 1 },
        queryProvider,
        stepTimeoutMs: r.stepTimeoutMs !== undefined ? r.stepTimeoutMs : stepTimeoutMs,
        firstStepTimeoutMs:
          r.firstStepTimeoutMs !== undefined ? r.firstStepTimeoutMs : firstStepTimeoutMs,
        initTimeoutMs,
      });

      const initialNormalized = {
        ...initialFrame,
        timeMs: 0,
        ...(engineId === ARENA_ENGINE_IDS.PRIMARY && racers.length > 1
          ? { draftActive: false, draftCharging: false, draftChargeFrac: 0, draftHit: false }
          : {}),
      };

      const halfExtents =
        vehicleSpec && Array.isArray(vehicleSpec.halfExtents)
          ? vehicleSpec.halfExtents.slice(0, 3)
          : kartMeta && Array.isArray(kartMeta.halfExtents)
            ? kartMeta.halfExtents.slice(0, 3)
            : [0.754264, 1.095991, 0.7];

      const decisionStepDtMs = resolveRacerDecisionStepDtMs(r, stepDtMs);
      const decisionStride = computeArenaDecisionStride(decisionStepDtMs, stepDtMs);
      const isMultiplayerBattle = Boolean(engineId === ARENA_ENGINE_IDS.PRIMARY && racers.length > 1);
      const initialVisualWord = packCarVisualStateWord(
        rawSnapshot,
        initialNormalized,
        isMultiplayerBattle
      );

      carStates.push({
        index: i,
        slotIndex,
        racerId: String(r.racerId || r.teamId || `car_${i}`),
        teamId: String(r.teamId || r.racerId || `team_${i}`),
        kartId: String(r.kartId || (r.kart && r.kart.id) || (kart && kart.id) || "demo_kart"),
        driverId: matchAppearances[i].driverId,
        driverSource: matchAppearances[i].driverSource,
        officialColorId: matchAppearances[i].officialColorId,
        coordinateFrame: racerCoordinateFrame,
        useWebMirroredBoundary,
        renderTransform: useWebMirroredBoundary ? resolvedRenderTransform : null,
        decisionStepDtMs,
        decisionStride,
        lastActionMask: 0,
        decisionMasks: [],
        modelDecisionMasks: [],
        decisionPositions: [],
        decisionStepsExecuted: 0,
        engine,
        mp,
        kartMeta,
        vehicleSpec,
        halfExtents,
        draftState,
        overlapLatches: new Uint32Array(MAX_BATTLE_SLOTS),
        frameHitIntensity: 0,
        windowDraftHit: false,
        collisionCount: 0,
        draftActiveSteps: 0,
        draftChargingSteps: 0,
        rawSnapshot,
        resolvedStartPose,
        sandbox,
        currentFrame: initialNormalized,
        frames: [initialNormalized],
        webVisualStates: [initialVisualWord],
        masks: [0],
        distanceMeters: 0,
        finished: false,
        finishTimeMs: null,
        disqualified: false,
        violation: null,
        lastPos: initialNormalized.position.slice(),
      });
    }

    const primaryMp =
      engineId === ARENA_ENGINE_IDS.PRIMARY
        ? (carStates.find((c) => c.mp)?.mp || null)
        : null;
    const enableMultiplayerPhysics = Boolean(
      engineId === ARENA_ENGINE_IDS.PRIMARY && primaryMp && carStates.length > 1
    );
    const draftClock = createDraftClock();
    const finishCountdownMs = BATTLE_FINISH_COUNTDOWN_MS;
    let firstFinishTimeMs = null;
    let raceoverDeadlineMs = null;

    // Lockstep simulation loop at unified physics frame (`stepDtMs`, default 8 ms / 125 Hz)
    // with per-car decision stride (`decisionStride = decisionStepDtMs / stepDtMs`).
    // Matches native multiplayer speed stage tick order:
    //   1. local kart update (all active cars step)
    //   2. kart-kart collision (symmetric ascending-slot sequential per-pair collisions)
    //   3. `Draft` (stable slot + strict native clock + flag1C0)
    //   4. `UpdateRankings` (`courseRecord`) + `CatchupVariant1` (`applyCatchupDelta`)
    //   5. 10s `raceover` finish countdown gate
    for (let stepIdx = 0; stepIdx < maxSteps; stepIdx += 1) {
      const activeCars = carStates.filter((c) => !c.finished && !c.disqualified);
      if (activeCars.length === 0) break;

      const publicFramesByCar = carStates.map((c) => ({
        slotIndex: c.slotIndex,
        position: c.currentFrame.position,
        orientation: c.currentFrame.orientation,
        velocity: c.currentFrame.velocity,
        speedKmh: c.currentFrame.speedKmh,
        lap: c.currentFrame.lap,
        lapProgress: c.currentFrame.lapProgress,
        finished: c.finished,
        halfExtents: c.halfExtents,
      }));

      // Step ONLY active cars due for a decision on this physics frame in bounded
      // concurrency chunks (default <= 4 workers at once for >4-car battles so an
      // 8-car container never oversubscribes vCPUs + parent event loop and triggers
      // false STEP_TIMEOUT DQs). Every car still receives the exact same
      // pre-step `publicFramesByCar` snapshot for deterministic lockstep parity.
      const decisionCars = activeCars.filter((c) => stepIdx % c.decisionStride === 0);
      const effectiveStepConcurrency =
        Number.isFinite(Number(stepConcurrency)) && Number(stepConcurrency) >= 1
          ? Math.trunc(Number(stepConcurrency))
          : (carStates.length > 4 ? 4 : Math.max(1, decisionCars.length));
      const decisionOutcomeByCar = new Map();
      for (let chunkStart = 0; chunkStart < decisionCars.length; chunkStart += effectiveStepConcurrency) {
        const chunk = decisionCars.slice(chunkStart, chunkStart + effectiveStepConcurrency);
        const chunkResults = await Promise.allSettled(
          chunk.map((c) => {
            const opponents = publicFramesByCar.filter((p) => p.slotIndex !== c.slotIndex);
            const sub = (c.sandbox && c.sandbox.subscribe) || {};
            const dynamicWorld =
              typeof c.engine.getDynamicWorld === "function"
                ? c.engine.getDynamicWorld({
                    includeObstacleTriangles: Boolean(sub.dynamicObstacleTriangles),
                    includeMovableSurfaces: sub.movableSurfaces !== false,
                    includeEventZones: sub.eventZones !== false,
                    opponents,
                  })
                : null;
            // Insulate model from underlying physics step by passing its declared decisionStepDtMs
            // and OR-latching any 8 ms substep slipstream `draftHit` across the decision window.
            const modelFrame = {
              ...c.currentFrame,
              stepDtMs: c.decisionStepDtMs,
              ...(enableMultiplayerPhysics
                ? { draftHit: Boolean(c.currentFrame.draftHit || c.windowDraftHit) }
                : {}),
            };
            c.windowDraftHit = false;
            if (c.useWebMirroredBoundary && c.renderTransform) {
              const mirroredOpponents = mapNativeOpponentsToWebMirrored(opponents, c.renderTransform);
              const mirroredDynamicWorld = dynamicWorld
                ? mapNativeDynamicWorldToWebMirrored(dynamicWorld, c.renderTransform, mirroredOpponents)
                : null;
              const mirroredFrame = mapNativePublicFrameToWebMirrored(modelFrame, c.renderTransform);
              return c.sandbox.step(mirroredFrame, mirroredOpponents, mirroredDynamicWorld);
            }
            return c.sandbox.step(modelFrame, opponents, dynamicWorld);
          })
        );
        for (let d = 0; d < chunk.length; d += 1) {
          decisionOutcomeByCar.set(chunk[d], chunkResults[d]);
        }
      }

      const simTimeMs = (stepIdx + 1) * stepDtMs;
      const steppedThisTick = [];
      const preCollideSpeedBySlot = enableMultiplayerPhysics ? new Map() : null;
      for (let k = 0; k < activeCars.length; k += 1) {
        const c = activeCars[k];
        let mask = c.lastActionMask;
        if (decisionOutcomeByCar.has(c)) {
          const outcome = decisionOutcomeByCar.get(c);
          if (outcome.status === "fulfilled") {
            // Note on 7-bit control mask polarity (`H4` white-box invariant):
            // In `web-mirrored` Time Trial (`b.isTrackMirrored() === true`), `decodeArenaInputMaskToRekartPhys`
            // already inverts `steer` (`LEFT -> -1, RIGHT -> +1`) to cancel the X-reflected track geometry
            // (`x_mir = centerX - x_nat`), so bit `LEFT (1<<2)` and bit `RIGHT (1<<3)` already represent
            // true driver-seat left/right in BOTH `web-mirrored` and `native` engines (`(-1)*(-1) = +1`).
            // Passing `rawModelMask` directly into the `native` engine yields 0-deviation trajectory & steerAngleRad parity.
            const rawModelMask = outcome.value.mask;
            mask = rawModelMask;
            c.lastActionMask = mask;
            c.decisionStepsExecuted += 1;
            if (includeTraceDiagnostics) {
              c.modelDecisionMasks.push(rawModelMask);
              c.decisionMasks.push(mask);
              c.decisionPositions.push(c.currentFrame.position.slice());
            }
          } else {
            const err = outcome.reason;
            c.disqualified = true;
            c.violation =
              err instanceof SandboxViolationError
                ? {
                    code: err.code,
                    message: err.message,
                    ...(err.details && typeof err.details === "object"
                      ? { details: { ...err.details } }
                      : {}),
                  }
                : { code: "SANDBOX_ERROR", message: String((err && err.message) || "unknown error") };
            continue;
          }
        }

        const nextFrame = c.engine.step(stepDtMs, mask);
        const stampedFrame = {
          ...nextFrame,
          timeMs: simTimeMs,
          ...(enableMultiplayerPhysics
            ? { draftActive: false, draftCharging: false, draftChargeFrac: 0, draftHit: false }
            : {}),
        };
        const dx = stampedFrame.position[0] - c.lastPos[0];
        const dy = stampedFrame.position[1] - c.lastPos[1];
        const dz = stampedFrame.position[2] - c.lastPos[2];
        c.distanceMeters += Math.hypot(dx, dy, dz);
        c.lastPos = stampedFrame.position.slice();
        c.currentFrame = stampedFrame;
        c.frames.push(stampedFrame);
        c.masks.push(mask);
        if (c.engine.backend && typeof c.engine.backend.snapshot === "function") {
          c.rawSnapshot = c.engine.backend.snapshot();
        }
        if (preCollideSpeedBySlot) {
          preCollideSpeedBySlot.set(
            c.slotIndex,
            resolvePreCollisionSpeedKmh(c.engine.backend, c.rawSnapshot)
          );
        }
        steppedThisTick.push(c);

        if (checkCarFinished(stampedFrame, c.distanceMeters, activeTrack)) {
          c.finished = true;
          c.finishTimeMs = simTimeMs;
          if (firstFinishTimeMs === null) {
            firstFinishTimeMs = simTimeMs;
            raceoverDeadlineMs = firstFinishTimeMs + finishCountdownMs;
          }
        }
      }

      if (enableMultiplayerPhysics && steppedThisTick.length > 0) {
        const tickRes = stepArenaBattleMultiplayerTick({
          primaryMp,
          carStates,
          preCollideSpeedBySlot,
          stepDtMs,
          draftClock,
        });
        collisionEvents += tickRes.collisionEvents;
        draftSteps += tickRes.draftSteps;
        draftChargingSteps += tickRes.draftChargingSteps;
        for (const c of steppedThisTick) {
          if (c.currentFrame && c.currentFrame.draftHit) {
            c.windowDraftHit = true;
          }
        }
      }

      for (let k = 0; k < steppedThisTick.length; k += 1) {
        const c = steppedThisTick[k];
        c.webVisualStates.push(
          packCarVisualStateWord(c.rawSnapshot, c.currentFrame, enableMultiplayerPhysics)
        );
      }

      // 5. Official 10s `raceover` finish countdown gate after first finisher
      if (raceoverDeadlineMs !== null && simTimeMs >= raceoverDeadlineMs) {
        break;
      }
    }

    // Build deterministic standings using native `rekart_phys` `sortRaceRankings`
    // preferring authoritative C `courseRecord` (`counter`, `sectionId`,
    // `progress`) on real tracks and falling back to `distanceMeters` only on
    // synthetic tracks without a v5 course blob.
    let sorted;
    if (primaryMp && carStates.length <= MAX_BATTLE_SLOTS) {
      const finalCourseRecords = carStates.map((c) => readCarCourseRecord(c));
      const useCourseRecords = finalCourseRecords.every((rec) => rec !== null);
      const rankEntries = carStates.map((c, idx) => {
        if (useCourseRecords) {
          const rec = finalCourseRecords[idx];
          return {
            slotId: c.slotIndex,
            finishTimeMs: c.finished && c.finishTimeMs > 0 ? c.finishTimeMs : 0,
            passCount: c.disqualified ? -1 : rec.counter,
            sectionIndex: c.disqualified ? 0 : rec.sectionId,
            segProgress: c.disqualified ? 0 : rec.progress,
          };
        }
        const distWhole = Math.max(0, Math.floor(c.distanceMeters));
        const distFrac = Math.max(0, c.distanceMeters - distWhole);
        return {
          slotId: c.slotIndex,
          finishTimeMs: c.finished && c.finishTimeMs > 0 ? c.finishTimeMs : 0,
          passCount: c.disqualified
            ? -1
            : c.finished
              ? Math.max(1, Number(activeTrack.laps) || 1) + 1
              : Math.max(0, Number(c.currentFrame.lap) || 0),
          sectionIndex: c.disqualified ? 0 : distWhole,
          segProgress: c.disqualified ? 0 : distFrac,
        };
      });
      const nativeRanks = sortRaceRankings(primaryMp, rankEntries);
      const indexed = carStates.map((c, idx) => ({
        car: c,
        nativeRank: nativeRanks[idx] || idx + 1,
      }));
      indexed.sort((a, b) => {
        if (a.car.finished !== b.car.finished) return a.car.finished ? -1 : 1;
        if (a.car.finished && b.car.finished && a.car.finishTimeMs !== b.car.finishTimeMs) {
          return a.car.finishTimeMs - b.car.finishTimeMs;
        }
        if (a.car.disqualified !== b.car.disqualified) return a.car.disqualified ? 1 : -1;
        if (a.nativeRank !== b.nativeRank) return a.nativeRank - b.nativeRank;
        return b.car.distanceMeters - a.car.distanceMeters;
      });
      sorted = indexed.map((entry) => entry.car);
    } else {
      sorted = carStates.slice().sort((a, b) => {
        if (a.finished && !b.finished) return -1;
        if (!a.finished && b.finished) return 1;
        if (a.finished && b.finished) {
          if (a.finishTimeMs !== b.finishTimeMs) return a.finishTimeMs - b.finishTimeMs;
          return b.distanceMeters - a.distanceMeters;
        }
        if (a.disqualified !== b.disqualified) return a.disqualified ? 1 : -1;
        return b.distanceMeters - a.distanceMeters;
      });
    }

    const finishersCount = sorted.filter((c) => c.finished).length;
    const standings = sorted.map((c, idx) => ({
      rank: c.finished ? idx + 1 : finishersCount + 1,
      racerId: c.racerId,
      teamId: c.teamId,
      slotIndex: c.slotIndex,
      finishTimeMs: c.finished ? c.finishTimeMs : null,
      dnf: !c.finished,
      lapsCompleted: c.finished
        ? (activeTrack.laps || 1)
        : Math.max(
            0,
            activeTrack.railBlobBytes
              ? (Number(c.currentFrame.lap) || 0) - 1
              : (Number(c.currentFrame.lap) || 0)
          ),
      distanceMeters: Number(c.distanceMeters.toFixed(3)),
      ...(isValidArenaModelStepDtMs(c.decisionStepDtMs)
        ? { decisionStepDtMs: Math.trunc(Number(c.decisionStepDtMs)) }
        : {}),
    }));

    const finishTimesMs = {};
    for (const s of standings) {
      finishTimesMs[s.racerId] = s.finishTimeMs;
    }

    let ratingDeltas = [];
    const uniqueTeamIds = new Set(
      standings.map((s) => String((s && s.teamId) || "").trim()).filter(Boolean)
    );
    if (standings.length >= 2 && uniqueTeamIds.size >= 2) {
      ratingDeltas = updatePlackettLuceRatings(
        standings.map((s) => ({
          teamId: s.teamId,
          rank: s.rank,
          dnf: s.dnf,
          engineId,
          rating:
            ratingsByTeam[s.teamId] !== null &&
            ratingsByTeam[s.teamId] !== undefined &&
            Number.isFinite(Number(ratingsByTeam[s.teamId]))
              ? Number(ratingsByTeam[s.teamId])
              : DEFAULT_INITIAL_RATING,
        })),
        { engineId }
      );
    }

    // Export official-client-compatible `.ksv` replay via single-source `exportRaceToKsv`.
    let ksvBytes = null;
    let ksvInfo = null;
    const effectiveStandingStart =
      engineId === ARENA_ENGINE_IDS.PRIMARY && Boolean(activeTrack && activeTrack.fromByoaPack);
    if (exportKsv) {
      const playableCars = carStates.filter((c) => c.frames.length >= 2);
      if (playableCars.length > 0) {
        const activeTransform = activeTrack && activeTrack.transform ? { ...activeTrack.transform } : null;
        const ghostRecords = playableCars.map((c) =>
          buildGhostRecordFromFrames({
            trackId: activeTrack.id || activeTrack.trackId,
            kartId: c.kartId,
            driverId: c.driverId,
            officialColorId: c.officialColorId,
            physicsBackend: engineId,
            frames: c.frames,
            masks: c.masks,
            stepDtMs,
            riderName: c.racerId,
            trackTransform: activeTransform,
            standingStart: effectiveStandingStart,
          })
        );
        const encoded = exportRaceToKsv(ghostRecords, {
          trackId: activeTrack.id || activeTrack.trackId,
          trackTransform: activeTransform,
          title: `ReKart Arena ${runId}`,
          description: `engine=${engineId} sha=${resolvedEngineSha256.slice(0, 12)}`,
          playerNames: playableCars.map((c) => c.racerId),
        });
        ksvBytes = encoded.bytes;
        ksvInfo = {
          rawLen: encoded.rawLen,
          byteLen: encoded.bytes.length,
          version: encoded.version,
          racerCount: encoded.racerCount,
          headerPlayerHash: encoded.headerPlayerHash,
          dataIntegrityHash: encoded.dataIntegrityHash,
          bestTimeMs: encoded.bestTimeMs,
          countdownMs: encoded.countdownMs,
        };
      }
    }

    let ksvxDoc = null;
    if (exportKsvx) {
      if (Number(postFinishCoastMs) > 0) {
        for (const c of carStates) {
          if (!c.finished || c.disqualified || !(Number(c.finishTimeMs) > 0)) continue;
          const coast = recordPostFinishCoastSteps({
            engine: c.engine,
            startSimTimeMs: c.finishTimeMs,
            stepDtMs,
            coastDurationMs: postFinishCoastMs,
            includeMpFields: enableMultiplayerPhysics,
          });
          c.coastFrames = coast.coastFrames;
          c.coastWebVisualStates = coast.coastWebVisualStates;
          c.coastMasks = coast.coastMasks;
        }
      }
      const singleTtDualBoostAuto =
        carStates.length === 1 && racers.length === 1
          ? resolveRacerDualBoostAuto(racers[0])
          : null;
      ksvxDoc = buildKsvxDocFromCarStates({
        runId,
        mode: carStates.length > 1 ? "battle" : "tt",
        engineId,
        engineSha256: resolvedEngineSha256,
        track: activeTrack,
        carStates,
        standings,
        stepDtMs,
        boardKey,
        ...(typeof singleTtDualBoostAuto === "boolean"
          ? { dualBoostAuto: singleTtDualBoostAuto }
          : {}),
        standingStart: effectiveStandingStart,
        collisionEvents,
        draftSteps,
      });
    }

    const rawEgressCandidate = {
      runId,
      engineId,
      engineSha256: resolvedEngineSha256,
      leaderboardId,
      finishTimesMs,
      standings,
      ratingDeltas,
      ksvBytes,
      ksvxDoc,
      ...(extraLeakedFieldsForTest && typeof extraLeakedFieldsForTest === "object"
        ? extraLeakedFieldsForTest
        : {}),
    };

    const egress = whitelistEgress(rawEgressCandidate);

    // Close sandboxes cleanly before snapshotting diagnostics so in-sandbox query stats flush.
    await Promise.allSettled(carStates.map((c) => c.sandbox.close()));

    const diagnostics = {
      trackId: activeTrack.id || activeTrack.trackId,
      collisionEvents,
      draftSteps,
      draftChargingSteps,
      multiplayerPhysicsActive: enableMultiplayerPhysics,
      ksvInfo,
      sandboxes: carStates.map((c) => ({
        racerId: c.racerId,
        teamId: c.teamId,
        slotIndex: c.slotIndex,
        coordinateFrame: c.coordinateFrame,
        decisionStepDtMs: c.decisionStepDtMs,
        decisionStride: c.decisionStride,
        decisionStepsExecuted: c.decisionStepsExecuted,
        finished: c.finished,
        disqualified: c.disqualified,
        violation: c.violation,
        framesRecorded: c.frames.length,
        distanceMeters: Number(c.distanceMeters.toFixed(3)),
        collisionCount: c.collisionCount,
        draftActiveSteps: c.draftActiveSteps,
        draftChargingSteps: c.draftChargingSteps,
        finalPosition: c.currentFrame.position.slice(),
        finalVelocity: c.currentFrame.velocity.slice(),
        stats: c.sandbox.stats,
        ...(includeTraceDiagnostics
          ? {
              resolvedStartPose: c.resolvedStartPose,
              actionMasks: c.masks.slice(1),
              positions: c.frames.slice(1).map((f) => f.position.slice()),
              decisionMasks: c.decisionMasks.slice(),
              modelDecisionMasks: c.modelDecisionMasks.slice(),
              decisionPositions: c.decisionPositions.slice(),
            }
          : {}),
      })),
    };

    return { egress, diagnostics };
  } finally {
    await Promise.allSettled(carStates.map((c) => c.sandbox.close()));
    for (const c of carStates) {
      try {
        c.engine.dispose();
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}

/**
 * Execute a Single-Track or Multi-Track Offline Time Trial using Hardest-First Fail-Fast.
 * Any single track DNF / sandbox violation immediately aborts remaining tracks.
 *
 * Also executes a lightweight perturbation probe on the first evaluated track
 * (`+0.45 m` lateral offset, `+2.5 deg` yaw, capped to `min(maxSteps, probeCap)`
 * from the full-track duration-derived probe budget)
 * to emit an objective `tasClassification` tag without ever rejecting or altering
 * the official Time Trial score.
 */
/**
 * Execute a deterministic, unrestricted-frequency open-loop TAS input timeline
 * (`dtMs >= 1` integer ms fixed or variable + ordered intra-step `actionEvents`)
 * on a single official Time Trial track without spawning any ONNX/sampler sandbox.
 */
function obsNodeHasPhysicsGeometry(node) {
  if (!node || typeof node !== "object") return false;
  if (
    (node.collidable === true || (typeof node.eventName === "string" && node.eventName.length > 0)) &&
    Number.isInteger(node.geoId) &&
    node.geoId >= 0
  ) {
    return true;
  }
  if (Array.isArray(node.children)) {
    for (let i = 0; i < node.children.length; i += 1) {
      if (obsNodeHasPhysicsGeometry(node.children[i])) return true;
    }
  }
  return false;
}

export function trackHasDynamicScenePhysics(track, engine = null) {
  if (track && typeof track === "object") {
    if (Array.isArray(track.movableTrackMeshes) && track.movableTrackMeshes.length > 0) {
      return true;
    }
  }
  const obsList =
    track && track.obsData && Array.isArray(track.obsData.obstacles)
      ? track.obsData.obstacles
      : null;
  if (engine && engine.obstacleRuntime) {
    const rt = engine.obstacleRuntime;
    if ((Number(rt.movableTriangleCount) || 0) > 0) return true;
    if (
      ((Number(rt.collidableTriangleCount) || 0) > 0 || (Number(rt.eventTriangleCount) || 0) > 0) &&
      obsList &&
      obsList.some((o) => Boolean(o && o.animated))
    ) {
      return true;
    }
  }
  if (!obsList) return false;
  return obsList.some(
    (o) =>
      Boolean(
        o &&
          o.animated &&
          (Number(o.collidableTriangles) > 0 || o.ob || obsNodeHasPhysicsGeometry(o.root))
      )
  );
}

export async function runTasReplayTrack({
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  track,
  racer = { racerId: "tas_racer", teamId: "tas_team" },
  timeline,
  dualBoostAuto = null,
  preGoSettleMs = undefined,
  sceneClockAtGoMs = undefined,
  refGoQuatWxyz = undefined,
  refGoQuatMirrored = undefined,
  kart = null,
  kartsimPath = null,
  kartsimModule = null,
  exportKsv = true,
  exportKsvx = false,
  postFinishCoastMs = ARENA_POST_FINISH_COAST_MS,
  runId = "tas_run",
  boardKey = "single_tt",
  maxEvalWallMs = ARENA_LIMITS.TAS_MAX_EVAL_WALL_MS,
} = {}) {
  assertSupportedArenaEngineId(engineId);
  if (!track || typeof track !== "object") {
    throw new Error("race-runner: runTasReplayTrack requires a valid track object");
  }
  const steps = Array.isArray(timeline && timeline.steps) ? timeline.steps : [];
  if (steps.length === 0) {
    return {
      finished: false,
      dnf: true,
      finishTimeMs: null,
      distanceMeters: 0,
      finalLap: 0,
      stepsExecuted: 0,
      simTimeMs: 0,
      evalWallMs: 0,
      engineSha256: "",
      ksvBytes: null,
      ksvxDoc: null,
      reason: "TAS_REPLAY_NO_STEPS",
    };
  }

  const initStepDtMs =
    Number.isInteger(timeline.stepDtMs) && timeline.stepDtMs > 0
      ? timeline.stepDtMs
      : (Number.isInteger(timeline.minStepDtMs) && timeline.minStepDtMs > 0 ? timeline.minStepDtMs : ARENA_STEP_DT_MS);
  const hasMirrorX = Boolean(track.transform && track.transform.mirrorX);
  const rawRefQuat =
    refGoQuatWxyz !== undefined
      ? refGoQuatWxyz
      : (timeline && Array.isArray(timeline.refGoQuatWxyz) ? timeline.refGoQuatWxyz : null);
  const isRefMirrored =
    refGoQuatMirrored !== undefined
      ? Boolean(refGoQuatMirrored)
      : Boolean(timeline && timeline.refGoQuatMirrored);
  const alignedRefQuat =
    Array.isArray(rawRefQuat) && rawRefQuat.length >= 4
      ? mirrorOrientationQuat(rawRefQuat, isRefMirrored !== hasMirrorX)
      : null;

  const hasDynamicSceneForInit = trackHasDynamicScenePhysics(track);
  const explicitPreGoSettleMs =
    preGoSettleMs !== undefined && preGoSettleMs !== null
      ? preGoSettleMs
      : (racer && Number.isInteger(racer.preGoSettleMs)
          ? racer.preGoSettleMs
          : (timeline && Number.isInteger(timeline.preGoSettleMs) ? timeline.preGoSettleMs : undefined));
  const explicitSceneClockAtGoMs =
    sceneClockAtGoMs !== undefined && sceneClockAtGoMs !== null
      ? sceneClockAtGoMs
      : (racer && Number.isInteger(racer.sceneClockAtGoMs)
          ? racer.sceneClockAtGoMs
          : (timeline && Number.isInteger(timeline.sceneClockAtGoMs) ? timeline.sceneClockAtGoMs : undefined));
  const initialSceneClockAtGoMs =
    explicitSceneClockAtGoMs !== undefined
      ? explicitSceneClockAtGoMs
      : (hasDynamicSceneForInit && explicitPreGoSettleMs !== undefined
          ? explicitPreGoSettleMs
          : undefined);

  const {
    engine,
    initialFrame,
    rawSnapshot,
    engineSha256,
    resolvedStartPose,
    settleProbe,
  } = await createConfiguredCarEngine({
    engineId,
    track,
    slotIndex: 0,
    customStartPose: racer.startPose || null,
    fallbackGridPose: track.startPose,
    kart: racer.kart || kart,
    kartId: racer.kartId || (racer.kart && racer.kart.id) || (kart && kart.id) || null,
    dualBoostAuto: typeof dualBoostAuto === "boolean" ? dualBoostAuto : (typeof racer.dualBoostAuto === "boolean" ? racer.dualBoostAuto : null),
    standingStart: true,
    preGoSettleMs: explicitPreGoSettleMs,
    sceneClockAtGoMs: initialSceneClockAtGoMs,
    refGoQuatWxyz: alignedRefQuat,
    stepDtMs: initStepDtMs,
    kartsimPath,
    kartsimModule,
  });

  try {
    const recordFrames = Boolean(exportKsv || exportKsvx);
    const t0 = performance.now();
    const effectiveTasStandingStart =
      engineId === ARENA_ENGINE_IDS.PRIMARY && Boolean(track && track.fromByoaPack);

    const runRolloutAttempt = (attemptInitialFrame, attemptRawSnapshot) => {
      const initialNormalized = { ...attemptInitialFrame, timeMs: 0 };
      const attemptFrames = recordFrames ? [initialNormalized] : null;
      const attemptVisualStates = exportKsvx
        ? [packCarVisualStateWord(attemptRawSnapshot, initialNormalized, false)]
        : null;
      const attemptMasks = recordFrames ? [0] : null;
      const attemptFrameEvents = exportKsvx ? [] : null;
      let sawExplicitActionEvents = false;
      const ks = { left: false, right: false, up: false, down: false, shift: false, ctrl: false, exceed: false };
      let sv = 0;
      let lastPos = initialNormalized.position.slice();
      let distM = 0;
      let simMs = 0;
      let fin = false;
      let finMs = null;
      let finLap = Number(initialNormalized.lap) || 0;
      let stepsExec = 0;
      let abortReason = null;

      for (let i = 0; i < steps.length; i += 1) {
        const st = steps[i];
        const dt = Number(st.dtMs);
        if (!Number.isInteger(dt) || dt < ARENA_LIMITS.TAS_MIN_STEP_DT_MS || dt > ARENA_LIMITS.TAS_MAX_STEP_DT_MS) {
          abortReason = "TAS_INVALID_STEP_DT";
          break;
        }
        if (simMs + dt > ARENA_LIMITS.TAS_MAX_DURATION_MS) {
          abortReason = "TAS_DURATION_EXCEEDED";
          break;
        }
        const mask = (Number(st.mask7Bit) | 0) & ARENA_CONTROL_BITS.MASK;
        let nextFrame;
        if (Array.isArray(st.actionEvents)) {
          if (st.actionEvents.length > ARENA_LIMITS.TAS_MAX_EVENTS_PER_STEP) {
            abortReason = "TAS_ACTION_EVENTS_EXCEEDED";
            break;
          }
          sawExplicitActionEvents = true;
          const recordedStepEvents = attemptFrameEvents ? new Array(st.actionEvents.length) : null;
          for (let eIdx = 0; eIdx < st.actionEvents.length; eIdx += 1) {
            const ev = st.actionEvents[eIdx];
            const d = Boolean(ev.down);
            if (recordedStepEvents) {
              recordedStepEvents[eIdx] =
                ev.timeMs !== undefined && ev.timeMs !== null
                  ? { action: ev.action, down: d, timeMs: Number(ev.timeMs) >>> 0 }
                  : { action: ev.action, down: d };
            }
            switch (ev.action) {
              case 0: ks.left = d; sv = d ? 1 : (ks.right ? -1 : 0); break;
              case 1: ks.right = d; sv = d ? -1 : (ks.left ? 1 : 0); break;
              case 2: ks.up = d; break;
              case 3: ks.down = d; break;
              case 4: ks.shift = d; break;
              case 5: ks.ctrl = d; break;
              case 8: ks.exceed = d; break;
              default: break;
            }
          }
          if (attemptFrameEvents) {
            attemptFrameEvents.push(recordedStepEvents);
          }
          const stepSteer = hasMirrorX ? -sv : sv;
          nextFrame = engine.step(dt, mask, {
            actionEvents: st.actionEvents,
            steer: stepSteer,
          });
        } else {
          if (attemptFrameEvents) {
            const synthEdges = [];
            const want = {
              0: Boolean(mask & ARENA_CONTROL_BITS.LEFT),
              1: Boolean(mask & ARENA_CONTROL_BITS.RIGHT),
              2: Boolean(mask & ARENA_CONTROL_BITS.UP),
              3: Boolean(mask & ARENA_CONTROL_BITS.DOWN),
              4: Boolean(mask & ARENA_CONTROL_BITS.SHIFT),
              5: Boolean(mask & ARENA_CONTROL_BITS.CTRL),
              8: Boolean(mask & ARENA_CONTROL_BITS.EXCEED_X),
            };
            const cur = { 0: ks.left, 1: ks.right, 2: ks.up, 3: ks.down, 4: ks.shift, 5: ks.ctrl, 8: ks.exceed };
            for (const aid of [4, 0, 1, 2, 3, 5, 8]) {
              if (cur[aid] && !want[aid]) synthEdges.push({ action: aid, down: false });
            }
            for (const aid of [0, 1, 2, 3, 4, 5, 8]) {
              if (!cur[aid] && want[aid]) synthEdges.push({ action: aid, down: true });
            }
            ks.left = want[0];
            ks.right = want[1];
            ks.up = want[2];
            ks.down = want[3];
            ks.shift = want[4];
            ks.ctrl = want[5];
            ks.exceed = want[8];
            sv = ks.left === ks.right ? 0 : (ks.left ? 1 : -1);
            attemptFrameEvents.push(synthEdges);
          }
          nextFrame = engine.step(dt, mask);
        }
        simMs += dt;
        stepsExec += 1;

        const dx = nextFrame.position[0] - lastPos[0];
        const dy = nextFrame.position[1] - lastPos[1];
        const dz = nextFrame.position[2] - lastPos[2];
        distM += Math.hypot(dx, dy, dz);
        lastPos = nextFrame.position.slice();
        finLap = Number(nextFrame.lap) || finLap;

        if (recordFrames) {
          const stampedTasFrame = { ...nextFrame, timeMs: simMs };
          attemptFrames.push(stampedTasFrame);
          if (attemptVisualStates) {
            const snap =
              engine.backend && typeof engine.backend.snapshot === "function"
                ? engine.backend.snapshot()
                : null;
            attemptVisualStates.push(packCarVisualStateWord(snap, stampedTasFrame, false));
          }
          attemptMasks.push(mask);
        }

        if (checkCarFinished(nextFrame, distM, track)) {
          fin = true;
          finMs = simMs;
          break;
        }

        if ((i & 511) === 511 && performance.now() - t0 > maxEvalWallMs) {
          abortReason = "TAS_WALL_TIMEOUT";
          break;
        }
      }

      const endHeldActions = [];
      if (ks.shift) endHeldActions.push(4);
      if (ks.left) endHeldActions.push(0);
      if (ks.right) endHeldActions.push(1);
      if (ks.up) endHeldActions.push(2);
      if (ks.down) endHeldActions.push(3);
      if (ks.ctrl) endHeldActions.push(5);
      if (ks.exceed) endHeldActions.push(8);

      return {
        frames: attemptFrames,
        webVisualStates: attemptVisualStates,
        masks: attemptMasks,
        frameEvents: attemptFrameEvents,
        sawExplicitActionEvents,
        endHeldActions,
        distanceMeters: distM,
        simTimeMs: simMs,
        finished: fin,
        finishTimeMs: finMs,
        finalLap: finLap,
        stepsExecuted: stepsExec,
        reason: abortReason,
      };
    };

    let resolvedPreGoSettleMs =
      explicitPreGoSettleMs !== undefined
        ? explicitPreGoSettleMs
        : (settleProbe ? settleProbe.preGoSettleMs : ARENA_DEFAULT_PRE_GO_SETTLE_MS);
    let resolvedSceneClockAtGoMs =
      initialSceneClockAtGoMs !== undefined
        ? initialSceneClockAtGoMs
        : ARENA_STANDING_GO_OBSTACLE_CLOCK_MS;
    let settleProbeTier = settleProbe
      ? settleProbe.tier
      : (explicitPreGoSettleMs !== undefined ? "explicit" : "default");
    const hasDynamicScene = trackHasDynamicScenePhysics(track, engine);

    let activeAttempt = runRolloutAttempt(initialFrame, rawSnapshot);

    const tryFallbackResetAndRollout = (candSettleMs, candSceneClockMs, candTier) => {
      const retryFrame0 = engine.reset(
        resolveArenaCarResetOptions({
          engineId,
          startPose: resolvedStartPose,
          fromByoaPack: true,
          standingStart: true,
          preGoSettleMs: candSettleMs,
          sceneClockAtGoMs: candSceneClockMs,
        })
      );
      const retrySnap0 =
        engine.backend && typeof engine.backend.snapshot === "function"
          ? engine.backend.snapshot()
          : null;
      const retryAttempt = runRolloutAttempt(retryFrame0, retrySnap0);
      if (retryAttempt.finished || retryAttempt.distanceMeters > activeAttempt.distanceMeters) {
        activeAttempt = retryAttempt;
        resolvedPreGoSettleMs = candSettleMs;
        resolvedSceneClockAtGoMs = candSceneClockMs;
        settleProbeTier = candTier;
      }
    };

    // 1. Sloped pure-input fallback (`frames[0]` omitted settled quaternion): retry 7000 ms kart settle.
    if (
      !activeAttempt.finished &&
      !activeAttempt.reason &&
      effectiveTasStandingStart &&
      explicitPreGoSettleMs === undefined &&
      (!settleProbe || (!settleProbe.matched && settleProbe.tier !== "tier0-flat")) &&
      performance.now() - t0 <= maxEvalWallMs * 0.5
    ) {
      tryFallbackResetAndRollout(
        ARENA_TA_IDEAL_PRE_GO_SETTLE_MS,
        resolvedSceneClockAtGoMs,
        "dnf-fallback-7000"
      );
    }

    // 2. Dynamic-obstacle / movable-surface scene clock fallback (including flat-start tracks such as
    //    periodic gate tracks where kart settle at 3000 ms is identical to 7000 ms, or sloped runs
    //    whose probed pre-GO countdown also advanced the scene animation clock).
    if (
      !activeAttempt.finished &&
      !activeAttempt.reason &&
      effectiveTasStandingStart &&
      hasDynamicScene &&
      explicitSceneClockAtGoMs === undefined &&
      performance.now() - t0 <= maxEvalWallMs * 0.75
    ) {
      if (explicitPreGoSettleMs !== undefined) {
        // Explicit `preGoSettleMs` defaulted `sceneClockAtGoMs` to `explicitPreGoSettleMs`;
        // if that DNF'd on a 3000 ms-locked tape, allow one fallback to the 3000 ms scene clock.
        if (resolvedSceneClockAtGoMs !== ARENA_STANDING_GO_OBSTACLE_CLOCK_MS) {
          tryFallbackResetAndRollout(
            explicitPreGoSettleMs,
            ARENA_STANDING_GO_OBSTACLE_CLOCK_MS,
            "dnf-fallback-3000-scene"
          );
        }
      } else {
        const candSettleMs =
          settleProbe &&
          settleProbe.matched &&
          settleProbe.tier !== "tier0-exact" &&
          settleProbe.tier !== "tier0-flat"
            ? settleProbe.preGoSettleMs
            : ARENA_TA_IDEAL_PRE_GO_SETTLE_MS;
        const candSceneClockMs =
          settleProbe &&
          settleProbe.matched &&
          settleProbe.preGoSettleMs !== ARENA_STANDING_GO_OBSTACLE_CLOCK_MS
            ? settleProbe.preGoSettleMs
            : ARENA_TA_IDEAL_PRE_GO_SETTLE_MS;
        if (
          candSettleMs !== resolvedPreGoSettleMs ||
          candSceneClockMs !== resolvedSceneClockAtGoMs
        ) {
          tryFallbackResetAndRollout(
            candSettleMs,
            candSceneClockMs,
            "dnf-fallback-7000-scene"
          );
        }
      }
    }

    const {
      frames,
      webVisualStates,
      masks,
      frameEvents,
      sawExplicitActionEvents,
      endHeldActions,
      distanceMeters,
      simTimeMs,
      finished,
      finishTimeMs,
      finalLap,
      stepsExecuted,
      reason,
    } = activeAttempt;

    let ksvBytes = null;
    const resolvedTasKartId = String(racer.kartId || (kart && kart.id) || "demo_kart");
    const tasAppearance = resolveArenaTeamAppearance(
      {
        team: String(racer.teamId || racer.racerId || "ReKart_TAS"),
        label: String(racer.racerId || racer.teamId || "ReKart_TAS"),
        kartId: resolvedTasKartId,
        driverId: racer.preferredDriverId ?? racer.driverId,
        officialColorId: racer.preferredColorId ?? racer.officialColorId,
      },
      {
        driverPool: resolveOptionalMainDriverPool(),
        resolveLinkedDriver: resolveOptionalLinkedDriver,
      }
    );
    if (exportKsv && frames && frames.length >= 2) {
      const ghost = buildGhostRecordFromFrames({
        trackId: track.trackId || track.id || "arena_floor",
        kartId: resolvedTasKartId,
        driverId: tasAppearance.driverId,
        officialColorId: tasAppearance.officialColorId,
        physicsBackend: engineId,
        frames,
        masks,
        stepDtMs: initStepDtMs,
        riderName: String(racer.racerId || racer.teamId || "ReKart_TAS"),
        trackTransform: track.transform || null,
        standingStart: effectiveTasStandingStart,
      });
      const encoded = exportRaceToKsv([ghost], {
        trackId: track.trackId || track.id || "arena_floor",
        trackTransform: track.transform || null,
        title: `ReKart Arena ${runId}`,
        description: `engine=${engineId} sha=${String(engineSha256 || "").slice(0, 12)}`,
        playerNames: [String(racer.racerId || racer.teamId || "ReKart_TAS")],
      });
      ksvBytes = encoded && encoded.bytes ? encoded.bytes : null;
    }

    let ksvxDoc = null;
    if (exportKsvx && frames && frames.length >= 2) {
      const rawCoastMs = Math.max(0, Math.trunc(Number(postFinishCoastMs) || 0));
      const alignedCoastMs =
        timeline && timeline.timingMode === "variable"
          ? rawCoastMs
          : (initStepDtMs > 1 && rawCoastMs >= initStepDtMs
              ? Math.floor(rawCoastMs / initStepDtMs) * initStepDtMs
              : rawCoastMs);
      const tasCoast = finished && Number(finishTimeMs) > 0 && alignedCoastMs > 0
        ? recordPostFinishCoastSteps({
            engine,
            startSimTimeMs: finishTimeMs,
            stepDtMs: initStepDtMs,
            coastDurationMs: alignedCoastMs,
            includeMpFields: false,
          })
        : { coastFrames: [], coastWebVisualStates: [], coastMasks: [] };
      const keepFrameEvents = Boolean(
        sawExplicitActionEvents &&
        Array.isArray(frameEvents) &&
        Array.isArray(masks) &&
        frameEvents.length === masks.length - 1 &&
        hasNonTrivialKsvxFrameEvents(frameEvents, masks.slice(1))
      );
      let coastFrameEvents = null;
      if (keepFrameEvents && tasCoast.coastFrames.length > 0) {
        const releaseAtCoastStart = (endHeldActions || []).map((aid) => ({
          action: aid,
          down: false,
        }));
        coastFrameEvents = Array.from({ length: tasCoast.coastFrames.length }, (_, cIdx) =>
          cIdx === 0 ? releaseAtCoastStart : []
        );
      }
      const effectiveDualBoostAuto =
        typeof dualBoostAuto === "boolean"
          ? dualBoostAuto
          : (typeof racer.dualBoostAuto === "boolean" ? racer.dualBoostAuto : null);
      ksvxDoc = buildKsvxDocFromCarStates({
        runId,
        mode: "tt",
        engineId,
        engineSha256,
        track,
        carStates: [
          {
            racerId: String(racer.racerId || racer.teamId || "ReKart_TAS"),
            teamId: String(racer.teamId || racer.racerId || "ReKart_TAS"),
            kartId: resolvedTasKartId,
            driverId: tasAppearance.driverId,
            driverSource: tasAppearance.driverSource,
            officialColorId: tasAppearance.officialColorId,
            kartMeta: kart || null,
            finished,
            finishTimeMs,
            distanceMeters,
            frames,
            webVisualStates,
            masks,
            ...(keepFrameEvents ? { frameEvents } : {}),
            coastFrames: tasCoast.coastFrames,
            coastWebVisualStates: tasCoast.coastWebVisualStates,
            coastMasks: tasCoast.coastMasks,
            ...(coastFrameEvents ? { coastFrameEvents } : {}),
          },
        ],
        stepDtMs: initStepDtMs,
        timingMode: timeline && timeline.timingMode === "variable" ? "variable" : "fixed",
        boardKey,
        tasTag: "TAS",
        dualBoostAuto: effectiveDualBoostAuto,
        standingStart: effectiveTasStandingStart,
        sceneClockAtGoMs: effectiveTasStandingStart ? resolvedSceneClockAtGoMs : null,
      });
    }

    return {
      finished,
      dnf: !finished,
      finishTimeMs,
      distanceMeters: Number(distanceMeters.toFixed(3)),
      finalLap,
      stepsExecuted,
      simTimeMs,
      evalWallMs: Number((performance.now() - t0).toFixed(2)),
      engineSha256,
      resolvedPreGoSettleMs,
      resolvedSceneClockAtGoMs,
      settleProbeTier,
      ksvBytes,
      ksvxDoc,
      reason: finished ? null : (reason || "DNF"),
    };
  } finally {
    if (engine && typeof engine.dispose === "function") {
      try { engine.dispose(); } catch {}
    }
  }
}

/**
 * Serialize a track object for `node:worker_threads` `postMessage` while
 * explicitly carrying the two non-enumerable properties that V8 Structured Clone
 * would otherwise drop:
 *   1. `startPose.groundSnapCoursePlane === true` (`rekart-phys-backend.js:1079`)
 *   2. `railBlobBytes.railGraph` (`rekart-phys-track.js:343`)
 */
export function serializeTrackForWorkerThread(obj) {
  if (!obj || typeof obj !== "object") return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "function") continue;
    out[k] = v;
  }
  if (obj.startPose && obj.startPose.groundSnapCoursePlane === true) {
    out._startPoseGroundSnapCoursePlane = true;
  }
  if (
    obj.staticGeometry &&
    obj.staticGeometry.startPose &&
    obj.staticGeometry.startPose.groundSnapCoursePlane === true
  ) {
    out._staticStartPoseGroundSnapCoursePlane = true;
  }
  const railGraph =
    obj.railGraph !== undefined
      ? obj.railGraph
      : (obj.railBlobBytes && obj.railBlobBytes.railGraph !== undefined
          ? obj.railBlobBytes.railGraph
          : undefined);
  if (railGraph !== undefined) {
    out._railBlobGraph = railGraph;
  }
  return out;
}

export function rehydrateTrackFromWorkerThread(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (obj._startPoseGroundSnapCoursePlane === true && obj.startPose && typeof obj.startPose === "object") {
    Object.defineProperty(obj.startPose, "groundSnapCoursePlane", {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }
  if (
    obj._staticStartPoseGroundSnapCoursePlane === true &&
    obj.staticGeometry &&
    obj.staticGeometry.startPose &&
    typeof obj.staticGeometry.startPose === "object"
  ) {
    Object.defineProperty(obj.staticGeometry.startPose, "groundSnapCoursePlane", {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }
  if (Object.prototype.hasOwnProperty.call(obj, "_railBlobGraph")) {
    const rg = obj._railBlobGraph;
    if (obj.railBlobBytes && typeof obj.railBlobBytes === "object") {
      try {
        Object.defineProperty(obj.railBlobBytes, "railGraph", {
          value: rg,
          enumerable: false,
          configurable: true,
          writable: false,
        });
      } catch {
        // Fallback: `createConfiguredCarEngine` also forwards `track.railGraph` if needed.
        obj.railGraph = rg;
      }
    }
  }
  delete obj._startPoseGroundSnapCoursePlane;
  delete obj._staticStartPoseGroundSnapCoursePlane;
  delete obj._railBlobGraph;
  return obj;
}

function createTtTrackWorkerPool(poolSize) {
  const size = Math.max(1, Math.trunc(Number(poolSize) || 1));
  const workerUrl = new URL(import.meta.url);
  const slots = [];
  const idle = [];
  const waitQueue = [];
  let nextReqId = 1;
  let closed = false;

  function pumpQueue() {
    while (!closed && idle.length > 0 && waitQueue.length > 0) {
      const slot = idle.shift();
      const task = waitQueue.shift();
      slot.busy = task;
      try {
        slot.worker.postMessage({
          type: "run_match",
          reqId: task.reqId,
          matchOpts: task.matchOpts,
        });
      } catch (err) {
        slot.busy = null;
        idle.push(slot);
        task.reject(err);
      }
    }
  }

  for (let i = 0; i < size; i += 1) {
    const worker = new NodeWorker(workerUrl, {
      execArgv: [],
      workerData: { rekartRole: "tt-track-worker", slotId: i },
    });
    const slot = { worker, busy: null };
    worker.on("message", (msg) => {
      if (!msg || msg.type !== "match_result" || !slot.busy || msg.reqId !== slot.busy.reqId) {
        return;
      }
      const doneTask = slot.busy;
      slot.busy = null;
      if (!closed) {
        idle.push(slot);
        pumpQueue();
      }
      if (msg.ok) {
        doneTask.resolve(msg.result);
      } else {
        const err = new Error(String((msg.error && msg.error.message) || "TT worker match failed"));
        if (msg.error && msg.error.code) err.code = msg.error.code;
        doneTask.reject(err);
      }
    });
    worker.on("error", (err) => {
      const active = slot.busy;
      slot.busy = null;
      if (active) active.reject(err);
    });
    worker.on("exit", (code) => {
      const active = slot.busy;
      slot.busy = null;
      if (active && !closed) {
        active.reject(new Error(`TT track worker exited unexpectedly with code ${code}`));
      }
    });
    slots.push(slot);
    idle.push(slot);
  }

  return {
    runMatch(matchOpts) {
      if (closed) {
        return Promise.reject(new Error("TT track worker pool is closed"));
      }
      const safeOpts = {
        ...matchOpts,
        track: serializeTrackForWorkerThread(matchOpts.track),
        ...(matchOpts.mirroredTrack
          ? { mirroredTrack: serializeTrackForWorkerThread(matchOpts.mirroredTrack) }
          : {}),
      };
      return new Promise((resolve, reject) => {
        waitQueue.push({ reqId: nextReqId++, matchOpts: safeOpts, resolve, reject });
        pumpQueue();
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      while (waitQueue.length > 0) {
        const pending = waitQueue.shift();
        pending.reject(new Error("TT track worker pool closed"));
      }
      await Promise.allSettled(slots.map((s) => s.worker.terminate()));
    },
  };
}

export const OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK = 1;

export async function runTimeTrialEvent({
  runId = `tt_${Date.now()}`,
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  boardKey = "classic_tt",
  tracks = [],
  racer = { racerId: "solo_bot", teamId: "solo_team", botSpec: { kind: "builtin", policy: "straight" } },
  attemptsPerTrack = OFFICIAL_TIME_TRIAL_ATTEMPTS_PER_TRACK,
  stepTimeoutRetryLimit = 1,
  concurrency = 1,
  stepDtMs = ARENA_PHYSICS_STEP_DT_MS,
  maxSteps = arenaDurationMsToSteps(2880, stepDtMs),
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  firstStepTimeoutMs = 80,
  initTimeoutMs = 12000,
  kartsimPath = null,
  kartsimModule = null,
  kart = null,
  exportKsv = true,
  exportKsvx = false,
  tasProbeConfig = DEFAULT_TAS_PROBE_CONFIG,
  tasThresholds = {},
  runMatchImpl = null,
} = {}) {
  assertSupportedArenaEngineId(engineId);
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new Error("race-runner: runTimeTrialEvent requires at least one track");
  }

  // Native open-loop TAS Time Trial path (`tas-submission-zip` or `tas-replay`):
  // unrestricted frequency (integer dtMs >= 1 fixed or variable) + ordered actionEvents, no ONNX sandbox.
  const botSpec = racer && racer.botSpec && typeof racer.botSpec === "object" ? racer.botSpec : null;
  if (botSpec && (botSpec.kind === "tas-submission-zip" || botSpec.kind === "tas-replay")) {
    if (ARENA_BATTLE_BOARD_KEYS.has(String(boardKey || ""))) {
      throw Object.assign(
        new Error(`Native TAS submissions are disallowed on battle board "${boardKey}"`),
        { code: "TAS_BATTLE_FORBIDDEN" }
      );
    }
    const leaderboardId = resolveArenaLeaderboardId(engineId, boardKey);
    let rawZipEntries = null;
    let scannedFiles = null;
    let tasManifest = null;
    try {
      if (botSpec.kind === "tas-submission-zip") {
        const zipBuf = botSpec.zipBytes
          ? (Buffer.isBuffer(botSpec.zipBytes) ? botSpec.zipBytes : Buffer.from(botSpec.zipBytes))
          : fs.readFileSync(path.resolve(botSpec.zipPath));
        rawZipEntries = unzipSync(new Uint8Array(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength));
        const entryMap = new Map();
        for (const [k, v] of Object.entries(rawZipEntries)) {
          if (k.endsWith("/")) continue;
          entryMap.set(k.replace(/^\/+/, ""), v);
        }
        const scan = scanSubmissionEntries(entryMap, { archiveBytes: zipBuf.byteLength });
        if (!scan.ok) {
          const first = scan.errors[0];
          throw Object.assign(new Error((first && first.message) || "TAS archive scan failed"), {
            code: (first && first.code) || "TAS_ARCHIVE_INVALID",
          });
        }
        scannedFiles = scan.files;
        const manifestBytes = scannedFiles.get("manifest.json");
        if (!manifestBytes) {
          throw Object.assign(new Error("TAS archive missing manifest.json"), { code: "MISSING_MANIFEST" });
        }
        const manifestObj = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
        const mCheck = validateManifest(manifestObj, { boardKey });
        if (!mCheck.ok || !mCheck.normalized || mCheck.normalized.submissionKind !== "tas") {
          const first = mCheck.errors && mCheck.errors[0];
          throw Object.assign(new Error((first && first.message) || "Invalid TAS manifest"), {
            code: (first && first.code) || "INVALID_TAS_MANIFEST",
          });
        }
        tasManifest = mCheck.normalized;
      }

      let lastEngineSha256 = "";
      let lastKsvBytes = null;
      let primaryTimingSummary = null;
      const finishTimesMs = {};
      const attemptSummaries = {};

      const scheduleResult = await runFailFastTimeTrial({
        tracks,
        concurrency: Math.min(tracks.length, Math.max(1, Math.trunc(Number(concurrency) || 1))),
        async evaluateTrack(track, orderIdx) {
          const tid = String(track.trackId || track.id || `track_${orderIdx}`);
          let trackTimeline = null;
          let trackTimingSummary = null;
          let trackDualBoostAuto =
            typeof racer.dualBoostAuto === "boolean"
              ? racer.dualBoostAuto
              : (tasManifest && typeof tasManifest.dualBoostAuto === "boolean" ? tasManifest.dualBoostAuto : null);
          let trackPreGoSettleMs =
            Number.isInteger(racer.preGoSettleMs)
              ? racer.preGoSettleMs
              : (tasManifest && Number.isInteger(tasManifest.preGoSettleMs) ? tasManifest.preGoSettleMs : null);
          let trackSceneClockAtGoMs =
            Number.isInteger(racer.sceneClockAtGoMs)
              ? racer.sceneClockAtGoMs
              : (tasManifest && Number.isInteger(tasManifest.sceneClockAtGoMs) ? tasManifest.sceneClockAtGoMs : null);

          if (botSpec.kind === "tas-replay") {
            if (botSpec.timeline) {
              trackTimeline = botSpec.timeline;
              trackTimingSummary = botSpec.timingSummary || null;
              if (trackPreGoSettleMs === null && Number.isInteger(botSpec.preGoSettleMs)) {
                trackPreGoSettleMs = botSpec.preGoSettleMs;
              }
              if (trackSceneClockAtGoMs === null && Number.isInteger(botSpec.sceneClockAtGoMs)) {
                trackSceneClockAtGoMs = botSpec.sceneClockAtGoMs;
              }
            } else if (botSpec.ksvxBytes) {
              const check = validateTasReplayBytes(
                botSpec.ksvxBytes instanceof Uint8Array ? botSpec.ksvxBytes : new Uint8Array(botSpec.ksvxBytes),
                { relPath: `${tid}.ksvx` }
              );
              if (!check.ok) {
                return {
                  finished: false,
                  dnf: true,
                  finishTimeMs: null,
                  attempts: 1,
                  reason: (check.errors[0] && check.errors[0].code) || "TAS_INVALID_KSVX",
                  distanceMeters: 0,
                  _meta: { trackId: tid, engineSha256: "", bestKsv: null, timingSummary: null },
                };
              }
              trackTimeline = check.timeline;
              trackTimingSummary = check.timingSummary;
              if (trackDualBoostAuto === null && typeof check.dualBoostAuto === "boolean") {
                trackDualBoostAuto = check.dualBoostAuto;
              }
              if (trackPreGoSettleMs === null && Number.isInteger(check.preGoSettleMs)) {
                trackPreGoSettleMs = check.preGoSettleMs;
              }
              if (trackSceneClockAtGoMs === null && Number.isInteger(check.sceneClockAtGoMs)) {
                trackSceneClockAtGoMs = check.sceneClockAtGoMs;
              }
            }
          } else {
            const relPath = resolveTasReplayRelPathForTrack(tasManifest, tid);
            const fileBytes = relPath ? scannedFiles.get(relPath) : null;
            if (!relPath || !fileBytes) {
              return {
                finished: false,
                dnf: true,
                finishTimeMs: null,
                attempts: 1,
                reason: "MISSING_TAS_TRACK_REPLAY",
                distanceMeters: 0,
                _meta: { trackId: tid, engineSha256: "", bestKsv: null, timingSummary: null },
              };
            }
            const check = validateTasReplayBytes(fileBytes, { relPath, expectedTrackId: tid });
            if (!check.ok) {
              return {
                finished: false,
                dnf: true,
                finishTimeMs: null,
                attempts: 1,
                reason: (check.errors[0] && check.errors[0].code) || "TAS_INVALID_KSVX",
                distanceMeters: 0,
                _meta: { trackId: tid, engineSha256: "", bestKsv: null, timingSummary: null },
              };
            }
            trackTimeline = check.timeline;
            trackTimingSummary = check.timingSummary;
            if (trackDualBoostAuto === null && typeof check.dualBoostAuto === "boolean") {
              trackDualBoostAuto = check.dualBoostAuto;
            }
            if (trackPreGoSettleMs === null && Number.isInteger(check.preGoSettleMs)) {
              trackPreGoSettleMs = check.preGoSettleMs;
            }
            if (trackSceneClockAtGoMs === null && Number.isInteger(check.sceneClockAtGoMs)) {
              trackSceneClockAtGoMs = check.sceneClockAtGoMs;
            }
          }

          const tasRacerWithAppearance = {
            ...racer,
            driverId: racer.preferredDriverId ?? racer.driverId ?? (tasManifest && tasManifest.driverId) ?? null,
            officialColorId:
              racer.preferredColorId ??
              racer.officialColorId ??
              (tasManifest && tasManifest.officialColorId) ??
              null,
          };
          const res = await runTasReplayTrack({
            engineId,
            track,
            racer: tasRacerWithAppearance,
            timeline: trackTimeline,
            dualBoostAuto: trackDualBoostAuto,
            ...(trackPreGoSettleMs !== null ? { preGoSettleMs: trackPreGoSettleMs } : {}),
            ...(trackSceneClockAtGoMs !== null ? { sceneClockAtGoMs: trackSceneClockAtGoMs } : {}),
            kart,
            kartsimPath,
            kartsimModule,
            exportKsv,
            exportKsvx,
            runId: `${runId}_tas`,
            boardKey,
          });
          return {
            finished: res.finished,
            dnf: res.dnf,
            finishTimeMs: res.finishTimeMs,
            attempts: 1,
            reason: res.reason,
            distanceMeters: res.distanceMeters,
            _meta: {
              trackId: tid,
              engineSha256: res.engineSha256,
              bestKsv: res.ksvBytes,
              bestKsvx: res.ksvxDoc,
              timingSummary: trackTimingSummary,
              attemptSummary: {
                attempts: 1,
                completedAttempts: res.finished ? 1 : 0,
                bestFinishTimeMs: res.finishTimeMs,
              },
            },
          };
        },
      });

      const tasTrackReplays = [];
      let lastTasKsvxDoc = null;
      for (let i = 0; i < scheduleResult.trackResults.length; i += 1) {
        const tr = scheduleResult.trackResults[i];
        const meta = tr && tr.rawResult && tr.rawResult._meta;
        const tid = (meta && meta.trackId) || tr.trackId;
        finishTimesMs[tid] = tr.finishTimeMs;
        if (meta) {
          if (meta.attemptSummary) attemptSummaries[tid] = meta.attemptSummary;
          if (meta.engineSha256) lastEngineSha256 = meta.engineSha256;
          if (meta.bestKsv) lastKsvBytes = meta.bestKsv;
          if (meta.bestKsvx) lastTasKsvxDoc = meta.bestKsvx;
          if (tr.finished && (meta.bestKsvx || meta.bestKsv)) {
            tasTrackReplays.push({
              trackId: tid,
              finishTimeMs: tr.finishTimeMs,
              ksvxDoc: meta.bestKsvx || null,
              ksvBytes: meta.bestKsv || null,
            });
          }
          if (!primaryTimingSummary && meta.timingSummary) primaryTimingSummary = meta.timingSummary;
          delete tr.rawResult._meta;
        }
      }

      if (!lastEngineSha256 && engineId === ARENA_ENGINE_IDS.PRIMARY) {
        lastEngineSha256 = loadDefaultRekartPhysAssets().wasmSha256;
      }

      const tasAnalysis = classifySubmissionTas({
        declaredTas: true,
        nominalRun: {
          masks: [],
          positions: [],
          finished: Boolean(scheduleResult.passed),
          stepDtMs: (primaryTimingSummary && primaryTimingSummary.stepDtMs) || stepDtMs,
        },
        thresholds: tasThresholds,
      });

      const egress = whitelistEgress({
        runId,
        engineId,
        engineSha256: lastEngineSha256,
        leaderboardId,
        finishTimesMs,
        standings: [
          {
            rank: 1,
            racerId: String(racer.racerId || racer.teamId || "tas_racer"),
            teamId: String(racer.teamId || racer.racerId || "tas_team"),
            slotIndex: 0,
            finishTimeMs: scheduleResult.passed ? scheduleResult.totalTimeMs : null,
            dnf: !scheduleResult.passed,
            lapsCompleted: scheduleResult.evaluatedTrackIds.length,
            distanceMeters: scheduleResult.trackResults.reduce(
              (acc, tr) => acc + (Number(tr.rawResult && tr.rawResult.distanceMeters) || 0),
              0
            ),
          },
        ],
        ratingDeltas: [],
        ksvBytes: lastKsvBytes,
        ksvxDoc: lastTasKsvxDoc,
        tasClassification: sanitizeTasClassification(tasAnalysis),
      });

      return {
        egress,
        schedule: scheduleResult,
        attemptSummaries,
        tasAnalysis,
        tasTimingSummary: primaryTimingSummary,
        trackReplays: tasTrackReplays,
      };
    } finally {
      if (rawZipEntries) {
        for (const arr of Object.values(rawZipEntries)) {
          if (arr && typeof arr.fill === "function") arr.fill(0);
        }
      }
      if (scannedFiles) {
        for (const arr of scannedFiles.values()) {
          if (arr && typeof arr.fill === "function") arr.fill(0);
        }
      }
    }
  }
  const cleanAttempts = Math.max(1, Math.trunc(Number(attemptsPerTrack) || 1));
  const cleanStepTimeoutRetryLimit = Number.isFinite(Number(stepTimeoutRetryLimit))
    ? Math.max(0, Math.min(3, Math.trunc(Number(stepTimeoutRetryLimit))))
    : 1;
  const cleanConcurrency = Math.max(1, Math.trunc(Number(concurrency) || 1));
  // Split total concurrency cleanly across tracks and per-track attempts:
  // single-track runs fan out across attempts (if attemptsPerTrack > 1); multi-track pools fan out across tracks.
  const trackConcurrency = Math.min(tracks.length, cleanConcurrency);
  const attemptConcurrency = Math.max(
    1,
    Math.min(cleanAttempts, Math.floor(cleanConcurrency / Math.max(1, trackConcurrency)))
  );
  // Isolate concurrent track evaluations across dedicated `node:worker_threads` V8 isolates/event loops
  // so synchronous WASM track mesh loading, BVH builds, and `.ksv`/`.ksvx` replay serialization on a
  // finishing track NEVER block sibling tracks' 60 ms `setTimeout` timers on the parent event loop.
  const racerHasClosure = Boolean(
    racer &&
      typeof racer === "object" &&
      (typeof racer.policyFn === "function" || (racer.botSpec && typeof racer.botSpec.fn === "function"))
  );
  const useIsolatedTrackThreads =
    typeof runMatchImpl !== "function" &&
    !kartsimModule &&
    !racerHasClosure &&
    cleanConcurrency > 1 &&
    (tracks.length > 1 || cleanAttempts > 1);
  const ttWorkerPool = useIsolatedTrackThreads
    ? createTtTrackWorkerPool(Math.min(cleanConcurrency, Math.max(trackConcurrency, cleanAttempts)))
    : null;
  const executeMatch =
    typeof runMatchImpl === "function"
      ? runMatchImpl
      : ttWorkerPool
        ? (opts) => ttWorkerPool.runMatch(opts)
        : runBattleMatch;

  const leaderboardId = resolveArenaLeaderboardId(engineId, boardKey);
  const declaredTas = resolveRacerDeclaredTas(racer);
  let lastEngineSha256 = "";
  let lastKsvBytes = null;
  let lastKsvxDoc = null;
  const trackReplays = [];
  const finishTimesMs = {};
  const attemptSummaries = {};
  let firstTrack = null;
  let firstTrackMaxSteps = maxSteps;
  let firstNominalDiag = null;

  let scheduleResult;
  try {
    scheduleResult = await runFailFastTimeTrial({
    tracks,
    concurrency: trackConcurrency,
    async evaluateTrack(track, orderIdx, schedCtx = null) {
      const effectiveMaxSteps = track.maxSteps || maxSteps;
      const trackId = String(track.trackId || track.id || `track_${orderIdx}`);
      const attemptOutcomes = new Array(cleanAttempts);
      const isAborted = () => Boolean(schedCtx && typeof schedCtx.isAborted === "function" && schedCtx.isAborted());
      // Phase A hardest-track probe (orderIdx === 0) runs alone before Phase B fan-out,
      // so give it the full cleanConcurrency budget across its attempts!
      const effectiveAttemptConcurrency = orderIdx === 0
        ? Math.min(cleanAttempts, cleanConcurrency)
        : Math.min(cleanAttempts, attemptConcurrency);

      let nextAttempt = 0;
      async function runAttemptWorker() {
        while (!isAborted()) {
          const attemptIdx = nextAttempt;
          if (attemptIdx >= cleanAttempts) return;
          nextAttempt += 1;
          const subRunId = cleanAttempts > 1 ? `${runId}_t${orderIdx}_a${attemptIdx}` : `${runId}_t${orderIdx}`;
          const match = await executeMatch({
            runId: subRunId,
            engineId,
            boardKey,
            track,
            racers: [racer],
            maxSteps: effectiveMaxSteps,
            stepDtMs,
            stepTimeoutMs,
            firstStepTimeoutMs,
            initTimeoutMs,
            kartsimPath,
            kartsimModule,
            kart,
            exportKsv,
            exportKsvx,
            includeTraceDiagnostics: orderIdx === 0 && attemptIdx === 0,
          });
          attemptOutcomes[attemptIdx] = match;
        }
      }

      const workers = Array.from({ length: Math.max(1, effectiveAttemptConcurrency) }, () => runAttemptWorker());
      await Promise.all(workers);

      let bestFinishMs = null;
      let bestRow = null;
      let bestDiag = null;
      let bestKsv = null;
      let bestKsvx = null;
      let trackEngineSha256 = "";
      let nominalDiag = null;
      const attemptResultsMs = [];

      for (let attemptIdx = 0; attemptIdx < cleanAttempts; attemptIdx += 1) {
        const match = attemptOutcomes[attemptIdx];
        if (!match) continue;
        if (match.egress.engineSha256) {
          trackEngineSha256 = match.egress.engineSha256;
        }
        const row = match.egress.standings[0];
        const diag = match.diagnostics.sandboxes[0];
        if (orderIdx === 0 && attemptIdx === 0) {
          nominalDiag = diag || null;
        }
        const finished = Boolean(row && !row.dnf && Number.isFinite(row.finishTimeMs));
        attemptResultsMs.push(finished ? row.finishTimeMs : null);
        if (finished && (bestFinishMs === null || row.finishTimeMs < bestFinishMs)) {
          bestFinishMs = row.finishTimeMs;
          bestRow = row;
          bestDiag = diag;
          bestKsv = match.egress.ksvBytes || null;
          bestKsvx = match.egress.ksvxDoc || null;
        } else if (bestRow === null) {
          bestRow = row;
          bestDiag = diag;
          if (!bestKsv && match.egress.ksvBytes) bestKsv = match.egress.ksvBytes;
          if (!bestKsvx && match.egress.ksvxDoc) bestKsvx = match.egress.ksvxDoc;
        }
        // Release slower attempt replay payloads immediately so memory stays O(1) across multi-attempt runs.
        attemptOutcomes[attemptIdx] = null;
      }

      // Guard against transient host CPU jitter on single-pass deterministic TT:
      // retry at most `cleanStepTimeoutRetryLimit` time(s) ONLY when the track failed
      // specifically with `STEP_TIMEOUT`. Normal finishes and non-timeout failures never retry.
      let retriesUsed = 0;
      const initialReason = bestDiag && bestDiag.violation ? bestDiag.violation.code : null;
      const firstTimeoutViolDetails =
        initialReason === "STEP_TIMEOUT" &&
        bestDiag &&
        bestDiag.violation &&
        bestDiag.violation.details &&
        typeof bestDiag.violation.details === "object"
          ? { ...bestDiag.violation.details }
          : null;
      const firstTimeoutWorkerMaxMs =
        initialReason === "STEP_TIMEOUT" &&
        bestDiag &&
        bestDiag.stats &&
        Number.isFinite(Number(bestDiag.stats.workerMaxStepMs))
          ? Number(bestDiag.stats.workerMaxStepMs)
          : null;
      let aggHostStallRecovered = Number(bestDiag && bestDiag.stats && bestDiag.stats.hostStallRecovered) || 0;
      let aggMaxHostOverrunMs = Number(bestDiag && bestDiag.stats && bestDiag.stats.maxHostOverrunMs) || 0;
      if (
        bestFinishMs === null &&
        initialReason === "STEP_TIMEOUT" &&
        cleanStepTimeoutRetryLimit > 0 &&
        !isAborted()
      ) {
        for (let rIdx = 0; rIdx < cleanStepTimeoutRetryLimit && !isAborted(); rIdx += 1) {
          retriesUsed += 1;
          const retryMatch = await executeMatch({
            runId: `${runId}_t${orderIdx}_retry${retriesUsed}`,
            engineId,
            boardKey,
            track,
            racers: [racer],
            maxSteps: effectiveMaxSteps,
            stepDtMs,
            stepTimeoutMs,
            firstStepTimeoutMs,
            initTimeoutMs,
            kartsimPath,
            kartsimModule,
            kart,
            exportKsv,
            exportKsvx,
            includeTraceDiagnostics: orderIdx === 0,
          });
          if (retryMatch && retryMatch.egress && retryMatch.egress.engineSha256) {
            trackEngineSha256 = retryMatch.egress.engineSha256;
          }
          const retryRow = retryMatch && retryMatch.egress && retryMatch.egress.standings[0];
          const retryDiag = retryMatch && retryMatch.diagnostics && retryMatch.diagnostics.sandboxes[0];
          if (retryDiag && retryDiag.stats) {
            aggHostStallRecovered += Number(retryDiag.stats.hostStallRecovered) || 0;
            const retryOverrun = Number(retryDiag.stats.maxHostOverrunMs) || 0;
            if (retryOverrun > aggMaxHostOverrunMs) {
              aggMaxHostOverrunMs = retryOverrun;
            }
          }
          const retryFinished = Boolean(retryRow && !retryRow.dnf && Number.isFinite(retryRow.finishTimeMs));
          attemptResultsMs.push(retryFinished ? retryRow.finishTimeMs : null);
          if (retryFinished) {
            bestFinishMs = retryRow.finishTimeMs;
            bestRow = retryRow;
            bestDiag = retryDiag;
            bestKsv = retryMatch.egress.ksvBytes || null;
            bestKsvx = retryMatch.egress.ksvxDoc || null;
            if (orderIdx === 0) {
              nominalDiag = retryDiag || nominalDiag;
            }
            break;
          }
          if (retryRow) bestRow = retryRow;
          if (retryDiag) bestDiag = retryDiag;
          if (!retryDiag || !retryDiag.violation || retryDiag.violation.code !== "STEP_TIMEOUT") {
            break;
          }
        }
      }

      const totalAttemptsExecuted = cleanAttempts + retriesUsed;
      const diagStats = (bestDiag && bestDiag.stats) || null;
      const activeViolDetails =
        (bestDiag && bestDiag.violation && bestDiag.violation.details) ||
        (bestFinishMs === null ? firstTimeoutViolDetails : null);
      const recoveredFromStepTimeout = Boolean(
        bestFinishMs !== null && retriesUsed > 0 && initialReason === "STEP_TIMEOUT"
      );
      const recoveredWorkerMs =
        firstTimeoutViolDetails && Number.isFinite(Number(firstTimeoutViolDetails.workerMs))
          ? Number(firstTimeoutViolDetails.workerMs)
          : firstTimeoutWorkerMaxMs;
      const telemetry = diagStats
        ? {
            stepsCompleted: Number(diagStats.stepsCompleted) || 0,
            p99StepMs: Number(diagStats.p99StepMs) || 0,
            maxStepMs: Number(diagStats.maxStepMs) || 0,
            ...(Number.isFinite(Number(diagStats.workerP99StepMs))
              ? { workerP99StepMs: Number(diagStats.workerP99StepMs) }
              : {}),
            ...(Number.isFinite(Number(diagStats.workerMaxStepMs))
              ? { workerMaxStepMs: Number(diagStats.workerMaxStepMs) }
              : {}),
            ...(aggHostStallRecovered > 0
              ? { hostStallRecovered: aggHostStallRecovered }
              : {}),
            ...(aggMaxHostOverrunMs > 0
              ? { maxHostOverrunMs: aggMaxHostOverrunMs }
              : {}),
            ...(activeViolDetails && Number.isInteger(activeViolDetails.stepIndex)
              ? { timeoutStepIndex: activeViolDetails.stepIndex }
              : {}),
            ...(activeViolDetails && Number.isFinite(Number(activeViolDetails.timeoutMs))
              ? { timeoutLimitMs: Number(activeViolDetails.timeoutMs) }
              : {}),
            ...(activeViolDetails && Number.isFinite(Number(activeViolDetails.hostElapsedMs))
              ? { timeoutHostElapsedMs: Number(activeViolDetails.hostElapsedMs) }
              : {}),
            ...(activeViolDetails && Number.isFinite(Number(activeViolDetails.hostOverrunMs))
              ? { timeoutHostOverrunMs: Number(activeViolDetails.hostOverrunMs) }
              : {}),
            ...(activeViolDetails && Number.isFinite(Number(activeViolDetails.workerMs))
              ? { timeoutWorkerMs: Number(activeViolDetails.workerMs) }
              : {}),
            ...(recoveredFromStepTimeout
              ? {
                  stepTimeoutRetriesRecovered: retriesUsed,
                  ...(firstTimeoutViolDetails && Number.isInteger(firstTimeoutViolDetails.stepIndex)
                    ? { recoveredTimeoutStepIndex: firstTimeoutViolDetails.stepIndex }
                    : {}),
                  ...(firstTimeoutViolDetails && Number.isFinite(Number(firstTimeoutViolDetails.timeoutMs))
                    ? { recoveredTimeoutLimitMs: Number(firstTimeoutViolDetails.timeoutMs) }
                    : {}),
                  ...(firstTimeoutViolDetails && Number.isFinite(Number(firstTimeoutViolDetails.hostElapsedMs))
                    ? { recoveredTimeoutHostElapsedMs: Number(firstTimeoutViolDetails.hostElapsedMs) }
                    : {}),
                  ...(firstTimeoutViolDetails && Number.isFinite(Number(firstTimeoutViolDetails.hostOverrunMs))
                    ? { recoveredTimeoutHostOverrunMs: Number(firstTimeoutViolDetails.hostOverrunMs) }
                    : {}),
                  ...(recoveredWorkerMs !== null && Number.isFinite(Number(recoveredWorkerMs))
                    ? { recoveredTimeoutWorkerMs: Number(recoveredWorkerMs) }
                    : {}),
                }
              : {}),
          }
        : null;
      return {
        finished: bestFinishMs !== null,
        dnf: bestFinishMs === null,
        finishTimeMs: bestFinishMs,
        attempts: totalAttemptsExecuted,
        reason: bestDiag && bestDiag.violation ? bestDiag.violation.code : (bestFinishMs === null ? "DNF" : null),
        distanceMeters: bestRow ? bestRow.distanceMeters : 0,
        ...(telemetry ? { telemetry } : {}),
        _meta: {
          trackId,
          track,
          effectiveMaxSteps,
          engineSha256: trackEngineSha256,
          bestKsv,
          bestKsvx,
          nominalDiag,
          attemptSummary: {
            attempts: totalAttemptsExecuted,
            completedAttempts: attemptResultsMs.filter((v) => v !== null).length,
            bestFinishTimeMs: bestFinishMs,
            ...(retriesUsed > 0 ? { stepTimeoutRetries: retriesUsed } : {}),
          },
        },
      };
    },
  });
  } finally {
    if (ttWorkerPool) {
      await ttWorkerPool.close();
    }
  }

  // Assemble finishTimesMs, attemptSummaries, and winning replays strictly in deterministic
  // schedule order so concurrency > 1 produces bit-identical egress to concurrency === 1.
  for (let i = 0; i < scheduleResult.trackResults.length; i += 1) {
    const tr = scheduleResult.trackResults[i];
    const meta = tr && tr.rawResult && tr.rawResult._meta;
    const tid = (meta && meta.trackId) || tr.trackId;
    finishTimesMs[tid] = tr.finishTimeMs;
    if (meta) {
      attemptSummaries[tid] = meta.attemptSummary;
      if (meta.engineSha256) lastEngineSha256 = meta.engineSha256;
      if (meta.bestKsv) lastKsvBytes = meta.bestKsv;
      if (meta.bestKsvx) lastKsvxDoc = meta.bestKsvx;
      if (tr.finished && (meta.bestKsvx || meta.bestKsv)) {
        trackReplays.push({
          trackId: tid,
          finishTimeMs: tr.finishTimeMs,
          ksvxDoc: meta.bestKsvx || null,
          ksvBytes: meta.bestKsv || null,
        });
      }
      if (i === 0) {
        firstTrack = meta.track;
        firstTrackMaxSteps = meta.effectiveMaxSteps;
        firstNominalDiag = meta.nominalDiag;
      }
      delete tr.rawResult._meta;
    }
  }

  if (!lastEngineSha256 && engineId === ARENA_ENGINE_IDS.PRIMARY) {
    lastEngineSha256 = loadDefaultRekartPhysAssets().wasmSha256;
  }

  // Automatic TAS classification (tag-only; never alters or rejects Time Trial results).
  // Evaluate at the model's decision cadence (`decisionMasks` @ `decisionStepDtMs`) so multi-rate models
  // (8 ms / 16 ms / 32 ms) share the exact same 512 ms minimum duration & feedback thresholds.
  let tasAnalysis;
  const resolvedDecisionStepDtMs =
    (firstNominalDiag && isValidArenaModelStepDtMs(firstNominalDiag.decisionStepDtMs)
      ? Math.trunc(Number(firstNominalDiag.decisionStepDtMs))
      : resolveRacerDecisionStepDtMs(racer, stepDtMs));
  const useDecisionTrace = Boolean(
    firstNominalDiag && Array.isArray(firstNominalDiag.decisionMasks) && firstNominalDiag.decisionMasks.length > 0
  );
  const nominalMasks = useDecisionTrace
    ? firstNominalDiag.decisionMasks
    : firstNominalDiag && Array.isArray(firstNominalDiag.actionMasks)
      ? firstNominalDiag.actionMasks
      : [];
  const nominalPositions = useDecisionTrace && Array.isArray(firstNominalDiag.decisionPositions)
    ? firstNominalDiag.decisionPositions
    : firstNominalDiag && Array.isArray(firstNominalDiag.positions)
      ? firstNominalDiag.positions
      : [];
  const nominalFinished = Boolean(firstNominalDiag && firstNominalDiag.finished);
  const tasEvalStepDtMs = useDecisionTrace ? resolvedDecisionStepDtMs : stepDtMs;

  if (declaredTas) {
    tasAnalysis = classifySubmissionTas({
      declaredTas: true,
      nominalRun: {
        masks: nominalMasks,
        positions: nominalPositions,
        finished: nominalFinished,
        stepDtMs: tasEvalStepDtMs,
      },
      thresholds: tasThresholds,
    });
  } else if (
    firstTrack &&
    firstNominalDiag &&
    !firstNominalDiag.disqualified &&
    nominalMasks.length > 0
  ) {
    const baseStartPose = firstNominalDiag.resolvedStartPose || racer.startPose || firstTrack.startPose;
    const probeCfg = tasProbeConfig && typeof tasProbeConfig === "object"
      ? tasProbeConfig
      : DEFAULT_TAS_PROBE_CONFIG;
    const perturbedStartPose = buildPerturbedStartPose(baseStartPose, {
      lateralOffsetM: probeCfg.lateralOffsetM,
      yawOffsetDeg: probeCfg.yawOffsetDeg,
    });
    const rawProbeSteps =
      probeCfg.maxProbeSteps !== undefined && probeCfg.maxProbeSteps !== null && probeCfg.maxProbeSteps !== ""
        ? Number(probeCfg.maxProbeSteps)
        : NaN;
    const rawProbeDur =
      probeCfg.maxProbeDurationMs !== undefined &&
      probeCfg.maxProbeDurationMs !== null &&
      probeCfg.maxProbeDurationMs !== ""
        ? Number(probeCfg.maxProbeDurationMs)
        : NaN;
    const spreadDefaultProbeSteps =
      rawProbeSteps === DEFAULT_TAS_PROBE_CONFIG.maxProbeSteps &&
      (stepDtMs !== ARENA_STEP_DT_MS ||
        (Number.isFinite(rawProbeDur) &&
          rawProbeDur > 0 &&
          rawProbeDur !== DEFAULT_TAS_PROBE_CONFIG.maxProbeDurationMs));
    const hasExplicitProbeSteps =
      probeCfg !== DEFAULT_TAS_PROBE_CONFIG &&
      !spreadDefaultProbeSteps &&
      Number.isFinite(rawProbeSteps) &&
      rawProbeSteps > 0;
    const effectiveProbeDurationMs =
      Number.isFinite(rawProbeDur) && rawProbeDur > 0
        ? rawProbeDur
        : DEFAULT_TAS_PROBE_CONFIG.maxProbeDurationMs;
    const probeCap = hasExplicitProbeSteps
      ? Math.max(1, Math.floor(rawProbeSteps))
      : arenaDurationMsToSteps(effectiveProbeDurationMs, stepDtMs);
    const probeMaxSteps = Math.min(firstTrackMaxSteps, probeCap);

    const probeMatch = await runBattleMatch({
      runId: `${runId}_tas_probe`,
      engineId,
      boardKey,
      track: firstTrack,
      racers: [{ ...racer, startPose: perturbedStartPose }],
      maxSteps: probeMaxSteps,
      stepDtMs,
      stepTimeoutMs,
      firstStepTimeoutMs,
      initTimeoutMs,
      kartsimPath,
      kartsimModule,
      kart,
      exportKsv: false,
      includeTraceDiagnostics: true,
    });

    const probeDiag = probeMatch.diagnostics.sandboxes[0] || null;
    const probeMasks = useDecisionTrace && probeDiag && Array.isArray(probeDiag.decisionMasks)
      ? probeDiag.decisionMasks
      : probeDiag && Array.isArray(probeDiag.actionMasks)
        ? probeDiag.actionMasks
        : [];
    const probePositions = useDecisionTrace && probeDiag && Array.isArray(probeDiag.decisionPositions)
      ? probeDiag.decisionPositions
      : probeDiag && Array.isArray(probeDiag.positions)
        ? probeDiag.positions
        : [];
    const probeFinished = Boolean(probeDiag && probeDiag.finished);
    const probeDisqualified = Boolean(probeDiag && probeDiag.disqualified);
    const nominalPhysicsLen = firstNominalDiag && Array.isArray(firstNominalDiag.actionMasks)
      ? firstNominalDiag.actionMasks.length
      : nominalMasks.length;
    const probeTruncated = Boolean(
      !probeFinished &&
      !probeDisqualified &&
      probeMaxSteps < firstTrackMaxSteps &&
      nominalPhysicsLen > probeMaxSteps - 4
    );

    tasAnalysis = classifySubmissionTas({
      declaredTas: false,
      nominalRun: {
        masks: nominalMasks,
        positions: nominalPositions,
        finished: nominalFinished,
        stepDtMs: tasEvalStepDtMs,
      },
      perturbedRun: {
        masks: probeMasks,
        positions: probePositions,
        finished: probeFinished,
        probeTruncated,
        stepDtMs: tasEvalStepDtMs,
      },
      thresholds: tasThresholds,
    });
  } else {
    tasAnalysis = classifySubmissionTas({
      declaredTas: false,
      nominalRun: {
        masks: nominalMasks,
        positions: nominalPositions,
        finished: nominalFinished,
        stepDtMs: tasEvalStepDtMs,
      },
      perturbedRun: null,
      thresholds: tasThresholds,
    });
  }

  const cleanTas = sanitizeTasClassification(tasAnalysis);
  const resolvedTasTag = cleanTas && cleanTas.tag === "TAS" ? "TAS" : "AI";
  for (const tr of trackReplays) {
    if (tr.ksvxDoc) {
      tr.ksvxDoc = sanitizeKsvxEgressDoc({
        ...tr.ksvxDoc,
        meta: { ...(tr.ksvxDoc.meta || {}), tasTag: resolvedTasTag },
      });
    }
  }
  if (lastKsvxDoc) {
    lastKsvxDoc = sanitizeKsvxEgressDoc({
      ...lastKsvxDoc,
      meta: { ...(lastKsvxDoc.meta || {}), tasTag: resolvedTasTag },
    });
  }

  const egress = whitelistEgress({
    runId,
    engineId,
    engineSha256: lastEngineSha256,
    leaderboardId,
    finishTimesMs,
    standings: [
      {
        rank: 1,
        racerId: String(racer.racerId || racer.teamId || "solo_bot"),
        teamId: String(racer.teamId || racer.racerId || "solo_team"),
        slotIndex: 0,
        finishTimeMs: scheduleResult.passed ? scheduleResult.totalTimeMs : null,
        dnf: !scheduleResult.passed,
        lapsCompleted: scheduleResult.evaluatedTrackIds.length,
        distanceMeters: scheduleResult.trackResults.reduce(
          (acc, tr) => acc + (Number(tr.rawResult && tr.rawResult.distanceMeters) || 0),
          0
        ),
        ...(isValidArenaModelStepDtMs(resolvedDecisionStepDtMs)
          ? { decisionStepDtMs: resolvedDecisionStepDtMs }
          : {}),
      },
    ],
    ratingDeltas: [],
    ksvBytes: lastKsvBytes,
    ksvxDoc: lastKsvxDoc,
    tasClassification: cleanTas,
  });

  return {
    egress,
    schedule: scheduleResult,
    attemptSummaries,
    tasAnalysis,
    trackReplays,
    decisionStepDtMs: resolvedDecisionStepDtMs,
  };
}

/**
 * Execute a balanced symmetric grid-slot rotation series across multiple rounds
 * and accumulate Plackett-Luce ratings across rounds.
 */
export async function runBattleRotationSeries({
  runIdPrefix = `series_${Date.now()}`,
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  boardKey = "battle_classic_pool",
  track = null,
  racers = [],
  roundCount = null,
  stepDtMs = ARENA_PHYSICS_STEP_DT_MS,
  maxSteps = arenaDurationMsToSteps(2560, stepDtMs),
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  firstStepTimeoutMs = 160,
  kartsimPath = null,
  kartsimModule = null,
  exportKsv = false,
  exportKsvx = false,
} = {}) {
  const rotations = buildSymmetricGridRotations(racers, { roundCount });
  const ratingsByTeam = {};
  for (const r of racers) {
    const teamId = String(r.teamId || r.racerId);
    ratingsByTeam[teamId] = Number.isFinite(Number(r.rating))
      ? Number(r.rating)
      : DEFAULT_INITIAL_RATING;
  }

  const rounds = [];
  for (const rot of rotations) {
    const roundRacers = rot.slots.map((s) => ({
      ...s.racer,
      slotIndex: s.slotIndex,
    }));
    const res = await runBattleMatch({
      runId: `${runIdPrefix}_r${rot.roundIndex}`,
      engineId,
      boardKey,
      track,
      racers: roundRacers,
      maxSteps,
      stepDtMs,
      stepTimeoutMs,
      firstStepTimeoutMs,
      kartsimPath,
      kartsimModule,
      exportKsv,
      exportKsvx,
      ratingsByTeam,
    });
    for (const d of res.egress.ratingDeltas) {
      ratingsByTeam[d.teamId] = d.ratingAfter;
    }
    rounds.push({
      roundIndex: rot.roundIndex,
      trackId: (res.diagnostics && res.diagnostics.trackId) || (track && (track.id || track.trackId)) || null,
      egress: res.egress,
    });
  }

  return {
    engineId,
    leaderboardId: resolveArenaLeaderboardId(engineId, boardKey),
    rotationsCount: rotations.length,
    finalRatings: { ...ratingsByTeam },
    rounds,
  };
}

if (!isMainThread && workerData && workerData.rekartRole === "tt-track-worker" && parentPort) {
  parentPort.on("message", async (msg) => {
    if (!msg || msg.type !== "run_match") return;
    try {
      const matchOpts = msg.matchOpts && typeof msg.matchOpts === "object"
        ? {
            ...msg.matchOpts,
            ...(msg.matchOpts.track ? { track: rehydrateTrackFromWorkerThread(msg.matchOpts.track) } : {}),
            ...(msg.matchOpts.mirroredTrack
              ? { mirroredTrack: rehydrateTrackFromWorkerThread(msg.matchOpts.mirroredTrack) }
              : {}),
          }
        : msg.matchOpts;
      const res = await runBattleMatch(matchOpts);
      parentPort.postMessage({ type: "match_result", reqId: msg.reqId, ok: true, result: res });
    } catch (err) {
      parentPort.postMessage({
        type: "match_result",
        reqId: msg.reqId,
        ok: false,
        error: {
          message: String((err && err.message) || err),
          code: (err && err.code) || null,
        },
      });
    }
  });
}
