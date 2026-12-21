#!/usr/bin/env node
/**
 * ReKart Arena — Public Physics Verification & Cross-Engine Diff Runner (`run-verify-vectors.mjs`).
 *
 * Capabilities:
 *   1. Offline 0-ULP Verification (`--engine rekart_phys`, default):
 *      Executes all `offlineDemoVectors` from `vectors.json` against `createArenaEngine("rekart_phys")`
 *      with live `rekart_phys.wasm` + CC0 `demo_kart.json`, asserting exact `maxAbsDelta === 0`
 *      against `expectedCheckpoints` and measuring real step throughput (`steps/s` and `ms/step`).
 *   2. Side-by-Side KartSim Comparison (`--compare-kartsim <path>`):
 *      Runs the EXACT same `inputScript` on both `rekart_phys` and a user-supplied BYOE headless
 *      KartSim ESM module (`createSession`), computing:
 *        - Speed ratio (`rekartStepsPerSec / kartsimStepsPerSec`)
 *        - Exact per-checkpoint field deltas (`positionMaxDeltaM`, `speedMaxDeltaKmh`,
 *          `driftGaugeMaxDelta`, `exceedMismatchCount`, etc.)
 *   3. Standardized Zero-IP Diff Report (`--emit-diff-report <out.json>`):
 *      Emits a `rekart-physics-diff-report/v1` JSON containing ONLY public metadata, input scripts,
 *      observed/expected numeric checkpoints, deltas, and `clientNotes` template (zero copyrighted
 *      assets or source code) ready for issue submission & 3-way verification with a local original client.
 *   4. Optional Local BYOA Cross-Client Cases (`--byoa-pack <cache-dir> --kart <kartId> --case <id>`):
 *      Verifies a local BYOA track/kart against `arena/byoa/official-hashes.json` and executes
 *      `crossClientProtocolCases` (`village_R01`, `forest_R02`, `ice_R01`) locally.
 *
 * Zero npm dependencies (pure Node.js built-ins + read-only imports from `WebClient/public/`).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
  assertSupportedArenaEngineId,
  createArenaEngine,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { startPoseFromTrackStart } from "../../WebClient/public/engine/rekart-phys-backend.js";
import {
  buildTrackRailBlob,
  buildTrackSidecar,
  trackSceneTransform,
} from "../../WebClient/public/engine/rekart-phys-track.js";
import {
  applyOfficialKartCollisionBounds,
  resolveOfficialKartRuntimeSpec,
  collectTrackPhysicsComponents,
  isExcludedCrossoverTrack,
  loadDefaultBlacklist,
  loadDefaultOfficialHashes,
  loadPackPhysicsTables,
  verifyKartEntry,
  verifyTrackEntry,
} from "../byoa/official-hashes.mjs";
import {
  DEFAULT_SYNTHETIC_TRACK_SPEC,
  DEFAULT_VECTORS_PATH,
  VECTORS_SCHEMA,
  buildVerificationSyntheticTrack,
  executeVectorOnRekartPhys,
  expandInputScriptToMasks,
  extractCheckpointFields,
  loadDefaultRekartPhysRuntimeAssets,
} from "./generate-vectors.mjs";
import {
  KSVX_FRAME_FIELDS,
  KSVX_SCHEMA,
  encodeKsvxBinary,
  serializeKsvxDoc,
} from "./ksvx-codec.mjs";

export const DIFF_REPORT_SCHEMA = "rekart-physics-diff-report/v1";

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, payload) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

function finiteOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : 0;
}

function vec3Dist(a, b) {
  const dx = finiteOrZero(a && a[0]) - finiteOrZero(b && b[0]);
  const dy = finiteOrZero(a && a[1]) - finiteOrZero(b && b[1]);
  const dz = finiteOrZero(a && a[2]) - finiteOrZero(b && b[2]);
  return Math.hypot(dx, dy, dz);
}

function vecMaxAbsDiff(a, b, len) {
  let maxD = 0;
  for (let i = 0; i < len; i += 1) {
    const d = Math.abs(finiteOrZero(a && a[i]) - finiteOrZero(b && b[i]));
    if (d > maxD) maxD = d;
  }
  return maxD;
}

function quatMaxAbsDiff(a, b) {
  let posMax = 0;
  let negMax = 0;
  for (let i = 0; i < 4; i += 1) {
    const av = finiteOrZero(a && a[i]);
    const bv = finiteOrZero(b && b[i]);
    const dp = Math.abs(av - bv);
    const dn = Math.abs(av + bv);
    if (dp > posMax) posMax = dp;
    if (dn > negMax) negMax = dn;
  }
  return Math.min(posMax, negMax);
}

/**
 * Compare two checkpoint sequences and compute exact per-field maximum deltas
 * plus per-checkpoint delta breakdown.
 */
export function compareCheckpoints(observedCheckpoints, expectedCheckpoints, { tolerance = 0 } = {}) {
  const obs = Array.isArray(observedCheckpoints) ? observedCheckpoints : [];
  const exp = Array.isArray(expectedCheckpoints) ? expectedCheckpoints : [];
  const tol = Number.isFinite(Number(tolerance)) && Number(tolerance) >= 0 ? Number(tolerance) : 0;

  const matchedCount = Math.min(obs.length, exp.length);
  const countMismatch = Math.abs(obs.length - exp.length);

  let positionMaxDeltaM = 0;
  let velocityMaxDeltaMps = 0;
  let orientationMaxDelta = 0;
  let speedMaxDeltaKmh = 0;
  let forwardSpeedMaxDeltaMps = 0;
  let lateralSpeedMaxDeltaMps = 0;
  let driftGaugeMaxDelta = 0;
  let nitroSlotsMaxDelta = 0;
  let exceedGaugeMaxDelta = 0;
  let maxAbsDelta = 0;

  let timeMsMismatchCount = 0;
  let exceedMismatchCount = 0;
  let miniBoostMismatchCount = 0;
  let driftingMismatchCount = 0;
  let boostActiveMismatchCount = 0;
  let groundedMismatchCount = 0;

  const perCheckpointDeltas = [];

  for (let i = 0; i < matchedCount; i += 1) {
    const o = obs[i];
    const e = exp[i];

    const posDistM = vec3Dist(o.position, e.position);
    const posComp = vecMaxAbsDiff(o.position, e.position, 3);
    const velDistMps = vec3Dist(o.velocity, e.velocity);
    const velComp = vecMaxAbsDiff(o.velocity, e.velocity, 3);
    const oriDiff = quatMaxAbsDiff(o.orientation, e.orientation);
    const speedDiff = Math.abs(finiteOrZero(o.speedKmh) - finiteOrZero(e.speedKmh));
    const fwdDiff = Math.abs(finiteOrZero(o.forwardSpeed) - finiteOrZero(e.forwardSpeed));
    const latDiff = Math.abs(finiteOrZero(o.lateralSpeed) - finiteOrZero(e.lateralSpeed));
    const gaugeDiff = Math.abs(finiteOrZero(o.driftGauge) - finiteOrZero(e.driftGauge));
    const nitroDiff = Math.abs(finiteOrZero(o.nitroSlots) - finiteOrZero(e.nitroSlots));
    const exceedGaugeDiff = Math.abs(finiteOrZero(o.exceedGauge) - finiteOrZero(e.exceedGauge));

    const timeMismatch = Math.round(finiteOrZero(o.timeMs)) !== Math.round(finiteOrZero(e.timeMs));
    const exceedMismatch = Boolean(o.exceedActive) !== Boolean(e.exceedActive);
    const miniBoostMismatch = Boolean(o.miniBoostReady) !== Boolean(e.miniBoostReady);
    const driftingMismatch =
      e.drifting !== undefined ? Boolean(o.drifting) !== Boolean(e.drifting) : false;
    const boostActiveMismatch =
      e.boostActive !== undefined ? Boolean(o.boostActive) !== Boolean(e.boostActive) : false;
    const groundedMismatch =
      e.grounded !== undefined ? Boolean(o.grounded) !== Boolean(e.grounded) : false;

    if (posDistM > positionMaxDeltaM) positionMaxDeltaM = posDistM;
    if (velDistMps > velocityMaxDeltaMps) velocityMaxDeltaMps = velDistMps;
    if (oriDiff > orientationMaxDelta) orientationMaxDelta = oriDiff;
    if (speedDiff > speedMaxDeltaKmh) speedMaxDeltaKmh = speedDiff;
    if (fwdDiff > forwardSpeedMaxDeltaMps) forwardSpeedMaxDeltaMps = fwdDiff;
    if (latDiff > lateralSpeedMaxDeltaMps) lateralSpeedMaxDeltaMps = latDiff;
    if (gaugeDiff > driftGaugeMaxDelta) driftGaugeMaxDelta = gaugeDiff;
    if (nitroDiff > nitroSlotsMaxDelta) nitroSlotsMaxDelta = nitroDiff;
    if (exceedGaugeDiff > exceedGaugeMaxDelta) exceedGaugeMaxDelta = exceedGaugeDiff;

    const localNumericMax = Math.max(
      posDistM,
      posComp,
      velDistMps,
      velComp,
      oriDiff,
      speedDiff,
      fwdDiff,
      latDiff,
      gaugeDiff,
      nitroDiff,
      exceedGaugeDiff
    );
    if (localNumericMax > maxAbsDelta) maxAbsDelta = localNumericMax;

    if (timeMismatch) timeMsMismatchCount += 1;
    if (exceedMismatch) exceedMismatchCount += 1;
    if (miniBoostMismatch) miniBoostMismatchCount += 1;
    if (driftingMismatch) driftingMismatchCount += 1;
    if (boostActiveMismatch) boostActiveMismatchCount += 1;
    if (groundedMismatch) groundedMismatchCount += 1;

    perCheckpointDeltas.push({
      index: i,
      timeMs: Math.round(finiteOrZero(e.timeMs)),
      observedTimeMs: Math.round(finiteOrZero(o.timeMs)),
      positionDeltaM: posDistM,
      velocityDeltaMps: velDistMps,
      orientationDelta: oriDiff,
      speedDeltaKmh: speedDiff,
      forwardSpeedDeltaMps: fwdDiff,
      lateralSpeedDeltaMps: latDiff,
      driftGaugeDelta: gaugeDiff,
      nitroSlotsDelta: nitroDiff,
      exceedGaugeDelta: exceedGaugeDiff,
      exceedMismatch,
      miniBoostMismatch,
      driftingMismatch,
      boostActiveMismatch,
      groundedMismatch,
    });
  }

  const totalBooleanMismatches =
    timeMsMismatchCount +
    exceedMismatchCount +
    miniBoostMismatchCount +
    driftingMismatchCount +
    boostActiveMismatchCount +
    groundedMismatchCount;

  const ok = countMismatch === 0 && maxAbsDelta <= tol && totalBooleanMismatches === 0;

  return {
    ok,
    tolerance: tol,
    matchedCheckpoints: matchedCount,
    expectedCheckpoints: exp.length,
    observedCheckpoints: obs.length,
    countMismatch,
    maxAbsDelta,
    positionMaxDeltaM,
    velocityMaxDeltaMps,
    orientationMaxDelta,
    speedMaxDeltaKmh,
    forwardSpeedMaxDeltaMps,
    lateralSpeedMaxDeltaMps,
    driftGaugeMaxDelta,
    nitroSlotsMaxDelta,
    exceedGaugeMaxDelta,
    timeMsMismatchCount,
    exceedMismatchCount,
    miniBoostMismatchCount,
    driftingMismatchCount,
    boostActiveMismatchCount,
    groundedMismatchCount,
    perCheckpointDeltas,
  };
}

function aggregateMaxDeltas(deltaList) {
  const agg = {
    maxAbsDelta: 0,
    positionMaxDeltaM: 0,
    velocityMaxDeltaMps: 0,
    orientationMaxDelta: 0,
    speedMaxDeltaKmh: 0,
    forwardSpeedMaxDeltaMps: 0,
    lateralSpeedMaxDeltaMps: 0,
    driftGaugeMaxDelta: 0,
    nitroSlotsMaxDelta: 0,
    exceedGaugeMaxDelta: 0,
    timeMsMismatchCount: 0,
    exceedMismatchCount: 0,
    miniBoostMismatchCount: 0,
    driftingMismatchCount: 0,
    boostActiveMismatchCount: 0,
    groundedMismatchCount: 0,
    countMismatch: 0,
  };
  for (const d of deltaList) {
    if (!d) continue;
    agg.maxAbsDelta = Math.max(agg.maxAbsDelta, d.maxAbsDelta || 0);
    agg.positionMaxDeltaM = Math.max(agg.positionMaxDeltaM, d.positionMaxDeltaM || 0);
    agg.velocityMaxDeltaMps = Math.max(agg.velocityMaxDeltaMps, d.velocityMaxDeltaMps || 0);
    agg.orientationMaxDelta = Math.max(agg.orientationMaxDelta, d.orientationMaxDelta || 0);
    agg.speedMaxDeltaKmh = Math.max(agg.speedMaxDeltaKmh, d.speedMaxDeltaKmh || 0);
    agg.forwardSpeedMaxDeltaMps = Math.max(agg.forwardSpeedMaxDeltaMps, d.forwardSpeedMaxDeltaMps || 0);
    agg.lateralSpeedMaxDeltaMps = Math.max(agg.lateralSpeedMaxDeltaMps, d.lateralSpeedMaxDeltaMps || 0);
    agg.driftGaugeMaxDelta = Math.max(agg.driftGaugeMaxDelta, d.driftGaugeMaxDelta || 0);
    agg.nitroSlotsMaxDelta = Math.max(agg.nitroSlotsMaxDelta, d.nitroSlotsMaxDelta || 0);
    agg.exceedGaugeMaxDelta = Math.max(agg.exceedGaugeMaxDelta, d.exceedGaugeMaxDelta || 0);
    agg.timeMsMismatchCount += d.timeMsMismatchCount || 0;
    agg.exceedMismatchCount += d.exceedMismatchCount || 0;
    agg.miniBoostMismatchCount += d.miniBoostMismatchCount || 0;
    agg.driftingMismatchCount += d.driftingMismatchCount || 0;
    agg.boostActiveMismatchCount += d.boostActiveMismatchCount || 0;
    agg.groundedMismatchCount += d.groundedMismatchCount || 0;
    agg.countMismatch += d.countMismatch || 0;
  }
  return agg;
}

/**
 * Execute a verification case against an external BYOE KartSim headless ESM module
 * through the unified `createArenaEngine({ engineId: "kartsim" })` adapter.
 */
export async function executeVectorOnKartSim({
  vector,
  track = null,
  kart = null,
  kartsimPath = null,
  kartsimModule = null,
} = {}) {
  const activeTrack =
    track || buildVerificationSyntheticTrack(vector.syntheticTrackSpec || DEFAULT_SYNTHETIC_TRACK_SPEC);
  const activeKart = kart || loadDefaultRekartPhysRuntimeAssets().demoKart;
  const startPose = vector.startPose || activeTrack.startPose;
  const stepDtMs = Number(vector.stepDtMs) > 0 ? Math.trunc(Number(vector.stepDtMs)) : ARENA_STEP_DT_MS;
  const masks = expandInputScriptToMasks(vector.inputScript, vector.durationMs, stepDtMs);
  const checkpointSet = new Set(vector.checkpointTimesMs || []);

  const engine = await createArenaEngine({
    engineId: ARENA_ENGINE_IDS.SECONDARY,
    kartsimPath,
    kartsimModule,
  });

  try {
    await engine.init({ stepDtMs });
    await engine.loadTrack(activeTrack);
    await engine.loadKart({
      id: String(activeKart.id || vector.kartId || "demo_kart"),
      ...activeKart,
    });

    const initialFrame = engine.reset(startPose);
    const observedCheckpoints = [];
    if (checkpointSet.has(0)) {
      observedCheckpoints.push(extractCheckpointFields(initialFrame));
    }

    const t0 = process.hrtime.bigint();
    for (let i = 0; i < masks.length; i += 1) {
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
      engineId: ARENA_ENGINE_IDS.SECONDARY,
      engineSha256: engine.engineSha256 || "",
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
 * Extract flattened collidable triangle geometry from a KTKZ binary for BYOE KartSim
 * interoperability when running cross-client BYOA protocol cases.
 */
function parseKtkzGeometryForByoe(ktkzBytes) {
  const buf = Buffer.from(ktkzBytes);
  if (buf.length < 8 || buf.toString("ascii", 0, 4) !== "KTKZ") {
    return { vertices: [], indices: [], surfaceTags: [] };
  }
  const raw = zlib.inflateRawSync(buf.subarray(8));
  if (raw.length < 44 || raw.toString("ascii", 0, 4) !== "KTRK") {
    return { vertices: [], indices: [], surfaceTags: [] };
  }
  const meshCount = raw.readUInt32LE(8);
  const vertices = [];
  const indices = [];
  const surfaceTags = [];
  let offset = 44;
  let baseVert = 0;

  for (let m = 0; m < meshCount && offset + 204 <= raw.length; m += 1) {
    const collidable = raw.readUInt32LE(offset + 192);
    const vCount = raw.readUInt32LE(offset + 196);
    const iCount = raw.readUInt32LE(offset + 200);
    offset += 204;
    const vBytes = vCount * 20;
    const iBytes = iCount * 4;
    if (offset + vBytes + iBytes > raw.length) break;
    if (collidable) {
      for (let v = 0; v < vCount; v += 1) {
        const vo = offset + v * 20;
        vertices.push(raw.readFloatLE(vo), raw.readFloatLE(vo + 4), raw.readFloatLE(vo + 8));
      }
      for (let idx = 0; idx < iCount; idx += 1) {
        indices.push(baseVert + raw.readUInt32LE(offset + vBytes + idx * 4));
      }
      for (let tri = 0; tri < Math.floor(iCount / 3); tri += 1) {
        surfaceTags.push("normal");
      }
      baseVert += vCount;
    }
    offset += vBytes + iBytes;
  }

  return { vertices, indices, surfaceTags };
}

/**
 * Load and 0-ULP SHA-256 verify a local BYOA track + kart for cross-client official-track execution.
 */
export function loadVerifiedByoaTrackAndKart({
  byoaPackDir,
  trackId,
  kartId = "",
  hashManifest = null,
  blacklist = null,
  nativeCoordinates = true,
} = {}) {
  if (!byoaPackDir) {
    throw new Error("loadVerifiedByoaTrackAndKart requires --byoa-pack <cache-dir>");
  }
  if (isExcludedCrossoverTrack(trackId)) {
    throw new Error(`Track "${trackId}" belongs to an excluded crossover IP theme and cannot be verified`);
  }
  const resolvedPack = path.resolve(byoaPackDir);
  if (!fs.existsSync(resolvedPack) || !fs.statSync(resolvedPack).isDirectory()) {
    throw new Error(`BYOA pack directory does not exist: ${resolvedPack}`);
  }

  const manifest = hashManifest || loadDefaultOfficialHashes();
  const bl = blacklist || loadDefaultBlacklist();
  const tables = loadPackPhysicsTables(resolvedPack);
  const entry = tables.tracksManifest && tables.tracksManifest.tracks && tables.tracksManifest.tracks[trackId];
  if (!entry) {
    throw new Error(`Track "${trackId}" not found in ${path.join(resolvedPack, "tracks.json")}`);
  }

  const components = collectTrackPhysicsComponents(resolvedPack, trackId, entry, tables);
  const trackCheck = verifyTrackEntry(trackId, components, { hashManifest: manifest, mode: "official" });
  if (!trackCheck.ok) {
    throw new Error(
      `BYOA track "${trackId}" failed SHA-256 verification (expected=${trackCheck.expectedSha256}, actual=${trackCheck.actualSha256})`
    );
  }
  if (!components.ktkz || !components.ktkz.filePath) {
    throw new Error(`BYOA track "${trackId}" is missing its .ktkz geometry file`);
  }
  if (!components.startPose) {
    throw new Error(`BYOA track "${trackId}" is missing an official startPose in track-start.json`);
  }

  const kartsDir = path.join(resolvedPack, "karts");
  if (!fs.existsSync(kartsDir) || !fs.statSync(kartsDir).isDirectory()) {
    throw new Error(`BYOA pack missing karts/ directory at ${kartsDir}`);
  }
  let resolvedKartId = String(kartId || "").trim();
  if (!resolvedKartId) {
    const files = fs.readdirSync(kartsDir).filter((f) => f.endsWith(".json")).sort();
    if (files.length === 0) {
      throw new Error(`No kart JSON files found in ${kartsDir}`);
    }
    resolvedKartId = files[0].slice(0, -".json".length);
  }
  const kartFile = path.join(kartsDir, `${resolvedKartId}.json`);
  if (!fs.existsSync(kartFile)) {
    throw new Error(`BYOA kart "${resolvedKartId}" not found at ${kartFile}`);
  }
  const rawKartFile = readJson(kartFile);
  const kartJson = applyOfficialKartCollisionBounds(
    resolvedKartId,
    rawKartFile,
    { hashManifest: manifest }
  ).kart;
  const kartCheck = verifyKartEntry(resolvedKartId, kartJson, {
    hashManifest: manifest,
    blacklist: bl,
    mode: "official",
    rejectBanned: true,
  });
  if (!kartCheck.ok) {
    throw new Error(
      `BYOA kart "${resolvedKartId}" failed verification (banned=${kartCheck.banned}, expected=${kartCheck.expectedSha256}, actual=${kartCheck.actualSha256})`
    );
  }
  const runtimeKartJson = resolveOfficialKartRuntimeSpec(
    resolvedKartId,
    rawKartFile,
    { hashManifest: manifest }
  ).kart;

  const ktkzBytes = new Uint8Array(fs.readFileSync(components.ktkz.filePath));
  const meshProperties =
    components.surfaces && Array.isArray(components.surfaces.meshes) ? components.surfaces.meshes : [];
  const meshIndexByName = new Map();
  for (const rec of meshProperties) {
    if (rec && typeof rec.name === "string" && Number.isInteger(rec.index)) {
      meshIndexByName.set(rec.name, rec.index);
    }
  }
  const useNativeCoords = Boolean(
    nativeCoordinates && components.startPose && components.startPose.native
  );
  const effectiveEntry = useNativeCoords
    ? {
        ...entry,
        cMin: [0, 0, 0],
        cMax: [0, 0, 0],
        cGroundZ: 0,
        mirrorX: false,
      }
    : entry;
  const transform = useNativeCoords
    ? { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false }
    : trackSceneTransform(entry);
  const railBlob = buildTrackRailBlob({
    trackId,
    railDoc: tables.railPolyline,
    transform,
    meshIndexByName,
    graph: components.railGraph || components.graph || null,
  });
  const sidecarProperties = components.properties
    ? {
        ...components.properties,
        lapSource: components.properties.lapSource || "authored",
      }
    : null;
  const sidecarBytes = buildTrackSidecar({
    trackId,
    entry: effectiveEntry,
    properties: sidecarProperties,
    railBlob,
    meshProperties,
    playable: true,
    isDefault: trackId === "village_R01",
  }).bytes;

  const byoeGeom = parseKtkzGeometryForByoe(ktkzBytes);
  const startPose = useNativeCoords
    ? startPoseFromTrackStart(components.startPose, { native: true })
    : startPoseFromTrackStart(components.startPose);

  return {
    track: {
      id: trackId,
      trackId,
      laps: (components.properties && components.properties.lapCount) || 2,
      ktkzBytes,
      sidecarBytes,
      startPose,
      routeSections: [],
      fromByoaPack: true,
      ...byoeGeom,
    },
    kart: {
      id: resolvedKartId,
      ...runtimeKartJson,
    },
    trackPhysicsSha256: trackCheck.actualSha256,
    kartPhysicsSha256: kartCheck.actualSha256,
  };
}

function makeClientNotesTemplate(caseSpec) {
  return {
    originalClientVersion: "",
    osAndCpu: "",
    trackId: caseSpec.trackId,
    kartId: caseSpec.kartId || caseSpec.kartIdHint || "",
    speedTier: caseSpec.speedTier || "official_default",
    replayFileNote:
      "Fill in observedOriginalClientCheckpoints from your own local original client or .ksv replay timestamps. NEVER upload copyrighted client binaries, archives, textures, audio, or extracted commercial assets.",
    observedOriginalClientCheckpoints: [],
  };
}

/**
 * Build a standardized `rekart-physics-diff-report/v1` JSON object containing ZERO copyrighted assets.
 */
export function buildDiffReport({
  mode,
  caseResults,
  engineId,
  engineSha256,
  compareEngineId = null,
  compareEngineSha256 = null,
} = {}) {
  const cases = Array.isArray(caseResults) ? caseResults : [];
  const primary = cases[0] || null;
  const single = cases.length === 1;

  const aggregatedDeltas = aggregateMaxDeltas(
    cases.map((c) => (c.comparison ? c.comparison.deltas : c.deltas))
  );

  const totalRekartSteps = cases.reduce((acc, c) => acc + (c.rekartThroughput ? c.rekartThroughput.steps : (c.throughput ? c.throughput.steps : 0)), 0);
  const totalRekartMs = cases.reduce((acc, c) => acc + (c.rekartThroughput ? c.rekartThroughput.elapsedMs : (c.throughput ? c.throughput.elapsedMs : 0)), 0);
  const rekartStepsPerSec = totalRekartMs > 0 ? (totalRekartSteps * 1000) / totalRekartMs : 0;

  let comparisonSummary = null;
  if (compareEngineId) {
    const totalKsSteps = cases.reduce((acc, c) => acc + (c.kartsimThroughput ? c.kartsimThroughput.steps : 0), 0);
    const totalKsMs = cases.reduce((acc, c) => acc + (c.kartsimThroughput ? c.kartsimThroughput.elapsedMs : 0), 0);
    const kartsimStepsPerSec = totalKsMs > 0 ? (totalKsSteps * 1000) / totalKsMs : 0;
    const speedRatio = kartsimStepsPerSec > 0 ? rekartStepsPerSec / kartsimStepsPerSec : null;
    comparisonSummary = {
      baselineEngineId: ARENA_ENGINE_IDS.PRIMARY,
      baselineEngineSha256: engineSha256 || "",
      targetEngineId: compareEngineId,
      targetEngineSha256: compareEngineSha256 || "",
      rekartStepsPerSec,
      kartsimStepsPerSec,
      speedRatio,
      diverged:
        aggregatedDeltas.maxAbsDelta > 0 ||
        aggregatedDeltas.exceedMismatchCount > 0 ||
        aggregatedDeltas.miniBoostMismatchCount > 0 ||
        aggregatedDeltas.countMismatch > 0,
      deltas: aggregatedDeltas,
    };
  }

  return {
    schema: DIFF_REPORT_SCHEMA,
    mode: mode || "verify",
    caseId: single && primary ? primary.caseId : cases.map((c) => c.caseId).join(","),
    engineId: engineId || ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: engineSha256 || "",
    trackId: primary ? primary.trackId : "",
    kartId: primary ? primary.kartId : "",
    stepDtMs: primary ? primary.stepDtMs : ARENA_STEP_DT_MS,
    speedTier: primary ? primary.speedTier : "official_default",
    inputScript: primary ? primary.inputScript : [],
    observedCheckpoints: primary ? primary.observedCheckpoints : [],
    expectedCheckpoints: primary ? primary.expectedCheckpoints : [],
    maxDeltas: aggregatedDeltas,
    throughput: {
      steps: totalRekartSteps,
      elapsedMs: totalRekartMs,
      stepsPerSec: rekartStepsPerSec,
      msPerStep: totalRekartSteps > 0 ? totalRekartMs / totalRekartSteps : 0,
    },
    ...(comparisonSummary ? { comparison: comparisonSummary } : {}),
    clientNotes: primary
      ? primary.clientNotes
      : makeClientNotesTemplate({ trackId: "", kartId: "", speedTier: "official_default" }),
    cases: cases.map((c) => ({
      caseId: c.caseId,
      engineId: c.engineId,
      engineSha256: c.engineSha256,
      trackId: c.trackId,
      kartId: c.kartId,
      stepDtMs: c.stepDtMs,
      speedTier: c.speedTier,
      ok: c.ok,
      inputScript: c.inputScript,
      observedCheckpoints: c.observedCheckpoints,
      expectedCheckpoints: c.expectedCheckpoints,
      maxDeltas: c.comparison ? c.comparison.deltas : c.deltas,
      throughput: c.throughput,
      ...(c.comparison ? { comparison: c.comparison } : {}),
      clientNotes: c.clientNotes,
    })),
  };
}

/**
 * Main programmatic entry point for running public physics verification vectors
 * and/or side-by-side ReKart vs KartSim comparison.
 */
export async function runVerifyVectors({
  vectorsPath = DEFAULT_VECTORS_PATH,
  vectorsDoc = null,
  caseId = "",
  engineId = ARENA_ENGINE_IDS.PRIMARY,
  kartsimPath = "",
  kartsimModule = null,
  compareKartsimPath = "",
  compareKartsimModule = null,
  compareEnginePath = "",
  compareEngineModule = null,
  byoaPackDir = "",
  kartId = "",
  emitDiffReportPath = "",
  emitKsvxPath = "",
  emitBinary = true,
  tolerance = 0,
} = {}) {
  assertSupportedArenaEngineId(engineId);
  const doc = vectorsDoc || readJson(vectorsPath);
  if (!doc || doc.schema !== VECTORS_SCHEMA) {
    throw new Error(`Invalid vectors schema (expected ${VECTORS_SCHEMA})`);
  }

  const effectiveComparePath = compareEnginePath || compareKartsimPath;
  const effectiveCompareModule = compareEngineModule || compareKartsimModule;
  const compareMode = Boolean(effectiveComparePath || effectiveCompareModule);
  compareKartsimPath = effectiveComparePath;
  compareKartsimModule = effectiveCompareModule;
  const offlineCases = Array.isArray(doc.offlineDemoVectors) ? doc.offlineDemoVectors : [];
  const crossClientCases = Array.isArray(doc.crossClientProtocolCases) ? doc.crossClientProtocolCases : [];

  let selected = [];
  if (caseId) {
    const cleanId = String(caseId).trim();
    const offlineHit = offlineCases.find((c) => c.caseId === cleanId);
    const crossHit = crossClientCases.find((c) => c.caseId === cleanId);
    if (offlineHit) {
      selected = [{ kind: "offline", spec: offlineHit }];
    } else if (crossHit) {
      if (!byoaPackDir) {
        throw new Error(
          `Case "${cleanId}" is a cross-client official-track protocol case requiring your local BYOA cache. Pass \`--byoa-pack <cache-dir> [--kart <kartId>]\`.`
        );
      }
      selected = [{ kind: "cross-client", spec: crossHit }];
    } else {
      throw new Error(
        `Unknown --case "${cleanId}". Available offline cases: ${offlineCases.map((c) => c.caseId).join(", ")}; cross-client cases: ${crossClientCases.map((c) => c.caseId).join(", ")}`
      );
    }
  } else {
    selected = offlineCases.map((spec) => ({ kind: "offline", spec }));
  }

  const defaultAssets = loadDefaultRekartPhysRuntimeAssets();
  const caseResults = [];
  let baselineSha256 = defaultAssets.wasmSha256;
  let compareSha256 = "";

  for (const item of selected) {
    const spec = item.spec;
    let activeTrack = null;
    let activeKart = null;
    let resolvedKartId = spec.kartId || "demo_kart";

    if (item.kind === "offline") {
      activeTrack = buildVerificationSyntheticTrack(spec.syntheticTrackSpec || DEFAULT_SYNTHETIC_TRACK_SPEC);
      activeKart = defaultAssets.demoKart;
      resolvedKartId = spec.kartId || "demo_kart";
    } else {
      const loaded = loadVerifiedByoaTrackAndKart({
        byoaPackDir,
        trackId: spec.trackId,
        kartId,
      });
      activeTrack = loaded.track;
      activeKart = loaded.kart;
      resolvedKartId = loaded.kart.id;
    }

    if (compareMode) {
      const rekartRun = await executeVectorOnRekartPhys({
        vector: spec,
        track: activeTrack,
        kart: activeKart,
        assets: defaultAssets,
      });
      baselineSha256 = rekartRun.engineSha256;

      const kartsimRun = await executeVectorOnKartSim({
        vector: spec,
        track: activeTrack,
        kart: activeKart,
        kartsimPath: compareKartsimPath,
        kartsimModule: compareKartsimModule,
      });
      compareSha256 = kartsimRun.engineSha256 || compareSha256;

      const baselineCheck =
        item.kind === "offline"
          ? compareCheckpoints(rekartRun.observedCheckpoints, spec.expectedCheckpoints, { tolerance })
          : null;
      const crossDeltas = compareCheckpoints(
        kartsimRun.observedCheckpoints,
        rekartRun.observedCheckpoints,
        { tolerance: 0 }
      );
      const speedRatio =
        kartsimRun.stepsPerSec > 0 ? rekartRun.stepsPerSec / kartsimRun.stepsPerSec : null;

      caseResults.push({
        caseId: spec.caseId,
        kind: item.kind,
        engineId: ARENA_ENGINE_IDS.SECONDARY,
        engineSha256: kartsimRun.engineSha256 || "",
        baselineEngineId: ARENA_ENGINE_IDS.PRIMARY,
        baselineEngineSha256: rekartRun.engineSha256,
        trackId: spec.trackId,
        kartId: resolvedKartId,
        stepDtMs: spec.stepDtMs,
        speedTier: spec.speedTier,
        ok: baselineCheck ? baselineCheck.ok : true,
        baselineCheck,
        inputScript: spec.inputScript,
        observedCheckpoints: kartsimRun.observedCheckpoints,
        expectedCheckpoints: rekartRun.observedCheckpoints,
        deltas: crossDeltas,
        throughput: {
          steps: rekartRun.steps,
          elapsedMs: rekartRun.elapsedMs,
          stepsPerSec: rekartRun.stepsPerSec,
          msPerStep: rekartRun.msPerStep,
        },
        rekartThroughput: {
          steps: rekartRun.steps,
          elapsedMs: rekartRun.elapsedMs,
          stepsPerSec: rekartRun.stepsPerSec,
          msPerStep: rekartRun.msPerStep,
        },
        kartsimThroughput: {
          steps: kartsimRun.steps,
          elapsedMs: kartsimRun.elapsedMs,
          stepsPerSec: kartsimRun.stepsPerSec,
          msPerStep: kartsimRun.msPerStep,
        },
        comparison: {
          baselineEngineId: ARENA_ENGINE_IDS.PRIMARY,
          baselineEngineSha256: rekartRun.engineSha256,
          targetEngineId: ARENA_ENGINE_IDS.SECONDARY,
          targetEngineSha256: kartsimRun.engineSha256 || "",
          rekartStepsPerSec: rekartRun.stepsPerSec,
          kartsimStepsPerSec: kartsimRun.stepsPerSec,
          speedRatio,
          diverged: !crossDeltas.ok,
          deltas: {
            maxAbsDelta: crossDeltas.maxAbsDelta,
            positionMaxDeltaM: crossDeltas.positionMaxDeltaM,
            velocityMaxDeltaMps: crossDeltas.velocityMaxDeltaMps,
            orientationMaxDelta: crossDeltas.orientationMaxDelta,
            speedMaxDeltaKmh: crossDeltas.speedMaxDeltaKmh,
            forwardSpeedMaxDeltaMps: crossDeltas.forwardSpeedMaxDeltaMps,
            lateralSpeedMaxDeltaMps: crossDeltas.lateralSpeedMaxDeltaMps,
            driftGaugeMaxDelta: crossDeltas.driftGaugeMaxDelta,
            nitroSlotsMaxDelta: crossDeltas.nitroSlotsMaxDelta,
            exceedGaugeMaxDelta: crossDeltas.exceedGaugeMaxDelta,
            timeMsMismatchCount: crossDeltas.timeMsMismatchCount,
            exceedMismatchCount: crossDeltas.exceedMismatchCount,
            miniBoostMismatchCount: crossDeltas.miniBoostMismatchCount,
            driftingMismatchCount: crossDeltas.driftingMismatchCount,
            boostActiveMismatchCount: crossDeltas.boostActiveMismatchCount,
            groundedMismatchCount: crossDeltas.groundedMismatchCount,
            countMismatch: crossDeltas.countMismatch,
            perCheckpointDeltas: crossDeltas.perCheckpointDeltas,
          },
        },
        clientNotes: makeClientNotesTemplate({ ...spec, kartId: resolvedKartId }),
      });
    } else if (engineId === ARENA_ENGINE_IDS.PRIMARY) {
      const runRes = await executeVectorOnRekartPhys({
        vector: spec,
        track: activeTrack,
        kart: activeKart,
        assets: defaultAssets,
      });
      baselineSha256 = runRes.engineSha256;
      const expected = item.kind === "offline" ? spec.expectedCheckpoints : [];
      const deltas =
        item.kind === "offline"
          ? compareCheckpoints(runRes.observedCheckpoints, expected, { tolerance })
          : {
              ok: true,
              tolerance,
              matchedCheckpoints: runRes.observedCheckpoints.length,
              expectedCheckpoints: 0,
              observedCheckpoints: runRes.observedCheckpoints.length,
              countMismatch: 0,
              maxAbsDelta: 0,
              positionMaxDeltaM: 0,
              velocityMaxDeltaMps: 0,
              orientationMaxDelta: 0,
              speedMaxDeltaKmh: 0,
              forwardSpeedMaxDeltaMps: 0,
              lateralSpeedMaxDeltaMps: 0,
              driftGaugeMaxDelta: 0,
              nitroSlotsMaxDelta: 0,
              exceedGaugeMaxDelta: 0,
              timeMsMismatchCount: 0,
              exceedMismatchCount: 0,
              miniBoostMismatchCount: 0,
              driftingMismatchCount: 0,
              boostActiveMismatchCount: 0,
              groundedMismatchCount: 0,
              perCheckpointDeltas: [],
            };

      caseResults.push({
        caseId: spec.caseId,
        kind: item.kind,
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        engineSha256: runRes.engineSha256,
        trackId: spec.trackId,
        kartId: resolvedKartId,
        stepDtMs: spec.stepDtMs,
        speedTier: spec.speedTier,
        ok: deltas.ok,
        inputScript: spec.inputScript,
        observedCheckpoints: runRes.observedCheckpoints,
        expectedCheckpoints: expected,
        deltas,
        throughput: {
          steps: runRes.steps,
          elapsedMs: runRes.elapsedMs,
          stepsPerSec: runRes.stepsPerSec,
          msPerStep: runRes.msPerStep,
        },
        clientNotes: makeClientNotesTemplate({ ...spec, kartId: resolvedKartId }),
      });
    } else {
      const runRes = await executeVectorOnKartSim({
        vector: spec,
        track: activeTrack,
        kart: activeKart,
        kartsimPath,
        kartsimModule,
      });
      compareSha256 = runRes.engineSha256 || compareSha256;
      const expected = item.kind === "offline" ? spec.expectedCheckpoints : [];
      const deltas =
        item.kind === "offline"
          ? compareCheckpoints(runRes.observedCheckpoints, expected, { tolerance })
          : {
              ok: true,
              tolerance,
              matchedCheckpoints: runRes.observedCheckpoints.length,
              expectedCheckpoints: 0,
              observedCheckpoints: runRes.observedCheckpoints.length,
              countMismatch: 0,
              maxAbsDelta: 0,
              positionMaxDeltaM: 0,
              velocityMaxDeltaMps: 0,
              orientationMaxDelta: 0,
              speedMaxDeltaKmh: 0,
              forwardSpeedMaxDeltaMps: 0,
              lateralSpeedMaxDeltaMps: 0,
              driftGaugeMaxDelta: 0,
              nitroSlotsMaxDelta: 0,
              exceedGaugeMaxDelta: 0,
              timeMsMismatchCount: 0,
              exceedMismatchCount: 0,
              miniBoostMismatchCount: 0,
              driftingMismatchCount: 0,
              boostActiveMismatchCount: 0,
              groundedMismatchCount: 0,
              perCheckpointDeltas: [],
            };

      caseResults.push({
        caseId: spec.caseId,
        kind: item.kind,
        engineId: ARENA_ENGINE_IDS.SECONDARY,
        engineSha256: runRes.engineSha256 || "",
        trackId: spec.trackId,
        kartId: resolvedKartId,
        stepDtMs: spec.stepDtMs,
        speedTier: spec.speedTier,
        ok: deltas.ok,
        inputScript: spec.inputScript,
        observedCheckpoints: runRes.observedCheckpoints,
        expectedCheckpoints: expected,
        deltas,
        throughput: {
          steps: runRes.steps,
          elapsedMs: runRes.elapsedMs,
          stepsPerSec: runRes.stepsPerSec,
          msPerStep: runRes.msPerStep,
        },
        clientNotes: makeClientNotesTemplate({ ...spec, kartId: resolvedKartId }),
      });
    }
  }

  const allOk = caseResults.every((c) => c.ok);
  const mode = compareMode
    ? "compare-kartsim"
    : selected.some((s) => s.kind === "cross-client")
      ? "cross-client-byoa"
      : "verify";

  const diffReport = buildDiffReport({
    mode,
    caseResults,
    engineId: compareMode ? ARENA_ENGINE_IDS.PRIMARY : engineId,
    engineSha256: compareMode || engineId === ARENA_ENGINE_IDS.PRIMARY ? baselineSha256 : compareSha256,
    compareEngineId: compareMode ? ARENA_ENGINE_IDS.SECONDARY : null,
    compareEngineSha256: compareMode ? compareSha256 : null,
  });

  if (emitDiffReportPath) {
    writeJson(emitDiffReportPath, diffReport);
  }

  let emittedKsvxPath = null;
  if (emitKsvxPath && caseResults.length > 0) {
    const primary = caseResults[0];
    const masksByMs = new Map();
    const stepDt = Number(primary.stepDtMs) || ARENA_STEP_DT_MS;
    for (const seg of primary.inputScript || []) {
      const s = Number(seg.startMs) || 0;
      const e = Number(seg.endMs) || s;
      const m = Number(seg.mask7Bit) & 127;
      for (let t = s; t <= e; t += stepDt) masksByMs.set(Math.round(t), m);
    }
    const checkpointsToFrames = (cps) =>
      (cps || []).map((cp) => {
        const tMs = Math.round(Number(cp.timeMs) || 0);
        const pos = cp.position || [0, 0, 0];
        const ori = cp.orientation || [1, 0, 0, 0];
        const vel = cp.velocity || [0, 0, 0];
        const mask = tMs === 0 ? 0 : (masksByMs.get(tMs) ?? masksByMs.get(Math.max(0, tMs - stepDt)) ?? 0);
        return [
          tMs,
          Number(pos[0]) || 0, Number(pos[1]) || 0, Number(pos[2]) || 0,
          Number(ori[0]) || 0, Number(ori[1]) || 0, Number(ori[2]) || 0, Number(ori[3]) || 0,
          Number(vel[0]) || 0, Number(vel[1]) || 0, Number(vel[2]) || 0,
          Number(cp.speedKmh) || 0,
          mask,
          Number(cp.driftGauge) || 0,
          Math.trunc(Number(cp.nitroSlots) || 0),
          cp.boostActive ? 1 : 0,
          cp.miniBoostReady ? 1 : 0,
          cp.dualBoostReady ? 1 : 0,
          Number(cp.exceedGauge) || 0,
          cp.exceedActive ? 1 : 0,
          cp.drifting ? 1 : 0,
          cp.grounded === false ? 0 : 1,
          0,
          0,
        ];
      });
    const ksvxCars = [];
    if (primary.comparison) {
      ksvxCars.push({
        carIndex: 0,
        label: "ReKart (rekart_phys)",
        team: "rekart_phys",
        kartId: primary.kartId || "demo_kart",
        color: "#0044ff",
        finished: false,
        finishMs: null,
        frames: checkpointsToFrames(primary.expectedCheckpoints),
      });
      ksvxCars.push({
        carIndex: 1,
        label: primary.comparison.targetEngineId || "external_engine",
        team: primary.comparison.targetEngineId || "external_engine",
        kartId: primary.kartId || "demo_kart",
        color: "#ff2612",
        finished: false,
        finishMs: null,
        frames: checkpointsToFrames(primary.observedCheckpoints),
      });
    } else {
      ksvxCars.push({
        carIndex: 0,
        label: primary.engineId || ARENA_ENGINE_IDS.PRIMARY,
        team: primary.engineId || ARENA_ENGINE_IDS.PRIMARY,
        kartId: primary.kartId || "demo_kart",
        color: "#0044ff",
        finished: false,
        finishMs: null,
        frames: checkpointsToFrames(primary.observedCheckpoints),
      });
    }
    const lastT = ksvxCars.reduce((mx, c) => {
      const t = c.frames.length > 0 ? c.frames[c.frames.length - 1][0] : 0;
      return Math.max(mx, t);
    }, 0);
    const ksvxDoc = {
      schema: KSVX_SCHEMA,
      replayId: primary.caseId || "verify-vector",
      mode: ksvxCars.length > 1 ? "ghost" : "tt",
      source: "verify-physics",
      createdAt: new Date().toISOString(),
      engineId: primary.engineId || ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: primary.engineSha256 || "",
      trackId: primary.trackId || "verify_flat_arena",
      laps: 1,
      timingMode: "fixed",
      stepDtMs: stepDt,
      sampleRateHz: Number((1000 / stepDt).toFixed(4)),
      durationMs: lastT,
      coordinateSpace: "native",
      coordinateFrame: "native",
      transform: null,
      frameFields: [...KSVX_FRAME_FIELDS],
      cars: ksvxCars,
      meta: {
        standingStart:
          primary.kind === "cross-client" &&
          (primary.engineId === ARENA_ENGINE_IDS.PRIMARY || Boolean(primary.comparison)),
        caseId: primary.caseId,
        inputScript: primary.inputScript || [],
      },
    };
    emittedKsvxPath = path.resolve(emitKsvxPath);
    fs.mkdirSync(path.dirname(emittedKsvxPath), { recursive: true });
    if (emitBinary) {
      fs.writeFileSync(emittedKsvxPath, encodeKsvxBinary(ksvxDoc));
    } else {
      fs.writeFileSync(emittedKsvxPath, serializeKsvxDoc(ksvxDoc, { pretty: true }), "utf8");
    }
  }

  return {
    ok: allOk,
    mode,
    vectorsSchema: doc.schema,
    engineId: compareMode ? ARENA_ENGINE_IDS.PRIMARY : engineId,
    engineSha256: compareMode || engineId === ARENA_ENGINE_IDS.PRIMARY ? baselineSha256 : compareSha256,
    compareEngineId: compareMode ? ARENA_ENGINE_IDS.SECONDARY : null,
    totalCases: caseResults.length,
    passedCases: caseResults.filter((c) => c.ok).length,
    failedCases: caseResults.filter((c) => !c.ok).length,
    emittedDiffReportPath: emitDiffReportPath ? path.resolve(emitDiffReportPath) : null,
    emittedKsvxPath,
    diffReport,
    cases: caseResults,
  };
}

export function formatVerifySummary(result) {
  const lines = [];
  const badge = result.ok ? "PASS" : "FAIL";
  lines.push(
    `${badge} verify-physics mode=${result.mode} engine=${result.engineId} cases=${result.passedCases}/${result.totalCases}`
  );
  if (result.engineSha256) {
    lines.push(`  engineSha256 : ${result.engineSha256}`);
  }
  for (const c of result.cases) {
    const status = c.ok ? "PASS" : "FAIL";
    if (c.comparison) {
      const d = c.comparison.deltas;
      const ratioStr =
        c.comparison.speedRatio !== null && Number.isFinite(c.comparison.speedRatio)
          ? `${c.comparison.speedRatio.toFixed(2)}x`
          : "n/a";
      lines.push(
        `  [${status}] ${c.caseId} (rekart=${c.rekartThroughput.stepsPerSec.toFixed(0)} steps/s, ${c.rekartThroughput.msPerStep.toFixed(4)} ms/step | kartsim=${c.kartsimThroughput.stepsPerSec.toFixed(0)} steps/s, ${c.kartsimThroughput.msPerStep.toFixed(4)} ms/step | speedRatio=${ratioStr})`
      );
      lines.push(
        `         vs kartsim: posMax=${d.positionMaxDeltaM.toFixed(4)}m speedMax=${d.speedMaxDeltaKmh.toFixed(4)}km/h driftGaugeMax=${d.driftGaugeMaxDelta.toFixed(4)} exceedMismatch=${d.exceedMismatchCount} miniBoostMismatch=${d.miniBoostMismatchCount}`
      );
    } else {
      lines.push(
        `  [${status}] ${c.caseId} maxAbsDelta=${c.deltas.maxAbsDelta} posMax=${c.deltas.positionMaxDeltaM}m speedMax=${c.deltas.speedMaxDeltaKmh}km/h exceedMismatch=${c.deltas.exceedMismatchCount} (${c.throughput.stepsPerSec.toFixed(0)} steps/s, ${c.throughput.msPerStep.toFixed(4)} ms/step)`
      );
    }
  }
  if (result.emittedDiffReportPath) {
    lines.push(`  diffReport   : ${result.emittedDiffReportPath}`);
  }
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    vectors: DEFAULT_VECTORS_PATH,
    caseId: "",
    engine: ARENA_ENGINE_IDS.PRIMARY,
    kartsimPath: "",
    compareKartsim: "",
    byoaPack: "",
    kart: "",
    emitDiffReport: "",
    emitKsvx: "",
    emitBinary: true,
    tolerance: 0,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--vectors" && argv[i + 1]) opts.vectors = path.resolve(argv[++i]);
    else if (a === "--case" && argv[i + 1]) opts.caseId = argv[++i];
    else if (a === "--engine" && argv[i + 1]) opts.engine = argv[++i];
    else if (a === "--kartsim-path" && argv[i + 1]) opts.kartsimPath = argv[++i];
    else if ((a === "--compare-engine" || a === "--compare-kartsim") && argv[i + 1]) opts.compareKartsim = argv[++i];
    else if (a === "--byoa-pack" && argv[i + 1]) opts.byoaPack = argv[++i];
    else if (a === "--kart" && argv[i + 1]) opts.kart = argv[++i];
    else if (a === "--emit-diff-report" && argv[i + 1]) opts.emitDiffReport = argv[++i];
    else if (a === "--emit-ksvx" && argv[i + 1]) opts.emitKsvx = argv[++i];
    else if (a === "--ksvx-json") opts.emitBinary = false;
    else if (a === "--binary") opts.emitBinary = true;
    else if (a === "--tolerance" && argv[i + 1]) opts.tolerance = Number(argv[++i]);
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: node arena/verify-physics/run-verify-vectors.mjs [options]",
        "",
        "Options:",
        "  --vectors <file>              Override vectors.json path",
        "  --case <id>                   Run a single offline demo vector or BYOA cross-client case",
        "  --engine <rekart_phys|kartsim> Target engine (default: rekart_phys)",
        "  --kartsim-path <file>         External BYOE KartSim ESM wrapper (required when --engine kartsim)",
        "  --compare-engine <file>       Run both rekart_phys and an external engine module (alias: --compare-kartsim)",
        "  --byoa-pack <cache-dir>       Local verified BYOA cache for cross-client official-track cases",
        "  --kart <kartId>               Verified kart ID inside --byoa-pack/karts/",
        "  --emit-diff-report <out.json> Write standardized rekart-physics-diff-report/v1 JSON",
        "  --emit-ksvx <out.ksvx>        Export primary case trace as .ksvx (compact KXB1 binary by default)",
        "  --ksvx-json                   Write --emit-ksvx as UTF-8 JSON instead of KXB1 binary",
        "  --tolerance <num>             Numeric tolerance for verification pass/fail (default: 0)",
        "  --json                        Emit machine-readable JSON summary",
      ].join("\n")
    );
    process.exit(0);
  }

  const result = await runVerifyVectors({
    vectorsPath: opts.vectors,
    caseId: opts.caseId,
    engineId: opts.engine,
    kartsimPath: opts.kartsimPath,
    compareKartsimPath: opts.compareKartsim,
    byoaPackDir: opts.byoaPack,
    kartId: opts.kart,
    emitDiffReportPath: opts.emitDiffReport,
    emitKsvxPath: opts.emitKsvx,
    emitBinary: opts.emitBinary,
    tolerance: opts.tolerance,
  });

  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(formatVerifySummary(result) + "\n");
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
