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
      query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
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
  near(primary.vehicleSpec.geometry.halfHeight, 0.42, 1e-5, "vehicleSpec halfHeight (0.7 * f220)");
  nearVec(primary.vehicleSpec.halfExtents, [0.754264, 1.095991, 0.42], 1e-5, "vehicleSpec halfExtents");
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
      query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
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
  near(primaryOverride.vehicleSpec.geometry.halfHeight, 0.7, 1e-5, "halfHeight matches 0.7 * f220");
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
      query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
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
        query: { f218: 1.0, f21C: 1.0, f220: 0.6 },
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
    engFast.backend.grantGaugeItem();
    engSlow.backend.grantGaugeItem();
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

  console.log(
    "PASS test-arena-engine-adapter (Z-up<->Y-up bijection, BYOA translation, KartSim BYOE, live rekart_phys WASM + fast-step 0-ULP parity + queries + rail/obstacles, separate leaderboards)"
  );
}

main().catch((err) => {
  console.error("FAIL test-arena-engine-adapter:", err);
  process.exit(1);
});
