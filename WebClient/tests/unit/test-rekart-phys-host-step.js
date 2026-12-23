#!/usr/bin/env node
"use strict";

/*
 * Contract & state-transition suite for `public/engine/rekart-phys-host-step.js`.
 *
 * Zero external dependencies, desensitize-clean (included in release-export
 * ARENA_UNIT_TESTS). Exercises every helper, branch, policy, and live-WASM
 * integration of the shared host-step state machine:
 *   1. `normalizeItemInventoryMax` & `hasWarpnextElements`
 *   2. `createObstacleClock` & `runObstacleClockStep` (`t_{i-1}` ordering)
 *   3. `configureCourse` (worldCourseGraph, courseGraph+transform, floorGraph,
 *      trackMinZ, legacyFallback, null reset, getters/setters)
 *   4. `applyCallerLockOverlay` (warp lock, finish lock, bit-preserving clear,
 *      no-op baseline preservation, includeFinishLock1C0=false)
 *   5. `beginStep` (setAutoResetEnabled, setResetLock, grantGaugeItem,
 *      skipGrant, actionBlocked, canUseFastPath)
 *   6. `finishStep` unconditional 3-latch drain + core/external finish priority
 *      & cancellation of active warp/respawn
 *   7. `finishStep` 4 s `warpnext` & fairy immediate warp, warpPose fallback to
 *      respawn, warpPose failure cleanup, element dedup & re-entry, warp vs
 *      respawn priority
 *   8. `finishStep` 1 s respawn across all 7 triggers (fall bypass, reset-surface,
 *      reset-gate, off-track, auto-reset, press-reset, extraResetReason),
 *      `fail-closed` vs `delegate` restore failure policies, `lastValidCourseElement`
 *      fallback, inactive-stage fall option, `requireWorldGraphForRespawn`
 *   9. `requestManualReset` & `triggerCourseReset` (released/finishLocked/warp/
 *      cooldown/no-pose/fallback-pose/bypassCooldown/consumeIfBlocked)
 *  10. Live `rekart_phys.wasm` integration: post-finish `finishLock1C0` active
 *      braking + throttle block + clean unlock, plus warp lock round-trip.
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { pathToFileURL } = require("node:url");

const WEBCLIENT = path.resolve(__dirname, "..", "..");
const WASM_PATH = path.join(WEBCLIENT, "public", "assets", "rekart_phys.wasm");
const DEMO_KART_PATH = path.join(WEBCLIENT, "public", "assets", "demo-pack", "karts", "demo_kart.json");

function makeSampleRawGraph({ withWarp = true, withResetGate = true, z = 0 } = {}) {
  return {
    startElementId: 0,
    elements: [
      {
        id: 0,
        name: "straight",
        next: [1],
        prev: [2],
        path: [
          [0, 0, z, 0, 1, 0, 0, 0, 1],
          [0, 50, z, 0, 1, 0, 0, 0, 1],
        ],
      },
      {
        id: 1,
        name: withWarp ? "warpnext" : "mid",
        next: [2],
        prev: [0],
        path: [
          [0, 50, z, 0, 1, 0, 0, 0, 1],
          [0, 100, z, 0, 1, 0, 0, 0, 1],
        ],
      },
      {
        id: 2,
        name: "dest",
        next: [0],
        prev: [1],
        path: [
          [0, 100, z, 0, 1, 0, 0, 0, 1],
          [0, 150, z, 0, 1, 0, 0, 0, 1],
        ],
      },
    ],
    resetTriangles: withResetGate
      ? [
          [
            [-10, 60, z - 5],
            [10, 60, z - 5],
            [0, 60, z + 15],
          ],
        ]
      : [],
  };
}

function makeMockBackend(overrides = {}) {
  const calls = {
    autoReset: [],
    resetLock: [],
    settleResetGauge: [],
    grant: 0,
    itemCap: [],
    pressDrain: 0,
    surfaceDrain: 0,
    offTrackDrain: 0,
    pollAutoReset: [],
    warpPose: [],
    respawn: [],
  };
  const state = {
    pressReset: false,
    resetSurface: false,
    offTrack: false,
    autoResetHit: false,
    courseElement: 0,
    warpOk: true,
    respawnOk: true,
    hasWarpPose: true,
    resetLocked: false,
  };
  const backend = {
    _calls: calls,
    _state: state,
    setAutoResetEnabled(v) {
      calls.autoReset.push(Boolean(v));
    },
    setResetLock(v) {
      state.resetLocked = Boolean(v);
      calls.resetLock.push(Boolean(v));
      return state.resetLocked;
    },
    resetLock() {
      return state.resetLocked;
    },
    settleResetGauge(manual) {
      calls.settleResetGauge.push(Boolean(manual));
      return true;
    },
    grantGaugeItem() {
      calls.grant += 1;
    },
    setItemInventoryMax(cap) {
      calls.itemCap.push(cap);
      return { ok: true, applied: true, max: cap };
    },
    consumePressReset() {
      calls.pressDrain += 1;
      const hit = state.pressReset;
      state.pressReset = false;
      return hit;
    },
    consumeResetSurface() {
      calls.surfaceDrain += 1;
      const hit = state.resetSurface;
      state.resetSurface = false;
      return hit;
    },
    consumeOffTrackLatch610() {
      calls.offTrackDrain += 1;
      const hit = state.offTrack;
      state.offTrack = false;
      return hit;
    },
    pollAutoReset(timeMs, throttle, reverse, flag, airborne) {
      calls.pollAutoReset.push({ timeMs, throttle, reverse, flag, airborne });
      const hit = state.autoResetHit;
      state.autoResetHit = false;
      return hit;
    },
    currentCourseElement() {
      return state.courseElement;
    },
    respawn(pose) {
      calls.respawn.push(pose);
      return { ok: state.respawnOk };
    },
    ...overrides,
  };
  if (state.hasWarpPose && overrides.warpPose === undefined) {
    backend.warpPose = (pose, opts) => {
      calls.warpPose.push({ pose, opts });
      return { ok: state.warpOk };
    };
  }
  return backend;
}

function wrapKtkz(raw) {
  const compressed = zlib.deflateRawSync(raw);
  const container = Buffer.alloc(8 + compressed.length);
  container.write("KTKZ", 0, "ascii");
  container.writeUInt32LE(raw.length, 4);
  compressed.copy(container, 8);
  return new Uint8Array(container);
}

function buildSyntheticFloorTrack(trackCodec) {
  const minX = 0, maxX = 200, minY = 0, maxY = 400, groundZ = 0;
  const vertices = [
    [minX, minY, groundZ, 0, 0],
    [maxX, minY, groundZ, 0, 0],
    [maxX, maxY, groundZ, 0, 0],
    [minX, maxY, groundZ, 0, 0],
  ];
  const indices = [0, 1, 2, 0, 2, 3];
  const raw = Buffer.alloc(44 + 204 + vertices.length * 20 + indices.length * 4);
  raw.write("KTRK", 0, "ascii");
  raw.writeUInt32LE(2, 4);
  raw.writeUInt32LE(1, 8);
  raw.writeUInt32LE(4, 12);
  raw.writeUInt32LE(2, 16);
  const bMin = [minX, minY, groundZ];
  const bMax = [maxX, maxY, groundZ];
  for (let axis = 0; axis < 3; axis += 1) {
    raw.writeFloatLE(bMin[axis], 20 + axis * 4);
    raw.writeFloatLE(bMax[axis], 32 + axis * 4);
  }
  let off = 44;
  raw.write("HOST_FLOOR_0", off, 48, "ascii");
  raw.write("host_floor", off + 96, 96, "ascii");
  raw.writeUInt32LE(1, off + 192);
  raw.writeUInt32LE(4, off + 196);
  raw.writeUInt32LE(6, off + 200);
  off += 204;
  for (const v of vertices) {
    for (let i = 0; i < 5; i += 1) {
      raw.writeFloatLE(v[i], off);
      off += 4;
    }
  }
  for (const idx of indices) {
    raw.writeUInt32LE(idx, off);
    off += 4;
  }
  const entry = {
    id: "host_floor",
    ktkz: "tracks/host_floor.ktkz",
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
}

async function main() {
  const hostMod = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "rekart-phys-host-step.js")).href
  );
  const courseMod = await import(
    pathToFileURL(path.join(WEBCLIENT, "public", "engine", "rekart-phys-course-actions.js")).href
  );
  const {
    DEFAULT_ITEM_INVENTORY_MAX,
    MIN_ITEM_INVENTORY_MAX,
    MAX_ITEM_INVENTORY_MAX,
    normalizeItemInventoryMax,
    hasWarpnextElements,
    createObstacleClock,
    runObstacleClockStep,
    createKartHostStepController,
  } = hostMod;
  const { REKART_PHYS_BOOST_FLAG_CONTROL_LOCK, courseGraphToWorld } = courseMod;
  const makeSampleWorldGraph = (opts) =>
    courseGraphToWorld(makeSampleRawGraph(opts), { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false });

  // 1. normalizeItemInventoryMax & hasWarpnextElements
  {
    assert.strictEqual(DEFAULT_ITEM_INVENTORY_MAX, 2);
    assert.strictEqual(MIN_ITEM_INVENTORY_MAX, 1);
    assert.strictEqual(MAX_ITEM_INVENTORY_MAX, 255);
    assert.strictEqual(normalizeItemInventoryMax(1), 1);
    assert.strictEqual(normalizeItemInventoryMax(3), 3);
    assert.strictEqual(normalizeItemInventoryMax(255), 255);
    assert.strictEqual(normalizeItemInventoryMax("4"), 4);
    assert.strictEqual(normalizeItemInventoryMax(0), 2);
    assert.strictEqual(normalizeItemInventoryMax(-5), 2);
    assert.strictEqual(normalizeItemInventoryMax(256), 2);
    assert.strictEqual(normalizeItemInventoryMax(2.5), 2);
    assert.strictEqual(normalizeItemInventoryMax(NaN), 2);
    assert.strictEqual(normalizeItemInventoryMax(null), 2);
    assert.strictEqual(normalizeItemInventoryMax(undefined), 2);
    assert.strictEqual(normalizeItemInventoryMax(""), 2);
    assert.strictEqual(normalizeItemInventoryMax(true), 2);
    assert.strictEqual(normalizeItemInventoryMax(false), 2);
    assert.strictEqual(normalizeItemInventoryMax(0, 5), 5);
    assert.strictEqual(normalizeItemInventoryMax(0, 999), 2);

    assert.strictEqual(hasWarpnextElements(null), false);
    assert.strictEqual(hasWarpnextElements({ elements: [] }), false);
    assert.strictEqual(hasWarpnextElements({ elements: [{ name: "straight" }] }), false);
    assert.strictEqual(hasWarpnextElements({ elements: [{ name: "warpnext" }] }), true);
    assert.strictEqual(hasWarpnextElements({ elements: [{ name: "warpnext:in:next" }] }), true);
  }

  // 2. createObstacleClock & runObstacleClockStep
  {
    const clock = createObstacleClock(3000);
    assert.strictEqual(clock.timeMs, 3000);
    assert.strictEqual(clock.lastEvalMs, 3000);
    const order = [];
    const r1 = runObstacleClockStep(clock, 32, {
      syncMovable: (t) => order.push(`movable:${t}`),
      stepCore: () => {
        order.push("core");
        return "step-ok";
      },
      syncObstacles: (t) => order.push(`obstacles:${t}`),
    });
    assert.deepStrictEqual(order, ["movable:3000", "core", "obstacles:3000"]);
    assert.strictEqual(r1.evalMs, 3000);
    assert.strictEqual(r1.nextTimeMs, 3032);
    assert.strictEqual(r1.stepResult, "step-ok");
    assert.strictEqual(clock.lastEvalMs, 3000);
    assert.strictEqual(clock.timeMs, 3032);

    // hasRuntime=false skips obstacle syncs and preserves clock.
    order.length = 0;
    const r2 = runObstacleClockStep(clock, 16, {
      hasRuntime: false,
      syncMovable: () => order.push("bad-m"),
      stepCore: () => order.push("core-only"),
      syncObstacles: () => order.push("bad-o"),
    });
    assert.deepStrictEqual(order, ["core-only"]);
    assert.strictEqual(r2.evalMs, 3032);
    assert.strictEqual(clock.timeMs, 3032);

    // reset & invalid inputs
    assert.strictEqual(clock.reset(0), 0);
    assert.strictEqual(clock.timeMs, 0);
    assert.strictEqual(clock.lastEvalMs, 0);
    assert.strictEqual(clock.reset("bad"), 0);
    const fallbackClock = createObstacleClock("bad");
    assert.strictEqual(fallbackClock.timeMs, 0);
    const nullClockRes = runObstacleClockStep(null, -5, {});
    assert.strictEqual(nullClockRes.evalMs, 0);
    assert.strictEqual(nullClockRes.nextTimeMs, 0);
  }

  // 3. configureCourse + property accessors + setItemInventoryMax
  {
    const ctrl = createKartHostStepController({
      restoreFailurePolicy: "invalid-fallback",
      itemInventoryMax: 3,
    });
    assert.strictEqual(ctrl.getItemInventoryMax(), 3);
    const b = makeMockBackend();
    assert.strictEqual(ctrl.setItemInventoryMax(256, b), true);
    assert.strictEqual(ctrl.getItemInventoryMax(), 2);
    assert.deepStrictEqual(b._calls.itemCap, [2]);
    assert.strictEqual(ctrl.setItemInventoryMax(5), true);
    assert.strictEqual(ctrl.getItemInventoryMax(), 5);
    assert.strictEqual(ctrl.applyItemInventoryCap(null), false);

    // null config resets to defaults
    const emptyCfg = ctrl.configureCourse(null);
    assert.strictEqual(emptyCfg.worldCourseGraph, null);
    assert.strictEqual(emptyCfg.hasWarpEdges, false);
    assert.strictEqual(emptyCfg.fallRespawnZ, -30);

    // courseGraph + transform (web-mirrored groundZ)
    const rawGraph = makeSampleRawGraph({ withWarp: true, z: 20 });
    const transformed = ctrl.configureCourse({
      courseGraph: rawGraph,
      transform: { centerX: 0, centerY: 0, groundZ: 20, mirrorX: false },
      warpConfig: { immediate: false },
    });
    assert.ok(transformed.worldCourseGraph);
    assert.strictEqual(transformed.hasWarpEdges, true);
    assert.strictEqual(ctrl.hasWarpEdges, true);
    assert.strictEqual(ctrl.getCourseFloorZ(), 0);
    assert.strictEqual(ctrl.getFallRespawnZ(), -25);
    assert.strictEqual(ctrl.lastValidCourseElement, 0);

    // worldCourseGraph + floorGraph + trackMinZ + legacyFallback
    const deepCfg = ctrl.configureCourse({
      worldCourseGraph: makeSampleWorldGraph({ withWarp: false, z: -40 }),
      trackMinZ: -50,
      groundZ: 0,
      legacyFallback: false,
    });
    assert.strictEqual(deepCfg.hasWarpEdges, false);
    assert.strictEqual(deepCfg.courseFloorZ, -40);
    assert.strictEqual(deepCfg.fallRespawnZ, -45);

    // setters & getters mirror cleanly
    ctrl.courseFloorZ = -10;
    assert.strictEqual(ctrl.courseFloorZ, -10);
    assert.strictEqual(ctrl.fallRespawnZ, -15);
    ctrl.courseFloorZ = "bad";
    assert.strictEqual(ctrl.courseFloorZ, 0);
    ctrl.fallRespawnZ = -77;
    assert.strictEqual(ctrl.fallRespawnZ, -77);
    ctrl.fallRespawnZ = NaN;
    assert.strictEqual(ctrl.fallRespawnZ, -77);
    ctrl.lastWarpElementId = 7;
    assert.strictEqual(ctrl.lastWarpElementId, 7);
    ctrl.lastWarpElementId = "bad";
    assert.strictEqual(ctrl.lastWarpElementId, null);
    ctrl.lastCourseResetPos = [1, 2, 3];
    assert.deepStrictEqual(ctrl.lastCourseResetPos, [1, 2, 3]);
    ctrl.lastCourseResetPos = null;
    assert.strictEqual(ctrl.lastCourseResetPos, null);
    ctrl.lastValidCourseElement = 2;
    assert.strictEqual(ctrl.lastValidCourseElement, 2);
    ctrl.lastValidCourseElement = -1;
    assert.strictEqual(ctrl.lastValidCourseElement, null);
    ctrl.lock1C0Written = true;
    assert.strictEqual(ctrl.lock1C0Written, true);
    ctrl.fairyFovRamp = { active: true };
    assert.deepStrictEqual(ctrl.fairyFovRamp, { active: true });
    ctrl.raceFinished = true;
    assert.strictEqual(ctrl.raceFinished, true);
    assert.strictEqual(ctrl.isFinished(), true);
    ctrl.raceFinished = false;
    assert.strictEqual(ctrl.isFinished(), false);
    ctrl.worldCourseGraph = null;
    assert.strictEqual(ctrl.worldCourseGraph, null);
    assert.strictEqual(ctrl.lastValidCourseElement, null);
    ctrl.configureWarp({ immediate: true });
    ctrl.resetWarp({ clearLockWritten: true });
    assert.strictEqual(ctrl.lock1C0Written, false);
    ctrl.resetRespawn(b);
    assert.strictEqual(b._calls.resetLock[b._calls.resetLock.length - 1], false);
  }

  // 4. applyCallerLockOverlay & beginStep
  {
    const ctrl = createKartHostStepController({ includeFinishLock1C0: true });
    const baseData = { SPEED_KMH: 100, RESERVED_FLAG_0: 0x04, RESERVED_FLAG_1: 0x08 };
    // Normal frame returns exact reference without adding lock keys.
    assert.strictEqual(ctrl.applyCallerLockOverlay(baseData), baseData);
    assert.strictEqual(ctrl.applyCallerLockOverlay(null), null);
    assert.strictEqual(ctrl.isLock1C0ActiveOrPending(), false);

    // Finish lock writes AUX_BLOCKED + preserves other RESERVED_FLAG bits.
    const lockedData = ctrl.applyCallerLockOverlay(baseData, { finishLocked: true });
    assert.notStrictEqual(lockedData, baseData);
    assert.strictEqual(lockedData.AUX_BLOCKED, 1);
    assert.strictEqual(lockedData.RESERVED_FLAG_0, 0x04 | REKART_PHYS_BOOST_FLAG_CONTROL_LOCK);
    assert.strictEqual(lockedData.RESERVED_FLAG_1, 0x08 | REKART_PHYS_BOOST_FLAG_CONTROL_LOCK);
    assert.strictEqual(ctrl.lock1C0Written, true);
    assert.strictEqual(ctrl.isLock1C0ActiveOrPending(false), true);

    // Next unlocked frame clears only CONTROL_LOCK bit and sets AUX_BLOCKED = 0.
    const clearedData = ctrl.applyCallerLockOverlay(baseData, { finishLocked: false });
    assert.strictEqual(clearedData.AUX_BLOCKED, 0);
    assert.strictEqual(clearedData.RESERVED_FLAG_0, 0x04);
    assert.strictEqual(clearedData.RESERVED_FLAG_1, 0x08);
    assert.strictEqual(ctrl.lock1C0Written, false);
    assert.strictEqual(ctrl.isLock1C0ActiveOrPending(false), false);

    // includeFinishLock1C0: false ignores finishLocked for 1C0 overlay.
    const noFinishLock = createKartHostStepController({ includeFinishLock1C0: false });
    assert.strictEqual(noFinishLock.applyCallerLockOverlay(baseData, { finishLocked: true }), baseData);

    // beginStep verifies autoReset, setResetLock, grantGaugeItem, skipGrant, canUseFastPath.
    const b = makeMockBackend();
    const preNormal = ctrl.beginStep(b, { activeRaceStage: true });
    assert.strictEqual(preNormal.actionBlocked, false);
    assert.strictEqual(preNormal.canUseFastPath, true);
    assert.deepStrictEqual(b._calls.autoReset, [true]);
    assert.strictEqual(b._calls.grant, 1);

    const preSkipGrant = ctrl.beginStep(b, { activeRaceStage: false, skipGrant: true });
    assert.strictEqual(preSkipGrant.actionBlocked, false);
    assert.strictEqual(b._calls.autoReset[b._calls.autoReset.length - 1], false);
    assert.strictEqual(b._calls.grant, 1);

    const preFin = ctrl.beginStep(b, { finishLocked: true });
    assert.strictEqual(preFin.finishLocked, true);
    assert.strictEqual(preFin.lock1C0, true);
    assert.strictEqual(preFin.actionBlocked, true);
    assert.strictEqual(preFin.canUseFastPath, false);
    assert.strictEqual(b._calls.autoReset[b._calls.autoReset.length - 1], false);
    assert.strictEqual(b._calls.grant, 1);
    ctrl.applyCallerLockOverlay(baseData); // sees stepFinishLocked=true from beginStep!
    assert.strictEqual(ctrl.lock1C0Written, true);

    // Next unlocked step still sees lock1C0Written=true -> canUseFastPath=false until cleared.
    const preRecover = ctrl.beginStep(b, { finishLocked: false });
    assert.strictEqual(preRecover.lock1C0, false);
    assert.strictEqual(preRecover.canUseFastPath, false);
    ctrl.applyCallerLockOverlay(baseData); // clears lock1C0Written
    assert.strictEqual(ctrl.lock1C0Written, false);
    const preFastBack = ctrl.beginStep(b, { finishLocked: false });
    assert.strictEqual(preFastBack.canUseFastPath, true);
  }

  // 5. finishStep unconditional 3-latch drain + core finish & external finish cancellation
  {
    const ctrl = createKartHostStepController({ restoreFailurePolicy: "fail-closed" });
    ctrl.configureCourse({ worldCourseGraph: makeSampleWorldGraph({ withWarp: true }) });
    const b = makeMockBackend();

    // Null guard
    assert.strictEqual(ctrl.finishStep(null, null).poseJumped, false);

    // Pre-GO still drains all 3 latches and does not trigger respawn.
    b._state.pressReset = true;
    b._state.resetSurface = true;
    b._state.offTrack = true;
    const preGoRes = ctrl.finishStep(
      b,
      { position: [0, 10, 0], timeMs: 0, grounded: true, finished: false, released: false, courseElementId: 0 },
      { dtMs: 32 },
    );
    assert.strictEqual(b._calls.pressDrain, 1);
    assert.strictEqual(b._calls.surfaceDrain, 1);
    assert.strictEqual(b._calls.offTrackDrain, 1);
    assert.strictEqual(preGoRes.events.length, 0);
    assert.strictEqual(ctrl.isRespawnLocked(), false);

    // Trigger respawn + warp, then core finish cancels BOTH and disables auto-reset.
    b._state.courseElement = 1;
    ctrl.finishStep(
      b,
      { position: [0, 55, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.strictEqual(ctrl.isWarpBlockingAction(), true);
    ctrl.respawnSequencer.trigger("fall", { bypassCooldown: true });
    b._state.offTrack = true;
    const finRes = ctrl.finishStep(
      b,
      { position: [0, 60, 0], timeMs: 64, grounded: true, finished: true, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.strictEqual(finRes.finishTriggered, true);
    assert.strictEqual(ctrl.isFinished(), true);
    assert.strictEqual(ctrl.isWarpBlockingAction(), false);
    assert.strictEqual(ctrl.isRespawnLocked(), false);
    assert.strictEqual(b._state.offTrack, false, "off-track latch drained on finish frame");
    assert.strictEqual(b._calls.autoReset[b._calls.autoReset.length - 1], false);
    assert.strictEqual(b._calls.resetLock[b._calls.resetLock.length - 1], false);
    assert.deepStrictEqual(
      finRes.events.map((e) => e.type),
      ["respawn-cancelled", "warp-cancelled", "finished"],
    );

    // Repeat core finish does not re-emit "finished".
    const finRes2 = ctrl.finishStep(
      b,
      { position: [0, 65, 0], timeMs: 96, grounded: true, finished: true, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.strictEqual(finRes2.finishTriggered, false);
    assert.strictEqual(finRes2.events.length, 0);

    // External finishLocked cancels active warp & respawn even if frameView.finished is false.
    ctrl.reset(b);
    b._state.courseElement = 1;
    ctrl.finishStep(
      b,
      { position: [0, 55, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    ctrl.respawnSequencer.trigger("fall", { bypassCooldown: true });
    const extFinRes = ctrl.finishStep(
      b,
      { position: [0, 60, 0], timeMs: 64, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32, finishLocked: true },
    );
    assert.deepStrictEqual(
      extFinRes.events.map((e) => e.type),
      ["warp-cancelled", "respawn-cancelled"],
    );
    assert.strictEqual(ctrl.isWarpBlockingAction(), false);
    assert.strictEqual(ctrl.isRespawnLocked(), false);
  }

  // 6. finishStep 4 s warpnext + fairy immediate warp + fallback & failure paths
  {
    const ctrl = createKartHostStepController({ restoreFailurePolicy: "fail-closed" });
    ctrl.configureCourse({ worldCourseGraph: makeSampleWorldGraph({ withWarp: true }) });
    const b = makeMockBackend();
    b._state.courseElement = 1;

    // Trigger 4 s warp
    const startRes = ctrl.finishStep(
      b,
      { position: [0, 55, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.deepStrictEqual(startRes.events.map((e) => e.type), ["warp-started"]);
    assert.strictEqual(ctrl.isWarpBlockingAction(), true);
    assert.strictEqual(ctrl.getWarpSnapshot().flag1C0, true);
    assert.strictEqual(ctrl.lastWarpElementId, 1);

    // Respawn forced active during warp is immediately cancelled by warp.
    ctrl.respawnSequencer.trigger("fall", { bypassCooldown: true });
    const cancelDuringWarp = ctrl.finishStep(
      b,
      { position: [0, 55, 0], timeMs: 64, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.strictEqual(ctrl.isRespawnLocked(), false);
    assert.ok(cancelDuringWarp.events.some((e) => e.type === "respawn-cancelled" && e.reason === "warp"));

    // Advance to 3000 ms -> teleport with zeroVel=true.
    let warpAppliedRes = null;
    for (let i = 0; i < 120; i += 1) {
      const r = ctrl.finishStep(
        b,
        { position: [0, 55, 0], timeMs: 96 + i * 32, grounded: true, finished: false, released: true, courseElementId: 1 },
        { dtMs: 32 },
      );
      if (r.events.some((e) => e.type === "warp-applied")) {
        warpAppliedRes = r;
        break;
      }
    }
    assert.ok(warpAppliedRes, "4 s warp must emit warp-applied at 3000 ms");
    assert.strictEqual(warpAppliedRes.poseJumped, true);
    assert.strictEqual(b._calls.warpPose.length, 1);
    assert.strictEqual(b._calls.warpPose[0].opts.zeroVel, true);

    // Finish phase 4 (3000..4000 ms) so warp becomes inactive; same element 1 must NOT re-trigger.
    for (let i = 0; i < 40; i += 1) {
      ctrl.finishStep(
        b,
        { position: [0, 105, 0], timeMs: 4000 + i * 32, grounded: true, finished: false, released: true, courseElementId: 1 },
        { dtMs: 32 },
      );
    }
    assert.strictEqual(ctrl.getWarpSnapshot().active, false);
    assert.strictEqual(ctrl.lastWarpElementId, 1);

    // Leave to element 2 -> clears lastWarpElementId; re-enter element 1 with warpPose failure -> warp-failed.
    b._state.courseElement = 2;
    ctrl.finishStep(
      b,
      { position: [0, 110, 0], timeMs: 6000, grounded: true, finished: false, released: true, courseElementId: 2 },
      { dtMs: 32 },
    );
    assert.strictEqual(ctrl.lastWarpElementId, null);
    b._state.courseElement = 1;
    b._state.warpOk = false;
    ctrl.finishStep(
      b,
      { position: [0, 55, 0], timeMs: 6032, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    let sawWarpFailed = false;
    for (let i = 0; i < 120; i += 1) {
      const r = ctrl.finishStep(
        b,
        { position: [0, 55, 0], timeMs: 6064 + i * 32, grounded: true, finished: false, released: true, courseElementId: 1 },
        { dtMs: 32 },
      );
      if (r.events.some((e) => e.type === "warp-failed")) {
        sawWarpFailed = true;
        break;
      }
    }
    assert.strictEqual(sawWarpFailed, true);
    assert.strictEqual(ctrl.getWarpSnapshot().active, false);

    // Fairy immediate warp (with backend lacking warpPose -> fallback to respawn) + failure path.
    const fairyCtrl = createKartHostStepController();
    fairyCtrl.configureCourse({
      worldCourseGraph: makeSampleWorldGraph({ withWarp: true }),
      warpConfig: { inType: "fairy", outType: "fairy", outTime: 500, outFovAdjust: true, outFovBase: 10 },
    });
    const noWarpPoseBackend = makeMockBackend({ warpPose: undefined });
    delete noWarpPoseBackend.warpPose;
    noWarpPoseBackend._state.courseElement = 1;
    const immRes = fairyCtrl.finishStep(
      noWarpPoseBackend,
      { position: [0, 55, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.strictEqual(immRes.poseJumped, true);
    assert.strictEqual(immRes.events[0].type, "warp-applied");
    assert.strictEqual(immRes.events[0].zeroVel, false);
    assert.strictEqual(noWarpPoseBackend._calls.respawn.length, 1);

    // Fairy immediate warp failure emits warp-failed and resets cleanly.
    fairyCtrl.reset(noWarpPoseBackend);
    noWarpPoseBackend._state.respawnOk = false;
    const immFail = fairyCtrl.finishStep(
      noWarpPoseBackend,
      { position: [0, 55, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.strictEqual(immFail.poseJumped, false);
    assert.strictEqual(immFail.events[0].type, "warp-failed");
    assert.strictEqual(fairyCtrl.getWarpSnapshot().active, false);
  }

  // 7. finishStep respawn all 7 triggers + fail-closed vs delegate + inactive fall + requireWorldGraph
  {
    const ctrl = createKartHostStepController({
      restoreFailurePolicy: "fail-closed",
      requireWorldGraphForRespawn: true,
    });
    const b = makeMockBackend();
    // Without worldGraph when requireWorldGraphForRespawn=true -> respawn skipped.
    const noGraphRes = ctrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 32, grounded: false, finished: false, released: true, courseElementId: 0 },
      { dtMs: 32 },
    );
    assert.strictEqual(noGraphRes.events.length, 0);

    ctrl.configureCourse({ worldCourseGraph: makeSampleWorldGraph({ withWarp: false, withResetGate: true }) });
    const runTriggerAndRestore = (setup, frame, opts = {}) => {
      ctrl.reset(b);
      b._calls.settleResetGauge.length = 0;
      b._calls.warpPose.length = 0;
      setup();
      // Frame k: trigger detected in finishStep -> queues pendingReset WITHOUT zeroing frame k or locking yet!
      const trigFinish = ctrl.finishStep(b, frame, { dtMs: 32, ...opts });
      assert.strictEqual(trigFinish.zeroMotionSnapshot, false, "trigger frame keeps true post-step motion");
      assert.strictEqual(ctrl.isRespawnLocked(), false, "lock enters on next frame CheckKartReset slot");

      // Frame k+1: beginStep consumes pendingReset -> phase 1, setResetLock(true), settleResetGauge(false),
      // and grantGaugeItem still runs natively during reset_lock!
      const grantsBefore = b._calls.grant;
      const preEnter = ctrl.beginStep(b, { dtMs: 32, released: true });
      assert.strictEqual(preEnter.respawnLocked, true);
      assert.strictEqual(preEnter.inputBlocked, false, "respawnLocked does not mask CTRL/UP inputs");
      assert.strictEqual(preEnter.events[0].type, "respawn-triggered");
      assert.strictEqual(b._calls.grant, grantsBefore + 1, "grantGaugeItem continues during reset_lock");
      assert.strictEqual(b._calls.resetLock[b._calls.resetLock.length - 1], true);
      assert.strictEqual(b._calls.settleResetGauge[b._calls.settleResetGauge.length - 1], false);
      const enterPost = ctrl.finishStep(b, frame, { dtMs: 32 });
      assert.strictEqual(enterPost.events[0].type, "respawn-triggered");

      let teleported = null;
      let unfrozen = null;
      for (let i = 0; i < 45; i += 1) {
        const pre = ctrl.beginStep(b, { dtMs: 32, released: true });
        const r = ctrl.finishStep(b, frame, { dtMs: 32 });
        if (r.poseJumped && !teleported) {
          teleported = r;
          assert.strictEqual(pre.respawnLocked, true, "phase 2 teleport keeps reset_lock=true");
          assert.strictEqual(b._calls.warpPose[b._calls.warpPose.length - 1].opts.zeroVel, true);
        }
        if (r.events.some((e) => e.type === "respawn-unfrozen")) {
          unfrozen = r;
          assert.strictEqual(pre.respawnLocked, false, "phase 3 unfreeze releases reset_lock");
          assert.strictEqual(ctrl.getRespawnSnapshot().phase, 3);
          assert.strictEqual(ctrl.getRespawnSnapshot().ghosted, true);
          break;
        }
      }
      assert.ok(teleported, "respawn must teleport via warpPose(zeroVel=true) after >500 ms");
      assert.ok(unfrozen, "respawn must unfreeze after >1000 ms");
      return { trig: enterPost, teleported, restored: unfrozen };
    };

    // 7a. reset-surface
    let r = runTriggerAndRestore(
      () => { b._state.resetSurface = true; },
      { position: [0, 10, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 0 },
    );
    assert.strictEqual(r.trig.events[0].reason, "reset-surface");
    assert.strictEqual(r.teleported.events[0].type, "respawn-teleported");
    assert.strictEqual(r.restored.events[0].type, "respawn-unfrozen");

    // 7b. reset-gate (crossing y=60)
    ctrl.reset(b);
    ctrl.finishStep(
      b,
      { position: [0, 50, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 0 },
      { dtMs: 32 },
    );
    assert.deepStrictEqual(ctrl.lastCourseResetPos, [0, 50, 0]);
    ctrl.finishStep(
      b,
      { position: [0, 70, 0], timeMs: 64, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    assert.strictEqual(ctrl.lastCourseResetPos, null);
    const gateEnter = ctrl.beginStep(b, { dtMs: 32, released: true });
    assert.strictEqual(gateEnter.events[0].reason, "reset-gate");

    // 7c. off-track
    r = runTriggerAndRestore(
      () => { b._state.offTrack = true; },
      { position: [0, 10, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 0 },
    );
    assert.strictEqual(r.trig.events[0].reason, "off-track");

    // 7d. auto-reset (checks pollAutoReset args)
    r = runTriggerAndRestore(
      () => { b._state.autoResetHit = true; },
      { position: [0, 10, 0], timeMs: 128, grounded: false, finished: false, released: true, courseElementId: 0 },
      { throttleDown: true, reverseDown: false },
    );
    assert.strictEqual(r.trig.events[0].reason, "auto-reset");
    const poll128 = b._calls.pollAutoReset.find((entry) => entry.timeMs === 128);
    assert.deepStrictEqual(poll128, { timeMs: 128, throttle: true, reverse: false, flag: true, airborne: true });

    // 7e. press-reset
    r = runTriggerAndRestore(
      () => { b._state.pressReset = true; },
      { position: [0, 10, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 0 },
    );
    assert.strictEqual(r.trig.events[0].reason, "press-reset");

    // 7f. extraResetReason (AI needsRespawn)
    r = runTriggerAndRestore(
      () => {},
      { position: [0, 10, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 0 },
      { extraResetReason: "ai-stuck" },
    );
    assert.strictEqual(r.trig.events[0].reason, "ai-stuck");

    // 7g. fall bypasses phase-3 ghost cooldown right after unfreeze!
    assert.strictEqual(ctrl.getRespawnSnapshot().phase, 3);
    assert.ok(ctrl.getRespawnSnapshot().cooldownRemainingMs > 0);
    ctrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 2000, grounded: false, finished: false, released: true, courseElementId: 0 },
      { dtMs: 32 },
    );
    const fallRes = ctrl.beginStep(b, { dtMs: 32, released: true });
    assert.strictEqual(fallRes.events[0].reason, "fall");
    assert.strictEqual(fallRes.events[0].bypassCooldown, true);

    // Losing `released` while locked cancels respawn cleanly.
    const cancelNotRel = ctrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 2032, grounded: false, finished: false, released: false, courseElementId: 0 },
      { dtMs: 32 },
    );
    assert.strictEqual(cancelNotRel.events.some((e) => e.type === "respawn-cancelled" && e.reason === "not-released"), true);

    // `lastValidCourseElement` fallback when currentCourseElement returns -1.
    ctrl.reset(b);
    b._state.courseElement = -1;
    ctrl.lastValidCourseElement = 2;
    ctrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 32, grounded: false, finished: false, released: true, courseElementId: -1 },
      { dtMs: 32 },
    );
    let fallbackTeleported = null;
    for (let i = 0; i < 40; i += 1) {
      ctrl.beginStep(b, { dtMs: 32, released: true });
      const stepRes = ctrl.finishStep(
        b,
        { position: [0, 10, -100], timeMs: 64 + i * 32, grounded: false, finished: false, released: true, courseElementId: -1 },
        { dtMs: 32 },
      );
      if (stepRes.poseJumped) {
        fallbackTeleported = stepRes;
        break;
      }
    }
    assert.strictEqual(fallbackTeleported.events[0].elementId, 2);

    // `fail-closed` restore failure sets respawnRestoreFailed=true and halts re-trigger until reset().
    ctrl.reset(b);
    b._state.courseElement = 0;
    b._state.warpOk = false;
    ctrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 32, grounded: false, finished: false, released: true, courseElementId: 0 },
      { dtMs: 32 },
    );
    let failEv = null;
    for (let i = 0; i < 40; i += 1) {
      ctrl.beginStep(b, { dtMs: 32, released: true });
      const stepRes = ctrl.finishStep(
        b,
        { position: [0, 10, -100], timeMs: 64 + i * 32, grounded: false, finished: false, released: true, courseElementId: 0 },
        { dtMs: 32 },
      );
      if (stepRes.events.some((e) => e.type === "respawn-restore-failed")) {
        failEv = stepRes;
        break;
      }
    }
    assert.ok(failEv);
    assert.strictEqual(ctrl.isRestoreFailed(), true);
    assert.strictEqual(ctrl.isRespawnLocked(), false);
    ctrl.beginStep(b, { dtMs: 32, released: true });
    const afterFail = ctrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 3000, grounded: false, finished: false, released: true, courseElementId: 0 },
      { dtMs: 32 },
    );
    assert.strictEqual(afterFail.events.length, 0, "fail-closed must not re-lock");
    b._state.warpOk = true;
    ctrl.reset(b);
    assert.strictEqual(ctrl.isRestoreFailed(), false);

    // `delegate` policy preserves phase-3 ghost cooldown (does NOT set respawnRestoreFailed) & allowFallWhenInactive works.
    const delCtrl = createKartHostStepController({
      restoreFailurePolicy: "delegate",
      allowFallWhenInactive: true,
      requireWorldGraphForRespawn: false,
    });
    delCtrl.configureCourse({ worldCourseGraph: null, trackMinZ: 0, groundZ: 0 });
    delCtrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 32, grounded: false, finished: false, released: true },
      { dtMs: 32, activeRaceStage: false },
    );
    const inactiveEnter = delCtrl.beginStep(b, { dtMs: 32, activeRaceStage: false, released: true });
    assert.strictEqual(inactiveEnter.events[0].reason, "fall");
    delCtrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 64, grounded: false, finished: false, released: true },
      { dtMs: 32, activeRaceStage: false },
    );
    let delFail = null;
    for (let i = 0; i < 40; i += 1) {
      delCtrl.beginStep(b, { dtMs: 32, activeRaceStage: false, released: true });
      const stepRes = delCtrl.finishStep(
        b,
        { position: [0, 10, -100], timeMs: 96 + i * 32, grounded: false, finished: false, released: true },
        { dtMs: 32, activeRaceStage: false },
      );
      if (stepRes.events.some((e) => e.type === "respawn-restore-failed")) {
        delFail = stepRes;
        break;
      }
    }
    assert.ok(delFail);
    assert.strictEqual(delCtrl.isRestoreFailed(), false);
    assert.ok(delCtrl.getRespawnSnapshot().cooldownRemainingMs > 0, "delegate preserves phase-3 cooldown for checkpoint fallback");
  }

  // 8. requestManualReset & triggerCourseReset
  {
    const ctrl = createKartHostStepController({ restoreFailurePolicy: "delegate" });
    ctrl.configureCourse({ worldCourseGraph: makeSampleWorldGraph({ withWarp: true }) });
    const b = makeMockBackend();
    b._state.courseElement = 0;

    // Pre-GO or finished -> not consumed
    assert.strictEqual(ctrl.requestManualReset(b, { released: false }).consumed, false);
    assert.strictEqual(ctrl.requestManualReset(b, { released: true, finishLocked: true }).consumed, false);
    assert.strictEqual(ctrl.triggerCourseReset(b, "press-reset", { released: false }).triggered, false);

    // No pose without worldGraph and no fallback -> not consumed
    ctrl.worldCourseGraph = null;
    const noPose = ctrl.requestManualReset(b, { released: true, hasFallbackPose: false });
    assert.strictEqual(noPose.consumed, false);
    assert.strictEqual(noPose.reason, "no-pose");

    // With fallback pose -> triggers cleanly and invokes settleResetGauge(true)!
    b._calls.settleResetGauge.length = 0;
    const withFb = ctrl.requestManualReset(b, { released: true, hasFallbackPose: true });
    assert.strictEqual(withFb.consumed, true);
    assert.strictEqual(withFb.triggered, true);
    assert.strictEqual(withFb.zeroMotionSnapshot, true);
    assert.strictEqual(ctrl.isRespawnLocked(), true);
    assert.strictEqual(b._calls.settleResetGauge[0], true, "manual reset calls settleResetGauge(true)");

    // Already active (locked) -> consumed, not re-triggered
    const dup = ctrl.requestManualReset(b, { released: true, hasFallbackPose: true });
    assert.strictEqual(dup.consumed, true);
    assert.strictEqual(dup.triggered, false);
    assert.strictEqual(dup.reason, "already-active");

    // Advance past teleport (>500 ms) and unfreeze (>1000 ms) into phase-3 ghost -> blocks manual reset
    ctrl.worldCourseGraph = makeSampleWorldGraph({ withWarp: true });
    b._state.warpOk = true;
    for (let i = 0; i < 45; i += 1) {
      ctrl.beginStep(b, { dtMs: 32, released: true });
      const r = ctrl.finishStep(
        b,
        { position: [0, 10, 0], timeMs: i * 32, grounded: true, finished: false, released: true, courseElementId: 0 },
        { dtMs: 32 },
      );
      if (r.events.some((e) => e.type === "respawn-unfrozen")) break;
    }
    const cd = ctrl.requestManualReset(b, { released: true, resolveElementId: () => 0 });
    assert.strictEqual(cd.consumed, true);
    assert.strictEqual(cd.triggered, false);
    assert.strictEqual(cd.reason, "cooldown");

    // Warp blocking blocks both requestManualReset and triggerCourseReset
    ctrl.reset(b);
    b._state.courseElement = 1;
    ctrl.finishStep(
      b,
      { position: [0, 55, 0], timeMs: 32, grounded: true, finished: false, released: true, courseElementId: 1 },
      { dtMs: 32 },
    );
    const warpBlocked = ctrl.requestManualReset(b, { released: true, hasFallbackPose: true });
    assert.strictEqual(warpBlocked.consumed, true);
    assert.strictEqual(warpBlocked.triggered, false);
    assert.strictEqual(warpBlocked.reason, "warp-blocked");
    assert.strictEqual(ctrl.triggerCourseReset(b, "press-reset", { released: true }).triggered, false);

    // triggerCourseReset succeeds when unlocked
    ctrl.reset(b);
    const directTrig = ctrl.triggerCourseReset(b, "press-reset", { released: true });
    assert.strictEqual(directTrig.triggered, true);
    assert.strictEqual(ctrl.isRespawnLocked(), true);
    // Second triggerCourseReset while locked returns false
    assert.strictEqual(ctrl.triggerCourseReset(b, "press-reset", { released: true }).triggered, false);
  }

  // 9. Live WASM integration: finishLock1C0 braking + clean unlock
  if (fs.existsSync(WASM_PATH) && fs.existsSync(DEMO_KART_PATH)) {
    const backendMod = await import(
      pathToFileURL(path.join(WEBCLIENT, "public", "engine", "rekart-phys-backend.js")).href
    );
    const physMod = await import(
      pathToFileURL(path.join(WEBCLIENT, "public", "engine", "physics-backend.js")).href
    );
    const trackMod = await import(
      pathToFileURL(path.join(WEBCLIENT, "public", "engine", "rekart-phys-track.js")).href
    );
    const wasmBytes = new Uint8Array(fs.readFileSync(WASM_PATH));
    const expectedSha = crypto.createHash("sha256").update(wasmBytes).digest("hex");
    const demoKart = JSON.parse(fs.readFileSync(DEMO_KART_PATH, "utf8"));
    const { ktkzBytes, sidecarBytes } = buildSyntheticFloorTrack(trackMod);
    const startPose = {
      position: [0, 100, 0.25],
      right: [1, 0, 0],
      up: [0, 0, 1],
      forward: [0, -1, 0],
      bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      orientation: [1, 0, 0, 0],
      velocity: [0, 0, 0],
      angularVelocity: [0, 0, 0],
    };

    const runLive = async (includeFinishLock1C0) => {
      const ctrl = createKartHostStepController({ includeFinishLock1C0 });
      const b = await backendMod.createRekartPhysBackend({
        purpose: "product",
        loadWasm: async () => wasmBytes,
        sha256: async () => expectedSha,
        expected: expectedSha,
        track: { id: "host_floor", ktkzBytes, sidecarBytes, startPose, startPoseSource: "shared-table", lapCount: 1 },
        kart: {
          id: demoKart.id,
          paramStatus: "oracle",
          core: demoKart.core,
          runtime: demoKart.runtime,
          geometry: { halfWidth: 0.754264, halfLength: 1.095991 },
        },
        query: { f218: 1.0, f21C: 1.0, f220: 1.0 },
        ground: { enabled: true },
        race: { lapCount: 1, finished: false },
        callerDataProvider: (frame) => {
          const snap = frame && frame.previousSnapshot ? frame.previousSnapshot : { ...startPose, speed: 0, grounded: true };
          const mapped = physMod.legacySnapshotToCallerData(snap);
          return { ok: true, data: ctrl.applyCallerLockOverlay(mapped) };
        },
      });
      ctrl.reset();
      b.reset({ immediateRelease: true });
      ctrl.applyItemInventoryCap(b);
      for (let i = 0; i < 40; i += 1) {
        ctrl.beginStep(b);
        b.setInput({
          throttle: true, reverse: false, steer: 0, leftDown: false, rightDown: false,
          drift: false, boost: false, exceed: false, respawn: false, heldInputFlag: false, finished: false,
        });
        b.step(16);
      }
      const speedBeforeFinish = b.snapshot().speed * 3.6;
      for (let i = 0; i < 30; i += 1) {
        ctrl.beginStep(b, { finishLocked: true });
        b.setInput({
          throttle: true, reverse: false, steer: 0, leftDown: false, rightDown: false,
          drift: false, boost: false, exceed: false, respawn: false, heldInputFlag: false, finished: true,
        });
        b.step(16);
      }
      const speedAfterFinish = b.snapshot().speed * 3.6;
      const lockWritten = ctrl.lock1C0Written;
      // P1 #1 regression: post-finish reset BEFORE backend.reset() + primeCallerData()
      // must keep exact 20 baseline fields with zero leaked AUX_BLOCKED/CONTROL_LOCK.
      ctrl.reset();
      b.reset();
      ctrl.applyItemInventoryCap(b);
      const prime = b.primeCallerData();
      const lockWrittenAfterResetPrime = ctrl.lock1C0Written;
      b.dispose();
      return { speedBeforeFinish, speedAfterFinish, lockWritten, prime, lockWrittenAfterResetPrime };
    };

    const withLock = await runLive(true);
    const withoutLock = await runLive(false);
    assert.strictEqual(withLock.lockWritten, true);
    assert.strictEqual(withoutLock.lockWritten, false);
    assert.strictEqual(withLock.lockWrittenAfterResetPrime, false, "post-finish reset + prime must not leak lock1C0Written");
    assert.strictEqual(withLock.prime.ok, true, "post-finish reset primeCallerData must succeed");
    assert.strictEqual(withLock.prime.fields, withoutLock.prime.fields, "post-finish reset prime must write baseline field count without lock keys");
    assert.ok(
      withLock.speedBeforeFinish > 50,
      `expected >50 km/h before finish, got ${withLock.speedBeforeFinish}`,
    );
    assert.ok(
      withLock.speedAfterFinish < withLock.speedBeforeFinish - 15,
      `finishLock1C0 must actively brake even when throttle=true (${withLock.speedBeforeFinish} -> ${withLock.speedAfterFinish})`,
    );
    assert.ok(
      withoutLock.speedAfterFinish > withLock.speedBeforeFinish,
      `without finishLock1C0 throttle=true kept accelerating (${withoutLock.speedBeforeFinish} -> ${withoutLock.speedAfterFinish})`,
    );
  }

  // 10. Review-hardened invariants (P1 #2 delegate element fallback, P1 #3 hasCoreState fall guard,
  //     P2 #4 unsigned bit-31 u32 flags, P2 #6 strict fallRespawnZ/courseFloorZ setters, remaining branches)
  {
    // P1 #2: delegate policy does NOT pre-seed lastValidCourseElement = startElementId and
    // delegates to checkpoint fallback when currentCourseElement() returns null even with worldGraph present.
    const delCtrl = createKartHostStepController({ restoreFailurePolicy: "delegate" });
    delCtrl.configureCourse({ worldCourseGraph: makeSampleWorldGraph({ withWarp: false }) });
    assert.strictEqual(delCtrl.lastValidCourseElement, null, "delegate must not pre-seed startElementId");
    assert.ok(delCtrl.warpSequencer && typeof delCtrl.warpSequencer.snapshot === "function", "warpSequencer getter");
    delCtrl.fairyFovRamp = null;
    assert.strictEqual(delCtrl.fairyFovRamp, null);

    const b = makeMockBackend();
    b._state.courseElement = -1;
    // Manual reset with worldGraph present, currentElement=-1, no fallback pose -> no-pose (not start-line!)
    const noElManual = delCtrl.requestManualReset(b, {
      released: true,
      hasFallbackPose: false,
      resolveElementId: () => null,
    });
    assert.strictEqual(noElManual.consumed, false);
    assert.strictEqual(noElManual.reason, "no-pose");

    // Manual reset with valid resolveElementId callback returning 1 -> triggers using worldGraph pose!
    const validElManual = delCtrl.requestManualReset(b, {
      released: true,
      hasFallbackPose: false,
      resolveElementId: () => 1,
    });
    assert.strictEqual(validElManual.consumed, true);
    assert.strictEqual(validElManual.triggered, true);

    // At teleport time (>500 ms), if resolveElementId returns null, delegate must emit
    // respawn-restore-failed (NOT teleport back to startElementId=0).
    let delegatedFail = null;
    for (let i = 0; i < 40; i += 1) {
      delCtrl.beginStep(b, { dtMs: 32, released: true, resolveElementId: () => null });
      const r = delCtrl.finishStep(
        b,
        { position: [0, 50, 0], timeMs: i * 32, grounded: true, finished: false, released: true, courseElementId: null },
        { dtMs: 32, resolveElementId: () => null },
      );
      if (r.events.some((e) => e.type === "respawn-restore-failed")) {
        delegatedFail = r;
        break;
      }
    }
    assert.ok(delegatedFail, "delegate with null element must emit respawn-restore-failed for checkpoint fallback");
    assert.strictEqual(b._calls.warpPose.length, 0, "must not teleport to startElementId=0");
    assert.strictEqual(b._calls.respawn.length, 0, "must not respawn to startElementId=0");

    // P1 #3: hasCoreState=false must NOT trigger fall and must cancel active respawn with "no-core" without oscillation.
    const noCoreCtrl = createKartHostStepController({ restoreFailurePolicy: "delegate" });
    noCoreCtrl.configureCourse({ worldCourseGraph: makeSampleWorldGraph({ withWarp: false }) });
    const noCoreFall = noCoreCtrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 32, grounded: false, finished: false, released: true },
      { dtMs: 32, hasCoreState: false },
    );
    assert.strictEqual(noCoreFall.events.length, 0, "hasCoreState=false must not trigger fall respawn");
    assert.strictEqual(noCoreCtrl.isRespawnLocked(), false);
    // If active before hasCoreState flips false, cancels with "no-core" and does NOT re-trigger on same step.
    noCoreCtrl.respawnSequencer.trigger("fall", { bypassCooldown: true });
    const cancelNoCore = noCoreCtrl.finishStep(
      b,
      { position: [0, 10, -100], timeMs: 64, grounded: false, finished: false, released: true },
      { dtMs: 32, hasCoreState: false },
    );
    assert.deepStrictEqual(cancelNoCore.events, [{ type: "respawn-cancelled", reason: "no-core" }]);
    assert.strictEqual(noCoreCtrl.isRespawnLocked(), false, "must not oscillate back into lock");

    // P2 #4: RESERVED_FLAG_0/1 with bit 31 set stay unsigned u32 (>= 0).
    const u32Ctrl = createKartHostStepController({ includeFinishLock1C0: true });
    const highBitData = { RESERVED_FLAG_0: 0x80000000, RESERVED_FLAG_1: 0x80000001 };
    const lockedHigh = u32Ctrl.applyCallerLockOverlay(highBitData, { finishLocked: true });
    assert.strictEqual(lockedHigh.RESERVED_FLAG_0, (0x80000000 | REKART_PHYS_BOOST_FLAG_CONTROL_LOCK) >>> 0);
    assert.strictEqual(lockedHigh.RESERVED_FLAG_1, (0x80000001 | REKART_PHYS_BOOST_FLAG_CONTROL_LOCK) >>> 0);
    assert.ok(lockedHigh.RESERVED_FLAG_0 >= 0 && lockedHigh.RESERVED_FLAG_1 >= 0, "must remain unsigned u32");
    const clearedHigh = u32Ctrl.applyCallerLockOverlay(highBitData, { finishLocked: false });
    assert.strictEqual(clearedHigh.RESERVED_FLAG_0, 0x80000000);
    assert.strictEqual(clearedHigh.RESERVED_FLAG_1, 0x80000001);

    // P2 #6: set fallRespawnZ ignores null/""/false instead of coercing to 0.
    u32Ctrl.fallRespawnZ = -42;
    u32Ctrl.fallRespawnZ = null;
    u32Ctrl.fallRespawnZ = "";
    u32Ctrl.fallRespawnZ = false;
    u32Ctrl.fallRespawnZ = true;
    assert.strictEqual(u32Ctrl.fallRespawnZ, -42, "non-numeric fallRespawnZ writes must be ignored");

    // Finding 1a: delegate restore-failure while still below fallRespawnZ must NOT latch
    // pendingReset on the failure tick, so once caller executes checkpoint fallback the
    // very next beginStep stays unlocked (resetLock=false, phase=3, no spurious re-lock).
    {
      const delFallCtrl = createKartHostStepController({ restoreFailurePolicy: "delegate" });
      delFallCtrl.configureCourse(null); // no worldCourseGraph -> teleport resolves pose=null
      const fb = makeMockBackend();
      // Frame k: fall detected below fallRespawnZ (-30) -> queued in pendingReset
      delFallCtrl.beginStep(fb, { dtMs: 16, released: true });
      delFallCtrl.finishStep(
        fb,
        { position: [0, 0, -50], timeMs: 16, grounded: false, finished: false, released: true },
        { dtMs: 16 },
      );
      // Frame k+1: CheckKartReset enters phase 1 (locked)
      delFallCtrl.beginStep(fb, { dtMs: 16, released: true });
      delFallCtrl.finishStep(
        fb,
        { position: [0, 0, -50], timeMs: 32, grounded: false, finished: false, released: true },
        { dtMs: 16 },
      );
      // Frame k+2: stamps t894
      delFallCtrl.beginStep(fb, { dtMs: 16, released: true });
      delFallCtrl.finishStep(
        fb,
        { position: [0, 0, -50], timeMs: 48, grounded: false, finished: false, released: true },
        { dtMs: 16 },
      );
      // Frame k+3: dt=504 > 500 triggers teleport failure in beginStep while kart is STILL at z=-50!
      const preFail = delFallCtrl.beginStep(fb, { dtMs: 504, released: true });
      assert.deepStrictEqual(
        preFail.events.map((e) => e.type),
        ["respawn-restore-failed"],
        "delegate teleport failure emits respawn-restore-failed",
      );
      assert.strictEqual(fb.resetLock(), false, "teleport failure clears core resetLock");
      assert.strictEqual(delFallCtrl.getRespawnSnapshot().phase, 3, "delegate failure enters phase 3 ghost");
      const postFail = delFallCtrl.finishStep(
        fb,
        { position: [0, 0, -50], timeMs: 552, grounded: false, finished: false, released: true },
        { dtMs: 504 },
      );
      assert.deepStrictEqual(
        postFail.events.map((e) => e.type),
        ["respawn-restore-failed"],
        "finishStep forwards respawn-restore-failed without latching new fall trigger",
      );
      // Caller handles respawn-restore-failed by restoring kart above ground (z=+2).
      // Next frame MUST stay unlocked in phase 3 (no stale pendingReset re-lock!).
      const preNext = delFallCtrl.beginStep(fb, { dtMs: 16, released: true });
      assert.strictEqual(preNext.respawnLocked, false, "next frame after caller checkpoint restore stays unlocked");
      assert.strictEqual(fb.resetLock(), false, "core resetLock remains false after caller restore");
      assert.strictEqual(delFallCtrl.getRespawnSnapshot().phase, 3);
      assert.strictEqual(
        preNext.events.some((e) => e.type === "respawn-triggered"),
        false,
        "stale fall must not re-trigger respawn lock on next frame",
      );
    }

    // Finding 1b: single large dt (1500 ms and 2500 ms) on restore-failure must emit ONLY
    // respawn-restore-failed (no spurious respawn-unfrozen or respawn-ghost-ended).
    for (const bigDt of [1500, 2500]) {
      for (const policy of ["delegate", "fail-closed"]) {
        const bigCtrl = createKartHostStepController({ restoreFailurePolicy: policy });
        bigCtrl.configureCourse(null);
        const bb = makeMockBackend();
        bigCtrl.triggerCourseReset(bb, "fall", { released: true, bypassCooldown: true });
        // Stamp t894 on frame after trigger (first beginStep skips advance due to justTriggeredBeforeStep)
        bigCtrl.beginStep(bb, { dtMs: 16, released: true });
        bigCtrl.beginStep(bb, { dtMs: 16, released: true });
        assert.strictEqual(bigCtrl.getRespawnSnapshot().t894Stamped, true);
        const preBig = bigCtrl.beginStep(bb, { dtMs: bigDt, released: true });
        assert.deepStrictEqual(
          preBig.events.map((e) => e.type),
          ["respawn-restore-failed"],
          `${policy} dt=${bigDt}ms restore-failure must emit ONLY respawn-restore-failed`,
        );
        const postBig = bigCtrl.finishStep(
          bb,
          { position: [0, 0, -50], timeMs: bigDt, grounded: false, finished: false, released: true },
          { dtMs: bigDt },
        );
        assert.deepStrictEqual(
          postBig.events.map((e) => e.type),
          ["respawn-restore-failed"],
          `${policy} dt=${bigDt}ms finishStep must emit ONLY respawn-restore-failed`,
        );
      }
    }
  }

  // 11. Phase-3 fall safety-net single gauge settlement, pendingReset priority over manual reset,
  //     and large-dt teleport+unfreeze single-event dedup
  {
    // Case A: fall during phase 3 re-enters phase 1 without duplicate settleResetGauge(false)
    {
      const ctrl = createKartHostStepController({ restoreFailurePolicy: "fail-closed" });
      ctrl.configureCourse({
        courseGraph: makeSampleRawGraph({ withWarp: false, withResetGate: false, z: 0 }),
      });
      const b = makeMockBackend();

      ctrl.finishStep(
        b,
        { position: [0, 0, -50], timeMs: 16, grounded: false, finished: false, released: true },
        { dtMs: 16 },
      );
      const first = ctrl.beginStep(b, { released: true, dtMs: 16 });
      assert.strictEqual(first.respawnSnapshot.phase, 1);
      assert.deepStrictEqual(b._calls.settleResetGauge, [false], "phase 0 -> 1 settles reset gauge once");

      // Stamp t894 on next frame, then advance 1200 ms through teleport (>500) + unfreeze (>1000) into phase 3
      ctrl.beginStep(b, { released: true, dtMs: 16 });
      assert.strictEqual(ctrl.getRespawnSnapshot().t894Stamped, true);
      const mid = ctrl.beginStep(b, { released: true, dtMs: 1200 });
      assert.strictEqual(ctrl.getRespawnSnapshot().phase, 3);
      assert.deepStrictEqual(
        mid.events.map((e) => e.type),
        ["respawn-teleported", "respawn-unfrozen"],
        "large dt crossing 500ms and 1000ms emits teleported then unfrozen exactly once",
      );

      // Re-trigger fall during phase 3 ghost window
      ctrl.finishStep(
        b,
        { position: [0, 0, -50], timeMs: 1248, grounded: false, finished: false, released: true },
        { dtMs: 16 },
      );
      const second = ctrl.beginStep(b, { released: true, dtMs: 16 });
      assert.strictEqual(second.respawnSnapshot.phase, 1);
      assert.deepStrictEqual(
        b._calls.settleResetGauge,
        [false],
        "phase 3 fall safety-net re-entry must not double-settle reset gauge",
      );

      // Stamp t894, then advance 2100 ms past ghost end (>2000) back to phase 0
      ctrl.beginStep(b, { released: true, dtMs: 16 });
      const endStep = ctrl.beginStep(b, { released: true, dtMs: 2100 });
      assert.strictEqual(ctrl.getRespawnSnapshot().phase, 0);
      assert.deepStrictEqual(
        endStep.events.map((e) => e.type),
        ["respawn-teleported", "respawn-unfrozen", "respawn-ghost-ended"],
        "large dt crossing 500ms, 1000ms, and 2000ms emits each transition once",
      );

      // Genuine phase 0 -> 1 fall settles reset gauge again
      ctrl.finishStep(
        b,
        { position: [0, 0, -50], timeMs: 3380, grounded: false, finished: false, released: true },
        { dtMs: 16 },
      );
      ctrl.beginStep(b, { released: true, dtMs: 16 });
      assert.strictEqual(ctrl.getRespawnSnapshot().phase, 1);
      assert.deepStrictEqual(b._calls.settleResetGauge, [false, false]);
    }

    // Case B: triggerCourseReset fall during phase 3 suppresses duplicate settleResetGauge(false)
    {
      const ctrl = createKartHostStepController({ restoreFailurePolicy: "fail-closed" });
      ctrl.configureCourse({
        courseGraph: makeSampleRawGraph({ withWarp: false, withResetGate: false, z: 0 }),
      });
      const b = makeMockBackend();

      const r1 = ctrl.triggerCourseReset(b, "fall", { released: true });
      assert.strictEqual(r1.triggered, true);
      assert.deepStrictEqual(b._calls.settleResetGauge, [false]);

      // First beginStep consumes justTriggeredBeforeStep, second stamps t894, third advances into phase 3
      ctrl.beginStep(b, { released: true, dtMs: 16 });
      ctrl.beginStep(b, { released: true, dtMs: 16 });
      ctrl.beginStep(b, { released: true, dtMs: 1200 });
      assert.strictEqual(ctrl.getRespawnSnapshot().phase, 3);

      const r2 = ctrl.triggerCourseReset(b, "fall", { released: true, bypassCooldown: true });
      assert.strictEqual(r2.triggered, true);
      assert.strictEqual(r2.respawnSnapshot.phase, 1);
      assert.deepStrictEqual(
        b._calls.settleResetGauge,
        [false],
        "triggerCourseReset fall during phase 3 must not double-settle",
      );
    }

    // Case C: requestManualReset rejects when pendingReset is already latched (Slot 2 > Slot 3)
    {
      const ctrl = createKartHostStepController({ restoreFailurePolicy: "fail-closed" });
      ctrl.configureCourse({
        courseGraph: makeSampleRawGraph({ withWarp: false, withResetGate: false, z: 0 }),
      });
      const b = makeMockBackend();

      ctrl.finishStep(
        b,
        { position: [0, 0, -50], timeMs: 16, grounded: false, finished: false, released: true },
        { dtMs: 16 },
      );
      const mr = ctrl.requestManualReset(b, { released: true, hasFallbackPose: true });
      assert.strictEqual(mr.triggered, false);
      assert.strictEqual(mr.consumed, true);
      assert.strictEqual(mr.reason, "pending-reset");
      assert.deepStrictEqual(
        b._calls.settleResetGauge,
        [],
        "blocked manual reset must not call settleResetGauge(true)",
      );

      const mrBypass = ctrl.requestManualReset(b, {
        released: true,
        hasFallbackPose: true,
        bypassCooldown: true,
        consumeIfBlocked: false,
      });
      assert.strictEqual(mrBypass.triggered, false);
      assert.strictEqual(mrBypass.consumed, false);
      assert.strictEqual(mrBypass.reason, "pending-reset");

      const next = ctrl.beginStep(b, { released: true, dtMs: 16 });
      assert.ok(next.events.some((e) => e.type === "respawn-triggered" && e.reason === "fall"));
      assert.deepStrictEqual(b._calls.settleResetGauge, [false]);
    }
  }

  console.log("PASS test-rekart-phys-host-step: all 11 contract & live-WASM sections passed");
}

main().catch((err) => {
  console.error("FAIL test-rekart-phys-host-step:", err && err.stack ? err.stack : err);
  process.exit(1);
});
