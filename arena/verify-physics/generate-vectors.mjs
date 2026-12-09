#!/usr/bin/env node
/**
 * ReKart Arena — Public Physics Verification Vectors Generator (`rekart-physics-verification-vectors/v1`).
 *
 * Publishes zero source code, zero disassembly, and zero commercial asset/parameter dumps.
 * Instead, generates two cleanly separated verification vector sections:
 *   1. `offlineDemoVectors`: 3 real executable scenarios on the CC0 `demo_kart` + deterministic
 *      synthetic flat arena track at `32 ms` with V1 Exceed 7-bit control masks, populated with
 *      exact `expectedCheckpoints` produced by running the live `rekart_phys.wasm` engine through
 *      `createArenaEngine("rekart_phys")`.
 *   2. `crossClientProtocolCases`: 3 official-track cross-client verification recipes
 *      (`village_R01`, `forest_R02`, `ice_R01`) containing only public track IDs, public SHA-256
 *      digests from `arena/byoa/official-hashes.json`, deterministic `inputScript` timelines,
 *      and structured comparison instructions for competitors who own the original client + local BYOA pack.
 *
 * Zero npm dependencies (pure Node.js built-ins + read-only imports from `WebClient/public/`).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  ARENA_CONTROL_BITS,
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
  createArenaEngine,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { legacySnapshotToCallerData } from "../../WebClient/public/engine/rekart-phys-backend.js";
import { buildTrackSidecar } from "../../WebClient/public/engine/rekart-phys-track.js";
import { hashKartPhysics, sha256File } from "../byoa/canonical-hash.mjs";
import { loadDefaultOfficialHashes } from "../byoa/official-hashes.mjs";

export const VECTORS_SCHEMA = "rekart-physics-verification-vectors/v1";
export const SPEED_TIER_DEFAULT = "official_default";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const DEFAULT_VECTORS_PATH = path.join(__dirname, "vectors.json");
export const DEFAULT_WASM_PATH = path.join(REPO_ROOT, "WebClient", "public", "assets", "rekart_phys.wasm");
export const DEFAULT_DEMO_KART_PATH = path.join(
  REPO_ROOT,
  "WebClient",
  "public",
  "assets",
  "demo-pack",
  "karts",
  "demo_kart.json"
);

export const DEFAULT_SYNTHETIC_TRACK_SPEC = Object.freeze({
  trackId: "verify_flat_arena",
  widthM: 1200,
  lengthM: 1200,
  groundZ: 0,
  coordSystem: "z-up",
  surfaceTag: "normal",
});

export const DEFAULT_DEMO_START_POSE = Object.freeze({
  position: Object.freeze([0, 400, 0.25]),
  orientation: Object.freeze([1, 0, 0, 0]),
  velocity: Object.freeze([0, 0, 0]),
  right: Object.freeze([1, 0, 0]),
  up: Object.freeze([0, 0, 1]),
  forward: Object.freeze([0, -1, 0]),
  bodyToWorld: Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]),
});

const CONTROL_KEY_ORDER = Object.freeze([
  ["UP", ARENA_CONTROL_BITS.UP],
  ["DOWN", ARENA_CONTROL_BITS.DOWN],
  ["LEFT", ARENA_CONTROL_BITS.LEFT],
  ["RIGHT", ARENA_CONTROL_BITS.RIGHT],
  ["SHIFT", ARENA_CONTROL_BITS.SHIFT],
  ["CTRL", ARENA_CONTROL_BITS.CTRL],
  ["EXCEED_X", ARENA_CONTROL_BITS.EXCEED_X],
]);

export function mask7BitToKeys(mask7Bit) {
  const m = (Number(mask7Bit) | 0) & ARENA_CONTROL_BITS.MASK;
  const keys = [];
  for (const [name, bit] of CONTROL_KEY_ORDER) {
    if (m & bit) keys.push(name);
  }
  return keys;
}

function makeSegment(startMs, endMs, mask7Bit) {
  const mask = (Number(mask7Bit) | 0) & ARENA_CONTROL_BITS.MASK;
  return {
    startMs,
    endMs,
    mask7Bit: mask,
    keys: mask7BitToKeys(mask),
  };
}

function normNum(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n === 0 ? 0 : n;
}

function normVec(arr, len, fallback) {
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Array.isArray(arr) && i < arr.length ? normNum(arr[i]) : fallback[i];
  }
  return out;
}

/**
 * Extract the exact public verification checkpoint payload from a `PublicFrameState`.
 */
export function extractCheckpointFields(frame) {
  const f = frame && typeof frame === "object" ? frame : {};
  return {
    timeMs: Math.round(normNum(f.timeMs)),
    position: normVec(f.position, 3, [0, 0, 0]),
    velocity: normVec(f.velocity, 3, [0, 0, 0]),
    orientation: normVec(f.orientation, 4, [1, 0, 0, 0]),
    speedKmh: normNum(f.speedKmh),
    forwardSpeed: normNum(f.forwardSpeed),
    lateralSpeed: normNum(f.lateralSpeed),
    driftGauge: normNum(f.driftGauge),
    nitroSlots: Math.round(normNum(f.nitroSlots)),
    exceedGauge: normNum(f.exceedGauge),
    exceedActive: Boolean(f.exceedActive),
    miniBoostReady: Boolean(f.miniBoostReady),
    grounded: Boolean(f.grounded),
    drifting: Boolean(f.drifting),
    boostActive: Boolean(f.boostActive),
  };
}

/**
 * Expand a deterministic `inputScript` (`[{ startMs, endMs, mask7Bit, keys }]`) into
 * per-step 7-bit control masks at `stepDtMs` intervals for `[0, durationMs)`.
 */
export function expandInputScriptToMasks(inputScript, durationMs, stepDtMs = ARENA_STEP_DT_MS) {
  const dt = Number(stepDtMs) > 0 ? Math.trunc(Number(stepDtMs)) : ARENA_STEP_DT_MS;
  const totalMs = Math.max(0, Math.trunc(Number(durationMs) || 0));
  if (totalMs % dt !== 0) {
    throw new Error(`durationMs (${totalMs}) must be an exact multiple of stepDtMs (${dt})`);
  }
  const steps = totalMs / dt;
  const masks = new Uint8Array(steps);
  const segs = Array.isArray(inputScript) ? inputScript : [];
  for (let i = 0; i < steps; i += 1) {
    const t = i * dt;
    let mask = 0;
    for (const seg of segs) {
      if (t >= seg.startMs && t < seg.endMs) {
        mask = (Number(seg.mask7Bit) | 0) & ARENA_CONTROL_BITS.MASK;
        break;
      }
    }
    masks[i] = mask;
  }
  return masks;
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
 * Build a deterministic, self-contained synthetic flat Z-up track usable by both
 * `rekart_phys.wasm` and external BYOE `kartsim` modules (zero commercial track assets).
 */
export function buildVerificationSyntheticTrack(spec = DEFAULT_SYNTHETIC_TRACK_SPEC) {
  const trackId = String((spec && spec.trackId) || DEFAULT_SYNTHETIC_TRACK_SPEC.trackId);
  const widthM = Number(spec && spec.widthM) > 0 ? Number(spec.widthM) : 1200;
  const lengthM = Number(spec && spec.lengthM) > 0 ? Number(spec.lengthM) : 1200;
  const groundZ = Number.isFinite(Number(spec && spec.groundZ)) ? Number(spec.groundZ) : 0;

  const vertices = [
    [0, 0, groundZ, 0, 0],
    [widthM, 0, groundZ, 0, 0],
    [widthM, lengthM, groundZ, 0, 0],
    [0, lengthM, groundZ, 0, 0],
  ];
  const indices = [0, 1, 2, 0, 2, 3];
  const bytes = 44 + 204 + vertices.length * 20 + indices.length * 4;
  const raw = Buffer.alloc(bytes);
  raw.write("KTRK", 0, "ascii");
  raw.writeUInt32LE(2, 4);
  raw.writeUInt32LE(1, 8);
  raw.writeUInt32LE(4, 12);
  raw.writeUInt32LE(2, 16);

  const bMin = [0, 0, groundZ];
  const bMax = [widthM, lengthM, groundZ];
  for (let axis = 0; axis < 3; axis += 1) {
    raw.writeFloatLE(bMin[axis], 20 + axis * 4);
    raw.writeFloatLE(bMax[axis], 32 + axis * 4);
  }
  let offset = 44;
  raw.write("VERIFY_FLOOR_0", offset, 48, "ascii");
  raw.write(trackId.slice(0, 95), offset + 96, 96, "ascii");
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
    id: trackId,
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
    cGroundZ: groundZ,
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

  const halfW = widthM * 0.5;
  const halfL = lengthM * 0.5;
  const flatVertices = [
    -halfW, -halfL, groundZ,
    halfW, -halfL, groundZ,
    halfW, halfL, groundZ,
    -halfW, halfL, groundZ,
  ];

  const startPose = {
    position: [...DEFAULT_DEMO_START_POSE.position],
    orientation: [...DEFAULT_DEMO_START_POSE.orientation],
    velocity: [...DEFAULT_DEMO_START_POSE.velocity],
    right: [...DEFAULT_DEMO_START_POSE.right],
    up: [...DEFAULT_DEMO_START_POSE.up],
    forward: [...DEFAULT_DEMO_START_POSE.forward],
    bodyToWorld: [...DEFAULT_DEMO_START_POSE.bodyToWorld],
  };

  const routeSections = [
    {
      id: 0,
      points: [
        [0, halfL - 50, groundZ],
        [0, -(halfL - 50), groundZ],
      ],
      next: [],
      prev: [],
      surfaceTag: "normal",
    },
  ];

  return {
    id: trackId,
    trackId,
    laps: 1,
    ktkzBytes: wrapKtkz(raw),
    sidecarBytes,
    startPose,
    routeSections,
    vertices: flatVertices,
    indices,
    surfaceTags: ["normal", "normal"],
  };
}

let cachedDefaultAssets = null;

/**
 * Load and cache `rekart_phys.wasm` + CC0 `demo_kart.json` with SHA-256 digests.
 */
export function loadDefaultRekartPhysRuntimeAssets({
  wasmPath = DEFAULT_WASM_PATH,
  demoKartPath = DEFAULT_DEMO_KART_PATH,
} = {}) {
  if (
    cachedDefaultAssets &&
    cachedDefaultAssets.wasmPath === path.resolve(wasmPath) &&
    cachedDefaultAssets.demoKartPath === path.resolve(demoKartPath)
  ) {
    return cachedDefaultAssets;
  }
  const resolvedWasm = path.resolve(wasmPath);
  const resolvedDemoKart = path.resolve(demoKartPath);
  const wasmBytes = fs.readFileSync(resolvedWasm);
  const wasmSha256 = crypto.createHash("sha256").update(wasmBytes).digest("hex");
  const wasmModule = new WebAssembly.Module(wasmBytes);
  const demoKart = JSON.parse(fs.readFileSync(resolvedDemoKart, "utf8"));
  const demoKartFileSha256 = sha256File(resolvedDemoKart);
  const demoKartPhysicsSha256 = hashKartPhysics(demoKart);

  const bundle = Object.freeze({
    wasmPath: resolvedWasm,
    demoKartPath: resolvedDemoKart,
    wasmBytes,
    wasmModule,
    wasmSha256,
    demoKart,
    demoKartFileSha256,
    demoKartPhysicsSha256,
  });
  if (resolvedWasm === DEFAULT_WASM_PATH && resolvedDemoKart === DEFAULT_DEMO_KART_PATH) {
    cachedDefaultAssets = bundle;
  }
  return bundle;
}

const { UP, LEFT, RIGHT, SHIFT, CTRL, EXCEED_X } = ARENA_CONTROL_BITS;

export const OFFLINE_DEMO_CASE_SPECS = Object.freeze([
  Object.freeze({
    caseId: "demo_straight_launch_32ms",
    title: "直线全油门起步加速 (32 ms, demo_kart)",
    description:
      "Standing launch with sustained full throttle (UP) over 0..2560 ms (80 steps at 32 ms) on a flat Z-up arena floor, verifying baseline acceleration curve, air drag, and forward integration.",
    trackId: DEFAULT_SYNTHETIC_TRACK_SPEC.trackId,
    kartId: "demo_kart",
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: SPEED_TIER_DEFAULT,
    durationMs: 2560,
    checkpointTimesMs: Object.freeze([0, 320, 640, 1280, 1920, 2560]),
    inputScript: Object.freeze([
      makeSegment(0, 2560, UP),
    ]),
  }),
  Object.freeze({
    caseId: "demo_drift_steer_miniboost_32ms",
    title: "直线起步 + 右漂移 + 反打拉正 + 小喷 (32 ms, demo_kart)",
    description:
      "Accelerates straight, enters a right drift (UP+RIGHT+SHIFT), counter-steers left (UP+LEFT) to arm mini-boost, releases throttle briefly inside the opportunity window, and re-applies throttle to trigger mini-boost and Exceed gauge charging over 0..3200 ms.",
    trackId: DEFAULT_SYNTHETIC_TRACK_SPEC.trackId,
    kartId: "demo_kart",
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: SPEED_TIER_DEFAULT,
    durationMs: 3200,
    checkpointTimesMs: Object.freeze([0, 1024, 1600, 2048, 2240, 2560, 3200]),
    inputScript: Object.freeze([
      makeSegment(0, 1024, UP),
      makeSegment(1024, 1600, UP | RIGHT | SHIFT),
      makeSegment(1600, 2112, UP | LEFT),
      makeSegment(2112, 2240, 0),
      makeSegment(2240, 3200, UP),
    ]),
  }),
  Object.freeze({
    caseId: "demo_nitro_exceed_32ms",
    title: "直线 + 漂移集气 + 氮气 (CTRL) + V1 迅捷 (X) 按键序列 (32 ms, demo_kart)",
    description:
      "Drives straight acceleration, drift gauge charging, counter-steer recovery, mini-boost trigger combined with CTRL nitro gating, V1 Exceed X-key gating while Exceed gauge charges above auto-charge speed, and a follow-up left drift entry over 0..3200 ms.",
    trackId: DEFAULT_SYNTHETIC_TRACK_SPEC.trackId,
    kartId: "demo_kart",
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: SPEED_TIER_DEFAULT,
    durationMs: 3200,
    checkpointTimesMs: Object.freeze([0, 1024, 1600, 2048, 2240, 2560, 2944, 3200]),
    inputScript: Object.freeze([
      makeSegment(0, 1024, UP),
      makeSegment(1024, 1600, UP | RIGHT | SHIFT),
      makeSegment(1600, 2112, UP | LEFT),
      makeSegment(2112, 2240, 0),
      makeSegment(2240, 2560, UP | CTRL),
      makeSegment(2560, 2944, UP | EXCEED_X),
      makeSegment(2944, 3200, UP | LEFT | SHIFT),
    ]),
  }),
]);

export const CROSS_CLIENT_PROTOCOL_CASE_SPECS = Object.freeze([
  Object.freeze({
    caseId: "village_R01_launch_and_drift",
    title: "城镇 高速公路 — 起步直线与首弯右漂验证 (0..6400 ms)",
    trackId: "village_R01",
    trackDisplay: "城镇 高速公路",
    kartIdHint: "any_byoa_verified_kart",
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: SPEED_TIER_DEFAULT,
    durationMs: 6400,
    checkpointTimesMs: Object.freeze([0, 1024, 2048, 3200, 4160, 5120, 6400]),
    inputScript: Object.freeze([
      makeSegment(0, 2048, UP),
      makeSegment(2048, 2816, UP | RIGHT | SHIFT),
      makeSegment(2816, 3328, UP | LEFT),
      makeSegment(3328, 3424, 0),
      makeSegment(3424, 4800, UP),
      makeSegment(4800, 5120, UP | CTRL),
      makeSegment(5120, 5760, UP | EXCEED_X),
      makeSegment(5760, 6400, UP),
    ]),
    focusMetrics: Object.freeze([
      "standing start acceleration curve on official village_R01 asphalt",
      "drift entry threshold, slip angle, and driftGauge accumulation",
      "counter-steer mini-boost opportunity window and post-boost speed",
      "nitro / V1 Exceed gating and gauge progression",
    ]),
  }),
  Object.freeze({
    caseId: "forest_R02_hairpin_drift_chain",
    title: "森林 发夹 — 连续发夹漂移、反打与加速衔接验证 (0..6400 ms)",
    trackId: "forest_R02",
    trackDisplay: "森林 发夹",
    kartIdHint: "any_byoa_verified_kart",
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: SPEED_TIER_DEFAULT,
    durationMs: 6400,
    checkpointTimesMs: Object.freeze([0, 1280, 2240, 3200, 4480, 5440, 6400]),
    inputScript: Object.freeze([
      makeSegment(0, 1600, UP),
      makeSegment(1600, 2368, UP | LEFT | SHIFT),
      makeSegment(2368, 2880, UP | RIGHT),
      makeSegment(2880, 2976, 0),
      makeSegment(2976, 3840, UP),
      makeSegment(3840, 4608, UP | RIGHT | SHIFT),
      makeSegment(4608, 5120, UP | LEFT),
      makeSegment(5120, 5216, 0),
      makeSegment(5216, 5760, UP | CTRL),
      makeSegment(5760, 6400, UP | EXCEED_X),
    ]),
    focusMetrics: Object.freeze([
      "chained left/right hairpin drift angular response and lateral scrub",
      "multi-drift gauge preservation and nitro slot grant timing",
      "double mini-boost timing and exit speed delta vs original client",
    ]),
  }),
  Object.freeze({
    caseId: "ice_R01_low_friction_slide",
    title: "冰河 滑雪场 — 低摩擦冰面侧滑与反打救车验证 (0..6400 ms)",
    trackId: "ice_R01",
    trackDisplay: "冰河 滑雪场",
    kartIdHint: "any_byoa_verified_kart",
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: SPEED_TIER_DEFAULT,
    durationMs: 6400,
    checkpointTimesMs: Object.freeze([0, 1280, 2560, 3520, 4480, 5440, 6400]),
    inputScript: Object.freeze([
      makeSegment(0, 1920, UP),
      makeSegment(1920, 2688, UP | RIGHT | SHIFT),
      makeSegment(2688, 3456, UP | LEFT),
      makeSegment(3456, 3552, 0),
      makeSegment(3552, 4800, UP),
      makeSegment(4800, 5376, UP | LEFT | SHIFT),
      makeSegment(5376, 5888, UP | RIGHT),
      makeSegment(5888, 6400, UP | EXCEED_X),
    ]),
    focusMetrics: Object.freeze([
      "ice surface grip/slip multiplier on lateral velocity decay",
      "counter-steer yaw recovery duration on low-friction ice",
      "driftGauge & mini-boost window sensitivity under extended slip",
    ]),
  }),
]);

/**
 * Execute a verification case against `createArenaEngine("rekart_phys")` using exact 32 ms lockstep.
 */
export async function executeVectorOnRekartPhys({
  vector,
  track = null,
  kart = null,
  assets = null,
} = {}) {
  const runtimeAssets = assets || loadDefaultRekartPhysRuntimeAssets();
  const activeTrack = track || buildVerificationSyntheticTrack(vector.syntheticTrackSpec || DEFAULT_SYNTHETIC_TRACK_SPEC);
  const activeKart = kart || runtimeAssets.demoKart;
  const startPose = vector.startPose || activeTrack.startPose;
  const stepDtMs = Number(vector.stepDtMs) > 0 ? Math.trunc(Number(vector.stepDtMs)) : ARENA_STEP_DT_MS;
  const masks = expandInputScriptToMasks(vector.inputScript, vector.durationMs, stepDtMs);
  const checkpointSet = new Set(vector.checkpointTimesMs || []);

  const engine = await createArenaEngine({
    engineId: ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: runtimeAssets.wasmSha256,
    staticGeometry: {
      id: activeTrack.id || activeTrack.trackId,
      routeSections: activeTrack.routeSections || [],
    },
    backendContext: {
      purpose: "product",
      wasmBytes: runtimeAssets.wasmBytes,
      wasmModule: runtimeAssets.wasmModule,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: runtimeAssets.wasmSha256 },
      callerDataProvider: (frame) => {
        const sp = startPose || {};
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
        return { ok: true, data: mapped };
      },
      kart: {
        id: String(activeKart.id || vector.kartId || "demo_kart"),
        core: activeKart.core,
        runtime: activeKart.runtime,
        geometry: activeKart.geometry || { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: String(activeTrack.id || activeTrack.trackId || vector.trackId),
        ktkzBytes: activeTrack.ktkzBytes,
        sidecarBytes: activeTrack.sidecarBytes,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
      ground: { enabled: true },
      race: { laps: Number(activeTrack.laps) || 1 },
    },
  });

  try {
    await engine.init();
    if (
      engine.backend &&
      typeof engine.backend.setItemInventoryMax === "function" &&
      Number.isInteger(activeKart.speedSlotCapacity) &&
      activeKart.speedSlotCapacity >= 1
    ) {
      engine.backend.setItemInventoryMax(activeKart.speedSlotCapacity);
    }

    const initialFrame = engine.reset({ startPose, immediateRelease: true });
    const observedCheckpoints = [];
    if (checkpointSet.has(0)) {
      observedCheckpoints.push(extractCheckpointFields(initialFrame));
    }

    const t0 = process.hrtime.bigint();
    for (let i = 0; i < masks.length; i += 1) {
      if (engine.backend && typeof engine.backend.grantGaugeItem === "function") {
        engine.backend.grantGaugeItem();
      }
      const frame = engine.step(stepDtMs, masks[i]);
      const tMs = Math.round(Number(frame.timeMs) || (i + 1) * stepDtMs);
      if (checkpointSet.has(tMs)) {
        observedCheckpoints.push(extractCheckpointFields(frame));
      }
    }
    const elapsedNs = Number(process.hrtime.bigint() - t0);
    const elapsedMs = Math.max(elapsedNs / 1e6, 1e-6);
    const steps = masks.length;

    return {
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: engine.engineSha256 || runtimeAssets.wasmSha256,
      steps,
      elapsedMs,
      stepsPerSec: (steps * 1000) / elapsedMs,
      msPerStep: elapsedMs / Math.max(1, steps),
      observedCheckpoints,
    };
  } finally {
    engine.dispose();
  }
}

/**
 * Generate the complete `vectors.json` payload by running all `offlineDemoVectors` live
 * on `rekart_phys.wasm` and attaching the 3 `crossClientProtocolCases`.
 */
export async function generateVectorsDocument({
  wasmPath = DEFAULT_WASM_PATH,
  demoKartPath = DEFAULT_DEMO_KART_PATH,
} = {}) {
  const assets = loadDefaultRekartPhysRuntimeAssets({ wasmPath, demoKartPath });
  const officialHashes = loadDefaultOfficialHashes();
  const synthTrack = buildVerificationSyntheticTrack(DEFAULT_SYNTHETIC_TRACK_SPEC);

  const offlineDemoVectors = [];
  for (const spec of OFFLINE_DEMO_CASE_SPECS) {
    const startPose = {
      position: [...DEFAULT_DEMO_START_POSE.position],
      orientation: [...DEFAULT_DEMO_START_POSE.orientation],
      velocity: [...DEFAULT_DEMO_START_POSE.velocity],
      right: [...DEFAULT_DEMO_START_POSE.right],
      up: [...DEFAULT_DEMO_START_POSE.up],
      forward: [...DEFAULT_DEMO_START_POSE.forward],
      bodyToWorld: [...DEFAULT_DEMO_START_POSE.bodyToWorld],
    };
    const vectorInput = {
      ...spec,
      syntheticTrackSpec: { ...DEFAULT_SYNTHETIC_TRACK_SPEC },
      startPose,
    };
    const runRes = await executeVectorOnRekartPhys({
      vector: vectorInput,
      track: synthTrack,
      kart: assets.demoKart,
      assets,
    });

    offlineDemoVectors.push({
      caseId: spec.caseId,
      title: spec.title,
      description: spec.description,
      trackId: spec.trackId,
      kartId: spec.kartId,
      kartPhysicsSha256: assets.demoKartPhysicsSha256,
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: runRes.engineSha256,
      stepDtMs: spec.stepDtMs,
      speedTier: spec.speedTier,
      durationMs: spec.durationMs,
      totalSteps: spec.durationMs / spec.stepDtMs,
      syntheticTrackSpec: { ...DEFAULT_SYNTHETIC_TRACK_SPEC },
      startPose,
      inputScript: spec.inputScript.map((s) => ({ ...s, keys: [...s.keys] })),
      checkpointTimesMs: [...spec.checkpointTimesMs],
      expectedCheckpoints: runRes.observedCheckpoints,
    });
  }

  const crossClientProtocolCases = CROSS_CLIENT_PROTOCOL_CASE_SPECS.map((spec) => {
    const hashEntry = officialHashes.tracks && officialHashes.tracks[spec.trackId];
    if (!hashEntry || !hashEntry.sha256) {
      throw new Error(`crossClientProtocolCase "${spec.caseId}" references track "${spec.trackId}" missing from official-hashes.json`);
    }
    return {
      caseId: spec.caseId,
      title: spec.title,
      trackId: spec.trackId,
      trackDisplay: spec.trackDisplay,
      trackPhysicsSha256: hashEntry.sha256,
      trackMode: hashEntry.mode,
      kartIdHint: spec.kartIdHint,
      stepDtMs: spec.stepDtMs,
      speedTier: spec.speedTier,
      durationMs: spec.durationMs,
      totalSteps: spec.durationMs / spec.stepDtMs,
      inputScript: spec.inputScript.map((s) => ({ ...s, keys: [...s.keys] })),
      checkpointTimesMs: [...spec.checkpointTimesMs],
      focusMetrics: [...spec.focusMetrics],
      verificationProtocol: {
        prerequisites: [
          "Locally installed original client + locally extracted physics-only BYOA cache verified via `node arena/byoa/rekart-arena-init.mjs --pack <extracted-dir> --out ./.rekart-arena-cache`.",
          "Zero commercial assets, textures, audio, or source files are included in this repository or in emitted diff reports.",
        ],
        runRekartPhysCmd: `node arena/verify-physics/run-verify-vectors.mjs --case ${spec.caseId} --byoa-pack ./.rekart-arena-cache --kart <your_kart_id> --emit-diff-report ./diff-${spec.caseId}.json`,
        compareKartSimCmd: `node arena/verify-physics/run-verify-vectors.mjs --case ${spec.caseId} --byoa-pack ./.rekart-arena-cache --kart <your_kart_id> --compare-kartsim /path/to/headless-kartsim.mjs --emit-diff-report ./diff-${spec.caseId}-vs-kartsim.json`,
        originalClientSteps: [
          `1. Select track "${spec.trackId}" (${spec.trackDisplay}) and the exact same verified kart ID in your local original client under Speed mode (${spec.speedTier}).`,
          "2. Drive the exact 32 ms inputScript sequence from race GO release (or inspect the corresponding `.ksv` replay / per-step state timestamps at `checkpointTimesMs`).",
          "3. Record observed original-client checkpoint speeds, positions, driftGauge, mini-boost timing, and V1 Exceed activation into `clientNotes.observedOriginalClientCheckpoints` inside the emitted `diff-report.json`.",
          "4. Open a public issue attaching ONLY the plain JSON `diff-report.json` (never upload copyrighted client files, binaries, or extracted assets).",
        ],
      },
    };
  });

  return {
    schema: VECTORS_SCHEMA,
    purpose:
      "Public black-box physics verification vectors enabling zero-source, zero-IP 3-way validation across ReKart (rekart_phys.wasm), external BYOE KartSim, and competitors' own local original clients.",
    coordSystem: "z-up",
    quaternionOrder: "wxyz",
    stepDtMs: ARENA_STEP_DT_MS,
    speedTier: SPEED_TIER_DEFAULT,
    controlMaskBits: {
      UP: ARENA_CONTROL_BITS.UP,
      DOWN: ARENA_CONTROL_BITS.DOWN,
      LEFT: ARENA_CONTROL_BITS.LEFT,
      RIGHT: ARENA_CONTROL_BITS.RIGHT,
      SHIFT: ARENA_CONTROL_BITS.SHIFT,
      CTRL: ARENA_CONTROL_BITS.CTRL,
      EXCEED_X: ARENA_CONTROL_BITS.EXCEED_X,
      MASK: ARENA_CONTROL_BITS.MASK,
    },
    engineProvenance: {
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: assets.wasmSha256,
      demoKartId: "demo_kart",
      demoKartFileSha256: assets.demoKartFileSha256,
      demoKartPhysicsSha256: assets.demoKartPhysicsSha256,
    },
    offlineDemoVectors,
    crossClientProtocolCases,
  };
}

function parseCliArgs(argv) {
  const opts = {
    out: DEFAULT_VECTORS_PATH,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("Usage: node arena/verify-physics/generate-vectors.mjs [--out <vectors.json>]");
    process.exit(0);
  }
  const doc = await generateVectorsDocument();
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, JSON.stringify(doc, null, 2) + "\n", "utf8");
  console.log(
    `PASS generate-vectors out=${opts.out} offlineDemoVectors=${doc.offlineDemoVectors.length} crossClientProtocolCases=${doc.crossClientProtocolCases.length} engineSha256=${doc.engineProvenance.engineSha256.slice(0, 16)}...`
  );
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
