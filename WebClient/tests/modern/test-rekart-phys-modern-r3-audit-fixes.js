#!/usr/bin/env node
/*
 * Round 3 REKART_PHYS Core Physics Audit Fixes — Deterministic WASM Test Suite.
 *
 * Verifies every Round 3 item (R3-1 .. R3-12) and all 12 new WASM exports via
 * pure deterministic WASM execution with exact numeric / state / 0-ULP checks
 * and ZERO source-text regex checks.
 *
 * Run: node tests/modern/test-rekart-phys-modern-r3-audit-fixes.js
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const WEB_ROOT = path.resolve(__dirname, "..", "..");
const WASM_PATH = process.env.REKART_PHYS_MODERN_WASM_PATH
  ? path.resolve(process.env.REKART_PHYS_MODERN_WASM_PATH)
  : path.join(WEB_ROOT, "rekart_phys", "build", "rekart_phys.wasm");

const stepSchema = require("../../public/engine/rekart-phys-step.js");
const inputSchema = require("../../public/engine/rekart-phys-input.js");
const trackCodec = require("../../public/engine/rekart-phys-track.js");
const railBlob = require("../../public/engine/rekart-phys-rail-blob.js");

const OK = 0;
const INVALID_ARGUMENT = 1;

const u32 = (v) => v >>> 0;
const f32 = (v) => Math.fround(v);

function close(actual, expected, tol, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label}: got ${actual}, expected ${expected} (tol ${tol})`,
  );
}

function f32Bits(v) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = v;
  return new Uint32Array(buf)[0];
}

function assertExactF32(actual, expected, label) {
  assert.equal(
    f32Bits(actual),
    f32Bits(expected),
    `${label}: 0-ULP mismatch got ${actual} (0x${f32Bits(actual).toString(16)}) vs expected ${expected} (0x${f32Bits(expected).toString(16)})`,
  );
}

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

const GRANT = stepSchema.REKART_PHYS_STEP_GRANT_KIND;
const GSTATE = stepSchema.REKART_PHYS_STEP_GRANT_STATE_INDEX;
const NITRO = stepSchema.REKART_PHYS_STEP_NITRO_INDEX;

function createStepHarness(ex) {
  function ioView() {
    return new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_io_ptr()),
      u32(ex.rekart_phys_step_io_floats()),
    );
  }
  function writeState(name, val) {
    ioView()[stepSchema.stepStateIoIndex(name)] = val;
  }
  function writeConfig(name, val) {
    ioView()[stepSchema.stepConfigIoIndex(name)] = val;
  }
  function writeFlag(name, val) {
    ioView()[stepSchema.stepFlagIoIndex(name)] = val;
  }
  function grantView() {
    return new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_grant_state_ptr()),
      u32(ex.rekart_phys_step_grant_state_floats()),
    );
  }
  function nitroView() {
    return new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_nitro_ptr()),
      u32(ex.rekart_phys_step_nitro_floats()),
    );
  }
  function playFxView() {
    return new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_play_fx_ptr()),
      u32(ex.rekart_phys_step_play_fx_floats()),
    );
  }
  function exceedView() {
    return new Float32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_exceed_ptr()),
      u32(ex.rekart_phys_step_exceed_floats()),
    );
  }

  function seedBase({
    skipReset = false,
    pos = [0, 0, 0],
    vel = [0, 20, 0],
    angvel = [0, 0, 0],
    // Right-handed REKART_PHYS basis facing +Y: col0=right=(-1,0,0), col1=-forward=(0,-1,0), col2=up=(0,0,1)
    quat = [0, 0, 0, 1],
    right = [-1, 0, 0],
    up = [0, 0, 1],
    forward = [0, 1, 0],
    driveAxis = null,
    contactAxis = null,
    timeMs = 0,
    driftState = 0,
    driftInputActive = 0,
    driftAirMark = 0,
    driftTransitionS = 0,
    mass = 100,
    weight = 980,
    forwardAccelForce = 2304,
    boostAccelFactor = 1.3,
    dualMulAccelFactor = 1.07,
    startForceSpeed = 3800,
    normalBoosterTimeMs = 2920,
    startBoosterTimeMs = 1500,
    grounded = 1,
    dynamicsDisabled = 0,
    softContactRear = 0,
    rearContact = 0,
    effectEvent = 0,
    driftEscapeForce = 4500,
    autoChargeLowSpeedKmh = 0,
    extraConfig = {},
    extraFlags = {},
    extraState = {},
    sceneFlags = 0,
  } = {}) {
    if (!skipReset) {
      assert.equal(u32(ex.rekart_phys_step_reset()), OK);
    }
    ioView().fill(0);
    writeState("POSITION_X", pos[0]);
    writeState("POSITION_Y", pos[1]);
    writeState("POSITION_Z", pos[2]);
    writeState("ORIENTATION_W", quat[0]);
    writeState("ORIENTATION_X", quat[1]);
    writeState("ORIENTATION_Y", quat[2]);
    writeState("ORIENTATION_Z", quat[3]);
    writeState("VELOCITY_X", vel[0]);
    writeState("VELOCITY_Y", vel[1]);
    writeState("VELOCITY_Z", vel[2]);
    writeState("ANGULAR_X", angvel[0]);
    writeState("ANGULAR_Y", angvel[1]);
    writeState("ANGULAR_Z", angvel[2]);
    writeState("RIGHT_X", right[0]);
    writeState("RIGHT_Y", right[1]);
    writeState("RIGHT_Z", right[2]);
    writeState("UP_X", up[0]);
    writeState("UP_Y", up[1]);
    writeState("UP_Z", up[2]);
    writeState("FORWARD_X", forward[0]);
    writeState("FORWARD_Y", forward[1]);
    writeState("FORWARD_Z", forward[2]);
    writeState("TIME_MS", timeMs);
    writeState("DRIFT_STATE", driftState);
    writeState("DRIFT_INPUT_ACTIVE", driftInputActive);
    writeState("DRIFT_AIR_MARK", driftAirMark);
    writeState("DRIFT_TRANSITION_S", driftTransitionS);
    for (const [k, v] of Object.entries(extraState)) {
      writeState(k, v);
    }

    const da = driveAxis || forward;
    const ca = contactAxis || up;
    writeConfig("MASS", mass);
    writeConfig("WEIGHT", weight);
    writeConfig("FORWARD_ACCEL_FORCE", forwardAccelForce);
    writeConfig("BACKWARD_ACCEL_FORCE", 1800);
    writeConfig("GRIP_BRAKE_FORCE", 2000);
    writeConfig("SLIP_BRAKE_FORCE", 1400);
    writeConfig("ACCELERATOR_SCALE", 1);
    writeConfig("DRIFT_ESCAPE_FORCE", driftEscapeForce);
    writeConfig("DRIFT_BOOST_MUL", 1.4);
    writeConfig("DRAFT_MUL", 1.1);
    writeConfig("AIR_FRICTION", 0);
    writeConfig("DRAG_FACTOR", 0.65);
    writeConfig("DRAG_SCALE", 1);
    writeConfig("DF_MULTIPLIER", 1);
    writeConfig("DRIVE_AXIS_X", da[0]);
    writeConfig("DRIVE_AXIS_Y", da[1]);
    writeConfig("DRIVE_AXIS_Z", da[2]);
    writeConfig("CONTACT_AXIS_X", ca[0]);
    writeConfig("CONTACT_AXIS_Y", ca[1]);
    writeConfig("CONTACT_AXIS_Z", ca[2]);
    writeConfig("MAX_STEER_DEG", 18);
    writeConfig("STEER_CONSTRAINT", 22);
    writeConfig("STEER_EXPONENT_SCALE", 1);
    writeConfig("CORNER_DRAW_FACTOR", 0.002);
    writeConfig("DRIFT_TRIGGER_FACTOR", 0.2);
    writeConfig("DRIFT_TRIGGER_TIME_S", 0.2);
    writeConfig("DRIFT_SLIP_FACTOR", 0.2);
    writeConfig("GAUGE_CAP", 3860);
    writeConfig("FRONT_GRIP_FACTOR", 5);
    writeConfig("REAR_GRIP_FACTOR", 5);
    writeConfig("RESERVED_CONFIG_2", startForceSpeed);
    writeConfig("RESERVED_CONFIG_4", boostAccelFactor);
    writeConfig("RESERVED_CONFIG_6", dualMulAccelFactor);
    writeConfig("RESERVED_CONFIG_9", startBoosterTimeMs);
    writeConfig("RESERVED_CONFIG_10", normalBoosterTimeMs);
    writeConfig("AUTO_CHARGE_LOW_SPEED_KMH", autoChargeLowSpeedKmh);
    writeConfig("BODY_TO_WORLD_00", right[0]);
    writeConfig("BODY_TO_WORLD_01", -forward[0]);
    writeConfig("BODY_TO_WORLD_02", up[0]);
    writeConfig("BODY_TO_WORLD_10", right[1]);
    writeConfig("BODY_TO_WORLD_11", -forward[1]);
    writeConfig("BODY_TO_WORLD_12", up[1]);
    writeConfig("BODY_TO_WORLD_20", right[2]);
    writeConfig("BODY_TO_WORLD_21", -forward[2]);
    writeConfig("BODY_TO_WORLD_22", up[2]);
    for (const [k, v] of Object.entries(extraConfig)) {
      writeConfig(k, v);
    }

    writeFlag("GROUNDED", grounded);
    writeFlag("DYNAMICS_DISABLED", dynamicsDisabled);
    writeFlag("SOFT_CONTACT_REAR", softContactRear);
    writeFlag("REAR_CONTACT", rearContact);
    writeFlag("EFFECT_EVENT", effectEvent);
    for (const [k, v] of Object.entries(extraFlags)) {
      writeFlag(k, v);
    }
    if (sceneFlags !== 0) {
      ioView()[stepSchema.stepSceneIoIndex("ACTIVE")] = 1;
      ioView()[stepSchema.stepSceneIoIndex("FLAGS")] = sceneFlags;
      ioView()[stepSchema.stepSceneIoIndex("GROUND_COLLISION_SCALE_X")] = 0.6;
      ioView()[stepSchema.stepSceneIoIndex("GROUND_COLLISION_SCALE_Y")] = 1.0;
      ioView()[stepSchema.stepSceneIoIndex("GROUND_WHEEL_OFFSET_SCALE")] = -1.0;
    }
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
  }

  function stepFrame(dtMs, {
    throttle = 1,
    reverse = 0,
    steer = 0,
    drift = 0,
    boost = 0,
    useScene = false,
  } = {}) {
    assert.equal(u32(ex.rekart_phys_input_begin_frame(dtMs, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(THROTTLE, throttle ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(REVERSE, reverse ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_number(STEER, steer)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(DRIFT, drift ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(BOOST, boost ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_commit_frame()), OK);
    assert.equal(
      u32(ex.rekart_phys_step_frame(
        useScene ? u32(ex.rekart_phys_step_scene_ptr()) : 0,
        u32(ex.rekart_phys_input_active_frame_ptr()),
        dtMs,
        u32(ex.rekart_phys_step_state_ptr()),
        u32(ex.rekart_phys_step_config_ptr()),
        0,
        0,
        0,
        u32(ex.rekart_phys_step_snapshot_ptr()),
      )),
      OK,
    );
    assert.equal(
      u32(ex.rekart_phys_step_encode(
        u32(ex.rekart_phys_step_snapshot_ptr()),
        u32(ex.rekart_phys_step_wire_ptr()),
        u32(ex.rekart_phys_step_wire_bytes()),
      )),
      OK,
    );
    const wire = new Uint8Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_wire_ptr()),
      u32(ex.rekart_phys_step_wire_bytes()),
    ).slice();
    return {
      wire,
      snap: stepSchema.decodeStepSnapshot(wire),
    };
  }

  return {
    ioView,
    writeState,
    writeConfig,
    writeFlag,
    grantView,
    nitroView,
    playFxView,
    exceedView,
    seedBase,
    stepFrame,
  };
}

function mpViews(ex) {
  const ptr = u32(ex.rekart_phys_mp_scratch_ptr());
  const cap = u32(ex.rekart_phys_mp_scratch_capacity());
  return {
    u32: new Uint32Array(ex.memory.buffer, ptr, cap),
    i32: new Int32Array(ex.memory.buffer, ptr, cap),
    f32: new Float32Array(ex.memory.buffer, ptr, cap),
  };
}

function smViews(ex) {
  const ptr = u32(ex.rekart_phys_speed_modes_scratch_ptr());
  const cap = u32(ex.rekart_phys_speed_modes_scratch_capacity());
  return {
    u32: new Uint32Array(ex.memory.buffer, ptr, cap),
    f32: new Float32Array(ex.memory.buffer, ptr, cap),
  };
}

function ctOutView(ex) {
  const ptr = u32(ex.rekart_phys_course_timer_output_ptr());
  const words = u32(ex.rekart_phys_course_timer_output_words());
  return new Uint32Array(ex.memory.buffer, ptr, words);
}

function ctCfgView(ex) {
  const ptr = u32(ex.rekart_phys_course_timer_config_ptr());
  const words = u32(ex.rekart_phys_course_timer_config_words());
  return new Uint32Array(ex.memory.buffer, ptr, words);
}

function rotZMat(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

function rotXMat(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}

function rotYMat(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}

function mulMat3(a, b) {
  const out = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] =
        a[r * 3 + 0] * b[0 * 3 + c] +
        a[r * 3 + 1] * b[1 * 3 + c] +
        a[r * 3 + 2] * b[2 * 3 + c];
    }
  }
  return out;
}

async function main() {
  const wasmBytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;
  const h = createStepHarness(ex);

  let passed = 0;
  function check(name, fn) {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  }

  /* ---- Export presence check (all 13 new R3 exports) ---- */
  check("R3-0: all 13 new Round 3 WASM exports exist and are callable", () => {
    for (const name of [
      "rekart_phys_step_set_steer_keys",
      "rekart_phys_mp_net_predict_slot_scratch",
      "rekart_phys_stage_reset_flags_for_mode",
      "rekart_phys_stage_immediate_reset_check_scratch",
      "rekart_phys_team_speed_fire_slot0_ex_scratch",
      "rekart_phys_auto_reset_substep_ex_scratch",
      "rekart_phys_wrong_way_reset_wasm",
      "rekart_phys_wrong_way_step_scratch",
      "rekart_phys_course_raceover_reset_wasm",
      "rekart_phys_course_raceover_arm_wasm",
      "rekart_phys_course_raceover_type3_wasm",
      "rekart_phys_course_raceover_type4_wasm",
      "rekart_phys_course_raceover_step_scratch",
      "rekart_phys_course_in_start_window",
      "rekart_phys_step_wrong_way_reset",
    ]) {
      assert.equal(typeof ex[name], "function", `missing WASM export ${name}`);
    }
  });

  /* ---- R3-1 (A-1): dynamics_disabled guard ---- */
  check("R3-1 (A-1): dynamics_disabled skips drift/tire while preserving air-landing clear", () => {
    // Control: dynamics_disabled=0 turning hard at 25 m/s generates yaw & lateral tire force
    h.seedBase({
      vel: [8, 25, 0],
      grounded: 1,
      driftAirMark: 1,
      dynamicsDisabled: 0,
    });
    const enabled = h.stepFrame(16, { throttle: 1, steer: 1, drift: 0 });
    assert.ok(
      Math.abs(enabled.snap.kart.angularVelocity[2]) > 0.05,
      `control yaw should be non-zero (got ${enabled.snap.kart.angularVelocity[2]})`,
    );
    assert.equal(enabled.snap.drift.airMark, false, "control clears air_mark on grounded step");

    // Guarded: dynamics_disabled=1 skips steer/tire yaw & lateral force
    // while STILL running air-landing clear (outside guard)
    h.seedBase({
      vel: [8, 25, 0],
      grounded: 1,
      driftAirMark: 1,
      dynamicsDisabled: 1,
    });
    const disabled = h.stepFrame(16, { throttle: 1, steer: 1, drift: 0 });
    assertExactF32(disabled.snap.kart.angularVelocity[2], 0.0,
      "dynamics_disabled=1 produces exact 0 tire/steer yaw");
    assert.equal(disabled.snap.drift.airMark, false,
      "air-landing clear runs OUTSIDE dynamics_disabled guard");
    assert.ok(Number.isFinite(disabled.snap.kart.velocity[0]) &&
      Number.isFinite(disabled.snap.kart.velocity[1]),
      "velocity remains finite downstream");

    // Pure lateral slip with steer=0: dynamics_disabled=0 damps vx strongly via tire lateral grip,
    // while dynamics_disabled=1 skips tire grip so |vx| stays much closer to 8 m/s (drag only).
    h.seedBase({ vel: [8, 25, 0], grounded: 1, dynamicsDisabled: 0 });
    const slipEnabled = h.stepFrame(16, { throttle: 1, steer: 0, drift: 0 });
    h.seedBase({ vel: [8, 25, 0], grounded: 1, dynamicsDisabled: 1 });
    const slipDisabled = h.stepFrame(16, { throttle: 1, steer: 0, drift: 0 });
    assert.ok(
      Math.abs(slipDisabled.snap.kart.velocity[0]) > Math.abs(slipEnabled.snap.kart.velocity[0]) + 0.1,
      `tire lateral grip skipped (disabled vx=${slipDisabled.snap.kart.velocity[0]} vs enabled vx=${slipEnabled.snap.kart.velocity[0]})`,
    );
  });

  /* ---- R3-2 (A-2): discrete Left/Right key state & edge semantics ---- */
  check("R3-2 (A-2): discrete steer keys preserve drift/steer-boost across overlapping counter-steer", () => {
    // 1) Overlapping Left -> Left+Right while Shift held (native polarity: Left=+1, Right=-1):
    //    Left DOWN triggers steer-down(1); pressing Right while Left stays held triggers steer-down(1)
    //    WITHOUT firing release(0), AND effective steer flips +1 -> -1!
    h.seedBase({ vel: [0, 30, 0], grounded: 1 });
    ex.rekart_phys_step_set_steer_keys(1, 1, 0); // Left DOWN (+1)
    const f1 = h.stepFrame(10, { throttle: 1, steer: 0, drift: 1 });
    assert.equal(f1.snap.drift.inputActive, true, "Left DOWN + Shift activates drift inputActive");
    const yawLeft = f1.snap.kart.angularVelocity[2];
    assert.ok(yawLeft > 0.01 || yawLeft < -0.01, "Left discrete steer turns kart");

    // Press Right while Left is STILL held (overlapping counter-steer)
    ex.rekart_phys_step_set_steer_keys(1, 1, 1); // Both held: Right newly pressed -> -1
    const f2 = h.stepFrame(10, { throttle: 1, steer: 0, drift: 1 });
    assert.equal(f2.snap.drift.inputActive, true,
      "overlapping Left->Left+Right MUST NOT fire release(0) (drift inputActive stays true)");
    // Effective steer flipped sign -> angular velocity moves opposite to yawLeft
    assert.ok(
      Math.sign(f2.snap.kart.angularVelocity[2] - yawLeft) === -Math.sign(yawLeft),
      `overlapping counter-steer flips effective steer direction (${yawLeft} -> ${f2.snap.kart.angularVelocity[2]})`,
    );

    // Release Left while Right stays held -> UP edge fires release(0) ONLY
    ex.rekart_phys_step_set_steer_keys(1, 0, 1);
    const f3 = h.stepFrame(2, { throttle: 1, steer: 0, drift: 1 });
    assert.equal(f3.snap.drift.inputActive, false,
      "Left UP edge fires release(0) and clears drift inputActive");

    // 2) Simultaneous fresh Left+Right from neutral picks -1 (native Right processed after Left)
    h.seedBase({ vel: [0, 30, 0], grounded: 1 });
    ex.rekart_phys_step_set_steer_keys(1, 1, 1);
    const simBoth = h.stepFrame(10, { throttle: 1, steer: 0, drift: 0 });
    h.seedBase({ vel: [0, 30, 0], grounded: 1 });
    ex.rekart_phys_step_set_steer_keys(1, 0, 1);
    const onlyRight = h.stepFrame(10, { throttle: 1, steer: 0, drift: 0 });
    assert.equal(
      Buffer.compare(Buffer.from(simBoth.wire), Buffer.from(onlyRight.wire)),
      0,
      "simultaneous fresh Left+Right matches pure Right (-1) to 0 ULP",
    );

    // 3) rekart_phys_step_reset clears steer keys (active=0) -> scalar input->steer fallback 0-ULP identical
    h.seedBase({ vel: [0, 30, 0], grounded: 1 });
    ex.rekart_phys_step_set_steer_keys(1, 1, 0);
    h.seedBase({ vel: [0, 30, 0], grounded: 1 }); // calls rekart_phys_step_reset
    const afterReset = h.stepFrame(10, { throttle: 1, steer: -1, drift: 0 });
    assert.equal(
      Buffer.compare(Buffer.from(afterReset.wire), Buffer.from(onlyRight.wire)),
      0,
      "reset clears discrete steer keys back to native scalar steer (-1) to 0 ULP",
    );
  });

  /* ---- R3-3 (A-3): same-substep exit timer decrement after 1->5 or ->6 ---- */
  check("R3-3 (A-3): same-substep exit timer decrements on 1->5 and effect_event->6", () => {
    // Case A: caller effect_event transitions 1 -> 6 (sets transition_s = 0.1f)
    // and SAME-SUBSTEP transition tick immediately decrements transition_s: 0.1 - 0.002 = 0.098f!
    h.seedBase({
      vel: [0, 20, 0],
      grounded: 1,
      driftState: 1,
      effectEvent: 1,
    });
    const s1to6 = h.stepFrame(2, { throttle: 1, steer: 0, drift: 0 });
    assert.equal(s1to6.snap.drift.state, 6, "effect_event transitions 1 -> 6");
    assertExactF32(
      s1to6.snap.drift.transitionS,
      f32(f32(0.1) - f32(0.002)),
      "same-substep transition tick decrements transition_s (0.1 -> 0.098) on 1->6",
    );

    // Case B: grounded non-rail floor quad in drift state 1 with air_timer_s = 0.0:
    // call 31 fails rail attach -> transitions 1 -> 5 (transition_s = 1.0f),
    // and SAME-SUBSTEP transition tick immediately decrements transition_s: 1.0 - 0.002 = 0.998f!
    const raw = Buffer.alloc(44 + 204 + 4 * 20 + 6 * 4);
    raw.write("KTRK", 0, "ascii");
    raw.writeUInt32LE(2, 4);
    raw.writeUInt32LE(1, 8);
    raw.writeUInt32LE(4, 12);
    raw.writeUInt32LE(2, 16);
    raw.writeFloatLE(170, 20); raw.writeFloatLE(170, 24); raw.writeFloatLE(0, 28);
    raw.writeFloatLE(230, 32); raw.writeFloatLE(230, 36); raw.writeFloatLE(0, 40);
    let off = 44;
    raw.write("r3_floor", off, 48, "ascii");
    raw.write("r3_tex", off + 96, 96, "ascii");
    raw.writeUInt32LE(1, off + 192);
    raw.writeUInt32LE(4, off + 196);
    raw.writeUInt32LE(6, off + 200);
    off += 204;
    for (const [x, y, z, u, v] of [
      [170, 170, 0, 0, 0], [230, 170, 0, 1, 0], [230, 230, 0, 1, 1], [170, 230, 0, 0, 1],
    ]) {
      raw.writeFloatLE(x, off); raw.writeFloatLE(y, off + 4); raw.writeFloatLE(z, off + 8);
      raw.writeFloatLE(u, off + 12); raw.writeFloatLE(v, off + 16);
      off += 20;
    }
    for (const idx of [0, 1, 2, 0, 2, 3]) {
      raw.writeUInt32LE(idx, off);
      off += 4;
    }
    const deflated = zlib.deflateRawSync(raw);
    const ktkz = Buffer.alloc(8 + deflated.length);
    ktkz.write("KTKZ", 0, "ascii");
    ktkz.writeUInt32LE(raw.length, 4);
    deflated.copy(ktkz, 8);
    const sidecar = trackCodec.buildTrackSidecar({
      trackId: "r3_floor",
      entry: {
        id: "r3_floor",
        ktkz: "tracks/r3_floor.ktkz",
        textures: null,
        archive: null,
        meshCount: 1,
        vertexCount: 4,
        triangleCount: 2,
        collidableMeshCount: 1,
        bounds: { min: [170, 170, 0], max: [230, 230, 0] },
        cMin: [200, 200, 0],
        cMax: [200, 200, 0],
        cGroundZ: 0,
        mirrorX: false,
      },
      properties: null,
      meshProperties: [],
      railBlob: null,
      playable: true,
      isDefault: true,
    }).bytes;

    ex.rekart_phys_track_unload();
    const kPtr = u32(ex.rekart_phys_track_ktkz_staging_ptr());
    new Uint8Array(ex.memory.buffer, kPtr, ktkz.length).set(ktkz);
    assert.equal(u32(ex.rekart_phys_track_load_ktkz(kPtr, ktkz.length)), OK);
    const sPtr = u32(ex.rekart_phys_track_sidecar_staging_ptr());
    new Uint8Array(ex.memory.buffer, sPtr, sidecar.length).set(sidecar);
    assert.equal(u32(ex.rekart_phys_track_attach_sidecar(sPtr, sidecar.length)), OK);
    assert.equal(u32(ex.rekart_phys_track_query_ready()), 1);

    h.seedBase({
      pos: [0, 0, 0.3],
      vel: [0, 20, 0],
      grounded: 1,
      driftState: 1,
      extraState: { DRIFT_AIR_TIMER_S: 0.0 },
      extraConfig: { WHEEL_CURVE_A: 2, WHEEL_CURVE_B: 0.5 },
    });
    const io = h.ioView();
    io[stepSchema.stepSceneIoIndex("ACTIVE")] = 1;
    io[stepSchema.stepSceneIoIndex("FLAGS")] = stepSchema.REKART_PHYS_STEP_SCENE_FLAG_GROUND;
    io[stepSchema.stepSceneIoIndex("GROUND_COLLISION_SCALE_X")] = 0.6;
    io[stepSchema.stepSceneIoIndex("GROUND_COLLISION_SCALE_Y")] = 1.0;
    io[stepSchema.stepSceneIoIndex("GROUND_WHEEL_OFFSET_SCALE")] = -1;
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);

    const qPtr = u32(ex.rekart_phys_step_query_ptr());
    const qLen = u32(ex.rekart_phys_step_query_words());
    const qU32 = new Uint32Array(ex.memory.buffer, qPtr, qLen);
    const qF32 = new Float32Array(ex.memory.buffer, qPtr, qLen);
    qU32.fill(0);
    qU32[stepSchema.stepQueryIoIndex("QUERY_MAGIC")] = stepSchema.REKART_PHYS_STEP_QUERY_MAGIC;
    qU32[stepSchema.stepQueryIoIndex("QUERY_FLAGS")] =
      stepSchema.REKART_PHYS_STEP_QUERY_FLAG_ENABLED | stepSchema.REKART_PHYS_STEP_QUERY_FLAG_SOURCE_TRACK;
    qU32[stepSchema.stepQueryIoIndex("QUERY_SCENE_GENERATION")] = u32(ex.rekart_phys_track_scene_generation());
    qF32[stepSchema.stepQueryIoIndex("QUERY_COLLISION_SCALE_X")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_COLLISION_SCALE_Y")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_0")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_1")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_2")] = 0.7;
    assert.equal(u32(ex.rekart_phys_step_load_query()), OK);

    assert.equal(u32(ex.rekart_phys_input_begin_frame(2, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(THROTTLE, 1)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(REVERSE, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_number(STEER, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(DRIFT, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_commit_frame()), OK);
    assert.equal(
      u32(ex.rekart_phys_step_frame_query(
        u32(ex.rekart_phys_step_scene_ptr()),
        u32(ex.rekart_phys_input_active_frame_ptr()),
        2,
        u32(ex.rekart_phys_step_state_ptr()),
        u32(ex.rekart_phys_step_config_ptr()),
        u32(ex.rekart_phys_step_query_ptr()),
        0,
        u32(ex.rekart_phys_step_snapshot_ptr()),
      )),
      OK,
    );
    assert.equal(
      u32(ex.rekart_phys_step_encode(
        u32(ex.rekart_phys_step_snapshot_ptr()),
        u32(ex.rekart_phys_step_wire_ptr()),
        u32(ex.rekart_phys_step_wire_bytes()),
      )),
      OK,
    );
    const wire = new Uint8Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_wire_ptr()),
      u32(ex.rekart_phys_step_wire_bytes()),
    ).slice();
    const s1to5 = stepSchema.decodeStepSnapshot(wire);
    assert.equal(s1to5.drift.state, 5, "failed rail attach on non-rail floor transitions 1 -> 5");
    assertExactF32(
      s1to5.drift.transitionS,
      f32(f32(1.0) - f32(0.002)),
      "same-substep transition tick decrements transition_s (1.0 -> 0.998) on 1->5",
    );
    ex.rekart_phys_track_unload();
  });

  /* ---- R3-4 (A-4, A-5, A-7): scene-free FLAG_GROUND basis refresh, unified softRear, weight default ---- */
  check("R3-4 (A-4/A-5/A-7): FLAG_GROUND fallback axes refresh & caller-owned preservation, rear_contact softRear unification, mass*9.8 weight", () => {
    // A-4: Scene-free multi-substep frame (dt=20ms = 10 substeps, angvel_z=15 rad/s)
    // with FLAG_GROUND active and no track loaded (FALLBACK_NOT_READY):
    // 1) grounded=0 + softContactRear=1 (HW drive while !grounded): drive_axis refreshes to live state->forward!
    ex.rekart_phys_track_unload();
    h.seedBase({
      vel: [0, 20, 0],
      angvel: [0, 0, 15],
      grounded: 0,
      softContactRear: 1,
      sceneFlags: stepSchema.REKART_PHYS_STEP_SCENE_FLAG_GROUND,
    });
    const hw20 = h.stepFrame(20, { throttle: 1, steer: 0, drift: 0, useScene: true });
    assert.ok(
      Math.abs(hw20.snap.kart.velocity[0]) > 0.01,
      `A-4 grounded=0 + softRear spinning kart curves velocity into X across substeps (vx=${hw20.snap.kart.velocity[0]})`,
    );

    // 2) grounded=1 flat: spinning kart curves velocity into X across substeps 1..9
    h.seedBase({
      vel: [0, 20, 0],
      angvel: [0, 0, 15],
      grounded: 1,
      sceneFlags: stepSchema.REKART_PHYS_STEP_SCENE_FLAG_GROUND,
    });
    const gndFlat20 = h.stepFrame(20, { throttle: 1, steer: 0, drift: 0, useScene: true });
    assert.ok(
      Math.abs(gndFlat20.snap.kart.velocity[0]) > 0.01,
      `A-4 grounded=1 spinning kart curves velocity into X across substeps (vx=${gndFlat20.snap.kart.velocity[0]})`,
    );

    // 3) Grounded tilted normal projection: contact_axis tilted in X-Z -> rotated forward projected onto slope
    const nx = Math.sin(0.2);
    const nz = Math.cos(0.2);
    h.seedBase({
      vel: [0, 20, 0],
      angvel: [0, 0, 15],
      grounded: 1,
      contactAxis: [nx, 0, nz],
      sceneFlags: stepSchema.REKART_PHYS_STEP_SCENE_FLAG_GROUND,
    });
    const gndTilted20 = h.stepFrame(20, { throttle: 1, steer: 0, drift: 0, useScene: true });
    assert.ok(
      Math.abs(gndTilted20.snap.kart.velocity[2]) > 0.01,
      `A-4 grounded tilted contact_axis projects rotated drive_axis onto slope (vz=${gndTilted20.snap.kart.velocity[2]})`,
    );

    // 4) Caller-owned contract: with grounded=1 and zero tire grip (isolating
    //    drive_axis from lateral tire force), FLAG_GROUND=0
    //    preserves caller-owned drive_axis=[0,1,0] across substeps (vx === 0.0),
    //    whereas FLAG_GROUND=1 refreshes drive_axis to rotated state->forward (|vx| > 0.01).
    const zeroTire = {
      FRONT_GRIP_FACTOR: 0,
      REAR_GRIP_FACTOR: 0,
      CORNER_DRAW_FACTOR: 0,
      DRIFT_SLIP_FACTOR: 0,
    };
    h.seedBase({
      vel: [0, 0, 0],
      angvel: [0, 0, 15],
      grounded: 1,
      softContactRear: 0,
      extraConfig: zeroTire,
      sceneFlags: 0,
    });
    const callerOwned20 = h.stepFrame(20, { throttle: 1, steer: 0, drift: 0, useScene: false });
    assertExactF32(
      callerOwned20.snap.kart.velocity[0],
      0.0,
      "caller-owned mode (FLAG_GROUND=0) preserves caller drive_axis across substeps",
    );
    h.seedBase({
      vel: [0, 0, 0],
      angvel: [0, 0, 15],
      grounded: 1,
      softContactRear: 0,
      extraConfig: zeroTire,
      sceneFlags: stepSchema.REKART_PHYS_STEP_SCENE_FLAG_GROUND,
    });
    const groundRefresh20 = h.stepFrame(20, { throttle: 1, steer: 0, drift: 0, useScene: true });
    assert.ok(
      Math.abs(groundRefresh20.snap.kart.velocity[0]) > 0.01,
      `FLAG_GROUND=1 refreshes drive_axis across substeps (vx=${groundRefresh20.snap.kart.velocity[0]})`,
    );

    // A-5: rear_contact=1 with soft_contact_rear=0 matches soft_contact_rear=1 with rear_contact=0 to 0 ULP
    h.seedBase({
      vel: [0, 15, -2],
      grounded: 0,
      softContactRear: 0,
      rearContact: 1,
    });
    const rearOnly = h.stepFrame(4, { throttle: 1, steer: 0, drift: 0 });
    h.seedBase({
      vel: [0, 15, -2],
      grounded: 0,
      softContactRear: 1,
      rearContact: 0,
    });
    const softOnly = h.stepFrame(4, { throttle: 1, steer: 0, drift: 0 });
    assert.equal(
      Buffer.compare(Buffer.from(rearOnly.wire), Buffer.from(softOnly.wire)),
      0,
      "A-5: rear_contact=1 matches soft_contact_rear=1 to 0 ULP across all softRear sites",
    );

    // A-7: weight=0 in step_build_tire_config uses mass * 9.8f (0-ULP match with explicit weight=mass*9.8)
    h.seedBase({
      vel: [5, 20, 0],
      mass: 120,
      weight: 0,
      grounded: 1,
    });
    const wZero = h.stepFrame(6, { throttle: 1, steer: 0.5, drift: 0 });
    h.seedBase({
      vel: [5, 20, 0],
      mass: 120,
      weight: f32(120 * 9.8),
      grounded: 1,
    });
    const wExplicit = h.stepFrame(6, { throttle: 1, steer: 0.5, drift: 0 });
    assert.equal(
      Buffer.compare(Buffer.from(wZero.wire), Buffer.from(wExplicit.wire)),
      0,
      "A-7: weight=0 computes mass*9.8f identically to explicit weight (0 ULP)",
    );
  });

  /* ---- R3-5 (B-2): Manual Dual Booster (dual_auto == 0) ---- */
  check("R3-5 (B-2): manual dual booster arms state 6 without spending nitro, fires state 10 at max_ms, misses past max_ms+50", () => {
    // NormalBoosterTime = 2000 ms; dual_min_pct = 20 (400 ms), dual_max_pct = 30 (600 ms),
    // low_speed_kmh = 50 km/h, dual_auto = 0.
    h.seedBase({
      vel: [0, 30, 0], // 108 km/h >= 50 km/h
      normalBoosterTimeMs: 2000,
    });
    assert.equal(
      u32(ex.rekart_phys_step_set_boost_features_ex(0, 1, 20, 30, 50, 1, 0)),
      OK,
    );
    assert.equal(u32(ex.rekart_phys_step_grant_apply(GRANT.ITEM_NORMAL, 2000, 1, 0)), OK);
    assert.equal(u32(ex.rekart_phys_step_nitro_seed_gauge(3860)), OK);
    assert.equal(u32(ex.rekart_phys_step_grant_gauge_item()), 1);
    assert.equal(u32(ex.rekart_phys_step_gauge_items()), 1);

    // Advance 450 ms -> elapsed=450 in [400, 650], dual_state enters 1 (NOT auto-upgraded!)
    for (let i = 0; i < 9; i++) {
      const r = h.stepFrame(50, { throttle: 1, boost: 0 });
      assert.equal(r.snap.boost.actionState, 3, "manual dual does not auto-fire before boost press");
    }
    assert.equal(h.playFxView()[7], 0, "dual FX inactive before manual trigger");

    // Press Boost (rising edge) at elapsed=450 ms -> arms dual_state=6 WITHOUT spending nitro item!
    const armRes = h.stepFrame(10, { throttle: 1, boost: 1 });
    assert.equal(armRes.snap.boost.actionState, 3, "armed state 6 waits for dual_max_ms (600 ms)");
    assert.equal(h.playFxView()[7], 0, "dual FX waits until dual_max_ms");
    assert.equal(u32(ex.rekart_phys_step_gauge_items()), 1, "manual dual arm does NOT spend nitro item");
    assert.equal(h.nitroView()[NITRO.WINDOW_SKIPPED], 1, "nitro spend skipped while arming manual dual");
    assert.equal(h.nitroView()[NITRO.GRANTED_COUNT], 0);

    // Advance 140 ms (total elapsed = 600 ms == dual_max_ms) -> post-Update dual-check fires DUAL_REMAINING (state 10)
    for (let i = 0; i < 14; i++) {
      h.stepFrame(10, { throttle: 1, boost: 0 });
    }
    assert.equal(h.grantView()[GSTATE.STATE], 10, "manual dual fires action_state 10 at dual_max_ms");
    assert.equal(h.playFxView()[7], 1, "dual FX active once state 10 fires");
    const fired = h.stepFrame(10, { throttle: 1, boost: 0 });
    assert.equal(fired.snap.boost.actionState, 10, "next frame substep sees action_state 10");
    close(fired.snap.boost.driveFactor, 1.3 * 1.07, 1e-5, "dual multiplier applied");
    assert.equal(u32(ex.rekart_phys_step_gauge_items()), 1, "nitro item still unspent");

    // Window miss case WITH transform active (useTransform=1, transformTimeMs=100, untransformTimeMs=100):
    // missed window latches to state 3 (NOT 5), dropping transform 4/5 -> 6!
    h.seedBase({ vel: [0, 30, 0], normalBoosterTimeMs: 2000 });
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 20, 30, 50, 1, 0)), OK);
    assert.equal(u32(ex.rekart_phys_step_set_transform_time_ms(100)), OK);
    assert.equal(u32(ex.rekart_phys_step_set_untransform_time_ms(100)), OK);
    assert.equal(u32(ex.rekart_phys_step_grant_apply(GRANT.ITEM_NORMAL, 2000, 1, 0)), OK);
    let sawDualTransform4 = false;
    for (let i = 0; i < 11; i++) {
      h.stepFrame(50, { throttle: 1, boost: 0 }); // 550 ms -> inside [400, 650], dual_state=1 -> transform enters 4/5
      const ts = u32(ex.rekart_phys_step_transform_state());
      if (ts === 4 || ts === 5) sawDualTransform4 = true;
    }
    assert.equal(sawDualTransform4, true, "R3-5: manual dual window opens transform state 4/5");
    // Pass max_ms + 50 (650 ms -> 700 ms): stage step update runs AFTER
    // kart step update, latching missed window to dual_state=3 (NOT 5)
    // at 700 ms; the next frame's kart step update (710 ms) drops transform 4/5 -> 6!
    for (let i = 0; i < 3; i++) {
      h.stepFrame(50, { throttle: 1, boost: 0 }); // 700 ms > 650 ms
    }
    const latePress = h.stepFrame(10, { throttle: 1, boost: 1 });
    assert.equal(latePress.snap.boost.actionState, 3, "late boost press past max_ms+50 does not fire dual");
    const tsAfterMiss = u32(ex.rekart_phys_step_transform_state());
    assert.ok(tsAfterMiss === 6 || tsAfterMiss === 2,
      `R3-5 HIGH-1: missed manual dual window drops transform out of 4/5 into 6/2 (got ${tsAfterMiss})`);
    assert.equal(h.playFxView()[7], 0, "dual FX stays 0 after window miss");
    assert.equal(h.grantView()[GSTATE.STATE], 3, "never upgraded to dual after window miss");

    // Low-speed disarm case: arm dual_state=6 at 460 ms (speed=104.4 km/h >= 100),
    // then dip speed < 100 km/h before max_ms -> disarms 6 -> 0 and drops transform 4/5 -> 6; recovering
    // speed >= 100 km/h inside [600, 650] ms does NOT fire DUAL_REMAINING without a fresh boost press!
    h.seedBase({
      vel: [0, 29, 0], // 104.4 km/h >= 100 km/h
      normalBoosterTimeMs: 2000,
      extraConfig: { DRAG_FACTOR: 0, GRIP_BRAKE_FORCE: 15000, FORWARD_ACCEL_FORCE: 4000 },
    });
    assert.equal(u32(ex.rekart_phys_step_set_boost_features_ex(1, 1, 20, 30, 100, 1, 0)), OK);
    assert.equal(u32(ex.rekart_phys_step_set_transform_time_ms(100)), OK);
    assert.equal(u32(ex.rekart_phys_step_set_untransform_time_ms(100)), OK);
    assert.equal(u32(ex.rekart_phys_step_grant_apply(GRANT.ITEM_NORMAL, 2000, 1, 0)), OK);
    for (let i = 0; i < 9; i++) h.stepFrame(50, { throttle: 0, boost: 0 }); // 450 ms -> dual_state=1
    h.stepFrame(10, { throttle: 0, boost: 1 }); // 460 ms -> arm dual_state=6
    // Brake 20 ms -> speed drops to ~93.6 km/h < 100 km/h (stage step update disarms dual_state 6 -> 0);
    // next 20 ms coast frame runs kart step update which drops transform_state 4/5 -> 6.
    const br1 = h.stepFrame(20, { throttle: 0, reverse: 1, boost: 0 });
    const br2 = h.stepFrame(20, { throttle: 0, reverse: 0, boost: 0 });
    assert.ok(br1.snap.kart.speed * 3.6 < 100 && br2.snap.kart.speed * 3.6 < 100,
      `R3-5 HIGH-1: speed dipped below 100 km/h while armed (got ${(br1.snap.kart.speed * 3.6).toFixed(1)} km/h)`);
    const tsAfterDip = u32(ex.rekart_phys_step_transform_state());
    assert.ok(tsAfterDip === 6 || tsAfterDip === 2,
      `R3-5 HIGH-1: low-speed disarm drops transform out of 4/5 (got ${tsAfterDip})`);
    // Re-accelerate past 100 km/h through max_ms (600 ms) WITHOUT pressing boost again -> must NOT fire state 10!
    let recoveredInsideWindow = false;
    for (let i = 0; i < 7; i++) {
      const rec = h.stepFrame(20, { throttle: 1, reverse: 0, boost: 0 });
      const elapsedMs = 500 + (i + 1) * 20;
      if (elapsedMs >= 600 && elapsedMs <= 650 && rec.snap.kart.speed * 3.6 >= 100) {
        recoveredInsideWindow = true;
      }
    }
    assert.equal(recoveredInsideWindow, true,
      "R3-5 HIGH-1: speed recovered >= 100 km/h inside [600, 650] ms window");
    assert.equal(h.grantView()[GSTATE.STATE], 3,
      "R3-5 HIGH-1: disarmed manual dual must NOT fire state 10 after speed recovers without re-pressing boost");

    // rekart_phys_step_seed_transient accepts dual_state = 6 and rejects 7
    assert.equal(u32(ex.rekart_phys_step_seed_transient(0, 0, 0, 6, 3)), OK,
      "seed_transient accepts dual_state == 6");
    assert.equal(u32(ex.rekart_phys_step_seed_transient(0, 0, 0, 7, 3)), INVALID_ARGUMENT,
      "seed_transient rejects dual_state == 7");
  });

  /* ---- R3-6 (B-6): XUN Charger config persistence & frame timestamp alignment ---- */
  check("R3-6 (B-6): charger override persists across load_io, slotEquipped=0 clears slot_consume, frame-front consume aligns slot_expiry_ms", () => {
    h.seedBase({ vel: [0, 20, 0], normalBoosterTimeMs: 2000 });
    // Configure charger override (slotEquipped=1, use_count=1, use_time_ms=100ms, charger_scale=1.0)
    assert.equal(u32(ex.rekart_phys_step_set_charger_config(1, 1, 100, 1.0, 0.0, 1.0)), OK);

    // Reload flat IO with SLOT_EQUIPPED=0, ITEM_USE_COUNT=0, ITEM_USE_TIME=0 -> override MUST persist!
    h.seedBase({ skipReset: true, vel: [0, 20, 0], normalBoosterTimeMs: 2000 });
    assert.equal(u32(ex.rekart_phys_step_nitro_seed_gauge(3860)), OK);
    assert.equal(u32(ex.rekart_phys_step_grant_gauge_item()), 1);

    // Frame 1 (dt=16ms, time_ms becomes 16): boost edge consumes item -> slotActive=1, slot_expiry_ms = 16 + 100 = 116!
    const c1 = h.stepFrame(16, { throttle: 1, boost: 1 });
    assert.equal(c1.snap.boost.actionState, 3, "nitro granted on frame 1");
    const scWords = u32(ex.rekart_phys_step_slot_consume_floats());
    const sc = () => new Float32Array(ex.memory.buffer, u32(ex.rekart_phys_step_slot_consume_ptr()), scWords);
    assert.equal(sc()[0], 1, "charger override persisted across load_io -> slotActive == 1");
    assert.equal(sc()[7], 116, "frame-front consume aligned slot_expiry_ms = frame_now_ms(16) + cooldown(100) = 116");

    // Advance exactly to time_ms = 116 (dt=100ms): time_ms <= slot_expiry_ms -> slotActive STILL 1!
    h.stepFrame(100, { throttle: 1, boost: 0 });
    assert.equal(sc()[0], 1, "at time_ms == 116 (== slot_expiry_ms), charger stays active");

    // Advance 2 ms to time_ms = 118 (> 116): releases charger -> slotActive == 0!
    h.stepFrame(2, { throttle: 1, boost: 0 });
    assert.equal(sc()[0], 0, "at time_ms == 118 (> slot_expiry_ms), charger releases to slotActive == 0");

    // Direct C API set_charger_duration_scale(1.5) must also sync override.fc8_scale across load_io!
    assert.equal(u32(ex.rekart_phys_step_set_charger_duration_scale(1.5)), OK);
    h.seedBase({ skipReset: true, timeMs: 200, vel: [0, 20, 0], normalBoosterTimeMs: 2000 });
    assert.equal(u32(ex.rekart_phys_step_grant_apply(GRANT.CLEAR, -1, 1, 0)), OK);
    assert.equal(u32(ex.rekart_phys_step_nitro_seed_gauge(3860)), OK);
    assert.equal(u32(ex.rekart_phys_step_grant_gauge_item()), 1);
    h.stepFrame(10, { throttle: 1, boost: 1 }); // frame_now_ms = 210, cooldown = 100 * 1.5 = 150 -> slot_expiry_ms = 360
    assert.equal(sc()[0], 1, "re-activated charger slotActive == 1 after load_io with charger_scale=1.5");
    assert.equal(sc()[7], 360, "direct C set_charger_duration_scale(1.5) persisted across load_io (210 + 150 = 360)");

    // Disable with slotEquipped=0 -> immediately clears slotActive/slotExpiryMs/useCount
    assert.equal(u32(ex.rekart_phys_step_set_charger_config(0, 0, 0, 1.0, 0.0, 1.0)), OK);
    assert.equal(sc()[0], 0, "slotEquipped=0 clears slot_consume.slot_active");
    assert.equal(sc()[7], 0, "slotEquipped=0 clears slot_consume.slot_expiry_ms");
    assert.equal(sc()[2], 0, "slotEquipped=0 clears slot_consume.slot_use_count");
  });

  /* ---- R3-7 (B-7): AFTER_BOOSTER -> state 1 + after_boost = 1 ---- */
  check("R3-7 (B-7): AFTER_BOOSTER grants state 1 (1000ms) + after_boost=1 (skips start_force, uses 1.3x), clears on expiry/override", () => {
    h.seedBase({
      vel: [0, 20, 0],
      forwardAccelForce: 2000,
      boostAccelFactor: 1.3,
      startForceSpeed: 3800,
      startBoosterTimeMs: 1500,
    });
    assert.equal(u32(ex.rekart_phys_step_grant_apply(GRANT.AFTER_BOOSTER, -1, 1, 0)), OK);
    assert.equal(h.grantView()[GSTATE.STATE], 1, "AFTER_BOOSTER sets action state = 1");
    assert.equal(h.grantView()[GSTATE.GRANTED_DURATION_MS], 1000, "AFTER_BOOSTER duration = 1000 ms");

    const afterSnap = h.stepFrame(2, { throttle: 1 }).snap;
    assert.equal(afterSnap.boost.actionState, 1);
    close(afterSnap.boost.driveBase, 2000, 1e-5,
      "AFTER_BOOSTER sets after_boost=1 so start_force (3800) is skipped");
    close(afterSnap.boost.driveFactor, 1.3, 1e-6,
      "AFTER_BOOSTER applies 1.3x boostAccelFactor");

    // Nitro boost edge during AFTER_BOOSTER is window-skipped (state 1 in 1..11)
    assert.equal(u32(ex.rekart_phys_step_nitro_seed_gauge(3860)), OK);
    assert.equal(u32(ex.rekart_phys_step_grant_gauge_item()), 1);
    h.stepFrame(2, { throttle: 1, boost: 1 });
    assert.equal(h.nitroView()[NITRO.WINDOW_SKIPPED], 1, "state 1 blocks nitro spend");
    assert.equal(u32(ex.rekart_phys_step_gauge_items()), 1, "nitro item preserved");

    // Overwriting with START_SPEED clears after_booster_flag so start_force applies again!
    h.seedBase({
      skipReset: true,
      vel: [0, 20, 0],
      forwardAccelForce: 2000,
      boostAccelFactor: 1.3,
      startForceSpeed: 3800,
      startBoosterTimeMs: 1500,
      extraConfig: { BOOST_SPEED_TYPE: 1 },
      extraFlags: { RESERVED_FLAG_0: 1, RESERVED_FLAG_1: 1 }, // START_ACTIVE present & set
    });
    assert.equal(u32(ex.rekart_phys_step_grant_apply(GRANT.START_SPEED, 1500, 1, 0)), OK);
    const startSnap = h.stepFrame(2, { throttle: 1 }).snap;
    assert.equal(startSnap.boost.actionState, 1);
    close(startSnap.boost.driveBase, 3800, 1e-5,
      "subsequent START_SPEED clears after_booster_flag and restores start_force (3800)");
  });

  /* ---- R3-8 (B-8): auto_charge_low_speed_kmh 0.0f sentinel ---- */
  check("R3-8 (B-8): auto_charge_low_speed_kmh == 0 falls back to 999999 default (no false Exceed auto-charge at low speed)", () => {
    // At 10 km/h (2.778 m/s), auto_charge_low_speed_kmh = 0.0f MUST fall back to 999999.0f -> NO charging!
    h.seedBase({
      vel: [0, 10 / 3.6, 0],
      autoChargeLowSpeedKmh: 0.0,
    });
    assert.equal(
      u32(ex.rekart_phys_step_set_exceed_config(1000, 300, 20, 5, 100, 0, 0, 0, 0, 0)),
      OK,
    );
    h.stepFrame(100, { throttle: 1 });
    assertExactF32(h.exceedView()[1], 0.0,
      "auto_charge_low_speed_kmh=0 uses 999999 sentinel -> 0 Exceed charge at 10 km/h");

    // With explicit positive auto_charge_low_speed_kmh = 5.0 km/h, 10 km/h >= 5 km/h -> charges!
    h.seedBase({
      vel: [0, 10 / 3.6, 0],
      autoChargeLowSpeedKmh: 5.0,
    });
    assert.equal(
      u32(ex.rekart_phys_step_set_exceed_config(1000, 300, 20, 5, 100, 0, 0, 0, 0, 0)),
      OK,
    );
    h.stepFrame(100, { throttle: 1 });
    assert.ok(
      h.exceedView()[1] > 0.0,
      `positive auto_charge_low_speed_kmh=5 charges Exceed at 10 km/h (got ${h.exceedView()[1]})`,
    );
  });

  /* ---- R3-9 (C-1 + C-2): net kart slot predictor fixes + 8-slot peer array ---- */
  check("R3-9 (C-1/C-2): net kart slot 8-slot isolation, is_reset vs control_lock, direct inv_inertia, unsigned wrap clamp", () => {
    const mp = mpViews(ex);

    // Invalid slot (>= 8) and invalid mode (> 2) return ERR_INVALID_ARGUMENT (1)
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(8, 0, 0, 0)), INVALID_ARGUMENT);
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(0, 3, 0, 0)), INVALID_ARGUMENT);

    // Reset slot 1 (mass=100) and slot 7 (mass=200) independently
    mp.f32[0] = 100.0;
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(1, 0, 0, 0)), OK);
    mp.f32[0] = 200.0;
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(7, 0, 0, 0)), OK);

    const writeIngest = ({
      pos = [0, 0, 0],
      q = [1, 0, 0, 0],
      dq = [1, 0, 0, 0],
      vel = [0, 0, 0],
      angvel = [0, 0, 0],
      force = [0, 0, 0],
      torque = [0, 0, 0],
      surfaceMode = 0,
      collidable = 1,
      badPacket = 0,
      ingestFlags = 0,
    }) => {
      mp.f32.set(pos, 0);
      mp.f32.set(q, 3);
      mp.f32.set(dq, 7);
      mp.f32.set(vel, 11);
      mp.f32.set(angvel, 14);
      mp.f32.set(force, 17);
      mp.f32.set(torque, 20);
      mp.u32[23] = surfaceMode;
      mp.u32[24] = collidable;
      mp.u32[25] = badPacket;
      mp.u32[26] = ingestFlags;
    };

    // Slot 1: ingest at t=1000 with force=(1000,0,0), torque=(0,0,100)
    writeIngest({ pos: [10, 0, 0], vel: [0, 0, 0], force: [1000, 0, 0], torque: [0, 0, 100] });
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(1, 1, 1000, 1000)), OK);
    assert.equal(mp.u32[32], 1, "slot 1 ingest accepted");

    // Slot 7: ingest at t=1000 with different pos & force -> MUST NOT disturb slot 1
    writeIngest({ pos: [-50, 20, 0], vel: [0, 10, 0], force: [0, 2000, 0] });
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(7, 1, 1000, 1000)), OK);
    assert.equal(mp.u32[32], 1, "slot 7 ingest accepted");

    // Update slot 1 by 10 ms (1 substep, dt = (float)10 * 0.001f):
    //   divss: vel.x = (1000 / 100) * dt; pos.x = 10 + vel.x * dt
    //   direct inv_inertia_local = diag(12/100): alpha.z = 100 * (12/100); angvel.z = alpha.z * dt
    const dt10 = f32(10.0 * f32(0.001));
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(1, 2, 1010, 0)), OK);
    assertExactF32(mp.f32[47], f32(f32(1000.0 / 100.0) * dt10), "slot 1 divss vel.x");
    assertExactF32(mp.f32[40], f32(10.0 + mp.f32[47] * dt10), "slot 1 pos.x");
    assertExactF32(mp.f32[52], f32(f32(100.0 * f32(12.0 / 100.0)) * dt10),
      "slot 1 direct inv_inertia_local angvel.z");
    assert.equal(mp.u32[53], 1, "slot 1 collidable == 1");
    assert.equal(mp.u32[54], 1010, "slot 1 prev_update_ms == 1010");
    assert.equal(mp.u32[55], 10, "slot 1 last_substep_dt_ms == 10");

    // Verify slot 7 stayed completely isolated (pos.x == -50, vel.y = 10 + (2000/200)*dt10)
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(7, 2, 1010, 0)), OK);
    assertExactF32(mp.f32[40], -50.0, "slot 7 pos.x isolated");
    assertExactF32(mp.f32[48], f32(10.0 + f32(2000.0 / 200.0) * dt10), "slot 7 vel.y isolated");

    // flags & 1 (is_reset): skips extrapolation AND preserves collidable == 1 even past 5000ms timeout,
    // while advancing prev_update_ms = now_ms!
    const prevPosX = mp.f32[40]; // slot 7
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(7, 2, 9000, 1)), OK);
    assertExactF32(mp.f32[40], prevPosX, "is_reset skips pose extrapolation");
    assert.equal(mp.u32[53], 1, "is_reset preserves prior collidable (skips timeout clear)");
    assert.equal(mp.u32[54], 9000, "is_reset advances prev_update_ms");

    // flags & 2 (control_lock): snaps to pkt_pos/pkt_rot without integrating and forces collidable=1 when !timed_out
    mp.f32[0] = 100.0;
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(2, 0, 0, 0)), OK);
    // Ingest bad_packet=1 with pkt_collidable=0 -> normal update yields collidable=0,
    // control_lock (flags & 2) yields collidable=1 (when not timed out) & snaps to pkt_pos!
    writeIngest({ pos: [5, 6, 7], vel: [50, 0, 0], collidable: 0, badPacket: 1 });
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(2, 1, 2000, 2000)), OK);
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(2, 2, 2050, 2)), OK);
    assertExactF32(mp.f32[40], 5.0, "control_lock snaps pos.x to pkt_pos (no integration)");
    assertExactF32(mp.f32[41], 6.0, "control_lock snaps pos.y to pkt_pos");
    assertExactF32(mp.f32[42], 7.0, "control_lock snaps pos.z to pkt_pos");
    assert.equal(mp.u32[53], 1, "control_lock forces collidable=1 when !timed_out");
    // HIGH-6: timed_out (>5000 ms) + control_lock STILL forces collidable=1!
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(2, 2, 9500, 2)), OK);
    assert.equal(mp.u32[53], 1, "HIGH-6: control_lock keeps collidable=1 even when timed_out");
    // Without control_lock, timed_out clears collidable=0.
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(2, 2, 9600, 0)), OK);
    assert.equal(mp.u32[53], 0, "timed_out without control_lock clears collidable=0");
    // Ingest with control_lock bit (scratch[26] & 2) is guarded/rejected
    writeIngest({ pos: [99, 99, 99], ingestFlags: 2 });
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(2, 1, 2100, 2100)), OK);
    assert.equal(mp.u32[32], 0, "control_lock bit in scratch[26] guards ingest");

    // Unsigned 32-bit timestamp wraparound delta clamp (0xFFFFFFF0 -> 0x00000010 == 32 ms)
    mp.f32[0] = 100.0;
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(3, 0, 0, 0)), OK);
    writeIngest({ pos: [0, 0, 0], vel: [10, 0, 0] });
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(3, 1, 0xFFFFFFF0 >>> 0, 0xFFFFFFF0 >>> 0)), OK);
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(3, 2, 0x00000010, 0)), OK);
    assert.equal(mp.u32[55], 32, "unsigned wrap delta 0x10 - 0xFFFFFFF0 == 32 ms");
    close(mp.f32[40], 0.32, 1e-5, "wrapped 32 ms integrates pos.x = 10 * 0.032 = 0.32");

    // Drift slerp surface_mode == 2 runs cleanly with mat3->quat round-trip
    mp.f32[0] = 100.0;
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(4, 0, 0, 0)), OK);
    const halfAng = 0.3;
    writeIngest({
      pos: [0, 0, 0],
      q: [Math.cos(halfAng), 0, 0, Math.sin(halfAng)],
      dq: [1, 0, 0, 0],
      vel: [0, 20, 0],
      surfaceMode: 2,
    });
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(4, 1, 3000, 3000)), OK);
    assert.equal(u32(ex.rekart_phys_mp_net_predict_slot_scratch(4, 2, 3100, 0)), OK);
    assert.ok(mp.f32[46] > 0 && mp.f32[46] < Math.sin(halfAng),
      `drift slerp relaxes yaw toward drift_rot (qz=${mp.f32[46]})`);
  });

  /* ---- R3-10 (C-9, C-10, C-11, C-12): AI crash gate, 3D OBB SAT, ping float32, frame_rate_hz/rank/draft ---- */
  check("R3-10 (C-9/C-10/C-11/C-12): peer_is_ai latch, 3D tilted OBB SAT, ping float32, frame_rate_hz trunc, unsigned slot_id", () => {
    const mp = mpViews(ex);

    // C-9: peer_is_ai = 1 suppresses enemy_crash_event and preserves overlap_latch_prev (both 0 and 1)
    const runCollision = (peerIsAi, overlapPrev, checkFps, fpsTick60, gFps) => {
      mp.u32.fill(0);
      const l = 0;
      const p = 30;
      const k = 58;
      // Overlapping head-on karts (local at 0,0,0 moving +Y 20 m/s; peer at 0,0.5,0 stationary)
      mp.f32.set([0, 0, 0], l + 0);
      mp.f32.set([1, 0, 0, 0, 1, 0, 0, 0, 1], l + 3);
      mp.f32.set([0, 20, 0], l + 12);
      mp.f32.set([0, 0, 0], l + 15);
      mp.f32[l + 18] = 100;
      mp.f32[l + 19] = 0.01;
      mp.f32[l + 20] = 1; mp.f32[l + 21] = 1;
      mp.f32[l + 22] = 0.8; mp.f32[l + 23] = 1.2;
      mp.f32[l + 24] = 1.0; mp.f32[l + 25] = 1.0;
      mp.u32[l + 26] = 1; mp.u32[l + 27] = 1; mp.u32[l + 28] = 1; mp.u32[l + 29] = 0;

      mp.f32.set([0, 0.5, 0], p + 0);
      mp.f32.set([1, 0, 0, 0, 1, 0, 0, 0, 1], p + 3);
      mp.f32.set([0, 5, 0], p + 12);
      mp.f32.set([0, 0, 0], p + 15);
      mp.f32[p + 18] = 100;
      mp.f32[p + 19] = 0.8; mp.f32[p + 20] = 1.2;
      mp.f32[p + 21] = 0.8; mp.f32[p + 22] = 1.2;
      mp.u32[p + 23] = 1; mp.u32[p + 24] = 1; mp.u32[p + 25] = 2;
      mp.u32[p + 26] = 0; mp.f32[p + 27] = 50;

      mp.u32[k + 0] = 0; // no_collide_mode
      mp.u32[k + 1] = peerIsAi;
      mp.u32[k + 2] = overlapPrev;
      mp.u32[k + 3] = checkFps;
      mp.u32[k + 4] = fpsTick60;
      mp.f32[k + 5] = gFps;
      mp.u32[k + 6] = 1; // disable_ping_scale
      mp.f32[k + 7] = 0;

      const collided = u32(ex.rekart_phys_mp_kart_collide_scratch());
      const o = 66;
      return {
        collided,
        overlapLatchNext: mp.u32[o + 1],
        enemyCrashEvent: mp.u32[o + 2],
        fpsScale: mp.f32[o + 25],
      };
    };

    const aiPrev0 = runCollision(1, 0, 0, 0, 60);
    assert.equal(aiPrev0.collided, 1, "C-9: AI collision still triggers");
    assert.equal(aiPrev0.enemyCrashEvent, 0, "C-9: peer_is_ai suppresses enemy_crash_event");
    assert.equal(aiPrev0.overlapLatchNext, 0, "C-9: peer_is_ai preserves overlap_latch_prev=0");

    const aiPrev1 = runCollision(1, 1, 0, 0, 60);
    assert.equal(aiPrev1.enemyCrashEvent, 0, "C-9: peer_is_ai suppresses enemy_crash_event");
    assert.equal(aiPrev1.overlapLatchNext, 1, "C-9: peer_is_ai preserves overlap_latch_prev=1");

    const netPrev0 = runCollision(0, 0, 0, 0, 60);
    assert.equal(netPrev0.enemyCrashEvent, 1, "control: non-AI enemy emits enemy_crash_event");
    assert.equal(netPrev0.overlapLatchNext, 1, "control: non-AI latches overlap_latch_next=1");

    // C-12 frame_rate_hz integer truncation (requires overlap_latch_prev == 1):
    // 60.9f truncates to 60u -> fps_scale == 1.0f even when fps_tick_60 == 0!
    // 61.0f truncates to 61u > 60u -> fps_scale == 0.0f when fps_tick_60 == 0!
    // 59.9f truncates to 59u -> fps_scale == f32(60/59) (NOT 60/59.9)!
    const fps609 = runCollision(0, 1, 1, 0, 60.9);
    assertExactF32(fps609.fpsScale, 1.0, "C-12: frame_rate_hz=60.9 truncates to 60u -> fps_scale=1.0f");
    const fps610 = runCollision(0, 1, 1, 0, 61.0);
    assertExactF32(fps610.fpsScale, 0.0, "C-12: frame_rate_hz=61.0 > 60u with fps_tick_60=0 -> fps_scale=0.0f");
    const fps599 = runCollision(0, 1, 1, 0, 59.9);
    assertExactF32(fps599.fpsScale, f32(60.0 / 59.0),
      "C-12: frame_rate_hz=59.9 truncates to 59u -> fps_scale=f32(60/59)");

    // C-10: 3D tilted non-parallel OBB SAT (edge-edge cross-axis separation!)
    // Cube A at origin (extents 1,1,1), identity; Cube B rotated 45 deg around X & 45 deg around Y.
    const matA = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const matB = mulMat3(rotYMat(Math.PI / 4), rotXMat(Math.PI / 4));
    const testObb = (posB) => {
      mp.f32.set([0, 0, 0], 0);
      mp.f32.set(matA, 3);
      mp.f32.set([1, 1, 1], 12);
      mp.f32.set(posB, 15);
      mp.f32.set(matB, 18);
      mp.f32.set([1, 1, 1], 27);
      return u32(ex.rekart_phys_mp_obb_intersect_scratch(1));
    };
    assert.equal(testObb([0.5, 0.5, 0.5]), 1, "C-10: overlapping 3D tilted OBBs intersect");
    assert.equal(testObb([1.8, 2.2, -1.0]), 0,
      "C-10: pure A2xB2 cross-axis separated 3D tilted OBBs (all 6 face axes overlap) return 0");
    assert.equal(testObb([1.15, 1.15, 0.0]), 1, "C-10: closer tilted OBBs intersect");

    // C-11: float32 exp_f in rekart_phys_mp_ping_scale(tier, ping_ms, disabled)
    const ping = f32(233.3);
    const expF32 = f32(f32(ping - 180.0) * f32(0.025));
    const expectedPingScale = f32(Math.pow(2.0, -expF32));
    const actualPingScale = ex.rekart_phys_mp_ping_scale(1, ping, 0);
    assertExactF32(actualPingScale, expectedPingScale, "C-11: ping_scale uses float32 exp_f (0 ULP)");
    assertExactF32(ex.rekart_phys_mp_ping_scale(1, 180.0, 0), 1.0, "C-11: ping <= 180 returns 1.0f");
    assertExactF32(ex.rekart_phys_mp_ping_scale(1, 500.0, 1), 1.0, "C-11: disabled=1 returns 1.0f");
    assertExactF32(ex.rekart_phys_mp_ping_scale(0, 500.0, 0), 1.0, "C-11: tier!=1 returns 1.0f");

    // C-12: unsigned slot_id tie-break (slot_id -1 as 0xFFFFFFFFu > 7u -> wins tie!)
    mp.u32.fill(0);
    // Entry 0: slot_id = 7, finish_time = 50000
    mp.i32[0] = 7; mp.u32[1] = 50000;
    // Entry 1: slot_id = -1 (0xFFFFFFFFu), finish_time = 50000
    mp.i32[6] = -1; mp.u32[7] = 50000;
    assert.equal(u32(ex.rekart_phys_mp_rank_sort_scratch(2)), 2);
    assert.equal(mp.u32[64], 1, "C-12: slot_id=7 ranks behind unsigned 0xFFFFFFFF (-1)");
    assert.equal(mp.u32[65], 0, "C-12: slot_id=-1 (0xFFFFFFFFu) beats 7u in unsigned tie-break");

    // C-12: draft_tick_ms != 0 (negative non-zero draft_tick_ms still runs trail push + hit!)
    ex.rekart_phys_mp_draft_reset();
    mp.u32.fill(0);
    mp.f32.set([0, 2, 0], 0);  // local pos
    mp.f32[3] = 150.0;         // speed_kmh >= 100
    mp.u32[4] = 0;             // local_reset = 0
    mp.i32[5] = -1;            // draft_tick_ms != 0 (negative)
    mp.f32.set([0, 3, 0], 6);  // peer0 pos step 1 -> pushes trail[0]
    mp.f32.set([0, 1, 0], 9);  // peer0 forward
    mp.u32[12] = 1;            // interactable
    ex.rekart_phys_mp_draft_step_scratch(1, 1000);
    assert.equal(mp.u32[71], 1, "C-12: negative non-zero draft_tick_ms pushes trail point 0");
    mp.f32.set([0, 10, 0], 6); // peer0 moved +7m (>= 6m area) -> pushes trail[1]
    ex.rekart_phys_mp_draft_step_scratch(1, 1100);
    assert.equal(mp.u32[71], 2, "C-12: negative non-zero draft_tick_ms pushes trail point 1");
    assert.equal(mp.u32[66], 1, "C-12: negative non-zero draft_tick_ms hits trail (draft_tick_ms != 0)");
    assert.equal(mp.u32[67], 1100, "C-12: charge_start_ms latched at 1100");
  });

  /* ---- R3-11 (C-5..C-8, C-13, C-14, Wrong-Way) ---- */
  check("R3-11 (C-5/C-6/C-7/C-8/C-13/C-14 + Wrong-Way): stage reset, team score/fire, press100, LTE clear, wrong-way", () => {
    const sm = smViews(ex);

    // C-5: rekart_phys_stage_reset_flags_for_mode (0x39/0x3A -> 1, others -> 0)
    assert.equal(u32(ex.rekart_phys_stage_reset_flags_for_mode(0x39)), 1, "C-5: stage 0x39 sets retire flag");
    assert.equal(u32(ex.rekart_phys_stage_reset_flags_for_mode(0x3A)), 1, "C-5: stage 0x3A sets retire flag");
    assert.equal(u32(ex.rekart_phys_stage_reset_flags_for_mode(0x01)), 0, "C-5: standard stage flag == 0");

    // C-5: rekart_phys_stage_immediate_reset_check_scratch priority & outputs at sm.u32[40..43]
    // 1) Fall below -5.0 -> reason=1, snap_z_zero=1, stage_retire=0
    assert.equal(u32(ex.rekart_phys_stage_immediate_reset_check_scratch(-5.01, 1, 7, 7, 1, 1, 1)), 1);
    assert.deepEqual(Array.from(sm.u32.slice(40, 44)), [1, 1, 1, 0], "C-5: fall below -5.0 priority 1");
    // Exact -5.0 is NOT < -5.0 -> falls through to reset surface (reason=2, retire=1 under mode_flags=1)
    assert.equal(u32(ex.rekart_phys_stage_immediate_reset_check_scratch(-5.0, 1, 7, 7, 1, 1, 1)), 1);
    assert.deepEqual(Array.from(sm.u32.slice(40, 44)), [1, 2, 0, 1], "C-5: reset surface with retire flag");
    // Reset surface without retire flag -> reason=2, stage_retire=0
    assert.equal(u32(ex.rekart_phys_stage_immediate_reset_check_scratch(0.0, 1, 7, 7, 1, 1, 0)), 1);
    assert.deepEqual(Array.from(sm.u32.slice(40, 44)), [1, 2, 0, 0], "C-5: reset surface without retire flag");
    // Course reset hit -> reason=3
    assert.equal(u32(ex.rekart_phys_stage_immediate_reset_check_scratch(0.0, 1, 2, 7, 1, 1, 0)), 1);
    assert.deepEqual(Array.from(sm.u32.slice(40, 44)), [1, 3, 0, 0], "C-5: course reset priority 3");
    // Off-track latch -> reason=4
    assert.equal(u32(ex.rekart_phys_stage_immediate_reset_check_scratch(0.0, 1, 2, 7, 0, 1, 0)), 1);
    assert.deepEqual(Array.from(sm.u32.slice(40, 44)), [1, 4, 0, 0], "C-5: off_track_latch priority 4");
    // None triggered -> 0
    assert.equal(u32(ex.rekart_phys_stage_immediate_reset_check_scratch(0.0, 1, 2, 7, 0, 0, 0)), 0);
    assert.deepEqual(Array.from(sm.u32.slice(40, 44)), [0, 0, 0, 0], "C-5: none triggered");

    // C-6: team score maxRank < teamCount without all_finished gate
    sm.u32.set([0, 10, 8, 6, 5, 4, 3, 2, 1], 0);
    const entries = [
      [1, 0, 1], [1, 1, 0], // team1: maxRank=1 < 2 -> perfect=1 even though member 2 retired
      [2, 2, 1], [2, 3, 1],
    ];
    entries.forEach(([team, rank, fin], i) => {
      sm.u32[16 + i * 3 + 0] = team;
      sm.u32[16 + i * 3 + 1] = rank;
      sm.u32[16 + i * 3 + 2] = fin;
    });
    assert.equal(u32(ex.rekart_phys_team_speed_score_scratch(4)), 1);
    assert.equal(sm.u32[68], 1, "C-6: maxRank 1 < 2 -> team1_perfect == 1");

    // C-7: rekart_phys_team_speed_fire_slot0_ex_scratch gates & float truncation
    ex.rekart_phys_team_speed_reset_wasm(2);
    assert.equal(u32(ex.rekart_phys_team_speed_grant_slot_wasm(6, 0)), 1);
    assert.equal(u32(ex.rekart_phys_team_speed_grant_slot_wasm(14, 0)), 1);
    assert.equal(u32(ex.rekart_phys_team_speed_fire_slot0_ex_scratch(0, 0, 2999.9, 4500.7)), 0,
      "C-7: throttle_held=0 blocks slot 0 fire");
    assert.equal(u32(ex.rekart_phys_team_speed_fire_slot0_ex_scratch(1, 3, 2999.9, 4500.7)), 0,
      "C-7: active action in 1..11 blocks slot 0 fire");
    assert.equal(u32(ex.rekart_phys_team_speed_fire_slot0_ex_scratch(1, 13, 2999.9, 4500.7)), 0,
      "C-7: active action in 13..16 blocks slot 0 fire");
    assert.equal(u32(ex.rekart_phys_team_speed_fire_slot0_ex_scratch(1, 0, 2999.9, 4500.7)), 6,
      "C-7: fires normal booster (6) when throttle=1 & action=0");
    assert.equal(sm.u32[17], 3, "C-7: action_state == 3");
    assertExactF32(sm.f32[18], 2999.0, "C-7: 2999.9 truncated to integer 2999.0f");
    assert.equal(sm.u32[19], 14, "C-7: slot 1 (14) shifted into slot 0");
    // Negative duration clamps to 0.0f
    assert.equal(u32(ex.rekart_phys_team_speed_fire_slot0_ex_scratch(1, 0, 3000.0, -50.0)), 14);
    assert.equal(sm.u32[17], 4, "C-7: action_state == 4 for team booster");
    assertExactF32(sm.f32[18], 0.0, "C-7: negative duration clamps to 0.0f");

    // C-8: Infinite/Grip transient lock cleared on next !draining HUD step + convert_start_ms first HUD latch
    ex.rekart_phys_team_speed_reset_wasm(2);
    assert.equal(u32(ex.rekart_phys_team_speed_grant_slot_wasm(6, 0)), 1);
    assert.equal(u32(ex.rekart_phys_team_speed_step_scratch(1000, 1)), 0);
    assert.equal(sm.u32[2], 1, "C-8: Infinite/Grip sets transient converting=1");
    assert.equal(sm.u32[7], 1, "C-8: Infinite/Grip sets transient slot0_disabled=1");
    assert.equal(u32(ex.rekart_phys_team_speed_step_scratch(1016, 1)), 0);
    assert.equal(sm.u32[2], 0, "C-8: next !draining HUD step clears converting=0");
    assert.equal(sm.u32[7], 0, "C-8: next !draining HUD step clears slot0_disabled=0");

    // C-13: rekart_phys_auto_reset_substep_ex_scratch press100=1 sets squish_delay_ms=500 WITHOUT e34_flag
    ex.rekart_phys_auto_reset_reset_wasm();
    assert.equal(u32(ex.rekart_phys_auto_reset_substep_ex_scratch(0.01, 0, 0, 0, 0, 1)), 0);
    assert.equal(sm.u32[99], 0, "C-13: press100 does NOT set e34_flag");
    assert.equal(sm.u32[100], 500, "C-13: press100 sets squish_delay_ms = 500 ms");

    // C-14: rekart_phys_step_trigger_lte_dash clears active action via REKART_PHYS_STEP_GRANT_CLEAR
    h.seedBase({ vel: [0, 20, 0], normalBoosterTimeMs: 2000 });
    assert.equal(u32(ex.rekart_phys_step_set_lte_mode(1)), OK);
    assert.equal(u32(ex.rekart_phys_step_grant_apply(GRANT.AFTER_BOOSTER, -1, 1, 0)), OK);
    assert.equal(h.grantView()[GSTATE.STATE], 1);
    const grantsBefore = h.grantView()[GSTATE.GRANT_COUNT];
    const sideBefore = h.grantView()[GSTATE.SIDE_EFFECT_COUNT];
    assert.equal(u32(ex.rekart_phys_step_trigger_lte_dash(1)), 1, "C-14: LTE dash accepted");
    assert.equal(h.grantView()[GSTATE.STATE], 0, "C-14: active action immediately cleared to 0");
    assert.equal(h.grantView()[GSTATE.GRANT_COUNT], grantsBefore + 1, "C-14: routed through GRANT_CLEAR");
    assert.equal(h.grantView()[GSTATE.SIDE_EFFECT_COUNT], sideBefore + 1, "C-14: GRANT_CLEAR side effect counted");

    // Wrong-Way State Machine
    // Scratch layout: sm.u32[48..52] = [ui_warning, trigger_reset, active, start_ms, elapsed_ms]
    ex.rekart_phys_wrong_way_reset_wasm();
    // Start debounce at t=1000 -> still inactive
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(1000, 1, 1)), 0);
    assert.deepEqual(Array.from(sm.u32.slice(48, 53)), [0, 0, 0, 0, 0], "WW: debounce armed at 1000");
    // At t=2000 (1000 ms, NOT > 1000): still inactive
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(2000, 1, 1)), 0);
    assert.deepEqual(Array.from(sm.u32.slice(48, 53)), [0, 0, 0, 0, 0], "WW: exact 1000ms debounce");
    // At t=2001 (1001 ms > 1000): activates with active_start_ms=2001, ui_warning=1
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(2001, 1, 1)), 1);
    assert.deepEqual(Array.from(sm.u32.slice(48, 53)), [1, 0, 1, 2001, 0], "WW: >1000ms activates UI warning");
    // Flicker off at t=4001 (active duration = 2000 ms)
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(4001, 0, 1)), 0);
    assert.equal(sm.u32[50], 0, "WW: active cleared on raw=0");
    // Re-enter wrong-way at t=5000 (debounce), activate at t=6001 (gap 6001 - 4001 = 2000 < 5000):
    // carry-over start_ms = 6001 - (4001 - 2001) = 4001 -> elapsed = 2000!
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(5000, 1, 1)), 0);
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(6001, 1, 1)), 1);
    assert.deepEqual(Array.from(sm.u32.slice(48, 53)), [1, 0, 1, 4001, 2000],
      "WW: <5000ms anti-flicker carry-over preserves 2000ms elapsed (start_ms=4001)");
    // At t=9001 (elapsed == 5000, NOT > 5000): no auto-reset yet
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(9001, 1, 1)), 1);
    assert.equal(sm.u32[49], 0, "WW: exact 5000ms does not trigger yet");
    // At t=9002 with auto_reset_enabled=0: suppresses trigger_reset (bit 1 == 0)
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(9002, 1, 0)), 1);
    assert.equal(sm.u32[49], 0, "WW: auto_reset_enabled=0 suppresses reset");
    // At t=9002 with auto_reset_enabled=1: triggers reset (bit 1 -> mask 3)
    assert.equal(u32(ex.rekart_phys_wrong_way_step_scratch(9002, 1, 1)), 3);
    assert.equal(sm.u32[49], 1, "WW: >5000ms triggers auto-reset");

    // HIGH-2 live step integration: single >1000ms debounce, <5000ms carry-over, >5000ms
    // auto-reset via rekart_phys_step_auto_reset_stage_tick, and reset_lock clearing carry-over!
    const makeWwElem = (id, y0, y1, nextId, prevId) => ({
      id,
      name: `ww_elem_${id}`,
      path: [
        [0, y0, 0, 0, 1, 0, 0, 0, 1],
        [0, y1, 0, 0, 1, 0, 0, 0, 1],
      ],
      next: [nextId],
      prev: [prevId],
      parent: null,
      roadIndex: 0,
      childIndex: id,
      surface: null,
      meshEntry: null,
      finishGate: false,
      length: y1 - y0,
      gate: { triA: [[-20, y0, -5], [20, y0, -5], [20, y0, 20]], triB: [[-20, y0, -5], [20, y0, 20], [-20, y0, 20]], tangent: [0, 1, 0] },
    });
    const wwBlob = railBlob.buildRailGateBlob({
      trackId: "r3-ww-live",
      entries: {},
      graphMode: "official",
      graph: {
        graphVersion: 8, edgeBinding: "target-gate", graphFlags: 1,
        startElementId: 1, finishElementId: 2,
        elements: [makeWwElem(0, -200, 0, 1, 2), makeWwElem(1, 0, 200, 2, 0), makeWwElem(2, 200, 400, 0, 1)],
      },
    });
    try {
      h.seedBase({
        pos: [0, 150, 0],
        vel: [0, -15, 0],
        quat: [1, 0, 0, 0],
        right: [1, 0, 0],
        up: [0, 0, 1],
        forward: [0, -1, 0],
        driveAxis: [0, 0, 0],
        extraConfig: { DRAG_FACTOR: 0 },
      });
      const rPtr = u32(ex.rekart_phys_rail_staging_ptr());
      new Uint8Array(ex.memory.buffer, rPtr, wwBlob.bytes.length).set(wwBlob.bytes);
      assert.equal(u32(ex.rekart_phys_rail_load_blob(rPtr, wwBlob.bytes.length)), OK);
      assert.equal(u32(ex.rekart_phys_step_set_auto_reset_enabled(1)), OK);
      // t=200 (arm), t=1200 (exact 1000ms -> 0), t=1202 (>1000ms -> uiWarning=1)
      h.stepFrame(200, { throttle: 0 });
      assert.equal(h.playFxView()[8], 0, "HIGH-2 live: armed at 200ms");
      h.stepFrame(500, { throttle: 0 });
      h.stepFrame(500, { throttle: 0 });
      assert.equal(h.playFxView()[8], 0, "HIGH-2 live: exact 1000ms stays 0");
      h.stepFrame(2, { throttle: 0 });
      assert.equal(h.playFxView()[8], 1, "HIGH-2 live: single >1000ms debounce activates play_fx[8]=1");
      // Keep reversing for >5000ms (total 6204 ms -> active elapsed 5002 ms) -> triggers auto-reset!
      for (let i = 0; i < 10; i++) {
        h.stepFrame(500, { throttle: 0 });
      }
      h.stepFrame(2, { throttle: 0 });
      assert.equal(
        u32(ex.rekart_phys_step_auto_reset_stage_tick(6204, 1, 0, 1, 0, 0, 0)),
        1,
        "HIGH-2 live: >5000ms wrong-way triggers rekart_phys_step_auto_reset_stage_tick",
      );
      // Reset lock clears wrong-way tracker & active warning cleanly
      h.stepFrame(200, { throttle: 0 });
      assert.equal(u32(ex.rekart_phys_step_set_reset_lock(1)), 1);
      assert.equal(h.playFxView()[8], 0, "HIGH-2 live: set_reset_lock(1) clears wrongWay warning");
      assert.equal(u32(ex.rekart_phys_step_set_reset_lock(0)), 0);
      // Respawn (rekart_phys_step_load_io / load_state) also clears wrong_way_tracker carry-over
      h.seedBase({
        skipReset: true,
        pos: [0, 150, 0],
        vel: [0, -15, 0],
        quat: [1, 0, 0, 0],
        right: [1, 0, 0],
        up: [0, 0, 1],
        forward: [0, -1, 0],
        driveAxis: [0, 0, 0],
        extraConfig: { DRAG_FACTOR: 0 },
      });
      h.stepFrame(200, { throttle: 0 });
      h.stepFrame(500, { throttle: 0 });
      h.stepFrame(500, { throttle: 0 });
      h.stepFrame(2, { throttle: 0 });
      assert.equal(h.playFxView()[8], 1, "HIGH-2 live: re-armed warning before respawn load_state");
      h.seedBase({
        skipReset: true,
        pos: [0, 150, 0],
        vel: [0, -15, 0],
        quat: [1, 0, 0, 0],
        right: [1, 0, 0],
        up: [0, 0, 1],
        forward: [0, -1, 0],
        driveAxis: [0, 0, 0],
        extraConfig: { DRAG_FACTOR: 0 },
      });
      assert.equal(h.playFxView()[8], -1, "HIGH-2 live: respawn load_state clears active wrongWay and resets availability until next step");
      h.stepFrame(200, { throttle: 0 });
      h.stepFrame(500, { throttle: 0 });
      assert.equal(h.playFxView()[8], 0, "HIGH-2 live: respawn load_state cleared debounce/carry-over");
      // Explicit rekart_phys_step_wrong_way_reset() clears active warning & carry-over without reset_lock or load_io
      h.stepFrame(500, { throttle: 0 });
      h.stepFrame(2, { throttle: 0 });
      assert.equal(h.playFxView()[8], 1, "HIGH-2 live: warning active before explicit step_wrong_way_reset");
      ex.rekart_phys_step_wrong_way_reset();
      assert.equal(h.playFxView()[8], 0, "HIGH-2 live: rekart_phys_step_wrong_way_reset clears active warning immediately");
      h.stepFrame(200, { throttle: 0 });
      h.stepFrame(500, { throttle: 0 });
      assert.equal(h.playFxView()[8], 0, "HIGH-2 live: rekart_phys_step_wrong_way_reset cleared debounce/carry-over");
    } finally {
      ex.rekart_phys_rail_reset();
    }
  });

  /* ---- R3-12 (C-3 + C-4): exact race_time_ms origin, start window, raceover 10-step + 3s coast ---- */
  check("R3-12 (C-3/C-4): exact race_time_ms origin (no pre-GO leak), start window ±100ms, raceover 10-step + 3000ms coast", () => {
    const cfg = ctCfgView(ex);
    const out = ctOutView(ex);

    // Configure 3-lap course
    cfg.fill(0);
    cfg[0] = 1; // present
    cfg[1] = 3; // lap_count
    cfg[2] = 1; // lap_source
    assert.equal(u32(ex.rekart_phys_course_timer_config_apply(0, 0)), OK);

    // Arm explicit GO=3000 at t=0, step pre-GO to 2990, then overshoot to 3005:
    // Old buggy accumulator leaked 10ms pre-GO (producing 15ms); anchored origin produces exact 5ms!
    assert.equal(u32(ex.rekart_phys_course_timer_arm_at(0, 3000)), OK);
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(0, 0)), OK);    // THREE
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(1000, 0)), OK); // TWO
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(2000, 0)), OK); // ONE
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(2990, 0)), OK); // pre-GO
    assert.equal(out[7], 0, "C-3: race_time_ms == 0 before GO");
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(3005, 0)), OK); // GO overshoot (+5ms)
    assert.equal(out[7], 5, "C-3: overshoot GO frame has exact now_ms - go_ms = 5 (no 10ms pre-GO leak)");

    // Explicit GO == 0 (X-030 immediateRelease) armed at now=4000 anchors origin at arm now_ms (4000)
    assert.equal(u32(ex.rekart_phys_course_timer_config_apply(0, 0)), OK);
    assert.equal(u32(ex.rekart_phys_course_timer_arm_ex_at(4000, 1, 0)), OK);
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(4200, 0)), OK);
    assert.equal(out[7], 200, "C-3: X-030 GO==0 anchors race_time_ms at arm now_ms (4200 - 4000 = 200)");
    assert.equal(u32(ex.rekart_phys_course_timer_step_at(4216, 0)), OK);
    assert.equal(out[7], 216, "C-3: X-030 GO==0 advances by exact delta (4216 - 4000 = 216)");

    // C-4: rekart_phys_course_in_start_window (|now_ms - go_ms| <= 100, go_ms == 0 -> 0)
    assert.equal(u32(ex.rekart_phys_course_in_start_window(100, 0)), 0, "C-4: go_ms == 0 -> 0");
    assert.equal(u32(ex.rekart_phys_course_in_start_window(2899, 3000)), 0, "C-4: -101ms outside");
    assert.equal(u32(ex.rekart_phys_course_in_start_window(2900, 3000)), 1, "C-4: -100ms inside");
    assert.equal(u32(ex.rekart_phys_course_in_start_window(3000, 3000)), 1, "C-4: 0ms inside");
    assert.equal(u32(ex.rekart_phys_course_in_start_window(3100, 3000)), 1, "C-4: +100ms inside");
    assert.equal(u32(ex.rekart_phys_course_in_start_window(3101, 3000)), 0, "C-4: +101ms outside");

    // C-4: Raceover 10-step countdown + 3000ms post-end coasting
    // Scratch output at ctOutView[0..7]:
    //   [0] armed, [1] step, [2] tick_fired, [3] remaining_steps,
    //   [4] retire_triggered, [5] coasting_active, [6] controls_locked, [7] stage_ended
    ex.rekart_phys_course_raceover_reset_wasm();
    // Arm with race_end_ms = 20000, countdown_ms = 10000 -> origin_ms = 10000
    // origin_ms + step*1000 <= now_ms -> ticks 1..10 at t=10000, 11000, ..., 19000
    assert.equal(u32(ex.rekart_phys_course_raceover_arm_wasm(20000, 10000)), OK);

    // Before origin_ms (t=9999): step=0, remaining=10
    assert.equal(u32(ex.rekart_phys_course_raceover_step_scratch(9999, 0)), 0);
    assert.deepEqual(Array.from(out.slice(0, 8)), [1, 0, 0, 10, 0, 0, 0, 0], "C-4: before origin_ms");

    // Step through ticks 1..9 at 10000..18000
    for (let s = 1; s <= 9; s++) {
      const mask = u32(ex.rekart_phys_course_raceover_step_scratch(10000 + (s - 1) * 1000, 0));
      assert.equal(mask, 1, `C-4: tick ${s} fires bit 0 only`);
      assert.equal(out[1], s, `C-4: step == ${s}`);
      assert.equal(out[2], 1, `C-4: tick_fired == 1 at step ${s}`);
      assert.equal(out[3], 10 - s, `C-4: remaining == ${10 - s}`);
      assert.equal(out[4], 0, "C-4: no retire before step 10");
      assert.equal(out[5], 0, "C-4: no coasting before race_end_ms");
    }

    // At t=19000 (step 10) with local_finished=0: tick_fired=1, retire_triggered=1, coasting=0
    assert.equal(u32(ex.rekart_phys_course_raceover_step_scratch(19000, 0)), 1 | 2);
    assert.deepEqual(Array.from(out.slice(0, 8)), [1, 10, 1, 0, 1, 0, 0, 0],
      "C-4: step 10 triggers DNF/retire for unfinished racer");

    // At t=20000 (race_end_ms): coasting_active=1, controls_locked=1, stage_ended=0
    const endMask = u32(ex.rekart_phys_course_raceover_step_scratch(20000, 0));
    assert.equal(endMask, 2 | 4, "C-4: race_end_ms activates coasting + locks controls");
    assert.deepEqual(Array.from(out.slice(0, 8)), [1, 10, 0, 0, 1, 1, 1, 0],
      "C-4: race_end_ms state for unfinished racer");

    // At t=22999 (race_end_ms + 2999): still coasting, stage_ended=0
    assert.equal(u32(ex.rekart_phys_course_raceover_step_scratch(22999, 0)), 2 | 4);
    assert.equal(out[5], 1, "C-4: still coasting at +2999 ms");
    assert.equal(out[6], 1, "C-4: controls locked during coast");
    assert.equal(out[7], 0, "C-4: stage not ended at +2999 ms");

    // At t=23000 (race_end_ms + 3000): stage_ended=1, controls_locked=1
    assert.equal(u32(ex.rekart_phys_course_raceover_step_scratch(23000, 0)), 2 | 4 | 8);
    assert.equal(out[6], 1, "C-4: controls remain locked");
    assert.equal(out[7], 1, "C-4: stage_ended == 1 at +3000 ms");

    // Finished local racer does NOT trigger retire at step 10 or race_end_ms
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_arm_wasm(20000, 10000)), OK);
    for (let s = 0; s < 10; s++) {
      ex.rekart_phys_course_raceover_step_scratch(10000 + s * 1000, 1);
    }
    const finMask = u32(ex.rekart_phys_course_raceover_step_scratch(20000, 1));
    assert.equal(out[4], 0, "C-4: local_finished=1 suppresses retire_triggered");
    assert.equal(out[5], 1, "C-4: local_finished=1 still coasts at race_end_ms");
    assert.equal(finMask & 2, 0, "C-4: retire bit clear when local_finished=1");
  });

  /* ---- X-119-D3-IIc: explicit type-3 (countdown) / type-4 (end) split raceover ---- */
  check("R3-12b (D3-IIc): separate type3 countdown deadline vs type4 race-end lock/coast/stageEnded, event order/duplicates/reset", () => {
    const out = ctOutView(ex);
    const step = (now, lf = 0) => ({
      mask: u32(ex.rekart_phys_course_raceover_step_scratch(now, lf)),
      words: Array.from(out.slice(0, 8)),
    });

    // A: type3 deadline 20000 / countdown 10000, type4 end 25000 (later).
    // The type3 deadline must NOT lock/coast; type4 end drives lock/coast.
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(20000, 10000)), OK);
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(20000, 0)),
      INVALID_ARGUMENT, "type3 countdown=0 fails closed");
    let r = step(9999);
    assert.equal(r.mask, 0);
    assert.deepEqual(r.words, [1, 0, 0, 10, 0, 0, 0, 0]);
    r = step(10000);
    assert.equal(r.mask, 1);
    assert.equal(r.words[1], 1, "origin = 20000 - 10000");
    for (let t = 11000; t <= 19000; t += 1000) r = step(t);
    assert.equal(r.mask, 1 | 2, "step 10 retire at 19000");
    assert.deepEqual(r.words, [1, 10, 1, 0, 1, 0, 0, 0]);
    for (const t of [19999, 20000, 24999]) {
      r = step(t);
      assert.equal(r.words[1], 10);
      assert.equal(r.words[4], 1, "retire stays reported");
      assert.equal(r.words[5], 0, `type3 deadline ${t}: no coast`);
      assert.equal(r.words[6], 0, `type3 deadline ${t}: no lock`);
      assert.equal(r.words[7], 0, `type3 deadline ${t}: no stage end`);
    }
    assert.equal(u32(ex.rekart_phys_course_raceover_type4_wasm(25000)), OK);
    r = step(24999);
    assert.deepEqual(r.words, [1, 10, 0, 0, 0, 0, 1, 0],
      "type4 arrival locks controls before the end boundary; coast not started");
    r = step(25000);
    assert.equal(r.mask, 4);
    assert.deepEqual([r.words[5], r.words[6], r.words[7]], [1, 1, 0]);
    r = step(27999);
    assert.equal(r.mask, 4);
    assert.equal(r.words[7], 0);
    r = step(28000);
    assert.equal(r.mask, 4 | 8);
    assert.deepEqual([r.words[5], r.words[6], r.words[7]], [1, 1, 1]);

    // B: countdownMs=20000 parameterized (origin 10000, same fixed 10-step
    // retire at 19000 per countdown tick helper) + type4 end 40000.
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(30000, 20000)), OK);
    r = step(9999);
    assert.equal(r.mask, 0);
    assert.deepEqual(r.words, [1, 0, 0, 10, 0, 0, 0, 0]);
    for (let t = 10000; t <= 19000; t += 1000) r = step(t);
    assert.equal(r.mask, 1 | 2, "20000 countdown: origin 10000, step10 retire 19000");
    for (const t of [29999, 30000, 39999]) {
      r = step(t);
      assert.deepEqual([r.words[5], r.words[6], r.words[7]], [0, 0, 0],
        `countdown 20000 type3 deadline ${t}: no lock/coast`);
    }
    assert.equal(u32(ex.rekart_phys_course_raceover_type4_wasm(40000)), OK);
    r = step(40000);
    assert.deepEqual([r.words[5], r.words[6], r.words[7]], [1, 1, 0]);
    r = step(43000);
    assert.deepEqual([r.words[5], r.words[6], r.words[7]], [1, 1, 1]);

    // C: type4-only (no type3 countdown).
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_type4_wasm(5000)), OK);
    r = step(4999);
    assert.equal(r.mask, 0);
    assert.deepEqual(r.words, [1, 0, 0, 0, 0, 0, 1, 0],
      "type4 arrival locks immediately before end boundary");
    r = step(5000);
    assert.equal(r.mask, 4);
    assert.deepEqual(r.words, [1, 0, 0, 0, 0, 1, 1, 0]);
    r = step(8000);
    assert.equal(r.mask, 4 | 8);
    assert.deepEqual(r.words, [1, 0, 0, 0, 0, 1, 1, 1]);

    // D: type3-only (no type4 end -> never lock/coast/stageEnded).
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(20000, 10000)), OK);
    for (let t = 10000; t <= 19000; t += 1000) r = step(t);
    assert.equal(r.mask, 1 | 2);
    for (const t of [20000, 50000]) {
      r = step(t);
      assert.deepEqual([r.words[5], r.words[6], r.words[7]], [0, 0, 0]);
      assert.equal(r.mask, 2);
    }

    // E: type4 event applied before type3: arrival locks and stops countdown
    // (native stage state 2 -> 3 skips the later type3 countdown callback).
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_type4_wasm(15000)), OK);
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(20000, 10000)), OK);
    r = step(10000);
    assert.equal(r.words[1], 0, "countdown callback skipped after type4 arrival");
    assert.deepEqual([r.words[4], r.words[5], r.words[6], r.words[7]], [0, 0, 1, 0],
      "type4 arrival locks controls immediately, no retire");
    for (let t = 11000; t <= 14000; t += 1000) {
      r = step(t);
      assert.equal(r.words[1], 0);
      assert.deepEqual([r.words[4], r.words[5], r.words[6], r.words[7]], [0, 0, 1, 0]);
    }
    r = step(15000);
    assert.equal(r.mask, 4);
    assert.deepEqual([r.words[5], r.words[6], r.words[7]], [1, 1, 0]);
    r = step(17999);
    assert.equal(r.words[7], 0);
    r = step(18000);
    assert.equal(r.mask, 4 | 8);
    assert.deepEqual([r.words[5], r.words[6], r.words[7]], [1, 1, 1]);

    // F: duplicate type3 resets countdown schedule; invalid countdown leaves state intact.
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(20000, 10000)), OK);
    r = step(10000);
    assert.equal(r.words[1], 1);
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(30000, 10000)), OK);
    r = step(19999);
    assert.equal(r.words[1], 0, "duplicate type3 resets step to 0");
    r = step(20000);
    assert.equal(r.words[1], 1, "new origin = 30000 - 10000");
    assert.equal(u32(ex.rekart_phys_course_raceover_type3_wasm(40000, 0)),
      INVALID_ARGUMENT);
    r = step(20999);
    assert.equal(r.words[1], 1, "invalid type3 countdown did not mutate state");

    // G: duplicate type4 before boundary moves it; after coast start overwrites it.
    ex.rekart_phys_course_raceover_reset_wasm();
    assert.equal(u32(ex.rekart_phys_course_raceover_type4_wasm(10000)), OK);
    assert.equal(u32(ex.rekart_phys_course_raceover_type4_wasm(12000)), OK);
    r = step(10000);
    assert.equal(r.mask, 0, "duplicate type4 before boundary moved end to 12000");
    r = step(12000);
    assert.equal(r.mask, 4);
    assert.equal(u32(ex.rekart_phys_course_raceover_type4_wasm(13000)), OK);
    r = step(12999);
    assert.equal(r.words[7], 0);
    r = step(13000);
    assert.equal(r.words[7], 1, "duplicate type4 after coast overwrites coast boundary");

    // H: reset clears both deadlines.
    ex.rekart_phys_course_raceover_reset_wasm();
    r = step(999999);
    assert.equal(r.mask, 0);
    assert.deepEqual(r.words, [0, 0, 0, 0, 0, 0, 0, 0]);
  });

  // =========================================================================
  // R3-13: REKART_PHYS track grid [0, 2000)^2 vertex domain
  // =========================================================================
  check("R3-13: track grid rejects triangles with any vertex outside [0, 2000)^2", () => {
    function loadQuadScene(verts, trackId) {
      const minB = [Infinity, Infinity, Infinity];
      const maxB = [-Infinity, -Infinity, -Infinity];
      for (const v of verts) {
        for (let a = 0; a < 3; a++) {
          if (v[a] < minB[a]) minB[a] = v[a];
          if (v[a] > maxB[a]) maxB[a] = v[a];
        }
      }
      const raw = Buffer.alloc(44 + 204 + 4 * 20 + 6 * 4);
      raw.write("KTRK", 0, "ascii");
      raw.writeUInt32LE(2, 4);
      raw.writeUInt32LE(1, 8);
      raw.writeUInt32LE(4, 12);
      raw.writeUInt32LE(2, 16);
      for (let a = 0; a < 3; a++) raw.writeFloatLE(minB[a], 20 + a * 4);
      for (let a = 0; a < 3; a++) raw.writeFloatLE(maxB[a], 32 + a * 4);
      let off = 44;
      raw.write(trackId, off, 48, "ascii");
      raw.write("tex", off + 96, 96, "ascii");
      raw.writeUInt32LE(1, off + 192);
      raw.writeUInt32LE(4, off + 196);
      raw.writeUInt32LE(6, off + 200);
      off += 204;
      for (const v of verts) {
        for (let c = 0; c < 5; c++) { raw.writeFloatLE(v[c], off); off += 4; }
      }
      for (const idx of [0, 1, 2, 0, 2, 3]) { raw.writeUInt32LE(idx, off); off += 4; }
      const deflated = zlib.deflateRawSync(raw);
      const ktkz = Buffer.alloc(8 + deflated.length);
      ktkz.write("KTKZ", 0, "ascii");
      ktkz.writeUInt32LE(raw.length, 4);
      deflated.copy(ktkz, 8);
      const sidecar = trackCodec.buildTrackSidecar({
        trackId,
        entry: {
          id: trackId,
          ktkz: `tracks/${trackId}.ktkz`,
          textures: null,
          archive: null,
          meshCount: 1,
          vertexCount: 4,
          triangleCount: 2,
          collidableMeshCount: 1,
          bounds: { min: minB, max: maxB },
          cMin: [0, 0, 0],
          cMax: [0, 0, 0],
          cGroundZ: 0,
          mirrorX: false,
        },
        properties: null,
        meshProperties: [],
        railBlob: null,
        playable: true,
        isDefault: true,
      }).bytes;
      ex.rekart_phys_track_unload();
      const kPtr = u32(ex.rekart_phys_track_ktkz_staging_ptr());
      new Uint8Array(ex.memory.buffer, kPtr, ktkz.length).set(ktkz);
      assert.equal(u32(ex.rekart_phys_track_load_ktkz(kPtr, ktkz.length)), OK);
      const sPtr = u32(ex.rekart_phys_track_sidecar_staging_ptr());
      new Uint8Array(ex.memory.buffer, sPtr, sidecar.length).set(sidecar);
      assert.equal(u32(ex.rekart_phys_track_attach_sidecar(sPtr, sidecar.length)), OK);
      assert.equal(u32(ex.rekart_phys_track_query_ready()), 1);
    }

    function rayHitAt(x, y) {
      const sPtr = u32(ex.rekart_phys_track_query_scratch_ptr());
      const f = new Float32Array(ex.memory.buffer, sPtr, 24);
      f[16] = x; f[17] = y; f[18] = 5.0;
      f[20] = 0.0; f[21] = 0.0; f[22] = -1.0;
      return u32(ex.rekart_phys_track_query_ray(sPtr + 16 * 4, sPtr + 20 * 4, 10.0, 0, sPtr));
    }

    const TQ_HIT = 1;
    const TQ_MISS = 2;

    // 1) All 4 vertices strictly inside [0, 2000)^2 (including x=0, y=0) -> HIT (1)
    loadQuadScene([
      [0, 0, 0, 0, 0], [500, 0, 0, 1, 0], [500, 500, 0, 1, 1], [0, 500, 0, 0, 1],
    ], "r3_dom_ok");
    assert.equal(rayHitAt(250, 250), TQ_HIT, "triangle inside [0, 2000)^2 hits");

    // 2) Out-of-bounds negative-X quad regression: x in [-135.224, 641.620], y in [935.066, 1175.066] -> MISS (2)
    //    even at (239.4, 1130.8) which is inside [0, 2000)^2, because v1.x = -135.224 < 0!
    loadQuadScene([
      [641.620, 1175.066, 0, 0, 0],
      [-135.224, 1175.066, 0, 1, 0],
      [-135.224, 935.066, 0, 1, 1],
      [641.620, 935.066, 0, 0, 1],
    ], "r3_dom_negx");
    assert.equal(rayHitAt(239.4, 1130.8), TQ_MISS, "grid rejects triangle with vertex x < 0");

    // 3) Upper bound x == 2000.0f is exclusive (x < 2000.0f) -> MISS (2)
    loadQuadScene([
      [100, 100, 0, 0, 0], [2000, 100, 0, 1, 0], [2000, 500, 0, 1, 1], [100, 500, 0, 0, 1],
    ], "r3_dom_hi2000");
    assert.equal(rayHitAt(500, 300), TQ_MISS, "grid rejects triangle with vertex x >= 2000.0f");
  });

  /* ---- R3-14: exact 2-vertex Akenine-Moller triBoxOverlap ---- */
  check("R3-14: 2-vertex AXISTEST_Z0 separates wall-top tri while overlapping vertical wall tri", () => {
    function loadTriScene(verts, trackId) {
      const minB = [
        Math.min(verts[0][0], verts[1][0], verts[2][0]),
        Math.min(verts[0][1], verts[1][1], verts[2][1]),
        Math.min(verts[0][2], verts[1][2], verts[2][2]),
      ];
      const maxB = [
        Math.max(verts[0][0], verts[1][0], verts[2][0]),
        Math.max(verts[0][1], verts[1][1], verts[2][1]),
        Math.max(verts[0][2], verts[1][2], verts[2][2]),
      ];
      const raw = Buffer.alloc(44 + 204 + 3 * 20 + 3 * 4);
      raw.write("KTRK", 0, "ascii");
      raw.writeUInt32LE(2, 4);
      raw.writeUInt32LE(1, 8);
      raw.writeUInt32LE(3, 12);
      raw.writeUInt32LE(1, 16);
      for (let a = 0; a < 3; a++) raw.writeFloatLE(minB[a], 20 + a * 4);
      for (let a = 0; a < 3; a++) raw.writeFloatLE(maxB[a], 32 + a * 4);
      let off = 44;
      raw.write(trackId, off, 48, "ascii");
      raw.write("tex", off + 96, 96, "ascii");
      raw.writeUInt32LE(1, off + 192);
      raw.writeUInt32LE(3, off + 196);
      raw.writeUInt32LE(3, off + 200);
      off += 204;
      for (const v of verts) {
        raw.writeFloatLE(v[0], off);
        raw.writeFloatLE(v[1], off + 4);
        raw.writeFloatLE(v[2], off + 8);
        raw.writeFloatLE(0, off + 12);
        raw.writeFloatLE(0, off + 16);
        off += 20;
      }
      raw.writeUInt32LE(0, off);
      raw.writeUInt32LE(1, off + 4);
      raw.writeUInt32LE(2, off + 8);
      const deflated = zlib.deflateRawSync(raw);
      const ktkz = Buffer.alloc(8 + deflated.length);
      ktkz.write("KTKZ", 0, "ascii");
      ktkz.writeUInt32LE(raw.length, 4);
      deflated.copy(ktkz, 8);
      const sidecar = trackCodec.buildTrackSidecar({
        trackId,
        entry: {
          id: trackId,
          ktkz: `tracks/${trackId}.ktkz`,
          textures: null,
          archive: null,
          meshCount: 1,
          vertexCount: 3,
          triangleCount: 1,
          collidableMeshCount: 1,
          bounds: { min: minB, max: maxB },
          cMin: [0, 0, 0],
          cMax: [0, 0, 0],
          cGroundZ: 0,
          mirrorX: false,
        },
        properties: null,
        meshProperties: [],
        railBlob: null,
        playable: true,
        isDefault: true,
      }).bytes;
      ex.rekart_phys_track_unload();
      const kPtr = u32(ex.rekart_phys_track_ktkz_staging_ptr());
      new Uint8Array(ex.memory.buffer, kPtr, ktkz.length).set(ktkz);
      assert.equal(u32(ex.rekart_phys_track_load_ktkz(kPtr, ktkz.length)), OK);
      const sPtr = u32(ex.rekart_phys_track_sidecar_staging_ptr());
      new Uint8Array(ex.memory.buffer, sPtr, sidecar.length).set(sidecar);
      assert.equal(u32(ex.rekart_phys_track_attach_sidecar(sPtr, sidecar.length)), OK);
      assert.equal(u32(ex.rekart_phys_track_query_ready()), 1);
    }

    function obbHitCount() {
      const sPtr = u32(ex.rekart_phys_track_query_scratch_ptr());
      const f = new Float32Array(ex.memory.buffer, sPtr, 64);
      const u = new Uint32Array(ex.memory.buffer, sPtr, 64);
      // Synthetic banked-wall substep pose (origin = pos + up * 1.0)
      const originOff = 32;
      const matOff = 36;
      const halfOff = 48;
      const countOff = 52;
      f[originOff + 0] = Math.fround(190.26907348632812 + -0.00018295744666829705);
      f[originOff + 1] = Math.fround(623.8719482421875 + 0.0007529168506152928);
      f[originOff + 2] = Math.fround(39.99618911743164 + 0.9999997019767761);
      // body_to_world: col0=right, col1=-fwd, col2=up
      const mat = [
        0.280021071434021, 0.959993839263916, -0.00018295744666829705,
        -0.9599936008453369, 0.28002113103866577, 0.0007529168506152928,
        0.0007740274886600673, -0.00003519462188705802, 0.9999997019767761,
      ];
      for (let i = 0; i < 9; i++) f[matOff + i] = mat[i];
      f[halfOff + 0] = 0.7738792300224304;
      f[halfOff + 1] = 1.0959911346435547;
      f[halfOff + 2] = 0.7;
      u[countOff] = 0;
      const st = u32(ex.rekart_phys_track_query_obb_all(
        0,
        sPtr + originOff * 4,
        sPtr + matOff * 4,
        sPtr + halfOff * 4,
        sPtr,
        1,
        sPtr + countOff * 4,
      ));
      return { status: st, count: u[countOff] };
    }

    // Wall-top triangle (z=41.4, 84.8 m edge along +Y):
    // AXISTEST_Z0(e1) tests (v0, v1) only and separates; a 3-vertex projection
    // falsely overlaps via v2 differing by 20 ULPs in float32.
    loadTriScene([
      [158.99996948242188, 557.564208984375, 41.400001525878906],
      [188.99996948242188, 557.5283203125, 41.400001525878906],
      [188.99996948242188, 642.3432006835938, 41.400001525878906],
    ], "r3_w3_tri56");
    assert.equal(obbHitCount().count, 0, "AXISTEST_Z0 separates wall-top tri");

    // Adjacent vertical wall triangle (x=189.0, n=(1,0,0)) MUST still hit!
    loadTriScene([
      [188.99996948242188, 557.5283203125, 41.400001525878906],
      [188.99996948242188, 642.34326171875, 40.0],
      [188.99996948242188, 642.3432006835938, 41.400001525878906],
    ], "r3_w3_tri58");
    assert.equal(obbHitCount().count, 1, "triBoxOverlap hits vertical wall tri");
  });

  console.log(`\nPASS R3 audit fixes suite: ${passed} checks`);
}

main().catch((error) => {
  console.error("FAIL R3 audit fixes suite:", error.stack || error.message);
  process.exit(1);
});
