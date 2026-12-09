#!/usr/bin/env node
/*
 * V1 Exceed / Inst-Accel authoritative C/WASM invariant suite (ABI 7).
 *
 * Covers V1 Exceed charge, drain, wall-hit reservoir, and drive-factor stacking.
 *
 * No runtime assets required (runs in both `test:modern:ci` and `test:modern`).
 * Clean checkout: `WebClient/rekart_phys/build/rekart_phys.wasm` absent -> SKIP, exit 0.
 *
 * Run: node tests/modern/test-rekart-phys-modern-exceed.js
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
const inputSchema = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-input.js"));
const rules = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-rules.js"));

const OK = 0;
const INVALID_ARGUMENT = 1;
const GRANT = stepSchema.REKART_PHYS_STEP_GRANT_KIND;

const INPUT_FIELD_IDS = inputSchema.REKART_PHYS_INPUT_PRESENCE_FIELDS.map((e) => e.cFlag);
const inputField = (name) => {
  const id = INPUT_FIELD_IDS.indexOf(name);
  assert.ok(id >= 0, `missing input field ${name}`);
  return id;
};
const THROTTLE = inputField("REKART_PHYS_INPUT_PRESENT_THROTTLE");
const REVERSE = inputField("REKART_PHYS_INPUT_PRESENT_REVERSE");
const STEER = inputField("REKART_PHYS_INPUT_PRESENT_STEER");
const DRIFT = inputField("REKART_PHYS_INPUT_PRESENT_DRIFT");

// Synthetic demo Exceed fixture exercising all charge, wall, drain, and stacking paths
const DEMO_EXCEED_FIXTURE = Object.freeze({
  cap: 2000,
  minUsable: 600,
  minVelBound: 0,
  minVelLoss: 40,
  byGrip: 0.05,
  byBoost: 0.025,
  byWall: 0.2,
  byWallAdded: 0,
  byBoostAdded: 0,
  cooldownMs: 3000,
  autoChargeLowSpeedKmh: 144,
  instMul: 1.15,
  wallCollMinVelBound: 180,
});

function u32(v) {
  return v >>> 0;
}

function close(actual, expected, tol, label) {
  const diff = Math.abs(actual - expected);
  assert.ok(
    diff <= tol,
    `${label}: got ${actual}, expected ${expected} (|diff|=${diff} > ${tol})`,
  );
}

async function main() {
  if (!fs.existsSync(WASM_PATH)) {
    console.log("SKIP exceed: rekart_phys.wasm absent (clean checkout)");
    console.log("PASS exceed suite: 0 checks, 1 skipped");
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
  function readExceed() {
    const n = u32(ex.rekart_phys_step_exceed_floats());
    assert.equal(n, 10);
    const ptr = u32(ex.rekart_phys_step_exceed_ptr());
    const v = new Float32Array(ex.memory.buffer, ptr, n);
    return {
      active: v[0] !== 0,
      gauge: v[1],
      cap: v[2],
      minUsable: v[3],
      usable: v[4] !== 0,
      isCharging: v[5] !== 0,
      wallReservoir: v[6],
      wallRate: v[7],
      wallArmed: v[8] !== 0,
      triggers: v[9],
    };
  }
  function setExceedConfig(cfg = {}) {
    const c = { ...DEMO_EXCEED_FIXTURE, ...cfg };
    return u32(ex.rekart_phys_step_set_exceed_config(
      c.cap,
      c.minUsable,
      c.minVelBound,
      c.minVelLoss,
      c.byGrip,
      c.byBoost,
      c.byWall,
      c.byWallAdded,
      c.byBoostAdded,
      c.cooldownMs,
    ));
  }
  function configureStep(options = {}) {
    assert.equal(u32(ex.rekart_phys_step_reset()), OK);
    /* Right-handed +Y heading: q=[0,0,0,1] -> right=(-1,0,0), -forward=(0,-1,0), up=(0,0,1). */
    writeState("ORIENTATION_Z", 1);
    writeState("RIGHT_X", -1);
    writeState("UP_Z", 1);
    writeState("FORWARD_Y", 1);
    writeState("DRIFT_STATE", 0);
    writeConfig("MASS", 100);
    writeConfig("WEIGHT", 980);
    writeConfig("FORWARD_ACCEL_FORCE", 2300);
    writeConfig("ACCELERATOR_SCALE", 1);
    writeConfig("DRIFT_ESCAPE_FORCE", 4500);
    writeConfig("DRIFT_BOOST_MUL", 1.4);
    writeConfig("DRAFT_MUL", 1.1);
    writeConfig("AIR_FRICTION", 0);
    writeConfig("DRAG_FACTOR", 0);
    writeConfig("DRAG_SCALE", 1);
    writeConfig("DF_MULTIPLIER", 1);
    writeConfig("DRIVE_AXIS_Y", 1);
    writeConfig("CONTACT_AXIS_Z", 1);
    writeConfig("MAX_STEER_DEG", 10);
    writeConfig("STEER_CONSTRAINT", 25.0);
    writeConfig("STEER_EXPONENT_SCALE", 1);
    writeConfig("FRONT_GRIP_FACTOR", 5);
    writeConfig("REAR_GRIP_FACTOR", 5);
    writeConfig("GAUGE_CAP", 3600);
    writeConfig("AUTO_CHARGE_LOW_SPEED_KMH", DEMO_EXCEED_FIXTURE.autoChargeLowSpeedKmh);
    writeConfig("WALL_MIN_VEL_BOUND", DEMO_EXCEED_FIXTURE.wallCollMinVelBound);
    writeConfig("WHEEL_CURVE_A", 2);
    writeConfig("WHEEL_CURVE_B", 0.5);
    writeConfig("BODY_TO_WORLD_00", -1);
    writeConfig("BODY_TO_WORLD_11", -1);
    writeConfig("BODY_TO_WORLD_22", 1);
    for (const name of [
      "RESERVED_CONFIG_1", "RESERVED_CONFIG_2", "RESERVED_CONFIG_3",
      "RESERVED_CONFIG_8", "RESERVED_CONFIG_9", "RESERVED_CONFIG_11",
      "BOOST_START_BOOSTER_TIME_ITEM_MS", "BOOST_ITEM_BOOSTER_TIME_MS",
      "BOOST_TEAM_BOOSTER_TIME_MS", "BOOST_ANIMAL_BOOSTER_TIME_MS",
      "BOOST_SPEED_TYPE",
    ]) {
      writeConfig(name, -1);
    }
    writeConfig("RESERVED_CONFIG_0", GRANT.NONE);
    writeConfig("RESERVED_CONFIG_4", 1.48);
    writeConfig("RESERVED_CONFIG_5", 1.85);
    writeConfig("RESERVED_CONFIG_6", 1.05);
    writeConfig("RESERVED_CONFIG_7", DEMO_EXCEED_FIXTURE.instMul);
    writeConfig("RESERVED_CONFIG_10", 3000);
    if (options.config) {
      for (const [k, v] of Object.entries(options.config)) writeConfig(k, v);
    }
    if (options.state) {
      for (const [k, v] of Object.entries(options.state)) writeState(k, v);
    }
    writeFlag("GROUNDED", 1);
    if (options.flags) {
      for (const [k, v] of Object.entries(options.flags)) writeFlag(k, v);
    }
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    if (options.exceed !== false) {
      assert.equal(setExceedConfig(options.exceed || {}), OK);
    }
  }
  function stepFrame(dtMs, { throttle = 0, reverse = 0, steer = 0, drift = 0, exceed = 0 } = {}) {
    assert.equal(u32(ex.rekart_phys_input_begin_frame(dtMs, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(THROTTLE, throttle ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(REVERSE, reverse ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_number(STEER, steer)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(DRIFT, drift ? 1 : 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_commit_frame()), OK);
    ex.rekart_phys_step_set_exceed_input(exceed ? 1 : 0);
    const status = u32(ex.rekart_phys_step_frame(
      0,
      u32(ex.rekart_phys_input_active_frame_ptr()),
      dtMs,
      u32(ex.rekart_phys_step_state_ptr()),
      u32(ex.rekart_phys_step_config_ptr()),
      0,
      0,
      0,
      u32(ex.rekart_phys_step_snapshot_ptr()),
    ));
    assert.equal(status, OK, `rekart_phys_step_frame(${dtMs}) failed`);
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
      snap: stepSchema.decodeStepSnapshot(wire),
      exceed: readExceed(),
    };
  }
  function f32Accum(substeps, dtS, rate, cap) {
    const inc = Math.fround(Math.fround(Math.fround(dtS) * Math.fround(rate)) * Math.fround(cap));
    let g = 0;
    for (let i = 0; i < substeps; i++) g = Math.fround(g + inc);
    return g;
  }

  /* ===================================================================== */

  await test("H7: dead JS instGaugeStep is deleted from rekart-phys-rules.js", () => {
    assert.equal(rules.instGaugeStep, undefined);
  });

  await test("exports, reset defaults, and fail-closed config validation", () => {
    assert.equal(u32(ex.rekart_phys_step_exceed_floats()), 10);
    assert.equal(u32(ex.rekart_phys_step_reset()), OK);
    const init = readExceed();
    assert.equal(init.active, false);
    assert.equal(init.gauge, 0);
    assert.equal(init.cap, 0);
    assert.equal(init.minUsable, 0);
    assert.equal(init.usable, false);
    assert.equal(init.isCharging, false);
    assert.equal(init.wallReservoir, 0);
    assert.equal(init.wallRate, 0);
    assert.equal(init.wallArmed, false);
    assert.equal(init.triggers, 0);

    assert.equal(setExceedConfig({ cap: 2000 }), OK);
    assert.equal(setExceedConfig({ cap: -1 }), INVALID_ARGUMENT);
    assert.equal(setExceedConfig({ minUsable: NaN }), INVALID_ARGUMENT);
    assert.equal(setExceedConfig({ byGrip: Infinity }), INVALID_ARGUMENT);
    assert.equal(setExceedConfig({ byWall: -0.1 }), INVALID_ARGUMENT);
    // Prior valid config preserved on rejection
    assert.equal(readExceed().cap, 2000);
  });

  await test("non-V1 kart (cap=0) never charges, activates, or alters driveFactor", () => {
    configureStep({
      state: { VELOCITY_Y: 60 }, // 216 km/h
      exceed: false, // cap = 0
    });
    const r = stepFrame(100, { throttle: 1, exceed: 1 });
    assert.equal(r.exceed.cap, 0);
    assert.equal(r.exceed.gauge, 0);
    assert.equal(r.exceed.active, false);
    assert.equal(r.exceed.isCharging, false);
    assert.equal(r.exceed.triggers, 0);
    close(r.snap.boost.driveFactor, 1.0, 1e-6, "driveFactor untouched");
  });

  await test("grip charge threshold (km/h), exact dt*rate*cap, and cap clamp", () => {
    // Strictly below 144 km/h (39.99 m/s -> 143.964 km/h < 144 -> blocked)
    configureStep({ state: { VELOCITY_Y: 39.99 } });
    const slow = stepFrame(500, { throttle: 0 });
    assert.equal(slow.exceed.isCharging, false);
    assert.equal(slow.exceed.gauge, 0);

    // At exactly 144.0f km/h (40.0 m/s * 3.6 === 144.0f) -> charges at 0.05 * 2000 = 100/s
    // 250 substeps * 0.002f * 0.05f * 2000.0f
    configureStep({ state: { VELOCITY_Y: 40.0 } });
    const at = stepFrame(500, { throttle: 0 });
    assert.equal(at.exceed.isCharging, true);
    assert.equal(at.exceed.gauge, f32Accum(250, 0.002, 0.05, 2000));

    // Clamps at cap (2000)
    for (let i = 0; i < 45; i++) {
      stepFrame(500, { throttle: 0 });
    }
    const full = readExceed();
    assert.equal(full.gauge, 2000);
    assert.equal(full.usable, true);
  });

  await test("boost charge rate when action_state != 0 + slotActive&&slotEquipped bonus", () => {
    // Grant action_state = 3 (normal booster, 3000 ms)
    configureStep({
      state: { VELOCITY_Y: 50 }, // 180 km/h
      config: { RESERVED_CONFIG_0: GRANT.ITEM_NORMAL },
    });
    const boosted = stepFrame(500, { throttle: 1 });
    assert.equal(boosted.snap.boost.actionState, 3);
    assert.equal(boosted.exceed.isCharging, true);
    // 0.5s * 0.025 * 2000 = 25.0 (NOT 50.0 grip rate!)
    close(boosted.exceed.gauge, 25.0, 1e-3, "500ms boost charge = 0.5*0.025*2000");

    // SLOT_EQUIPPED=1, SLOT_ACTIVE=1 with byBoostAdded=0.025 -> total boost rate = 0.05 -> 50.0 in 500ms
    configureStep({
      state: { VELOCITY_Y: 50 },
      config: { RESERVED_CONFIG_0: GRANT.ITEM_NORMAL },
      flags: { SLOT_EQUIPPED: 1, SLOT_ACTIVE: 1 },
      exceed: { byBoostAdded: 0.025 },
    });
    const withAdded = stepFrame(500, { throttle: 1 });
    close(withAdded.exceed.gauge, 50.0, 1e-3, "slotActive&&slotEquipped adds byBoostAdded");

    // SLOT_EQUIPPED=1, SLOT_ACTIVE=0 must NOT add byBoostAdded
    configureStep({
      state: { VELOCITY_Y: 50 },
      config: { RESERVED_CONFIG_0: GRANT.ITEM_NORMAL },
      flags: { SLOT_EQUIPPED: 1, SLOT_ACTIVE: 0 },
      exceed: { byBoostAdded: 0.025 },
    });
    const noFbb = stepFrame(500, { throttle: 1 });
    close(noFbb.exceed.gauge, 25.0, 1e-3, "slotEquipped alone does not add byBoostAdded");
  });

  await test("prev-frame speed_kmh updates ONCE per frame at end of Update", () => {
    // Start at 0 m/s with strong forward accel: during frame 0 (500ms), kart reaches
    // 50 m/s (180 km/h > 144 km/h) mid-frame, yet frame 0 reads prev_frame_speed_kmh = 0
    // from end of frame -1 so 0 charge happens on frame 0; frame 1 reads end-of-frame-0
    // speed and charges!
    configureStep({
      state: { VELOCITY_Y: 0 },
      config: { FORWARD_ACCEL_FORCE: 10000 }, // 100 m/s^2 -> 50 m/s (180 km/h) in 500ms
    });
    const f0 = stepFrame(500, { throttle: 1 });
    assert.ok(f0.snap.kart.speed * 3.6 >= 144, "kart accelerated past 144 km/h during frame 0");
    assert.equal(f0.exceed.gauge, 0, "frame 0 still reads prev_frame_speed_kmh = 0");
    assert.equal(f0.exceed.isCharging, false);

    const f1 = stepFrame(100, { throttle: 0 });
    assert.equal(f1.exceed.isCharging, true, "frame 1 sees end-of-frame-0 speed >= 144");
    close(f1.exceed.gauge, 10.0, 1e-3, "100ms grip charge on frame 1");
  });

  await test("rising-edge activation, minUsable gate, and countdown GO gate", () => {
    configureStep({ state: { VELOCITY_Y: 50 } }); // 180 km/h
    // Charge 5000ms (2500 substeps) -> exact f32 sum = ~500 (< 600 minUsable)
    for (let i = 0; i < 10; i++) stepFrame(500, { throttle: 0 });
    assert.equal(readExceed().gauge, f32Accum(2500, 0.002, 0.05, 2000));
    assert.equal(readExceed().usable, false);

    // Press while < 600 -> does NOT activate
    let r = stepFrame(500, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, false);
    assert.equal(r.exceed.triggers, 0);
    // Gauge is ~550; hold key while crossing 600 -> STILL must not auto-activate
    stepFrame(500, { throttle: 0, exceed: 1 });
    r = stepFrame(100, { throttle: 0, exceed: 1 }); // gauge > 600
    assert.equal(r.exceed.usable, true);
    assert.equal(r.exceed.active, false, "held key does not auto-trigger on crossing minUsable");
    r = stepFrame(100, { throttle: 0, exceed: 1 }); // still held
    assert.equal(r.exceed.active, false);

    // Release then press -> rising edge activates!
    stepFrame(2, { throttle: 0, exceed: 0 });
    r = stepFrame(2, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, true);
    assert.equal(r.exceed.isCharging, false);
    assert.equal(r.exceed.triggers, 1);

    // Re-press while active (gauge still >= 600) -> no-op, triggers stays 1
    stepFrame(2, { throttle: 0, exceed: 0 });
    r = stepFrame(2, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, true);
    assert.equal(r.exceed.triggers, 1);

    // Countdown GO gate: arm course timer at GO=1000ms
    configureStep({ state: { VELOCITY_Y: 50 }, exceed: { minUsable: 0 } });
    // Pre-charge 500ms while unarmed
    stepFrame(500, { throttle: 0 });
    assert.ok(readExceed().gauge > 0);
    // Configure & arm countdown (GO = time_ms + 500)
    assert.equal(u32(ex.rekart_phys_step_course_config_apply(3, 1)), OK);
    assert.equal(u32(ex.rekart_phys_step_course_arm_at(1, 1000)), OK);
    // Before GO: pressing exceed must NOT activate, and holding across GO must not fire
    r = stepFrame(100, { throttle: 0, exceed: 1 }); // THREE
    assert.equal(r.snap.course.released, false);
    assert.equal(r.exceed.active, false, "blocked during countdown");
    r = stepFrame(100, { throttle: 0, exceed: 1 }); // TWO
    assert.equal(r.snap.course.released, false);
    r = stepFrame(100, { throttle: 0, exceed: 1 }); // ONE
    assert.equal(r.snap.course.released, false);
    // Step past GO while STILL holding exceed
    r = stepFrame(200, { throttle: 0, exceed: 1 });
    assert.equal(r.snap.course.released, true);
    assert.equal(r.exceed.active, false, "held across GO does not fire");
    r = stepFrame(10, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, false, "still held after GO does not fire");
    // Release and press after GO -> activates!
    stepFrame(10, { throttle: 0, exceed: 0 });
    r = stepFrame(10, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, true, "rising edge after GO activates");
  });

  await test("Exceed drain (1000/s) + same-substep recharge on expiry", () => {
    // Configure minUsable = 2.0, charge for 30ms at 180 km/h (0.03 * 0.05 * 2000 = 3.0)
    configureStep({
      state: { VELOCITY_Y: 50 },
      exceed: { minUsable: 2.0 },
    });
    let r = stepFrame(30, { throttle: 0 }); // 15 substeps * 0.2 = 3.0
    close(r.exceed.gauge, 3.0, 1e-4, "initial gauge 3.0");

    // Activate on a 2ms frame: drain 2.0 -> gauge = 1.0, active stays 1, isCharging = 0
    r = stepFrame(2, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, true);
    assert.equal(r.exceed.isCharging, false);
    close(r.exceed.gauge, 1.0, 1e-4, "after 1 substep active drain = 1.0");

    // Next 2ms frame: drain 2.0 -> clamps to 0.0 -> clears active=0 -> IMMEDIATELY in the
    // SAME substep recharge sees active==0 and charges +0.2!
    r = stepFrame(2, { throttle: 0, exceed: 0 });
    assert.equal(r.exceed.active, false, "active cleared on expiry substep");
    assert.equal(r.exceed.isCharging, true, "recharge ran immediately in same substep");
    close(r.exceed.gauge, 0.2, 1e-4, "same-substep recharge after hitting 0");
  });

  await test("drive factor: independent Exceed, inst_double boundary (wall > speed), and boost/AFC stacking", () => {
    // 1. Independent Exceed (action_state == 0) BELOW 180 km/h (162 km/h = 45 m/s) -> 2 * 1.15 = 2.30
    configureStep({
      state: { VELOCITY_Y: 45 },
      exceed: { minUsable: 10 },
    });
    stepFrame(150, { throttle: 0 }); // charge 15 (> 10)
    let r = stepFrame(2, { throttle: 1, exceed: 1 });
    assert.equal(r.exceed.active, true);
    assert.equal(r.snap.boost.actionState, 0);
    close(r.snap.boost.driveFactor, Math.fround(1.15 * 2.0), 1e-5, "below 180 km/h doubles to 2.30");

    // 2. Exactly AT 180 km/h (50 m/s; strict > fails) -> 1.15 (NO double)
    configureStep({
      state: { VELOCITY_Y: 50 },
      exceed: { minUsable: 10 },
    });
    stepFrame(150, { throttle: 0 });
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    assert.equal(r.exceed.active, true);
    close(r.snap.boost.driveFactor, Math.fround(1.15), 1e-5, "at 180 km/h strict > fails -> 1.15");

    // 3. ABOVE 180 km/h (216 km/h = 60 m/s) -> 1.15 (NO double)
    configureStep({
      state: { VELOCITY_Y: 60 },
      exceed: { minUsable: 10 },
    });
    stepFrame(150, { throttle: 0 });
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    close(r.snap.boost.driveFactor, Math.fround(1.15), 1e-5, "above 180 km/h -> 1.15");

    // 4. Stacks multiplicatively with Normal booster (action_state=3, boostAccelFactor=1.48)
    configureStep({
      state: { VELOCITY_Y: 60 },
      config: { RESERVED_CONFIG_0: GRANT.ITEM_NORMAL },
      exceed: { minUsable: 5 },
    });
    stepFrame(200, { throttle: 1 }); // boost charge = 0.2 * 0.025 * 2000 = 10 > 5
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    assert.equal(r.snap.boost.actionState, 3);
    close(
      r.snap.boost.driveFactor,
      Math.fround(Math.fround(1.48) * Math.fround(1.15)),
      1e-5,
      "Normal booster * Exceed",
    );

    // 5. Stacks multiplicatively with Transform booster (transAccelFactor=1.85)
    configureStep({
      state: { VELOCITY_Y: 60 },
      config: { RESERVED_CONFIG_0: GRANT.ITEM_NORMAL },
      exceed: { minUsable: 5 },
    });
    assert.equal(u32(ex.rekart_phys_step_set_boost_features(1, 0, 0, 0, 0)), OK);
    stepFrame(200, { throttle: 1 });
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    close(
      r.snap.boost.driveFactor,
      Math.fround(Math.fround(1.85) * Math.fround(1.15)),
      1e-5,
      "Transform booster * Exceed",
    );

    // 6. C1: DriftEscapeForce replaces driveBase (4500) while KEEPING Exceed factor
    configureStep({
      state: { VELOCITY_Y: 60 },
      flags: { AUX_BRAKE_ACTIVE: 1, RESERVED_FLAG_0: 1 << 8, RESERVED_FLAG_1: 1 << 8 },
      exceed: { minUsable: 10 },
    });
    stepFrame(150, { throttle: 0 });
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    assert.equal(r.exceed.active, true);
    close(r.snap.boost.driveBase, 4500, 1e-4, "C1: DriftEscapeForce replaces accel");
    close(r.snap.boost.driveFactor, Math.fround(1.15), 1e-5, "C1: Exceed multiplier preserved");

    // 7. Start boost (GRANT.START_SPEED, action_state=1) stacks with Exceed + uses byBoost rate
    configureStep({
      state: { VELOCITY_Y: 60 },
      config: {
        RESERVED_CONFIG_0: GRANT.START_SPEED,
        RESERVED_CONFIG_9: 1000, // start_booster_time_ms
        RESERVED_CONFIG_2: 4000, // start_force_speed
      },
      flags: { RESERVED_FLAG_0: 1 << 0, RESERVED_FLAG_1: 1 << 0 },
      exceed: { minUsable: 5 },
    });
    stepFrame(200, { throttle: 1 }); // start boost active -> uses byBoost (0.2*0.025*2000 = 10)
    close(readExceed().gauge, 10.0, 1e-3, "action_state=1 (start boost) charges at byBoost rate");
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    assert.equal(r.snap.boost.actionState, 1);
    close(r.snap.boost.driveBase, 4000, 1e-4, "start boost replaces base accel");
    close(
      r.snap.boost.driveFactor,
      Math.fround(Math.fround(1.48) * Math.fround(1.15)),
      1e-5,
      "start boost falls through to boostAccelFactor * Exceed",
    );

    // 8. Dual booster (GRANT.DUAL_REMAINING, action_state=10, dualMul=1.05) * Exceed
    configureStep({
      state: { VELOCITY_Y: 60 },
      config: {
        RESERVED_CONFIG_0: GRANT.DUAL_REMAINING,
        RESERVED_CONFIG_1: 1000,
      },
      flags: { RESERVED_FLAG_0: 1 << 3, RESERVED_FLAG_1: 1 << 3 },
      exceed: { minUsable: 5 },
    });
    stepFrame(200, { throttle: 1 });
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    assert.equal(r.snap.boost.actionState, 10);
    close(
      r.snap.boost.driveFactor,
      Math.fround(Math.fround(Math.fround(1.48) * Math.fround(1.05)) * Math.fround(1.15)),
      1e-5,
      "Normal * Dual * Exceed multiplicative stacking",
    );
  });

  await test("wall hit arm, 500ms eval, reservoir payout, cooldown & slotActive&&slotEquipped bonus", () => {
    // 1. Arm at 126 km/h (35 m/s, below autoChargeLowSpeed 144 so grip charge = 0, isolating wall charge!)
    configureStep({
      state: { VELOCITY_Y: 35, TIME_MS: 5000 },
      flags: { WALL_HIT: 1 },
      exceed: { minVelBound: 90, minVelLoss: 40, byWall: 0.2, cooldownMs: 3000 },
    });
    // Frame 1 (5000 -> 5002): eval snapshots pre_wall_speed = 126; wall_hit arms at 5002
    let r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, true, "wall hit armed wall_arm_ms");
    assert.equal(r.exceed.wallReservoir, 0);

    // Clear WALL_HIT, drop velocity to 72 km/h (20 m/s, loss = 54 >= 40)
    // load_io preserves Exceed state and syncs prev_frame_speed_kmh to 72 km/h
    writeFlag("WALL_HIT", 0);
    writeState("TIME_MS", 5002);
    writeState("VELOCITY_Y", 20);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);

    // Wait 400ms (< 500ms window): must NOT evaluate yet
    r = stepFrame(400, { throttle: 0 }); // frame_now_ms = 5402 < 5002 + 500
    assert.equal(r.exceed.wallArmed, true, "still waiting for 500ms window");
    assert.equal(r.exceed.wallReservoir, 0);
    assert.equal(r.exceed.gauge, 0);

    // Step 100ms -> frame_now_ms = 5502 == 5002 + 500!
    // Pre-loop wall eval fires: wall_rate = wall_reservoir = 0.2 * 2000 = 400!
    // Same-frame substeps (100ms = 50 substeps) immediately drain at rate*dt*2 = 400*0.1*2 = 80!
    r = stepFrame(100, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, false, "disarmed after eval");
    close(r.exceed.wallRate, 400.0, 1e-3, "wall_rate = byWall * cap");
    close(r.exceed.gauge, 80.0, 1e-2, "same-frame 100ms payout = 80");
    close(r.exceed.wallReservoir, 320.0, 1e-2, "remaining reservoir = 320");

    // Step 400ms more -> remaining 320 drains completely to gauge = 400, reservoir = 0
    r = stepFrame(400, { throttle: 0 });
    close(r.exceed.gauge, 400.0, 1e-2, "full wall payout completed in 500ms");
    assert.equal(r.exceed.wallReservoir, 0);

    // Cooldown check: hit at t=7000 (<= 5502 + 3000 = 8502) must NOT re-arm
    writeState("TIME_MS", 7000);
    writeState("VELOCITY_Y", 35);
    writeFlag("WALL_HIT", 1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, false, "blocked during 3000ms cooldown");

    // Hit at t=8502 -> frame_now_ms=8504 > 8502 -> re-arms!
    writeState("TIME_MS", 8502);
    writeState("VELOCITY_Y", 35);
    writeFlag("WALL_HIT", 1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, true, "re-arms after cooldown expiry");

    // Loss < minVelLoss (126 -> 108 = 18 < 40): no charge, AND wall_eval_ms cleared (no cooldown!)
    writeState("TIME_MS", 8504);
    writeState("VELOCITY_Y", 30);
    writeFlag("WALL_HIT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(500, { throttle: 0 }); // eval at 9004: loss = 18 < 40
    assert.equal(r.exceed.wallArmed, false);
    assert.equal(r.exceed.wallReservoir, 0);
    close(r.exceed.gauge, 400.0, 1e-2, "no charge on insufficient loss");
    // Immediate re-arm at 9006 (only 2ms after failed eval!) succeeds because wall_eval_ms == 0
    writeState("TIME_MS", 9004);
    writeState("VELOCITY_Y", 35);
    writeFlag("WALL_HIT", 1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, true, "failed eval cleared cooldown for immediate retry");

    // slotActive && slotEquipped adds byWallAdded (0.2 + 0.1 = 0.3 -> 600)
    configureStep({
      state: { VELOCITY_Y: 35, TIME_MS: 1000 },
      flags: { WALL_HIT: 1, SLOT_EQUIPPED: 1, SLOT_ACTIVE: 1 },
      exceed: { minVelBound: 90, minVelLoss: 40, byWall: 0.2, byWallAdded: 0.1, cooldownMs: 3000 },
    });
    stepFrame(2, { throttle: 0 }); // arm at 1002 (relative clock < cooldown passes when wall_eval_ms==0!)
    assert.equal(readExceed().wallArmed, true, "first hit arms even when now_ms < cooldown_ms");
    writeState("TIME_MS", 1002);
    writeState("VELOCITY_Y", 15);
    writeFlag("WALL_HIT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(500, { throttle: 0 }); // eval at 1502: rate = 0.3 * 2000 = 600
    close(r.exceed.wallRate, 600.0, 1e-2, "slotActive&&slotEquipped adds byWallAdded");

    // cooldown_ms == 0 disables wall arming completely
    configureStep({
      state: { VELOCITY_Y: 35, TIME_MS: 5000 },
      flags: { WALL_HIT: 1 },
      exceed: { cooldownMs: 0 },
    });
    r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, false, "cooldown_ms=0 disables wall arm");
  });

  await test("simultaneous wall payout and active Exceed drain + in_rail ignores rail for charge but skips wall arm", () => {
    // Simultaneous wall payout (+800/s) and active Exceed drain (-1000/s) => net -200/s
    // Start with wall hit armed at 126 km/h, gauge pre-charged at 180 km/h to 200
    configureStep({
      state: { VELOCITY_Y: 50, TIME_MS: 5000 },
      exceed: { minUsable: 100, minVelBound: 90, minVelLoss: 40, byWall: 0.2, cooldownMs: 3000 },
    });
    for (let i = 0; i < 4; i++) stepFrame(500, { throttle: 0 }); // ~200 gauge
    const preGauge = readExceed().gauge;
    // Arm wall hit at t=7000, speed=126 km/h (below 144 so no grip charge)
    writeState("TIME_MS", 7000);
    writeState("VELOCITY_Y", 35);
    writeFlag("WALL_HIT", 1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    stepFrame(2, { throttle: 0 });
    assert.equal(readExceed().wallArmed, true);
    // Drop speed to 72 km/h, wait 498ms -> t=7500; next 100ms frame triggers eval AND activates Exceed!
    writeState("TIME_MS", 7002);
    writeState("VELOCITY_Y", 20);
    writeFlag("WALL_HIT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    stepFrame(498, { throttle: 0 }); // frame_now_ms = 7500 < 7502 -> not yet evaluated
    assert.equal(readExceed().wallArmed, true);
    // Frame 100ms -> frame_now_ms = 7600 >= 7502: eval sets wallRate=400 (payout 800/s) AND Exceed activates (-1000/s)
    // Net delta over 100ms = (800 - 1000) * 0.1 = -20!
    const r = stepFrame(100, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, true);
    close(r.exceed.wallReservoir, 320.0, 1e-2, "reservoir drained 80 during simultaneous active Exceed");
    close(r.exceed.gauge, preGauge - 20.0, 1e-2, "net delta = +80 wall payout - 100 active drain = -20");

    // in_rail (DRIFT_STATE=2): Exceed charge ignores in_rail so STILL charges at >=144 km/h,
    // while in_rail skips wall collision & wall hit arming
    configureStep({
      state: { VELOCITY_Y: 50, TIME_MS: 5000, DRIFT_STATE: 2 },
      flags: { WALL_HIT: 1 },
      exceed: { minVelBound: 90, minVelLoss: 40, byWall: 0.2, cooldownMs: 3000 },
    });
    const rail = stepFrame(100, { throttle: 0 });
    assert.equal(rail.exceed.isCharging, true, "Exceed charge ignores in_rail and charges");
    close(rail.exceed.gauge, 10.0, 1e-3, "in_rail charges at grip rate");
    assert.equal(rail.exceed.wallArmed, false, "in_rail skips wall hit arm");
  });

  await test("frozen (dynamics_disabled) runs pre-loop wall eval but skips substep drain/charge/arm", () => {
    configureStep({
      state: { VELOCITY_Y: 50, TIME_MS: 5000 },
      flags: { WALL_HIT: 1 },
      exceed: { minVelBound: 90, minVelLoss: 40, byWall: 0.2, cooldownMs: 3000 },
    });
    // Arm at 5002 while unfrozen
    let r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, true);
    const gaugeAfterArm = r.exceed.gauge;

    // Freeze (dynamics_disabled = 1), drop speed to 72 km/h, advance 500ms:
    // Pre-loop wall eval MUST fire (wallRate=400, wallReservoir=400),
    // but substep drain/payout & grip charge MUST be skipped!
    writeState("TIME_MS", 5002);
    writeState("VELOCITY_Y", 20);
    writeFlag("WALL_HIT", 0);
    writeFlag("DYNAMICS_DISABLED", 1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(500, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, false, "pre-loop wall eval ran while frozen");
    close(r.exceed.wallRate, 400.0, 1e-2, "wall_rate populated while frozen");
    close(r.exceed.wallReservoir, 400.0, 1e-2, "substep drain/payout skipped while frozen");
    close(r.exceed.gauge, gaugeAfterArm, 1e-4, "gauge unchanged while frozen");
  });

  await test("respawn (rekart_phys_step_load_io) preserves Exceed gauge while reset clears all", () => {
    configureStep({ state: { VELOCITY_Y: 50 } }); // 180 km/h
    stepFrame(500, { throttle: 0 }); // gauge = 50
    close(readExceed().gauge, 50.0, 1e-3, "gauge before respawn");

    // Simulate checkpoint respawn via load_io (zero velocity)
    writeState("VELOCITY_Y", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    const afterRespawn = readExceed();
    close(afterRespawn.gauge, 50.0, 1e-3, "gauge preserved across respawn");
    assert.equal(afterRespawn.cap, 2000, "exceed config preserved across respawn");

    // Stopped after respawn -> next frame does not charge (prev_frame_speed_kmh synced to 0)
    const afterStep = stepFrame(100, { throttle: 0 });
    assert.equal(afterStep.exceed.isCharging, false);
    close(afterStep.exceed.gauge, 50.0, 1e-3, "no phantom charge after 0-vel respawn");

    // Full step reset clears everything
    assert.equal(u32(ex.rekart_phys_step_reset()), OK);
    const afterReset = readExceed();
    assert.equal(afterReset.gauge, 0);
    assert.equal(afterReset.cap, 0);
    assert.equal(afterReset.active, false);
  });

  await test("SHOULD-FIX #1 + NIT #5: overflow-free uint32 cooldown (0xFFFFFFFF) never wraps to bypass cooldown", () => {
    configureStep({
      state: { VELOCITY_Y: 35, TIME_MS: 5000 },
      flags: { WALL_HIT: 1 },
      exceed: { minVelBound: 90, minVelLoss: 40, byWall: 0.2, cooldownMs: 0xFFFFFFFF },
    });
    // First wall hit at t=5002 arms (wall_eval_ms == 0)
    let r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, true, "initial hit arms with cooldown=0xFFFFFFFF");

    // Drop speed to 72 km/h and evaluate at t=5502 -> wall_eval_ms = 5502
    writeState("TIME_MS", 5002);
    writeState("VELOCITY_Y", 20);
    writeFlag("WALL_HIT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(500, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, false);
    close(r.exceed.wallRate, 400.0, 1e-2, "wall eval succeeded and set wall_eval_ms=5502");

    // Old wrapping expression `5502 + 0xFFFFFFFF == 5501 < 7000` would have bypassed cooldown!
    // Overflow-free subtraction `(7002 - 5502) = 1500 <= 0xFFFFFFFF` MUST stay blocked.
    writeState("TIME_MS", 7000);
    writeState("VELOCITY_Y", 35);
    writeFlag("WALL_HIT", 1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(2, { throttle: 0 });
    assert.equal(r.exceed.wallArmed, false, "0xFFFFFFFF cooldown never wraps to re-arm");
  });

  await test("SHOULD-FIX #2: PRESENCE_WALL with core Exceed active still evaluates inst_double (x2)", () => {
    // Direct C/WASM caller setting RESERVED_CONFIG_12 = REKART_PHYS_STEP_BOOST_PARAM_PRESENCE_WALL
    // (wall_min_vel_bound present, config.speed_kmh absent).
    configureStep({
      state: { VELOCITY_Y: 45 }, // 162 km/h < 180 km/h wall_min_vel_bound
      config: {
        RESERVED_CONFIG_12: stepSchema.REKART_PHYS_STEP_BOOST_PARAM_PRESENCE_WALL,
      },
      exceed: { minUsable: 10 },
    });
    // While inactive, driveFactor stays 1.0 and SPEED_KMH presence bit (0x2000) stays clear
    let r = stepFrame(150, { throttle: 0, exceed: 0 });
    assert.equal(r.exceed.active, false);
    assert.equal(r.snap.boost.flagsPresent & 0x2000, 0, "inactive Exceed keeps SPEED_KMH absent");
    close(r.snap.boost.driveFactor, 1.0, 1e-6, "inactive Exceed leaves PRESENCE_WALL untouched");
    assert.ok(r.exceed.gauge >= 10, "charged past minUsable");

    // Activate core Exceed -> step_boost_input_build marks speed_present=1 so inst_double x2 applies!
    r = stepFrame(2, { throttle: 1, exceed: 1 });
    assert.equal(r.exceed.active, true);
    assert.notEqual(r.snap.boost.flagsPresent & 0x2000, 0, "active Exceed sets SPEED_KMH present");
    assert.equal(r.snap.boost.partialFlags, 0, "no PARTIAL_INST_DOUBLE_ABSENT");
    close(
      r.snap.boost.driveFactor,
      Math.fround(1.15 * 2.0),
      1e-5,
      "PRESENCE_WALL + core Exceed < 180 km/h still doubles to 2.30",
    );
  });

  await test("NIT #4: dynamics_disabled blocks Exceed activation and latches prev_pressed across unfreeze", () => {
    configureStep({
      state: { VELOCITY_Y: 45 },
      exceed: { minUsable: 10 },
    });
    stepFrame(150, { throttle: 0 }); // gauge = 15 >= 10

    // Freeze and press Exceed -> MUST NOT activate
    writeFlag("DYNAMICS_DISABLED", 1);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    let r = stepFrame(10, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, false, "frozen dynamics_disabled blocks Exceed activation");

    // Unfreeze while STILL holding Exceed -> prev_pressed was latched, so NO spurious rising edge!
    writeFlag("DYNAMICS_DISABLED", 0);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    r = stepFrame(10, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, false, "holding across unfreeze does not fire");

    // Release and press after unfreeze -> activates!
    stepFrame(2, { throttle: 0, exceed: 0 });
    r = stepFrame(2, { throttle: 0, exceed: 1 });
    assert.equal(r.exceed.active, true, "rising edge after unfreeze activates");
  });

  if (failures.length > 0) {
    console.error(`\nFAIL exceed suite: ${passed} passed, ${failures.length} failed`);
    for (const f of failures) {
      console.error(`  - ${f.name}: ${f.error.stack || f.error.message}`);
    }
    process.exit(1);
  }
  console.log(`\nPASS exceed suite: ${passed} checks`);
}

main().catch((error) => {
  console.error("FAIL exceed suite:", error.stack || error.message);
  process.exit(1);
});
