#!/usr/bin/env node
/**
 * ReKart Arena — Open `.ksvx` Physics Evaluation & Cross-Engine Diff CLI (`compare-ksvx.mjs`).
 *
 * ReKart is NOT claimed to be an infallible authoritative physics oracle—the Official
 * Client is the sole ground truth, and competitors may own engines with even higher
 * fidelity. This tool provides a neutral, zero-IP evaluation pipeline built on the
 * open `.ksvx` format (`arena/KSVX-SPEC.md`):
 *
 *   Mode 1 — Direct `.ksvx` vs `.ksvx` comparison (engine-agnostic, any language):
 *     node arena/verify-physics/compare-ksvx.mjs \
 *       --ref ./reference.ksvx \
 *       --candidate ./candidate.ksvx \
 *       [--emit-ghost-ksvx ./visual-diff.ksvx] \
 *       [--out ./ksvx-diff-report.json]
 *
 *   Mode 2 — Replay `.ksvx` input sequence on ReKart (+ optional competitor `--compare-engine`):
 *     node arena/verify-physics/compare-ksvx.mjs \
 *       --ref ./reference.ksvx \
 *       [--byoa-pack ./.rekart-arena-cache] \
 *       [--compare-engine ./my-engine-adapter.mjs] \
 *       [--emit-ghost-ksvx ./three-way-ghost.ksvx] \
 *       [--out ./ksvx-diff-report.json]
 *
 * Zero npm dependencies; pure Node.js built-ins + local ESM modules.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARENA_ENGINE_IDS,
  ARENA_MAX_PRE_GO_SETTLE_MS,
  ARENA_MIN_PRE_GO_SETTLE_MS,
  ARENA_STANDING_GO_OBSTACLE_CLOCK_MS,
  ARENA_STEP_DT_MS,
  createArenaEngine,
  probeStandingGoSettleMs,
  resolveArenaCarResetOptions,
} from "../../WebClient/public/engine/arena-engine-adapter.js";
import { legacySnapshotToCallerData } from "../../WebClient/public/engine/rekart-phys-backend.js";
import { hashTrackPhysicsDetailed } from "../byoa/canonical-hash.mjs";
import {
  collectTrackPhysicsComponents,
  loadPackPhysicsTables,
} from "../byoa/official-hashes.mjs";
import {
  loadByoaTrackRuntime,
  resolveByoaKartSpec,
} from "../byoa/track-runtime.mjs";
import {
  DEFAULT_SYNTHETIC_TRACK_SPEC,
  buildVerificationSyntheticTrack,
  loadDefaultRekartPhysRuntimeAssets,
} from "./generate-vectors.mjs";
import {
  KSVX_CONTROL_BITS,
  KSVX_FRAME_FIELDS,
  KSVX_SCHEMA,
  buildGhostComparisonKsvx,
  compareKsvxCars,
  encodeKsvxBinary,
  extractInputTimelineFromKsvxCar,
  parseKsvxBytes,
  parseKsvxText,
  serializeKsvxDoc,
  summarizeKsvxDoc,
} from "./ksvx-codec.mjs";

export const KSVX_COMPARISON_SCHEMA = "rekart-ksvx-comparison/v1";
export const KSVX_SUITE_COMPARISON_SCHEMA = "rekart-ksvx-suite-comparison/v1";

function writeJsonFile(filePath, doc) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return resolved;
}

function writeTextFile(filePath, text) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, text, "utf8");
  return resolved;
}

export function frameObjectToKsvxTuple(frame, mask7Bit, tMs) {
  const pos = frame.position || [0, 0, 0];
  const ori = frame.orientation || [1, 0, 0, 0];
  const vel = frame.velocity || [0, 0, 0];
  const cleanTMs = Number.isFinite(Number(tMs)) ? Math.round(Number(tMs) * 1e4) / 1e4 : 0;
  return [
    cleanTMs === 0 ? 0 : cleanTMs,
    Number(pos[0]) || 0,
    Number(pos[1]) || 0,
    Number(pos[2]) || 0,
    Number(ori[0]) || 0,
    Number(ori[1]) || 0,
    Number(ori[2]) || 0,
    Number(ori[3]) || 0,
    Number(vel[0]) || 0,
    Number(vel[1]) || 0,
    Number(vel[2]) || 0,
    Number(frame.speedKmh) || 0,
    Number(mask7Bit) & KSVX_CONTROL_BITS.MASK,
    Number(frame.driftGauge) || 0,
    Math.trunc(Number(frame.nitroSlots) || 0),
    frame.boostActive ? 1 : 0,
    frame.miniBoostReady ? 1 : 0,
    frame.dualBoostReady || frame.dualBoostActive ? 1 : 0,
    Number(frame.exceedGauge) || 0,
    frame.exceedActive ? 1 : 0,
    frame.drifting ? 1 : 0,
    frame.grounded === false ? 0 : 1,
    Math.trunc(Number(frame.lap) || 0),
    Number(frame.lapProgress) || 0,
  ];
}

/**
 * Derive orthonormal Z-up basis `(right, forward, up, bodyToWorld)` from unit
 * quaternion `[w, x, y, z]` using the canonical `rekart_phys` convention
 * (`bodyToWorld = [right, -forward, up] = R(q)`).
 */
export function orientationWxyzToBasis(quatWxyz) {
  const rawW = Number(quatWxyz && quatWxyz[0]);
  const rawX = Number(quatWxyz && quatWxyz[1]);
  const rawY = Number(quatWxyz && quatWxyz[2]);
  const rawZ = Number(quatWxyz && quatWxyz[3]);
  const len = Math.hypot(rawW, rawX, rawY, rawZ);
  const w = len > 1e-12 ? rawW / len : 1;
  const x = len > 1e-12 ? rawX / len : 0;
  const y = len > 1e-12 ? rawY / len : 0;
  const z = len > 1e-12 ? rawZ / len : 0;

  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  const nz = (v) => (v === 0 ? 0 : v);
  const right = [nz(1 - 2 * (yy + zz)), nz(2 * (xy + wz)), nz(2 * (xz - wy))];
  const negFwd = [nz(2 * (xy - wz)), nz(1 - 2 * (xx + zz)), nz(2 * (yz + wx))];
  const forward = [nz(-negFwd[0]), nz(-negFwd[1]), nz(-negFwd[2])];
  const up = [nz(2 * (xz + wy)), nz(2 * (yz - wx)), nz(1 - 2 * (xx + yy))];
  const bodyToWorld = [
    right[0], negFwd[0], up[0],
    right[1], negFwd[1], up[1],
    right[2], negFwd[2], up[2],
  ];
  return { orientation: [w, x, y, z], right, forward, up, bodyToWorld };
}

function startPoseFromKsvxFrame0(
  frame0,
  trackStartPose = null,
  { preserveGroundSnap = false, standingStart = false } = {}
) {
  if (!Array.isArray(frame0) || frame0.length < 11) return trackStartPose || null;
  const pos = [frame0[1], frame0[2], frame0[3]];
  const ori = [frame0[4], frame0[5], frame0[6], frame0[7]];
  const vel = [frame0[8], frame0[9], frame0[10]];

  // Preserve exact float32 authored track.startPose when frame0 matches it (standing start),
  // avoiding any float64 roundtrip drift on bit-exact 0-ULP replays.
  if (trackStartPose && Array.isArray(trackStartPose.position) && Array.isArray(trackStartPose.orientation)) {
    const dpXy = Math.hypot(
      pos[0] - Number(trackStartPose.position[0] || 0),
      pos[1] - Number(trackStartPose.position[1] || 0)
    );
    const dz = Math.abs(pos[2] - Number(trackStartPose.position[2] || 0));
    const dp = Math.hypot(dpXy, dz);
    const oNorm = Math.hypot(ori[0], ori[1], ori[2], ori[3]) || 1;
    const tOri = [
      Number(trackStartPose.orientation[0] || 0),
      Number(trackStartPose.orientation[1] || 0),
      Number(trackStartPose.orientation[2] || 0),
      Number(trackStartPose.orientation[3] || 0),
    ];
    const tNorm = Math.hypot(tOri[0], tOri[1], tOri[2], tOri[3]) || 1;
    const qDot = Math.abs(
      (ori[0] * tOri[0] + ori[1] * tOri[1] + ori[2] * tOri[2] + ori[3] * tOri[3]) /
      (oNorm * tNorm)
    );
    const vNorm = Math.hypot(vel[0], vel[1], vel[2]);
    const wantsSnap = Boolean(preserveGroundSnap && trackStartPose.groundSnapCoursePlane === true);
    const posMatches = wantsSnap
      ? (standingStart ? (dpXy <= 0.15 && dz <= 0.35) : (dpXy <= 1e-4 && dz <= 0.25))
      : (dp <= 1e-4);
    const qDotMin = wantsSnap && standingStart ? 1 - 5e-3 : 1 - 1e-6;
    const vMax = wantsSnap && standingStart ? 5e-2 : 1e-6;
    if (posMatches && qDot >= qDotMin && vNorm <= vMax) {
      const out = {
        ...trackStartPose,
        ...(wantsSnap
          ? {}
          : {
              position: [
                Math.fround(pos[0]),
                Math.fround(pos[1]),
                trackStartPose.position[2],
              ],
            }),
        velocity: [0, 0, 0],
      };
      if (wantsSnap) {
        Object.defineProperty(out, "groundSnapCoursePlane", {
          value: true,
          enumerable: false,
          configurable: true,
        });
      }
      return out;
    }
  }

  const basis = orientationWxyzToBasis(ori);
  return {
    ...(trackStartPose || {}),
    position: pos,
    orientation: basis.orientation,
    velocity: vel,
    right: basis.right,
    forward: basis.forward,
    up: basis.up,
    bodyToWorld: basis.bodyToWorld,
  };
}

function isOfficialTrackId(trackId) {
  return Boolean(trackId && !trackId.startsWith("demo_") && !trackId.startsWith("verify_"));
}

function loadKartSpecForCompare(kartId, byoaPackDir, defaultAssets, refMeta = null) {
  const meta = refMeta && typeof refMeta === "object" ? refMeta : {};
  const cleanId = typeof kartId === "string" ? kartId.trim() : "";
  const isDemo = cleanId === "demo_kart";
  const isHashRef = cleanId.toLowerCase().startsWith("sha256:");
  const useDocMetaHashes = !isDemo && (isHashRef || !cleanId);
  const wantIdHash = useDocMetaHashes && typeof meta.kartIdSha256 === "string" ? meta.kartIdSha256 : null;
  const wantPhysHash =
    useDocMetaHashes && typeof meta.kartPhysicsSha256 === "string" ? meta.kartPhysicsSha256 : null;
  const warnings = [];

  if (byoaPackDir && !isDemo && (isHashRef || cleanId || wantIdHash || wantPhysHash)) {
    const resolved = resolveByoaKartSpec({
      packDir: path.resolve(byoaPackDir),
      kartId: cleanId || null,
      kartIdSha256: wantIdHash,
      kartPhysicsSha256: wantPhysHash,
    });
    if (resolved && resolved.spec) {
      if (resolved.physicsHashMatched === false && resolved.kartPhysicsSha256) {
        warnings.push(
          `Kart physics SHA-256 differs from reference (local=${resolved.kartPhysicsSha256.slice(0, 12)}..., ref=${String(wantPhysHash).slice(0, 12)}...); minor client-version delta may occur.`
        );
      }
      return {
        kartId: resolved.kartId,
        spec: resolved.spec,
        fromByoaPack: true,
        matchedBy: resolved.matchedBy,
        kartIdSha256: resolved.kartIdSha256,
        kartPhysicsSha256: resolved.kartPhysicsSha256,
        warnings,
      };
    }
    if (isHashRef || cleanId) {
      throw new Error(
        `Kart "${cleanId || wantIdHash}" not found in BYOA pack "${path.resolve(byoaPackDir)}/karts". Run \`rekart-arena convert\` + \`rekart-arena init --pack\` from your local official client first.`
      );
    }
  } else if (!isDemo && (isHashRef || cleanId)) {
    throw new Error(
      `Reference .ksvx requires official kart "${cleanId}"; pass --byoa-pack <cache-dir> pointing to your locally initialized BYOA pack.`
    );
  }

  return {
    kartId: "demo_kart",
    spec: defaultAssets.demoKart,
    fromByoaPack: false,
    matchedBy: "demo",
    kartIdSha256: null,
    kartPhysicsSha256: null,
    warnings,
  };
}

const cachedPackTablesByDir = new Map();

function getCachedPackPhysicsTables(resolvedPack) {
  let mtimeKey = "0";
  try {
    const st = fs.statSync(path.join(resolvedPack, "tracks.json"));
    mtimeKey = `${st.mtimeMs}:${st.size}`;
  } catch {
    // Fall through if tracks.json is missing
  }
  const hit = cachedPackTablesByDir.get(resolvedPack);
  if (hit && hit.mtimeKey === mtimeKey) return hit.tables;
  const tables = loadPackPhysicsTables(resolvedPack);
  cachedPackTablesByDir.set(resolvedPack, { mtimeKey, tables });
  return tables;
}

function computeLoadedTrackProvenance(resolvedPack, trackId, refMeta = null) {
  const meta = refMeta && typeof refMeta === "object" ? refMeta : {};
  const rawWant =
    typeof meta.trackPhysicsSha256 === "string" ? meta.trackPhysicsSha256.trim().toLowerCase() : "";
  const wantSha = /^[0-9a-f]{64}$/.test(rawWant) ? rawWant : null;
  const warnings = [];
  let actualSha = null;
  try {
    const tables = getCachedPackPhysicsTables(resolvedPack);
    const entry =
      tables.tracksManifest && tables.tracksManifest.tracks
        ? tables.tracksManifest.tracks[trackId]
        : null;
    if (entry) {
      const components = collectTrackPhysicsComponents(resolvedPack, trackId, entry, tables);
      actualSha = hashTrackPhysicsDetailed(components).sha256;
    }
  } catch {
    actualSha = null;
  }
  const matched = wantSha && actualSha ? actualSha === wantSha : null;
  if (matched === false) {
    warnings.push(
      `Track physics SHA-256 differs from reference (local=${actualSha.slice(0, 12)}..., ref=${wantSha.slice(0, 12)}...); client-version track geometry or metadata delta may occur.`
    );
  }
  return {
    trackPhysicsSha256: actualSha,
    trackPhysicsHashMatched: matched,
    warnings,
  };
}

function loadTrackForCompare(trackId, byoaPackDir, nativeCoordinates = true, refMeta = null) {
  if (byoaPackDir && isOfficialTrackId(trackId)) {
    const resolvedPack = path.resolve(byoaPackDir);
    const loaded = loadByoaTrackRuntime({
      packDir: resolvedPack,
      trackId,
      strictTrackLookup: true,
      nativeCoordinates: Boolean(nativeCoordinates),
    });
    if (loaded) {
      const prov = computeLoadedTrackProvenance(resolvedPack, trackId, refMeta);
      return {
        ...loaded,
        trackPhysicsSha256: prov.trackPhysicsSha256,
        trackPhysicsHashMatched: prov.trackPhysicsHashMatched,
        warnings: prov.warnings,
      };
    }
    throw new Error(
      `Track "${trackId}" could not be loaded as a real physics track from BYOA pack "${resolvedPack}".`
    );
  }
  if (!byoaPackDir && isOfficialTrackId(trackId)) {
    throw new Error(
      `Reference .ksvx requires official track "${trackId}"; pass --byoa-pack <cache-dir> pointing to your locally initialized BYOA pack.`
    );
  }
  const synth = buildVerificationSyntheticTrack({
    ...DEFAULT_SYNTHETIC_TRACK_SPEC,
    trackId: trackId || DEFAULT_SYNTHETIC_TRACK_SPEC.trackId,
  });
  return {
    ...synth,
    trackId: trackId || synth.trackId || "demo_oval",
    laps: synth.laps || 2,
    railBlobBytes: null,
    obsData: null,
    movableTrackMeshes: null,
    transform: null,
    fromByoaPack: false,
    trackPhysicsSha256: null,
    trackPhysicsHashMatched: null,
    warnings: [],
  };
}

function resolveQueryContext(refMeta) {
  const q = refMeta && refMeta.query && typeof refMeta.query === "object" ? refMeta.query : null;
  const f218 = q && Number.isFinite(Number(q.f218)) && Number(q.f218) > 0 ? Number(q.f218) : 1.0;
  const f21C = q && Number.isFinite(Number(q.f21C)) && Number(q.f21C) > 0 ? Number(q.f21C) : 1.0;
  const defaultF220 = 1.0;
  const f220 = q && Number.isFinite(Number(q.f220)) && Number(q.f220) > 0 ? Number(q.f220) : defaultF220;
  return { f218, f21C, f220 };
}

export async function rolloutEngineFromKsvx({
  engineId,
  externalModulePath = null,
  externalModule = null,
  referenceDoc,
  referenceCar,
  byoaPackDir = null,
  trackOverride = null,
  onStep = null,
}) {
  const defaultAssets = loadDefaultRekartPhysRuntimeAssets();
  const isNativeRef =
    referenceDoc.coordinateFrame === "native" || referenceDoc.coordinateSpace === "native";
  const track =
    trackOverride ||
    loadTrackForCompare(referenceDoc.trackId, byoaPackDir, isNativeRef, referenceDoc.meta);
  const kartRes = loadKartSpecForCompare(referenceCar.kartId, byoaPackDir, defaultAssets, referenceDoc.meta);
  const kart = kartRes.spec;
  const resolvedKartId = kartRes.kartId;
  const timeline = extractInputTimelineFromKsvxCar(referenceCar, referenceDoc.stepDtMs);
  const initStepDtMs = timeline.nominalStepDtMs || ARENA_STEP_DT_MS;
  const standingStart = Boolean(referenceDoc.meta && referenceDoc.meta.standingStart === true);
  const startPose = startPoseFromKsvxFrame0(referenceCar.frames[0], track.startPose || null, {
    preserveGroundSnap: Boolean(isNativeRef || standingStart),
    standingStart,
  });
  const lapCount = Number.isInteger(referenceDoc.laps) && referenceDoc.laps > 0
    ? referenceDoc.laps
    : Number(track.laps) || 2;
  const startForceOverrideRaw =
    referenceDoc.meta && referenceDoc.meta.startForwardAccelForce !== undefined
      ? Number(referenceDoc.meta.startForwardAccelForce)
      : NaN;
  const startForceOverride =
    Number.isFinite(startForceOverrideRaw) && startForceOverrideRaw > 0
      ? Math.fround(startForceOverrideRaw)
      : null;
  const query = resolveQueryContext(referenceDoc.meta);
  const slotCapacity =
    Number.isInteger(kart.speedSlotCapacity) && kart.speedSlotCapacity >= 1
      ? kart.speedSlotCapacity
      : 2;
  const explicitDualBoostAuto =
    referenceCar.meta && typeof referenceCar.meta.dualBoostAuto === "boolean"
      ? referenceCar.meta.dualBoostAuto
      : (referenceDoc.meta && typeof referenceDoc.meta.dualBoostAuto === "boolean"
          ? referenceDoc.meta.dualBoostAuto
          : null);
  const effectiveKartRuntime =
    typeof explicitDualBoostAuto === "boolean"
      ? { ...(kart.runtime || {}), dualBoosterSetAutoOption: explicitDualBoostAuto }
      : kart.runtime;

  let engineSha256 = "";
  let resolvedEngineId = engineId;
  let engine;

  if (engineId === ARENA_ENGINE_IDS.PRIMARY) {
    engineSha256 = defaultAssets.wasmSha256;
    engine = await createArenaEngine({
      engineId: ARENA_ENGINE_IDS.PRIMARY,
      engineSha256,
      staticGeometry: track.staticGeometry || {
        id: track.id || track.trackId,
        routeSections: track.routeSections || [],
      },
      backendContext: {
        purpose: "product",
        wasmBytes: defaultAssets.wasmBytes,
        wasmModule: defaultAssets.wasmModule,
        sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
        expected: { sha256: engineSha256 },
        kart: {
          id: String(resolvedKartId || kart.id || "demo_kart"),
          ...(kart.paramStatus !== undefined ? { paramStatus: kart.paramStatus } : {}),
          ...(Number.isInteger(kart.engineGrade) ? { engineGrade: kart.engineGrade } : {}),
          ...(Number.isInteger(kart.itemId) ? { itemId: kart.itemId } : {}),
          speedSlotCapacity: slotCapacity,
          core: kart.core,
          runtime: effectiveKartRuntime,
          geometry: kart.geometry || { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        track: {
          id: String(track.id || track.trackId || referenceDoc.trackId),
          ktkzBytes: track.ktkzBytes,
          sidecarBytes: track.sidecarBytes,
          railBlobBytes: track.railBlobBytes || null,
          obsData: track.obsData || null,
          transform: track.transform || null,
          movableTrackMeshes: track.movableTrackMeshes || null,
          courseGraph: track.courseGraph || null,
          worldCourseGraph: track.worldCourseGraph || null,
          warpConfig: track.warpConfig || null,
          startPose,
          lapCount,
        },
        query,
        ...(startForceOverride !== null
          ? {
              callerData: { RESERVED_CONFIG_2: startForceOverride },
              callerDataProvider: (frame) => {
                const snap =
                  frame && frame.previousSnapshot
                    ? frame.previousSnapshot
                    : {
                        right: Array.isArray(startPose.right) ? startPose.right : [-1, 0, 0],
                        up: Array.isArray(startPose.up) ? startPose.up : [0, 0, 1],
                        forward: Array.isArray(startPose.forward) ? startPose.forward : [0, 1, 0],
                        velocity: Array.isArray(startPose.velocity) ? startPose.velocity : [0, 0, 0],
                        speed: 0,
                        grounded: true,
                      };
                const mapped = legacySnapshotToCallerData(snap);
                if (!mapped || mapped.ok === false) {
                  return { ok: false, reason: (mapped && mapped.reason) || "caller-data-invalid" };
                }
                return { ok: true, data: mapped };
              },
            }
          : {}),
        ground: { enabled: true },
        race: { lapCount },
      },
    });
  } else {
    let mod = externalModule;
    if (!mod && externalModulePath) {
      const absMod = path.resolve(externalModulePath);
      mod = await import(pathToFileURL(absMod).href);
      engineSha256 =
        typeof mod.engineSha256 === "string"
          ? mod.engineSha256
          : crypto.createHash("sha256").update(fs.readFileSync(absMod)).digest("hex");
      if (typeof mod.engineId === "string" && mod.engineId.trim()) {
        resolvedEngineId = mod.engineId.trim();
      }
    }
    if (!mod || typeof mod.createSession !== "function") {
      throw new Error(`External engine module must export createSession(opts): ${externalModulePath || "(inline)"}`);
    }
    engine = await createArenaEngine({
      engineId: ARENA_ENGINE_IDS.SECONDARY,
      kartsimPath: externalModulePath || null,
      kartsimModule: mod,
    });
  }

  try {
    await engine.init({ stepDtMs: initStepDtMs });
    if (engineId !== ARENA_ENGINE_IDS.PRIMARY) {
      await engine.loadTrack(track);
      await engine.loadKart({ id: String(resolvedKartId || kart.id || "demo_kart"), ...kart });
    }
    const startTMs = referenceCar.frames[0] ? referenceCar.frames[0][0] : 0;
    const useStandingSettleProbe =
      engineId === ARENA_ENGINE_IDS.PRIMARY &&
      standingStart &&
      Boolean(byoaPackDir && isOfficialTrackId(referenceDoc.trackId));
    const docMeta = referenceDoc && referenceDoc.meta && typeof referenceDoc.meta === "object"
      ? referenceDoc.meta
      : {};
    const explicitPreGoSettleMs =
      Number.isInteger(docMeta.preGoSettleMs) &&
      docMeta.preGoSettleMs >= ARENA_MIN_PRE_GO_SETTLE_MS &&
      docMeta.preGoSettleMs <= ARENA_MAX_PRE_GO_SETTLE_MS
        ? docMeta.preGoSettleMs
        : null;
    const explicitSceneClockAtGoMs =
      Number.isInteger(docMeta.sceneClockAtGoMs) &&
      docMeta.sceneClockAtGoMs >= 0 &&
      docMeta.sceneClockAtGoMs <= ARENA_MAX_PRE_GO_SETTLE_MS
        ? docMeta.sceneClockAtGoMs
        : (explicitPreGoSettleMs !== null ? explicitPreGoSettleMs : null);
    let frame0;
    let resolvedPreGoSettleMs = null;
    let settleProbeTier = null;
    if (useStandingSettleProbe && explicitPreGoSettleMs === null) {
      const refFrame0Quat =
        Array.isArray(referenceCar.frames[0]) && referenceCar.frames[0].length >= 8
          ? [
              referenceCar.frames[0][4],
              referenceCar.frames[0][5],
              referenceCar.frames[0][6],
              referenceCar.frames[0][7],
            ]
          : null;
      const settleProbe = probeStandingGoSettleMs({
        engine,
        startPose,
        seedStartLine: true,
        refGoQuatWxyz: refFrame0Quat,
      });
      resolvedPreGoSettleMs = settleProbe.preGoSettleMs;
      settleProbeTier = settleProbe.tier;
      if (
        explicitSceneClockAtGoMs !== null &&
        explicitSceneClockAtGoMs !== ARENA_STANDING_GO_OBSTACLE_CLOCK_MS
      ) {
        frame0 = engine.reset(
          resolveArenaCarResetOptions({
            engineId,
            startPose,
            fromByoaPack: true,
            standingStart: true,
            preGoSettleMs: resolvedPreGoSettleMs,
            sceneClockAtGoMs: explicitSceneClockAtGoMs,
          })
        );
      } else {
        frame0 = settleProbe.initialFrame;
      }
    } else {
      resolvedPreGoSettleMs = explicitPreGoSettleMs;
      settleProbeTier = explicitPreGoSettleMs !== null ? "explicit" : null;
      const resetOpts = resolveArenaCarResetOptions({
        engineId,
        startPose,
        fromByoaPack: true,
        standingStart,
        ...(explicitPreGoSettleMs !== null ? { preGoSettleMs: explicitPreGoSettleMs } : {}),
        ...(explicitSceneClockAtGoMs !== null ? { sceneClockAtGoMs: explicitSceneClockAtGoMs } : {}),
      });
      frame0 = engine.reset(resetOpts);
    }
    const frame0Mask = referenceCar.frames[0] ? referenceCar.frames[0][12] : 0;
    const frames = [frameObjectToKsvxTuple(frame0, frame0Mask, startTMs)];
    let lastFrame = frame0;
    let maxSpeed = Number(frame0.speedKmh) || 0;
    let speedSum = maxSpeed;
    let finished = Boolean(frame0.finished);
    let finishMs = finished ? startTMs : null;

    // `rekart_phys` steps in integer ms; accumulate sub-ms remainders so arbitrary
    // frequencies (e.g. 60 Hz = 16.6667 ms or variable-dt logs) stay time-locked without drift.
    const hasMirrorX = Boolean(track.transform && track.transform.mirrorX);
    const ks = { left: false, right: false, up: false, down: false, shift: false, ctrl: false, exceed: false };
    let sv = 0;
    let subMsRemainder = 0;
    const tStart = performance.now();
    for (let i = 0; i < timeline.steps.length; i += 1) {
      const st = timeline.steps[i];
      if (typeof onStep === "function") {
        onStep({ stepIndex: i, prevFrame: lastFrame, mask7Bit: st.mask7Bit, dtMs: st.dtMs, tMs: st.tMs, engine, track });
      }
      let nextFrame = lastFrame;
      if (engineId === ARENA_ENGINE_IDS.PRIMARY) {
        const targetMs = st.dtMs + subMsRemainder;
        const intDt = Math.round(targetMs);
        subMsRemainder = targetMs - intDt;
        if (intDt >= 1) {
          const stepMask = st.mask7Bit;
          const hasStepEvents = Array.isArray(st.actionEvents);
          if (hasStepEvents) {
            for (let eIdx = 0; eIdx < st.actionEvents.length; eIdx += 1) {
              const ev = st.actionEvents[eIdx];
              const d = Boolean(ev.down);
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
            const stepSteer = hasMirrorX ? -sv : sv;
            nextFrame = engine.step(intDt, stepMask, {
              actionEvents: st.actionEvents,
              steer: stepSteer,
            });
          } else {
            ks.left = Boolean(stepMask & KSVX_CONTROL_BITS.LEFT);
            ks.right = Boolean(stepMask & KSVX_CONTROL_BITS.RIGHT);
            ks.up = Boolean(stepMask & KSVX_CONTROL_BITS.UP);
            ks.down = Boolean(stepMask & KSVX_CONTROL_BITS.DOWN);
            ks.shift = Boolean(stepMask & KSVX_CONTROL_BITS.SHIFT);
            ks.ctrl = Boolean(stepMask & KSVX_CONTROL_BITS.CTRL);
            ks.exceed = Boolean(stepMask & KSVX_CONTROL_BITS.EXCEED_X);
            sv = ks.left === ks.right ? 0 : (ks.left ? 1 : -1);
            nextFrame = engine.step(intDt, stepMask);
          }
        }
      } else {
        nextFrame = engine.step(st.dtMs, st.mask7Bit);
      }
      lastFrame = nextFrame;
      const tMs = st.tMs;
      frames.push(frameObjectToKsvxTuple(nextFrame, st.mask7Bit, tMs));
      const spd = Number(nextFrame.speedKmh) || 0;
      if (spd > maxSpeed) maxSpeed = spd;
      speedSum += spd;
      if (!finished && nextFrame.finished) {
        finished = true;
        finishMs = tMs;
      }
    }
    const elapsedMs = Math.max(1e-6, performance.now() - tStart);
    const stepsPerSec = timeline.steps.length > 0 ? (timeline.steps.length / elapsedMs) * 1000 : 0;

    const last = frames[frames.length - 1];
    return {
      engineId: resolvedEngineId,
      engineSha256,
      warnings: [...(track.warnings || []), ...(kartRes.warnings || [])],
      resolvedKartId,
      ...(resolvedPreGoSettleMs !== null ? { resolvedPreGoSettleMs, settleProbeTier } : {}),
      trackPhysicsSha256: track.trackPhysicsSha256 || null,
      trackPhysicsHashMatched:
        track.trackPhysicsHashMatched === undefined ? null : track.trackPhysicsHashMatched,
      trackTransform: track.transform || null,
      throughput: {
        steps: timeline.steps.length,
        elapsedMs,
        stepsPerSec,
        msPerStep: timeline.steps.length > 0 ? elapsedMs / timeline.steps.length : 0,
      },
      car: {
        carIndex: 0,
        label: resolvedEngineId,
        team: resolvedEngineId,
        kartId: referenceCar.kartId || resolvedKartId || "demo_kart",
        color: engineId === ARENA_ENGINE_IDS.PRIMARY ? "#0044ff" : "#ff2612",
        finished,
        finishMs,
        finalLap: Math.trunc(last[22]),
        finalLapProgress: last[23],
        totalDistance: 0,
        maxSpeedKmh: Number(maxSpeed.toFixed(2)),
        avgSpeedKmh: Number((speedSum / frames.length).toFixed(2)),
        frames,
        debugPrimitives: [],
      },
    };
  } finally {
    if (engine && typeof engine.dispose === "function") {
      engine.dispose();
    }
  }
}

/**
 * Evaluate ReKart and/or external engines (or another `.ksvx` file) against a reference `.ksvx`.
 */
export async function compareKsvx({
  referenceDoc,
  candidateDoc = null,
  referenceCarIndex = 0,
  candidateCarIndex = 0,
  runRekart = true,
  compareEnginePath = null,
  compareEngineModule = null,
  byoaPackDir = null,
  tolerance = 0,
  emitGhostKsvxPath = null,
  emitBinary = true,
  outReportPath = null,
} = {}) {
  const refCheck =
    referenceDoc instanceof Uint8Array || referenceDoc instanceof ArrayBuffer || typeof referenceDoc === "string"
      ? parseKsvxBytes(referenceDoc)
      : parseKsvxText(JSON.stringify(referenceDoc));
  if (!refCheck.ok) {
    throw new Error(`Invalid reference .ksvx: ${refCheck.errors.join("; ")}`);
  }
  const refDoc = refCheck.doc;
  const refCar = refDoc.cars[referenceCarIndex];
  if (!refCar) {
    throw new Error(`Reference .ksvx has no car at index ${referenceCarIndex}`);
  }

  const comparisons = [];
  const ghostCandidates = [];
  const warnings = [...(refCheck.warnings || [])];

  // Mode 1: Direct `.ksvx` vs `.ksvx` diff
  if (candidateDoc) {
    const candCheck =
      candidateDoc instanceof Uint8Array || candidateDoc instanceof ArrayBuffer || typeof candidateDoc === "string"
        ? parseKsvxBytes(candidateDoc)
        : parseKsvxText(JSON.stringify(candidateDoc));
    if (!candCheck.ok) {
      throw new Error(`Invalid candidate .ksvx: ${candCheck.errors.join("; ")}`);
    }
    if (candCheck.warnings && candCheck.warnings.length > 0) {
      warnings.push(...candCheck.warnings);
    }
    const candDoc = candCheck.doc;
    const candCar = candDoc.cars[candidateCarIndex];
    if (!candCar) {
      throw new Error(`Candidate .ksvx has no car at index ${candidateCarIndex}`);
    }
    const deltas = compareKsvxCars(candCar, refCar, { tolerance });
    comparisons.push({
      kind: "ksvx-file",
      engineId: candDoc.engineId,
      engineSha256: candDoc.engineSha256 || "",
      replayId: candDoc.replayId,
      label: candCar.label,
      deltas,
      throughput: null,
    });
    ghostCandidates.push({
      ...candCar,
      label: `${candDoc.engineId} (${candCar.label})`,
      color: "#ff2612",
    });
  } else {
    // Mode 2: Replay `.ksvx` input timeline on ReKart and/or external engine
    if (runRekart) {
      const rekartRun = await rolloutEngineFromKsvx({
        engineId: ARENA_ENGINE_IDS.PRIMARY,
        referenceDoc: refDoc,
        referenceCar: refCar,
        byoaPackDir,
      });
      if (rekartRun.warnings && rekartRun.warnings.length > 0) {
        warnings.push(...rekartRun.warnings);
      }
      const deltas = compareKsvxCars(rekartRun.car, refCar, { tolerance });
      comparisons.push({
        kind: "engine-rollout",
        engineId: rekartRun.engineId,
        engineSha256: rekartRun.engineSha256,
        trackPhysicsSha256: rekartRun.trackPhysicsSha256,
        trackPhysicsHashMatched: rekartRun.trackPhysicsHashMatched,
        label: "ReKart (rekart_phys)",
        deltas,
        throughput: rekartRun.throughput,
      });
      ghostCandidates.push({
        ...rekartRun.car,
        label: "ReKart (rekart_phys)",
        color: "#0044ff",
      });
    }

    if (compareEnginePath || compareEngineModule) {
      const extRun = await rolloutEngineFromKsvx({
        engineId: "external_engine",
        externalModulePath: compareEnginePath,
        externalModule: compareEngineModule,
        referenceDoc: refDoc,
        referenceCar: refCar,
        byoaPackDir,
      });
      if (extRun.warnings && extRun.warnings.length > 0) {
        warnings.push(...extRun.warnings);
      }
      const deltas = compareKsvxCars(extRun.car, refCar, { tolerance });
      comparisons.push({
        kind: "engine-rollout",
        engineId: extRun.engineId,
        engineSha256: extRun.engineSha256,
        label: extRun.engineId,
        deltas,
        throughput: extRun.throughput,
      });
      ghostCandidates.push({
        ...extRun.car,
        label: extRun.engineId,
        color: "#ff2612",
      });
    }
  }

  let ghostKsvxDoc = null;
  let emittedGhostPath = null;
  if (emitGhostKsvxPath || ghostCandidates.length > 0) {
    ghostKsvxDoc = buildGhostComparisonKsvx({
      referenceDoc: refDoc,
      referenceCarIndex,
      candidateCars: ghostCandidates,
    });
    if (emitGhostKsvxPath) {
      if (emitBinary) {
        const resolved = path.resolve(emitGhostKsvxPath);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, encodeKsvxBinary(ghostKsvxDoc));
        emittedGhostPath = resolved;
      } else {
        emittedGhostPath = writeTextFile(emitGhostKsvxPath, serializeKsvxDoc(ghostKsvxDoc));
      }
    }
  }

  const report = {
    schema: KSVX_COMPARISON_SCHEMA,
    ksvxSchema: KSVX_SCHEMA,
    createdAt: new Date().toISOString(),
    ok: comparisons.length > 0 && comparisons.every((c) => c.deltas.ok),
    warnings,
    reference: {
      ...summarizeKsvxDoc(refDoc),
      carIndex: referenceCarIndex,
      carLabel: refCar.label,
      kartId: refCar.kartId,
    },
    comparisons,
    emittedGhostKsvxPath: emittedGhostPath,
  };

  let emittedReportPath = null;
  if (outReportPath) {
    emittedReportPath = writeJsonFile(outReportPath, report);
  }

  return {
    ...report,
    emittedReportPath,
    ghostKsvxDoc,
  };
}

function resolveContainedSuiteFile(baseDir, relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new Error(`Invalid manifest entry file path: ${JSON.stringify(relPath)}`);
  }
  const root = path.resolve(baseDir);
  if (path.isAbsolute(relPath)) {
    throw new Error(`Path traversal rejected (absolute path in manifest): ${relPath}`);
  }
  const full = path.resolve(root, relPath);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path traversal rejected in suite manifest: ${relPath}`);
  }
  return full;
}

function collectKsvxFilesFromSuite(suitePath) {
  const resolved = path.resolve(suitePath);
  const st = fs.statSync(resolved);
  if (st.isDirectory()) {
    const manifestPath = path.join(resolved, "manifest.json");
    if (fs.existsSync(manifestPath)) {
      const man = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(man.replays) && man.replays.length > 0) {
        return man.replays.map((entry) => resolveContainedSuiteFile(resolved, entry && entry.file));
      }
    }
    return fs
      .readdirSync(resolved)
      .filter((name) => name.endsWith(".ksvx"))
      .sort()
      .map((name) => path.join(resolved, name));
  }
  if (resolved.endsWith(".json")) {
    const man = JSON.parse(fs.readFileSync(resolved, "utf8"));
    if (Array.isArray(man.replays) && man.replays.length > 0) {
      const baseDir = path.dirname(resolved);
      return man.replays.map((entry) => resolveContainedSuiteFile(baseDir, entry && entry.file));
    }
  }
  if (resolved.endsWith(".ksvx")) {
    return [resolved];
  }
  throw new Error(`Unsupported --suite path: ${suitePath}`);
}

export async function compareKsvxSuite({
  suitePath,
  runRekart = true,
  compareEnginePath = null,
  compareEngineModule = null,
  byoaPackDir = null,
  tolerance = 0,
  outReportPath = null,
} = {}) {
  const files = collectKsvxFilesFromSuite(suitePath);
  if (files.length === 0) {
    throw new Error(`No .ksvx files found in suite: ${suitePath}`);
  }
  const cases = [];
  for (const filePath of files) {
    const refRaw = fs.readFileSync(filePath);
    const res = await compareKsvx({
      referenceDoc: refRaw,
      runRekart,
      compareEnginePath,
      compareEngineModule,
      byoaPackDir,
      tolerance,
    });
    const { ghostKsvxDoc: _omit, ...summary } = res;
    cases.push({
      file: path.basename(filePath),
      ...summary,
    });
  }
  const passedCases = cases.filter((c) => c.ok).length;
  const report = {
    schema: KSVX_SUITE_COMPARISON_SCHEMA,
    ksvxSchema: KSVX_SCHEMA,
    createdAt: new Date().toISOString(),
    suitePath: path.resolve(suitePath),
    ok: passedCases === cases.length,
    totalCases: cases.length,
    passedCases,
    failedCases: cases.length - passedCases,
    cases,
  };
  let emittedReportPath = null;
  if (outReportPath) {
    emittedReportPath = writeJsonFile(outReportPath, report);
  }
  return {
    ...report,
    emittedReportPath,
  };
}

export function formatKsvxSuiteSummary(suiteReport) {
  const lines = [
    `${suiteReport.ok ? "PASS" : "DIFF"} compare-ksvx suite=${path.basename(suiteReport.suitePath)} (${suiteReport.passedCases}/${suiteReport.totalCases} passed)`,
  ];
  for (const c of suiteReport.cases || []) {
    lines.push(`  - ${c.file}: ${formatKsvxComparisonSummary(c).replace(/\n/g, "\n    ")}`);
  }
  if (suiteReport.emittedReportPath) {
    lines.push(`  report: ${suiteReport.emittedReportPath}`);
  }
  return lines.join("\n");
}

export function formatKsvxComparisonSummary(report) {
  const ref = report.reference || {};
  const rateLabel =
    ref.timingMode === "variable"
      ? `variable${ref.effectiveSampleRateHz ? `(~${ref.effectiveSampleRateHz}Hz)` : ""}`
      : `${ref.sampleRateHz || "?"}Hz(${ref.stepDtMs}ms)`;
  const lines = [
    `${report.ok ? "PASS" : "DIFF"} compare-ksvx schema=${ref.schema || KSVX_SCHEMA} track=${ref.trackId} refEngine=${ref.engineId} rate=${rateLabel} frames=${ref.totalFrames}`,
  ];
  for (const c of report.comparisons) {
    const d = c.deltas;
    const thr = c.throughput
      ? ` | ${c.throughput.stepsPerSec.toFixed(0)} steps/s (${c.throughput.msPerStep.toFixed(4)} ms/step)`
      : "";
    const alignTag = d.alignmentMode ? ` align=${d.alignmentMode}` : "";
    lines.push(
      `  [${d.ok ? "MATCH" : "DIFF"}] ${c.label} (engine=${c.engineId}${alignTag}): posRMS=${d.positionRmsM.toFixed(4)}m posMax=${d.positionMaxDeltaM.toFixed(4)}m velMax=${d.velocityMaxDeltaMps.toFixed(4)}m/s oriMax=${d.orientationMaxAngleDeg.toFixed(3)}deg speedMax=${d.speedMaxDeltaKmh.toFixed(3)}km/h driftMax=${d.driftGaugeMaxDelta.toFixed(3)} flagsDiff=${d.totalFlagMismatches}${thr}`
    );
  }
  if (Array.isArray(report.warnings) && report.warnings.length > 0) {
    for (const w of report.warnings) {
      lines.push(`  [WARN] ${w}`);
    }
  }
  if (report.emittedGhostKsvxPath) {
    lines.push(`  ghostKsvx : ${report.emittedGhostKsvxPath}`);
  }
  if (report.emittedReportPath) {
    lines.push(`  report    : ${report.emittedReportPath}`);
  }
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    ref: "",
    suite: "",
    candidate: "",
    refCar: 0,
    candidateCar: 0,
    byoaPack: "",
    compareEngine: "",
    noRekart: false,
    tolerance: 0,
    emitGhostKsvx: "",
    binary: true,
    out: "",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--ref" && argv[i + 1]) opts.ref = argv[++i];
    else if (a === "--suite" && argv[i + 1]) opts.suite = argv[++i];
    else if (a === "--candidate" && argv[i + 1]) opts.candidate = argv[++i];
    else if (a === "--ref-car" && argv[i + 1]) opts.refCar = Number.parseInt(argv[++i], 10);
    else if (a === "--candidate-car" && argv[i + 1]) opts.candidateCar = Number.parseInt(argv[++i], 10);
    else if ((a === "--byoa-pack" || a === "--pack") && argv[i + 1]) opts.byoaPack = argv[++i];
    else if ((a === "--compare-engine" || a === "--compare-kartsim") && argv[i + 1]) opts.compareEngine = argv[++i];
    else if (a === "--no-rekart") opts.noRekart = true;
    else if (a === "--tolerance" && argv[i + 1]) opts.tolerance = Number(argv[++i]);
    else if (a === "--emit-ghost-ksvx" && argv[i + 1]) opts.emitGhostKsvx = argv[++i];
    else if (a === "--binary") opts.binary = true;
    else if (a === "--ksvx-json") opts.binary = false;
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.ref && !opts.suite)) {
    console.log(
      [
        "ReKart Arena — Open .ksvx Physics Evaluation & Cross-Engine Diff CLI",
        "",
        "Usage:",
        "  # Direct .ksvx vs .ksvx comparison (any two engines or official-client trace):",
        "  node arena/verify-physics/compare-ksvx.mjs --ref <a.ksvx> --candidate <b.ksvx> [--emit-ghost-ksvx <diff.ksvx>] [--out <report.json>]",
        "",
        "  # Replay inputs from a reference .ksvx on ReKart (+ optional external engine adapter):",
        "  node arena/verify-physics/compare-ksvx.mjs --ref <ref.ksvx> [--byoa-pack <cache-dir>] [--compare-engine <adapter.mjs>] [--emit-ghost-ksvx <diff.ksvx>] [--out <report.json>]",
        "",
        "  # Batch-evaluate a directory or manifest of golden verified .ksvx replays:",
        "  node arena/verify-physics/compare-ksvx.mjs --suite arena/verify-physics/golden --byoa-pack ./.rekart-arena-cache [--compare-engine <adapter.mjs>] [--out <report.json>]",
        "",
        "Options:",
        "  --ref <file.ksvx>             Reference .ksvx (or legacy .replay.json) file",
        "  --suite <dir|manifest.json>   Evaluate every .ksvx in a directory or golden manifest.json",
        "  --candidate <file.ksvx>       Second .ksvx file to compare directly (skips engine rollout)",
        "  --ref-car <index>             Car index in --ref (default: 0)",
        "  --candidate-car <index>       Car index in --candidate (default: 0)",
        "  --byoa-pack <cache-dir>       Local BYOA pack directory for official tracks/karts (alias: --pack)",
        "  --compare-engine <file.mjs>   External engine adapter exporting createSession(opts) (alias: --compare-kartsim)",
        "  --no-rekart                   Skip ReKart rollout when evaluating --compare-engine alone",
        "  --tolerance <num>             Numeric pass tolerance (default: 0)",
        "  --emit-ghost-ksvx <out.ksvx>  Export multi-car ghost .ksvx (compact KXB1 binary by default)",
        "  --ksvx-json                   Write --emit-ghost-ksvx as UTF-8 JSON instead of KXB1 binary",
        "  --binary                      Explicitly request KXB1 binary for --emit-ghost-ksvx (default)",
        "  --out <report.json>           Write structured JSON comparison report",
        "  --json                        Print machine-readable JSON output",
      ].join("\n")
    );
    process.exit(opts.help ? 0 : 1);
  }

  if (opts.suite) {
    const suiteRes = await compareKsvxSuite({
      suitePath: opts.suite,
      runRekart: !opts.noRekart,
      compareEnginePath: opts.compareEngine || null,
      byoaPackDir: opts.byoaPack || null,
      tolerance: opts.tolerance,
      outReportPath: opts.out || null,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(suiteRes, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatKsvxSuiteSummary(suiteRes)}\n`);
    }
    if (!suiteRes.ok) process.exit(1);
    return;
  }

  const refRaw = fs.readFileSync(path.resolve(opts.ref));
  const candRaw = opts.candidate ? fs.readFileSync(path.resolve(opts.candidate)) : null;
  const result = await compareKsvx({
    referenceDoc: refRaw,
    candidateDoc: candRaw,
    referenceCarIndex: opts.refCar,
    candidateCarIndex: opts.candidateCar,
    runRekart: !opts.noRekart,
    compareEnginePath: opts.compareEngine || null,
    byoaPackDir: opts.byoaPack || null,
    tolerance: opts.tolerance,
    emitGhostKsvxPath: opts.emitGhostKsvx || null,
    emitBinary: opts.binary,
    outReportPath: opts.out || null,
  });

  if (opts.json) {
    const { ghostKsvxDoc: _omit, ...summary } = result;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatKsvxComparisonSummary(result)}\n`);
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
