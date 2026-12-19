#!/usr/bin/env node
/*
 * REKART_PHYS modern core -- Speed-Race Multiplayer Rules & Derived Submodes
 * invariant test suite (no runtime track assets required; runs in CI).
 *
 * Covers REKART_PHYS speed-mode semantics:
 *   1. Team Speed FIFO gauge, 1000 ms conversion window (6 -> 0x0E), flash
 *      cadence, slot disable block, Infinite/Grip direct conversion, and
 *      action 3/4 slot firing.
 *   2. Team Speed RankPointTable scoring, retire = table[0], Perfect Game
 *      `maxRank < teamCount`, and AI-stage winner.
 *   3. Multiplayer Catchup drag/steer scales + Charger duration 4-tier scale table
 *      (4-tier distance-delta scale table) + step.c wiring.
 *   4. Charger System state machine + live dynamic charger rate in step.c.
 *   5. Automatic Reset Timers + step.c telemetry & opt-in arming.
 *   6. Derived Speed Submodes: Infinite Booster (`unit == 1.0f` / speedType 4..6),
 *      Grip Speed, No-Collide, LTE Lateral Dash, and GameMode flag decoding.
 *   7. Draft extended config & strict clock.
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
const GRANT = stepSchema.REKART_PHYS_STEP_GRANT_KIND;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

function approx(actual, expected, tol = 1e-5, msg = "") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${msg}: expected ${expected} +- ${tol}, got ${actual}`,
  );
}

function rotZ(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

function smViews(exports) {
  const ptr = exports.rekart_phys_speed_modes_scratch_ptr() >>> 0;
  const words = exports.rekart_phys_speed_modes_scratch_capacity() >>> 0;
  assert.equal(words, 128, "speed_modes scratch capacity is 128 32-bit words (matching mp/gauge)");
  return {
    f32: new Float32Array(exports.memory.buffer, ptr, words),
    u32: new Uint32Array(exports.memory.buffer, ptr, words),
    i32: new Int32Array(exports.memory.buffer, ptr, words),
  };
}

function mpViews(exports) {
  const ptr = exports.rekart_phys_mp_scratch_ptr() >>> 0;
  const words = exports.rekart_phys_mp_scratch_capacity() >>> 0;
  return {
    f32: new Float32Array(exports.memory.buffer, ptr, words),
    u32: new Uint32Array(exports.memory.buffer, ptr, words),
    i32: new Int32Array(exports.memory.buffer, ptr, words),
  };
}

function loadSyntheticFloorTrack(exports) {
  const corners = [
    [-20, -20, -5], [20, -20, -5], [20, 20, -5], [-20, 20, -5],
  ];
  const indices = [0, 1, 2, 0, 2, 3];
  const raw = Buffer.alloc(44 + 204 + corners.length * 20 + indices.length * 4);
  raw.write("KTRK", 0, "ascii");
  raw.writeUInt32LE(2, 4);
  raw.writeUInt32LE(1, 8);
  raw.writeUInt32LE(corners.length, 12);
  raw.writeUInt32LE(2, 16);
  raw.writeFloatLE(-20, 20); raw.writeFloatLE(-20, 24); raw.writeFloatLE(-5, 28);
  raw.writeFloatLE(20, 32); raw.writeFloatLE(20, 36); raw.writeFloatLE(-5, 40);
  raw.write("SM_FLOOR_0", 44, 48, "ascii");
  raw.write("sm_floor", 44 + 96, 96, "ascii");
  raw.writeUInt32LE(1, 44 + 192);
  raw.writeUInt32LE(corners.length, 44 + 196);
  raw.writeUInt32LE(indices.length, 44 + 200);
  let off = 44 + 204;
  for (const c of corners) {
    raw.writeFloatLE(c[0], off); off += 4;
    raw.writeFloatLE(c[1], off); off += 4;
    raw.writeFloatLE(c[2], off); off += 4;
    raw.writeFloatLE(0, off); off += 4;
    raw.writeFloatLE(0, off); off += 4;
  }
  for (const idx of indices) {
    raw.writeUInt32LE(idx, off); off += 4;
  }
  const comp = zlib.deflateRawSync(raw);
  const ktkz = Buffer.alloc(8 + comp.length);
  ktkz.write("KTKZ", 0, "ascii");
  ktkz.writeUInt32LE(raw.length, 4);
  comp.copy(ktkz, 8);
  const sidecar = trackCodec.buildTrackSidecar({
    trackId: "sm_synthetic",
    entry: {
      id: "sm_synthetic",
      ktkz: "tracks/sm_synthetic.ktkz",
      textures: null,
      archive: null,
      meshCount: 1,
      vertexCount: corners.length,
      triangleCount: 2,
      collidableMeshCount: 1,
      bounds: { min: [-20, -20, -5], max: [20, 20, -5] },
      cMin: [0, 0, 0],
      cMax: [0, 0, 0],
      cGroundZ: -5,
      mirrorX: false,
    },
    properties: null,
    meshProperties: [],
    railBlob: null,
    playable: true,
    isDefault: true,
  }).bytes;

  exports.rekart_phys_track_unload();
  const kPtr = exports.rekart_phys_track_ktkz_staging_ptr() >>> 0;
  new Uint8Array(exports.memory.buffer, kPtr, ktkz.length).set(ktkz);
  assert.equal(exports.rekart_phys_track_load_ktkz(kPtr, ktkz.length) >>> 0, 0);
  const sPtr = exports.rekart_phys_track_sidecar_staging_ptr() >>> 0;
  new Uint8Array(exports.memory.buffer, sPtr, sidecar.length).set(sidecar);
  assert.equal(exports.rekart_phys_track_attach_sidecar(sPtr, sidecar.length) >>> 0, 0);
  assert.equal(exports.rekart_phys_track_query_ready() >>> 0, 1);
}

function stepSimpleFrame(exports, {
  dtMs = 16,
  throttle = 1,
  reverse = 0,
  steer = 0,
  drift = 0,
  useContacts = false,
  useQuery = false,
  useScene = false,
} = {}) {
  assert.equal(exports.rekart_phys_input_begin_frame(dtMs, 0) >>> 0, 0);
  assert.equal(exports.rekart_phys_input_set_flag(THROTTLE, throttle ? 1 : 0) >>> 0, 0);
  assert.equal(exports.rekart_phys_input_set_flag(REVERSE, reverse ? 1 : 0) >>> 0, 0);
  assert.equal(exports.rekart_phys_input_set_number(STEER, steer) >>> 0, 0);
  assert.equal(exports.rekart_phys_input_set_flag(DRIFT, drift ? 1 : 0) >>> 0, 0);
  assert.equal(exports.rekart_phys_input_commit_frame() >>> 0, 0);
  if (useQuery) {
    assert.equal(
      exports.rekart_phys_step_frame_query(
        useScene ? (exports.rekart_phys_step_scene_ptr() >>> 0) : 0,
        exports.rekart_phys_input_active_frame_ptr() >>> 0,
        dtMs,
        exports.rekart_phys_step_state_ptr() >>> 0,
        exports.rekart_phys_step_config_ptr() >>> 0,
        exports.rekart_phys_step_query_ptr() >>> 0,
        0,
        exports.rekart_phys_step_snapshot_ptr() >>> 0,
      ) >>> 0,
      0,
    );
  } else {
    assert.equal(
      exports.rekart_phys_step_frame(
        useScene ? (exports.rekart_phys_step_scene_ptr() >>> 0) : 0,
        exports.rekart_phys_input_active_frame_ptr() >>> 0,
        dtMs,
        exports.rekart_phys_step_state_ptr() >>> 0,
        exports.rekart_phys_step_config_ptr() >>> 0,
        useContacts ? (exports.rekart_phys_step_contacts_ptr() >>> 0) : 0,
        useContacts ? (exports.rekart_phys_step_contact_count() >>> 0) : 0,
        0,
        exports.rekart_phys_step_snapshot_ptr() >>> 0,
      ) >>> 0,
      0,
    );
  }
  assert.equal(
    exports.rekart_phys_step_encode(
      exports.rekart_phys_step_snapshot_ptr() >>> 0,
      exports.rekart_phys_step_wire_ptr() >>> 0,
      exports.rekart_phys_step_wire_bytes() >>> 0,
    ) >>> 0,
    0,
  );
  const wire = new Uint8Array(
    exports.memory.buffer,
    exports.rekart_phys_step_wire_ptr() >>> 0,
    exports.rekart_phys_step_wire_bytes() >>> 0,
  ).slice();
  const snap = stepSchema.decodeStepSnapshot(wire);
  return {
    wire,
    snap,
    vel: snap.kart.velocity,
    driftState: snap.drift.state,
    gaugePending: snap.gauge.pending,
    gaugeCommitted: snap.gauge.committed,
    gaugeLastPending: snap.gauge.lastPending,
  };
}

function seedSimpleStep(exports, {
  gaugeCap = 3860,
  pos = [0, 0, 0],
  vel = [0, 30, 0],
  angvel = [0, 0, 0],
  quat = [0, 0, 0, 1],
  right = [-1, 0, 0],
  up = [0, 0, 1],
  forward = [0, 1, 0],
  driftState = 0,
  driftInputActive = 0,
  gaugeSession = 0,
  gaugePending = 0,
  mass = 100,
  forwardAccelForce = 2304,
  grounded = 1,
  reverseSteering = 0,
  wallEventSuppressed = 0,
  contacts = null,
  obstacleCount = 0,
  skipReset = false,
  skipLoad = false,
} = {}) {
  if (!skipReset) {
    assert.equal(exports.rekart_phys_step_reset() >>> 0, 0);
  }
  const io = new Float32Array(
    exports.memory.buffer,
    exports.rekart_phys_step_io_ptr() >>> 0,
    exports.rekart_phys_step_io_floats() >>> 0,
  );
  io.fill(0);
  const writeState = (name, val) => { io[stepSchema.stepStateIoIndex(name)] = val; };
  const writeConfig = (name, val) => { io[stepSchema.stepConfigIoIndex(name)] = val; };
  const writeFlag = (name, val) => { io[stepSchema.stepFlagIoIndex(name)] = val; };
  const writeScene = (name, val) => { io[stepSchema.stepSceneIoIndex(name)] = val; };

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
  writeState("DRIFT_STATE", driftState);
  writeState("DRIFT_INPUT_ACTIVE", driftInputActive);
  writeState("GAUGE_SESSION", gaugeSession);
  writeState("GAUGE_PENDING", gaugePending);

  writeConfig("MASS", mass);
  writeConfig("WEIGHT", mass * 9.8);
  writeConfig("FORWARD_ACCEL_FORCE", forwardAccelForce);
  writeConfig("ACCELERATOR_SCALE", 1);
  writeConfig("DRIFT_ESCAPE_FORCE", 4500);
  writeConfig("DRIFT_BOOST_MUL", 1.4);
  writeConfig("DRAFT_MUL", 1.1);
  writeConfig("AIR_FRICTION", 0);
  writeConfig("DRAG_FACTOR", 0.65);
  writeConfig("DRAG_SCALE", 1);
  writeConfig("DF_MULTIPLIER", 1);
  writeConfig("DRIVE_AXIS_X", forward[0]);
  writeConfig("DRIVE_AXIS_Y", forward[1]);
  writeConfig("DRIVE_AXIS_Z", forward[2]);
  writeConfig("CONTACT_AXIS_X", up[0]);
  writeConfig("CONTACT_AXIS_Y", up[1]);
  writeConfig("CONTACT_AXIS_Z", up[2]);
  writeConfig("MAX_STEER_DEG", 18);
  writeConfig("STEER_CONSTRAINT", 24.61);
  writeConfig("STEER_EXPONENT_SCALE", 1);
  writeConfig("FRONT_GRIP_FACTOR", 5);
  writeConfig("REAR_GRIP_FACTOR", 5);
  writeConfig("GAUGE_CAP", gaugeCap);
  writeConfig("WHEEL_CURVE_A", 2);
  writeConfig("WHEEL_CURVE_B", 0.5);
  writeConfig("BODY_TO_WORLD_00", 1);
  writeConfig("BODY_TO_WORLD_11", 1);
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
  writeConfig("RESERVED_CONFIG_4", 1.494);
  writeConfig("RESERVED_CONFIG_5", 1.8505);
  writeConfig("RESERVED_CONFIG_6", 1.07);
  writeConfig("RESERVED_CONFIG_7", 1.13);
  writeConfig("RESERVED_CONFIG_10", 2920);
  writeFlag("GROUNDED", grounded);
  writeFlag("REVERSE_STEERING", reverseSteering);
  writeFlag("WALL_EVENT_SUPPRESSED", wallEventSuppressed);
  if (contacts && contacts.length > 0) {
    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i];
      const vals = [
        ...(c.normal || [0, 0, 0]),
        ...(c.point || [0, 0, 0]),
        c.depth || 0,
      ];
      for (let k = 0; k < 7; k++) {
        io[stepSchema.stepContactIoIndex(i, k)] = vals[k];
      }
    }
    writeFlag("CONTACT_COUNT", contacts.length);
  }
  if (obstacleCount > 0) {
    writeScene("ACTIVE", 1);
    writeScene("FLAGS", 0);
    writeScene("GROUND_ITEM_OBSTACLE_COUNT", obstacleCount);
  }
  if (!skipLoad) {
    assert.equal(exports.rekart_phys_step_load_io() >>> 0, 0);
  }
}

(async () => {
  if (!fs.existsSync(WASM_PATH)) {
    console.log("SKIP speed-modes: rekart_phys.wasm absent (clean checkout)");
    console.log("PASS REKART_PHYS speed modes & multiplayer rules suite: 0 checks, 1 skipped");
    return;
  }
  const wasm = await WebAssembly.instantiate(fs.readFileSync(WASM_PATH), {});
  const exports = wasm.instance.exports;

  check("1. Team Speed FIFO gauge, 1000ms conversion window (6->0x0E), flash, slot block & firing", () => {
    const v = smViews(exports);
    exports.rekart_phys_team_speed_reset_wasm(2);

    // Grant two normal nitro slots (item 6)
    assert.equal(exports.rekart_phys_team_speed_grant_slot_wasm(6, 0), 1);
    assert.equal(exports.rekart_phys_team_speed_grant_slot_wasm(6, 0), 1);
    assert.equal(exports.rekart_phys_team_speed_grant_slot_wasm(6, 0), 0, "cap=2 rejects 3rd");

    // Enqueue partial ratio 0.4 then full ratio 1.0
    assert.equal(exports.rekart_phys_team_speed_enqueue_ratio_wasm(0.4), 1);
    assert.equal(exports.rekart_phys_team_speed_enqueue_ratio_wasm(1.0), 1);

    // First frame latches anim_start_ms=1000 without advancing gauge
    assert.equal(exports.rekart_phys_team_speed_step_scratch(1000, 0), 0);
    approx(v.f32[0], 0.0, 1e-6, "anchor frame gauge");
    assert.equal(v.u32[1], 2, "queue count stays 2");

    // At 3000 ms (+2000 ms -> step = 2.0 * 0.1 = 0.2 <= 0.4) -> gauge = 0.2
    assert.equal(exports.rekart_phys_team_speed_step_scratch(3000, 0), 0);
    approx(v.f32[0], 0.2, 1e-6, "gauge after 2s at 0.1/s");
    assert.equal(v.u32[1], 2, "still animating head");

    // At 4000 ms (+3000 ms from anchor -> step = 0.3 -> 0.2 + 0.3 = 0.5 > 0.4) -> snaps to 0.4 & pops
    assert.equal(exports.rekart_phys_team_speed_step_scratch(4000, 0), 0);
    approx(v.f32[0], 0.4, 1e-6, "snapped to first target 0.4");
    assert.equal(v.u32[1], 1, "first entry popped");
    assert.equal(v.u32[2], 0, "not converting yet");

    // Anchor second target 1.0 at t=5000, then cross >=1.0 at t=12000 (+7s -> step=0.7 -> 0.4+0.7=1.1 > 1.0)
    assert.equal(exports.rekart_phys_team_speed_step_scratch(5000, 0), 0);
    assert.equal(exports.rekart_phys_team_speed_step_scratch(12000, 0), 1, "full-bar conversion triggered");
    approx(v.f32[0], 0.0, 1e-6, "gauge resets to 0.0f on full bar");
    assert.equal(v.u32[1], 0, "queue empty");
    assert.equal(v.u32[2], 1, "converting=1 (HUD conversion flag)");
    assert.equal(v.u32[4], 2, "converted both slots 6 -> 14");
    assert.equal(v.u32[6], 14, "slot0 is now Team Booster 0x0E");
    assert.equal(v.u32[7], 1, "slot0 disabled during 1000ms window");
    assert.equal(v.u32[8], 14, "slot1 is now Team Booster 0x0E");
    assert.equal(v.u32[9], 1, "slot1 disabled during 1000ms window");
    assert.equal(v.u32[5], 1, "12000 % 200 = 0 < 100 -> flash old icon");

    // R3-11 C-8: convert_start_ms latches on first HUD update (t=12150)
    // Firing blocked while slot_disabled == 1 (12150 <= t < 12150 + 1000)
    assert.equal(exports.rekart_phys_team_speed_step_scratch(12150, 0), 0);
    assert.equal(v.u32[5], 0, "12150 % 200 = 150 >= 100 -> flash new icon");
    assert.equal(exports.rekart_phys_team_speed_step_scratch(13149, 0), 0);
    assert.equal(v.u32[2], 1, "still converting at +999 ms from first HUD latch (12150)");
    assert.equal(exports.rekart_phys_team_speed_fire_slot0_scratch(3000, 4500), 0, "Ctrl blocked during window");

    // Released at t=13150 (+1000 ms from first HUD latch 12150)
    assert.equal(exports.rekart_phys_team_speed_step_scratch(13150, 0), 0);
    assert.equal(v.u32[2], 0, "conversion window ended at +1000 ms from HUD latch");
    assert.equal(v.u32[7], 0, "slot0 re-enabled");
    assert.equal(v.u32[9], 0, "slot1 re-enabled");

    // Fire slot 0 -> Team Booster 0x0E -> action_state=4, duration=4500 ms
    assert.equal(exports.rekart_phys_team_speed_fire_slot0_scratch(3000, 4500), 14);
    assert.equal(v.u32[17], 4, "action_state = 4 for Team Booster");
    approx(v.f32[18], 4500, 1e-6, "duration = team_booster_ms");
    assert.equal(v.u32[19], 14, "slot1 shifted to slot0");

    // Grant normal booster in slot1, fire remaining 0x0E then fire normal 6 -> action=3, 3000 ms
    assert.equal(exports.rekart_phys_team_speed_grant_slot_wasm(6, 0), 1);
    assert.equal(exports.rekart_phys_team_speed_fire_slot0_scratch(3000, 4500), 14);
    assert.equal(exports.rekart_phys_team_speed_fire_slot0_scratch(3000, 4500), 6);
    assert.equal(v.u32[17], 3, "action_state = 3 for Normal Booster");
    approx(v.f32[18], 3000, 1e-6, "duration = normal_booster_ms");

    // Infinite Booster / Team Grip Speed (R3-11 C-8):
    // direct 6 -> 0x0E sets transient converting=1 & slot_disabled=1, cleared on next !draining HUD step,
    // AND still advances queued FIFO targets (H5)
    exports.rekart_phys_team_speed_reset_wasm(2);
    assert.equal(exports.rekart_phys_team_speed_grant_slot_wasm(6, 0), 1);
    assert.equal(exports.rekart_phys_team_speed_enqueue_ratio_wasm(0.3), 1);
    assert.equal(exports.rekart_phys_team_speed_step_scratch(2000, 1), 0);
    assert.equal(v.u32[6], 14, "direct Infinite/Grip conversion to 0x0E");
    assert.equal(v.u32[2], 1, "C-8: transient converting=1 on direct conversion frame");
    assert.equal(v.u32[7], 1, "C-8: transient slot_disabled=1 on direct conversion frame");
    assert.equal(v.u32[1], 1, "FIFO head anchored at t=2000 even when is_infinite_or_grip=1");
    assert.equal(exports.rekart_phys_team_speed_step_scratch(4000, 1), 0);
    assert.equal(v.u32[2], 0, "C-8: next !draining HUD step clears converting");
    assert.equal(v.u32[7], 0, "C-8: next !draining HUD step re-enables slot0");
    approx(v.f32[0], 0.2, 1e-6, "H5: FIFO queue advances at 0.1/s during is_infinite_or_grip=1");
    assert.equal(exports.rekart_phys_team_speed_step_scratch(6000, 1), 0);
    approx(v.f32[0], 0.3, 1e-6, "H5: FIFO head snaps to 0.3 and pops during is_infinite_or_grip=1");
    assert.equal(v.u32[1], 0, "H5: FIFO queue drained to 0");
    assert.equal(exports.rekart_phys_team_speed_fire_slot0_scratch(3000, 4500), 14);
  });

  check("2. Team Speed RankPointTable scoring, retire=table[0], Perfect Game & AI winner", () => {
    const v = smViews(exports);
    // Caller-supplied 9-entry table: [retire=0, 1st=10, 2nd=8, 3rd=6, 4th=5, 5th=4, 6th=3, 7th=2, 8th=1]
    const table = [0, 10, 8, 6, 5, 4, 3, 2, 1];
    v.u32.set(table, 0);

    // 4v4 sweep by Team 1 (ranks 0,1,2,3 finished; Team 2 ranks 4,5,6 finished, rank 7 retired)
    const sweep = [
      [1, 0, 1], [1, 1, 1], [1, 2, 1], [1, 3, 1],
      [2, 4, 1], [2, 5, 1], [2, 6, 1], [2, 7, 0],
    ];
    sweep.forEach(([team, rank, fin], i) => {
      v.u32[16 + i * 3 + 0] = team;
      v.u32[16 + i * 3 + 1] = rank;
      v.u32[16 + i * 3 + 2] = fin;
    });
    assert.equal(exports.rekart_phys_team_speed_score_scratch(8), 1);
    assert.equal(v.u32[64], 10 + 8 + 6 + 5, "team1 points = 29");
    assert.equal(v.u32[65], 4 + 3 + 2 + 0, "team2 points = 9 (retired=0)");
    assert.equal(v.u32[68], 1, "team1 Perfect Game (maxRank 3 < 4)");
    assert.equal(v.u32[69], 0, "team2 not perfect");
    assert.equal(v.u32[70], 1, "team1 wins");
    assert.equal(v.u32[71], 0, "not a tie");

    // Exact tie: Team 1 = 1st(10)+4th(5)=15 vs Team 2 = 2nd(8)+3rd(6)+8th(1)=15
    const tie = [
      [1, 0, 1], [1, 3, 1],
      [2, 1, 1], [2, 2, 1], [2, 7, 1],
    ];
    tie.forEach(([team, rank, fin], i) => {
      v.u32[16 + i * 3 + 0] = team;
      v.u32[16 + i * 3 + 1] = rank;
      v.u32[16 + i * 3 + 2] = fin;
    });
    assert.equal(exports.rekart_phys_team_speed_score_scratch(5), 1);
    assert.equal(v.u32[64], 15);
    assert.equal(v.u32[65], 15);
    assert.equal(v.u32[71], 1, "is_tie == 1");
    assert.equal(v.u32[70], 1, "AI winner defaults to Team 1 when team1 >= team2");

    // R3-11 C-6: IsPerfectGame checks maxRank < teamCount across all members
    // without an extra all_finished gate; a retired racer ranked 3rd in 2v2 has maxRank=3 >= 2 (not perfect),
    // while a retired racer with 0-based rank=1 in 2v2 still yields maxRank=1 < 2 (perfect).
    const retiredRank3 = [
      [1, 0, 1], [1, 3, 0], // member 2 retired at rank 3 -> maxRank 3 >= 2
      [2, 1, 1], [2, 2, 1],
    ];
    retiredRank3.forEach(([team, rank, fin], i) => {
      v.u32[16 + i * 3 + 0] = team;
      v.u32[16 + i * 3 + 1] = rank;
      v.u32[16 + i * 3 + 2] = fin;
    });
    assert.equal(exports.rekart_phys_team_speed_score_scratch(4), 1);
    assert.equal(v.u32[64], 10, "team1 gets 10 + 0 (retired)");
    assert.equal(v.u32[68], 0, "C-6: maxRank 3 >= 2 prevents team1_perfect");
    assert.equal(v.u32[69], 0, "team2 not perfect");

    const retiredRank1 = [
      [1, 0, 1], [1, 1, 0], // checks maxRank < teamCount without all_finished gate
      [2, 2, 1], [2, 3, 1],
    ];
    retiredRank1.forEach(([team, rank, fin], i) => {
      v.u32[16 + i * 3 + 0] = team;
      v.u32[16 + i * 3 + 1] = rank;
      v.u32[16 + i * 3 + 2] = fin;
    });
    assert.equal(exports.rekart_phys_team_speed_score_scratch(4), 1);
    assert.equal(v.u32[64], 10, "team1 gets 10 + 0 (retired)");
    assert.equal(v.u32[68], 1, "C-6: maxRank 1 < 2 -> team1_perfect == 1");
    assert.equal(v.u32[69], 0, "team2 not perfect");
  });

  check("3. Catchup scales & Charger duration 4-tier table", () => {
    const v = smViews(exports);
    // Standalone charger duration 4-tier thresholds
    approx(exports.rekart_phys_charger_duration_scale_from_delta(-5, 1.4), 1.4, 1e-6, "neg delta keeps prev");
    approx(exports.rekart_phys_charger_duration_scale_from_delta(0, 1.4), 1.0, 1e-6, "delta=0 -> 1.0");
    approx(exports.rekart_phys_charger_duration_scale_from_delta(200.9, 1.0), 1.0, 1e-6, "delta<201 -> 1.0");
    approx(exports.rekart_phys_charger_duration_scale_from_delta(201.0, 1.0), 1.2, 1e-6, "delta=201 -> 1.2");
    approx(exports.rekart_phys_charger_duration_scale_from_delta(400.9, 1.0), 1.2, 1e-6, "delta<401 -> 1.2");
    approx(exports.rekart_phys_charger_duration_scale_from_delta(401.0, 1.0), 1.4, 1e-6, "delta=401 -> 1.4");
    approx(exports.rekart_phys_charger_duration_scale_from_delta(700.9, 1.0), 1.4, 1e-6, "delta<701 -> 1.4");
    approx(exports.rekart_phys_charger_duration_scale_from_delta(701.0, 1.0), 1.8, 1e-6, "delta=701 -> 1.8");

    // Leader stays 1.0/1.0 and preserves prev_charger_scale
    assert.equal(exports.rekart_phys_mp_catchup_eval_scratch(1000, 100, 1, 1, 1.4), 1);
    approx(v.f32[64], 0.0, 1e-6, "leader delta=0");
    approx(v.f32[65], 1.0, 1e-6, "leader drag_scale=1.0");
    approx(v.f32[66], 1.0, 1e-6, "leader steer_scale=1.0");
    approx(v.f32[67], 1.4, 1e-6, "leader preserves prev_charger_scale");

    // Variant 0: delta = 250 -> dragScale = 1 - 250/500 (capped 0.1 -> 0.9), steerScale = 0.95, chargerScale = 1.2
    assert.equal(exports.rekart_phys_mp_catchup_eval_scratch(500, 250, 0, 0, 1.0), 1);
    approx(v.f32[65], 0.9, 1e-6, "v0 drag_scale");
    approx(v.f32[66], 0.95, 1e-6, "v0 steer_scale");
    approx(v.f32[67], 1.2, 1e-6, "v0 charger_scale at 250");

    // Variant 1: delta = 400 (>=300) -> dragScale = 1 - (0.1 + 400/16000) = 0.875, steerScale = 0.95, chargerScale = 1.2
    assert.equal(exports.rekart_phys_mp_catchup_eval_scratch(600, 200, 0, 1, 1.0), 1);
    approx(v.f32[65], 0.875, 1e-6, "v1 drag_scale at delta=400");
    approx(v.f32[66], 0.95, 1e-6, "v1 steer_scale at delta=400");
    approx(v.f32[67], 1.2, 1e-6, "v1 charger_scale at delta=400 (<401)");

    // Variant 1 at delta = 800 -> drag_scale = 0.85, charger_scale = 1.8
    assert.equal(exports.rekart_phys_mp_catchup_eval_scratch(1000, 200, 0, 1, 1.0), 1);
    approx(v.f32[65], 0.85, 1e-6, "v1 drag_scale floor 0.85");
    approx(v.f32[67], 1.8, 1e-6, "v1 charger_scale at delta=800 (>=701)");

    // Invalid variant rejected
    assert.equal(exports.rekart_phys_mp_catchup_eval_scratch(100, 0, 0, 2, 1.0), 0);
  });

  check("4. Charger System state machine & dynamic state_field integration in step.c", () => {
    const v = smViews(exports);
    assert.equal(exports.rekart_phys_charger_engine_eligible(9), 1, "engine 9 eligible");
    assert.equal(exports.rekart_phys_charger_engine_eligible(8), 0);
    assert.equal(exports.rekart_phys_charger_engine_eligible(10), 0);

    assert.equal(exports.rekart_phys_charger_duration_ms(10000, 1.0), 10000);
    assert.equal(exports.rekart_phys_charger_duration_ms(10000, 1.2), 12000);
    assert.equal(exports.rekart_phys_charger_duration_ms(10000, 1.4), 14000);
    assert.equal(exports.rekart_phys_charger_duration_ms(10000, 1.8), 18000);
    assert.equal(exports.rekart_phys_charger_duration_ms(0, 1.8), 1, "clamped min 1 ms");

    exports.rekart_phys_charger_reset_wasm(1);
    exports.rekart_phys_charger_set_rate_wasm(1.4);

    // Suppressed (charger_suppressed=1) and non-3/4 actions do not advance gate_state/use_count (M7)
    assert.equal(exports.rekart_phys_charger_on_booster_scratch(3, 1, 3, 10000, 1000), 0);
    assert.equal(exports.rekart_phys_charger_on_booster_scratch(2, 0, 3, 10000, 1000), 0);
    assert.equal(v.u32[85], 0, "gate_state still 0");

    // 3 boosters (normal 3, team 4, normal 3) trigger activation with duration 14000 ms
    assert.equal(exports.rekart_phys_charger_on_booster_scratch(3, 0, 3, 10000, 1000), 0);
    assert.equal(v.u32[84], 1, "use_count=1");
    assert.equal(exports.rekart_phys_charger_on_booster_scratch(4, 0, 3, 10000, 2000), 0);
    assert.equal(v.u32[84], 2, "use_count=2");
    assert.equal(exports.rekart_phys_charger_on_booster_scratch(3, 0, 3, 10000, 3000), 1, "3rd booster activates");
    assert.equal(v.u32[81], 1, "slot_active=1");
    assert.equal(v.u32[82], 17000, "slot_expiry_ms = 3000 + 14000");
    assert.equal(v.u32[83], 1, "use_total=1");
    assert.equal(v.u32[84], 0, "use_count cleared to 0");

    // Booster used while active increments gate_state but NOT use_count
    assert.equal(exports.rekart_phys_charger_on_booster_scratch(3, 0, 3, 10000, 5000), 0);
    assert.equal(v.u32[85], 4, "gate_state=4");
    assert.equal(v.u32[84], 0, "use_count stays 0 while slot_active==1");

    // Expiry strictly greater: now == slot_expiry_ms stays active, now == slot_expiry_ms + 1 releases
    assert.equal(exports.rekart_phys_charger_tick_scratch(17000), 0);
    assert.equal(v.u32[81], 1, "still active at exact slot_expiry_ms");
    assert.equal(exports.rekart_phys_charger_tick_scratch(17001), 1, "releases at slot_expiry_ms + 1");
    assert.equal(v.u32[81], 0, "slot_active=0");
    assert.equal(v.u32[82], 0, "slot_expiry_ms=0");
    assert.equal(v.u32[83], 1, "use_total preserved across release");

    // Live step.c dynamic charger rate via rekart_phys_step_apply_catchup_delta & rekart_phys_step_set_charger_config
    exports.rekart_phys_step_reset();
    approx(exports.rekart_phys_step_slot_consume_charger(), 1.0, 1e-6, "default charger rate = 1.0f");
    assert.equal(exports.rekart_phys_step_set_charger_config(1, 2, 10000, 1.25, 50.0, 1.0), 0);
    assert.equal(exports.rekart_phys_step_apply_catchup_delta(1000, 200, 0, 1), 0);
    approx(exports.rekart_phys_step_slot_consume_charger(), 1.8, 1e-6, "catchup delta=800 updates step charger rate to 1.8f");
    assert.equal(exports.rekart_phys_step_slot_consume_seed(0, 0, 0, 2, 2), 0);
    assert.equal(exports.rekart_phys_step_slot_consume_try(), 1, "slot_consume applies with dynamic charger_scale");
    const scPtr = exports.rekart_phys_step_slot_consume_ptr();
    const sc = new Float32Array(exports.memory.buffer, scPtr, exports.rekart_phys_step_slot_consume_floats());
    assert.equal(sc[0], 1, "step slot_consume slot_active=1");
    assert.equal(sc[8], 18000, "step slot_consume cooldown_ms = 10000 * 1.8 = 18000");
  });

  check("5. Automatic Reset Timers (wall, obstacle, squish, stage stuck)", () => {
    const v = smViews(exports);
    exports.rekart_phys_auto_reset_reset_wasm();

    // wall_low_s > 1.0s
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(0.5, 1, 1, 0, 0), 0);
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(0.5, 1, 1, 0, 0), 0, "exactly 1.0s does not trigger");
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(0.01, 1, 1, 0, 0), 1, ">1.0s triggers E28");
    assert.equal(v.u32[99], 1, "e34_flag=1");
    assert.equal(v.u32[103], 1, "reason=WALL_LOW");
    // Stage tick consumes e34 immediately
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(5000, 0, 0, 1, 0, 0, 0, 0), 1);
    assert.equal(v.u32[99], 0, "auto-reset latch cleared by stage poll");

    // Clear on non-hit tick, then test wall_other_s (hit_wall && !wall_low_hit)
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(0.01, 0, 0, 0, 0), 0);
    approx(v.f32[96], 0.0, 1e-6, "E28 cleared");
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(1.01, 1, 0, 0, 0), 1, ">1.0s triggers E2C");
    assert.equal(v.u32[103], 2, "reason=WALL_OTHER");
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(5100, 0, 0, 1, 0, 0, 0, 0), 1);

    // obstacle timer > 0.4f
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(0.4, 0, 0, 1, 0), 0, "0.4s does not trigger");
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(0.01, 0, 0, 1, 0), 1, ">0.4s triggers E30");
    assert.equal(v.u32[103], 3, "reason=OBSTACLE");
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(5200, 0, 0, 1, 0, 0, 0, 0), 1);

    // Squish instant reset (delay = 2000 ms, reset flag = 1)
    assert.equal(exports.rekart_phys_auto_reset_substep_scratch(0.002, 0, 0, 0, 1), 1);
    assert.equal(v.u32[100], 2000, "squish_delay_ms = 2000");
    assert.equal(v.u32[103], 4, "reason=SQUISH");
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(5300, 0, 0, 1, 0, 0, 0, 0), 1);

    // Stage 2000 ms stuck timer: arms on accel, clears on |v|^2 > 1.0 or stun, fires at > 2000 ms
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(10000, 1, 0, 1, 0, 0.5, 0, 0), 0);
    assert.equal(v.u32[101], 10000, "stuck_start_ms armed");
    // Moving > 1.0 clears timer
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(11500, 1, 0, 1, 0, 1.5, 0, 0), 0);
    assert.equal(v.u32[101], 0, "speed_sq > 1.0 clears stuck timer");
    // Re-arm at 12000, stun_a=1 clears
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(12000, 0, 1, 1, 0, 0.0, 0, 0), 0);
    assert.equal(v.u32[101], 12000, "arms on brake_gt_0 too");
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(13000, 0, 1, 1, 0, 0.0, 1, 0), 0);
    assert.equal(v.u32[101], 0, "stun_a clears stuck timer");
    // Re-arm at 14000, stays armed at 16000 (not strictly >), triggers at 16001
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(14000, 1, 0, 1, 0, 1.0, 0, 0), 0);
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(16000, 1, 0, 1, 0, 1.0, 0, 0), 0, "exact +2000ms does not fire");
    assert.equal(exports.rekart_phys_auto_reset_stage_tick_scratch(16001, 1, 0, 1, 0, 1.0, 0, 0), 1, ">2000ms fires stuck reset");
    assert.equal(v.u32[103], 5, "reason=STAGE_STUCK");

    // H3: live rekart_phys_step_frame tests for wall_low_s (hard, even when wall_event_suppressed=1),
    // wall_other_s (soft-only), obstacle_s (incoming obstacle), and obstacle press squish
    // 5a) Hard wall contact (|nz|=0 < 0.65, incoming) increments wall_low_s
    //     unconditionally (independent of wall_event_suppressed)
    seedSimpleStep(exports, {
      vel: [0, 20, 0],
      wallEventSuppressed: 1,
      contacts: [{ normal: [0, -1, 0], point: [0, 1, 0], depth: 0.2 }],
    });
    assert.equal(exports.rekart_phys_step_set_auto_reset_enabled(1) >>> 0, 0);
    stepSimpleFrame(exports, { dtMs: 2, throttle: 1, useContacts: true });
    let arPtr = exports.rekart_phys_step_auto_reset_ptr() >>> 0;
    let ar = new Float32Array(exports.memory.buffer, arPtr, exports.rekart_phys_step_auto_reset_floats() >>> 0);
    approx(ar[0], 0.002, 1e-6, "H3 hard wall contact increments wall_low_s by dt=0.002 even when state_field suppressed");
    assert.equal(ar[1], 0.0, "H3 hard wall contact keeps wall_other_s == 0");

    // 5b) Soft-only contact (|nz|=1 >= 0.65, incoming) clears wall_low_s & increments wall_other_s
    seedSimpleStep(exports, {
      vel: [0, 0, -5],
      contacts: [{ normal: [0, 0, 1], point: [0, 0, 0], depth: 0.1 }],
      skipReset: true,
    });
    stepSimpleFrame(exports, { dtMs: 2, throttle: 0, useContacts: true });
    arPtr = exports.rekart_phys_step_auto_reset_ptr() >>> 0;
    ar = new Float32Array(exports.memory.buffer, arPtr, exports.rekart_phys_step_auto_reset_floats() >>> 0);
    assert.equal(ar[0], 0.0, "H3 soft-only contact clears wall_low_s to 0");
    approx(ar[1], 0.002, 1e-6, "H3 soft-only contact increments wall_other_s by dt=0.002");

    // 5c) Obstacle press squish & incoming obstacle_s via rekart_phys_step_frame_query
    loadSyntheticFloorTrack(exports);
    seedSimpleStep(exports, { pos: [0, 0, 0], vel: [0, 0, -5], obstacleCount: 1 });
    assert.equal(exports.rekart_phys_step_set_auto_reset_enabled(1) >>> 0, 0);
    const obsPtr = exports.rekart_phys_ground_query_obstacle_ptr() >>> 0;
    /* Downward-facing underside of a descending press block (normal = (0,0,-1))
       so relative velocity rel = vel - obs_vel*1.618 = (0,0,+92.08) is incoming (dot < 0). */
    new Float32Array(exports.memory.buffer, obsPtr, 9).set([
      -3, -3, 0.7,
      0, 3, 0.7,
      3, -3, 0.7,
    ]);
    const obsMetaPtr = exports.rekart_phys_ground_query_obstacle_meta_ptr() >>> 0;
    new Float32Array(exports.memory.buffer, obsMetaPtr, 4).set([0, 0, -60, 1]);
    assert.equal(exports.rekart_phys_step_set_ground_obstacle_meta(1) >>> 0, 0);
    const qPtr = exports.rekart_phys_step_query_ptr() >>> 0;
    const qWords = exports.rekart_phys_step_query_words() >>> 0;
    const qU32 = new Uint32Array(exports.memory.buffer, qPtr, qWords);
    const qF32 = new Float32Array(exports.memory.buffer, qPtr, qWords);
    qU32.fill(0);
    qU32[stepSchema.stepQueryIoIndex("QUERY_MAGIC")] = stepSchema.REKART_PHYS_STEP_QUERY_MAGIC;
    qU32[stepSchema.stepQueryIoIndex("QUERY_FLAGS")] =
      stepSchema.REKART_PHYS_STEP_QUERY_FLAG_ENABLED | stepSchema.REKART_PHYS_STEP_QUERY_FLAG_SOURCE_TRACK;
    qU32[stepSchema.stepQueryIoIndex("QUERY_SCENE_GENERATION")] = exports.rekart_phys_track_scene_generation() >>> 0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_COLLISION_SCALE_X")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_COLLISION_SCALE_Y")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_0")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_1")] = 1.0;
    qF32[stepSchema.stepQueryIoIndex("QUERY_RAY_SCALE_2")] = 0.7;
    assert.equal(exports.rekart_phys_step_load_query() >>> 0, 0);
    stepSimpleFrame(exports, { dtMs: 2, throttle: 0, useQuery: true, useScene: true });
    arPtr = exports.rekart_phys_step_auto_reset_ptr() >>> 0;
    ar = new Float32Array(exports.memory.buffer, arPtr, exports.rekart_phys_step_auto_reset_floats() >>> 0);
    approx(ar[2], 0.002, 1e-6, "H3 incoming obstacle contact increments obstacle_s (state_field) by dt=0.002");
    assert.equal(ar[3], 1, "H3 obstacle press sets auto_reset e34_flag=1");
    assert.equal(ar[4], 2000, "H3 obstacle press sets squish_delay_ms=2000");
    assert.equal(ar[7], 4, "H3 obstacle press sets last_reason=SQUISH (4)");
    assert.equal(exports.rekart_phys_step_auto_reset_stage_tick(1000, 0, 0, 1, 0, 0, 0) >>> 0, 1, "H3 stage tick consumes squish reset");
    exports.rekart_phys_track_unload();
  });

  check("6. Derived Speed Submodes: Infinite, Grip, No-Collide, LTE Lateral Dash & step.c hooks", () => {
    const v = smViews(exports);

    // Infinite booster predicate & GameMode flag decoder
    assert.equal(exports.rekart_phys_speed_mode_is_infinite(0, 3860), 0);
    assert.equal(exports.rekart_phys_speed_mode_is_infinite(3, 3860), 0);
    assert.equal(exports.rekart_phys_speed_mode_is_infinite(4, 3860), 1, "speedType 4 = Infinite");
    assert.equal(exports.rekart_phys_speed_mode_is_infinite(6, 3860), 1, "speedType 6 = Infinite");
    assert.equal(exports.rekart_phys_speed_mode_is_infinite(7, 3860), 0);
    assert.equal(exports.rekart_phys_speed_mode_is_infinite(0, 1.0), 1, "unit==1.0f = Infinite");

    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x01), 0, "SpeedIndi");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x03), 1, "SpeedTeam");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x30), 2, "SpeedIndiGrip");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x31), 3, "SpeedTeamGrip");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x26), 4, "SpeedIndiShadow");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x27), 5, "SpeedTeamShadow");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x2E), 8, "lteIndi");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x2F), 9, "lteTeam");
    assert.equal(exports.rekart_phys_speed_mode_flags_for_game_mode(0x20), 0, "closed_GiantSpeedIndi has no active flags");

    // LTE Lateral Dash pure unit test
    // C1: explicit lte spec factor (e.g. 2.0f, NOT forwardAccelForce); C2: is_drifting; H4: restore_accel
    exports.rekart_phys_lte_dash_reset_wasm();
    assert.equal(exports.rekart_phys_lte_dash_trigger_wasm(1, 1000, 0, 0), 0, "blocked when race inactive");
    assert.equal(exports.rekart_phys_lte_dash_trigger_wasm(1, 1000, 1, 0), 1, "triggers +X dash");
    // Identity rotation in scratch[0..8]
    v.f32.set([1, 0, 0, 0, 1, 0, 0, 0, 1], 0);
    // Arming tick transitions 0 -> 1, sets clear_accel=1, zero force
    assert.equal(exports.rekart_phys_lte_dash_step_scratch(0.01, 2.0, 980, 0, 0, 0), 0);
    assert.equal(v.u32[115], 1, "dash_state=1");
    assert.equal(v.u32[117], 1, "clear_accel=1");
    assert.equal(v.u32[121], 0, "restore_accel=0 on arming");
    // Cannot re-trigger while dash_state != 0
    assert.equal(exports.rekart_phys_lte_dash_trigger_wasm(-1, 2000, 1, 0), 0);
    // First active tick at elapsed=0: profile=1.0, base=2.0*980=1960, steer=0 -> local_x=1960
    assert.equal(exports.rekart_phys_lte_dash_step_scratch(0.3, 2.0, 980, 0, 0, 0), 1);
    approx(v.f32[112], 1960, 1e-2, "C1: LTE dash t=0 force X uses lte_spec_factor * mass_g");
    // At elapsed=0.3: profile = 1 - (0.3/0.6)*1.2 = 0.4; with flag64c=1 (1.5x), is_drifting=1 (0.05x), steer=+1 (2x):
    // local_x = 0.4 * (1960 * 1.5) * 0.05 * 2 = 117.6
    assert.equal(exports.rekart_phys_lte_dash_step_scratch(0.3, 2.0, 980, 1, 1, 1.0), 1);
    approx(v.f32[112], 117.6, 1e-2, "C2: LTE dash t=0.3 force with 64c + is_drifting(0.05x) + steerAssist(2x)");
    // Next tick pushes elapsed=0.61 > 0.6 -> completes, clears dash_state, signals clear_action=1 AND restore_accel=1
    assert.equal(exports.rekart_phys_lte_dash_step_scratch(0.01, 2.0, 980, 0, 0, 0), 0);
    assert.equal(v.u32[115], 0, "dash_state cleared to 0");
    assert.equal(v.u32[118], 1, "clear_action=1 on completion");
    assert.equal(v.u32[120], 1, "completions=1");
    assert.equal(v.u32[121], 1, "H4: restore_accel=1 on completion");
    // 250 ms cooldown check (last trigger was t=1000 -> t=1249 rejected, t=1250 accepted)
    assert.equal(exports.rekart_phys_lte_dash_trigger_wasm(-1, 1249, 1, 0), 0, "cooldown <250ms rejected");
    assert.equal(exports.rekart_phys_lte_dash_trigger_wasm(-1, 1250, 1, 0), 1, "cooldown >=250ms accepted");

    // Rotate LTE force by 90 deg around Z -> col0(R) = (0, 1, 0) -> force along +Y (negated for state 2)
    v.f32.set(rotZ(Math.PI / 2), 0);
    exports.rekart_phys_lte_dash_step_scratch(0.01, 2.0, 100, 0, 0, 0); // arm state 2
    assert.equal(exports.rekart_phys_lte_dash_step_scratch(0.01, 2.0, 100, 0, 0, 0), 1);
    approx(v.f32[112], 0.0, 1e-3, "rotated force X ~ 0");
    approx(v.f32[113], -200.0, 1e-2, "rotated force Y = -200");

    // Live step.c hooks: Grip Speed (M9), Infinite Booster, Catchup, LTE dash (C1/C2/H4), Auto-Reset
    // 1) M9: Grip Speed latch survives rekart_phys_step_load_io() with DRIFT_LOCK=0 and suppresses drift
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [0, 30, 0] });
    const normalDriftRes = stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 1, drift: 1 });
    assert.equal(normalDriftRes.snap.drift.inputActive, true, "control: without grip mode, drift key activates inputActive");
    assert.equal(exports.rekart_phys_step_reset() >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_grip_mode(1) >>> 0, 0);
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [0, 30, 0], skipReset: true }); // load_io sets config.drift_lock=0
    const gripRes = stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 1, drift: 1 });
    assert.equal(gripRes.snap.drift.inputActive, false, "M9: grip mode latch survives step_load_io and suppresses drift inputActive");
    assert.equal(gripRes.driftState, 0, "M9: grip mode latch keeps driftState == 0");

    // 2) Infinite booster overrides gauge cap to 1.0f (unit==1.0f) -> instant pending=1.0 & full grant on commit
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [12, 30, 0], driftState: 2, gaugeSession: 1 });
    assert.equal(exports.rekart_phys_step_set_infinite_booster(1) >>> 0, 0);
    const infDrift = stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 1, drift: 1 });
    assert.equal(infDrift.driftState, 2, "stays in active drift at vx=12");
    approx(infDrift.gaugePending, 1.0, 1e-6, "infinite booster unit==1 sets pending = 1.0f immediately");
    // Straighten lateral slip (vx=0.2) & release drift -> 2->3 settle commits pending=1.0 -> committed=1.0 & lastCommit=1.0
    seedSimpleStep(exports, {
      gaugeCap: 3860,
      vel: [0.2, 30, 0],
      driftState: 2,
      gaugeSession: 1,
      gaugePending: infDrift.gaugePending,
    });
    assert.equal(exports.rekart_phys_step_set_infinite_booster(1) >>> 0, 0);
    const infCommit = stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 0, drift: 0 });
    assert.equal(infCommit.driftState, 3, "drift exits 2->3 on low lateral slip");
    approx(infCommit.gaugeCommitted, 1.0, 1e-6, "infinite booster commits 1.0f");
    assert.equal(exports.rekart_phys_step_grant_gauge_item() >>> 0, 1, "infinite booster grants full nitro item");
    const consumedCommit = exports.rekart_phys_step_consume_last_drift_commit();
    approx(consumedCommit, 1.0, 1e-6, "consume_last_drift_commit reads last drift commit == 1.0f");
    assert.equal(exports.rekart_phys_step_consume_last_drift_commit(), 0, "consume_last_drift_commit clears latch");

    // 2b) Catchup live step wiring propagates drag_scale (drag_scale) & steer_exponent_scale (steer_scale) into snapshot
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [0, 30, 0] });
    assert.equal(exports.rekart_phys_step_apply_catchup_delta(600, 200, 0, 1) >>> 0, 0);
    const cuRes = stepSimpleFrame(exports, { dtMs: 10, throttle: 1, steer: 0, drift: 0 });
    approx(cuRes.snap.kart.groundedDragScale, 0.875, 1e-6, "step snapshot drag_scale == 0.875");
    approx(cuRes.snap.kart.steerExponentScale, 0.95, 1e-6, "step snapshot steer_exponent_scale == 0.95");

    // 3) C1 + H4: LTE default lte_spec=0.0f does NOT explode vx, clears accel on arming, restores accel on completion
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [0, 20, 0] });
    const normalDrive = stepSimpleFrame(exports, { dtMs: 10, throttle: 1, steer: 0, drift: 0 });
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [0, 20, 0] });
    assert.equal(exports.rekart_phys_step_set_lte_mode(1) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_trigger_lte_dash(1) >>> 0, 1);
    const lteDefault = stepSimpleFrame(exports, { dtMs: 10, throttle: 1, steer: 0, drift: 1 });
    assert.equal(lteDefault.snap.drift.inputActive, false, "LTE mode suppresses drift inputActive");
    assert.equal(lteDefault.driftState, 0, "LTE mode suppresses drift state");
    approx(lteDefault.vel[0], 0.0, 1e-5, "C1: default lte_spec=0.0f injects 0 lateral force (never forwardAccelForce)");
    assert.ok(
      lteDefault.vel[1] < normalDrive.vel[1] - 0.1,
      `H4: arming clears accel (lte vy=${lteDefault.vel[1]} < normal vy=${normalDrive.vel[1]})`,
    );
    // Advance past 0.6s duration (31 * 20ms = 620ms) with throttle held -> completion restores accel
    let prevVy = lteDefault.vel[1];
    let afterComplete = lteDefault;
    for (let f = 0; f < 32; f++) {
      prevVy = afterComplete.vel[1];
      afterComplete = stepSimpleFrame(exports, { dtMs: 20, throttle: 1, steer: 0, drift: 0 });
    }
    const postComplete = stepSimpleFrame(exports, { dtMs: 20, throttle: 1, steer: 0, drift: 0 });
    assert.ok(
      postComplete.vel[1] > afterComplete.vel[1] + 0.1,
      `H4: completion restores accel (vy ${afterComplete.vel[1]} -> ${postComplete.vel[1]}, prev=${prevVy})`,
    );

    // 3b) C1 + C2 + H4: explicit lte spec factor, reverse_steering sign flip, is_drifting (0.05x), airborne live state->right
    const runLteProbe = ({
      spec86c = 2.0,
      steer = 0,
      reverseSteering = 0,
      driftInputActive = 0,
      grounded = 1,
      vel = [0, -20, 0],
      angvel = [0, 0, 0],
      quat = [1, 0, 0, 0],
      right = [1, 0, 0],
      forward = [0, -1, 0],
      up = [0, 0, 1],
    } = {}) => {
      seedSimpleStep(exports, {
        gaugeCap: 3860,
        vel,
        angvel,
        quat,
        right,
        forward,
        up,
        grounded,
        reverseSteering,
        driftInputActive,
      });
      assert.equal(exports.rekart_phys_step_set_lte_mode(1) >>> 0, 0);
      assert.equal(exports.rekart_phys_step_set_lte_spec(spec86c) >>> 0, 0);
      assert.equal(exports.rekart_phys_step_trigger_lte_dash(1) >>> 0, 1);
      // 1st substep (2ms) arms dash_state=1; remaining 4 substeps (8ms) apply lateral dash force
      return stepSimpleFrame(exports, { dtMs: 10, throttle: 1, steer, drift: 0 });
    };
    const lteNeutral = runLteProbe({ spec86c: 2.0, steer: 0, grounded: 0, vel: [0, 0, 0] });
    const lteSteerAssist = runLteProbe({ spec86c: 2.0, steer: 1, reverseSteering: 0, grounded: 0, vel: [0, 0, 0] });
    const lteRevSteer = runLteProbe({ spec86c: 2.0, steer: 1, reverseSteering: 1, grounded: 0, vel: [0, 0, 0] });
    const lteGroundedNeutral = runLteProbe({ spec86c: 2.0, steer: 0, grounded: 1, vel: [0, -20, 0], driftInputActive: 0 });
    const lteDrifting = runLteProbe({ spec86c: 2.0, steer: 0, grounded: 1, vel: [0, -20, 0], driftInputActive: 1 });
    assert.ok(lteNeutral.vel[0] > 0.1 && lteNeutral.vel[0] < 1.0, `C1: bounded vx with lte_spec=2.0 (got ${lteNeutral.vel[0]})`);
    approx(
      lteSteerAssist.vel[0],
      lteNeutral.vel[0] * 2.0,
      1e-3,
      `H4: steer=+1 with reverseSteering=0 gives exact 2x assist (${lteSteerAssist.vel[0]} vs ${lteNeutral.vel[0]})`,
    );
    approx(
      lteRevSteer.vel[0],
      lteNeutral.vel[0],
      1e-3,
      "H4: reverseSteering=1 flips steer sign so +1 steer gets no 2x assist",
    );
    assert.ok(
      lteDrifting.vel[0] > 0.0 && lteDrifting.vel[0] < lteGroundedNeutral.vel[0] * 0.1,
      `C2: is_drifting (state_field) scales LTE dash by 0.05x (${lteDrifting.vel[0]} vs ${lteGroundedNeutral.vel[0]})`,
    );
    // Airborne (grounded=0) live state->right rotation: right-handed 90-deg Z rotation
    // (col0=right=[0,1,0], col1=-forward=[-1,0,0], col2=up=[0,0,1], det=+1) while
    // config.body_to_world stays stale identity -> dash accelerates purely along +Y!
    const lteAirRotated = runLteProbe({
      spec86c: 2.0,
      steer: 0,
      grounded: 0,
      vel: [0, 0, 0],
      right: [0, 1, 0],
      forward: [1, 0, 0],
      up: [0, 0, 1],
    });
    approx(lteAirRotated.vel[0], 0.0, 1e-4, "H4: airborne live state->right=(0,1,0) applies 0 force along X (ignores stale identity body_to_world)");
    assert.ok(
      lteAirRotated.vel[1] > 0.1 && lteAirRotated.vel[1] < 1.0,
      `H4: airborne live state->right=(0,1,0) accelerates along +Y (got vy=${lteAirRotated.vel[1]})`,
    );
    // Airborne yaw spin: starting at identity right=[1,0,0], forward=[0,-1,0] with angvel_z=+20 rad/s
    // rotates live state->right toward +Y mid-air while body_to_world remains identity -> non-zero +Y force!
    const lteAirSpin = runLteProbe({
      spec86c: 2.0,
      steer: 0,
      grounded: 0,
      vel: [0, 0, 0],
      angvel: [0, 0, 20],
      right: [1, 0, 0],
      forward: [0, -1, 0],
      up: [0, 0, 1],
    });
    assert.ok(
      lteAirSpin.vel[1] > 0.01,
      `H4: airborne yaw spin rotates live state->right into +Y across substeps (got vy=${lteAirSpin.vel[1]})`,
    );

    const lteIoPtr = exports.rekart_phys_step_lte_dash_ptr() >>> 0;
    const lteIo = new Float32Array(exports.memory.buffer, lteIoPtr, exports.rekart_phys_step_lte_dash_floats() >>> 0);
    assert.equal(lteIo[0], 1, "lte_mode=1");
    assert.equal(lteIo[1], 1, "dash dash_state transitioned to 1");
    assert.ok(lteIo[3] > 0, "dash elapsed advanced");

    // 4) Auto-Reset live step stage tick (stationary accel > 2000ms triggers stuck reset)
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [0, 0, 0] });
    assert.equal(exports.rekart_phys_step_set_auto_reset_enabled(1) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_auto_reset_stage_tick(1000, 1, 0, 1, 0, 0, 0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_auto_reset_stage_tick(3000, 1, 0, 1, 0, 0, 0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_auto_reset_stage_tick(3001, 1, 0, 1, 0, 0, 0) >>> 0, 1);
    const arPtr = exports.rekart_phys_step_auto_reset_ptr() >>> 0;
    const ar = new Float32Array(exports.memory.buffer, arPtr, exports.rekart_phys_step_auto_reset_floats() >>> 0);
    assert.equal(ar[6], 1, "auto_reset total_resets == 1");
    assert.equal(ar[7], 5, "auto_reset last_reason == STAGE_STUCK (5)");
  });

  check("7. Draft extended config, strict native clock & activation/expiry parity (M8)", () => {
    const v = mpViews(exports);
    const runDraftEx = (localPos, speedKmh, reset, draftTick, nowMs, peerPos, peerFwd, cfg) => {
      v.f32.set(localPos, 0);
      v.f32[3] = speedKmh;
      v.u32[4] = reset ? 1 : 0;
      v.i32[5] = draftTick;
      v.f32.set(peerPos, 6);
      v.f32.set(peerFwd, 9);
      v.u32[12] = 1;
      // Extended config at words 72..77
      v.f32[72] = cfg.area;
      v.u32[73] = cfg.maxPoints;
      v.u32[74] = cfg.slipstreamMs;
      v.f32[75] = cfg.lowSpeedKmh;
      v.u32[76] = cfg.gapMs;
      v.u32[77] = cfg.strictNativeClock ? 1 : 0;
      const active = exports.rekart_phys_mp_draft_step_ex_scratch(1, nowMs);
      return {
        active,
        draftActiveFlag: v.u32[64],
        chargingVisual: v.u32[65],
        hitThisFrame: v.u32[66],
        chargeStartMs: v.u32[67],
        draftStartMs: v.u32[68],
        trailLen: v.u32[71],
      };
    };

    // Strict clock: charge_start_ms starts 0 -> blocked when now_ms < 0 + gapMs (3000)
    exports.rekart_phys_mp_draft_reset();
    const nativeCfg = { area: 6.0, maxPoints: 5, slipstreamMs: 2500, lowSpeedKmh: 100.0, gapMs: 3000, strictNativeClock: true };
    runDraftEx([0, 3, 0], 120, false, 2000, 1000, [0, 0, 0], [0, 1, 0], nativeCfg);
    let d = runDraftEx([0, 3, 0], 120, false, 2000, 2999, [0, 7, 0], [0, 1, 0], nativeCfg);
    assert.equal(d.hitThisFrame, 1);
    assert.equal(d.chargingVisual, 0, "strict native clock blocks charging while now_ms < 3000");
    d = runDraftEx([0, 3, 0], 120, false, 2000, 3000, [0, 7, 0], [0, 1, 0], nativeCfg);
    assert.equal(d.chargingVisual, 1, "strict native clock allows charging at now_ms == 3000");

    // XML fallback defaults: area=5.0, slipstream=2000, lowSpeed=50, gap=1000
    exports.rekart_phys_mp_draft_reset();
    const xmlCfg = { area: 5.0, maxPoints: 5, slipstreamMs: 2000, lowSpeedKmh: 50.0, gapMs: 1000, strictNativeClock: true };
    runDraftEx([0, 2, 0], 60, false, 1500, 1000, [0, 0, 0], [0, 1, 0], xmlCfg);
    d = runDraftEx([0, 2, 0], 60, false, 1500, 1200, [0, 5.5, 0], [0, 1, 0], xmlCfg);
    assert.equal(d.trailLen, 2, "area=5.0 samples at dist 5.5 (>5.0, <6.0)");
    assert.equal(d.chargingVisual, 1, "lowSpeed=50 accepts 60 km/h and gap=1000 accepts t=1200");
    // M8 activation frame (now=3201 > 1200 + 2000): return=1 & draftStartMs=3201, while draftActiveFlag=0
    d = runDraftEx([0, 2, 0], 60, false, 1500, 3201, [0, 5.5, 0], [0, 1, 0], xmlCfg);
    assert.equal(d.active, 1, "M8 activation frame: return == 1");
    assert.equal(d.draftStartMs, 3201, "M8 activation frame: draft_start_ms latched");
    assert.equal(d.draftActiveFlag, 0, "M8 activation frame: state_field draft_active == 0");
    // Mid-active frame (now=4000 <= 3201 + 1500): both return==1 and draftActiveFlag==1
    d = runDraftEx([0, 2, 0], 60, false, 1500, 4000, [0, 5.5, 0], [0, 1, 0], xmlCfg);
    assert.equal(d.active, 1, "M8 active frame: return == 1");
    assert.equal(d.draftActiveFlag, 1, "M8 active frame: state_field draft_active == 1");
    // M8 expiry frame (now=4702 > 3201 + 1500): draftActiveFlag==1 on expiry frame, draftStartMs cleared & return==0
    d = runDraftEx([0, 2, 0], 60, false, 1500, 4702, [0, 5.5, 0], [0, 1, 0], xmlCfg);
    assert.equal(d.draftActiveFlag, 1, "M8 expiry frame: state_field draft_active == 1");
    assert.equal(d.draftStartMs, 0, "M8 expiry frame: draft_start_ms cleared to 0");
    assert.equal(d.active, 0, "M8 expiry frame: return == 0");
  });

  check("7b. Draft stable peer-slot trails: array reorder / peer leave / slot reuse isolation", () => {
    const v = mpViews(exports);
    const ORIGIN = 0x40000000;
    const cfg = { area: 6.0, maxPoints: 5, slipstreamMs: 2500, lowSpeedKmh: 100.0, gapMs: 3000 };
    const PEER_BASE = 6;
    const PEER_STRIDE = 7;
    const run = (localPos, nowMs, peers) => {
      v.u32.fill(0, 0, 224);
      v.f32.set(localPos, 0);
      v.f32[3] = 120;
      v.u32[4] = 0;
      v.i32[5] = 2000;
      peers.forEach((p, i) => {
        const b = PEER_BASE + i * PEER_STRIDE;
        v.f32.set(p.pos, b);
        v.f32.set(p.fwd || [0, 1, 0], b + 3);
        v.u32[b + 6] = p.interactable === false ? 0 : 1;
        v.u32[79 + i] = p.slot;
      });
      v.f32[72] = cfg.area;
      v.u32[73] = cfg.maxPoints;
      v.u32[74] = cfg.slipstreamMs;
      v.f32[75] = cfg.lowSpeedKmh;
      v.u32[76] = cfg.gapMs;
      v.u32[77] = 1;
      v.u32[78] = 1; // stable-slot mode
      const ret = exports.rekart_phys_mp_draft_step_ex_scratch(peers.length, nowMs);
      const trail = (slot) => {
        const b = 96 + slot * 16;
        const count = v.u32[b] >>> 0;
        const points = [];
        for (let k = 0; k < count; k += 1) {
          points.push([v.f32[b + 1 + k * 3], v.f32[b + 2 + k * 3], v.f32[b + 3 + k * 3]]);
        }
        return { count, points };
      };
      return {
        ret,
        hit: v.u32[66],
        chargingVisual: v.u32[65],
        peer0TrailLen: v.u32[71],
        trail,
      };
    };

    exports.rekart_phys_mp_draft_reset();
    let r = run([0, -2, 0], ORIGIN, [
      { slot: 1, pos: [0, 0, 0] },
      { slot: 3, pos: [100, 0, 0] },
    ]);
    assert.equal(r.hit, 0, "trail with a single node cannot hit");
    assert.equal(r.chargingVisual, 0);
    assert.equal(r.trail(1).count, 1);
    assert.equal(r.trail(3).count, 1);
    approx(r.trail(1).points[0][1], 0, 1e-6, "slot 1 initial point");
    approx(r.trail(3).points[0][0], 100, 1e-6, "slot 3 initial point");

    // Reorder peer array: slot 3 first, slot 1 second. Trails must stay on slots.
    r = run([0, 3, 0], ORIGIN + 50, [
      { slot: 3, pos: [100, 7, 0] },
      { slot: 1, pos: [0, 7, 0] },
    ]);
    assert.equal(r.hit, 1);
    assert.equal(r.chargingVisual, 1, "strict native clock accepts nonzero origin clock");
    assert.equal(r.trail(1).count, 2, "slot 1 keeps its own trail after array reorder");
    assert.equal(r.trail(3).count, 2, "slot 3 keeps its own trail after array reorder");
    approx(r.trail(1).points[1][1], 7, 1e-6, "slot 1 newest point");
    approx(r.trail(3).points[1][0], 100, 1e-6, "slot 3 newest point");

    // Peer leave: slot 1 absent -> its trail is cleared; slot 3 persists.
    r = run([0, 3, 0], ORIGIN + 100, [
      { slot: 3, pos: [100, 14, 0] },
    ]);
    assert.equal(r.trail(1).count, 0, "absent slot trail cleared");
    assert.equal(r.trail(3).count, 3, "present slot trail retained");
    assert.equal(r.peer0TrailLen, 3, "peer0_trail_len reports first present peer slot");

    // New peer joins reusing slot 1: must start clean (no inherited points).
    r = run([0, 3, 0], ORIGIN + 150, [
      { slot: 1, pos: [50, 50, 0] },
      { slot: 3, pos: [100, 14, 0] },
    ]);
    assert.equal(r.trail(1).count, 1, "new peer in reused slot starts with one fresh point");
    approx(r.trail(1).points[0][0], 50, 1e-6, "fresh slot 1 point x");
    approx(r.trail(1).points[0][1], 50, 1e-6, "fresh slot 1 point y");
    assert.equal(r.trail(3).count, 3, "unrelated slot 3 unaffected by slot 1 join");
  });

  check("8. L13: 0-ULP single-player invariance before/after toggling all submodes off", () => {
    const commitNeutralInput = () => {
      assert.equal(exports.rekart_phys_input_begin_frame(0, 0) >>> 0, 0);
      assert.equal(exports.rekart_phys_input_set_flag(THROTTLE, 0) >>> 0, 0);
      assert.equal(exports.rekart_phys_input_set_flag(REVERSE, 0) >>> 0, 0);
      assert.equal(exports.rekart_phys_input_set_number(STEER, 0) >>> 0, 0);
      assert.equal(exports.rekart_phys_input_set_flag(DRIFT, 0) >>> 0, 0);
      assert.equal(exports.rekart_phys_input_commit_frame() >>> 0, 0);
    };
    assert.equal(exports.rekart_phys_step_reset() >>> 0, 0);
    commitNeutralInput();
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [4, 28, 0], driftState: 2, gaugeSession: 1, skipReset: true });
    const baseline = stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 0.75, drift: 1 });

    // Enable and exercise every submode, then disable/restore back to neutral defaults WITHOUT step_reset
    assert.equal(exports.rekart_phys_step_set_grip_mode(1) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_infinite_booster(1) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_lte_mode(1) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_lte_spec(2.0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_trigger_lte_dash(1) >>> 0, 1);
    assert.equal(exports.rekart_phys_step_set_auto_reset_enabled(1) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_apply_catchup_delta(800, 100, 0, 1) >>> 0, 0);
    stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 0.75, drift: 1 });

    // Toggle all submodes explicitly off via setters (no step_reset!) and re-seed via load_io
    assert.equal(exports.rekart_phys_step_set_grip_mode(0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_infinite_booster(0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_lte_mode(0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_lte_spec(0.0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_auto_reset_enabled(0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_catchup_scales(1.0, 1.0) >>> 0, 0);
    assert.equal(exports.rekart_phys_step_set_charger_duration_scale(1.0) >>> 0, 0);

    commitNeutralInput();
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [4, 28, 0], driftState: 2, gaugeSession: 1, skipReset: true });
    const afterToggleNoReset = stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 0.75, drift: 1 });
    assert.equal(
      Buffer.compare(Buffer.from(baseline.wire), Buffer.from(afterToggleNoReset.wire)),
      0,
      "L13: RKST wire bytes must be 0-ULP bit-identical after toggling all submodes off (without step_reset)",
    );

    // Also verify after full rekart_phys_step_reset
    seedSimpleStep(exports, { gaugeCap: 3860, vel: [4, 28, 0], driftState: 2, gaugeSession: 1 });
    const afterReset = stepSimpleFrame(exports, { dtMs: 16, throttle: 1, steer: 0.75, drift: 1 });
    assert.equal(
      Buffer.compare(Buffer.from(baseline.wire), Buffer.from(afterReset.wire)),
      0,
      "L13: RKST wire bytes must be 0-ULP bit-identical after step_reset",
    );
  });

  console.log(`\nPASS REKART_PHYS speed modes & multiplayer rules suite: ${passed} checks`);
})();
