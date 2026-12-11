#!/usr/bin/env node
/*
 * dev-only action-state / surface wiring test (ABI 7).
 *
 * Scope:
 *   - `rekart_phys_step_frame` owns the action state and remaining
 *     duration; the caller reserved config is the explicit start/N2O grant and
 *     the surface handlers (calls 25-27) are the only runtime writer;
 *   - the proven surface anim assignments (MZ 16/3000, JM impulse 14/1000,
 *     JM/DJ replace 15/1000, DJ5 13/1000) flow into the next substep's boost
 *     input/drive and into the RKST v3 boost fields;
 *   - the drive transform branch still requires action state 1..11 and != 2
 *     so the 13..16 after/transform window alone never selects
 *     transAccelFactor;
 *   - reset/null/invalid/determinism and the frozen v2 codec.
 *
 * NOT covered / not claimed: the action-state 1..11 active writer/duration, item
 * type/transform mapping, state-3 duration, rail accel per-surface, GameParam
 * fill, TransformTime race source, online GO, product entry, parity or
 * strict-100%.  The timer decrement/expiry is dev bookkeeping (partial).
 *
 * Clean checkout: WebClient/rekart_phys/build/rekart_phys.wasm absent -> SKIP, exit 0.
 *
 * Run: node test-rekart-phys-modern-action-state.js
 */
"use strict";
const __WEBCLIENT_DIR__ = require("path").resolve(__dirname, "..", "..");

const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");

const WEB_ROOT = __WEBCLIENT_DIR__;
const REKART_PHYS_ROOT = path.join(WEB_ROOT, "rekart_phys");
const WASM_PATH = process.env.REKART_PHYS_MODERN_WASM_PATH
  ? path.resolve(process.env.REKART_PHYS_MODERN_WASM_PATH)
  : path.join(REKART_PHYS_ROOT, "build", "rekart_phys.wasm");

const stepSchema = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-step.js"));
const GRANT = stepSchema.REKART_PHYS_STEP_GRANT_KIND;
const inputSchema = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-input.js"));

const OK = 0;
const INVALID_ARGUMENT = 1;

const INPUT_FIELD_IDS = inputSchema.REKART_PHYS_INPUT_PRESENCE_FIELDS.map((entry) => entry.cFlag);
const inputField = (name) => {
  const id = INPUT_FIELD_IDS.indexOf(name);
  assert.ok(id >= 0, `missing input field ${name}`);
  return id;
};
const THROTTLE = inputField("REKART_PHYS_INPUT_PRESENT_THROTTLE");
const REVERSE = inputField("REKART_PHYS_INPUT_PRESENT_REVERSE");
const STEER = inputField("REKART_PHYS_INPUT_PRESENT_STEER");
const DRIFT = inputField("REKART_PHYS_INPUT_PRESENT_DRIFT");

const SURFACE_CODE_NONE = 0;
const SURFACE_CODE_JM = 1;
const SURFACE_CODE_DJ = 2;
const SURFACE_CODE_BS = 5;
const SURFACE_CODE_MZ = 3;
const SURFACE_CODE_DF = 4;
const SURFACE_CODE_OTHER = 7;
const SURFACE_EVENT_NONE = 0;
const SURFACE_EVENT_JM_REPLACE = 1;
const SURFACE_EVENT_JM_IMPULSE = 2;
const SURFACE_EVENT_DJ_REPLACE = 3;
const SURFACE_EVENT_DJ5_IMPULSE = 4;
const SURFACE_EVENT_BS_IMPULSE = 4;
const SURFACE_EVENT_MZ = 5;
const SURFACE_EVENT_DF = 6;
const SURFACE_EVENT_BH_REPLACE = 7;
const SURFACE_BLOCKED_VERTICAL_GATE = 2;

const ACTION_AFTER = 8; /* rekart_phys_boost_kind AFTER */const ACTION_TRANSFORM = 3;

const BOOST_FLAG_TRANSFORM_ITEM_ACTIVE = 0x00000004;
const BOOST_FLAG_DRIFT_LOCK = 0x00000040;
const BOOST_FLAG_CONTROL_LOCK = 0x00000200;

const BOOST_PRESENT_START_FORCE_SPEED = 0x00000400;
const BOOST_PRESENT_RAIL_ACCEL_FACTOR = 0x00000800;
const BOOST_PRESENT_DRIFT_ESCAPE_FORCE = 0x00001000;
const BOOST_PRESENT_START_FORCE_ITEM = 0x00080000;
const BOOST_PRESENT_GRIP_BRAKE_FORCE = 0x00040000;

const BOOST_IO_ABSENT = -1;

function u32(value) {
  return value >>> 0;
}

function close(actual, expected, tolerance, label) {
  if (!(Math.abs(actual - expected) <= tolerance)) {
    throw new Error(
      `${label}: ${actual} vs ${expected} (|delta| ${Math.abs(actual - expected)} > ${tolerance})`,
    );
  }
}

async function main() {
  if (!fs.existsSync(WASM_PATH)) {
    console.log("SKIP action-state: rekart_phys.wasm absent (clean checkout)");
    console.log("PASS action-state suite: 0 checks, 1 skipped");
    return;
  }

  const wasmBytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;

  let passed = 0;
  const failures = [];

  async function test(name, fn) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push({ name, error });
      console.error(`FAIL ${name}: ${error.message}`);
    }
  }

  /* ------------------------------ helpers ------------------------------- */

  function ioView() {
    return new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_io_ptr()),
      u32(ex.rekart_phys_step_io_floats()),
    );
  }

  function writeState(name, value) {
    ioView()[stepSchema.stepStateIoIndex(name)] = value;
  }
  function writeConfig(name, value) {
    ioView()[stepSchema.stepConfigIoIndex(name)] = value;
  }
  function writeFlag(name, value) {
    ioView()[stepSchema.stepFlagIoIndex(name)] = value;
  }
  function writeScene(name, value) {
    ioView()[stepSchema.stepSceneIoIndex(name)] = value;
  }
  function writeExtras(name, value) {
    ioView()[stepSchema.stepExtrasIoIndex(name)] = value;
  }
  function writeSurfaceRequest(index, name, value) {
    ioView()[stepSchema.stepSurfaceRequestIoIndex(index, name)] = value;
  }

  function resetTransport() {
    assert.equal(u32(ex.rekart_phys_step_reset()), OK, "step reset");
  }

  function baseScenario(options = {}) {
    resetTransport();
    /*
     * The step derives the body axes from the orientation quaternion.
     * Use the consistent REKART_PHYS frame right=-X,
     * forward=+Y, up=+Z: q=[0,0,0,1] (180 deg about Z), so
     * cross(right,up)=forward=+Y and the existing drive/velocityY
     * scenarios stay in the same world direction.  The old identity-q +
     * forward=+Y fixture was not a rotation.
     */
    writeState("ORIENTATION_W", 0);
    writeState("ORIENTATION_Z", 1);
    writeState("RIGHT_X", -1);
    writeState("UP_Z", 1);
    writeState("FORWARD_Y", 1);
    writeState("POSITION_X", options.position ? options.position[0] : 0);
    writeState("POSITION_Y", options.position ? options.position[1] : 0);
    writeState("POSITION_Z", options.position ? options.position[2] : 0);
    writeState("VELOCITY_X", options.velocity ? options.velocity[0] : 0);
    writeState("VELOCITY_Y", options.velocity ? options.velocity[1] : 0);
    writeState("VELOCITY_Z", options.velocity ? options.velocity[2] : 0);
    writeState("TIME_MS", 0);
    writeState("DRIFT_STATE",
      options.driftState !== undefined ? options.driftState : 1);

    writeConfig("MASS", 100);
    writeConfig("WEIGHT", 980);
    writeConfig("ACCELERATOR_SCALE", 1);
    writeConfig("STEER_EXPONENT_SCALE", 1);
    writeConfig("DRAG_SCALE", 1);
    writeConfig("DF_MULTIPLIER", 1);
    writeConfig("MAX_STEER_DEG", 30);
    writeConfig("STEER_CONSTRAINT", 100);
    writeConfig("GAUGE_CAP", 3710);
    writeConfig("WHEEL_CURVE_A", 2);
    writeConfig("WHEEL_CURVE_B", 0.5);
    writeConfig("BODY_TO_WORLD_00", 1);
    writeConfig("BODY_TO_WORLD_11", 1);
    writeConfig("BODY_TO_WORLD_22", 1);
    /* Flat nullable convention: negative = absent. */
    for (const name of [
      "RESERVED_CONFIG_1", "RESERVED_CONFIG_2", "RESERVED_CONFIG_3",
      "RESERVED_CONFIG_8", "RESERVED_CONFIG_9", "RESERVED_CONFIG_10",
      "RESERVED_CONFIG_11",
      "BOOST_START_BOOSTER_TIME_ITEM_MS", "BOOST_ITEM_BOOSTER_TIME_MS",
      "BOOST_TEAM_BOOSTER_TIME_MS", "BOOST_ANIMAL_BOOSTER_TIME_MS",
      "BOOST_SPEED_TYPE",
    ]) {
      writeConfig(name, -1);
    }
    if (options.config) {
      for (const [name, value] of Object.entries(options.config)) {
        writeConfig(name, value);
      }
    }
    writeFlag("GROUNDED", 1);
    if (options.flags) {
      for (const [name, value] of Object.entries(options.flags)) {
        writeFlag(name, value);
      }
    }

    writeExtras("FLAGS", 0);
    writeExtras("START_LINE_ADVANCE", 0);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    writeExtras("RESERVED_EXTRAS", 0);
    for (let i = 0; i < stepSchema.REKART_PHYS_STEP_SURFACE_EVENT_LIMIT; i++) {
      for (const name of stepSchema.REKART_PHYS_STEP_SURFACE_REQUEST_IO_FIELDS) {
        writeSurfaceRequest(i, name, 0);
      }
    }
    writeScene("ACTIVE", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "load step IO");
  }

  function stageSurface(request) {
    writeExtras("FLAGS", stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE);
    writeExtras("START_LINE_ADVANCE", 0);
    writeExtras("SURFACE_EVENT_COUNT", 1);
    writeSurfaceRequest(0, "SURFACE_CODE", request.surfaceCode);
    writeSurfaceRequest(0, "MESH_INDEX",
      request.meshIndex !== undefined ? request.meshIndex : 7);
    writeSurfaceRequest(0, "NORMAL_X", request.normal[0]);
    writeSurfaceRequest(0, "NORMAL_Y", request.normal[1]);
    writeSurfaceRequest(0, "NORMAL_Z", request.normal[2]);
    writeSurfaceRequest(0, "KIND", request.kind);
    writeSurfaceRequest(0, "VALUE_0", request.v[0] || 0);
    writeSurfaceRequest(0, "VALUE_1", request.v[1] || 0);
    writeSurfaceRequest(0, "VALUE_2", request.v[2] || 0);
    writeSurfaceRequest(0, "VALUE_3", request.v[3] || 0);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), OK, "load extras");
  }

  function stageSurfaceList(requests) {
    writeExtras("FLAGS", stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE);
    writeExtras("START_LINE_ADVANCE", 0);
    writeExtras("SURFACE_EVENT_COUNT", requests.length);
    for (let i = 0; i < requests.length; i++) {
      const request = requests[i];
      writeSurfaceRequest(i, "SURFACE_CODE", request.surfaceCode);
      writeSurfaceRequest(i, "MESH_INDEX",
        request.meshIndex !== undefined ? request.meshIndex : 7);
      writeSurfaceRequest(i, "NORMAL_X", request.normal[0]);
      writeSurfaceRequest(i, "NORMAL_Y", request.normal[1]);
      writeSurfaceRequest(i, "NORMAL_Z", request.normal[2]);
      writeSurfaceRequest(i, "KIND", request.kind);
      writeSurfaceRequest(i, "VALUE_0", request.v[0] || 0);
      writeSurfaceRequest(i, "VALUE_1", request.v[1] || 0);
      writeSurfaceRequest(i, "VALUE_2", request.v[2] || 0);
      writeSurfaceRequest(i, "VALUE_3", request.v[3] || 0);
    }
    assert.equal(u32(ex.rekart_phys_step_load_extras()), OK, "load extras list");
  }

  function clearExtras() {
    writeExtras("FLAGS", 0);
    writeExtras("START_LINE_ADVANCE", 0);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), OK, "clear extras");
  }

  function commitInput(dtMs, throttle = 0) {
    assert.equal(u32(ex.rekart_phys_input_begin_frame(dtMs, 0)), OK,
      `input begin ${dtMs}`);
    assert.equal(u32(ex.rekart_phys_input_set_flag(THROTTLE, throttle)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(REVERSE, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_number(STEER, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(DRIFT, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_commit_frame()), OK, "input commit");
  }

  function runStep(dtMs, options = {}) {
    const status = u32(ex.rekart_phys_step_frame(
      options.scene ? u32(ex.rekart_phys_step_scene_ptr()) : 0,
      u32(ex.rekart_phys_input_active_frame_ptr()),
      dtMs,
      u32(ex.rekart_phys_step_state_ptr()),
      u32(ex.rekart_phys_step_config_ptr()),
      u32(ex.rekart_phys_step_contacts_ptr()),
      u32(ex.rekart_phys_step_contact_count()),
      u32(ex.rekart_phys_step_extras_ptr()),
      u32(ex.rekart_phys_step_snapshot_ptr()),
    ));
    if (status !== OK) {
      return { status, wire: null, snapshot: null };
    }
    assert.equal(u32(ex.rekart_phys_step_encode(
      u32(ex.rekart_phys_step_snapshot_ptr()),
      u32(ex.rekart_phys_step_wire_ptr()),
      u32(ex.rekart_phys_step_wire_bytes()),
    )), OK, "step encode");
    const wire = new Uint8Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_wire_ptr()),
      u32(ex.rekart_phys_step_wire_bytes()),
    ).slice();
    return { status, wire, snapshot: stepSchema.decodeStepSnapshot(wire) };
  }

  function frame(dtMs, controls = {}, options = {}) {
    commitInput(dtMs, controls.throttle || 0);
    return runStep(dtMs, options);
  }

  function wireOf(result) {
    assert.equal(result.status, OK, "frame status");
    assert.ok(result.wire, "wire present");
    return result.wire;
  }

  /* --------------------- boost module flat transport --------------------- */

  function boostIo() {
    return new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_boost_io_ptr()),
      u32(ex.rekart_phys_boost_io_floats()),
    );
  }

  function boostField(kind, name) {
    const index = kind === "param"
      ? stepSchema.boostIoParamIndex(name)
      : kind === "input"
        ? stepSchema.boostIoInputIndex(name)
        : stepSchema.boostIoOutputIndex(name);
    return index;
  }

  function resetBoostIo() {
    const io = boostIo();
    io.fill(0);
    io[boostField("param", "MASS")] = 100;
    io[boostField("param", "ACCELERATOR_SCALE")] = 1;
    io[boostField("param", "FORWARD_ACCEL_FORCE")] = 2304;
    io[boostField("param", "BOOST_ACCEL_FACTOR")] = 1.494;
    io[boostField("param", "TRANS_ACCEL_FACTOR")] = 1.8505;
    io[boostField("param", "DUAL_MUL_ACCEL_FACTOR")] = 1.07;
    io[boostField("param", "INST_ACCEL_FACTOR")] = 1.13;
    io[boostField("param", "DRIFT_BOOST_MUL")] = 1.4;
    io[boostField("param", "DRAFT_MUL")] = 1.1;
    io[boostField("param", "RAIL_ACCEL_FACTOR")] = BOOST_IO_ABSENT;
    io[boostField("param", "START_FORCE_SPEED")] = BOOST_IO_ABSENT;
    io[boostField("param", "START_FORCE_ITEM")] = BOOST_IO_ABSENT;
    io[boostField("param", "START_BOOSTER_TIME_MS")] = BOOST_IO_ABSENT;
    io[boostField("param", "NORMAL_BOOSTER_TIME_MS")] = BOOST_IO_ABSENT;
    io[boostField("param", "DRIFT_ESCAPE_FORCE")] = BOOST_IO_ABSENT;
    io[boostField("param", "GRIP_BRAKE_FORCE")] = BOOST_IO_ABSENT;
    io[boostField("param", "SLIP_BRAKE_FORCE")] = 0;
    io[boostField("param", "SPEED_KMH")] = BOOST_IO_ABSENT;
    io[boostField("param", "WALL_MIN_VEL_BOUND")] = BOOST_IO_ABSENT;
    io[boostField("input", "FLAGS_PRESENT")] = 0;
    io[boostField("input", "ACTION_STATE")] = 0;
    io[boostField("input", "ACTION_REMAINING_MS")] = BOOST_IO_ABSENT;
    io[boostField("input", "BOOST_INPUT_AUX_A")] = 1;
    io[boostField("input", "RAIL_GATE_OK")] = 0;
    io[boostField("input", "DRIFT_STATE")] = 0;
    io[boostField("input", "RAIL_PROJ_X")] = 0;
    io[boostField("input", "RAIL_PROJ_Y")] = 0;
    io[boostField("input", "RAIL_PROJ_Z")] = 0;
    io[boostField("input", "POSITION_X")] = 0;
    io[boostField("input", "POSITION_Y")] = 0;
    io[boostField("input", "POSITION_Z")] = 0;
    io[boostField("input", "FORWARD_X")] = 0;
    io[boostField("input", "FORWARD_Y")] = 1;
    io[boostField("input", "FORWARD_Z")] = 0;
  }

  function evaluateBoost(mutate) {
    resetBoostIo();
    const io = boostIo();
    mutate(io);
    return u32(ex.rekart_phys_boost_evaluate_io());
  }

  /* ------------------------------ boundary ------------------------------ */

  await test("boundary: ABI 7 / status 56 / RKST v3 action fields", () => {
    assert.equal(u32(ex.rekart_phys_abi_version()), 7);
    assert.equal(u32(ex.rekart_phys_core_status()), 56,
      "core status is ...-boost-action-state-step-query-rail-factor-caller-owned-ground-query-grants-ground-f-action-lifetime-suspension-item-consume-exact-element-surface-repeat-skip-step-ground-drift-attach-surface-payload-nitro-boost-gauge-attach-proxy-return2-attach-dist-body-axis-refresh-gauge-item-grant-release-drive-start-item-inventory-max-air-drift-exit-ground-state3-exit-gauge-full-lock-edge-official-state1-only-contact-normal-basis-airborne-damping-gate-suspension-load-transfer-suspension-reset-seed-official-rail-element-graph-official-rail-gate-sweep-rail-surface-bind-rail-per-frame-gate-rail-counter-start-rail-edge-gate");
    assert.equal(u32(ex.rekart_phys_step_io_floats()), stepSchema.REKART_PHYS_STEP_IO_FLOATS);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_FIELD_COUNT, 145);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_COMPONENT_COUNT, 170);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_WIRE_BYTES, 720);
    const names = stepSchema.REKART_PHYS_STEP_SNAPSHOT_BOOST_FIELDS.map(
      (field) => field.path);
    for (const name of [
      "boost.actionState", "boost.actionRemainingMs",
      "boost.transformActive", "boost.transformRemainingMs",
    ]) {
      assert.ok(names.includes(name), `missing ${name}`);
    }
  });

  /* --------------------------- surface -> action ------------------------ */

  await test("MZ -> action state 16 / 3000 ms on the next substep", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    const result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.surface.lastAnimState, 16);
    assert.equal(result.snapshot.surface.lastAnimMs, 3000);
    assert.equal(result.snapshot.boost.actionState, 16);
    assert.equal(result.snapshot.boost.actionRemainingMs, 2998);
    assert.equal(result.snapshot.boost.transformActive, true);
    assert.equal(result.snapshot.boost.transformRemainingMs, 2998);
    assert.equal(result.snapshot.boost.active, false);
    assert.equal(result.snapshot.boost.kind, ACTION_AFTER);
    close(result.snapshot.boost.driveFactor, 1.0, 1e-6,
      "action 16 alone does not select transAccelFactor");
  });

  await test("JM replace / DJ replace -> action state 15 / 1000 ms", () => {
    for (const request of [
      {
        surfaceCode: SURFACE_CODE_JM,
        normal: [0, 0, 1],
        kind: SURFACE_EVENT_JM_REPLACE,
        v: [0, 10, 0, 0],
      },
      {
        surfaceCode: SURFACE_CODE_DJ,
        normal: [0, 0, 1],
        kind: SURFACE_EVENT_DJ_REPLACE,
        v: [0, 10, 0, 0],
      },
    ]) {
      baseScenario();
      stageSurface(request);
      const result = frame(4);
      assert.equal(result.status, OK);
      assert.equal(result.snapshot.surface.lastAnimState, 15);
      assert.equal(result.snapshot.surface.lastAnimMs, 1000);
      assert.equal(result.snapshot.boost.actionState, 15);
      assert.equal(result.snapshot.boost.actionRemainingMs, 998);
      assert.equal(result.snapshot.boost.transformActive, true);
      assert.equal(result.snapshot.boost.transformRemainingMs, null);
      close(result.snapshot.boost.driveFactor, 1.0, 1e-6,
        "action 15 alone does not select transAccelFactor");
    }
  });

  await test("JM impulse -> action state 14 / 1000 ms", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_IMPULSE,
      v: [5, 0, 0, 0],
    });
    const result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.surface.lastAnimState, 14);
    assert.equal(result.snapshot.surface.lastAnimMs, 1000);
    assert.equal(result.snapshot.boost.actionState, 14);
    assert.equal(result.snapshot.boost.actionRemainingMs, 998);
    assert.equal(result.snapshot.boost.transformActive, true);
  });

  await test("BS impulse -> action state 13 / 1000 ms", () => {
    baseScenario({ velocity: [0, 5, 0] });
    stageSurface({
      surfaceCode: SURFACE_CODE_BS,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_DJ5_IMPULSE,
      v: [1, 0, 0, 0],
    });
    const result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.surface.lastAnimState, 13);
    assert.equal(result.snapshot.surface.lastAnimMs, 1000);
    assert.equal(result.snapshot.boost.actionState, 13);
    assert.equal(result.snapshot.boost.actionRemainingMs, 998);
    assert.equal(result.snapshot.boost.transformActive, true);
  });

  await test("surface without an event leaves the action state unchanged", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    let result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);

    clearExtras();
    result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);
    assert.equal(result.snapshot.boost.actionRemainingMs, 2996,
      "repeated MZ grant is skipped; the action tick is not reset");

    /* Two no-event substeps consume 4 ms before boost evaluation. */
    result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);
    assert.equal(result.snapshot.boost.actionRemainingMs, 2992);
  });

  await test("an active surface action is not clobbered by a caller grant", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    let result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);

    clearExtras();
    writeConfig("RESERVED_CONFIG_0", GRANT.START_SPEED);
    writeConfig("RESERVED_CONFIG_1", -1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "reload caller grant");
    result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16,
      "the surface/timer owns an active action state");
    assert.equal(result.snapshot.boost.actionRemainingMs, 2996,
      "repeated MZ grant is skipped; the action tick is not reset");
  });

  await test("step reset clears the action state and remaining", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    let result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);

    baseScenario();
    result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 0);
    assert.equal(result.snapshot.boost.actionRemainingMs, null);
    assert.equal(result.snapshot.boost.transformActive, null);
    assert.equal(result.snapshot.boost.transformRemainingMs, null);
  });

  await test("surface call order: MZ bucket before JM/DJ; repeat gate keeps the first 13..16 grant", () => {
    baseScenario();
    stageSurfaceList([
      {
        surfaceCode: SURFACE_CODE_MZ,
        normal: [0, 0, 1],
        kind: SURFACE_EVENT_MZ,
        v: [0, 0, 0, 1],
      },
      {
        surfaceCode: SURFACE_CODE_JM,
        normal: [0, 0, 1],
        kind: SURFACE_EVENT_JM_REPLACE,
        v: [0, 10, 0, 0],
      },
    ]);
    const result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.surface.lastAnimState, 15,
      "the JM handler still fires on substep 1");
    assert.equal(result.snapshot.boost.actionState, 16,
      "live post-surface actionState proves MZ beat JM on the trigger frame");
    assert.equal(result.snapshot.boost.kind, 0,
      "boost eval predated call 25");
    /* Substep 2 within 300ms sees actionState=16 from MZ (JM was skipped by
       the repeat gate), repeats MZ (anim 16) while the cooldown gates JM. */
    const sub2 = frame(2);
    assert.equal(sub2.status, OK);
    assert.equal(sub2.snapshot.surface.lastAnimState, 16);
    assert.equal(sub2.snapshot.boost.actionState, 16,
      "MZ (call 25) granted 16 first; JM (call 27) was skipped by repeat gate");
    assert.equal(sub2.snapshot.boost.actionRemainingMs, 2998);
  });

  /* ----------------------- drive factor / transform --------------------- */

  await test("frame-seeded action 1 + transform uses transAccelFactor", () => {
    baseScenario({
      config: {
        FORWARD_ACCEL_FORCE: 2304,
        DRIVE_AXIS_Y: 1,
        RESERVED_CONFIG_0: GRANT.START_SPEED,
        RESERVED_CONFIG_1: -1,
        RESERVED_CONFIG_4: 1.494,
        RESERVED_CONFIG_5: 1.8505,
      },
      flags: {
        RESERVED_FLAG_0: BOOST_FLAG_TRANSFORM_ITEM_ACTIVE,
        RESERVED_FLAG_1: BOOST_FLAG_TRANSFORM_ITEM_ACTIVE,
      },
    });
    const result = frame(2, { throttle: 1 });
    assert.equal(result.status, OK);
    close(result.snapshot.boost.driveFactor, 1.8505, 1e-6,
      "transform factor through the step-owned action state");
    assert.equal(result.snapshot.boost.kind, ACTION_TRANSFORM);
    assert.equal(result.snapshot.boost.transformActive, true);
    close(result.snapshot.kart.velocity[1], 0.08527104, 1e-6,
      "42.63552 m/s^2 integrated once");
  });

  await test("frame-seeded action 2 + transform stays the normal 1.494", () => {
    baseScenario({
      config: {
        FORWARD_ACCEL_FORCE: 2304,
        DRIVE_AXIS_Y: 1,
        DRIFT_BOOST_MUL: 1.4,
        RESERVED_CONFIG_0: GRANT.INPUT_STATE,
        RESERVED_CONFIG_1: 500,
        RESERVED_CONFIG_4: 1.494,
        RESERVED_CONFIG_5: 1.8505,
      },
      flags: {
        DRIFT_LOCK: 1,
        RESERVED_FLAG_0: BOOST_FLAG_TRANSFORM_ITEM_ACTIVE,
        RESERVED_FLAG_1:
          BOOST_FLAG_TRANSFORM_ITEM_ACTIVE | BOOST_FLAG_DRIFT_LOCK,
      },
    });
    const result = frame(2, { throttle: 1 });
    assert.equal(result.status, OK);
    close(result.snapshot.boost.driveFactor, 1.494, 1e-6,
      "action 2 must not select transAccelFactor");
    close(result.snapshot.kart.velocity[1], 0.06884352, 1e-6,
      "normal booster force integrated once");
  });

  await test("action 13..16 alone cannot select transAccelFactor (drive branch [1,11] && !=2)", () => {
    baseScenario({
      config: {
        FORWARD_ACCEL_FORCE: 2304,
        DRIVE_AXIS_Y: 1,
        RESERVED_CONFIG_0: GRANT.SURFACE_DJ5,
        RESERVED_CONFIG_1: -1,
        RESERVED_CONFIG_4: 1.494,
        RESERVED_CONFIG_5: 1.8505,
      },
    });
    const result = frame(2, { throttle: 1 });
    assert.equal(result.status, OK);
    close(result.snapshot.boost.driveFactor, 1.0, 1e-6,
      "off-booster action state uses the fallback factor");
    assert.equal(result.snapshot.boost.kind, ACTION_AFTER);
    assert.equal(result.snapshot.boost.transformActive, true);
    close(result.snapshot.kart.velocity[1], 0.04608, 1e-6,
      "2304 m/s^2 integrated once");
  });

  await test("caller grant duration: -1 and 0 are both no-timer (state_field skip)", () => {
    const grant = {
      FORWARD_ACCEL_FORCE: 2304,
      DRIVE_AXIS_Y: 1,
      RESERVED_CONFIG_0: GRANT.START_SPEED,
      RESERVED_CONFIG_4: 1.494,
      RESERVED_CONFIG_5: 1.8505,
    };
    const flags = {
      RESERVED_FLAG_0: BOOST_FLAG_TRANSFORM_ITEM_ACTIVE,
      RESERVED_FLAG_1: BOOST_FLAG_TRANSFORM_ITEM_ACTIVE,
    };

    baseScenario({
      config: { ...grant, RESERVED_CONFIG_1: -1 },
      flags,
    });
    let result = frame(4, { throttle: 1 });
    assert.equal(result.status, OK);
    close(result.snapshot.boost.driveFactor, 1.8505, 1e-6,
      "no-timer grant survives both substeps");
    assert.equal(result.snapshot.boost.actionState, 1);
    assert.equal(result.snapshot.boost.actionRemainingMs, null);
    close(result.snapshot.kart.velocity[1], 0.17054208, 1e-6,
      "two transform-drive substeps integrated");

    baseScenario({
      config: { ...grant, RESERVED_CONFIG_1: 0 },
      flags,
    });
    result = frame(4, { throttle: 1 });
    assert.equal(result.status, OK);
    /* The remaining-duration countdown block skips a zero value, so an
     * explicit 0 ms grant is a no-timer action, not an expiry.  The native
     * clear only happens when a positive countdown reaches 0. */
    close(result.snapshot.boost.driveFactor, 1.8505, 1e-6,
      "a 0 ms grant is a no-timer action (state_field skip)");
    assert.equal(result.snapshot.boost.actionState, 1);
    assert.equal(result.snapshot.boost.actionRemainingMs, 0,
      "an explicit 0 ms duration is a present zero, not a null");
    close(result.snapshot.kart.velocity[1], 0.17054208, 1e-6,
      "two transform-drive substeps integrated; 0 ms does not expire");
  });

  await test("state 12 has no grant row ('12 fallback' corrected to 18)", () => {
    const count = u32(ex.rekart_phys_step_grant_kind_count());
    assert.equal(count, stepSchema.REKART_PHYS_STEP_GRANT_KIND.KIND_COUNT);
    const rows = new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_grant_table_ptr()),
      u32(ex.rekart_phys_step_grant_table_floats()),
    );
    const states = [];
    for (let i = 0; i < count; i++) states.push(rows[i * 6 + 1]);
    assert.equal(states.includes(12), false, "no state-12 writer row");
    assert.equal(states.includes(19), false, "no state-19 writer row");
    /* Kind 12 is STATE8_SHORT (state 8 / 2000), not a fallback state 12. */
    const row = Array.from(rows.slice(12 * 6, 12 * 6 + 6));
    assert.deepEqual(row, [12, 8, stepSchema.REKART_PHYS_STEP_GRANT_DURATION.CONSTANT,
      2000, 1, 1]);
  });

  await test("a dt=0 poll frame does not seed the caller action grant", () => {
    baseScenario();
    writeConfig("RESERVED_CONFIG_0", GRANT.SURFACE_DJ5);
    writeConfig("RESERVED_CONFIG_1", -1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "load poll grant");
    let result = frame(0);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, null,
      "0-substep frame keeps the boost group absent");

    writeConfig("RESERVED_CONFIG_0", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "clear grant");
    result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 0,
      "the poll frame did not arm action 13");
  });

  await test("2 ms MZ trigger: boost.actionState exports 16 immediately, next frame is 16/2998", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    let result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.surface.lastAnimState, 16);
    assert.equal(result.snapshot.boost.actionState, 16,
      "step_fill_snapshot exports post-surface state_field onLeave");
    assert.equal(result.snapshot.boost.actionRemainingMs, null);
    assert.equal(result.snapshot.boost.transformActive, null);

    clearExtras();
    result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);
    assert.equal(result.snapshot.boost.actionRemainingMs, 2998);
    assert.equal(result.snapshot.boost.transformActive, true);
    assert.equal(result.snapshot.boost.transformRemainingMs, 2998);
  });

  await test("2 ms BS3.0 trigger: boost.actionState exports 13 immediately on final-substep surface grant", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_BS,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_BS_IMPULSE,
      v: [30000, 0, 0, 0],
    });
    const result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.surface.lastAnimState, 13);
    assert.equal(result.snapshot.boost.actionState, 13,
      "BS3.0 call-26 surface grant is visible immediately in boost.actionState");
  });

  await test("action timer expiry clears state/remaining/transform", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    let result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);

    clearExtras();
    for (let i = 0; i < 5; i++) {
      result = frame(500);
      assert.equal(result.status, OK);
    }
    /* frame(4) leaves 2998 ms before its substep-1 boost eval
       (2 ms consumed on substep 1), so 2 + 5 x 500 + 496 = 2998 ms elapsed
       (2 ms remaining) on the last pre-expiry substep. */
    result = frame(496);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16,
      "the last pre-expiry substep still reports 16");
    assert.equal(result.snapshot.boost.actionRemainingMs, 2);
    assert.equal(result.snapshot.boost.transformActive, true);
    assert.equal(result.snapshot.boost.transformRemainingMs, 2);

    result = frame(2);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 0);
    assert.equal(result.snapshot.boost.actionRemainingMs, null);
    assert.equal(result.snapshot.boost.transformActive, null);
    assert.equal(result.snapshot.boost.transformRemainingMs, null);
    assert.equal(result.snapshot.boost.kind, 0);
  });

  await test("DF/BH/kind0/vertical do not write the action state", () => {
    const noWriters = [
      {
        name: "BH",
        request: {
          surfaceCode: SURFACE_CODE_OTHER,
          normal: [0, 0, 1],
          kind: SURFACE_EVENT_BH_REPLACE,
          v: [1, 2, 3, 4],
        },
      },
      {
        name: "DF",
        request: {
          surfaceCode: SURFACE_CODE_DF,
          normal: [0, 0, 1],
          kind: SURFACE_EVENT_DF,
          v: [0.3, 0, 0, 0],
        },
      },
      {
        name: "kind 0",
        request: {
          surfaceCode: SURFACE_CODE_NONE,
          normal: [0, 0, 1],
          kind: SURFACE_EVENT_NONE,
          v: [0, 0, 0, 0],
        },
      },
      {
        name: "vertical MZ",
        request: {
          surfaceCode: SURFACE_CODE_MZ,
          normal: [0, 1, 0],
          kind: SURFACE_EVENT_MZ,
          v: [0, 0, 0, 1],
        },
      },
    ];
    for (const entry of noWriters) {
      baseScenario();
      stageSurface(entry.request);
      const result = frame(4);
      assert.equal(result.status, OK, entry.name);
      assert.equal(result.snapshot.boost.actionState, 0, entry.name);
      assert.equal(result.snapshot.surface.lastAnimState, null, entry.name);
      if (entry.name === "vertical MZ") {
        assert.equal(result.snapshot.surface.lastBlocked,
          SURFACE_BLOCKED_VERTICAL_GATE, entry.name);
      }
    }

    /* An active surface action survives a non-writing handler. */
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    let result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16);
    stageSurface({
      surfaceCode: SURFACE_CODE_DF,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_DF,
      v: [0.3, 0, 0, 0],
    });
    result = frame(4);
    assert.equal(result.status, OK);
    assert.equal(result.snapshot.boost.actionState, 16,
      "DF does not clear an active action");
    assert.equal(result.snapshot.surface.lastAnimState, null);
    assert.equal(result.snapshot.surface.lastKind, SURFACE_EVENT_DF);
  });

  await test("v-term action 2 + transform keeps 42.63552", () => {
    const status = evaluateBoost((io) => {
      const flagsPresent = boostField("input", "FLAGS_PRESENT");
      io[boostField("input", "ACTION_STATE")] = 2;
      io[flagsPresent] = BOOST_FLAG_TRANSFORM_ITEM_ACTIVE |
        BOOST_FLAG_CONTROL_LOCK |
        BOOST_PRESENT_RAIL_ACCEL_FACTOR |
        BOOST_PRESENT_START_FORCE_SPEED |
        BOOST_PRESENT_START_FORCE_ITEM |
        BOOST_PRESENT_DRIFT_ESCAPE_FORCE |
        BOOST_PRESENT_GRIP_BRAKE_FORCE;
      io[boostField("input", "TRANSFORM_ITEM_ACTIVE")] = 1;
      io[boostField("input", "CONTROL_LOCK")] = 0;
      io[boostField("input", "DRIFT_STATE")] = 3;
      io[boostField("input", "RAIL_GATE_OK")] = 1;
      io[boostField("input", "RAIL_PROJ_X")] = 10;
      io[boostField("input", "POSITION_X")] = 0;
      io[boostField("input", "FORWARD_Y")] = 1;
      io[boostField("param", "RAIL_ACCEL_FACTOR")] = 1.0;
    });
    assert.equal(status, OK);
    const io = boostIo();
    close(io[boostField("output", "EXTRA_ACCEL")], 42.63552, 5e-4,
      "v-term transform accel at action state 2");
    assert.equal(io[boostField("output", "TRANSFORM_ACTIVE")], 0);
  });

  /* ------------------------------- schema ------------------------------- */

  await test("RKST v3 action fields round-trip, null and 0xFFFFFF", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 0, 0, 1],
    });
    const result = frame(4);
    assert.equal(result.status, OK);
    const decoded = stepSchema.decodeStepSnapshot(result.wire);
    assert.equal(decoded.boost.actionState, 16);
    assert.equal(decoded.boost.actionRemainingMs, 2998);
    assert.equal(decoded.boost.transformActive, true);
    assert.equal(decoded.boost.transformRemainingMs, 2998);

    const synthetic = JSON.parse(JSON.stringify(decoded));
    synthetic.boost.actionState = 0;
    synthetic.boost.actionRemainingMs = null;
    synthetic.boost.transformActive = false;
    synthetic.boost.transformRemainingMs = null;
    const wire = stepSchema.encodeStepSnapshot(synthetic);
    const again = stepSchema.decodeStepSnapshot(wire);
    assert.equal(again.boost.actionState, 0);
    assert.equal(again.boost.actionRemainingMs, null);
    assert.equal(again.boost.transformActive, false);
    assert.equal(again.boost.transformRemainingMs, null);

    synthetic.boost.actionState = 0xFFFFFF;
    synthetic.boost.actionRemainingMs = 12;
    const present = stepSchema.decodeStepSnapshot(
      stepSchema.encodeStepSnapshot(synthetic));
    assert.equal(present.boost.actionState, 0xFFFFFF);
    assert.equal(present.boost.actionRemainingMs, 12);

    synthetic.boost.actionState = 0x1000000;
    assert.throws(() => stepSchema.encodeStepSnapshot(synthetic),
      /actionState|u32|domain/i);
  });

  /* ------------------------------- invalid ------------------------------ */

  await test("action state 18 is accepted (0..19 domain); action state > 19 is rejected by the boost module", () => {
    const status18 = evaluateBoost((io) => {
      io[boostField("input", "FLAGS_PRESENT")] = 0;
      io[boostField("input", "ACTION_STATE")] = 18;
    });
    assert.equal(status18, OK,
      "action 18 (control-lock Shift+Up) is in the proven 0..19 domain");
    const status20 = evaluateBoost((io) => {
      io[boostField("input", "FLAGS_PRESENT")] = 0;
      io[boostField("input", "ACTION_STATE")] = 20;
    });
    assert.equal(status20, INVALID_ARGUMENT,
      "action 20 is outside the proven 0..19 domain");
  });

  await test("action state > 16 is rejected by the step transport", () => {
    baseScenario();
    writeConfig("RESERVED_CONFIG_0", 19);
    assert.equal(u32(ex.rekart_phys_step_load_io()), INVALID_ARGUMENT,
      "reserved action slot domain");
  });

  await test("determinism: the same MZ sequence produces identical wires", () => {
    function sequence() {
      baseScenario();
      stageSurface({
        surfaceCode: SURFACE_CODE_MZ,
        normal: [0, 0, 1],
        kind: SURFACE_EVENT_MZ,
        v: [0, 0, 0, 1],
      });
      const wires = [wireOf(frame(4)), wireOf(frame(4))];
      clearExtras();
      wires.push(wireOf(frame(2)));
      return wires;
    }
    const first = sequence();
    const second = sequence();
    for (let i = 0; i < first.length; i++) {
      assert.deepEqual(first[i], second[i], `wire ${i}`);
    }
  });

  console.log(
    `PASS action-state suite: ${passed} checks; ` +
    `surface MZ/JM/DJ -> 13..16, next-substep drive, RKST v3 action fields, ` +
    `reset/null/invalid/determinism`,
  );
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(failure.error.stack || failure.error.message);
    }
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("FAIL action-state suite:", error.stack || error.message);
  process.exitCode = 1;
});
