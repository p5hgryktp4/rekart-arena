/*
 * ReKart Arena — KartSim Secondary Physics Engine Adapter (Option A: BYOE Thin Adapter).
 *
 * Compliance & architectural boundary:
 *   - Ships ZERO upstream KartSim source files in the public repository.
 *   - Translates unified ReKart Arena BYOA assets (Z-up track geometry + kart spec JSON)
 *     into KartSim's Y-up `StaticTrackSurface` / `RouteSection` / `VehicleSpec` inputs.
 *   - Dynamically binds a user- or judge-provided external headless KartSim engine module
 *     (`kartsimModule` or `--kartsim-path <file>`) and converts Y-up outputs back into
 *     canonical Z-up `PublicFrameState` stamped with `engineId: "kartsim"`.
 */

import {
  ARENA_CONTROL_BITS,
  ARENA_ENGINE_CONTRACT_VERSION,
  ARENA_ENGINE_IDS,
  ARENA_STEP_DT_MS,
  buildReadOnlyVehicleSpec,
  normalizePublicFrameState,
  wxyzToXyzw,
  xyzwToWxyz,
  yUpToZUpQuat,
  yUpToZUpVec3,
  zUpToYUpQuat,
  zUpToYUpVec3,
} from "./arena-engine-adapter.js";

const DEG_TO_RAD = Math.PI / 180;

/**
 * Decode the unified 7-bit Arena control mask into KartSim input booleans.
 */
export function decodeArenaInputMaskToKartSim(mask7Bit) {
  const m = (Number(mask7Bit) | 0) & ARENA_CONTROL_BITS.MASK;
  const left = Boolean(m & ARENA_CONTROL_BITS.LEFT);
  const right = Boolean(m & ARENA_CONTROL_BITS.RIGHT);
  return {
    up: Boolean(m & ARENA_CONTROL_BITS.UP),
    down: Boolean(m & ARENA_CONTROL_BITS.DOWN),
    left,
    right,
    steer: (left ? 1 : 0) - (right ? 1 : 0),
    drift: Boolean(m & ARENA_CONTROL_BITS.SHIFT),
    item: Boolean(m & ARENA_CONTROL_BITS.CTRL),
    exceed: Boolean(m & ARENA_CONTROL_BITS.EXCEED_X),
  };
}

/**
 * Translate a unified BYOA kart specification (`karts/<id>.json` or `demo_kart.json`)
 * into KartSim's `VehicleSpec` shape without copying any commercial defaults.
 */
export function translateByoaKartToKartSim(byoaKart) {
  if (!byoaKart || typeof byoaKart !== "object") {
    throw new Error("translateByoaKartToKartSim requires a BYOA kart spec object");
  }
  const core = byoaKart.core && typeof byoaKart.core === "object" ? byoaKart.core : {};
  const rt = byoaKart.runtime && typeof byoaKart.runtime === "object" ? byoaKart.runtime : {};

  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

  return {
    id: String(byoaKart.id || byoaKart.name || "unknown"),
    name: String(byoaKart.name || byoaKart.id || "unknown"),
    mass: num(core.mass, 100),
    airFriction: num(core.air, 3),
    dragFactor: num(core.drag, 0.67),
    forwardAccelForce: num(core.forward, 2300),
    backwardAccelForce: num(core.backward, 1800),
    gripBrakeForce: num(core.grip, 2050),
    slipBrakeForce: num(core.slip, 1400),
    maxSteerDeg: num(core.maxSteer, 10),
    maxSteerRad: num(core.maxSteer, 10) * DEG_TO_RAD,
    steerConstraint: num(core.steerConstraint, 24.6),
    frontGripFactor: num(core.frontGrip, 5),
    rearGripFactor: num(core.rearGrip, 5),
    driftTriggerFactor: num(core.driftTrigger, 0.2),
    driftTriggerTime: num(core.driftTriggerTime, 0.2),
    driftSlipFactor: num(core.driftSlip, 0.2),
    driftEscapeForce: num(core.driftEscape, 4400),
    cornerDrawFactor: num(core.cornerDraw, 0.25),
    driftLeanFactor: num(core.driftLean, 0.06),
    steerLeanFactor: num(core.steerLean, 0.01),
    driftMaxGauge: num(rt.driftMaxGauge, 3750),
    normalBoosterTimeMs: num(rt.normalBoosterTimeMs, 2950),
    teamBoosterTimeMs: num(rt.teamBoosterTimeMs, 4300),
    startBoosterTimeMs: num(rt.startBoosterTimeMs, 1500),
    boostAccelFactor: num(rt.boostAccelFactor, 1.49),
    transAccelFactor: num(rt.transAccelFactor, 1.85),
    driftBoostMulAccelFactor: num(rt.driftBoostMul, 1.4),
    driftBoostTickMs: num(rt.driftBoostTickMs, 500),
    dualMulAccelFactor: num(rt.dualMul, 1.07),
    /* Legacy-client `draftMulAccelFactor` default 1.0f (race-mechanics spec §1.1). */
    draftAccelerationScale: num(rt.draftMul, 1.0),
    startAccelFactor: num(rt.startMul, 1.0),
    instAccelFactor: num(rt.instMul, 1.13),
    autoChargeLowSpeed: num(rt.autoChargeLowSpeed, 44.444444),
    transformTimeMs: num(rt.transformTimeMs, 0),
    useTransformBooster: Boolean(rt.useTransformBooster),
    speedSlotCapacity: num(byoaKart.speedSlotCapacity, 2),
  };
}

/**
 * Translate a unified BYOA track payload (Z-up collision triangles, start pose, and
 * route/gate polylines) into KartSim's Y-up world representation.
 */
export function translateByoaTrackToKartSim(byoaTrack) {
  if (!byoaTrack || typeof byoaTrack !== "object") {
    throw new Error("translateByoaTrackToKartSim requires a BYOA track object");
  }

  // Convert flat Float32/number vertex list `[x0,y0,z0, ...]` from Z-up to Y-up.
  const srcVerts = byoaTrack.vertices || [];
  const vertCount = Math.floor(srcVerts.length / 3);
  const verticesYUp = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount; i += 1) {
    const base = i * 3;
    const mapped = zUpToYUpVec3([srcVerts[base], srcVerts[base + 1], srcVerts[base + 2]]);
    verticesYUp[base] = mapped[0];
    verticesYUp[base + 1] = mapped[1];
    verticesYUp[base + 2] = mapped[2];
  }

  const indices = byoaTrack.indices ? Uint32Array.from(byoaTrack.indices) : new Uint32Array(0);
  const surfaceTags = Array.isArray(byoaTrack.surfaceTags) ? [...byoaTrack.surfaceTags] : [];

  const routeSections = (Array.isArray(byoaTrack.routeSections) ? byoaTrack.routeSections : []).map(
    (sec, idx) => ({
      id: sec.id != null ? sec.id : idx,
      pointsYUp: (Array.isArray(sec.points) ? sec.points : []).map((pt) => zUpToYUpVec3(pt)),
      next: Array.isArray(sec.next) ? [...sec.next] : [],
      prev: Array.isArray(sec.prev) ? [...sec.prev] : [],
      surfaceTag: sec.surfaceTag || "",
    })
  );

  const sp = byoaTrack.startPose || {};
  const startPoseYUp = {
    position: zUpToYUpVec3(sp.position || [0, 0, 0]),
    orientation: zUpToYUpQuat(sp.orientation || [1, 0, 0, 0]),
    forward: zUpToYUpVec3(sp.forward || [0, 1, 0]),
    up: zUpToYUpVec3(sp.up || [0, 0, 1]),
  };

  return {
    id: String(byoaTrack.id || "unknown"),
    coordSystem: "y-up",
    gravityYUp: [0, -58.8, 0],
    cellSizeMeters: 4,
    verticesYUp,
    indices,
    surfaceTags,
    routeSections,
    startPoseYUp,
    laps: Number(byoaTrack.laps) > 0 ? Number(byoaTrack.laps) : 3,
  };
}

/**
 * Dynamically load a user-supplied external headless KartSim ESM entry (Option A BYOE).
 * Fails closed with a clear message when no path is supplied.
 */
export async function resolveExternalKartSimModule(kartsimPath) {
  const clean = String(kartsimPath || "").trim();
  if (!clean) {
    throw new Error(
      'KartSim secondary engine uses Option A BYOE: pass `{ kartsimPath: "/path/to/headless-kartsim.mjs" }` or `{ kartsimModule }`.'
    );
  }
  const hasScheme = /^[a-zA-Z]+:\/\//.test(clean);
  let specifier = clean;
  if (!hasScheme && typeof process !== "undefined" && process.versions && process.versions.node) {
    const pathMod = process.getBuiltinModule ? process.getBuiltinModule("node:path") : null;
    const urlMod = process.getBuiltinModule ? process.getBuiltinModule("node:url") : null;
    if (pathMod && urlMod) {
      specifier = urlMod.pathToFileURL(pathMod.resolve(clean)).href;
    }
  }
  return import(specifier);
}

function mapKartSimStateToZUp(ksState, { engineSha256, stepDtMs, quatOrder = "wxyz" }) {
  const s = ksState && typeof ksState === "object" ? ksState : {};
  const rawQuat = Array.isArray(s.orientation) && s.orientation.length >= 4
    ? (quatOrder === "xyzw" ? xyzwToWxyz(s.orientation) : s.orientation)
    : null;
  return normalizePublicFrameState(
    {
      stepDtMs,
      timeMs: s.timeMs,
      position: s.position ? yUpToZUpVec3(s.position) : [0, 0, 0],
      orientation: rawQuat ? yUpToZUpQuat(rawQuat) : [1, 0, 0, 0],
      velocity: s.velocity ? yUpToZUpVec3(s.velocity) : [0, 0, 0],
      angularVelocity: s.angularVelocity ? yUpToZUpVec3(s.angularVelocity) : [0, 0, 0],
      forward: s.forward ? yUpToZUpVec3(s.forward) : [0, 1, 0],
      right: s.right ? yUpToZUpVec3(s.right) : [1, 0, 0],
      up: s.up ? yUpToZUpVec3(s.up) : [0, 0, 1],
      forwardSpeed: s.forwardSpeed,
      lateralSpeed: s.lateralSpeed,
      speedKmh: s.speedKmh,
      grounded: s.grounded,
      drifting: s.drifting,
      driftGauge: s.driftGauge,
      nitroSlots: s.nitroSlots,
      boostActive: s.boostActive,
      miniBoostReady: s.miniBoostReady,
      exceedGauge: s.exceedGauge,
      exceedActive: s.exceedActive,
      lap: s.lap,
      lapProgress: s.lapProgress,
      finished: s.finished,
    },
    { engineId: ARENA_ENGINE_IDS.SECONDARY, engineSha256 }
  );
}

/**
 * Create a KartSim secondary engine adapter conforming to `ArenaEngineAdapter`.
 *
 * External `kartsimModule` contract (minimal headless surface):
 *   createSession(opts) -> {
 *     loadTrack(kartSimTrack),
 *     loadKart(kartSimSpec),
 *     reset(startPoseYUp),
 *     step(dtMs, kartSimControls) -> kartSimStateYUp,
 *     snapshot?() -> kartSimStateYUp,
 *     queryRaysBatch?(originsYUp, dirsYUp, maxDist) -> hits,
 *     queryHeightfieldBatch?(pointsYUp) -> heights,
 *     queryCourseNearest?(pointYUp) -> nearest,
 *     dispose?()
 *   }
 */
export async function createKartSimEngineAdapter(options = {}) {
  const mod =
    options.kartsimModule ||
    (typeof options.loadExternalModule === "function"
      ? await options.loadExternalModule(options.kartsimPath)
      : await resolveExternalKartSimModule(options.kartsimPath));

  if (!mod || typeof mod.createSession !== "function") {
    throw new Error(
      "External KartSim headless module must export `createSession(options)`"
    );
  }

  const engineSha256 = String(options.engineSha256 || mod.engineSha256 || "");
  const quatOrder = options.quatOrder || mod.quatOrder || "wxyz";
  let session = null;
  let translatedTrack = null;
  let translatedKart = null;
  let lastFrame = null;
  let resolvedVehicleSpec = null;

  return {
    contractVersion: ARENA_ENGINE_CONTRACT_VERSION,
    engineId: ARENA_ENGINE_IDS.SECONDARY,
    engineSha256,
    get vehicleSpec() {
      return resolvedVehicleSpec;
    },

    async init(initOpts = {}) {
      session = await mod.createSession({
        stepDtMs: ARENA_STEP_DT_MS,
        ...initOpts,
      });
      return { ok: true, engineId: ARENA_ENGINE_IDS.SECONDARY, engineSha256 };
    },

    async loadTrack(byoaTrack) {
      if (!session) throw new Error("KartSim adapter not initialized; call init() first");
      translatedTrack = translateByoaTrackToKartSim(byoaTrack);
      await session.loadTrack(translatedTrack);
      return translatedTrack;
    },

    async loadKart(byoaKart) {
      if (!session) throw new Error("KartSim adapter not initialized; call init() first");
      translatedKart = translateByoaKartToKartSim(byoaKart);
      await session.loadKart(translatedKart);
      resolvedVehicleSpec = buildReadOnlyVehicleSpec(
        (byoaKart && byoaKart.id) || "demo_kart",
        byoaKart,
        null
      );
      return translatedKart;
    },

    reset(startPoseZUp) {
      if (!session) throw new Error("KartSim adapter not initialized; call init() first");
      const sp = startPoseZUp || {};
      const qYUpWxyz = zUpToYUpQuat(sp.orientation || [1, 0, 0, 0]);
      const poseYUp = {
        position: zUpToYUpVec3(sp.position || [0, 0, 0]),
        orientation: quatOrder === "xyzw" ? wxyzToXyzw(qYUpWxyz) : qYUpWxyz,
      };
      const raw = session.reset(poseYUp);
      lastFrame = mapKartSimStateToZUp(raw, { engineSha256, stepDtMs: ARENA_STEP_DT_MS, quatOrder });
      return lastFrame;
    },

    step(dtMs = ARENA_STEP_DT_MS, inputMask7Bit = 0) {
      if (!session) throw new Error("KartSim adapter not initialized; call init() first");
      const stepDt = Number(dtMs) > 0 ? Number(dtMs) : ARENA_STEP_DT_MS;
      const controls = decodeArenaInputMaskToKartSim(inputMask7Bit);
      const raw = session.step(stepDt, controls);
      lastFrame = mapKartSimStateToZUp(raw, { engineSha256, stepDtMs: stepDt, quatOrder });
      return lastFrame;
    },

    snapshot() {
      if (!session) return lastFrame;
      const raw = typeof session.snapshot === "function" ? session.snapshot() : null;
      if (!raw) return lastFrame;
      lastFrame = mapKartSimStateToZUp(raw, { engineSha256, stepDtMs: ARENA_STEP_DT_MS, quatOrder });
      return lastFrame;
    },

    // Arena v2 read-only geometry query primitives (bridged Z-up <-> Y-up)
    queryRaysBatch(originsZUp, dirsZUp, maxDist) {
      if (!session || typeof session.queryRaysBatch !== "function") {
        throw new Error("External KartSim session does not implement queryRaysBatch");
      }
      const oY = originsZUp.map(zUpToYUpVec3);
      const dY = dirsZUp.map(zUpToYUpVec3);
      return session.queryRaysBatch(oY, dY, maxDist);
    },

    queryHeightfieldBatch(pointsZUp) {
      if (!session || typeof session.queryHeightfieldBatch !== "function") {
        throw new Error("External KartSim session does not implement queryHeightfieldBatch");
      }
      return session.queryHeightfieldBatch(pointsZUp.map(zUpToYUpVec3));
    },

    queryCourseNearest(pointZUp) {
      if (!session || typeof session.queryCourseNearest !== "function") {
        throw new Error("External KartSim session does not implement queryCourseNearest");
      }
      const res = session.queryCourseNearest(zUpToYUpVec3(pointZUp));
      if (res && Array.isArray(res.point)) {
        return { ...res, point: yUpToZUpVec3(res.point) };
      }
      return res;
    },

    getStaticGeometry() {
      return translatedTrack;
    },

    dispose() {
      if (session && typeof session.dispose === "function") {
        session.dispose();
      }
      session = null;
      translatedTrack = null;
      translatedKart = null;
      lastFrame = null;
      resolvedVehicleSpec = null;
    },
  };
}
