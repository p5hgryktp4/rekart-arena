#!/usr/bin/env node
"use strict";

/*
 * Unit & live-WASM integration tests for ReKart Arena unified engine adapter &
 * KartSim Option A BYOE secondary adapter (`D-REKART-ARENA-V2` + `D-REKART-ARENA-KARTSIM-ENGINE`):
 *   1. Z-up <-> Y-up right-handed vector & canonical `[w, x, y, z]` quaternion transforms
 *   2. Unified BYOA track & kart spec translation (`demo-pack/karts/demo_kart.json`)
 *   3. 7-bit control mask decoding for both `rekart_phys` (native LEFT=+1, RIGHT=-1) and `kartsim`
 *   4. Option A BYOE fail-closed guard + dynamic external ESM module loading
 *   5. Full KartSim adapter lifecycle (`wxyz` & `xyzw` quatOrder) & Z-up PublicFrameState emission
 *   6. Strict leaderboard separation (`rekart_phys` vs `kartsim`)
 *   7. Live `rekart_phys.wasm` + `demo_kart.json` primary engine lifecycle, stepping & geometry queries
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { pathToFileURL } = require("node:url");

const WEBCLIENT = path.resolve(__dirname, "..", "..");
const DEMO_KART_PATH = path.join(WEBCLIENT, "public", "assets", "demo-pack", "karts", "demo_kart.json");
const WASM_PATH = path.join(WEBCLIENT, "public", "assets", "rekart_phys.wasm");

function near(a, b, eps = 1e-6, label = "") {
  assert.ok(Math.abs(a - b) <= eps, `${label}: expected ${a} ~= ${b} (eps=${eps})`);
}

function nearVec(a, b, eps = 1e-6, label = "") {
  assert.strictEqual(a.length, b.length, `${label}: length`);
  for (let i = 0; i < a.length; i += 1) {
    near(a[i], b[i], eps, `${label}[${i}]`);
  }
}

function wrapKtkz(raw) {
  const compressed = zlib.deflateRawSync(raw);
  const container = Buffer.alloc(8 + compressed.length);
  container.write("KTKZ", 0, "ascii");
  container.writeUInt32LE(raw.length, 4);
  compressed.copy(container, 8);
  return new Uint8Array(container);
}

function buildSyntheticFloorTrack(trackCodec, { minX = 0, maxX = 200, minY = 0, maxY = 400 } = {}) {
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
  raw.write("arena_floor", offset + 96, 96, "ascii");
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
  assert.strictEqual(offset, raw.length, "synthetic KTRK byte length");
  const entry = {
    id: "arena_floor",
    ktkz: "tracks/arena_floor.ktkz",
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
  const sidecar = trackCodec.buildTrackSidecar({
    trackId: entry.id,
    entry,
    properties: null,
    meshProperties: [],
    railBlob: null,
    playable: true,
    isDefault: true,
  }).bytes;
  return { ktkzBytes: wrapKtkz(raw), sidecarBytes: sidecar };
}

async function main() {
  const arenaMod = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "arena-engine-adapter.js")).href
  );
  const ksMod = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "kartsim-adapter.js")).href
  );
  const trackCodec = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "rekart-phys-track.js")).href
  );

  // 1. Z-up <-> Y-up coordinate & canonical [w, x, y, z] quaternion bijection
  const zUpGrav = [0, 0, -58.8];
  const yUpGrav = arenaMod.zUpToYUpVec3(zUpGrav);
  nearVec(yUpGrav, [0, -58.8, 0], 1e-6, "gravity Z-up -> Y-up");
  nearVec(arenaMod.yUpToZUpVec3(yUpGrav), zUpGrav, 1e-6, "gravity round-trip");

  const sampleV = [12.5, -7.25, 3.75];
  nearVec(arenaMod.yUpToZUpVec3(arenaMod.zUpToYUpVec3(sampleV)), sampleV, 1e-6, "vec3 round-trip");

  // Identity [w, x, y, z] = [1, 0, 0, 0] must stay identity under conjugation
  nearVec(arenaMod.zUpToYUpQuat([1, 0, 0, 0]), [1, 0, 0, 0], 1e-6, "identity Z->Y");
  nearVec(arenaMod.yUpToZUpQuat([1, 0, 0, 0]), [1, 0, 0, 0], 1e-6, "identity Y->Z");

  // +90 deg yaw about +Z in Z-up ([cos45, 0, 0, sin45]) must map to +90 deg yaw about +Y in Y-up ([cos45, 0, sin45, 0])
  const yawZ90 = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
  const yawY90 = arenaMod.zUpToYUpQuat(yawZ90);
  nearVec(yawY90, [Math.SQRT1_2, 0, Math.SQRT1_2, 0], 1e-6, "yawZ90 -> yawY90 [w,x,y,z]");
  nearVec(arenaMod.yUpToZUpQuat(yawY90), yawZ90, 1e-6, "yawY90 -> yawZ90 round-trip");

  // General [w, x, y, z] round-trip (up to q == -q sign equivalence) + xyzw conversion
  const rawQ = [0.743303437, 0.15, -0.35, 0.55];
  const roundQ = arenaMod.yUpToZUpQuat(arenaMod.zUpToYUpQuat(rawQ));
  const dotQ = rawQ[0] * roundQ[0] + rawQ[1] * roundQ[1] + rawQ[2] * roundQ[2] + rawQ[3] * roundQ[3];
  near(Math.abs(dotQ), 1.0, 1e-6, "quat round-trip |dot|");
  nearVec(arenaMod.xyzwToWxyz(arenaMod.wxyzToXyzw(rawQ)), rawQ, 1e-6, "wxyz<->xyzw round-trip");

  // 2. Unified BYOA kart & track translation
  const demoKart = JSON.parse(fs.readFileSync(DEMO_KART_PATH, "utf8"));
  const ksKart = ksMod.translateByoaKartToKartSim({ id: "demo_kart", ...demoKart });
  assert.strictEqual(ksKart.id, "demo_kart");
  assert.strictEqual(ksKart.mass, 100);
  near(ksKart.maxSteerRad, (10 * Math.PI) / 180, 1e-6, "maxSteerRad");
  assert.strictEqual(ksKart.boostAccelFactor, demoKart.runtime.boostAccelFactor);
  assert.strictEqual(ksKart.instAccelFactor, demoKart.runtime.instMul);

  const byoaTrack = {
    id: "demo_oval",
    laps: 2,
    vertices: [0, 0, 10, 20, 0, 10, 20, 30, 10],
    indices: [0, 1, 2],
    surfaceTags: ["normal"],
    routeSections: [
      { id: 0, points: [[0, 0, 10], [0, 30, 10]], next: [1], prev: [1], surfaceTag: "normal" },
    ],
    startPose: { position: [0, 5, 10], orientation: [1, 0, 0, 0], forward: [0, 1, 0], up: [0, 0, 1] },
  };
  const ksTrack = ksMod.translateByoaTrackToKartSim(byoaTrack);
  assert.strictEqual(ksTrack.coordSystem, "y-up");
  nearVec(ksTrack.gravityYUp, [0, -58.8, 0], 1e-6, "track gravityYUp");
  nearVec(Array.from(ksTrack.verticesYUp.subarray(0, 3)), [0, 10, 0], 1e-6, "v0 Y-up");
  nearVec(Array.from(ksTrack.verticesYUp.subarray(6, 9)), [20, 10, -30], 1e-6, "v2 Y-up");
  nearVec(ksTrack.startPoseYUp.position, [0, 10, -5], 1e-6, "startPoseYUp.position");
  nearVec(ksTrack.startPoseYUp.orientation, [1, 0, 0, 0], 1e-6, "startPoseYUp.orientation");
  nearVec(ksTrack.startPoseYUp.up, [0, 1, 0], 1e-6, "startPoseYUp.up");

  // 3. 7-bit control mask decoding (primary rekart_phys & secondary kartsim)
  const bits = arenaMod.ARENA_CONTROL_BITS;
  const rpLeft = arenaMod.decodeArenaInputMaskToRekartPhys(
    bits.UP | bits.LEFT | bits.SHIFT | bits.CTRL | bits.EXCEED_X
  );
  assert.deepStrictEqual(rpLeft, {
    throttle: true,
    reverse: false,
    steer: 1,
    leftDown: true,
    rightDown: false,
    drift: true,
    boost: true,
    exceed: true,
    finished: false,
  });
  assert.strictEqual(arenaMod.decodeArenaInputMaskToRekartPhys(bits.RIGHT).steer, -1);

  const fullCtrl = ksMod.decodeArenaInputMaskToKartSim(
    bits.UP | bits.LEFT | bits.SHIFT | bits.CTRL | bits.EXCEED_X
  );
  assert.deepStrictEqual(fullCtrl, {
    up: true,
    down: false,
    left: true,
    right: false,
    steer: 1,
    drift: true,
    item: true,
    exceed: true,
  });

  // 4. Option A BYOE fail-closed when no external KartSim module/path is provided
  await assert.rejects(
    () => arenaMod.createArenaEngine({ engineId: arenaMod.ARENA_ENGINE_IDS.SECONDARY }),
    /Option A BYOE/
  );
  await assert.rejects(
    () => arenaMod.createArenaEngine({ engineId: "unknown_engine" }),
    /Unsupported Arena engineId/
  );

  // 5. External BYOE ESM module loading + full adapter lifecycle (including xyzw external quatOrder)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-ks-byoe-"));
  try {
    const mockPath = path.join(tmpDir, "mock-kartsim-headless.mjs");
    fs.writeFileSync(
      mockPath,
      `
export const engineSha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const quatOrder = "xyzw";
export async function createSession() {
  let track = null;
  let kart = null;
  let pos = [0, 0, 0];
  let timeMs = 0;
  return {
    loadTrack(t) { track = t; },
    loadKart(k) { kart = k; },
    reset(pose) {
      pos = [...pose.position];
      timeMs = 0;
      return { timeMs, position: pos, orientation: pose.orientation, velocity: [0, 0, 0], grounded: true };
    },
    step(dtMs, controls) {
      timeMs += dtMs;
      // Move along Y-up -Z (which corresponds to Z-up +Y forward) when throttle pressed
      const dz = controls.up ? -1.5 : 0;
      pos = [pos[0], pos[1], pos[2] + dz];
      return {
        timeMs,
        position: pos,
        orientation: [0, 0, 0, 1],
        velocity: [0, 0, dz / (dtMs / 1000)],
        forwardSpeed: controls.up ? 46.875 : 0,
        speedKmh: controls.up ? 168.75 : 0,
        grounded: true,
        drifting: controls.drift,
        exceedActive: controls.exceed,
        miniBoostReady: false,
        lap: track ? 1 : 0,
      };
    },
    queryCourseNearest(ptYUp) {
      return { point: [ptYUp[0], ptYUp[1], ptYUp[2]], distance: 0 };
    },
    dispose() { track = null; kart = null; },
  };
}
`,
      "utf8"
    );

    const engine = await arenaMod.createArenaEngine({
      engineId: arenaMod.ARENA_ENGINE_IDS.SECONDARY,
      kartsimPath: mockPath,
    });
    await engine.init();
    await engine.loadTrack(byoaTrack);
    await engine.loadKart({ id: "demo_kart", ...demoKart });
    assert.ok(engine.vehicleSpec && Object.isFrozen(engine.vehicleSpec), "kartsim engine.vehicleSpec must be frozen");
    assert.strictEqual(engine.vehicleSpec.kartId, "demo_kart");
    assert.strictEqual(engine.vehicleSpec.speedSlotCapacity, 2);
    assert.strictEqual(Object.isFrozen(engine.vehicleSpec.capabilities), true);
    assert.strictEqual(engine.vehicleSpec.capabilities.exceedEnabled, true);

    const f0 = engine.reset({ position: [0, 5, 10], orientation: [1, 0, 0, 0] });
    assert.strictEqual(f0.engineId, "kartsim");
    assert.strictEqual(f0.schema, arenaMod.ARENA_PUBLIC_FRAME_SCHEMA);
    nearVec(f0.position, [0, 5, 10], 1e-6, "reset Z-up position round-trip");
    nearVec(f0.orientation, [1, 0, 0, 0], 1e-6, "reset canonical [w,x,y,z] identity");

    const f1 = engine.step(32, bits.UP | bits.SHIFT | bits.EXCEED_X);
    assert.strictEqual(f1.engineId, "kartsim");
    assert.strictEqual(f1.timeMs, 32);
    assert.strictEqual(f1.drifting, true);
    assert.strictEqual(f1.exceedActive, true);
    nearVec(f1.orientation, [1, 0, 0, 0], 1e-6, "step xyzw->wxyz canonical identity");
    // Moving -1.5 in Y-up Z maps to +1.5 in Z-up Y
    nearVec(f1.position, [0, 6.5, 10], 1e-6, "step Z-up position mapped from Y-up");

    const nearest = engine.queryCourseNearest([1, 2, 3]);
    nearVec(nearest.point, [1, 2, 3], 1e-6, "queryCourseNearest Z-up round-trip");
    engine.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Strict leaderboard separation (`rekart_phys` vs `kartsim`)
  assert.strictEqual(
    arenaMod.assertSameEngineLeaderboard({ engineId: "kartsim" }, { engineId: "kartsim" }),
    "kartsim"
  );
  assert.throws(
    () => arenaMod.assertSameEngineLeaderboard({ engineId: "rekart_phys" }, { engineId: "kartsim" }),
    /Cross-engine leaderboard comparison forbidden/
  );
  assert.strictEqual(
    arenaMod.resolveArenaLeaderboardId("rekart_phys", "single_track_highway"),
    "rekart_phys:single_track_highway"
  );
  assert.strictEqual(
    arenaMod.resolveArenaLeaderboardId("kartsim", "single_track_highway"),
    "kartsim:single_track_highway"
  );

  // 7. Live primary `rekart_phys.wasm` + `demo_kart.json` + synthetic floor integration
  assert.ok(fs.existsSync(WASM_PATH), `missing prebuilt WASM at ${WASM_PATH}`);
  const wasmBytes = fs.readFileSync(WASM_PATH);
  const wasmSha = crypto.createHash("sha256").update(wasmBytes).digest("hex");
  const floor = buildSyntheticFloorTrack(trackCodec);
  // Raw asset vertices [0..200, 0..400] map to centered world coordinates [-100..+100, -200..+200]
  const startPose = {
    position: [0, 100, 0.25],
    orientation: [1, 0, 0, 0],
    velocity: [0, 0, 0],
    right: [1, 0, 0],
    up: [0, 0, 1],
    forward: [0, -1, 0],
    bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  };

  const primary = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    staticGeometry: {
      id: "arena_floor",
      routeSections: [
        { id: 0, points: [[0, 150, 0], [0, -150, 0]], next: [], prev: [], surfaceTag: "normal" },
      ],
    },
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "arena_floor",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { laps: 3 },
    },
  });

  const initInfo = await primary.init();
  assert.strictEqual(initInfo.ok, true);
  assert.strictEqual(initInfo.engineId, "rekart_phys");
  assert.strictEqual(initInfo.engineSha256, wasmSha);

  // Route A: read-only frozen vehicleSpec exposed on primary engine
  assert.ok(primary.vehicleSpec && typeof primary.vehicleSpec === "object", "primary.vehicleSpec must be populated");
  assert.strictEqual(Object.isFrozen(primary.vehicleSpec), true, "vehicleSpec must be frozen");
  assert.strictEqual(Object.isFrozen(primary.vehicleSpec.geometry), true, "vehicleSpec.geometry must be frozen");
  assert.strictEqual(primary.vehicleSpec.kartId, "demo_kart");
  assert.strictEqual(primary.vehicleSpec.speedSlotCapacity, 2);
  assert.ok(
    primary.vehicleSpec.engineGrade === null || Number.isInteger(primary.vehicleSpec.engineGrade),
    "vehicleSpec.engineGrade must be null or integer"
  );
  assert.ok(
    primary.vehicleSpec.itemId === null || Number.isInteger(primary.vehicleSpec.itemId),
    "vehicleSpec.itemId must be null or integer"
  );
  assert.strictEqual(Object.isFrozen(primary.vehicleSpec.capabilities), true, "vehicleSpec.capabilities must be frozen");
  assert.strictEqual(primary.vehicleSpec.capabilities.dualEligible, true);
  assert.strictEqual(primary.vehicleSpec.capabilities.dualBoostAuto, true);
  assert.strictEqual(primary.vehicleSpec.capabilities.chargerEligible, false);
  assert.strictEqual(primary.vehicleSpec.capabilities.exceedEnabled, true);
  assert.strictEqual(primary.vehicleSpec.capabilities.useTransformBooster, true);
  assert.strictEqual(primary.vehicleSpec.capabilities.motorcycle, false);
  near(primary.vehicleSpec.geometry.halfWidth, 0.754264, 1e-5, "vehicleSpec halfWidth");
  near(primary.vehicleSpec.geometry.halfLength, 1.095991, 1e-5, "vehicleSpec halfLength");
  near(primary.vehicleSpec.geometry.halfHeight, 0.7, 1e-5, "vehicleSpec halfHeight (0.7 * f220)");
  nearVec(primary.vehicleSpec.halfExtents, [0.754264, 1.095991, 0.7], 1e-5, "vehicleSpec halfExtents");
  assert.strictEqual(Object.isFrozen(primary.vehicleSpec.halfExtents), true, "vehicleSpec.halfExtents must be frozen");
  assert.throws(() => {
    primary.vehicleSpec.geometry.halfWidth = 99;
  }, TypeError, "mutating frozen vehicleSpec must throw");
  assert.throws(() => {
    primary.vehicleSpec.capabilities.dualBoostAuto = false;
  }, TypeError, "mutating frozen vehicleSpec.capabilities must throw");

  // Authoritative vehicleSpec fields for 3-slot XUN kart & sentinel itemId overrides
  const xunSpec = arenaMod.buildReadOnlyVehicleSpec(
    "xun_sentinel_test",
    {
      paramStatus: "oracle",
      speedSlotCapacity: 3,
      engineGrade: 9,
      itemId: 1097,
      core: demoKart.core,
      runtime: { ...demoKart.runtime, dualBoosterSetAutoOption: true, motorcycleType: 1 },
      geometry: { halfWidth: 1.25, halfLength: 1.15 },
    },
    null
  );
  assert.strictEqual(xunSpec.speedSlotCapacity, 3);
  assert.strictEqual(xunSpec.engineGrade, 9);
  assert.strictEqual(xunSpec.itemId, 1097);
  near(xunSpec.geometry.halfWidth, 0.98, 1e-6, "halfWidth clamped to 0.98m");
  near(xunSpec.geometry.halfHeight, 0.7, 1e-6, "default halfHeight 0.7m");
  assert.strictEqual(xunSpec.capabilities.dualEligible, true);
  assert.strictEqual(xunSpec.capabilities.dualBoostAuto, false, "itemId=1097 forces manual dual boost");
  assert.strictEqual(xunSpec.capabilities.chargerEligible, true, "engineGrade=9 enables charger");
  assert.strictEqual(xunSpec.capabilities.motorcycle, true);

  const primaryOverride = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart_xun",
        paramStatus: "oracle",
        speedSlotCapacity: 3,
        engineGrade: 9,
        itemId: 1097,
        core: demoKart.core,
        runtime: { ...demoKart.runtime, dualBoosterSetAutoOption: true },
        geometry: { halfWidth: 0.8, halfLength: 1.1 },
      },
      track: {
        id: "arena_floor",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 0.8 },
      ground: { enabled: true },
      race: { laps: 3 },
    },
  });
  await primaryOverride.init();
  assert.strictEqual(primaryOverride.vehicleSpec.speedSlotCapacity, 3);
  assert.strictEqual(primaryOverride.vehicleSpec.engineGrade, 9);
  assert.strictEqual(primaryOverride.vehicleSpec.itemId, 1097);
  assert.strictEqual(primaryOverride.vehicleSpec.capabilities.dualEligible, true);
  assert.strictEqual(primaryOverride.vehicleSpec.capabilities.dualBoostAuto, false);
  assert.strictEqual(primaryOverride.vehicleSpec.capabilities.chargerEligible, true);
  near(primaryOverride.vehicleSpec.geometry.halfHeight, 0.56, 1e-5, "halfHeight matches 0.7 * f220");
  // Adapter-owned caller contract: kart speedSlotCapacity applied on init AND re-applied after reset.
  assert.strictEqual(
    primaryOverride.backend._itemInventoryMax(),
    3,
    "adapter init must apply kart speedSlotCapacity to core"
  );
  primaryOverride.reset({ immediateRelease: true });
  assert.strictEqual(
    primaryOverride.backend._itemInventoryMax(),
    3,
    "adapter reset must re-apply kart speedSlotCapacity after core reset"
  );
  primaryOverride.dispose();

  const p0 = primary.reset({ immediateRelease: true });
  assert.strictEqual(p0.engineId, "rekart_phys");
  assert.strictEqual(p0.schema, arenaMod.ARENA_PUBLIC_FRAME_SCHEMA);
  nearVec(p0.orientation, [1, 0, 0, 0], 1e-5, "rekart_phys reset identity [w,x,y,z]");

  // Accelerate straight for 15 frames (480 ms) with 32ms Arena step
  let cur = p0;
  for (let i = 0; i < 15; i += 1) {
    cur = primary.step(32, bits.UP);
  }
  assert.strictEqual(cur.engineId, "rekart_phys");
  assert.ok(cur.forwardSpeed > 2.0, `expected forwardSpeed > 2.0, got ${cur.forwardSpeed}`);
  assert.ok(cur.speedKmh > 7.2, `expected speedKmh > 7.2, got ${cur.speedKmh}`);
  assert.ok(cur.position[1] < 99.5, `expected -Y travel > 0.5m, got ${cur.position[1]}`);
  assert.strictEqual(cur.grounded, true);
  assert.ok(cur.orientation[0] > 0.99, `expected w ~= 1 on straight drive, got ${cur.orientation}`);

  // Steer left + drift + exceed input: facing -Y with +Z up, driver's true left is +X (`+right`)
  const beforeTurnY = cur.position[1];
  for (let i = 0; i < 10; i += 1) {
    cur = primary.step(32, bits.UP | bits.LEFT | bits.SHIFT | bits.EXCEED_X);
  }
  assert.ok(cur.position[1] < beforeTurnY, "kart kept moving forward while turning left");
  assert.ok(Math.abs(cur.angularVelocity[2]) > 0.05, `expected yaw rate while turning left, got ${cur.angularVelocity}`);
  assert.ok(cur.position[0] > 0.02, `expected left turn along +X (driver left when facing -Y), got x=${cur.position[0]}`);
  const leftTurnX = cur.position[0];
  assert.strictEqual(typeof cur.miniBoostReady, "boolean");
  assert.strictEqual(typeof cur.exceedGauge, "number");
  assert.strictEqual(typeof cur.exceedUsable, "boolean");
  assert.strictEqual(typeof cur.driftGaugeCommitted, "number");
  assert.strictEqual(typeof cur.driftGaugePending, "number");
  assert.strictEqual(typeof cur.driftSlipActive, "boolean");
  assert.strictEqual(typeof cur.nitroSlots, "number");

  // Symmetric right-turn check: reset + accelerate + turn right must move along -X (driver right)
  primary.reset({ immediateRelease: true });
  for (let i = 0; i < 15; i += 1) primary.step(32, bits.UP);
  for (let i = 0; i < 10; i += 1) {
    cur = primary.step(32, bits.UP | bits.RIGHT | bits.SHIFT | bits.EXCEED_X);
  }
  assert.ok(cur.position[0] < -0.02, `expected right turn along -X (driver right when facing -Y), got x=${cur.position[0]}`);
  near(cur.position[0], -leftTurnX, 1e-4, "left/right steer mirror symmetry");

  // Live WASM geometry query primitives
  const rayHits = primary.queryRaysBatch([[0, 50, 5], [0, 50, 5]], [[0, 0, -1], [0, 0, 1]], 50);
  assert.strictEqual(rayHits.length, 2);
  assert.strictEqual(rayHits[0].hit, true, "downward ray must hit synthetic floor");
  near(rayHits[0].distance, 5.0, 1e-4, "downward ray floor distance");
  near(rayHits[0].point[2], 0.0, 1e-4, "downward ray floor z");
  assert.strictEqual(rayHits[1].hit, false, "upward ray must miss");

  const hfHits = primary.queryHeightfieldBatch([[0, 60, 0], [1500, 1500, 0]]);
  assert.strictEqual(hfHits[0].hit, true);
  near(hfHits[0].z, 0.0, 1e-4, "heightfield floor z");
  assert.strictEqual(hfHits[1].hit, false);

  const courseNear = primary.queryCourseNearest([3.5, 42.0, 1.0]);
  nearVec(courseNear.point, [0, 42.0, 0], 1e-5, "queryCourseNearest projected point");
  near(courseNear.distance, Math.hypot(3.5, 1.0), 1e-5, "queryCourseNearest distance");

  // High-speed drift check on open synthetic floor: verifies driftSlipActive & driftGaugePending/Committed
  primary.reset({ immediateRelease: true });
  let sawDriftSlip = false;
  let sawGaugePending = false;
  let sawGaugeCommitted = false;
  for (let i = 1; i <= 110; i += 1) {
    const mask = i < 40 ? bits.UP : i < 70 ? (bits.UP | bits.RIGHT | bits.SHIFT) : bits.UP;
    const f = primary.step(32, mask);
    if (f.driftSlipActive) sawDriftSlip = true;
    if (f.driftGaugePending > 0) sawGaugePending = true;
    if (f.driftGaugeCommitted > 0) sawGaugeCommitted = true;
  }
  assert.strictEqual(sawDriftSlip, true, "expected driftSlipActive=true during high-speed drift");
  assert.strictEqual(sawGaugePending, true, "expected driftGaugePending > 0 during high-speed drift");
  assert.strictEqual(sawGaugeCommitted, true, "expected driftGaugeCommitted > 0 after exiting drift");

  // 7b. Adapter owns the frame-level gauge grant/spend before step:
  //     callers never invoke backend.grantGaugeItem() directly.
  primary.reset({ immediateRelease: true });
  const seedRes = primary.backend.seedGauge(demoKart.runtime.driftMaxGauge);
  assert.strictEqual(seedRes.ok, true, "seedGauge(full) must succeed");
  const autoGranted = primary.step(32, bits.UP);
  assert.strictEqual(autoGranted.nitroSlots, 1, "step() must auto-grant full gauge into one nitro slot");
  const autoConsumed = primary.step(32, bits.UP | bits.CTRL);
  assert.strictEqual(autoConsumed.nitroSlots, 0, "Ctrl must consume the adapter-granted nitro slot");
  assert.ok(
    autoConsumed.boostActive || autoConsumed.boostRemainingMs > 0,
    "adapter-granted nitro must activate boost when Ctrl is pressed"
  );

  primary.dispose();

  // 8. Official course-rail lap seeding (1-shot GO startLineAdvance) & dynamic obstacle wiring
  const makeGate = (y) => ({
    tangent: [0, -1, 0],
    triA: [[80, y, -5], [120, y, -5], [120, y, 15]],
    triB: [[80, y, -5], [120, y, 15], [80, y, 15]],
  });
  const syntheticGraph = {
    graphVersion: 2,
    elementCount: 3,
    startElementId: 0,
    finishElementId: 0,
    elements: [
      {
        id: 0,
        next: [1],
        prev: [2],
        finishGate: true,
        flags: { branchFork: false, hasRail: false, official: true },
        gate: makeGate(300),
        path: [[100, 300, 0], [100, 200, 0]],
      },
      {
        id: 1,
        next: [2],
        prev: [0],
        finishGate: false,
        flags: { branchFork: false, hasRail: false, official: true },
        gate: makeGate(200),
        path: [[100, 200, 0], [100, 100, 0]],
      },
      {
        id: 2,
        next: [0],
        prev: [1],
        finishGate: false,
        flags: { branchFork: false, hasRail: false, official: true },
        gate: makeGate(100),
        path: [[100, 100, 0], [100, 300, 0]],
      },
    ],
  };
  const railBlobBytes = trackCodec.buildTrackRailBlob({
    trackId: "arena_floor_rail",
    railDoc: { version: 8, tracks: {}, elementGraphs: {} },
    transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
    graph: syntheticGraph,
    graphMode: "official",
    closeLoop: true,
  });
  assert.ok(railBlobBytes && railBlobBytes.byteLength > 0, "buildTrackRailBlob must return non-empty official blob");
  const syntheticObs = {
    version: 1,
    staticMeshIndices: [],
    geometries: [
      {
        positions: [95, 250, 0, 105, 250, 0, 100, 250, 5],
        indices: [0, 1, 2],
      },
    ],
    obstacles: [
      {
        name: "test_block",
        animated: false,
        root: {
          kind: "mesh",
          name: "test_block_mesh",
          geoId: 0,
          collidable: true,
          visible: true,
          transform: { r: [0, 0, 0, 1], t: [0, 0, 0], s: [1, 1, 1] },
        },
      },
    ],
  };

  const withRailAndObs = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "arena_floor_rail",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        obsData: syntheticObs,
        transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });

  await withRailAndObs.init();
  assert.ok(withRailAndObs.obstacleRuntime, "obstacleRuntime must initialize when obsData is supplied");
  assert.strictEqual(withRailAndObs.obstacleRuntime.collidableTriangleCount, 1);

  const r0 = withRailAndObs.reset({ immediateRelease: true });
  assert.strictEqual(r0.lap, 0);
  const r1 = withRailAndObs.step(32, bits.UP);
  assert.strictEqual(r1.lap, 1, "1-shot GO startLineAdvance seed must advance official rail lap 0 -> 1 on step 1");
  assert.strictEqual(r1.finished, false);
  const r2 = withRailAndObs.step(32, bits.UP);
  assert.strictEqual(r2.lap, 1, "GO startLineAdvance must fire only once per race");

  // Re-reset must cleanly re-arm the 1-shot GO seed
  const rReset0 = withRailAndObs.reset({ immediateRelease: true });
  assert.strictEqual(rReset0.lap, 0);
  const rReset1 = withRailAndObs.step(32, bits.UP);
  assert.strictEqual(rReset1.lap, 1, "reset() must re-arm 1-shot GO startLineAdvance seed");

  // 7. Fast-step zero-copy RKST v3 path must match forceFullStep:true bit-for-bit across
  //    all PublicFrameState fields and lazily materialize snapshot/lastStep/aiTelemetry/health.
  const makeParityEngine = async () => {
    const e = await arenaMod.createArenaEngine({
      engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: wasmSha,
      backendContext: {
        purpose: "product",
        wasmBytes,
        sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
        expected: { sha256: wasmSha },
        kart: {
          id: "demo_kart",
          core: demoKart.core,
          runtime: demoKart.runtime,
          geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        track: {
          id: "arena_floor_rail",
          ktkzBytes: floor.ktkzBytes,
          sidecarBytes: floor.sidecarBytes,
          railBlobBytes,
          obsData: syntheticObs,
          transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
          startPose,
        },
        query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
        ground: { enabled: true },
        race: { lapCount: 2 },
      },
    });
    await e.init();
    return e;
  };
  const engFast = await makeParityEngine();
  const engSlow = await makeParityEngine();
  engFast.reset({ immediateRelease: true });
  engSlow.reset({ immediateRelease: true });
  assert.strictEqual(engFast.backend.canStepFast(), true, "canStepFast() must be true after immediateRelease reset");
  for (let i = 1; i <= 120; i += 1) {
    let mask = bits.UP;
    if (i >= 30 && i < 60) mask = bits.UP | bits.RIGHT | bits.SHIFT;
    else if (i >= 60 && i < 75) mask = bits.UP | bits.LEFT;
    else if (i >= 75 && i < 78) mask = 0;
    else if (i >= 85 && i < 95) mask = bits.UP | bits.CTRL;
    else if (i >= 100 && i < 112) mask = bits.UP | bits.EXCEED_X;
    const ff = engFast.step(32, mask);
    const fs_ = engSlow.step(32, mask, { forceFullStep: true });
    assert.deepStrictEqual(ff, fs_, `fast vs forceFullStep bit-exact mismatch at step ${i}`);
    assert.strictEqual(typeof ff.exceedUsable, "boolean");
    assert.strictEqual(typeof ff.driftGaugeCommitted, "number");
    assert.strictEqual(typeof ff.driftGaugePending, "number");
    assert.strictEqual(typeof ff.driftSlipActive, "boolean");
  }
  assert.deepStrictEqual(engFast.backend.snapshot().position, engSlow.backend.snapshot().position);
  assert.deepStrictEqual(engFast.backend.lastStep().kart.velocity, engSlow.backend.lastStep().kart.velocity);
  assert.deepStrictEqual(engFast.backend.aiTelemetry(), engSlow.backend.aiTelemetry());
  assert.strictEqual(
    engFast.backend.health().config.callerDataComplete,
    engSlow.backend.health().config.callerDataComplete,
  );
  // Verify 16 ms (62.5 Hz) default competition step & duration-derived step helper
  assert.strictEqual(arenaMod.ARENA_STEP_DT_MS, 16);
  assert.strictEqual(arenaMod.arenaDurationMsToSteps(2048), 128);
  assert.strictEqual(arenaMod.arenaDurationMsToSteps(384_000), 24000);
  assert.strictEqual(arenaMod.arenaDurationMsToSteps(512, 32), 16);
  assert.strictEqual(arenaMod.arenaDurationMsToSteps(512, 16), 32);
  assert.strictEqual(arenaMod.arenaDurationMsToSteps(512, Infinity), 32);
  assert.strictEqual(arenaMod.arenaDurationMsToSteps(1e308, 1e-300), Number.MAX_SAFE_INTEGER);

  // Also confirm 16 ms fast-step vs forceFullStep bit-exact parity
  engFast.reset({ standingGoTemplate: true, seedStartLine: true });
  engSlow.reset({ standingGoTemplate: true, seedStartLine: true });
  for (let i = 0; i < 64; i += 1) {
    const mask = i < 20 ? bits.UP : i < 40 ? (bits.UP | bits.RIGHT | bits.SHIFT) : (bits.UP | bits.LEFT);
    const ff16 = engFast.step(16, mask);
    const fs16 = engSlow.step(16, mask, { forceFullStep: true });
    assert.deepStrictEqual(ff16, fs16, `16ms fast vs forceFullStep mismatch at step ${i}`);
  }

  engFast.dispose();
  engSlow.dispose();

  withRailAndObs.dispose();

  // 9. Adapter-owned unified 1 s respawn sequencer (fall -> reset lock -> course element restore).
  //    No caller reset/respawn orchestration is involved.
  const respawnWorldGraph = {
    startElementId: 0,
    elements: [
      {
        id: 0,
        next: [1],
        prev: [1],
        name: "straight",
        path: [
          [0, 100, 0, 0, -1, 0, 0, 0, 1],
          [0, 0, 0, 0, -1, 0, 0, 0, 1],
        ],
      },
      {
        id: 1,
        next: [0],
        prev: [0],
        name: "straight",
        path: [
          [0, 0, 0, 0, 1, 0, 0, 0, 1],
          [0, 100, 0, 0, 1, 0, 0, 0, 1],
        ],
      },
    ],
  };
  const respawnEngine = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "arena_floor_rail",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
        worldCourseGraph: respawnWorldGraph,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });
  await respawnEngine.init();
  respawnEngine.reset({ immediateRelease: true });
  // Accumulate drift gauge pending > 0 so the respawn restore frame can verify
  // both committed and pending fallback fields (backend.respawn clears _lastStep).
  for (let i = 0; i < 40; i += 1) respawnEngine.step(32, bits.UP);
  for (let i = 0; i < 20; i += 1) {
    respawnEngine.step(32, bits.UP | bits.LEFT | bits.SHIFT);
  }
  const preRespawnFrame = respawnEngine.snapshot();
  assert.ok(
    preRespawnFrame.driftGaugePending > 0,
    `expected pending drift gauge > 0 before respawn, got ${preRespawnFrame.driftGaugePending}`
  );
  const warpBelow = respawnEngine.backend.warpPose(
    {
      position: [0, 100, -100],
      orientation: [1, 0, 0, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
      forward: [0, -1, 0],
    },
    { zeroVel: true }
  );
  assert.strictEqual(warpBelow.ok, true, "warpPose below fall threshold must apply");
  const autoResetValues = [];
  const lockCalls = [];
  const originalSetAutoResetEnabled = respawnEngine.backend.setAutoResetEnabled;
  respawnEngine.backend.setAutoResetEnabled = (enabled) => {
    autoResetValues.push(Boolean(enabled));
    return typeof originalSetAutoResetEnabled === "function"
      ? originalSetAutoResetEnabled.call(respawnEngine.backend, enabled)
      : false;
  };
  const originalSetResetLock = respawnEngine.backend.setResetLock;
  respawnEngine.backend.setResetLock = (enabled) => {
    lockCalls.push(Boolean(enabled));
    return typeof originalSetResetLock === "function"
      ? originalSetResetLock.call(respawnEngine.backend, enabled)
      : false;
  };
  const falling = respawnEngine.step(32, bits.UP);
  assert.ok(falling.position[2] < -5, "kart must be below fall respawn Z");
  assert.strictEqual(
    respawnEngine.isRespawnLocked(),
    false,
    "fall detected on frame k queues CheckKartReset for frame k+1 without zeroing frame k velocity"
  );
  // Step k+1: CheckKartReset enters phase 1 (locked, timestamp not stamped yet), sets resetLock=true,
  // and settles reset gauge (settleResetGauge(false)) while keeping grantGaugeItem active!
  respawnEngine.backend.seedGauge(demoKart.runtime.driftMaxGauge);
  const enterLockFrame = respawnEngine.step(32, bits.UP);
  assert.strictEqual(respawnEngine.isRespawnLocked(), true, "frame k+1 enters phase 1 reset lock");
  assert.strictEqual(respawnEngine.getRespawnSnapshot().phase, 1);
  assert.strictEqual(lockCalls.includes(true), true, "respawn trigger must lock core motion");
  nearVec(
    enterLockFrame.position,
    falling.position,
    1e-6,
    "respawn lock holds exact pose on phase 1 entry"
  );
  assert.strictEqual(
    enterLockFrame.nitroSlots,
    1,
    "grantGaugeItem continues natively during respawn lock"
  );
  assert.strictEqual(
    autoResetValues.includes(true),
    true,
    "adapter must enable core auto-reset during an active race frame"
  );
  // Step k+2: stamps t894 (elapsed=0), and UP+CTRL during reset_lock consumes nitro & starts boost!
  const lockedCtrlFrame = respawnEngine.step(32, bits.UP | bits.CTRL);
  nearVec(
    lockedCtrlFrame.position,
    falling.position,
    1e-6,
    "respawn lock holds position while UP+CTRL consumes nitro"
  );
  assert.strictEqual(lockedCtrlFrame.nitroSlots, 0, "UP+CTRL during reset_lock consumes held nitro item");

  let respawnTeleportedFrame = null;
  let respawnUnfrozenFrame = null;
  let lockedSteps = 2; // enterLockFrame (phase 1 entry) + lockedCtrlFrame (stamp frame)
  for (let i = 0; i < 45; i += 1) {
    const prevPhase = respawnEngine.getRespawnSnapshot().phase;
    const f = respawnEngine.step(32, bits.UP);
    const curPhase = respawnEngine.getRespawnSnapshot().phase;
    if (curPhase === 1 || curPhase === 2) lockedSteps += 1;
    if (prevPhase === 1 && curPhase === 2) {
      respawnTeleportedFrame = f;
      nearVec(f.position, [0, 99.9, 0], 1e-3, "phase 1->2 teleports to computeCourseRespawnPose while staying locked");
    }
    if (prevPhase === 2 && curPhase === 3) {
      respawnUnfrozenFrame = f;
      break;
    }
  }
  assert.ok(respawnTeleportedFrame, "respawn lock must teleport via warpPose at >500 ms");
  assert.ok(respawnUnfrozenFrame, "respawn lock must unfreeze at >1000 ms");
  assert.strictEqual(lockedSteps, 33, "32ms step: 1 entry + 1 stamp + 31 locked steps (31*32=992<=1000, 32*32=1024>1000 unlocks)");
  assert.strictEqual(lockCalls[lockCalls.length - 1], false, "phase 2->3 unfreeze must release core lock");
  assert.strictEqual(respawnEngine.getRespawnSnapshot().ghosted, true, "phase 3 remains ghosted until >2000 ms");
  assert.strictEqual(respawnUnfrozenFrame.boostActive, true, "boost triggered during reset_lock remains active across warpPose teleport and on unfreeze!");

  // stepFast vs forceFullStep bit-exact parity across 3-phase respawn + UP+CTRL mid-lock!
  const respawnParityOpts = () => ({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "arena_floor_rail",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
        worldCourseGraph: respawnWorldGraph,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });
  const engFastR = await arenaMod.createArenaEngine(respawnParityOpts());
  const engFullR = await arenaMod.createArenaEngine(respawnParityOpts());
  await engFastR.init();
  await engFullR.init();
  engFastR.reset({ immediateRelease: true });
  engFullR.reset({ immediateRelease: true });
  const fallPose = {
    position: [0, 100, -100],
    orientation: [1, 0, 0, 0],
    right: [1, 0, 0],
    up: [0, 0, 1],
    forward: [0, -1, 0],
  };
  engFastR.backend.warpPose(fallPose, { zeroVel: true });
  engFullR.backend.warpPose(fallPose, { zeroVel: true });
  engFastR.backend.seedGauge(demoKart.runtime.driftMaxGauge);
  engFullR.backend.seedGauge(demoKart.runtime.driftMaxGauge);
  for (let i = 0; i < 80; i += 1) {
    const mask = i === 10 ? (bits.UP | bits.CTRL) : bits.UP;
    const fFast = engFastR.step(32, mask);
    const fFull = engFullR.step(32, mask, { forceFullStep: true });
    assert.deepStrictEqual(fFast.position, fFull.position, `respawn fast vs full position step ${i}`);
    assert.deepStrictEqual(fFast.velocity, fFull.velocity, `respawn fast vs full velocity step ${i}`);
    assert.strictEqual(fFast.boostActive, fFull.boostActive, `respawn fast vs full boostActive step ${i}`);
    assert.strictEqual(fFast.nitroSlots, fFull.nitroSlots, `respawn fast vs full nitroSlots step ${i}`);
    assert.strictEqual(
      engFastR.getRespawnSnapshot().phase,
      engFullR.getRespawnSnapshot().phase,
      `respawn fast vs full phase step ${i}`
    );
  }
  engFastR.dispose();
  engFullR.dispose();

  // stepOpts.finished while respawnLocked must immediately cancel lock and never call respawn().
  respawnEngine.reset({ immediateRelease: true });
  assert.strictEqual(
    respawnEngine.backend.warpPose(
      {
        position: [0, 100, -100],
        orientation: [1, 0, 0, 0],
        right: [1, 0, 0],
        up: [0, 0, 1],
        forward: [0, -1, 0],
      },
      { zeroVel: true }
    ).ok,
    true,
    "warpPose for finished-cancel test must apply"
  );
  respawnEngine.step(32, bits.UP); // queues fall
  respawnEngine.step(32, bits.UP); // enters phase 1 lock
  assert.strictEqual(respawnEngine.isRespawnLocked(), true, "fall must arm respawn lock before finish");
  let respawnCallsAfterFinish = 0;
  const originalRespawnFn = respawnEngine.backend.respawn.bind(respawnEngine.backend);
  respawnEngine.backend.respawn = (pose) => {
    respawnCallsAfterFinish += 1;
    return originalRespawnFn(pose);
  };
  lockCalls.length = 0;
  respawnEngine.step(32, bits.UP, { finished: true });
  assert.strictEqual(
    respawnEngine.isRespawnLocked(),
    false,
    "stepOpts.finished must immediately cancel active respawn lock"
  );
  assert.strictEqual(
    respawnEngine.backend.resetLock(),
    false,
    "stepOpts.finished must immediately clear core reset lock"
  );
  assert.strictEqual(lockCalls[lockCalls.length - 1], false, "cancel must call setResetLock(false)");
  for (let i = 0; i < 40; i += 1) {
    respawnEngine.step(32, bits.UP, { finished: true });
  }
  assert.strictEqual(
    respawnCallsAfterFinish,
    0,
    "stepOpts.finished must never execute backend.respawn() after race finish"
  );

  // Restore failure must fail closed (release lock at teleport and never re-enter an endless lock loop).
  respawnEngine.reset({ immediateRelease: true });
  const originalWarpPoseFn = respawnEngine.backend.warpPose.bind(respawnEngine.backend);
  assert.strictEqual(
    originalWarpPoseFn(
      {
        position: [0, 100, -100],
        orientation: [1, 0, 0, 0],
        right: [1, 0, 0],
        up: [0, 0, 1],
        forward: [0, -1, 0],
      },
      { zeroVel: true }
    ).ok,
    true,
    "warpPose for restore-failure test must apply"
  );
  respawnEngine.backend.warpPose = () => ({ ok: false, status: "injected-fail" });
  respawnEngine.backend.respawn = () => ({ ok: false, status: "injected-fail" });
  respawnEngine.step(32, bits.UP); // queues fall
  respawnEngine.step(32, bits.UP); // enters phase 1 lock
  assert.strictEqual(respawnEngine.isRespawnLocked(), true, "fall must trigger lock before failed restore");
  let sawUnlockAfterFail = false;
  let relockedAfterFail = false;
  for (let i = 0; i < 50; i += 1) {
    respawnEngine.step(32, bits.UP);
    if (!respawnEngine.isRespawnLocked()) sawUnlockAfterFail = true;
    else if (sawUnlockAfterFail) relockedAfterFail = true;
  }
  assert.strictEqual(sawUnlockAfterFail, true, "failed restore must release respawn lock");
  assert.strictEqual(relockedAfterFail, false, "failed restore must not re-enter endless lock loop");
  assert.strictEqual(respawnEngine.backend.resetLock(), false, "failed restore must clear core reset lock");
  respawnEngine.backend.warpPose = originalWarpPoseFn;
  respawnEngine.backend.respawn = originalRespawnFn;

  // Post-finish / stepOpts.finished must block grant and disable auto-reset.
  respawnEngine.reset({ immediateRelease: true });
  autoResetValues.length = 0;
  let grantCalls = 0;
  const originalGrant = respawnEngine.backend.grantGaugeItem.bind(respawnEngine.backend);
  respawnEngine.backend.grantGaugeItem = () => {
    grantCalls += 1;
    return originalGrant();
  };
  respawnEngine.backend.seedGauge(demoKart.runtime.driftMaxGauge);
  respawnEngine.step(32, bits.UP, { finished: true });
  assert.strictEqual(grantCalls, 0, "stepOpts.finished must suppress frame grant");
  assert.strictEqual(
    autoResetValues[autoResetValues.length - 1],
    false,
    "stepOpts.finished must disable auto-reset"
  );
  respawnEngine.dispose();

  // Deep-floor track with non-zero groundZ: fall threshold must follow the
  // actual lowest world road point (bug: computeCourseFloorZ({worldGraph}) -> 0).
  const deepFloorGraph = {
    startElementId: 0,
    elements: [
      {
        id: 0,
        next: [1],
        prev: [1],
        name: "straight",
        path: [
          [0, 100, -17.12, 0, -1, 0, 0, 0, 1],
          [0, 0, -17.12, 0, -1, 0, 0, 0, 1],
        ],
      },
      {
        id: 1,
        next: [0],
        prev: [0],
        name: "straight",
        path: [
          [0, 0, -17.12, 0, 1, 0, 0, 0, 1],
          [0, 100, -17.12, 0, 1, 0, 0, 0, 1],
        ],
      },
    ],
  };
  const deepFloorEngine = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "arena_floor_rail",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        transform: { centerX: 100, centerY: 200, groundZ: 12, mirrorX: false },
        worldCourseGraph: deepFloorGraph,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });
  await deepFloorEngine.init();
  deepFloorEngine.reset({ immediateRelease: true });
  const warpAboveThreshold = deepFloorEngine.backend.warpPose(
    {
      position: [0, 100, -20],
      orientation: [1, 0, 0, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
      forward: [0, -1, 0],
    },
    { zeroVel: true }
  );
  assert.strictEqual(warpAboveThreshold.ok, true, "deepFloor warp above threshold");
  deepFloorEngine.step(32, 0);
  assert.strictEqual(
    deepFloorEngine.isRespawnLocked(),
    false,
    "valid deep road (-20) above -22.12 world floor threshold must not trigger fall"
  );
  const warpBelowThreshold = deepFloorEngine.backend.warpPose(
    {
      position: [0, 100, -23],
      orientation: [1, 0, 0, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
      forward: [0, -1, 0],
    },
    { zeroVel: true }
  );
  assert.strictEqual(warpBelowThreshold.ok, true, "deepFloor warp below threshold");
  deepFloorEngine.step(32, 0); // queues fall
  deepFloorEngine.step(32, 0); // CheckKartReset enters phase 1 lock
  assert.strictEqual(
    deepFloorEngine.isRespawnLocked(),
    true,
    "fall must trigger below actual world floor - 5 m (-22.12)"
  );
  deepFloorEngine.dispose();

  // 10. Adapter-owned deferred `warpnext` (3000 ms block -> teleport + warpPose failure recovery).
  const warpWorldGraph = {
    startElementId: 0,
    elements: [
      {
        id: 0,
        next: [1],
        prev: [1],
        name: "warpnext",
        path: [
          [0, 100, 0, 0, -1, 0, 0, 0, 1],
          [0, 80, 0, 0, -1, 0, 0, 0, 1],
        ],
      },
      {
        id: 1,
        next: [0],
        prev: [0],
        name: "straight",
        path: [
          [0, 50, 0, 0, -1, 0, 0, 0, 1],
          [0, 0, 0, 0, -1, 0, 0, 0, 1],
        ],
      },
      {
        id: 2,
        next: [1],
        prev: [1],
        name: "warpnext",
        path: [
          [0, 100, 0, 0, -1, 0, 0, 0, 1],
          [0, 80, 0, 0, -1, 0, 0, 0, 1],
        ],
      },
    ],
  };
  const warpEngine = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    quietWiringWarnings: true,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "arena_floor_rail",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
        worldCourseGraph: warpWorldGraph,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });
  await warpEngine.init();
  warpEngine.reset({ immediateRelease: true });
  const origWarpCurEl = warpEngine.backend.currentCourseElement.bind(warpEngine.backend);
  let injectWarpEl = true;
  let injectWarpElementId = 0;
  warpEngine.backend.currentCourseElement = () =>
    (injectWarpEl ? injectWarpElementId : origWarpCurEl());
  warpEngine.step(32, bits.UP);
  injectWarpEl = false;
  assert.strictEqual(warpEngine.isWarpBlockingAction(), true, "warpnext must enter blocking phase");
  warpEngine.backend.seedGauge(demoKart.runtime.driftMaxGauge);
  const warpLockedFrame = warpEngine.step(32, bits.UP | bits.CTRL);
  assert.strictEqual(warpLockedFrame.nitroSlots, 0, "warpnext blocking phase must suppress grant");
  let teleportedFrame = null;
  for (let i = 0; i < 100; i += 1) {
    const wasBlocking = warpEngine.isWarpBlockingAction();
    const f = warpEngine.step(32, bits.UP);
    if (wasBlocking && !warpEngine.isWarpBlockingAction()) {
      teleportedFrame = f;
      break;
    }
  }
  assert.ok(teleportedFrame, "deferred warpnext must teleport and release blocking phase at 3000 ms");
  nearVec(teleportedFrame.position, [0, 50.2, 0], 1e-3, "deferred warpnext must apply target warp pose");
  let postWarpMaxSpd = 0;
  for (let i = 0; i < 15; i += 1) {
    const f = warpEngine.step(32, bits.UP);
    if (f.speedKmh > postWarpMaxSpd) postWarpMaxSpd = f.speedKmh;
  }
  assert.ok(postWarpMaxSpd > 20, `post-warp throttle must accelerate (got ${postWarpMaxSpd} km/h)`);

  // Warp failure fallback: failed warpPose resets sequencer and clears locks.
  // Also verify active warp cancellation on stepOpts.finished.
  warpEngine.reset({ immediateRelease: true });
  injectWarpEl = true;
  warpEngine.step(32, bits.UP);
  injectWarpEl = false;
  assert.strictEqual(warpEngine.isWarpBlockingAction(), true, "finished-cancel setup warp must block");
  warpEngine.step(32, bits.UP, { finished: true });
  assert.strictEqual(
    warpEngine.isWarpBlockingAction(),
    false,
    "stepOpts.finished must cancel an active warpnext sequencer"
  );
  warpEngine.reset({ immediateRelease: true });
  injectWarpEl = true;
  warpEngine.step(32, bits.UP);
  injectWarpEl = false;
  assert.strictEqual(warpEngine.isWarpBlockingAction(), true, "re-triggered warpnext must block");
  const origWarpPose = warpEngine.backend.warpPose.bind(warpEngine.backend);
  warpEngine.backend.warpPose = () => ({ ok: false, status: "injected-fail" });
  for (let i = 0; i < 100; i += 1) {
    warpEngine.step(32, bits.UP);
  }
  assert.strictEqual(warpEngine.isWarpBlockingAction(), false, "failed warpPose must reset warp sequencer");
  warpEngine.backend.warpPose = origWarpPose;
  let recoveryMaxSpd = 0;
  for (let i = 0; i < 15; i += 1) {
    const f = warpEngine.step(32, bits.UP);
    if (f.speedKmh > recoveryMaxSpd) recoveryMaxSpd = f.speedKmh;
  }
  assert.ok(recoveryMaxSpd > 20, `post-warp-failure throttle must accelerate after lock clear (got ${recoveryMaxSpd} km/h)`);
  // If the failed warp had NOT reset the sequencer, it would be in phase 4 at
  // ~3.2 s and this fresh trigger on another warp element would be ignored
  // until 4.0 s; reset allows it immediately.
  injectWarpEl = true;
  injectWarpElementId = 2;
  warpEngine.step(32, bits.UP);
  injectWarpEl = false;
  assert.strictEqual(
    warpEngine.isWarpBlockingAction(),
    true,
    "failed warpPose must reset warp sequencer so a fresh trigger blocks immediately"
  );
  warpEngine.dispose();

  // 11. Official t_{i-1} obstacle clock (movable pre-step, obstacles post-step) + zero observer effect.
  const animatedObsData = {
    version: 2,
    staticMeshIndices: [],
    geometries: [
      {
        positions: [0, 0, 0, 4, 0, 0, 0, 4, 0],
        indices: [0, 1, 2],
      },
      {
        positions: [0, 0, 0, 4, 0, 0, 0, 4, 0],
        indices: [0, 1, 2],
      },
    ],
    obstacles: [
      {
        name: "anim_obs",
        animated: true,
        durationMs: 1000,
        root: {
          kind: "node",
          name: "anim_obs_root",
          transform: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], s: [1, 1, 1] },
          anim: {
            speed: 1,
            durationMs: 1000,
            trans: { kind: 1, keys: [0, 0, 0, 10, 1000, 0, 0, 110] },
            rot: null,
            scale: null,
          },
          children: [
            {
              kind: "mesh",
              name: "anim_obs_mesh",
              geoId: 0,
              collidable: true,
              visible: true,
              transform: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], s: [1, 1, 1] },
            },
          ],
        },
      },
      {
        name: "anim_movable_deck",
        source: "scene",
        animated: true,
        durationMs: 1000,
        root: {
          kind: "node",
          name: "anim_deck_root",
          transform: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], s: [1, 1, 1] },
          anim: {
            speed: 1,
            durationMs: 1000,
            trans: { kind: 1, keys: [0, 0, 0, 20, 1000, 0, 0, 120] },
            rot: null,
            scale: null,
          },
          children: [
            {
              kind: "mesh",
              name: "anim_deck_mesh",
              geoId: 1,
              collidable: false,
              visible: true,
              transform: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], s: [1, 1, 1] },
            },
          ],
        },
      },
    ],
  };
  const makeObsClockEngine = () =>
    arenaMod.createArenaEngine({
      engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: wasmSha,
      backendContext: {
        purpose: "product",
        wasmBytes,
        sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
        expected: { sha256: wasmSha },
        kart: {
          id: "demo_kart",
          core: demoKart.core,
          runtime: demoKart.runtime,
          geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        track: {
          id: "arena_floor_rail",
          ktkzBytes: floor.ktkzBytes,
          sidecarBytes: floor.sidecarBytes,
          railBlobBytes,
          obsData: animatedObsData,
          movableTrackMeshes: { anim_deck_mesh: 0 },
          transform: { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false },
          startPose,
        },
        query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
        ground: { enabled: true },
        race: { lapCount: 2 },
      },
    });
  const obsClean = await makeObsClockEngine();
  const obsQueried = await makeObsClockEngine();
  await obsClean.init();
  await obsQueried.init();
  obsClean.reset({ immediateRelease: true });
  obsQueried.reset({ immediateRelease: true });
  const clockLog = [];
  const origSetMov = obsClean.backend.setMovableTrackTriangles.bind(obsClean.backend);
  const origSetObs = obsClean.backend.setGroundObstacles.bind(obsClean.backend);
  const origStepFast = obsClean.backend.stepFast.bind(obsClean.backend);
  const origStepFull = obsClean.backend.step.bind(obsClean.backend);
  obsClean.backend.setMovableTrackTriangles = (tris, vel, idx, cnt) => {
    clockLog.push({
      op: "movable",
      z: tris ? tris[2] : null,
      vz: vel ? vel[2] : null,
    });
    return origSetMov(tris, vel, idx, cnt);
  };
  obsClean.backend.setGroundObstacles = (tris, cnt, meta, vf) => {
    clockLog.push({
      op: "obstacles",
      z: tris ? tris[2] : null,
      vz: meta ? meta[2] : null,
    });
    return origSetObs(tris, cnt, meta, vf);
  };
  obsClean.backend.stepFast = (...a) => {
    clockLog.push({ op: "step" });
    return origStepFast(...a);
  };
  obsClean.backend.step = (...a) => {
    clockLog.push({ op: "step" });
    return origStepFull(...a);
  };
  const expectedT = [0, 32, 64, 96];
  for (let k = 0; k < expectedT.length; k += 1) {
    clockLog.length = 0;
    const fClean = obsClean.step(32, bits.UP);
    const fQueried = obsQueried.step(32, bits.UP);
    const dyn = obsQueried.getDynamicWorld({ includeObstacleTriangles: true });
    obsQueried.getQueryEngine();
    assert.deepStrictEqual(
      clockLog.map((e) => e.op),
      ["movable", "step", "obstacles"],
      `step ${k}: movable must run BEFORE step and obstacles AFTER step`
    );
    const tPrev = expectedT[k];
    const expMovZ = 20 + tPrev * 0.1;
    const expObsZ = 10 + tPrev * 0.1;
    near(clockLog[0].z, expMovZ, 1e-4, `step ${k}: movable must evaluate at t_{i-1}=${tPrev} ms`);
    near(clockLog[2].z, expObsZ, 1e-4, `step ${k}: obstacles must evaluate at t_{i-1}=${tPrev} ms`);
    if (k === 0) {
      near(clockLog[0].vz, 0, 1e-4, "step 0: movable velocity at t=0 must be 0");
      near(clockLog[2].vz, 0, 1e-4, "step 0: obstacle velocity at t=0 must be 0");
    } else {
      near(clockLog[0].vz, 100, 1e-2, `step ${k}: movable centroid velocity must match 100 m/s`);
      near(clockLog[2].vz, 100, 1e-2, `step ${k}: obstacle centroid velocity must match 100 m/s`);
    }
    assert.strictEqual(dyn.timeMs, tPrev, `step ${k}: getDynamicWorld().timeMs must match physics eval t_{i-1}=${tPrev}`);
    assert.deepStrictEqual(
      Array.from(obsQueried.obstacleRuntime.collidableTriangles),
      Array.from(obsClean.obstacleRuntime.collidableTriangles),
      `step ${k}: getDynamicWorld must not mutate obstacle triangles`
    );
    assert.deepStrictEqual(
      Array.from(obsQueried.obstacleRuntime.collidableTriangleMeta),
      Array.from(obsClean.obstacleRuntime.collidableTriangleMeta),
      `step ${k}: getDynamicWorld must not mutate obstacle velocities`
    );
    assert.deepStrictEqual(
      Array.from(obsQueried.obstacleRuntime.movableTrackVel),
      Array.from(obsClean.obstacleRuntime.movableTrackVel),
      `step ${k}: getDynamicWorld must not mutate movable velocities`
    );
    assert.deepStrictEqual(fQueried.position, fClean.position, `step ${k}: zero observer effect on kart position`);
    assert.deepStrictEqual(fQueried.velocity, fClean.velocity, `step ${k}: zero observer effect on kart velocity`);
  }
  obsClean.dispose();
  obsQueried.dispose();

  // 12. Single source of truth `resolveArenaCarResetOptions` contract + live startBoost & fast-path rail invariant.
  const dummyPose = { position: [1, 2, 3], orientation: [1, 0, 0, 0] };
  assert.deepStrictEqual(
    arenaMod.resolveArenaCarResetOptions({ startPose: dummyPose, fromByoaPack: true }),
    { startPose: dummyPose, standingGoTemplate: true, seedStartLine: true },
    "BYOA pack primary reset must default to standingGoTemplate + seedStartLine"
  );
  assert.deepStrictEqual(
    arenaMod.resolveArenaCarResetOptions({ startPose: dummyPose, fromByoaPack: true, standingStart: false }),
    { startPose: dummyPose, immediateRelease: true },
    "explicit standingStart=false must select immediateRelease"
  );
  assert.deepStrictEqual(
    arenaMod.resolveArenaCarResetOptions({ startPose: dummyPose, fromByoaPack: false }),
    { startPose: dummyPose, immediateRelease: true },
    "synthetic non-BYOA floor reset must use immediateRelease"
  );
  assert.deepStrictEqual(
    arenaMod.resolveArenaCarResetOptions({ fromByoaPack: true }),
    { standingGoTemplate: true, seedStartLine: true },
    "omitted startPose must not inject undefined startPose"
  );
  assert.strictEqual(
    arenaMod.resolveArenaCarResetOptions({
      engineId: arenaMod.ARENA_ENGINE_IDS.SECONDARY,
      startPose: dummyPose,
      fromByoaPack: true,
    }),
    dummyPose,
    "secondary engine reset must return startPose directly"
  );

  // Official standing-start startBoost invariant with official course rail (`hasOfficialCourseGraph`):
  // standingGoTemplate + seedStartLine arms go_ms=3000, seeds lap=1 at GO without double-advancing on step 1,
  // enables `stepFast`, and matches `forceFullStep: true` at 0-ULP across 175 steps.
  const makeSbEngine = () =>
    arenaMod.createArenaEngine({
      engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: wasmSha,
      backendContext: {
        purpose: "product",
        wasmBytes,
        sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
        expected: { sha256: wasmSha },
        kart: {
          id: "demo_kart",
          core: demoKart.core,
          runtime: demoKart.runtime,
          geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        track: {
          id: "arena_floor_startboost",
          ktkzBytes: floor.ktkzBytes,
          sidecarBytes: floor.sidecarBytes,
          railBlobBytes,
          startPose,
        },
        query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
        ground: { enabled: true },
        race: { lapCount: 2 },
      },
    });
  const sbEng = await makeSbEngine();
  const sbEngFull = await makeSbEngine();
  await sbEng.init({ stepDtMs: 8 });
  await sbEngFull.init({ stepDtMs: 8 });
  const sbResetOpts = arenaMod.resolveArenaCarResetOptions({
    startPose,
    fromByoaPack: true,
    standingStart: true,
  });
  const sbInit = sbEng.reset(sbResetOpts);
  const sbInitFull = sbEngFull.reset(sbResetOpts);
  assert.strictEqual(sbInit.timeMs, 0, "standing-GO reset must publish raceTimeMs=0");
  assert.strictEqual(sbInit.lap, 1, "standing-GO seedStartLine on rail track must seed lap=1 at GO");
  assert.deepStrictEqual(sbInit.position, sbInitFull.position);
  const sbStep1 = sbEng.step(8, bits.UP);
  const sbStep1Full = sbEngFull.step(8, bits.UP, { forceFullStep: true });
  assert.strictEqual(sbStep1.timeMs, 8, "first 8 ms step after standing-GO must advance raceTimeMs to 8");
  assert.strictEqual(sbStep1.lap, 1, "step 1 after seedStartLine must stay on lap=1 (no double start-line advance)");
  assert.strictEqual(sbStep1.boostActive, true, "pressing UP at GO under standingGoTemplate must fire official startBoost");
  assert.deepStrictEqual(sbStep1.position, sbStep1Full.position, "standing-GO step 1 stepFast must match forceFullStep 0-ULP");
  assert.deepStrictEqual(sbStep1.velocity, sbStep1Full.velocity, "standing-GO step 1 velocity must match forceFullStep 0-ULP");
  let sbLast = sbStep1;
  let sbLastFull = sbStep1Full;
  for (let s = 1; s < 175; s += 1) {
    sbLast = sbEng.step(8, bits.UP);
    sbLastFull = sbEngFull.step(8, bits.UP, { forceFullStep: true });
  }
  assert.deepStrictEqual(sbLast.position, sbLastFull.position, "standing-GO step 175 stepFast must match forceFullStep 0-ULP");
  assert.deepStrictEqual(sbLast.velocity, sbLastFull.velocity, "standing-GO step 175 velocity must match forceFullStep 0-ULP");
  assert.strictEqual(sbLast.lap, sbLastFull.lap);
  const immInit = sbEng.reset(
    arenaMod.resolveArenaCarResetOptions({ startPose, fromByoaPack: false, standingStart: true })
  );
  assert.strictEqual(immInit.timeMs, 0);
  const immStep1 = sbEng.step(8, bits.UP);
  assert.strictEqual(immStep1.boostActive, false, "immediateRelease must not trigger startBoost");
  let immLast = immStep1;
  for (let s = 1; s < 175; s += 1) immLast = sbEng.step(8, bits.UP);
  assert.ok(
    sbLast.speedKmh > immLast.speedKmh + 30,
    `standing-GO startBoost speed at 1.4s (${sbLast.speedKmh.toFixed(2)}) must exceed immediateRelease (${immLast.speedKmh.toFixed(2)}) by >30 km/h`
  );
  sbEng.dispose();
  sbEngFull.dispose();

  // Gen-12 ChargerSystem + CatchupVariant1 tier-3 (`fc8 = 1.8`):
  //   - `stepFast` and `forceFullStep` must expose `chargerActive`, `chargerRemainingMs`, `chargerCount` at 0-ULP.
  //   - `chargerTelemetry()` / `aiTelemetry()` must keep `chargerConfiguredUseTimeMs === 3000`
  //     (while `chargerUseTimeMs === 5400` preserves X-119 granted-window telemetry),
  //     and `buildObsV8aVs` must normalize `ego[34]` by static `3000` up to `1.8` (matching CUDA `rk_cuda_pack_v8a_hud_kernel`).
  const obsBuilderPath = path.join(WEBCLIENT, "public", "engine", "ai-obs-builder.js");
  const obsMod = fs.existsSync(obsBuilderPath)
    ? await import(pathToFileURL(obsBuilderPath).href)
    : null;
  const makeChargerEngine = () =>
    arenaMod.createArenaEngine({
      engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: wasmSha,
      backendContext: {
        purpose: "product",
        wasmBytes,
        sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
        expected: { sha256: wasmSha },
        kart: {
          id: "demo_charger_xun",
          core: demoKart.core,
          runtime: {
            ...demoKart.runtime,
            normalBoosterTimeMs: 160,
            chargerEligible: true,
            chargerSystemboosterUseCount: 4,
            chargerSystemUseTime: 3000,
          },
          geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        track: {
          id: "arena_floor_charger_duration_scale",
          ktkzBytes: floor.ktkzBytes,
          sidecarBytes: floor.sidecarBytes,
          railBlobBytes,
          startPose,
        },
        query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
        ground: { enabled: true },
        race: { lapCount: 2 },
      },
    });
  const chFast = await makeChargerEngine();
  const chFull = await makeChargerEngine();
  await chFast.init({ stepDtMs: 8 });
  await chFull.init({ stepDtMs: 8 });
  chFast.reset({ immediateRelease: true });
  chFull.reset({ immediateRelease: true });
  assert.strictEqual(chFast.backend.applyCatchupDelta(800, 0, false, 1), true);
  assert.strictEqual(chFull.backend.applyCatchupDelta(800, 0, false, 1), true);

  // Fire 4 normal boosters to walk charger count 0 -> 1 -> 2 -> 3 -> active (5400 ms under 1.8x duration scale)
  let chFireFast = null;
  let chFireFull = null;
  for (let cycle = 1; cycle <= 4; cycle += 1) {
    chFast.backend.seedGauge(demoKart.runtime.driftMaxGauge);
    chFull.backend.seedGauge(demoKart.runtime.driftMaxGauge);
    const gFast = chFast.step(8, bits.UP);
    const gFull = chFull.step(8, bits.UP, { forceFullStep: true });
    assert.strictEqual(gFast.nitroSlots, 1);
    assert.strictEqual(gFull.nitroSlots, 1);
    chFireFast = chFast.step(8, bits.UP | bits.CTRL);
    chFireFull = chFull.step(8, bits.UP | bits.CTRL, { forceFullStep: true });
    assert.strictEqual(chFireFast.chargerActive, chFireFull.chargerActive);
    assert.strictEqual(chFireFast.chargerCount, chFireFull.chargerCount);
    assert.strictEqual(chFireFast.chargerRemainingMs, chFireFull.chargerRemainingMs);
    if (cycle < 4) {
      assert.strictEqual(chFireFast.chargerActive, false, `booster ${cycle}/4 must keep chargerActive=false`);
      assert.strictEqual(chFireFast.chargerCount, cycle, `booster ${cycle}/4 must increment chargerCount to ${cycle}`);
      if (obsMod) {
        const midEgo = new Float32Array(193);
        obsMod.buildObsV8aVs({
          obsSnapshot: chFull.backend.snapshot(),
          obsTelemetry: chFull.backend.aiTelemetry(),
          outEgo: midEgo,
        });
        near(midEgo[32], cycle / 4.0, 1e-6, `booster ${cycle}/4 ego[32]`);
        assert.strictEqual(midEgo[33], 0.0);
        assert.strictEqual(midEgo[34], 0.0);
      }
      // Let 160ms booster expire before next nitro activation
      for (let w = 0; w < 25; w += 1) {
        const wf = chFast.step(8, bits.UP);
        const wfl = chFull.step(8, bits.UP, { forceFullStep: true });
        assert.strictEqual(wf.chargerCount, wfl.chargerCount);
      }
    }
  }
  assert.strictEqual(chFireFast.chargerActive, true, "4th nitro activation on Gen-12 kart must activate ChargerSystem");
  assert.strictEqual(chFireFast.chargerCount, 0, "4th nitro activation resets fc4 to 0 when fbb engages");
  assert.strictEqual(
    chFireFast.chargerRemainingMs,
    chFireFull.chargerRemainingMs,
    "stepFast chargerRemainingMs must match forceFullStep 0-ULP"
  );
  assert.ok(
    chFireFast.chargerRemainingMs >= 5392 && chFireFast.chargerRemainingMs <= 5400,
    `fc8=1.8 * 3000ms must grant 5400ms charger window, got ${chFireFast.chargerRemainingMs}`
  );
  const chTelem = chFull.backend.aiTelemetry();
  assert.strictEqual(chTelem.chargerConfiguredUseTimeMs, 3000, "static configured use_time_ms must stay 3000");
  assert.strictEqual(chTelem.chargerUseTimeMs, 5400, "granted window telemetry must stay 5400 for Replay Theater");
  if (obsMod) {
    const egoOut = new Float32Array(193);
    obsMod.buildObsV8aVs({
      obsSnapshot: chFull.backend.snapshot(),
      obsTelemetry: chTelem,
      outEgo: egoOut,
    });
    assert.strictEqual(egoOut[32], 0.0, "ego[32] = fc4(0) / useCount(4) once fbb activates");
    assert.strictEqual(egoOut[33], 1.0, "ego[33] = chargerActive");
    near(egoOut[34], chFireFull.chargerRemainingMs / 3000.0, 1e-5, "ego[34] normalized by static 3000ms up to 1.8");
    assert.ok(egoOut[34] > 1.79 && egoOut[34] <= 1.800001, `ego[34] under fc8=1.8 must not clamp at 1.5, got ${egoOut[34]}`);
  }
  chFast.dispose();
  chFull.dispose();

  // 13. Track wiring diagnostics (`inspectArenaTrackWiring`, `strictWiring`, `getTrackWiringDiagnostics`)
  //     and synthetic `fairy` immediate portal warp execution.
  const fairyWarpConfig = {
    inType: "fairy",
    outType: "fairy",
    outTime: 1300,
    outFovAdjust: true,
    outFovBase: 1000,
  };
  const diagMissingRail = arenaMod.inspectArenaTrackWiring({
    id: "fairy_R01",
    worldCourseGraph: warpWorldGraph,
    warpConfig: fairyWarpConfig,
  });
  assert.strictEqual(diagMissingRail.ok, false, "missing railBlobBytes on warpnext track must report ok=false");
  assert.strictEqual(diagMissingRail.warpEdgeCount, 2);
  assert.strictEqual(
    diagMissingRail.issues.some((i) => i.code === "WARPNEXT_MISSING_RAIL_BLOB" && i.severity === "error"),
    true
  );

  const diagMissingGraph = arenaMod.inspectArenaTrackWiring({
    id: "arena_floor_rail",
    railBlobBytes,
  });
  assert.strictEqual(diagMissingGraph.ok, true);
  assert.strictEqual(
    diagMissingGraph.issues.some((i) => i.code === "RAIL_BLOB_MISSING_COURSE_GRAPH" && i.severity === "warn"),
    true
  );

  const diagFairyMissingConfig = arenaMod.inspectArenaTrackWiring({
    id: "fairy_R01",
    railBlobBytes,
    worldCourseGraph: warpWorldGraph,
  });
  assert.strictEqual(diagFairyMissingConfig.ok, false, "missing warpConfig on fairy_R01 must report ok=false");
  assert.strictEqual(diagFairyMissingConfig.warpMode, "deferred");
  assert.strictEqual(diagFairyMissingConfig.hasWarpConfig, false);
  assert.strictEqual(
    diagFairyMissingConfig.issues.some((i) => i.code === "WARPNEXT_MISSING_WARP_CONFIG" && i.severity === "error"),
    true
  );

  // Non-`fairy_*` portal tracks (e.g. `abyss_R01`, `mabi_R02`, `ice_R01`) MUST ALSO fail wiring when warpConfig is absent or empty
  const diagAbyssMissingConfig = arenaMod.inspectArenaTrackWiring({
    id: "abyss_R01",
    railBlobBytes,
    worldCourseGraph: warpWorldGraph,
  });
  assert.strictEqual(diagAbyssMissingConfig.ok, false, "abyss_R01 missing warpConfig must report ok=false");
  assert.strictEqual(diagAbyssMissingConfig.hasWarpConfig, false);
  assert.strictEqual(
    diagAbyssMissingConfig.issues.some((i) => i.code === "WARPNEXT_MISSING_WARP_CONFIG" && i.severity === "error"),
    true
  );

  const diagMalformedConfig = arenaMod.inspectArenaTrackWiring({
    id: "abyss_R01",
    railBlobBytes,
    worldCourseGraph: warpWorldGraph,
    warpConfig: {},
  });
  assert.strictEqual(diagMalformedConfig.ok, false, "warpConfig without string inType must fail wiring");

  // Explicit deferred cutaway config (`inType: ""`, e.g. `ice_R01` / `world_R05` / `abyss_R03`) passes cleanly
  const explicitDeferredWarpConfig = {
    inType: "",
    outType: "",
    outTime: 0,
    outFovAdjust: false,
    outFovBase: 0,
  };
  const diagCutawayClean = arenaMod.inspectArenaTrackWiring({
    id: "ice_R01",
    railBlobBytes,
    worldCourseGraph: warpWorldGraph,
    warpConfig: explicitDeferredWarpConfig,
  });
  assert.strictEqual(diagCutawayClean.ok, true);
  assert.strictEqual(diagCutawayClean.warpMode, "deferred");
  assert.strictEqual(diagCutawayClean.hasWarpConfig, true);
  assert.strictEqual(diagCutawayClean.issues.length, 0);

  const diagAbyssClean = arenaMod.inspectArenaTrackWiring({
    id: "abyss_R01",
    railBlobBytes,
    worldCourseGraph: warpWorldGraph,
    warpConfig: {
      inType: "fairy",
      outType: "fairy",
      outTime: 0,
      outFovAdjust: false,
      outFovBase: 1000,
    },
  });
  assert.strictEqual(diagAbyssClean.ok, true);
  assert.strictEqual(diagAbyssClean.warpMode, "fairy");
  assert.strictEqual(diagAbyssClean.hasWarpConfig, true);
  assert.strictEqual(diagAbyssClean.issues.length, 0);

  const diagFairyClean = arenaMod.inspectArenaTrackWiring({
    id: "fairy_R01",
    railBlobBytes,
    worldCourseGraph: warpWorldGraph,
    warpConfig: fairyWarpConfig,
  });
  assert.strictEqual(diagFairyClean.ok, true);
  assert.strictEqual(diagFairyClean.warpMode, "fairy");
  assert.strictEqual(diagFairyClean.hasWarpConfig, true);
  assert.strictEqual(diagFairyClean.issues.length, 0);

  // strictWiring: true fails closed with TRACK_WIRING_INVALID on incomplete portal wiring (including non-fairy_* tracks)
  await assert.rejects(
    async () => {
      const badEng = await arenaMod.createArenaEngine({
        engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
        engineSha256: wasmSha,
        strictWiring: true,
        quietWiringWarnings: true,
        backendContext: {
          purpose: "product",
          wasmBytes,
          sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
          expected: { sha256: wasmSha },
          kart: {
            id: "demo_kart",
            core: demoKart.core,
            runtime: demoKart.runtime,
            geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
          },
          track: {
            id: "abyss_R01",
            ktkzBytes: floor.ktkzBytes,
            sidecarBytes: floor.sidecarBytes,
            railBlobBytes,
            transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
            worldCourseGraph: warpWorldGraph,
            startPose,
          },
          query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
          ground: { enabled: true },
          race: { lapCount: 2 },
        },
      });
      await badEng.init();
    },
    (err) => err && err.code === "TRACK_WIRING_INVALID" && err.diagnostics && err.diagnostics.issues.length > 0
  );

  // strictWiring: true succeeds cleanly when explicit deferred cutaway warpConfig (`inType: ""`) is supplied
  const cutawayStrictEng = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    strictWiring: true,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "ice_R01",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
        worldCourseGraph: warpWorldGraph,
        warpConfig: explicitDeferredWarpConfig,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });
  await cutawayStrictEng.init();
  assert.strictEqual(cutawayStrictEng.getTrackWiringDiagnostics().ok, true);
  assert.strictEqual(cutawayStrictEng.getTrackWiringDiagnostics().warpMode, "deferred");
  cutawayStrictEng.dispose();

  // Non-strict mode allows initialization and exposes diagnostics via getTrackWiringDiagnostics()
  const nonStrictFairy = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    strictWiring: false,
    quietWiringWarnings: true,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "abyss_R01",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
        worldCourseGraph: warpWorldGraph,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });
  await nonStrictFairy.init();
  const nonStrictDiag = nonStrictFairy.getTrackWiringDiagnostics();
  assert.strictEqual(nonStrictDiag.ok, false);
  assert.strictEqual(nonStrictDiag.warpMode, "deferred");
  assert.strictEqual(
    nonStrictDiag.issues.some((i) => i.code === "WARPNEXT_MISSING_WARP_CONFIG"),
    true
  );
  nonStrictFairy.dispose();

  // Synthetic `fairy` portal execution: immediate teleport on entry step (zero 3000 ms block, preserves speed)
  const fairyEngine = await arenaMod.createArenaEngine({
    engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
    engineSha256: wasmSha,
    strictWiring: true,
    backendContext: {
      purpose: "product",
      wasmBytes,
      sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
      expected: { sha256: wasmSha },
      kart: {
        id: "demo_kart",
        core: demoKart.core,
        runtime: demoKart.runtime,
        geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
      },
      track: {
        id: "fairy_R01",
        ktkzBytes: floor.ktkzBytes,
        sidecarBytes: floor.sidecarBytes,
        railBlobBytes,
        transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
        worldCourseGraph: warpWorldGraph,
        warpConfig: fairyWarpConfig,
        startPose,
      },
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
      ground: { enabled: true },
      race: { lapCount: 2 },
    },
  });
  await fairyEngine.init();
  const fairyDiag = fairyEngine.getTrackWiringDiagnostics();
  assert.strictEqual(fairyDiag.ok, true);
  assert.strictEqual(fairyDiag.warpMode, "fairy");
  assert.strictEqual(fairyDiag.issues.length, 0);
  fairyEngine.reset({ immediateRelease: true });
  for (let i = 0; i < 15; i += 1) {
    fairyEngine.step(32, bits.UP);
  }
  const origFairyCurEl = fairyEngine.backend.currentCourseElement.bind(fairyEngine.backend);
  let injectFairyEl = true;
  fairyEngine.backend.currentCourseElement = () => (injectFairyEl ? 0 : origFairyCurEl());
  const fairyTeleportFrame = fairyEngine.step(32, bits.UP);
  injectFairyEl = false;
  assert.strictEqual(
    fairyEngine.isWarpBlockingAction(),
    false,
    "fairy portal must teleport immediately without entering 3000 ms deferred lock"
  );
  nearVec(
    fairyTeleportFrame.position,
    [0, 50.2, 0],
    1e-2,
    "fairy immediate portal must relocate kart to target exit pose on the trigger step"
  );
  assert.ok(
    fairyTeleportFrame.speedKmh > 10,
    `fairy immediate portal must preserve forward speed (got ${fairyTeleportFrame.speedKmh} km/h)`
  );
  fairyEngine.dispose();

  // 15. Sloped start-grid pre-GO settle auto-probe (`probeStandingGoSettleMs` / `probeStandingGoSettleMsAsync`),
  //     fail-closed `[2000, 10000]` ms bounds, strict `=== 0` (`0-ULP`) quaternion matching across
  //     `PublicFrameState` float64 + raw WASM float32 + antipodal `-q`, and `obstacleClock === 3000 ms` decoupling.
  {
    const buildSlopedTrack = (slopeY = 0.14, slopeX = 0.05) => {
      const minX = 0, maxX = 200, minY = 0, maxY = 400;
      const zAt = (x, y) => (y - 200) * slopeY + (x - 100) * slopeX;
      const vertices = [
        [minX, minY, zAt(minX, minY), 0, 0],
        [maxX, minY, zAt(maxX, minY), 0, 0],
        [maxX, maxY, zAt(maxX, maxY), 0, 0],
        [minX, maxY, zAt(minX, maxY), 0, 0],
      ];
      const zs = vertices.map((v) => v[2]);
      const minZ = Math.min(...zs) - 2;
      const maxZ = Math.max(...zs) + 10;
      const indices = [0, 1, 2, 0, 2, 3];
      const bytes = 44 + 204 + vertices.length * 20 + indices.length * 4;
      const raw = Buffer.alloc(bytes);
      raw.write("KTRK", 0, "ascii");
      raw.writeUInt32LE(2, 4);
      raw.writeUInt32LE(1, 8);
      raw.writeUInt32LE(4, 12);
      raw.writeUInt32LE(2, 16);
      const bMin = [minX, minY, minZ];
      const bMax = [maxX, maxY, maxZ];
      for (let axis = 0; axis < 3; axis += 1) {
        raw.writeFloatLE(bMin[axis], 20 + axis * 4);
        raw.writeFloatLE(bMax[axis], 32 + axis * 4);
      }
      let off = 44;
      raw.write("ARENA_SLOPE_0", off, 48, "ascii");
      raw.write("arena_slope", off + 96, 96, "ascii");
      raw.writeUInt32LE(1, off + 192);
      raw.writeUInt32LE(4, off + 196);
      raw.writeUInt32LE(6, off + 200);
      off += 204;
      for (const v of vertices) {
        for (let c = 0; c < 5; c += 1) {
          raw.writeFloatLE(v[c], off);
          off += 4;
        }
      }
      for (const idx of indices) {
        raw.writeUInt32LE(idx, off);
        off += 4;
      }
      const entry = {
        id: "arena_slope",
        ktkz: "tracks/arena_slope.ktkz",
        textures: null,
        archive: null,
        meshCount: 1,
        vertexCount: 4,
        triangleCount: 2,
        collidableMeshCount: 1,
        bounds: { min: bMin, max: bMax },
        cMin: [minX, minY, 0],
        cMax: [maxX, maxY, maxZ],
        cGroundZ: 0,
        mirrorX: false,
      };
      const sidecarBytes = trackCodec.buildTrackSidecar({
        trackId: entry.id,
        entry,
        properties: null,
        meshProperties: [],
        railBlob: null,
        playable: true,
        isDefault: true,
      }).bytes;
      return { ktkzBytes: wrapKtkz(raw), sidecarBytes };
    };

    const sloped = buildSlopedTrack();
    const animatedObs = {
      version: 1,
      staticMeshIndices: [0],
      geometries: [
        {
          positions: [130, 250, 0, 140, 250, 0, 135, 250, 5],
          indices: [0, 1, 2],
        },
      ],
      obstacles: [
        {
          name: "anim_gate",
          animated: true,
          root: {
            kind: "mesh",
            name: "anim_gate_mesh",
            geoId: 0,
            collidable: true,
            visible: true,
            transform: { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], s: [1, 1, 1] },
            anim: {
              startMs: 0,
              endMs: 5000,
              cycleType: 0,
              trans: {
                kind: 1,
                startMs: 0,
                endMs: 5000,
                keys: [0, 0, 0, 0, 5000, 0, 0, 10],
              },
            },
          },
        },
      ],
    };
    const slopedPose = {
      position: [0, 50, 12],
      orientation: [1, 0, 0, 0],
      velocity: [0, 0, 0],
      right: [1, 0, 0],
      up: [0, 0, 1],
      forward: [0, -1, 0],
      bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    };
    Object.defineProperty(slopedPose, "groundSnapCoursePlane", {
      value: true,
      enumerable: false,
      configurable: true,
    });

    const slopeEng = await arenaMod.createArenaEngine({
      engineId: arenaMod.ARENA_ENGINE_IDS.PRIMARY,
      engineSha256: wasmSha,
      backendContext: {
        purpose: "product",
        wasmBytes,
        sha256: (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
        expected: { sha256: wasmSha },
        kart: {
          id: "demo_kart",
          core: demoKart.core,
          runtime: demoKart.runtime,
          geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        track: {
          id: "arena_slope",
          ktkzBytes: sloped.ktkzBytes,
          sidecarBytes: sloped.sidecarBytes,
          obsData: animatedObs,
          transform: { centerX: 100, centerY: 200, groundZ: 0, mirrorX: false },
          startPose: slopedPose,
        },
        query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
        ground: { enabled: true },
        race: { lapCount: 2 },
      },
    });
    await slopeEng.init();

    // Bounds validation fail-closed checks
    assert.throws(
      () => slopeEng.reset({ standingGoTemplate: true, preGoSettleMs: 1999 }),
      /preGoSettleMs/
    );
    assert.throws(
      () => slopeEng.reset({ standingGoTemplate: true, preGoSettleMs: 10001 }),
      /preGoSettleMs/
    );
    assert.throws(
      () => slopeEng.reset({ standingGoTemplate: true, preGoSettleMs: 3000.5 }),
      /preGoSettleMs/
    );
    assert.throws(
      () => slopeEng.backend.reset({ immediateRelease: true, preGoSettleMs: 3000 }),
      /preGoSettleMs/
    );

    // Sample reference GO quaternions across Tier 0 (3000), Tier 1 (7000), Tier 2 even (5432), Tier 2 odd (5433)
    const sampleSettle = (ms) => {
      const pub = slopeEng.reset({ startPose: slopedPose, standingGoTemplate: true, seedStartLine: true, preGoSettleMs: ms });
      const rawOri = slopeEng.backend.snapshot().orientation.slice();
      const obsSnap = slopeEng.getDynamicWorld({ includeObstacleTriangles: true });
      return { pub, rawOri, obsSnap };
    };
    const s3000 = sampleSettle(3000);
    const s7000 = sampleSettle(7000);
    const s5432 = sampleSettle(5432);
    const s5433 = sampleSettle(5433);

    // Obstacle clock at GO must remain strictly identical (3000 ms) regardless of preGoSettleMs when sceneClockAtGoMs is omitted!
    assert.deepStrictEqual(
      s7000.obsSnap,
      s3000.obsSnap,
      "dynamic obstacle transform at GO must stay locked to 3000 ms phase when preGoSettleMs = 7000 and sceneClockAtGoMs is omitted"
    );
    assert.deepStrictEqual(
      s5432.obsSnap,
      s3000.obsSnap,
      "dynamic obstacle transform at GO must stay locked to 3000 ms phase when preGoSettleMs = 5432 and sceneClockAtGoMs is omitted"
    );

    // Explicit sceneClockAtGoMs validation + phase shift check
    assert.throws(
      () => slopeEng.reset({ immediateRelease: true, sceneClockAtGoMs: 7000 }),
      /sceneClockAtGoMs/
    );
    assert.throws(
      () => slopeEng.reset({ standingGoTemplate: true, sceneClockAtGoMs: -1 }),
      /sceneClockAtGoMs/
    );
    assert.throws(
      () => slopeEng.reset({ standingGoTemplate: true, sceneClockAtGoMs: 10001 }),
      /sceneClockAtGoMs/
    );
    assert.throws(
      () => slopeEng.reset({ standingGoTemplate: true, sceneClockAtGoMs: 3000.5 }),
      /sceneClockAtGoMs/
    );
    slopeEng.reset({
      startPose: slopedPose,
      standingGoTemplate: true,
      seedStartLine: true,
      preGoSettleMs: 7000,
      sceneClockAtGoMs: 4500,
    });
    const obsAt4500 = slopeEng.getDynamicWorld({ includeObstacleTriangles: true });
    assert.strictEqual(obsAt4500.timeMs, 4500, "explicit sceneClockAtGoMs must seed obstacle clock at GO");
    assert.notDeepStrictEqual(
      obsAt4500,
      s3000.obsSnap,
      "animated obstacle snapshot at sceneClockAtGoMs=4500 must advance from 3000 ms phase"
    );

    // Both PublicFrameState float64 orientation, antipodal -q, and raw WASM float32 orientation must yield strict === 0
    assert.strictEqual(arenaMod.computeSettleQuatChordError(s7000.rawOri, s7000.pub.orientation), 0);
    assert.strictEqual(
      arenaMod.computeSettleQuatChordError(
        s7000.rawOri,
        s7000.pub.orientation.map((v) => -v)
      ),
      0
    );
    assert.strictEqual(arenaMod.computeSettleQuatChordError(s7000.rawOri, s7000.rawOri), 0);

    // Sync probe across Tier 0, Tier 1, Tier 2 even, Tier 2 odd
    const p0 = arenaMod.probeStandingGoSettleMs({
      engine: slopeEng,
      startPose: slopedPose,
      seedStartLine: true,
      refGoQuatWxyz: s3000.pub.orientation,
    });
    assert.strictEqual(p0.preGoSettleMs, 3000);
    assert.strictEqual(p0.tier, "tier0-exact");
    assert.strictEqual(p0.chordErr, 0);
    assert.strictEqual(p0.matched, true);

    const p1 = arenaMod.probeStandingGoSettleMs({
      engine: slopeEng,
      startPose: slopedPose,
      seedStartLine: true,
      refGoQuatWxyz: s7000.pub.orientation.map((v) => -v),
    });
    assert.strictEqual(p1.preGoSettleMs, 7000);
    assert.strictEqual(p1.tier, "tier1-exact");
    assert.strictEqual(p1.chordErr, 0);
    assert.strictEqual(p1.matched, true);
    assert.deepStrictEqual(p1.initialFrame.orientation, s7000.pub.orientation);

    const p2Even = arenaMod.probeStandingGoSettleMs({
      engine: slopeEng,
      startPose: slopedPose,
      seedStartLine: true,
      refGoQuatWxyz: s5432.rawOri,
    });
    assert.strictEqual(p2Even.chordErr, 0);
    assert.strictEqual(p2Even.matched, true);
    assert.deepStrictEqual(p2Even.initialFrame.orientation, s5432.pub.orientation);

    const p2Odd = await arenaMod.probeStandingGoSettleMsAsync({
      engine: slopeEng,
      startPose: slopedPose,
      seedStartLine: true,
      refGoQuatWxyz: s5433.pub.orientation,
      yieldBudgetMs: 1,
    });
    assert.strictEqual(p2Odd.chordErr, 0);
    assert.strictEqual(p2Odd.matched, true);
    assert.deepStrictEqual(p2Odd.initialFrame.orientation, s5433.pub.orientation);

    // Unmatched placeholder identity quaternion [1, 0, 0, 0] on a steep slope must reject cleanly to 3000 ms
    const pPlaceholder = arenaMod.probeStandingGoSettleMs({
      engine: slopeEng,
      startPose: slopedPose,
      seedStartLine: true,
      refGoQuatWxyz: [1, 0, 0, 0],
    });
    assert.strictEqual(pPlaceholder.preGoSettleMs, 3000);
    assert.strictEqual(pPlaceholder.matched, false);
    assert.deepStrictEqual(pPlaceholder.initialFrame.orientation, s3000.pub.orientation);

    slopeEng.dispose();
  }

  console.log(
    "PASS test-arena-engine-adapter (Z-up<->Y-up bijection, BYOA translation, KartSim BYOE, live rekart_phys WASM + fast-step 0-ULP parity + auto-grant + respawn lock + warpnext/fairy + wiring diagnostics + t_{i-1} obstacle clock + standing-GO startBoost + slope T* settle auto-probe + Charger fc8=1.8 HUD parity + queries + rail/obstacles, separate leaderboards)"
  );
}

main().catch((err) => {
  console.error("FAIL test-arena-engine-adapter:", err);
  process.exit(1);
});
