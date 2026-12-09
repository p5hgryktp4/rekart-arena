#!/usr/bin/env node
/*
 * Round 2 REKART_PHYS Core Physics Audit Fixes — Invariant Test Suite.
 *
 * Verifies every consolidated deduplicated Round 2 item (R2-1 .. R2-22)
 * against the REKART_PHYS core physics invariants.
 *
 * Pure self-contained CI test: zero dependency on gitignored track/kart assets.
 *
 * Run: node tests/modern/test-rekart-phys-modern-r2-audit-fixes.js
 */
"use strict";
const __WEBCLIENT_DIR__ = require("path").resolve(__dirname, "..", "..");

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const assert = require("node:assert/strict");

const trackCodec = require("../../public/engine/rekart-phys-track.js");
const stepSchema = require("../../public/engine/rekart-phys-step.js");
const inputSchema = require("../../public/engine/rekart-phys-input.js");
const railBlob = require("../../public/engine/rekart-phys-rail-blob.js");

const REKART_PHYS_ROOT = path.join(__WEBCLIENT_DIR__, "rekart_phys");
const WASM_PATH = process.env.REKART_PHYS_MODERN_WASM_PATH
  ? path.resolve(process.env.REKART_PHYS_MODERN_WASM_PATH)
  : path.join(REKART_PHYS_ROOT, "build", "rekart_phys.wasm");

const OK = 0;
const TRACK_OK = trackCodec.REKART_PHYS_TRACK_STATUS.OK;

const INPUT_FIELD_IDS = inputSchema.REKART_PHYS_INPUT_PRESENCE_FIELDS.map(
  (entry) => entry.cFlag,
);
function inputField(name) {
  const id = INPUT_FIELD_IDS.indexOf(name);
  assert.ok(id >= 0, `missing input field ${name}`);
  return id;
}
const THROTTLE = inputField("REKART_PHYS_INPUT_PRESENT_THROTTLE");
const REVERSE = inputField("REKART_PHYS_INPUT_PRESENT_REVERSE");
const STEER = inputField("REKART_PHYS_INPUT_PRESENT_STEER");
const DRIFT = inputField("REKART_PHYS_INPUT_PRESENT_DRIFT");
const BOOST = inputField("REKART_PHYS_INPUT_PRESENT_BOOST");

const SURFACE_CODE = Object.freeze({
  NONE: 0,
  JM: 1,
  DJ: 2,
  MZ: 3,
  DF: 4,
  BS: 5,
  MR: 6,
  OTHER: 7,
  HW: 8,
});

const SURFACE_KIND = Object.freeze({
  NONE: 0,
  JM_REPLACE: 1,
  JM_IMPULSE: 2,
  DJ_REPLACE: 3,
  BS_IMPULSE: 4,
  MZ: 5,
  DF: 6,
  BH_REPLACE: 7,
});

const GRANT = Object.freeze({
  NONE: 0,
  CLEAR: 1,
  INPUT_STATE: 2,
  START_SPEED: 3,
  START_ITEM: 4,
  ITEM_NORMAL: 5,
  ITEM_ITEM: 6,
  TEAM: 7,
  ANIMAL: 8,
  DUAL_REMAINING: 13,
});

const u32 = (v) => v >>> 0;
const f32 = (v) => Math.fround(v);
function close(actual, expected, tol, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label}: got ${actual}, expected ${expected} (tol ${tol})`,
  );
}

/* --------------------- Synthetic KTRK / sidecar helpers ------------------- */

function wrapKtkz(raw) {
  const compressed = zlib.deflateRawSync(raw);
  const out = Buffer.alloc(8 + compressed.length);
  out.write("KTKZ", 0, "ascii");
  out.writeUInt32LE(raw.length, 4);
  compressed.copy(out, 8);
  return new Uint8Array(out);
}

function quadMesh(name, corners, options = {}) {
  const uvs = options.uvs || [[0, 0], [1, 0], [1, 1], [0, 1]];
  return {
    name,
    texture: "r2audit",
    flags: options.flags ?? 1,
    vertices: corners.map((p, i) => [p[0], p[1], p[2], uvs[i][0], uvs[i][1]]),
    indices: [0, 1, 2, 0, 2, 3],
  };
}

function floorQuad(name, x0, x1, y0, y1, z, options = {}) {
  return quadMesh(
    name,
    [
      [x0, y0, z],
      [x1, y0, z],
      [x1, y1, z],
      [x0, y1, z],
    ],
    options,
  );
}

function tiltedPlaneQuad(name, nx, nz, center, half = 12) {
  const len = Math.hypot(nx, nz);
  const unx = nx / len;
  const unz = nz / len;
  const u = [-unz, 0, unx];
  const v = [0, -1, 0];
  const pt = (su, sv) => [
    center[0] + u[0] * half * su + v[0] * half * sv,
    center[1] + u[1] * half * su + v[1] * half * sv,
    center[2] + u[2] * half * su + v[2] * half * sv,
  ];
  return quadMesh(name, [pt(-1, -1), pt(1, -1), pt(1, 1), pt(-1, 1)]);
}

function buildKtrkScene(meshes, options = {}) {
  /* Shift synthetic asset XY into REKART_PHYS track [0, 2000)^2 domain
     and set center=(shift, shift) so world-space coordinates stay unchanged. */
  const shift = options.assetOriginShift ?? 200;
  let vertexCount = 0;
  let triangleCount = 0;
  const minB = [Infinity, Infinity, Infinity];
  const maxB = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes) {
    vertexCount += m.vertices.length;
    triangleCount += m.indices.length / 3;
    for (const v of m.vertices) {
      const sv = [v[0] + shift, v[1] + shift, v[2]];
      for (let a = 0; a < 3; a++) {
        if (sv[a] < minB[a]) minB[a] = sv[a];
        if (sv[a] > maxB[a]) maxB[a] = sv[a];
      }
    }
  }
  let bytes = 44;
  for (const m of meshes) {
    bytes += 204 + m.vertices.length * 20 + m.indices.length * 4;
  }
  const raw = Buffer.alloc(bytes);
  raw.write("KTRK", 0, "ascii");
  raw.writeUInt32LE(2, 4);
  raw.writeUInt32LE(meshes.length, 8);
  raw.writeUInt32LE(vertexCount, 12);
  raw.writeUInt32LE(triangleCount, 16);
  for (let a = 0; a < 3; a++) raw.writeFloatLE(minB[a], 20 + a * 4);
  for (let a = 0; a < 3; a++) raw.writeFloatLE(maxB[a], 32 + a * 4);
  let off = 44;
  meshes.forEach((m, index) => {
    raw.write(`${m.name}_${index}`, off, 48, "ascii");
    raw.write(m.texture, off + 96, 96, "ascii");
    raw.writeUInt32LE(m.flags, off + 192);
    raw.writeUInt32LE(m.vertices.length, off + 196);
    raw.writeUInt32LE(m.indices.length, off + 200);
    off += 204;
    for (const v of m.vertices) {
      for (let c = 0; c < 5; c++) {
        const val = (c === 0 || c === 1) ? v[c] + shift : v[c];
        raw.writeFloatLE(val, off);
        off += 4;
      }
    }
    for (const idx of m.indices) {
      raw.writeUInt32LE(idx, off);
      off += 4;
    }
  });
  const ktkz = wrapKtkz(raw);
  const entry = {
    id: options.trackId || "r2_scene",
    ktkz: "tracks/r2_scene.ktkz",
    textures: null,
    archive: null,
    meshCount: meshes.length,
    vertexCount,
    triangleCount,
    collidableMeshCount: meshes.filter((m) => (m.flags & 1) !== 0).length,
    bounds: { min: minB.map(f32), max: maxB.map(f32) },
    cMin: [shift, shift, 0],
    cMax: [shift, shift, 0],
    cGroundZ: 0,
    mirrorX: false,
  };
  const sidecar = trackCodec.buildTrackSidecar({
    trackId: entry.id,
    entry,
    properties: options.properties || null,
    meshProperties: options.meshProperties || [],
    railBlob: null,
    playable: true,
    isDefault: true,
  }).bytes;
  return { ktkz, sidecar };
}

function makeYGate(y, halfX = 20, z0 = -5, z1 = 10) {
  return {
    triA: [[-halfX, y, z0], [halfX, y, z0], [halfX, y, z1]],
    triB: [[-halfX, y, z0], [halfX, y, z1], [-halfX, y, z1]],
    tangent: [0, 1, 0],
    finishGate: 0,
  };
}

function makeGraphElement(id, name, y0, y1, nextIds, prevIds, opts = {}) {
  const z = opts.z ?? 0;
  const x = opts.x ?? 0;
  const len = Math.abs(y1 - y0);
  const pts = [
    [x, y0, z, 0, 1, 0, 0, 0, 1],
    [x, y1, z, 0, 1, 0, 0, 0, 1],
  ];
  return {
    id,
    name,
    roadIndex: 0,
    childIndex: id,
    parent: null,
    next: nextIds,
    prev: prevIds,
    points: pts,
    path: pts,
    length: len,
    finishGate: Boolean(opts.finishGate),
    gate: opts.gate ?? makeYGate(y0),
    surface: opts.surface ?? null,
  };
}

function buildOfficialRailGraphBlob(elements, startId = 0, finishId = elements.length - 1, trackId = "r2_graph") {
  return railBlob.buildRailGateBlob({
    trackId,
    entries: {},
    graph: {
      graphFlags: 1,
      graphVersion: 8,
      edgeBinding: "target-gate",
      startElementId: startId,
      finishElementId: finishId,
      elements,
    },
    graphMode: "official",
  }).bytes;
}

function buildLinearRailBlob(options = {}) {
  const z = options.z ?? 0;
  const x = options.x ?? 0;
  const y0 = options.y0 ?? -100;
  const y1 = options.y1 ?? 100;
  const p0 = [x, y0, z, 0, 1, 0, 0, 0, 1];
  const p1 = [x, y1, z, 0, 1, 0, 0, 0, 1];
  return railBlob.buildRailGateBlob({
    trackId: options.trackId || "r2_rail",
    entries: {
      Rail: {
        gate: options.gate !== false,
        polylines: [[p0, p1]],
      },
    },
  }).bytes;
}

/* ---------------------------------- main --------------------------------- */

async function main() {
  if (!fs.existsSync(WASM_PATH)) {
    throw new Error(`missing WASM at ${WASM_PATH}`);
  }

  const wasmBytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;

  let passed = 0;
  const failures = [];
  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push({ name, error });
      console.error(`FAIL ${name}`);
      console.error(`  ${error.stack || error.message}`);
    }
  }

  /* --------------------------- Step IO helpers --------------------------- */

  const ioPtr = u32(ex.rekart_phys_step_io_ptr());
  const ioCap = u32(ex.rekart_phys_step_io_floats());
  const wirePtr = u32(ex.rekart_phys_step_wire_ptr());
  const wireBytes = u32(ex.rekart_phys_step_wire_bytes());
  const queryPtr = u32(ex.rekart_phys_step_query_ptr());
  const queryWords = u32(ex.rekart_phys_step_query_words());
  const dynDiagPtr = u32(ex.rekart_phys_step_dynamics_diag_ptr());
  const dynDiagLen = u32(ex.rekart_phys_step_dynamics_diag_floats());
  const playFxPtr = u32(ex.rekart_phys_step_play_fx_ptr());
  const playFxLen = u32(ex.rekart_phys_step_play_fx_floats());
  const exceedPtr = u32(ex.rekart_phys_step_exceed_ptr());
  const exceedLen = u32(ex.rekart_phys_step_exceed_floats());
  const startBoostPtr = u32(ex.rekart_phys_step_start_boost_ptr());
  const startBoostLen = u32(ex.rekart_phys_step_start_boost_floats());
  const slotConsumePtr = u32(ex.rekart_phys_step_slot_consume_ptr());
  const slotConsumeLen = u32(ex.rekart_phys_step_slot_consume_floats());
  const driftDiagPtr = u32(ex.rekart_phys_step_drift_attach_diag_ptr());
  const driftDiagWords = u32(ex.rekart_phys_step_drift_attach_diag_words());

  const STATE_IDX = stepSchema.REKART_PHYS_STEP_STATE_IO_INDEX;
  const CONFIG_IDX = stepSchema.REKART_PHYS_STEP_CONFIG_IO_INDEX;
  const FLAG_IDX = stepSchema.REKART_PHYS_STEP_FLAG_IO_INDEX;
  const SCENE_IDX = stepSchema.REKART_PHYS_STEP_SCENE_IO_INDEX;
  const EXTRAS_IDX = stepSchema.REKART_PHYS_STEP_EXTRAS_IO_INDEX;
  const SURF_IDX = stepSchema.REKART_PHYS_STEP_SURFACE_REQUEST_IO_INDEX;

  function ioView() {
    return new Float32Array(ex.memory.buffer, ioPtr, ioCap);
  }
  function setState(io, key, val) {
    io[stepSchema.REKART_PHYS_STEP_STATE_OFFSET + STATE_IDX[key]] = f32(val);
  }
  function setConfig(io, key, val) {
    io[stepSchema.REKART_PHYS_STEP_CONFIG_OFFSET + CONFIG_IDX[key]] = f32(val);
  }
  function setFlag(io, key, val) {
    io[stepSchema.REKART_PHYS_STEP_FLAGS_OFFSET + FLAG_IDX[key]] = f32(val);
  }
  function setScene(io, key, val) {
    io[stepSchema.REKART_PHYS_STEP_SCENE_OFFSET + SCENE_IDX[key]] = f32(val);
  }
  function readDynDiag() {
    return Array.from(new Float32Array(ex.memory.buffer, u32(ex.rekart_phys_step_dynamics_diag_ptr()), dynDiagLen));
  }
  function readPlayFx() {
    return Array.from(new Float32Array(ex.memory.buffer, u32(ex.rekart_phys_step_play_fx_ptr()), playFxLen));
  }
  function readExceed() {
    return Array.from(new Float32Array(ex.memory.buffer, u32(ex.rekart_phys_step_exceed_ptr()), exceedLen));
  }
  function readStartBoost() {
    return Array.from(new Float32Array(ex.memory.buffer, u32(ex.rekart_phys_step_start_boost_ptr()), startBoostLen));
  }
  function applyGrant(kind, durationMs = -1, throttleGate = 1, driftLock = 0) {
    return u32(ex.rekart_phys_step_grant_apply(kind, durationMs, throttleGate, driftLock));
  }
  function readGrantState() {
    return Array.from(
      new Float32Array(
        ex.memory.buffer,
        u32(ex.rekart_phys_step_grant_state_ptr()),
        u32(ex.rekart_phys_step_grant_state_floats()),
      ),
    );
  }
  function readSlotConsume() {
    return Array.from(new Float32Array(ex.memory.buffer, u32(ex.rekart_phys_step_slot_consume_ptr()), slotConsumeLen));
  }
  function readDriftDiagU32(name) {
    const u = new Uint32Array(ex.memory.buffer, driftDiagPtr, driftDiagWords);
    return u[stepSchema.stepDriftAttachDiagIoIndex(name)];
  }

  function clearStepEnvironment() {
    ex.rekart_phys_step_reset();
    ex.rekart_phys_track_unload();
    ex.rekart_phys_rail_reset();
    ex.rekart_phys_step_set_ground_obstacles(0);
    ex.rekart_phys_step_set_ground_obstacle_meta(0);
    ex.rekart_phys_step_set_reset_lock(0);
    ex.rekart_phys_step_set_drift_boost_time_ms(0);
    ex.rekart_phys_step_set_air_gravity_divisor(1.0);
    ex.rekart_phys_step_set_brake_gate_speed(0.0);
    ex.rekart_phys_step_set_lte_mode(0);
    ex.rekart_phys_step_set_exceed_input(0);
    ex.rekart_phys_step_set_exceed_config(0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  }

  function loadTrackScene(scene) {
    const ktkzPtr = u32(ex.rekart_phys_track_ktkz_staging_ptr());
    new Uint8Array(ex.memory.buffer, ktkzPtr, scene.ktkz.length).set(scene.ktkz);
    assert.equal(u32(ex.rekart_phys_track_load_ktkz(ktkzPtr, scene.ktkz.length)), TRACK_OK);
    const sidePtr = u32(ex.rekart_phys_track_sidecar_staging_ptr());
    new Uint8Array(ex.memory.buffer, sidePtr, scene.sidecar.length).set(scene.sidecar);
    assert.equal(u32(ex.rekart_phys_track_attach_sidecar(sidePtr, scene.sidecar.length)), TRACK_OK);
  }

  function loadRail(blobBytes, registerMesh = null) {
    const ptr = u32(ex.rekart_phys_rail_staging_ptr());
    new Uint8Array(ex.memory.buffer, ptr, blobBytes.length).set(blobBytes);
    assert.equal(u32(ex.rekart_phys_rail_load_blob(ptr, blobBytes.length)), OK);
    if (registerMesh !== null) {
      assert.equal(u32(ex.rekart_phys_rail_register(registerMesh)), OK);
    }
  }

  function writeObstacles(tris, metaRows) {
    const n = tris.length;
    const triPtr = u32(ex.rekart_phys_ground_query_obstacle_ptr());
    const triF32 = new Float32Array(ex.memory.buffer, triPtr, n * 9);
    for (let t = 0; t < n; t++) {
      for (let v = 0; v < 3; v++) {
        for (let a = 0; a < 3; a++) {
          triF32[t * 9 + v * 3 + a] = f32(tris[t][v][a]);
        }
      }
    }
    assert.equal(u32(ex.rekart_phys_step_set_ground_obstacles(n)), OK);
    if (metaRows) {
      const metaPtr = u32(ex.rekart_phys_ground_query_obstacle_meta_ptr());
      const metaF32 = new Float32Array(ex.memory.buffer, metaPtr, n * 4);
      for (let t = 0; t < n; t++) {
        for (let c = 0; c < 4; c++) metaF32[t * 4 + c] = f32(metaRows[t][c]);
      }
      assert.equal(u32(ex.rekart_phys_step_set_ground_obstacle_meta(n)), OK);
    }
  }

  function loadQuery(scaleX = 0.6, scaleY = 1.0, opts = {}) {
    const qU32 = new Uint32Array(ex.memory.buffer, queryPtr, queryWords);
    const qF32 = new Float32Array(ex.memory.buffer, queryPtr, queryWords);
    qU32.fill(0);
    qU32[stepSchema.stepQueryIoIndex("QUERY_MAGIC")] = stepSchema.REKART_PHYS_STEP_QUERY_MAGIC;
    qU32[stepSchema.stepQueryIoIndex("QUERY_FLAGS")] =
      stepSchema.REKART_PHYS_STEP_QUERY_FLAG_ENABLED | stepSchema.REKART_PHYS_STEP_QUERY_FLAG_SOURCE_TRACK;
    qU32[stepSchema.stepQueryIoIndex("QUERY_SCENE_GENERATION")] = u32(ex.rekart_phys_track_scene_generation());
    qF32[stepSchema.stepQueryIoIndex("QUERY_COLLISION_SCALE_X")] = f32(scaleX);
    qF32[stepSchema.stepQueryIoIndex("QUERY_COLLISION_SCALE_Y")] = f32(scaleY);
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_0")] = f32(opts.f218 ?? 1);
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_1")] = f32(opts.f21C ?? 1);
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_2")] = f32(opts.f220 ?? 1);
    assert.equal(u32(ex.rekart_phys_step_load_query()), OK);
  }

  function setupKart(opts = {}) {
    const io = ioView();
    io.fill(0);
    const pos = opts.position || [0, 0, 0.5];
    const vel = opts.velocity || [0, 0, 0];
    const ang = opts.angularVelocity || [0, 0, 0];
    const right = opts.right || [-1, 0, 0];
    const up = opts.up || [0, 0, 1];
    const fwd = opts.forward || [0, 1, 0];
    const quat = opts.orientation || [0, 0, 0, 1];
    setState(io, "POSITION_X", pos[0]);
    setState(io, "POSITION_Y", pos[1]);
    setState(io, "POSITION_Z", pos[2]);
    setState(io, "ORIENTATION_W", quat[0]);
    setState(io, "ORIENTATION_X", quat[1]);
    setState(io, "ORIENTATION_Y", quat[2]);
    setState(io, "ORIENTATION_Z", quat[3]);
    setState(io, "VELOCITY_X", vel[0]);
    setState(io, "VELOCITY_Y", vel[1]);
    setState(io, "VELOCITY_Z", vel[2]);
    setState(io, "ANGULAR_X", ang[0]);
    setState(io, "ANGULAR_Y", ang[1]);
    setState(io, "ANGULAR_Z", ang[2]);
    setState(io, "RIGHT_X", right[0]);
    setState(io, "RIGHT_Y", right[1]);
    setState(io, "RIGHT_Z", right[2]);
    setState(io, "UP_X", up[0]);
    setState(io, "UP_Y", up[1]);
    setState(io, "UP_Z", up[2]);
    setState(io, "FORWARD_X", fwd[0]);
    setState(io, "FORWARD_Y", fwd[1]);
    setState(io, "FORWARD_Z", fwd[2]);
    setState(io, "DRIFT_STATE", opts.driftState ?? 0);
    setState(io, "DRIFT_RECHECK_S", opts.recheckS ?? -1);
    setState(io, "TIME_MS", opts.timeMs ?? 0);
    if (opts.state) {
      for (const [k, v] of Object.entries(opts.state)) setState(io, k, v);
    }

    setConfig(io, "MASS", 100);
    setConfig(io, "WEIGHT", 980);
    setConfig(io, "FORWARD_ACCEL_FORCE", 2200);
    setConfig(io, "BACKWARD_ACCEL_FORCE", 1600);
    setConfig(io, "ACCELERATOR_SCALE", 1.0);
    setConfig(io, "GRIP_BRAKE_FORCE", 2000);
    setConfig(io, "SLIP_BRAKE_FORCE", 1400);
    setConfig(io, "DRIFT_ESCAPE_FORCE", 2400);
    setConfig(io, "DRIFT_BOOST_MUL", 1.3);
    setConfig(io, "DRAFT_MUL", 1.0);
    setConfig(io, "AIR_FRICTION", 0.0);
    setConfig(io, "DRAG_FACTOR", 0.0);
    setConfig(io, "DRAG_SCALE", 1.0);
    setConfig(io, "DF_MULTIPLIER", 1.0);
    setConfig(io, "DRIVE_AXIS_X", 0);
    setConfig(io, "DRIVE_AXIS_Y", 1);
    setConfig(io, "DRIVE_AXIS_Z", 0);
    setConfig(io, "CONTACT_AXIS_X", 0);
    setConfig(io, "CONTACT_AXIS_Y", 0);
    setConfig(io, "CONTACT_AXIS_Z", 1);
    setConfig(io, "MAX_STEER_DEG", 20);
    setConfig(io, "STEER_CONSTRAINT", 22);
    setConfig(io, "STEER_EXPONENT_SCALE", 1.0);
    setConfig(io, "FRONT_GRIP_FACTOR", 5.0);
    setConfig(io, "REAR_GRIP_FACTOR", 5.0);
    setConfig(io, "DRIFT_SLIP_FACTOR", 0.2);
    setConfig(io, "DRIFT_LEAN_FACTOR", 0.07);
    setConfig(io, "STEER_LEAN_FACTOR", 0.01);
    setConfig(io, "CORNER_DRAW_FACTOR", 0.2);
    setConfig(io, "DRIFT_TRIGGER_FACTOR", 0.2);
    setConfig(io, "DRIFT_TRIGGER_TIME_S", 0.2);
    setConfig(io, "WHEEL_CURVE_A", 2.0);
    setConfig(io, "WHEEL_CURVE_B", 0.5);
    setConfig(io, "WHEEL_PARAM_0", 120);
    setConfig(io, "WHEEL_PARAM_1", 0.9);
    setConfig(io, "WHEEL_PARAM_2", 0.6);
    setConfig(io, "WHEEL_PARAM_3", 1.0);
    setConfig(io, "WHEEL_PARAM_4", 0.1);
    setConfig(io, "WHEEL_PARAM_5", 0.1);
    setConfig(io, "WHEEL_PARAM_6", 0.2);
    setConfig(io, "WHEEL_PARAM_7", 0.3);
    setConfig(io, "WHEEL_PARAM_8", 1.0);
    setConfig(io, "WHEEL_PARAM_9", 1.0);
    setConfig(io, "WHEEL_PARAM_10", 120);
    setConfig(io, "GAUGE_CAP", 4000);
    setConfig(io, "DRIFT_GAUGE_FACTOR", 1.0);
    setConfig(io, "GAUGE_PRESERVE_FRACTION", 0.5);
    setConfig(io, "WALL_MAX_VEL_LOSS", 30);
    setConfig(io, "WALL_MIN_VEL_LOSS", 5);
    setConfig(io, "WALL_MIN_VEL_BOUND", 10);
    setConfig(io, "WALL_COOLDOWN_MS", 500);
    setConfig(io, "BODY_TO_WORLD_00", -1);
    setConfig(io, "BODY_TO_WORLD_11", -1);
    setConfig(io, "BODY_TO_WORLD_22", 1);
    setConfig(io, "RESERVED_CONFIG_0", 0);
    setConfig(io, "RESERVED_CONFIG_1", -1);
    setConfig(io, "RESERVED_CONFIG_2", 4200); // start_force_speed
    setConfig(io, "RESERVED_CONFIG_3", -1);   // start_force_item
    setConfig(io, "RESERVED_CONFIG_4", 1.3);  // boost_accel_factor
    setConfig(io, "RESERVED_CONFIG_5", 1.8);  // trans_accel_factor
    setConfig(io, "RESERVED_CONFIG_6", 1.2);  // dual_mul_accel_factor
    setConfig(io, "RESERVED_CONFIG_7", 1.1);  // inst_accel_factor
    setConfig(io, "RESERVED_CONFIG_8", -1);   // rail_accel_factor
    setConfig(io, "RESERVED_CONFIG_9", 1000); // start_booster_time_ms
    setConfig(io, "RESERVED_CONFIG_10", 3000);// normal_booster_time_ms
    setConfig(io, "RESERVED_CONFIG_11", 0);
    setConfig(io, "RESERVED_CONFIG_12", 0);
    setConfig(io, "BOOST_SPEED_TYPE", -1);
    if (opts.config) {
      for (const [k, v] of Object.entries(opts.config)) setConfig(io, k, v);
    }

    setFlag(io, "GROUNDED", opts.grounded ?? 1);
    setFlag(io, "GAUGE_CONTAINER_ACTIVE", 1);
    if (opts.flags) {
      for (const [k, v] of Object.entries(opts.flags)) setFlag(io, k, v);
    }

    if (opts.contacts) {
      setFlag(io, "CONTACT_COUNT", opts.contacts.length);
      opts.contacts.forEach((c, idx) => {
        const base = stepSchema.REKART_PHYS_STEP_CONTACTS_OFFSET + idx * 7;
        io[base + 0] = f32(c.normal[0]);
        io[base + 1] = f32(c.normal[1]);
        io[base + 2] = f32(c.normal[2]);
        io[base + 3] = f32(c.point[0]);
        io[base + 4] = f32(c.point[1]);
        io[base + 5] = f32(c.point[2]);
        io[base + 6] = f32(c.depth);
      });
    }

    if (opts.scene) {
      setScene(io, "ACTIVE", 1);
      setScene(io, "FLAGS", opts.scene.flags ?? 0);
      setScene(io, "RAIL_MESH_INDEX", opts.scene.railMeshIndex ?? 0);
      setScene(io, "RAIL_MIN_SPEED", opts.scene.railMinSpeed ?? 20);
      setScene(io, "RAIL_MAX_SPEED", opts.scene.railMaxSpeed ?? 83.3333);
      setScene(io, "GROUND_COLLISION_SCALE_X", opts.scene.scaleX ?? 0.6);
      setScene(io, "GROUND_COLLISION_SCALE_Y", opts.scene.scaleY ?? 1.0);
      setScene(io, "GROUND_WHEEL_OFFSET_SCALE", opts.scene.wheelScale ?? -1);
      setScene(io, "GROUND_HW_HIT", opts.scene.hwHit ?? 0);
      setScene(io, "GROUND_ITEM_OBSTACLE_COUNT", opts.scene.obstacleCount ?? 0);
    }

    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "rekart_phys_step_load_io");
  }

  function writeSurfaceExtras(requests) {
    const io = ioView();
    const base = stepSchema.REKART_PHYS_STEP_EXTRAS_OFFSET;
    io[base + EXTRAS_IDX.FLAGS] = stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE;
    io[base + EXTRAS_IDX.START_LINE_ADVANCE] = 0;
    io[base + EXTRAS_IDX.SURFACE_EVENT_COUNT] = requests.length;
    requests.forEach((req, idx) => {
      const rBase =
        stepSchema.REKART_PHYS_STEP_EXTRAS_OFFSET +
        4 +
        idx * stepSchema.REKART_PHYS_STEP_SURFACE_REQUEST_FLOATS;
      io[rBase + SURF_IDX.SURFACE_CODE] = req.surfaceCode;
      io[rBase + SURF_IDX.MESH_INDEX] = req.meshIndex ?? 0;
      io[rBase + SURF_IDX.NORMAL_X] = f32(req.normal[0]);
      io[rBase + SURF_IDX.NORMAL_Y] = f32(req.normal[1]);
      io[rBase + SURF_IDX.NORMAL_Z] = f32(req.normal[2]);
      io[rBase + SURF_IDX.KIND] = req.kind;
      for (let k = 0; k < 4; k++) {
        io[rBase + SURF_IDX.VALUE_0 + k] = f32(req.v ? req.v[k] ?? 0 : 0);
      }
    });
    assert.equal(u32(ex.rekart_phys_step_load_extras()), OK);
  }

  function runFrame(dtMs, controls = {}, opts = {}) {
    assert.equal(u32(ex.rekart_phys_input_begin_frame(dtMs, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(THROTTLE, controls.throttle ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(REVERSE, controls.reverse ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_number(STEER, controls.steer ?? 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(DRIFT, controls.drift ? 1 : 0)), OK);
    if (controls.boost !== undefined) {
      assert.equal(u32(ex.rekart_phys_input_set_flag(BOOST, controls.boost ? 1 : 0)), OK);
    }
    assert.equal(u32(ex.rekart_phys_input_commit_frame()), OK);

    const sceneArg = opts.scene ? u32(ex.rekart_phys_step_scene_ptr()) : 0;
    const extrasArg = opts.extras ? u32(ex.rekart_phys_step_extras_ptr()) : 0;
    let status;
    if (opts.query) {
      status = u32(
        ex.rekart_phys_step_frame_query(
          sceneArg,
          u32(ex.rekart_phys_input_active_frame_ptr()),
          dtMs,
          u32(ex.rekart_phys_step_state_ptr()),
          u32(ex.rekart_phys_step_config_ptr()),
          u32(ex.rekart_phys_step_query_ptr()),
          extrasArg,
          u32(ex.rekart_phys_step_snapshot_ptr()),
        ),
      );
    } else {
      status = u32(
        ex.rekart_phys_step_frame(
          sceneArg,
          u32(ex.rekart_phys_input_active_frame_ptr()),
          dtMs,
          u32(ex.rekart_phys_step_state_ptr()),
          u32(ex.rekart_phys_step_config_ptr()),
          u32(ex.rekart_phys_step_contacts_ptr()),
          u32(ex.rekart_phys_step_contact_count()),
          extrasArg,
          u32(ex.rekart_phys_step_snapshot_ptr()),
        ),
      );
    }
    assert.equal(status, OK, `step frame status=${status}`);
    assert.equal(
      u32(ex.rekart_phys_step_encode(u32(ex.rekart_phys_step_snapshot_ptr()), wirePtr, wireBytes)),
      OK,
    );
    const wire = new Uint8Array(ex.memory.buffer, wirePtr, wireBytes).slice();
    return stepSchema.decodeStepSnapshot(wire);
  }

  /* ====================================================================== */
  /* R2-1: Rail OUT_NEXT 600000.0f * up launch force (external force)       */
  /* ====================================================================== */

  await test("R2-1: rail OUT_NEXT from state 2/3 writes 600000*up launch (state 1 does not)", () => {
    function runOutNext(initialDriftState) {
      clearStepEnvironment();
      loadTrackScene(
        buildKtrkScene([floorQuad("FLOOR", -50, 50, -50, 50, -2)], { trackId: "r2_1" }),
      );
      const blob = buildOfficialRailGraphBlob([
        // Polyline extends to y=8 so 1.0m lookahead at y=4.9 stays inside rail_seg during Frame 1 substeps,
        // while crossing road_next's gate at y=5.0 fires OUT_NEXT with prev_state still 2 or 3!
        makeGraphElement(0, "rail_seg", 0, 8, [1], []),
        makeGraphElement(1, "road_next", 5, 25, [], [0]),
      ]);
      loadRail(blob);
      assert.equal(u32(ex.rekart_phys_rail_current_element()), 0);
      setupKart({
        position: [0, 4.9, 0.0],
        velocity: [0, 60, 0],
        driftState: initialDriftState,
        grounded: 1,
        scene: { flags: 0x1, railMinSpeed: 20, railMaxSpeed: 83.3333 },
      });
      // Frame 1: crosses y = 5 gate -> OUT_NEXT from rail_seg -> road_next!
      const f1 = runFrame(4, {}, { scene: true });
      assert.equal(u32(ex.rekart_phys_rail_current_element()), 1, "crossed into road_next");
      if (initialDriftState === 2 || initialDriftState === 3) {
        assert.equal(f1.rail.result, 0, "rail gate stayed OK (0) during Frame 1 (no rail_missing)");
        assert.ok(f1.kart.velocity[2] <= 0.0, `no mid-frame launch during Frame 1 (vz=${f1.kart.velocity[2]})`);
      }
      // Frame 2: consumes pending external force on substep front (dv_z = 600000 / 100 * 0.002 = +12 m/s).
      const f2 = runFrame(2, {}, { scene: true });
      return { f1, f2 };
    }

    const s2 = runOutNext(2);
    const s3 = runOutNext(3);
    const s1 = runOutNext(1);
    assert.equal(s2.f1.drift.state, 6, "state 2 OUT_NEXT transitions to state 6");
    assert.equal(s3.f1.drift.state, 6, "state 3 OUT_NEXT transitions to state 6");
    assert.ok(
      s2.f2.kart.velocity[2] - s2.f1.kart.velocity[2] > 11.0,
      `state 2 OUT_NEXT launches +12 m/s upward (dvz=${s2.f2.kart.velocity[2] - s2.f1.kart.velocity[2]})`,
    );
    assert.ok(
      s3.f2.kart.velocity[2] - s3.f1.kart.velocity[2] > 11.0,
      `state 3 OUT_NEXT launches +12 m/s upward (dvz=${s3.f2.kart.velocity[2] - s3.f1.kart.velocity[2]})`,
    );
    assert.ok(
      Math.abs(s1.f2.kart.velocity[2] - s1.f1.kart.velocity[2]) < 0.01,
      `state 1 OUT_NEXT must NOT launch (dvz=${s1.f2.kart.velocity[2] - s1.f1.kart.velocity[2]})`,
    );
  });

  /* ====================================================================== */
  /* R2-2: transAccelFactor Speed-mode gate & rail action_state==2          */
  /* ====================================================================== */

  await test("R2-2: transAccelFactor gated on state_field Speed mode & rail includes action_state 2", () => {
    // Part A: Pure boost_evaluate_io check (speed_type = 0 vs 1).
    const bPtr = u32(ex.rekart_phys_boost_io_ptr());
    const bLen = u32(ex.rekart_phys_boost_io_floats());
    const bView = new Float32Array(ex.memory.buffer, bPtr, bLen);
    const evalBoost = (speedType, actionState, driftState) => {
      bView.fill(0);
      bView[0] = 2200; // FORWARD_ACCEL_FORCE
      bView[1] = 100;  // MASS
      bView[2] = 1.0;  // ACCELERATOR_SCALE
      bView[3] = 1.3;  // BOOST_ACCEL_FACTOR
      bView[4] = 1.8;  // TRANS_ACCEL_FACTOR
      bView[5] = 1.2;  // DUAL_MUL_ACCEL_FACTOR
      bView[6] = 1.1;  // INST_ACCEL_FACTOR
      bView[7] = 1.3;  // DRIFT_BOOST_MUL
      bView[8] = 1.0;  // DRAFT_MUL
      bView[9] = 1.0;  // RAIL_ACCEL_FACTOR
      // Input offset = 19:
      const IN = 19;
      // FLAGS_PRESENT: TRANSFORM_ITEM_ACTIVE (0x4) | PRESENT_SPEED_TYPE (0x100000) | PRESENT_RAIL_ACCEL_FACTOR (0x800)
      bView[IN + 0] = 0x100804;
      bView[IN + 1] = actionState;
      bView[IN + 2] = 1000; // ACTION_REMAINING_MS
      bView[IN + 5] = 1;    // TRANSFORM_ITEM_ACTIVE
      bView[IN + 9] = 1;    // BOOST_INPUT_AUX_A (throttle)
      bView[IN + 15] = driftState === 3 ? 1 : 0; // RAIL_GATE_OK
      bView[IN + 19] = 0; bView[IN + 20] = 10; bView[IN + 21] = 0; // RAIL_PROJ
      bView[IN + 22] = 0; bView[IN + 23] = 0;  bView[IN + 24] = 0; // POS
      bView[IN + 25] = 0; bView[IN + 26] = 1;  bView[IN + 27] = 0; // FWD
      bView[IN + 28] = driftState;
      bView[IN + 29] = 2; // DEFAULT rail accel source
      bView[IN + 30] = speedType;
      assert.equal(u32(ex.rekart_phys_boost_evaluate_io()), OK);
      const OUT = 50;
      return { driveFactor: bView[OUT + 1], extraForceY: bView[OUT + 3] };
    };
    // Normal drive state 3: Speed mode uses trans(1.8), Item mode falls back to boost(1.3).
    close(evalBoost(1, 3, 0).driveFactor, 1.8, 1e-5, "drive state 3 Speed mode uses trans_factor");
    close(evalBoost(0, 3, 0).driveFactor, 1.3, 1e-5, "drive state 3 Item mode falls back to boost_factor");
    // Rail v-term (driftState == 3) state 2: Speed mode uses trans(1.8), Item mode falls back to boost(1.3).
    const railSpeed = evalBoost(1, 2, 3);
    const railItem = evalBoost(0, 2, 3);
    close(railSpeed.extraForceY / railItem.extraForceY, 1.8 / 1.3, 1e-4, "rail v-term Speed vs Item ratio");

    // Part B: End-to-end step.c rail v-term with action_state == 2 + transform_state == 2.
    function runRailAction2(speedType) {
      clearStepEnvironment();
      loadTrackScene(buildKtrkScene([floorQuad("FLOOR", -50, 50, -50, 50, 0)], { trackId: "r2_2" }));
      loadRail(buildLinearRailBlob({ y0: -100, y1: 100, z: 0 }), 0);
      setupKart({
        position: [0, 0, 0.2],
        velocity: [0, 50, 0], // 180 km/h -> auto-transform to state 2
        driftState: 3, // rail v-term runs in drift state 3
        config: {
          AUTO_CHARGE_LOW_SPEED_KMH: 100,
          BOOST_SPEED_TYPE: speedType,
          RESERVED_CONFIG_4: 1.3,
          RESERVED_CONFIG_5: 1.8,
        },
        scene: { flags: 0x1, railMeshIndex: 0, railMinSpeed: 20, railMaxSpeed: 120 },
      });
      // Enable transform booster with 10 ms transform time and step 0 -> 1 -> 2!
      assert.equal(u32(ex.rekart_phys_step_set_boost_features(1, 0, 0, 0, 0)), OK);
      assert.equal(u32(ex.rekart_phys_step_set_transform_time_ms(10)), OK);
      runFrame(10, { throttle: 1 }, { scene: true });
      runFrame(10, { throttle: 1 }, { scene: true });
      assert.equal(u32(ex.rekart_phys_step_transform_state()), 2, "transform reached state 2");
      // Grant action_state == 2 (INPUT_STATE) with live instant_boost_active_s (0.5s) and measure 1 substep rail extraForce!
      assert.equal(u32(ex.rekart_phys_step_seed_transient(0, 0.0, 0.5, 0, 0)), OK);
      assert.equal(applyGrant(GRANT.INPUT_STATE, -1, 1, 0), OK);
      const snap = runFrame(2, { throttle: 1 }, { scene: true });
      return snap.boost.extraForce[1];
    }
    const fSpeed = runRailAction2(1);
    const fItem = runRailAction2(0);
    assert.ok(fSpeed > 0 && fItem > 0, `rail extraForce positive (${fSpeed}, ${fItem})`);
    close(fSpeed / fItem, 1.8 / 1.3, 1e-4, "step.c rail action_state==2 uses trans(1.8) in Speed and boost(1.3) in Item");
  });

  /* ====================================================================== */
  /* R2-3: press_control_lock sets CONTROL_LOCK on rail v-term       */
  /* ====================================================================== */

  await test("R2-3: press_control_lock (state_field) sets CONTROL_LOCK on rail v-term", () => {
    // Trigger press100 in state 1 (state_flag == 0 runs obstacle collision -> sets press lock = 1),
    // attach 1 -> 2 -> 3 (rail v-term runs in state 3!), and verify CONTROL_LOCK suppresses v-term!
    function runRailLockCase(triggerPress100) {
      clearStepEnvironment();
      loadTrackScene(
        buildKtrkScene([floorQuad("rail_FLOOR", -50, 50, -50, 1500, 0)], {
          trackId: "r2_3_clean",
          meshProperties: [{ index: 0, surfaceCode: SURFACE_CODE.OTHER, railSurfaceId: 1 }],
        }),
      );
      loadRail(buildLinearRailBlob({ y0: -100, y1: 2000, z: 0 }), 0);
      if (triggerPress100) {
        writeObstacles(
          [[[-2, -2, 1.2], [2, -2, 1.2], [0, 2, 1.2]]],
          [[0, 0, -60, 3]], // press100 -> sets press_control_lock = 1, squish_timer_ms = 500
        );
      }
      setupKart({
        position: [0, 0, 0.2],
        velocity: [0, 30, 0],
        driftState: 1,
        recheckS: -1,
        config: { DRIFT_TRIGGER_TIME_S: 0.001 },
        scene: {
          flags: 0x5,
          railMeshIndex: 0,
          railMinSpeed: 20,
          railMaxSpeed: 120,
          obstacleCount: triggerPress100 ? 1 : 0,
        },
      });
      loadQuery(0.6, 1.0);
      // Frame 1 (20 ms): recheck timer=0.01 expires -> attaches 1->2; press100 runs on substep 0 (state 1)!
      runFrame(20, { throttle: 1 }, { scene: true, query: true });
      if (triggerPress100) {
        assert.equal(u32(ex.rekart_phys_step_press_lock()), 1, "press100 set press lock");
      }
      ex.rekart_phys_step_set_ground_obstacles(0);
      ex.rekart_phys_step_set_ground_obstacle_meta(0);
      // Advance until rail transitions 2 -> 3 (rail v-term active in state 3!).
      let snap = null;
      for (let i = 0; i < 40; i++) {
        snap = runFrame(20, { throttle: 1 }, { scene: true, query: true });
        if (snap.drift.state === 3) break;
      }
      assert.equal(snap.drift.state, 3, "reached rail state 3");
      return runFrame(2, { throttle: 1 }, { scene: true, query: true });
    }

    const unlocked = runRailLockCase(false);
    const locked = runRailLockCase(true);
    assert.ok(unlocked.boost.vTermApplied === true && unlocked.boost.extraForce[1] > 1000,
      `unlocked rail v-term applies forward force (got ${unlocked.boost.extraForce[1]})`);
    assert.equal(locked.boost.vTermApplied, false,
      "state_field lock sets CONTROL_LOCK and suppresses rail v-term");
    assert.ok(
      locked.boost.extraForce === null || Math.abs(locked.boost.extraForce[1]) < 1e-5,
      "locked rail v-term extraForce is absent or 0",
    );
  });

  /* ====================================================================== */
  /* R2-4: Non-state-2 grants must NOT clear instant_boost_active_s         */
  /* ====================================================================== */

  await test("R2-4: non-state-2 grant preserves instant_boost_active_s", () => {
    // Observe instant_boost_active_s persistence directly through mode-2 slip velocity correction:
    // v = 0.5*v + 0.5*(cross(right, contact_axis) * |v|) ONLY runs when instant_boost_active_s > 0!
    function runMode2Slip(seedInstantBoost) {
      clearStepEnvironment();
      setupKart({
        position: [0, 0, 0.5],
        velocity: [4, 20, 0], // |lat_ratio| = 0.196 < wheel.slip_limit (0.3) so slip reset does not trigger
        grounded: 1,
        flags: { WHEEL_SLIP_INDEX: 2 },
      });
      if (seedInstantBoost) {
        assert.equal(u32(ex.rekart_phys_step_seed_transient(0, 0.0, 0.5, 0, 0)), OK);
      }
      // Apply non-state-2 grant (GRANT.ITEM_NORMAL -> state 3) — MUST NOT clear instant_boost_active_s!
      assert.equal(applyGrant(GRANT.ITEM_NORMAL, 3000, 1, 0), OK);
      // Throttle rising edge arms slip_vel_fix_armed = 1; mode-2 slip checks instant_boost_active_s > 0!
      const snap = runFrame(2, { throttle: 1 });
      assert.equal(snap.boost.actionState, 3, "state 3 granted");
      return snap.kart.velocity[0];
    }
    const vxNoInstant = runMode2Slip(false);
    const vxWithInstant = runMode2Slip(true);
    // With instant_boost_active_s preserved (> 0), mode-2 slip halves vx (~2 vs ~4)!
    assert.ok(vxNoInstant > 3.5, `without state_field, vx stays ~4 (got ${vxNoInstant})`);
    assert.ok(vxWithInstant < 2.5, `with state_field preserved across state-3 grant, mode-2 slip halves vx (got ${vxWithInstant})`);
  });

  /* ====================================================================== */
  /* R2-5: Wall-gauge 3-phase split & soft incoming obstacle trigger        */
  /* ====================================================================== */

  await test("R2-5: wall-gauge 3-phase split (eval/payout/hit) & soft obstacle arms wall-gauge + exceed", () => {
    // Part A: Pure C exports eval/payout/full_event/hit unit==1.0f gating.
    const gPtr = u32(ex.rekart_phys_gauge_scratch_ptr());
    const gF32 = new Float32Array(ex.memory.buffer, gPtr, u32(ex.rekart_phys_gauge_scratch_capacity()));
    const gU32 = new Uint32Array(ex.memory.buffer, gPtr, u32(ex.rekart_phys_gauge_scratch_capacity()));
    gF32.fill(0);
    const stPtr = gPtr + 0 * 4;
    const inPtr = gPtr + 60 * 4;
    const outPtr = gPtr + 72 * 4;
    // cap = 0 -> unit = 1.0f; arm wall at t=100, speed=100, eval at t=700, speed=50!
    gF32[0] = 0.0;   // committed
    gF32[8] = 100.0; // wall_arm_speed_kmh
    gU32[9] = 100;   // wall_arm_ms
    gF32[60] = 0.1;  // dt
    gF32[61] = 0.0;  // cap = 0 -> unit = 1.0f!
    gF32[62] = 50.0; // speed_kmh (loss = 50)
    gF32[63] = 50.0; // max_vel_loss
    gF32[64] = 5.0;  // min_vel_loss
    gF32[65] = 10.0; // min_vel_bound
    gU32[66] = 1000; // cooldown_ms
    gU32[67] = 700;  // now_ms (>= 100 + 500)
    gU32[68] = 1;    // hit
    // hit MUST return 0 when unit == 1.0f
    assert.equal(u32(ex.rekart_phys_gauge_wall_hit(stPtr, inPtr, outPtr)), 0, "wall_hit gated out when unit==1");
    // eval MUST return 1 even when unit == 1.0f
    assert.equal(u32(ex.rekart_phys_gauge_wall_eval(stPtr, inPtr, outPtr)), 1, "wall_eval runs when unit==1");
    assert.equal(gU32[73], 1, "wall_eval charged rate/pending");
    // payout MUST return 1 even when unit == 1.0f and clamp committed to unit = 1.0f!
    assert.equal(u32(ex.rekart_phys_gauge_wall_payout(stPtr, inPtr, outPtr)), 1, "wall_payout runs when unit==1");
    assert.ok(gF32[0] > 0 && gF32[0] <= 1.0, `wall_payout paid & clamped to unit=1 (committed=${gF32[0]})`);

    // Part A2: rekart_phys_gauge_wall_full_event settles an open drift session
    // into committed = min(committed + pending, cap), clears session/age/pending (copying
    // pending -> last_pending without touching pending_nonzero), clears wall_arm_ms, stamps
    // wall_last_ms = now_ms, and writes 1.01f ONLY when committed != cap!
    {
      // Case 1: open session settles below cap -> writes 1.01f to wall_rate & wall_pending.
      gF32.fill(0);
      gF32[0] = 1000.0; // committed
      gF32[1] = 500.0;  // pending
      gF32[2] = 0.75;   // age
      gU32[4] = 1;      // session = 1
      gU32[5] = 1;      // pending_nonzero — untouched by wall_full_event
      gU32[9] = 250;    // wall_arm_ms
      gF32[61] = 4000.0; // cap
      gU32[66] = 1000;   // cooldown_ms
      gU32[67] = 900;    // now_ms
      gU32[69] = 1;      // full_event
      assert.equal(u32(ex.rekart_phys_gauge_wall_full_event(stPtr, inPtr, outPtr)), 1);
      close(gF32[0], 1500.0, 1e-5, "wall_full_event settles committed = 1000 + 500");
      close(gF32[1], 0.0, 1e-6, "wall_full_event zeroes pending");
      close(gF32[2], 0.0, 1e-6, "wall_full_event zeroes age");
      close(gF32[3], 500.0, 1e-5, "wall_full_event copies pending -> last_pending");
      assert.equal(gU32[4], 0, "wall_full_event clears session");
      assert.equal(gU32[5], 1, "wall_full_event leaves pending_nonzero untouched");
      assert.equal(gU32[9], 0, "wall_full_event clears wall_arm_ms");
      assert.equal(gU32[10], 900, "wall_full_event stamps wall_last_ms = now_ms");
      close(gF32[6], 1.01, 1e-5, "committed < cap writes wall_rate = 1.01f");
      close(gF32[7], 1.01, 1e-5, "committed < cap writes wall_pending = 1.01f");
      assert.equal(gU32[73], 1, "out->charged == 1 when committed != cap");

      // Case 2: open session settles up to cap (3800 + 500 -> clamped 4000 == cap) -> SKIPS 1.01f!
      gF32.fill(0);
      gF32[0] = 3800.0;
      gF32[1] = 500.0;
      gF32[2] = 0.5;
      gU32[4] = 1;
      gU32[9] = 300;
      gF32[61] = 4000.0;
      gU32[66] = 1000;
      gU32[67] = 1200;
      gU32[69] = 1;
      assert.equal(u32(ex.rekart_phys_gauge_wall_full_event(stPtr, inPtr, outPtr)), 1);
      close(gF32[0], 4000.0, 1e-5, "wall_full_event clamps settled committed to cap");
      assert.equal(gU32[4], 0, "session cleared even when clamped to cap");
      assert.equal(gU32[9], 0, "wall_arm_ms cleared when committed == cap");
      assert.equal(gU32[10], 1200, "wall_last_ms stamped even when committed == cap");
      close(gF32[6], 0.0, 1e-6, "wall_full_event: skips wall_rate=1.01f when committed == cap");
      close(gF32[7], 0.0, 1e-6, "wall_full_event: skips wall_pending=1.01f when committed == cap");
      assert.equal(gU32[73], 0, "out->charged == 0 when committed == cap");
    }

    // Part B: Soft incoming dynamic obstacle contact arms BOTH wall-gauge & Exceed!
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("FLOOR", -50, 50, -50, 50, -5)], { trackId: "r2_5_soft" }));
    // Horizontal obstacle triangle at z = 1.5 (inside obstacle OBB [0.8, 2.2]; normal=(0,0,1) -> SOFT contact!)
    writeObstacles(
      [[[-5, -5, 1.5], [5, -5, 1.5], [0, 5, 1.5]]],
      [[0, 0, 0, 0]],
    );
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 40, -10], // incoming along -normal (dot = -10 < 0), speed > 10 km/h
      grounded: 1,
      config: { WALL_COOLDOWN_MS: 500, WALL_MIN_VEL_BOUND: 10, WALL_MIN_VEL_LOSS: 5, WALL_MAX_VEL_LOSS: 30 },
      scene: { flags: 0x0, obstacleCount: 1 },
    });
    loadQuery(0.6, 1.0);
    assert.equal(u32(ex.rekart_phys_step_set_exceed_config(2500, 750, 10, 5, 0.06, 0.06, 0.25, 0, 0, 500)), OK);
    const snap = runFrame(2, { throttle: 0 }, { scene: true, query: true });
    assert.ok(snap.gauge.wallArmMs > 0, `soft obstacle contact armed wall-gauge (wallArmMs=${snap.gauge.wallArmMs})`);
    const exc = readExceed();
    assert.equal(exc[8], 1, "soft obstacle contact armed Exceed wall-charge (exceed.wall_armed === 1)");
  });

  /* ====================================================================== */
  /* R2-6: UV direction fallback (du21 < 0, (-1,-1,-1))                     */
  /* ====================================================================== */

  await test("R2-6: ground_compute_uv_dir fallback tests du21 < 0 and returns (-1,-1,-1) on degenerate UV", () => {
    // Use step.c BS_IMPULSE to observe exact uv_dir directly (zero struct-offset guessing)!
    function observeDir190ViaBS(uvs) {
      clearStepEnvironment();
      loadTrackScene(
        buildKtrkScene([floorQuad("UV_FLOOR", -10, 10, -10, 10, -0.2, { uvs })], {
          trackId: "r2_6_bs",
          meshProperties: [{
            index: 0,
            surfaceCode: SURFACE_CODE.BS,
            descriptorKind: "code",
            eventKind: SURFACE_KIND.BS_IMPULSE,
            eventV: [1000, 0, 0, 0],
          }],
        }),
      );
      setupKart({
        position: [5, -5, 0],
        velocity: [0, 0, 0],
        scene: { flags: 0x4, scaleX: 0.1, scaleY: 0.1, wheelScale: -1 },
      });
      runFrame(2, {}, { scene: true });
      const diag = readDynDiag();
      return [diag[0] / 3000, diag[1] / 3000, diag[2] / 3000];
    }

    // Fallback enters when |du_diff| = |u2 - u1| <= 1e-5f; p2 - p1 = (0, +20, 0), output = -(dir/|dir|).
    // Case A: du21 = -5e-6 < 0, dv21 = +1 > 0 -> du21 < 0 negates (p2-p1) -> outer negate gives (0, +1, 0)!
    // (Old buggy dv21 < 0 did NOT negate -> outer negate gave (0, -1, 0).)
    const dirNeg = observeDir190ViaBS([[0, 0], [1e-5, 0], [5e-6, 1], [0, 1]]);
    close(dirNeg[0], 0, 1e-4, "fallback du21 < 0 uv_dir.x");
    close(dirNeg[1], 1, 1e-4, "fallback du21 < 0 negates p2-p1 -> uv_dir.y == +1");
    close(dirNeg[2], 0, 1e-4, "fallback du21 < 0 uv_dir.z");

    // Case B: du21 = +5e-6 > 0, dv21 = -1 < 0 -> du21 < 0 is FALSE -> outer negate gives (0, -1, 0)!
    const dirPos = observeDir190ViaBS([[0, 0], [5e-6, 1], [1e-5, 0], [0, 0]]);
    close(dirPos[1], -1, 1e-4, "fallback du21 > 0 (despite dv21 < 0) keeps p2-p1 -> uv_dir.y == -1");

    // Case C: Non-finite len_sq (long skinny triangle |e1 x e2|=1e17 finite, t=6.67e4 -> dir~6.67e20 -> len_sq=+Inf) -> (-1,-1,-1)!
    {
      clearStepEnvironment();
      loadTrackScene(
        buildKtrkScene(
          [
            {
              name: "UV_DEGEN",
              texture: "r2audit",
              flags: 1,
              vertices: [
                [-10, -10, -0.2, -2e38, 0],
                [10, -10, -0.2, 0, 0],
                [-10, 10, -0.2, 2e38, 1],
              ],
              indices: [0, 1, 2],
            },
          ],
          {
            trackId: "r2_6_bs_degen",
            meshProperties: [{
              index: 0,
              surfaceCode: SURFACE_CODE.BS,
              descriptorKind: "code",
              eventKind: SURFACE_KIND.BS_IMPULSE,
              eventV: [1000, 0, 0, 0],
            }],
          },
        ),
      );
      setupKart({
        position: [-2, -2, 0],
        velocity: [0, 0, 0],
        scene: { flags: 0x4, scaleX: 0.1, scaleY: 0.1, wheelScale: -1 },
      });
      runFrame(2, {}, { scene: true });
      const diag = readDynDiag();
      const dirDegen = [diag[0] / 3000, diag[1] / 3000, diag[2] / 3000];
      close(dirDegen[0], -1, 1e-4, "degenerate UV uv_dir.x == -1");
      close(dirDegen[1], -1, 1e-4, "degenerate UV uv_dir.y == -1");
      close(dirDegen[2], -1, 1e-4, "degenerate UV uv_dir.z == -1");
    }
  });

  /* ====================================================================== */
  /* R2-7: Per-triangle |n.z|>=0.65 ray gate & raw obstacle displacement    */
  /* ====================================================================== */

  await test("R2-7: per-triangle vertical ray gate & raw scaled obstacle displacement", () => {
    const TQ_HIT = 1;
    clearStepEnvironment();
    const nz = 0.5;
    const nx = Math.sqrt(1 - nz * nz);
    const meshes = [];
    for (let i = 0; i < 20; i++) {
      meshes.push(tiltedPlaneQuad(`STEEP_${i}`, nx, nz, [0, 0, -0.02 - i * 0.015]));
    }
    meshes.push(floorQuad("FLOOR", -10, 10, -10, 10, -0.45));
    loadTrackScene(buildKtrkScene(meshes, { trackId: "r2_7_vgate" }));
    const tqPtr = u32(ex.rekart_phys_track_query_scratch_ptr());
    const tqF = new Float32Array(ex.memory.buffer, tqPtr, 32);
    const tqU = new Uint32Array(ex.memory.buffer, tqPtr, 32);
    const origPtr = tqPtr + 16 * 4;
    const dirPtr = tqPtr + 20 * 4;
    tqF[16] = 0; tqF[17] = 0; tqF[18] = 0.5;
    tqF[20] = 0; tqF[21] = 0; tqF[22] = -1;
    // Flag 0 (no vertical gate): hits top steep panel (mesh 0).
    assert.equal(u32(ex.rekart_phys_track_query_ray(origPtr, dirPtr, 2.0, 0, tqPtr)), TQ_HIT);
    assert.equal(tqU[7], 0, "flag 0 hits top steep mesh 0");
    // Flag 2 (VERTICAL_GATE): filters all 20 steep panels per-triangle and hits floor (mesh 20)!
    assert.equal(u32(ex.rekart_phys_track_query_ray(origPtr, dirPtr, 2.0, 2, tqPtr)), TQ_HIT);
    assert.equal(tqU[7], 20, "flag 2 (VERTICAL_GATE) filters 20 steep panels and hits floor mesh 20");

    // Part B: Non-unit up = [0, 0, 0.5] scales obstacle ray to 0.5 m (raw displacement, NOT normalized).
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("DEEP", -10, 10, -10, 10, -10)], { trackId: "r2_7_obs" }));
    writeObstacles([[[-5, -5, -0.45], [5, -5, -0.45], [0, 5, -0.45]]], [[0, 0, 0, 0]]);
    const gqPtr = u32(ex.rekart_phys_ground_query_scratch_ptr());
    const gqInF = new Float32Array(ex.memory.buffer, gqPtr, 31);
    const gqInU = new Uint32Array(ex.memory.buffer, gqPtr, 31);
    const gqOutU = new Uint32Array(ex.memory.buffer, gqPtr + 31 * 4, 102);
    gqInF.fill(0);
    // Position z=0, right=(-1,0,0), up=(0,0,0.5), forward=(0,1,0):
    // wheel origin z = 0 + 0.5*0.5 = 0.25; disp = -2*0.5*(0,0,0.5) = (0,0,-0.5)
    // Ray reaches z in [0.25, -0.25]; obstacle at z = -0.45 is 0.70 m below origin -> MUST MISS!
    // (If direction had been normalized to (0,0,-1) with max_dist=1.0, it would reach z=-0.75 and falsely hit!)
    gqInF[3] = -1; gqInF[8] = 0.5; gqInF[10] = 1;
    gqInF[12] = 0.1; gqInF[13] = 0.1; gqInF[14] = 0.8; gqInU[15] = 1;
    gqInU[16] = 0; // query_flag
    gqInU[17] = u32(ex.rekart_phys_track_scene_generation());
    gqInF[18] = 1; gqInF[19] = 1; gqInF[20] = 1; // wheel_gate
    gqInU[29] = u32(ex.rekart_phys_ground_query_obstacle_ptr());
    gqInU[30] = 1;
    assert.equal(u32(ex.rekart_phys_ground_query_run(gqPtr, gqPtr + 31 * 4)), OK);
    assert.equal(gqOutU[1], 0, "scaled obstacle ray (|up|=0.5 -> len 0.5m) misses obstacle 0.70m below");
    // Now move obstacle to z = -0.10 (0.35m below origin <= 0.5m) -> MUST HIT!
    writeObstacles([[[-5, -5, -0.10], [5, -5, -0.10], [0, 5, -0.10]]], [[0, 0, 0, 0]]);
    assert.equal(u32(ex.rekart_phys_ground_query_run(gqPtr, gqPtr + 31 * 4)), OK);
    assert.equal(gqOutU[1], 4, "scaled obstacle ray hits obstacle 0.35m below");
  });

  /* ====================================================================== */
  /* R2-8: Banked MR/HW surface event gate & DF state_flag gate             */
  /* ====================================================================== */

  await test("R2-8: surface_event_apply_with_dir_ex vertical bypass & DF runs under state_flag||grounded", () => {
    const sePtr = u32(ex.rekart_phys_surface_event_scratch_ptr());
    const seU = new Uint32Array(ex.memory.buffer, sePtr, 40);
    const seF = new Float32Array(ex.memory.buffer, sePtr, 40);
    seU.fill(0);
    const payPtr = sePtr;
    const inPtr = sePtr + 5 * 4;
    const outPtr = sePtr + 17 * 4;
    // Payload: DJ_REPLACE (3), v = [10, 20, 5, 0]
    seU[0] = SURFACE_KIND.DJ_REPLACE;
    seF[1] = 10; seF[2] = 20; seF[3] = 5;
    // Input: surface_code = DJ(2), normal = [0.866, 0, 0.5] (|nz| < 0.65)
    seU[5] = SURFACE_CODE.DJ;
    seU[6] = 0;
    seF[7] = Math.sqrt(0.75); seF[8] = 0; seF[9] = 0.5;
    // uv_dir vector (valid non-null pointer in scratch): use track_query scratch!
    const dirPtr = u32(ex.rekart_phys_track_query_scratch_ptr());
    new Float32Array(ex.memory.buffer, dirPtr, 3).set([0, 1, 0]);
    // skip_vertical_gate = 0 -> blocked!
    assert.equal(u32(ex.rekart_phys_surface_event_apply_with_dir_ex(inPtr, dirPtr, payPtr, 0, outPtr)), OK);
    assert.equal(seU[17], 0, "skip_vertical_gate=0 blocks banked DJ");
    assert.equal(seU[19], 2, "blocked_reason == VERTICAL_GATE");
    // skip_vertical_gate = 1 -> fires!
    assert.equal(u32(ex.rekart_phys_surface_event_apply_with_dir_ex(inPtr, dirPtr, payPtr, 1, outPtr)), OK);
    assert.equal(seU[17], 1, "skip_vertical_gate=1 fires banked DJ");
    close(seF[17 + 5], 10, 1e-5, "banked DJ velocity.x == 10");

    // Part B: DF runs when state_flag == 1 even with grounded == 0, soft_primary == 0, soft_rear == 0!
    clearStepEnvironment();
    setupKart({
      position: [0, 0, 2],
      velocity: [0, 30, 0],
      driftState: 2, // state_flag = 1
      grounded: 0,   // step_contact_gate = 0!
      config: { DRAG_FACTOR: 0.5, DRAG_SCALE: 1.0, DF_MULTIPLIER: 1.0 },
    });
    writeSurfaceExtras([
      { surfaceCode: SURFACE_CODE.DF, normal: [0, 0, 1], kind: SURFACE_KIND.DF, v: [4.0, 0, 0, 0] },
      { surfaceCode: SURFACE_CODE.DJ, normal: [0, 0, 1], kind: SURFACE_KIND.DJ_REPLACE, v: [0, 99, 0, 0] },
    ]);
    const snap = runFrame(2, {}, { extras: true });
    // DJ must NOT fire (step_contact_gate == 0), while DF MUST fire (state_flag || grounded)!
    assert.ok(snap.kart.velocity[1] < 30.0, `DF applied drag under state_flag=1, grounded=0 (vy=${snap.kart.velocity[1]})`);
    assert.equal(snap.surface.applied, 1, "DF fired (and DJ was skipped by contact gate)");

    // Part C: skip_vertical_gate is XOR (`(softPrimary || softRear) ^ state_flag`),
    // NOT OR — so `(softPrimary || softRear) && state_flag == 1` RE-ENABLES the vertical gate!
    function runBankedDj(driftState, softPrimary, softRear) {
      clearStepEnvironment();
      setupKart({
        position: [0, 0, 0.5],
        velocity: [0, 20, 0],
        driftState,
        grounded: 1,
        flags: { SOFT_CONTACT_PRIMARY: softPrimary, SOFT_CONTACT_REAR: softRear },
      });
      writeSurfaceExtras([
        {
          surfaceCode: SURFACE_CODE.DJ,
          normal: [Math.sqrt(0.75), 0, 0.5], // |n.z| = 0.5 < 0.65 (banked)
          kind: SURFACE_KIND.DJ_REPLACE,
          v: [0, 99, 0, 0],
        },
      ]);
      return runFrame(2, {}, { extras: true });
    }
    assert.equal(runBankedDj(0, 0, 0).surface.applied, 0, "XOR 0^0=0: vertical gate blocks banked DJ");
    assert.equal(runBankedDj(0, 1, 0).surface.applied, 1, "XOR 1^0=1: softPrimary=1, state_flag=0 skips vertical gate");
    assert.equal(runBankedDj(2, 0, 0).surface.applied, 1, "XOR 0^1=1: softPrimary=0, state_flag=1 skips vertical gate");
    assert.equal(runBankedDj(2, 1, 0).surface.applied, 0, "XOR 1^1=0: softPrimary=1 && state_flag=1 RE-ENABLES vertical gate");
    assert.equal(runBankedDj(2, 0, 1).surface.applied, 0, "XOR 1^1=0: softRear=1 && state_flag=1 RE-ENABLES vertical gate");
  });

  /* ====================================================================== */
  /* R2-9: Obstacle collision: no 15-cap, inline press100, impact speeds    */
  /* ====================================================================== */

  await test("R2-9: obstacle collision removes 15-cap, runs press100 inline even when hit==0, separates impact speeds", () => {
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("DEEP", -50, 50, -50, 50, -10)], { trackId: "r2_9" }));
    // 17 overlapping obstacle triangles inside OBB z in [0.8, 2.2]: first 16 are vertical walls (x=0), 17th is press100!
    const tris = [];
    const meta = [];
    for (let i = 0; i < 16; i++) {
      tris.push([[0, -2, 0], [0, 2, 0], [0, 0, 3]]);
      meta.push([0, 0, 0, 0]);
    }
    // 17th triangle (index 16, past old 15-contact cap!) at z=1.5 with normal=(0,0,1) and kart moving UP (+5) so hit == 0,
    // yet press100 (meta_flags = 3) MUST still execute inline and zero velocity!
    tris.push([[-2, -2, 1.5], [2, -2, 1.5], [0, 2, 1.5]]);
    meta.push([0, 0, -60, 3]);
    writeObstacles(tris, meta);
    setupKart({
      position: [0, 0, 0.5],
      velocity: [20, 0, 5],
      grounded: 1,
      scene: { flags: 0x0, obstacleCount: 17 },
    });
    loadQuery(0.6, 1.0);
    const snap = runFrame(2, {}, { scene: true, query: true });
    assert.equal(u32(ex.rekart_phys_step_press_lock()), 1, "17th obstacle (>15 cap) executed press100 inline even when hit==0");
    close(snap.kart.velocity[0], 0, 1e-4, "press100 zeroed velocity.x");
    close(snap.kart.velocity[2], 0, 1e-4, "press100 zeroed velocity.z");
    const diag = readDynDiag();
    close(diag[8], 0, 1e-5, "hard obstacle contact never writes last_wall_impact_speed");
    close(diag[9], 0, 1e-5, "press100 zeroes last_ground_impact_speed (state_field)");

    // Separate test: soft obstacle contact updates last_ground_impact_speed, hard does NOT write it.
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("DEEP", -50, 50, -50, 50, -10)], { trackId: "r2_9_imp" }));
    writeObstacles(
      [[[-2, -2, 1.5], [2, -2, 1.5], [0, 2, 1.5]]], // normal = (0,0,1) -> soft, inside OBB [0.8, 2.2]
      [[0, 0, 0, 0]],
    );
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 0, -8],
      grounded: 1,
      scene: { flags: 0x0, obstacleCount: 1 },
    });
    loadQuery(0.6, 1.0);
    runFrame(2, {}, { scene: true, query: true });
    const dSoft = readDynDiag();
    assert.ok(dSoft[9] > 7.0, `soft obstacle contact writes last_ground_impact_speed (${dSoft[9]})`);
    close(dSoft[8], 0, 1e-5, "soft obstacle contact leaves last_wall_impact_speed == 0");

    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("DEEP", -50, 50, -50, 50, -10)], { trackId: "r2_9_hard" }));
    writeObstacles(
      [[[0, -2, 0], [0, 2, 0], [0, 0, 3]]], // vertical wall -> hard, inside OBB [0.8, 2.2]
      [[0, 0, 0, 0]],
    );
    setupKart({
      position: [0, 0, 0.5],
      velocity: [15, 0, 0],
      grounded: 1,
      scene: { flags: 0x0, obstacleCount: 1 },
    });
    loadQuery(0.6, 1.0);
    runFrame(2, {}, { scene: true, query: true });
    const dHard = readDynDiag();
    close(dHard[8], 0, 1e-5, "hard obstacle contact does NOT write last_wall_impact_speed");

    // 2 soft obstacles in ONE substep (strong first, weak second) OVERWRITE last_ground_impact_speed
    // (not max!), so the weaker second soft obstacle's soft_push_speed wins for that substep.
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("DEEP", -50, 50, -50, 50, -10)], { trackId: "r2_9_two_soft" }));
    // Obstacle 0: upward moving soft platform (vz=+20) -> relative speed into normal = 25 m/s (strong).
    // Obstacle 1: upward moving soft platform (vz=+30) after obs 0 pushed kart to vz=+20 -> rel speed = 10 m/s (weak).
    writeObstacles(
      [
        [[-2, -2, 1.4], [2, -2, 1.4], [0, 2, 1.4]],
        [[-2, -2, 1.6], [2, -2, 1.6], [0, 2, 1.6]],
      ],
      [
        [0, 0, 20, 0],
        [0, 0, 22, 0],
      ],
    );
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 0, -5],
      grounded: 1,
      scene: { flags: 0x0, obstacleCount: 2 },
    });
    loadQuery(0.6, 1.0);
    runFrame(2, {}, { scene: true, query: true });
    const dTwoSoft = readDynDiag();
    // Obstacle 0 pushes vz -5 -> ~+20 (soft_push_speed ~25); Obstacle 1 pushes ~+20 -> ~+22 (soft_push_speed ~2).
    // Overwrite leaves last_ground_impact_speed ~2 (NOT max ~25)!
    assert.ok(
      dTwoSoft[9] > 0.5 && dTwoSoft[9] < 6.0,
      `second weaker soft obstacle overwrote last_ground_impact_speed (got ${dTwoSoft[9]}, would be ~25 if max)`,
    );

    // Substep 0 hits soft obstacle (folds into frame-max last_ground_impact_speed),
    // substep 1 enters a press100 obstacle (zeroes per-substep impact & velocity) ->
    // frame-max last_ground_impact_speed (`diag[9]`) MUST preserve substep 0's soft impact speed!
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("DEEP", -50, 50, -50, 50, -10)], { trackId: "r2_9_substep_max" }));
    // Kart moves along +y at 100 m/s (+0.2m per 2ms substep). OBB half_y = 1.0 -> covers [y-1.0, y+1.0].
    // Substep 0 (y=0.0, OBB y in [-1.0, 1.0]): overlaps obs 0 at y in [-0.5, 0.5], misses obs 1 at y in [1.10, 2.5].
    // Substep 1 (y=0.2, OBB y in [-0.8, 1.2]): overlaps obs 1 (press100 at y=1.10)!
    writeObstacles(
      [
        [[-2, -0.5, 1.5], [2, -0.5, 1.5], [0, 0.5, 1.5]],
        [[-2, 1.10, 1.5], [2, 1.10, 1.5], [0, 2.5, 1.5]],
      ],
      [
        [0, 0, 0, 0],
        [0, 0, -60, 3], // press100
      ],
    );
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 100, -10],
      grounded: 1,
      scene: { flags: 0x0, obstacleCount: 2 },
    });
    loadQuery(0.6, 1.0);
    const snapSub = runFrame(4, {}, { scene: true, query: true }); // 2 substeps of 2ms
    assert.equal(u32(ex.rekart_phys_step_press_lock()), 1, "substep 1 hit press100");
    close(snapSub.kart.velocity[1], 0, 1e-4, "substep 1 press100 zeroed velocity");
    const dFold = readDynDiag();
    assert.ok(
      dFold[9] > 8.0,
      `frame-max last_ground_impact_speed preserved substep-0 soft impact despite substep-1 press100 (got ${dFold[9]})`,
    );
  });

  /* ====================================================================== */
  /* R2-10: Curb lift uses track-only raycast & f32 origin order            */
  /* ====================================================================== */

  await test("R2-10: curb lift uses track-only raycast (ignores obstacles) & bit-exact f32 origin", () => {
    function runCurbCase(useTrackFloor) {
      clearStepEnvironment();
      // Rear wheels (y < 0) sit on track floor z = 0 (2 wheels grounded -> 1 <= count <= 3!).
      // Front wheels (y > 0) sit under a raised curb ledge at z = +0.8:
      //   - Above ground-query ray origin (pos.z + 0.5 = 0.5) so front wheels miss 4-wheel query;
      //   - Inside curb-lift ray (origin.z + 1.0 = 1.5, down 2.0m -> [1.5, -0.5])!
      const meshes = [floorQuad("REAR_FLOOR", -5, 5, -5, 0.0, 0.0)];
      if (useTrackFloor) {
        meshes.push(floorQuad("CURB_TOP", -5, 5, 0.2, 5, 0.8));
      }
      loadTrackScene(buildKtrkScene(meshes, { trackId: useTrackFloor ? "r2_10_trk" : "r2_10_obs" }));
      if (!useTrackFloor) {
        writeObstacles(
          [
            [[-5, 0.2, 0.8], [5, 0.2, 0.8], [5, 5, 0.8]],
            [[-5, 0.2, 0.8], [5, 5, 0.8], [-5, 5, 0.8]],
          ],
          [[0, 0, 0, 0], [0, 0, 0, 0]],
        );
      }
      setupKart({
        position: [0, 0, 0.0],
        velocity: [0, 0, 0],
        grounded: 1,
        scene: { flags: 0x4, scaleX: 0.6, scaleY: 1.0, obstacleCount: useTrackFloor ? 0 : 2 },
      });
      return runFrame(2, {}, { scene: true });
    }
    const trackLift = runCurbCase(true);
    const obsNoLift = runCurbCase(false);
    // Curb lift adds +0.18 m/s to velocity[2] ONLY when ungrounded wheels hit track geometry!
    close(
      trackLift.kart.velocity[2] - obsNoLift.kart.velocity[2],
      0.18,
      1e-4,
      "track curb adds +0.18 m/s vertical velocity while obstacle-only ledge does not",
    );
  });

  /* ====================================================================== */
  /* R2-11: Rail attach, swept tri, exit timer, relocation, multi-hop order */
  /* ====================================================================== */

  await test("R2-11: soft collision attach gate, airborne graph attach, pose relocation, multi-hop order", () => {
    // 11a (R2C-HIGH-1): Soft collision in state 1 with active scene & rail 20m away (> attachDist=4m) must NOT attach!
    clearStepEnvironment();
    loadTrackScene(
      buildKtrkScene([floorQuad("FLOOR", -50, 50, -50, 50, 0)], {
        trackId: "r2_11_soft",
        meshProperties: [{ index: 0, surfaceCode: SURFACE_CODE.OTHER }],
      }),
    );
    loadRail(buildLinearRailBlob({ x: 20, y0: -100, y1: 100, z: 0 }), 0);
    setupKart({
      position: [0, 0, 0.2],
      velocity: [0, 20, -5],
      driftState: 1,
      recheckS: -1,
      contacts: [{ normal: [0, 0, 1], point: [0, 0, 0], depth: 0.1 }],
      flags: { SOFT_CONTACT_PRIMARY: 1 },
      scene: { flags: 0x5, railMeshIndex: 0, scaleX: 0.5, scaleY: 0.5 },
    });
    const s11a = runFrame(2, {}, { scene: true });
    assert.equal(s11a.drift.state, 1, "R2C-HIGH-1: far rail (>4m) rejects soft-collision rail attach");

    // 11b (R2C-HIGH-2): Airborne state 1 over official graph element takes air path (does NOT fake grounded=1),
    // and rekart_phys_rail_gate_element_attach uses 0.0f lookahead without "rail" rejection.
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("FAR_FLOOR", -50, 50, -50, 50, -20)], { trackId: "r2_11_air" }));
    const graphBlob = buildOfficialRailGraphBlob([
      makeGraphElement(0, "rail_a", 0, 50, [1], []),
      makeGraphElement(1, "road_b", 50, 100, [], [0]),
    ]);
    loadRail(graphBlob);
    // Direct test of rekart_phys_rail_gate_element_attach: lookahead = 0 (proj == projection at y=10) & works on non-rail el1!
    assert.equal(u32(ex.rekart_phys_rail_gate_element_attach(0, 0, 10, 0)), OK);
    close(ex.rekart_phys_rail_gate_proj_y(), 10.0, 1e-5, "attach query uses 0.0f lookahead (proj.y == 10)");
    assert.equal(u32(ex.rekart_phys_rail_gate_element_attach(1, 0, 60, 0)), OK, "attach query does not reject non-rail name");
    close(ex.rekart_phys_rail_gate_proj_y(), 60.0, 1e-5, "attach query non-rail proj.y == 60");

    setupKart({
      position: [0, 10, 5.0], // 25m above FAR_FLOOR -> airborne!
      velocity: [0, 20, 0],
      driftState: 1,
      recheckS: -1,
      grounded: 0,
      scene: { flags: 0x5, scaleX: 0.5, scaleY: 0.5 },
    });
    const s11b = runFrame(2, {}, { scene: true });
    assert.equal(s11b.drift.state, 5, "airborne state 1 takes air path (1->5, NOT attach to 2)");
    assert.equal(readDriftDiagU32("DIAG_AIR_PATH"), 1, "R2C-HIGH-2: airborne rail graph takes air path");

    // 11c (R2C-HIGH-4): Direct pose relocation + state 5 descriptor gate & off-track latch!
    assert.equal(u32(ex.rekart_phys_rail_relocate_pose(0, 75, 0.5)), 1, "relocate_pose relocates to interior of el1");
    assert.equal(u32(ex.rekart_phys_rail_current_element()), 1, "relocate_pose updated current element to 1");
    assert.equal(u32(ex.rekart_phys_rail_relocate_pose(0, 120, 0.5)), 0, "relocate_pose returns 0 past polyline endpoint");
    assert.equal(u32(ex.rekart_phys_rail_relocate_pose(0, 25, -5.0)), 0, "relocate_pose rejects below clearance (-0.1f)");

    // State 5 over authored rail descriptor stays state 5; over non-rail descriptor
    // (even with non-empty surfaceCode) or empty descriptor expires 5 -> 0 and latches off-track!
    clearStepEnvironment();
    loadTrackScene(
      buildKtrkScene([floorQuad("RAIL_DESC_FLOOR", -50, 50, -50, 150, 0)], {
        trackId: "r2_11_s5_rail_desc",
        meshProperties: [{ index: 0, surfaceCode: SURFACE_CODE.OTHER, railSurfaceId: 1 }],
      }),
    );
    loadRail(graphBlob);
    setupKart({
      position: [0, 120, 0.2], // past polyline endpoint -> off-track!
      velocity: [0, 0, 0],
      driftState: 5,
      state: { DRIFT_TRANSITION_S: 0.001 },
      scene: { flags: 0x5, scaleX: 0.5, scaleY: 0.5 },
    });
    const s5Blocked = runFrame(2, {}, { scene: true });
    assert.equal(s5Blocked.drift.state, 5, "R2C-HIGH-4: state 5 does NOT decrement C60 on non-empty rail descriptor");

    clearStepEnvironment();
    loadTrackScene(
      buildKtrkScene([floorQuad("NONRAIL_DESC_FLOOR", -50, 50, -50, 150, 0)], {
        trackId: "r2_11_s5_nonrail_desc",
        meshProperties: [{ index: 0, surfaceCode: SURFACE_CODE.OTHER }],
      }),
    );
    loadRail(graphBlob);
    setupKart({
      position: [0, 120, 0.2], // past polyline endpoint -> off-track!
      velocity: [0, 0, 0],
      driftState: 5,
      state: { DRIFT_TRANSITION_S: 0.001 },
      scene: { flags: 0x5, scaleX: 0.5, scaleY: 0.5 },
    });
    const s5NonRailExit = runFrame(2, {}, { scene: true });
    assert.equal(s5NonRailExit.drift.state, 0, "R2C-HIGH-4: state 5 exits 5->0 on non-rail surface descriptor");
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 1, "R2C-HIGH-4: non-rail exit latches off-track");

    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("PLAIN_FLOOR", -50, 50, -50, 150, 0)], { trackId: "r2_11_s5_plain" }));
    loadRail(graphBlob);
    setupKart({
      position: [0, 120, 0.2], // past polyline endpoint -> relocate_pose returns 0 -> off_track_latch = 1!
      velocity: [0, 0, 0],
      driftState: 5,
      state: { DRIFT_TRANSITION_S: 0.001 },
      scene: { flags: 0x5, scaleX: 0.5, scaleY: 0.5 },
    });
    const s5Exit = runFrame(2, {}, { scene: true });
    assert.equal(s5Exit.drift.state, 0, "R2C-HIGH-4: state 5 exits 5->0 on empty-descriptor ground");
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 1, "R2C-HIGH-4: failed relocate_pose latches off_track_latch = 1");

    // 11d (R2C-LOW-2): Chronological multi-hop rail_a -> road_b -> rail_c in one segment ends in state 1!
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("FLOOR", -50, 50, -50, 50, -2)], { trackId: "r2_11_hop" }));
    const hopBlob = buildOfficialRailGraphBlob([
      makeGraphElement(0, "rail_a", 0, 5, [1], []),
      makeGraphElement(1, "road_b", 5, 5.1, [2], [0]),
      makeGraphElement(2, "rail_c", 5.1, 25, [], [1]),
    ]);
    loadRail(hopBlob);
    setupKart({
      position: [0, 4.95, 0.2],
      velocity: [0, 100, 0], // moves +0.2m in 2ms -> crosses y=5.0 (OUT rail_a) AND y=5.1 (IN rail_c) in ONE segment!
      driftState: 2,
      grounded: 0,
      scene: { flags: 0x1, railMinSpeed: 20, railMaxSpeed: 120 },
    });
    const sHop = runFrame(2, {}, { scene: true });
    assert.equal(u32(ex.rekart_phys_rail_current_element()), 2, "crossed both gates into rail_c");
    assert.equal(sHop.drift.state, 1, "R2C-LOW-2: chronological OUT(->6) then IN(->1) ends in state 1");

    // 11e: State-5 grounded on RETURN2 dynamic obstacle-only (no track mesh hit ->
    // descriptor == NULL) MUST NOT decrement C60!
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("DEEP_FLOOR", -50, 50, -50, 50, -20)], { trackId: "r2_11_ret2" }));
    writeObstacles([[[-5, -5, 0], [5, -5, 0], [0, 5, 0]]], [[0, 0, 0, 0]]);
    setupKart({
      position: [0, 0, 0.2],
      velocity: [0, 0, 0],
      driftState: 5,
      state: { DRIFT_TRANSITION_S: 0.001 },
      scene: { flags: 0x4, scaleX: 0.5, scaleY: 0.5, obstacleCount: 1 },
    });
    const s5Ret2 = runFrame(2, {}, { scene: true });
    assert.equal(readDynDiag()[12], 1, "grounded via RETURN2 dynamic obstacle");
    assert.equal(s5Ret2.drift.state, 5, "RETURN2 obstacle-only ground (descriptor==NULL) does NOT decrement C60");

    // 11f: Unnormalized center ray `disp = (up * 0.5) * -2.0f` scales with |up|!
    // Airborne state-5 kart at z=0 with up=[0,0,0.5]: origin.z = +0.25, disp.z = -0.5 -> reaches [0.25, -0.25].
    // Floor at z=-0.45 is 0.70m below origin -> raw ray MISSES (stays state 5); floor at z=-0.15 HITS (exits 5->0)!
    function runCenterRayScale(floorZ) {
      // Small center pad under (0,0) only so all 4 wheels miss (grounded=0) and ONLY center ray tests it!
      clearStepEnvironment();
      loadTrackScene(buildKtrkScene([floorQuad("PAD", -0.2, 0.2, -0.2, 0.2, floorZ)], { trackId: "r2_11_cray_pad" }));
      setupKart({
        position: [0, 0, 0.0],
        up: [0, 0, 0.5], // non-unit up -> ray len = 0.5m (not 1.0m!)
        velocity: [0, 0, 0],
        driftState: 5,
        grounded: 0,
        state: { DRIFT_TRANSITION_S: 0.001 },
        scene: { flags: 0x4, scaleX: 0.6, scaleY: 1.0 },
      });
      const snap = runFrame(2, {}, { scene: true });
      assert.equal(readDynDiag()[12], 0, "4 wheels missed center pad -> grounded == 0 (center ray path)");
      return snap.drift.state;
    }
    assert.equal(runCenterRayScale(-0.45), 5, "raw center ray (|up|=0.5 -> len 0.5m) misses pad at z=-0.45");
    assert.equal(runCenterRayScale(-0.15), 0, "raw center ray (|up|=0.5 -> len 0.5m) hits pad at z=-0.15 and exits 5->0");
  });

  /* ====================================================================== */
  /* R2-12: Start boost window evaluated against frame_now_ms               */
  /* ====================================================================== */

  await test("R2-12: start boost window evaluates against frame_now_ms & rejects go_ms == 0", () => {
    clearStepEnvironment();
    setupKart({ position: [0, 0, 0.5], velocity: [0, 0, 0] });
    const ccPtr = u32(ex.rekart_phys_step_course_config_ptr());
    new Uint32Array(ex.memory.buffer, ccPtr, u32(ex.rekart_phys_step_course_config_words())).fill(0);
    assert.equal(u32(ex.rekart_phys_step_course_config_apply(3, 1)), OK);
    assert.equal(u32(ex.rekart_phys_step_course_arm_at(1, 1000)), OK); // GO = 1000
    // Advance to t = 890 (pre-frame time_ms = 890 is OUTSIDE [900, 1100]).
    runFrame(300, {}); // t=300 (THREE)
    runFrame(300, {}); // t=600 (TWO)
    runFrame(290, {}); // t=890 (ONE)
    // Next 20 ms frame lands at frame_now_ms = 910 (INSIDE [900, 1100])!
    const snap = runFrame(20, { throttle: 1 });
    assert.equal(snap.boost.actionState, 1, "start boost granted using frame_now_ms=910");
    const sb = readStartBoost();
    assert.equal(sb[3], 1, "granted_count == 1");
    assert.equal(sb[9], 910, "last_event_ms recorded frame_now_ms == 910");

    // go_ms == 0 immediate-release MUST NOT grant start boost even when frame_now_ms <= 100!
    clearStepEnvironment();
    setupKart({ position: [0, 0, 0.5], velocity: [0, 0, 0] });
    new Uint32Array(ex.memory.buffer, ccPtr, u32(ex.rekart_phys_step_course_config_words())).fill(0);
    assert.equal(u32(ex.rekart_phys_step_course_config_apply(3, 1)), OK);
    assert.equal(u32(ex.rekart_phys_step_course_arm_at(1, 0)), OK); // GO = 0 (immediateRelease)
    runFrame(2, {}); // releases immediately at t = 2
    const immSnap = runFrame(20, { throttle: 1 }); // frame_now_ms = 22 (within 0 +/- 100)
    assert.equal(immSnap.boost.actionState, 0, "go_ms == 0 never grants start boost");
    assert.equal(readStartBoost()[3], 0, "granted_count == 0 when go_ms == 0");
  });

  /* ====================================================================== */
  /* R2-13: Reverse-control instant boost & throttle instant before nitro   */
  /* ====================================================================== */

  await test("R2-13: SetBrake (SELECTOR=1) instant boost & frame-front instant boost before nitro", () => {
    // Part A: Reverse-control instant boost.
    clearStepEnvironment();
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 30, 0],
      flags: { SELECTOR: 1 },
    });
    assert.equal(u32(ex.rekart_phys_step_seed_transient(0, 0.4, 0.0, 0, 0)), OK);
    const revSnap = runFrame(2, { reverse: 1 });
    assert.equal(revSnap.boost.actionState, 2, "SELECTOR=1 reverse rising edge grants instant boost (state 2)");
    const fx = readPlayFx();
    assert.equal(fx[1], 1, "instant_boost_active == 1");
    close(fx[2], 0.498, 1e-4, "instant_boost_active_s seeded to 0.5f and decayed 2ms");

    // Part B: Throttle instant boost runs BEFORE nitro at frame front!
    clearStepEnvironment();
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 30, 0],
      state: { GAUGE_COMMITTED: 4000 },
    });
    assert.equal(u32(ex.rekart_phys_step_grant_gauge_item()), 1, "held 1 nitro item");
    assert.equal(u32(ex.rekart_phys_step_gauge_items()), 1);
    assert.equal(u32(ex.rekart_phys_step_seed_transient(0, 0.4, 0.0, 0, 0)), OK);
    // Press BOTH throttle (0->1) and boost (Ctrl, 0->1) on the same frame!
    const bothSnap = runFrame(2, { throttle: 1, boost: 1 });
    assert.equal(bothSnap.boost.actionState, 2, "instant boost granted state 2 first");
    assert.equal(u32(ex.rekart_phys_step_gauge_items()), 1, "held nitro item NOT consumed because state 2 ran first");
  });

  /* ====================================================================== */
  /* R2-14: Dual booster & transform integer truncation / km/h / ex setter  */
  /* ====================================================================== */

  await test("R2-14: granted duration ms truncation & rekart_phys_step_set_boost_features_ex flags/kmh", () => {
    clearStepEnvironment();
    setupKart({ position: [0, 0, 0.5], velocity: [0, 50, 0] }); // 180 km/h
    // Fractional granted duration 1500.9 -> truncated to integer 1500.0 ms.
    assert.equal(applyGrant(GRANT.ITEM_NORMAL, 1500.9, 1, 0), OK);
    const snap = runFrame(2, { throttle: 1 });
    close(snap.boost.actionRemainingMs, 1498.0, 1e-4, "1500.9 truncated to 1500 before 2ms tick -> 1498");

    // is_transform_auto_charge = 0 suppresses auto-transform even at 180 km/h (> 100 km/h)!
    clearStepEnvironment();
    setupKart({ position: [0, 0, 0.5], velocity: [0, 50, 0], config: { AUTO_CHARGE_LOW_SPEED_KMH: 100 } });
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 10, 90, 100.0, 0, 0)), OK);
    assert.equal(u32(ex.rekart_phys_step_set_transform_time_ms(10)), OK);
    runFrame(10, { throttle: 1 });
    runFrame(10, { throttle: 1 });
    assert.equal(u32(ex.rekart_phys_step_transform_state()), 0, "is_transform_auto_charge=0 suppresses auto-transform");

    // Enable is_transform_auto_charge = 1, dual_auto = 0: transform advances 0 -> 1 -> 2,
    // inside window arms 2 -> 4 transform WITHOUT auto-upgrading to state 10!
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 10, 90, 100.0, 1, 0)), OK);
    runFrame(10, { throttle: 1 });
    runFrame(10, { throttle: 1 });
    assert.equal(u32(ex.rekart_phys_step_transform_state()), 2, "is_transform_auto_charge=1 reaches state 2");
    // Grant NORMAL with config normal_booster_time_ms=3000 -> window [300, 2700]; step 400ms into window.
    assert.equal(applyGrant(GRANT.ITEM_NORMAL, 3000, 1, 0), OK);
    const manualWin = runFrame(400, { throttle: 1 }); // elapsed 400ms in [300, 2700] -> arms dual_state=1
    assert.equal(manualWin.boost.actionState, 3, "dual_auto=0 suppresses auto dual upgrade");
    const manualTf = runFrame(2, { throttle: 1 });    // next frame transform sees dual_entry_ready -> 2 -> 4!
    assert.equal(u32(ex.rekart_phys_step_transform_state()), 4, "dual_auto=0 still arms 2 -> 4 transform");
    assert.equal(manualTf.boost.actionState, 3, "dual_auto=0 keeps actionState == 3 (no auto state 10)");

    // Now set dual_low_speed_kmh = 250 km/h (> 180 km/h) with dual_auto = 1 -> speed gate blocks dual!
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 10, 90, 250.0, 1, 1)), OK);
    const slowDual = runFrame(100, { throttle: 1 });
    assert.equal(slowDual.boost.actionState, 3, "speed_kmh (180) < dual_low_speed_kmh (250) blocks dual");

    // Lower dual_low_speed_kmh to 100 km/h (< 180 km/h) and reach max_pct (50% of 1000ms = 500ms)!
    clearStepEnvironment();
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 50, 0],
      config: { AUTO_CHARGE_LOW_SPEED_KMH: 100, RESERVED_CONFIG_10: 1000 },
    });
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 10, 50, 100.0, 1, 1)), OK);
    assert.equal(u32(ex.rekart_phys_step_set_transform_time_ms(10)), OK);
    runFrame(10, { throttle: 1 }); // transform 0 -> 1
    runFrame(10, { throttle: 1 }); // transform 1 -> 2
    assert.equal(u32(ex.rekart_phys_step_transform_state()), 2, "transform reached 2 before dual");
    assert.equal(applyGrant(GRANT.ITEM_NORMAL, 1000, 1, 0), OK);
    runFrame(200, { throttle: 1 }); // elapsed 200ms in [100, 550] -> post-Update arms dual_state = 6!
    runFrame(2, { throttle: 1 });   // next frame kart step update sees dual_entry_ready -> transform 2 -> 4!
    assert.equal(u32(ex.rekart_phys_step_transform_state()), 4, "transform enters state 4 on dual_entry_ready");
    runFrame(310, { throttle: 1 }); // elapsed 512ms >= max_ms (500) -> stage step update upgrades to state 10!
    assert.equal(readGrantState()[0], 10, "dual upgrades to state 10 once speed_kmh >= threshold & elapsed >= max_ms");
    const okDual = runFrame(2, { throttle: 1 });
    assert.equal(okDual.boost.actionState, 10, "next frame physics observes dual actionState == 10");

    // Even when dual_auto == 0, low speed (< dual_low_speed_kmh) MUST downgrade
    // active DUAL (actionState 10, dual_state 5) back to saved prior boost state (NORMAL = 3)!
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 10, 50, 400.0, 1, 0)), OK);
    runFrame(2, { throttle: 1 }); // speed_kmh ~180 < 400 km/h with dual_auto=0 -> downgrades 10 -> 3!
    assert.equal(readGrantState()[0], 3, "dual_auto=0 still downgrades active DUAL to saved prior state on low speed");

    // Integer-truncated total_ms before min_ms / max_ms:
    // total_ms = 1001.9f, dual_max_pct = 75:
    //   truncated u32(1001.9) = 1001 -> max_ms = u32((1001/100)*75) = 750;
    //   untruncated 1001.9           -> max_ms = u32((1001.9/100)*75) = 751!
    // After stepping 750ms (remaining_ms = 251), elapsed = 1001 - 251 = 750 >= 750 -> upgrades to 10!
    clearStepEnvironment();
    setupKart({
      position: [0, 0, 0.5],
      velocity: [0, 50, 0],
      config: { AUTO_CHARGE_LOW_SPEED_KMH: 100, RESERVED_CONFIG_10: 1001.9 },
    });
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 10, 75, 100.0, 1, 1)), OK);
    assert.equal(applyGrant(GRANT.ITEM_NORMAL, 1001.9, 1, 0), OK); // remaining_ms truncated to 1001
    runFrame(350, { throttle: 1 }); // remaining=651 -> elapsed=350 in [100, 750] -> arms dual_state=6
    runFrame(400, { throttle: 1 }); // remaining=251 -> elapsed=750 >= max_ms(750) -> upgrades to 10!
    assert.equal(readGrantState()[0], 10, "integer-truncated total_ms=1001 yields max_ms=750 (upgrades at 750ms)");
  });

  /* ====================================================================== */
  /* R2-15: Frame-front orphan clear, reset_lock, load_io, warp, consume610 */
  /* ====================================================================== */

  await test("R2-15: orphan action clear, reset_lock transform/slot release, load_io transients, warp & consume_off_track", () => {
    // 15a: Orphan action state 3 with remaining_ms == 0 cleared at frame front even under reset_lock;
    // untimed state 2 (NaN) is NOT cleared!
    clearStepEnvironment();
    setupKart({ position: [0, 0, 0.5], velocity: [0, 0, 0] });
    assert.equal(applyGrant(GRANT.ITEM_NORMAL, 0.0, 1, 0), OK);
    ex.rekart_phys_step_set_reset_lock(1);
    runFrame(10, {});
    assert.equal(readGrantState()[0], 0, "frame-front clear clears orphan state 3 with remaining_ms <= 0");

    assert.equal(applyGrant(GRANT.INPUT_STATE, -1, 1, 0), OK);
    runFrame(10, {});
    assert.equal(readGrantState()[0], 2, "untimed state 2 (NaN remaining_ms) is NOT cleared");

    // 15b: slot_consume_release runs during reset_lock!
    clearStepEnvironment();
    setupKart({
      position: [0, 0, 0.5],
      config: { ITEM_USE_COUNT: 1, ITEM_USE_TIME: 50 },
      flags: { SLOT_EQUIPPED: 1 },
    });
    assert.equal(u32(ex.rekart_phys_step_slot_consume_seed(1, 50, 1, 0, 1)), OK);
    ex.rekart_phys_step_set_reset_lock(1);
    runFrame(60, {}); // frame_now_ms = 60 >= slot_expiry_ms (50)
    assert.equal(readSlotConsume()[0], 0, "slot_consume_release cleared slotActive during reset_lock");

    // 15c: consume_off_track_latch reads 1 and clears to 0; set_reset_lock(1) clears it too.
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("FLOOR", -50, 50, -50, 150, 0)], { trackId: "r2_15_off_track" }));
    loadRail(buildOfficialRailGraphBlob([makeGraphElement(0, "rail_a", 0, 50, [], [])]));
    setupKart({
      position: [0, 120, 0.2],
      driftState: 5,
      state: { DRIFT_TRANSITION_S: 0.001 },
      scene: { flags: 0x5, scaleX: 0.5, scaleY: 0.5 },
    });
    runFrame(2, {}, { scene: true });
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 1);
    assert.equal(u32(ex.rekart_phys_step_consume_off_track_latch()), 1, "consume returns 1");
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 0, "consume cleared latch to 0");

    // Re-latch and verify rekart_phys_step_set_reset_lock(1) clears off_track_latch!
    setupKart({
      position: [0, 120, 0.2],
      driftState: 5,
      state: { DRIFT_TRANSITION_S: 0.001 },
      scene: { flags: 0x5, scaleX: 0.5, scaleY: 0.5 },
    });
    runFrame(2, {}, { scene: true });
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 1);
    ex.rekart_phys_step_set_reset_lock(1);
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 0, "set_reset_lock(1) clears off_track_latch");

    // Re-latch and verify rekart_phys_step_warp_pose clears off_track_latch!
    ex.rekart_phys_step_set_reset_lock(0);
    setupKart({
      position: [0, 120, 0.2],
      driftState: 5,
      state: { DRIFT_TRANSITION_S: 0.001 },
      scene: { flags: 0x5, scaleX: 0.5, scaleY: 0.5 },
    });
    runFrame(2, {}, { scene: true });
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 1);
    assert.equal(u32(ex.rekart_phys_step_warp_pose(0, 0, 0.5, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, 0, 1, 0, 1)), OK);
    assert.equal(u32(ex.rekart_phys_step_off_track_latch()), 0, "warp_pose clears off_track_latch");
  });

  /* ====================================================================== */
  /* R2-16: Shift drift-key on rail, air_mark preserved, softPrimary air landing    */
  /* ====================================================================== */

  await test("R2-16: Shift drift key runs on rail & air_mark survives rejected press and triggers on softPrimary", () => {
    // Part A: Shift press on active rail (driftState = 2) still sets drift.inputActive!
    clearStepEnvironment();
    loadTrackScene(buildKtrkScene([floorQuad("FLOOR", -50, 50, -50, 50, 0)], { trackId: "r2_16_rail" }));
    loadRail(buildLinearRailBlob({ y0: -100, y1: 100, z: 0 }), 0);
    setupKart({
      position: [0, 0, 0.2],
      velocity: [0, 40, 0],
      driftState: 2,
      grounded: 1,
      scene: { flags: 0x1, railMeshIndex: 0, railMinSpeed: 20, railMaxSpeed: 120 },
    });
    const onRail = runFrame(2, { throttle: 1, steer: 1, drift: 1 }, { scene: true });
    assert.equal(onRail.drift.inputActive, true, "Shift drift key runs on rail (state_flag == 1)");

    // Part B: Airborne Shift press marks air_mark; landing on MR contact (step_contact_gate)
    // fires air-landing one-shot and activates drift_slip_active!
    clearStepEnvironment();
    loadTrackScene(
      buildKtrkScene([floorQuad("MR_FLOOR", -50, 50, -50, 50, 0)], {
        trackId: "r2_16_mr",
        meshProperties: [{ index: 0, surfaceCode: SURFACE_CODE.MR }],
      }),
    );
    setupKart({
      position: [0, 0, 5],
      velocity: [0, 40, 0],
      grounded: 0,
      scene: { flags: 0x4, scaleX: 0.5, scaleY: 0.5 },
    });
    // Airborne Shift+steer press sets air_mark (= 1) while staying ungrounded.
    runFrame(2, { throttle: 1, steer: 1, drift: 1 }, { scene: true });
    assert.equal(readPlayFx()[0], 0, "airborne: drift_slip_active stays 0 while air_mark is armed");
    // Keep Shift+steer held and warp onto MR floor -> air-landing triggers drift via step_contact_gate!
    assert.equal(u32(ex.rekart_phys_step_warp_pose(0, 0, 0.2, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, 0, 1, 0, 0)), OK);
    const landed = runFrame(2, { throttle: 1, steer: 1, drift: 1 }, { scene: true });
    assert.equal(landed.drift.inputActive, true, "R2-16: air_mark triggered drift on MR landing via step_contact_gate");

    // Part C: Rejected Shift press (while cooldown_s > 0 or drift_lock != 0)
    // MUST preserve air_mark (== 1), NOT clear it!
    {
      const dPtr = u32(ex.rekart_phys_drift_scratch_ptr());
      const dU = new Uint32Array(ex.memory.buffer, dPtr, 64);
      const dF = new Float32Array(ex.memory.buffer, dPtr, 64);
      const stP = dPtr;            // rekart_phys_drift_state (13 words: cooldown_s=5, input_active=9, air_mark=12)
      const inP = dPtr + 16 * 4;   // rekart_phys_drift_key_input (6 words: pressed=0, drift_lock=1, slip=2, grounded=3, fwd=4, spd=5)
      const outP = dPtr + 24 * 4;  // rekart_phys_drift_key_output (4 words: accepted=0)
      dU.fill(0);
      dF[5] = 0.25;  // cooldown_s > 0 -> press rejected
      dU[12] = 1;    // air_mark = 1
      dU[16 + 0] = 1; // pressed = 1
      dU[16 + 1] = 0; // drift_lock = 0
      dU[16 + 3] = 1; // grounded = 1
      dF[16 + 4] = 30;
      dF[16 + 5] = 30;
      ex.rekart_phys_drift_key(stP, inP, outP);
      assert.equal(dU[24], 0, "press rejected while cooldown_s > 0");
      assert.equal(dU[12], 1, "rejected press under cooldown_s > 0 preserves air_mark == 1");

      dF[5] = 0.0;
      dU[16 + 1] = 1; // drift_lock = 1 -> press rejected
      ex.rekart_phys_drift_key(stP, inP, outP);
      assert.equal(dU[24], 0, "press rejected while drift_lock == 1");
      assert.equal(dU[12], 1, "rejected press under drift_lock == 1 preserves air_mark == 1");
    }

    // Part D: Dirt surface_mode 0 <-> 1 transition frames
    // MUST evaluate Shift release against PRIOR frame's surface_mode (not the post-update value)!
    {
      // Mesh 0: DIRT (specialSurface = 2), Mesh 1: PLAIN (specialSurface = 0)
      const dirtScene = buildKtrkScene(
        [
          floorQuad("DIRT_PAD", -20, 20, -10, 10, 0),
          floorQuad("PLAIN_PAD", -20, 20, 10, 30, 0),
        ],
        {
          trackId: "r2_16_dirt_order",
          meshProperties: [{ index: 0, descriptorKind: "non-code", specialSurface: 2 }],
        },
      );
      // Case 1 (0 -> 1 entering Dirt): Frame 1 lands on DIRT (sets prev_frame_special_surface=DIRT,
      // surface_mode is STILL 0 at end of Frame 1!) and holds Shift+steer. Frame 2 releases Shift:
      // Frame-front update transitions surface_mode 0 -> 1 on Frame 2, BUT Shift release sees prior surface_mode == 0
      // so post_drift_s stays 0!
      clearStepEnvironment();
      loadTrackScene(dirtScene);
      setupKart({
        position: [0, 0, 0.2],
        velocity: [0, 30, 0],
        scene: { flags: 0x4, scaleX: 0.5, scaleY: 0.5 },
      });
      const f1Enter = runFrame(2, { throttle: 1, steer: 1, drift: 1 }, { scene: true });
      assert.equal(f1Enter.drift.inputActive, true, "Shift active on Frame 1 over Dirt");
      const f2Enter = runFrame(2, { throttle: 1, steer: 1, drift: 0 }, { scene: true });
      close(f2Enter.drift.postDriftS, 0.0, 1e-6, "0->1 Dirt transition frame: Shift release sees prior surface_mode==0 (postDriftS==0)");

      // Case 2 (1 -> 0 leaving Dirt): Frame 1 on DIRT (arms prev_frame_special_surface=DIRT);
      // Frame 2 warped onto PLAIN (frame-front update sets surface_mode=1 from Frame 1's Dirt,
      // ground query sets prev_frame_special_surface=NONE!) with Shift+steer held;
      // Frame 3 on PLAIN releases Shift: frame-front update clears surface_mode 1 -> 0 on Frame 3,
      // BUT Shift release sees prior surface_mode == 1 -> post_drift_s > 0!
      clearStepEnvironment();
      loadTrackScene(dirtScene);
      setupKart({
        position: [0, 0, 0.2],
        velocity: [0, 30, 0],
        scene: { flags: 0x4, scaleX: 0.5, scaleY: 0.5 },
      });
      runFrame(2, { throttle: 1 }, { scene: true }); // Frame 1 on Dirt -> prev_frame_special_surface = DIRT
      assert.equal(u32(ex.rekart_phys_step_warp_pose(0, 20, 0.2, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, 0, 1, 0, 0)), OK);
      const f2Leave = runFrame(2, { throttle: 1, steer: 1, drift: 1 }, { scene: true }); // surface_mode=1, now on PLAIN
      assert.equal(f2Leave.drift.inputActive, true, "Shift active on Frame 2 (surface_mode==1)");
      const f3Leave = runFrame(2, { throttle: 1, steer: 1, drift: 0 }, { scene: true }); // surface_mode 1 -> 0
      assert.ok(
        f3Leave.drift.postDriftS > 0.01,
        `1->0 Dirt transition frame: Shift release sees prior surface_mode==1 (postDriftS=${f3Leave.drift.postDriftS})`,
      );
    }
  });

  /* ====================================================================== */
  /* R2-17: Motorcycle 700 ms roll-torque window uses frame_now_ms          */
  /* ====================================================================== */

  await test("R2-17: motorcycle 700 ms roll-torque window stamps/compares frame_now_ms", () => {
    function runMotoCase(motorcycleType) {
      clearStepEnvironment();
      setupKart({
        position: [0, 0, 0.5],
        velocity: [0, 40, 0],
        grounded: 1,
        // Seed DRIFT_COOLDOWN_S = 0.001 so substep 0 of Frame 1 enters DRIFT_TAIL (stamping
        // roll_timestamp = frame_now_ms = 20, NOT substep-0 time_ms = 0!), then decays cooldown to 0
        // on substep 0 so all subsequent substeps/frames stay cleanly in NORMAL (no re-stamp).
        state: { DRIFT_COOLDOWN_S: 0.001 },
        config: {
          MOTORCYCLE_CHARGE: 0.5,
          STEER_LEAN_FACTOR: 0.05,
        },
        flags: { MOTORCYCLE_TYPE: motorcycleType },
      });
      // Frame 1 (dt=20 ms -> frame_now_ms = 20): stamps roll_timestamp = 20 on substep 0!
      runFrame(20, { throttle: 1, steer: 0, drift: 0 });
      // Advance in NORMAL branch to t = 700 ms without re-stamping roll_timestamp.
      runFrame(340, { throttle: 1, steer: 0, drift: 0 }); // t = 360
      runFrame(340, { throttle: 1, steer: 0, drift: 0 }); // t = 700
      // Frame A (dt=20 ms -> frame_now_ms = 720): 720 - 20 = 700 <= 700 -> INSIDE window (roll torque == 0)!
      // (If Frame 1 had stamped substep-0 time_ms=0 instead of frame_now_ms=20, 720 - 0 > 700 would already be expired!)
      runFrame(20, { throttle: 1, steer: 1, drift: 0 });
      const torqueInside = readDynDiag()[4]; // roll torque (y-axis)
      // Frame B (dt=20 ms -> frame_now_ms = 740): substep 0 starts at time_ms=720 (720-20=700 <= 700),
      // while frame_now_ms = 740 (740 - 20 = 720 > 700) -> EXPIRED on frame_now_ms -> -4.0f scaled roll torque!
      runFrame(20, { throttle: 1, steer: 1, drift: 0 });
      const torqueExpired = readDynDiag()[4];
      return { torqueInside, torqueExpired };
    }
    const moto = runMotoCase(1);
    const car = runMotoCase(0);
    close(moto.torqueInside, 0.0, 1e-6, "motorcycle roll torque is strictly 0 inside 700 ms frame_now_ms window");
    assert.ok(Math.abs(car.torqueInside) > 1.0, `car baseline has non-zero roll torque (${car.torqueInside})`);
    assert.ok(Math.abs(moto.torqueExpired) > 10.0, `motorcycle roll torque active once frame_now_ms > stamp+700 (${moto.torqueExpired})`);
    assert.ok(
      moto.torqueExpired * car.torqueExpired < 0,
      `motorcycle normal roll scale (-4.0f) has opposite sign vs car (${moto.torqueExpired} vs ${car.torqueExpired})`,
    );
    close(
      moto.torqueExpired / car.torqueExpired,
      -4.0,
      0.5,
      `motorcycle normal roll torque scales ~-4x vs car (${moto.torqueExpired} / ${car.torqueExpired})`,
    );
  });

  /* ====================================================================== */
  /* R2-18: track_query det ±1e-4, exact [0,1], tiebreaks, 0.33333f, trunc  */
  /* ====================================================================== */

  await test("R2-18: track_query ±1e-4 det, t<=best_t vs t<best_t tiebreaks, 0.33333f centroid, 4m trunc", () => {
    const TQ_HIT = 1;
    const TQ_MISS = 2;
    const tqPtr = u32(ex.rekart_phys_track_query_scratch_ptr());
    const tqF = new Float32Array(ex.memory.buffer, tqPtr, 64);
    const tqU = new Uint32Array(ex.memory.buffer, tqPtr, 64);

    // 18a: rekart_phys_track_query_triangle_ray det rejection in (-1e-4, +1e-4).
    // Unit-normalized ray dir = normalize([1, 0, -sinA]) against z=0 triangle (0,0,0),(1,0,0),(0,1,0):
    // det = -dir.z ≈ sinA! Pass origin = (0.25 - t, 0.25, t*sinA) so hit is at (0.25, 0.25, 0)!
    const writeTriRay = (sinA) => {
      const oP = tqPtr + 16 * 4, dP = tqPtr + 20 * 4;
      const aP = tqPtr + 24 * 4, bP = tqPtr + 28 * 4, cP = tqPtr + 32 * 4;
      tqF[16] = 0.25 - 1.0; tqF[17] = 0.25; tqF[18] = sinA;
      tqF[20] = 1.0; tqF[21] = 0; tqF[22] = -sinA;
      tqF[24] = 0; tqF[25] = 0; tqF[26] = 0;
      tqF[28] = 1; tqF[29] = 0; tqF[30] = 0;
      tqF[32] = 0; tqF[33] = 1; tqF[34] = 0;
      return u32(ex.rekart_phys_track_query_triangle_ray(oP, dP, 10.0, aP, bP, cP, 0, 0, tqPtr, tqPtr + 4));
    };
    assert.equal(writeTriRay(5e-5), 0, "|det|=5e-5 < 1e-4 rejected (0=miss)");
    assert.equal(writeTriRay(2e-4), 1, "|det|=2e-4 >= 1e-4 accepted (1=hit)");

    // 18a2: Exact 1-ULP upper-bound split between static track ray (double 1e-4)
    // and obstacle ray (float32 1e-4f = 0.00009999999747378752 < (double)1e-4)!
    // Triangle (0,0,0),(1,0,0),(0,1,0) with disp = (1, 0, -f32(1e-4)): det = +f32(1e-4) exactly!
    {
      const detF32 = f32(1e-4);
      assert.ok(detF32 < 1e-4, "float32 1e-4f is strictly less than double 1e-4");
      assert.equal(writeTriRay(detF32), 0, "static track ray rejects det == 1e-4f (< double 1e-4)");

      clearStepEnvironment();
      loadTrackScene(buildKtrkScene([floorQuad("DEEP", -10, 10, -10, 10, -10)], { trackId: "r2_18_obs_det" }));
      // Obstacle triangle with e1=(1,0,0), e2=(0,1,0) at z=0.
      // Non-unit up = (-1, 0, detF32) -> origin = pos + 0.5*up, disp = -up = (1, 0, -detF32):
      // det = dot(e1, cross(disp, e2)) = -disp.z = +detF32!
      // Choose pos so hit at t=0.5 lands at (0.25, 0.25, 0): origin = (0.25 - 0.5, 0.25, 0.5*detF32) ->
      // pos = origin - 0.5*up = (-0.25 + 0.5, 0.25, 0) = (0.25, 0.25, 0)!
      // Use wheel scale 0 so all 4 wheel origins sit at origin_base = (-0.25, 0.25, 0.5*detF32).
      writeObstacles([[[0, 0, 0], [1, 0, 0], [0, 1, 0]]], [[0, 0, 0, 0]]);
      const gqPtr = u32(ex.rekart_phys_ground_query_scratch_ptr());
      const gqInF = new Float32Array(ex.memory.buffer, gqPtr, 31);
      const gqInU = new Uint32Array(ex.memory.buffer, gqPtr, 31);
      const gqOutU = new Uint32Array(ex.memory.buffer, gqPtr + 31 * 4, 102);
      gqInF.fill(0);
      gqInF[0] = 0.25; gqInF[1] = 0.25; gqInF[2] = 0.0; // position
      gqInF[3] = -1;                                    // right
      gqInF[6] = -1.0; gqInF[7] = 0.0; gqInF[8] = detF32; // up -> disp = (1, 0, -detF32)
      gqInF[10] = 1;                                    // forward
      gqInF[12] = 0.0; gqInF[13] = 0.0; gqInF[14] = 0.8; gqInU[15] = 1;
      gqInU[16] = 1; // query_flag = 1 (no vertical gate)
      gqInU[17] = u32(ex.rekart_phys_track_scene_generation());
      gqInF[18] = 1; gqInF[19] = 1; gqInF[20] = 1;
      gqInU[29] = u32(ex.rekart_phys_ground_query_obstacle_ptr());
      gqInU[30] = 1;
      assert.equal(u32(ex.rekart_phys_ground_query_run(gqPtr, gqPtr + 31 * 4)), OK);
      assert.equal(gqOutU[1], 4, "obstacle ray ACCEPTS det == 1e-4f (float32 upper bound)");
    }

    // 18b: OBB triangle centroid uses exact 0.33333f (not 1/3).
    {
      clearStepEnvironment();
      loadTrackScene(
        buildKtrkScene(
          [
            {
              name: "CENTROID_TRI",
              texture: "r2audit",
              flags: 1,
              vertices: [
                [1000, 0, 0, 0, 0],
                [1000, 1, 0, 1, 0],
                [1000, 0, 1, 0, 1],
              ],
              indices: [0, 1, 2],
            },
          ],
          { trackId: "r2_18_obb" },
        ),
      );
      const cP = tqPtr + 16 * 4, mP = tqPtr + 20 * 4, hP = tqPtr + 30 * 4;
      tqF[16] = 1000; tqF[17] = 0.2; tqF[18] = 0.2;
      tqF.set([1, 0, 0, 0, 1, 0, 0, 0, 1], 20);
      tqF[30] = 1; tqF[31] = 1; tqF[32] = 1;
      assert.equal(u32(ex.rekart_phys_track_query_obb(0, cP, mP, hP, 1, tqPtr)), TQ_HIT);
      assert.equal(tqF[3], f32(3000.0 * f32(0.33333)), "OBB centroid uses exact 0.33333f (999.99, not 1000)");
    }

    // 18c: Track ray coplanar tiebreak (t <= best_t -> Mesh 1 wins).
    clearStepEnvironment();
    loadTrackScene(
      buildKtrkScene(
        [
          floorQuad("M0", -5, 5, -5, 5, 0),
          floorQuad("M1", -5, 5, -5, 5, 0),
        ],
        { trackId: "r2_18_tie" },
      ),
    );
    tqF[16] = 0; tqF[17] = 0; tqF[18] = 1;
    tqF[20] = 0; tqF[21] = 0; tqF[22] = -1;
    assert.equal(u32(ex.rekart_phys_track_query_ray(tqPtr + 16 * 4, tqPtr + 20 * 4, 5.0, 0, tqPtr)), TQ_HIT);
    assert.equal(tqU[7], 1, "track ray t <= best_t selects later mesh 1 on exact coplanar tie");
  });

  /* ====================================================================== */
  /* R2-19: Squish timer expiry gates press-lock clear on wall_event_suppressed */
  /* ====================================================================== */

  await test("R2-19: squish timer expiry keeps state_field locked when wall_event_suppressed == 1", () => {
    function runSquishExpiry(wallEventSuppressed) {
      clearStepEnvironment();
      loadTrackScene(
        buildKtrkScene([floorQuad("rail_FLOOR", -50, 50, -50, 1500, 0)], {
          trackId: "r2_19",
          meshProperties: [{ index: 0, surfaceCode: SURFACE_CODE.OTHER, railSurfaceId: 1 }],
        }),
      );
      loadRail(buildLinearRailBlob({ y0: -100, y1: 2000, z: 0 }), 0);
      writeObstacles([[[-2, -2, 1.2], [2, -2, 1.2], [0, 2, 1.2]]], [[0, 0, -60, 3]]);
      setupKart({
        position: [0, 0, 0.2],
        velocity: [0, 30, 0],
        driftState: 1,
        recheckS: -1,
        config: { DRIFT_TRIGGER_TIME_S: 0.001 },
        flags: { WALL_EVENT_SUPPRESSED: wallEventSuppressed },
        scene: { flags: 0x5, railMeshIndex: 0, railMinSpeed: 20, railMaxSpeed: 120, obstacleCount: 1 },
      });
      loadQuery(0.6, 1.0);
      // Frame 1: triggers press100 (squish_timer_ms = 500, press_lock = 1) and attaches 1 -> 2.
      runFrame(20, { throttle: 1 }, { scene: true, query: true });
      assert.ok(u32(ex.rekart_phys_step_squish_timer_ms()) > 400, "squish timer armed (~500 ms)");
      ex.rekart_phys_step_set_ground_obstacles(0);
      ex.rekart_phys_step_set_ground_obstacle_meta(0);
      // Advance 800 ms (4 x 200 ms) so squish_timer_ms expires to 0 and rail reaches state 3!
      let last = null;
      for (let i = 0; i < 4; i++) {
        last = runFrame(200, { throttle: 1 }, { scene: true, query: true });
      }
      assert.equal(u32(ex.rekart_phys_step_squish_timer_ms()), 0, "squish timer expired");
      assert.equal(last.drift.state, 3, "in rail state 3 for v-term check");
      return runFrame(2, { throttle: 1 }, { scene: true, query: true });
    }
    const unlocked = runSquishExpiry(0);
    const suppressed = runSquishExpiry(1);
    assert.equal(unlocked.boost.vTermApplied, true, "wall_event_suppressed=0 clears state_field on squish expiry");
    assert.equal(suppressed.boost.vTermApplied, false, "wall_event_suppressed=1 keeps state_field locked on squish expiry");
  });

  /* ====================================================================== */
  /* R2-20: Direct HW -> MR transition preserves sticky soft_contact_rear    */
  /* ====================================================================== */

  await test("R2-20: direct HW -> MR transition preserves sticky state_field (soft_contact_rear)", () => {
    clearStepEnvironment();
    loadTrackScene(
      buildKtrkScene(
        [
          floorQuad("HW_ZONE", -20, 20, -10, 10, 0),
          floorQuad("MR_ZONE", -20, 20, 10, 30, 0),
          floorQuad("PLAIN_ZONE", -20, 20, 30, 50, 0),
        ],
        {
          trackId: "r2_20_hw_mr",
          meshProperties: [
            { index: 0, surfaceCode: SURFACE_CODE.HW },
            { index: 1, surfaceCode: SURFACE_CODE.MR },
          ],
        },
      ),
    );
    setupKart({
      position: [0, 0, 0.2],
      velocity: [0, 30, 0],
      scene: { flags: 0x4, scaleX: 0.5, scaleY: 0.5 },
    });
    // Frame 1: on HW_ZONE -> soft_contact_rear == 1 (diag[7]), soft_contact_primary == 0 (diag[6]).
    runFrame(2, {}, { scene: true });
    const d1 = readDynDiag();
    assert.equal(d1[6], 0, "HW zone: softPrimary == 0");
    assert.equal(d1[7], 1, "HW zone: softRear == 1");

    // Frame 2: warp directly onto MR_ZONE (suspension_a_ran == 1) -> softPrimary == 1 AND softRear PRESERVED == 1!
    assert.equal(u32(ex.rekart_phys_step_warp_pose(0, 20, 0.2, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, 0, 1, 0, 0)), OK);
    runFrame(2, {}, { scene: true });
    const d2 = readDynDiag();
    assert.equal(d2[6], 1, "MR zone: softPrimary == 1");
    assert.equal(d2[7], 1, "R2-20: direct HW->MR preserves sticky state_field == 1");

    // Frame 3: warp onto PLAIN_ZONE (suspension_a_ran == 0) -> both softPrimary and softRear clear to 0!
    assert.equal(u32(ex.rekart_phys_step_warp_pose(0, 40, 0.2, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, 0, 1, 0, 0)), OK);
    runFrame(2, {}, { scene: true });
    const d3 = readDynDiag();
    assert.equal(d3[6], 0, "Plain zone: softPrimary == 0");
    assert.equal(d3[7], 0, "Plain zone: softRear == 0");
  });

  /* ====================================================================== */
  /* R2-21: Charger step_slot_consume_try outside state-3/4 branch          */
  /* ====================================================================== */

  await test("R2-21: non-3/4 grant triggers Charger slot_consume_try once state_field > 0", () => {
    clearStepEnvironment();
    setupKart({
      position: [0, 0, 0.5],
      config: { ITEM_USE_COUNT: 1, ITEM_USE_TIME: 100 },
      flags: { SLOT_EQUIPPED: 1 },
    });
    // Seed gateState = 2, useTotal = 1, useCount = 1, slotActive = 0, expiry = 0 (prior state-3/4 uses exist, cooldown expired!).
    assert.equal(u32(ex.rekart_phys_step_slot_consume_seed(0, 0, 1, 1, 2)), OK);
    // Apply GRANT.ANIMAL (state 7, NOT 3 or 4!) -> MUST evaluate Charger and consume!
    assert.equal(applyGrant(GRANT.ANIMAL, 1000, 1, 0), OK);
    const sc = readSlotConsume();
    assert.equal(sc[0], 1, "slotActive armed by non-3/4 grant when gateState > 0");
    assert.equal(sc[1], 2, "useTotal incremented 1 -> 2");
    assert.equal(sc[5], 1, "slot_consume last_status == APPLIED (1)");
  });

  /* ====================================================================== */
  /* R2-22: LTE lte_is_drifting checks cooldown_s & course_timer staging    */
  /* ====================================================================== */

  await test("R2-22: LTE lte_is_drifting checks state_field cooldown_s & course_timer advances 1 stage/step", () => {
    // 22a (R2A-LOW-2): Behavioral proof that LTE lateral dash force is suppressed (0.05x) when
    // DRIFT_COOLDOWN_S > 0 (`isDrifting == 1`), and UNSUPPRESSED (1.0x, 20x stronger!) when
    // DRIFT_COOLDOWN_S == 0 && DRIFT_TRIGGER_TIMER_S > 0 (`isDrifting == 0`)!
    function runLteDashForce(cooldownS, triggerTimerS) {
      clearStepEnvironment();
      setupKart({
        position: [0, 0, 0.5],
        velocity: [0, 40, 0],
        grounded: 1,
        state: {
          DRIFT_COOLDOWN_S: cooldownS,
          DRIFT_TRIGGER_TIMER_S: triggerTimerS,
        },
      });
      ex.rekart_phys_step_set_lte_mode(1);
      assert.equal(u32(ex.rekart_phys_step_set_lte_spec(2.0)), OK);
      ex.rekart_phys_step_trigger_lte_dash(1);
      // 4 ms = 2 substeps: substep 0 arms dash_state 0 -> 1, substep 1 applies lateral dash force to diag[0]!
      runFrame(4, { throttle: 0, steer: 0 });
      return Math.abs(readDynDiag()[0]);
    }
    const forceCooldown = runLteDashForce(0.3, 0.0);
    const forceTriggerOnly = runLteDashForce(0.0, 0.3);
    assert.ok(forceCooldown > 1.0, `LTE force active under cooldown_s > 0 (${forceCooldown})`);
    assert.ok(forceTriggerOnly > 100.0, `LTE force full-strength under trigger_timer_s only (${forceTriggerOnly})`);
    close(
      forceTriggerOnly / forceCooldown,
      20.0,
      1e-3,
      "R2-22a: DRIFT_COOLDOWN_S > 0 suppresses LTE force by 0.05x while DRIFT_TRIGGER_TIMER_S alone does not (20x ratio)",
    );

    // 22b (R2C-LOW-3): course_timer with go_ms > 0 advances 1 stage per update starting from IDLE
    // even when stepped directly past go_ms (IDLE -> THREE -> TWO -> ONE -> GO),
    // while explicit go_ms == 0 still releases immediately (X-030 immediateRelease)!
    // Output word 10 = released, word 11 = countdown_stage!
    const cfgPtr = u32(ex.rekart_phys_course_timer_config_ptr());
    const cfgU = new Uint32Array(ex.memory.buffer, cfgPtr, u32(ex.rekart_phys_course_timer_config_words()));
    const outPtr = u32(ex.rekart_phys_course_timer_output_ptr());
    const outU = new Uint32Array(ex.memory.buffer, outPtr, u32(ex.rekart_phys_course_timer_output_words()));
    cfgU.fill(0);
    assert.equal(u32(ex.rekart_phys_course_timer_config_apply(3, 1)), OK);
    assert.equal(u32(ex.rekart_phys_course_timer_arm_at(0, 3000)), OK);
    // Step 1 jumps directly from IDLE (stage 0) past go_ms=3000 (t=5000) -> MUST advance ONLY to THREE (stage 1)!
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(5000, 0)), OK);
    assert.equal(outU[11], 1, "R2-22b: IDLE stepped directly past go_ms > 0 advances ONLY to THREE (stage 1)");
    assert.equal(outU[10], 0, "not released from IDLE when go_ms > 0");
    // Step 2 at t=5005 -> THREE -> TWO (stage 2)
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(5005, 0)), OK);
    assert.equal(outU[11], 2, "R2C-LOW-3: THREE -> TWO (1 stage/update even past go_ms)");
    assert.equal(outU[10], 0, "not released yet in TWO");
    // Step 3 at t=5010 -> TWO -> ONE (stage 3)
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(5010, 0)), OK);
    assert.equal(outU[11], 3, "TWO -> ONE");
    assert.equal(outU[10], 0, "not released yet in ONE");
    // Step 4 at t=5020 -> ONE -> GO (stage 4, released=1)
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(5020, 0)), OK);
    assert.equal(outU[11], 4, "ONE -> GO");
    assert.equal(outU[10], 1, "released on GO");

    // Explicit go_ms == 0 (X-030 immediateRelease) STILL releases on first step!
    assert.equal(u32(ex.rekart_phys_course_timer_arm_ex_at(0, 1, 0)), OK);
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(0, 0)), OK);
    assert.equal(outU[10], 1, "explicit GO == 0 still releases immediately");
  });

  if (failures.length > 0) {
    console.error(`\nFAIL R2 audit-fixes suite: ${passed} passed, ${failures.length} failed`);
    for (const f of failures) {
      console.error(`  - ${f.name}: ${f.error.message}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`\nPASS R2 audit-fixes suite: ${passed} checks`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
