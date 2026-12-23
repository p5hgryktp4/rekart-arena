#!/usr/bin/env node
/*
 * dev-only step/snapshot wiring test (ABI 7, RKST v2).
 *
 * Scope: the `rekart_phys_step_frame` wiring:
 *   - RKST v2 course/lap/timer, surface-event and rail-registration groups;
 *   - the course timer configure/arm/frame-advance lifecycle through the
 *     step (`rekart_phys_step_course_*` + the RKST v2 course group);
 *   - caller-supplied surface payloads applied at the surface-event
 *     block (JM/DJ/DF/vertical gate);
 *   - rail registration/blob/clamp-permission snapshot fields and the
 *     registration guard (no clamp without the explicit registration);
 *   - step reset (tire slip/gauge/course/surface scratch) without clearing
 *     caller rail registration;
 *   - RKST v2 round-trip/null semantics, explicit v1 rejection and
 *     determinism.
 *
 * NOT covered / not claimed: REKART_PHYS course graph/gate crossing (the lap
 * counter stays the course module's 2004 PROXY), the S19 contact/trigger
 * source (the caller selects the payload), BS/MR dynamics, the real REKART_PHYS
 * rail registration writer, product integration or old/new parity.
 *
 * Clean checkout: `rekart_phys/build/rekart_phys.wasm` absent -> SKIP, exit 0.
 * Test-only path override: REKART_PHYS_MODERN_WASM_PATH.
 *
 * Run: node test-rekart-phys-modern-step-wiring.js
 */
"use strict";
const __WEBCLIENT_DIR__ = require("path").resolve(__dirname, "..", "..");

const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const WEB_ROOT = __WEBCLIENT_DIR__;
const REKART_PHYS_ROOT = path.join(WEB_ROOT, "rekart_phys");
const WASM_PATH = process.env.REKART_PHYS_MODERN_WASM_PATH
  ? path.resolve(process.env.REKART_PHYS_MODERN_WASM_PATH)
  : path.join(REKART_PHYS_ROOT, "build", "rekart_phys.wasm");
const ASSETS = path.join(WEB_ROOT, "public", "assets");
const TRACKS_PATH = path.join(ASSETS, "tracks.json");
const SURFACES_PATH = path.join(ASSETS, "track-surfaces.json");

const stepSchema = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-step.js"));
const inputSchema = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-input.js"));
const railBlob = require(path.join(WEB_ROOT, "public", "engine", "rekart-phys-rail-blob.js"));

const OK = 0;
const INVALID_ARGUMENT = 1;

const RAIL_REGISTRATION_NONE = 0;
const RAIL_REGISTRATION_REGISTERED = 1;
const RAIL_REGISTRATION_STALE = 2;
const RAIL_CLAMP_MIN = 1;

const COURSE_FLAG_GATE_CROSSING_BLOCKED = 0x4;
const COURSE_FLAG_LAP_PROGRESS_PROXY = 0x8;
const COURSE_FLAG_TIMER_START_RELEASE = 0x20;
const COURSE_CUE_GO = 0x8;

const SURFACE_EVENT_JM_REPLACE = 1;
const SURFACE_EVENT_JM_IMPULSE = 2;
const SURFACE_EVENT_DJ_REPLACE = 3;
const SURFACE_EVENT_DJ5_IMPULSE = 4;
const SURFACE_EVENT_MZ = 5;
const SURFACE_EVENT_DF = 6;
const SURFACE_EVENT_BH_REPLACE = 7;
const SURFACE_BLOCKED_VERTICAL_GATE = 2;

const SURFACE_CODE_JM = 1;
const SURFACE_CODE_DJ = 2;
const SURFACE_CODE_BS = 5;
const SURFACE_CODE_MZ = 3;
const SURFACE_CODE_DF = 4;
const SURFACE_CODE_OTHER = 7;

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

function u32(value) {
  return value >>> 0;
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function close(actual, expected, tolerance, label) {
  if (!(Math.abs(actual - expected) <= tolerance)) {
    throw new Error(
      `${label}: ${actual} vs ${expected} (|delta| ${Math.abs(actual - expected)} > ${tolerance})`,
    );
  }
}

function closeVec(actual, expected, tolerance, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < actual.length; i++) {
    close(actual[i], expected[i], tolerance, `${label}[${i}]`);
  }
}

async function main() {
  if (!fs.existsSync(WASM_PATH)) {
    console.log("SKIP step wiring: rekart_phys.wasm absent (clean checkout)");
    console.log("PASS step wiring suite: 0 checks, 1 skipped");
    return;
  }

  const wasmBytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;

  const REQUIRE_ASSETS =
    process.argv.includes("--require-assets") || process.env.REKART_REQUIRE_ASSETS === "1";
  let passed = 0;
  let skipped = 0;
  const failures = [];

  async function test(name, fn) {
    try {
      const result = await fn();
      if (result === "skip") {
        skipped += 1;
        console.log(`SKIP ${name}`);
        return;
      }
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
    writeState("ORIENTATION_W", 1);
    writeState("RIGHT_X", 1);
    writeState("UP_Z", 1);
    writeState("FORWARD_Y", 1);
    writeState("POSITION_X", options.position ? options.position[0] : 0);
    writeState("POSITION_Y", options.position ? options.position[1] : 0);
    writeState("POSITION_Z", options.position ? options.position[2] : 0);
    writeState("VELOCITY_X", options.velocity ? options.velocity[0] : 0);
    writeState("VELOCITY_Y", options.velocity ? options.velocity[1] : 0);
    writeState("VELOCITY_Z", options.velocity ? options.velocity[2] : 0);
    writeState("TIME_MS", options.timeMs || 0);
    writeState("DRIFT_STATE",
      options.driftState !== undefined ? options.driftState : 1);
    writeState("TIRE_SLIP_LON", options.tireSlipLon || 0);
    writeState("TIRE_SLIP_LAT", options.tireSlipLat || 0);

    writeConfig("MASS", options.mass !== undefined ? options.mass : 100);
    writeConfig("WEIGHT", 980);
    writeConfig("ACCELERATOR_SCALE", 1);
    writeConfig("STEER_EXPONENT_SCALE", 1);
    writeConfig("DRAG_SCALE", options.dragScale !== undefined ? options.dragScale : 1);
    writeConfig("DF_MULTIPLIER", 1);
    writeConfig("MAX_STEER_DEG", 30);
    writeConfig("STEER_CONSTRAINT", 100);
    writeConfig("GAUGE_CAP", 3710);
    writeConfig("WHEEL_CURVE_A", 2);
    writeConfig("WHEEL_CURVE_B", 0.5);
    writeConfig("BODY_TO_WORLD_00", 1);
    writeConfig("BODY_TO_WORLD_11", 1);
    writeConfig("BODY_TO_WORLD_22", 1);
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

    if (options.scene) {
      writeScene("ACTIVE", 1);
      writeScene("FLAGS", options.scene.flags || 0);
      writeScene("RAIL_MESH_INDEX", options.scene.railMeshIndex || 0);
      writeScene("RAIL_MIN_SPEED", options.scene.railMinSpeed || 0);
      writeScene("RAIL_MAX_SPEED", options.scene.railMaxSpeed || 0);
    } else {
      writeScene("ACTIVE", 0);
    }
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "load step IO");
  }

  function stageCrossing(advance) {
    writeExtras("FLAGS", stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING);
    writeExtras("START_LINE_ADVANCE", advance);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), OK, "load extras");
  }

  function stageSurface(request, options = {}) {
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
    const status = u32(ex.rekart_phys_step_load_extras());
    if (options.expectOk !== false) {
      assert.equal(status, OK, "load extras");
    }
    return status;
  }

  function stageSurfaceList(requests, options = {}) {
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
    const status = u32(ex.rekart_phys_step_load_extras());
    if (options.expectOk !== false) {
      assert.equal(status, OK, "load extras list");
    }
    return status;
  }

  function clearExtras() {
    writeExtras("FLAGS", 0);
    writeExtras("START_LINE_ADVANCE", 0);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), OK, "clear extras");
  }

  function commitInput(dtMs, finished = 0) {
    assert.equal(u32(ex.rekart_phys_input_begin_frame(dtMs, finished)), OK,
      `input begin ${dtMs}`);
    assert.equal(u32(ex.rekart_phys_input_set_flag(THROTTLE, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(REVERSE, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_number(STEER, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(DRIFT, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_commit_frame()), OK, "input commit");
  }

  function runStep(dtMs, options = {}) {
    const scenePtr = options.scene
      ? u32(ex.rekart_phys_step_scene_ptr())
      : 0;
    const status = u32(ex.rekart_phys_step_frame(
      scenePtr,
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

  function frame(dtMs, options = {}) {
    commitInput(dtMs, options.finished || 0);
    return runStep(dtMs, options);
  }

  function wireOf(result) {
    assert.equal(result.status, OK, "frame status");
    assert.ok(result.wire, "wire present");
    return result.wire;
  }

  function configureCourse(options = {}) {
    const words = new Uint32Array(
      ex.memory.buffer,
      u32(ex.rekart_phys_step_course_config_ptr()),
      u32(ex.rekart_phys_step_course_config_words()),
    );
    words[0] = options.present !== undefined ? options.present : 1;
    words[1] = options.lapCount !== undefined ? options.lapCount : 3;
    words[2] = options.lapSource !== undefined ? options.lapSource : 1;
    words[3] = options.markers || 0;
    words[4] = options.reverseMarkers || 0;
    words[5] = options.checkpointMarkers || 0;
    words[6] = options.courseGates !== undefined ? options.courseGates : 1;
    words[7] = options.gateGeometry || 0;
    return u32(ex.rekart_phys_step_course_config_apply(
      options.raceLaps !== undefined ? options.raceLaps : 0,
      options.raceLapsPresent !== undefined ? options.raceLapsPresent : 0,
    ));
  }

  function armCourse(goPresent, goMs) {
    return u32(ex.rekart_phys_step_course_arm_at(goPresent, goMs));
  }

  /* ------------------------------ rail ---------------------------------- */

  function loadRailBlob(bytes) {
    const pointer = u32(ex.rekart_phys_rail_staging_ptr());
    const capacity = u32(ex.rekart_phys_rail_staging_capacity());
    assert.ok(bytes.length > 0 && bytes.length <= capacity,
      `rail blob ${bytes.length} > staging ${capacity}`);
    new Uint8Array(ex.memory.buffer, pointer, bytes.length).set(bytes);
    return u32(ex.rekart_phys_rail_load_blob(pointer, bytes.length));
  }

  function syntheticRailBlob() {
    const point = (x) => [x, 0, 0, 1, 0, 0, 0, 0, 1];
    return railBlob.buildRailGateBlob({
      trackId: "p128e-step-wiring",
      entries: {
        Rail: { gate: true, polylines: [[point(0), point(100)]] },
      },
    }).bytes;
  }

  function syntheticOfficialRailBlob() {
    /* a minimal official graph far from the base pose.  It stays in
     * OFFICIAL state so the step runs the rail frame loop, but the kart never
     * crosses its gate, so the per-frame rail counter delta is 0. */
    const path = [
      [1000, 0, 0, 1, 0, 0, 0, 0, 1],
      [1001, 0, 0, 1, 0, 0, 0, 0, 1],
    ];
    return railBlob.buildRailGateBlob({
      trackId: "p280-go-edge",
      entries: {},
      graph: {
        graphFlags: railBlob.REKART_PHYS_RAIL_GRAPH_FLAG_PRESENT,
        graphVersion: 8,
        edgeBinding: "target-gate",
        startElementId: 0,
        finishElementId: 0,
        elements: [{
          id: 0,
          name: "start",
          path,
          next: [],
          prev: [],
          parent: null,
          roadIndex: 0,
          childIndex: 0,
          surface: null,
          surfaceBinding: null,
          meshEntry: null,
          gate: {
            triA: [[999.5, -1, -1], [999.5, 1, -1], [999.5, 0, 1]],
            triB: [[1000.5, -1, -1], [1000.5, 1, -1], [1000.5, 0, 1]],
            tangent: [1, 0, 0],
          },
          finishGate: false,
          length: 1,
        }],
      },
      graphMode: "official",
    }).bytes;
  }

  /* ------------------------------ tests --------------------------------- */

  await test("boundary: ABI 7 / status 56 / RKST v3 / new step exports", () => {
    assert.equal(u32(ex.rekart_phys_abi_version()), 7);
    assert.equal(u32(ex.rekart_phys_input_schema_version()), 1);
    assert.equal(u32(ex.rekart_phys_snapshot_schema_version()), 1);
    assert.equal(u32(ex.rekart_phys_core_status()), 56,
      "core status is ...-action-state-step-query-rail-factor-caller-owned-ground-query-grants-ground-f-action-lifetime-suspension-item-consume-exact-element-surface-repeat-skip-step-ground-drift-attach-surface-payload-nitro-boost-gauge-attach-proxy-return2-attach-dist-body-axis-refresh-gauge-item-grant-release-drive-start-item-inventory-max-air-drift-exit-ground-state3-exit-gauge-full-lock-edge-official-state1-only-contact-normal-basis-airborne-damping-gate-suspension-load-transfer-suspension-reset-seed-official-rail-element-graph-official-rail-gate-sweep-rail-surface-bind-rail-per-frame-gate-rail-counter-start-rail-edge-gate");
    for (const name of [
      "rekart_phys_step_frame",
      "rekart_phys_step_encode",
      "rekart_phys_step_reset",
      "rekart_phys_step_io_ptr",
      "rekart_phys_step_load_io",
      "rekart_phys_step_load_extras",
      "rekart_phys_step_extras_ptr",
      "rekart_phys_step_course_config_ptr",
      "rekart_phys_step_course_config_words",
      "rekart_phys_step_course_config_apply",
      "rekart_phys_step_course_arm_at",
      "rekart_phys_drift_effect_event",
    ]) {
      assert.equal(typeof ex[name], "function", `missing export ${name}`);
    }
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_VERSION, 3);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES, 40);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_FIELD_COUNT, 145);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_COMPONENT_COUNT, 170);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_WIRE_BYTES, 720);
    assert.equal(stepSchema.REKART_PHYS_STEP_SNAPSHOT_PRESENCE_BITS, 160);
    assert.equal(u32(ex.rekart_phys_step_wire_bytes()),
      stepSchema.REKART_PHYS_STEP_SNAPSHOT_WIRE_BYTES);
    assert.equal(u32(ex.rekart_phys_step_io_floats()),
      stepSchema.REKART_PHYS_STEP_IO_FLOATS);
    assert.equal(u32(ex.rekart_phys_step_course_config_words()), 8);
  });

  await test("RKST v3 codec: round-trip, v2 compatibility, null groups, v1/unknown rejection", () => {
    baseScenario();
    const result = frame(0);
    const snapshot = result.snapshot;
    assert.equal(snapshot.version, 3);
    assert.equal(snapshot.course.configured, null);
    assert.equal(snapshot.surface.requested, null);
    assert.equal(snapshot.rail.registrationState, null);
    assert.equal(snapshot.boost.actionState, null);

    const synthetic = JSON.parse(JSON.stringify(snapshot));
    synthetic.course = {
      configured: true,
      lapTarget: 3,
      lapTargetSource: 3,
      lap: 1,
      advance: 1,
      lapCompleted: false,
      lapStartMs: 2,
      bestLapMs: null,
      raceTimeMs: 2,
      finalTimeMs: null,
      finished: false,
      released: true,
      countdownStage: 4,
      countdownRemainingMs: 0,
      cueFlags: 8,
      flags: 0x2c,
      trackPresent: true,
      trackLapCount: 3,
      trackLapSource: 1,
      markers: 1,
      reverseMarkers: 0,
      checkpointMarkers: 0,
      courseGates: 1,
      gateGeometryAvailable: false,
      displayTimeMs: 2,
      markersTotal: 1,
      crossingIgnored: false,
      crossingAdvance: 1,
    };
    synthetic.surface = {
      requested: 1,
      applied: 1,
      verticalBlocked: 0,
      valid: 1,
      dfApplied: 0,
      state6Requested: 1,
      lastKind: 1,
      lastBlocked: 0,
      lastCode: 1,
      lastMesh: 7,
      lastVelocity: [0, 10, 0],
      lastVelocityDelta: null,
      lastForce: null,
      lastDragScale: null,
      lastParam: 0,
      lastAnimState: 15,
      lastAnimMs: 1000,
      lastState6: true,
      lastCooldownMs: 300,
      lastFlags: 0x1e1,
    };
    const wire = stepSchema.encodeStepSnapshot(synthetic);
    const decoded = stepSchema.decodeStepSnapshot(wire);
    assert.equal(decoded.version, 3);
    assert.equal(decoded.course.lap, 1);
    assert.equal(decoded.course.bestLapMs, null);
    assert.equal(decoded.course.finalTimeMs, null);
    assert.equal(decoded.surface.lastVelocity[1], 10);
    assert.equal(decoded.surface.lastVelocityDelta, null);
    assert.equal(decoded.surface.lastDragScale, null);
    const again = stepSchema.decodeStepSnapshot(
      stepSchema.encodeStepSnapshot(decoded),
    );
    assert.deepEqual(again, decoded);

    /* Frozen v2 remains decodable: 124/147/628, no boost fields. */
    const v2wire = stepSchema.encodeStepSnapshot(synthetic, { version: 2 });
    assert.equal(v2wire.length, stepSchema.REKART_PHYS_STEP_SNAPSHOT_V2_WIRE_BYTES);
    const v2decoded = stepSchema.decodeStepSnapshot(v2wire);
    assert.equal(v2decoded.version, 2);
    assert.equal(v2decoded.course.lap, 1);
    assert.deepEqual(v2decoded.boost, {});

    const v1 = new Uint8Array(wire);
    new DataView(v1.buffer).setUint16(6, 1, true);
    assert.throws(() => stepSchema.decodeStepSnapshot(v1), /v1 wire is not supported/);
    const unknown = new Uint8Array(wire);
    new DataView(unknown.buffer).setUint16(6, 4, true);
    assert.throws(() => stepSchema.decodeStepSnapshot(unknown),
      /unsupported schema version 4/);
  });

  await test("RKST v3 u32 domain: 0xFFFFFF accepted, 2^24 rejected, ABSENT -> null", () => {
    /* No-sidecar course: the absent sentinel 0xFFFFFFFF must decode as
       the cleared presence bit (null), not as 4294967296. */
    baseScenario();
    assert.equal(configureCourse({ present: 0 }), OK,
      "configure with no sidecar");
    assert.equal(armCourse(0, 0), OK, "arm substitute");
    let result = frame(2);
    let course = result.snapshot.course;
    assert.equal(course.configured, true);
    assert.equal(course.trackPresent, false);
    assert.equal(course.courseGates, null,
      "absent sentinel is null, not 0xFFFFFFFF");
    assert.equal(course.lapTarget, 3);
    assert.equal(course.lapTargetSource, 4, "client default");

    /* Largest exact u32 value is representable and decodes. */
    baseScenario();
    assert.equal(configureCourse({
      lapCount: 0xFFFFFF,
      lapSource: 1,
    }), OK, "0xFFFFFF lap target");
    result = frame(0);
    assert.equal(result.snapshot.course.lapTarget, 0xFFFFFF);

    /* Above the float32-exact domain is rejected before the timer mutates. */
    baseScenario();
    assert.equal(configureCourse({
      lapCount: 0x1000000,
      lapSource: 1,
    }), INVALID_ARGUMENT, "2^24 lap target rejected");
    result = frame(0);
    assert.equal(result.snapshot.course.configured, null,
      "rejected configure left the timer reset");

    /* The JS encoder refuses to produce an undecodable u32 wire. */
    const synthetic = JSON.parse(JSON.stringify(result.snapshot));
    synthetic.course = {
      configured: true,
      lapTarget: 0x1000000,
      lapTargetSource: 1,
      lap: 0,
      advance: 0,
      lapCompleted: false,
      lapStartMs: 0,
      bestLapMs: null,
      raceTimeMs: 0,
      finalTimeMs: null,
      finished: false,
      released: false,
      countdownStage: 0,
      countdownRemainingMs: 0,
      cueFlags: 0,
      flags: 0,
      trackPresent: false,
      trackLapCount: 0,
      trackLapSource: 0,
      markers: 0,
      reverseMarkers: 0,
      checkpointMarkers: 0,
      courseGates: null,
      gateGeometryAvailable: false,
      displayTimeMs: 0,
      markersTotal: 0,
      crossingIgnored: false,
      crossingAdvance: null,
    };
    assert.throws(() => stepSchema.encodeStepSnapshot(synthetic),
      /wire domain/);

    /* Surface diagnostic mesh: -1 flat sentinel -> null; 0xFFFFFF is legal. */
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      meshIndex: stepSchema.REKART_PHYS_STEP_SURFACE_MESH_ABSENT,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    });
    result = frame(2);
    assert.equal(result.snapshot.surface.lastMesh, null,
      "ABSENT mesh index is null");
    assert.equal(result.snapshot.surface.lastKind, SURFACE_EVENT_JM_REPLACE);

    /* Typed C extras: literal 0xFFFFFFFF is the sentinel and must also
       decode as null.  This writes the documented 4-byte-aligned dev struct
       (magic, flags, advance, count, then request0). */
    baseScenario();
    {
      const ptr = u32(ex.rekart_phys_step_extras_ptr());
      const dv = new DataView(ex.memory.buffer);
      dv.setUint32(ptr + 0, stepSchema.REKART_PHYS_STEP_EXTRAS_MAGIC, true);
      dv.setUint32(ptr + 4, stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE, true);
      dv.setInt32(ptr + 8, 0, true);
      dv.setUint32(ptr + 12, 1, true);
      dv.setUint32(ptr + 16, SURFACE_CODE_JM, true);
      dv.setUint32(ptr + 20, stepSchema.REKART_PHYS_STEP_MESH_INDEX_ABSENT, true);
      dv.setFloat32(ptr + 24, 0, true);
      dv.setFloat32(ptr + 28, 0, true);
      dv.setFloat32(ptr + 32, 1, true);
      dv.setUint32(ptr + 36, SURFACE_EVENT_JM_REPLACE, true);
      dv.setFloat32(ptr + 40, 0, true);
      dv.setFloat32(ptr + 44, 10, true);
      dv.setFloat32(ptr + 48, 0, true);
      dv.setFloat32(ptr + 52, 0, true);
    }
    result = frame(2);
    assert.equal(result.snapshot.surface.lastMesh, null,
      "typed 0xFFFFFFFF ABSENT mesh is null");
    assert.equal(result.snapshot.surface.applied, 1);

    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      meshIndex: 0xFFFFFF,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    });
    result = frame(2);
    assert.equal(result.snapshot.surface.lastMesh, 0xFFFFFF);

    baseScenario();
    const meshStatus = stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      meshIndex: 0x1000000,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    }, { expectOk: false });
    assert.equal(meshStatus, INVALID_ARGUMENT,
      "2^24 mesh index rejected by the flat transport");
  });

  await test("real 372 B v1 wire is rejected as v1, not as truncated", () => {
    const v1 = new Uint8Array(372);
    const view = new DataView(v1.buffer);
    view.setUint32(0, stepSchema.REKART_PHYS_STEP_SNAPSHOT_MAGIC_U32, true);
    view.setUint16(4, 7, true);
    view.setUint16(6, 1, true); /* schema version 1 */
    view.setUint32(8, 68, true);
    view.setUint32(12, 85, true);
    view.setUint32(24, 340, true);
    assert.throws(
      () => stepSchema.decodeStepSnapshot(v1),
      /v1 wire is not supported/,
    );
  });

  await test("course timer: configure/arm/frame advance, lap/finish/freeze through the step", () => {
    baseScenario();
    assert.equal(configureCourse({
      lapCount: 1,
      lapSource: 1,
      markers: 1,
      courseGates: 1,
    }), OK, "course configure");
    assert.equal(armCourse(1, 0), OK, "course arm explicit GO=0 (immediate release)");

    stageCrossing(1);
    let result = frame(2);
    let course = result.snapshot.course;
    assert.equal(course.configured, true);
    assert.equal(course.released, true);
    assert.equal(course.lap, 1);
    assert.equal(course.advance, 1);
    assert.equal(course.raceTimeMs, 2);
    assert.equal(course.crossingAdvance, 1);
    assert.equal(course.crossingIgnored, false);
    assert.equal(course.bestLapMs, null, "best lap is null before a completed lap");
    assert.equal(course.finalTimeMs, null, "final time is null before finish");
    assert.equal(course.countdownStage, 4);
    assert.equal(course.cueFlags & COURSE_CUE_GO, COURSE_CUE_GO);
    assert.equal(course.lapTargetSource, 3, "sidecar default lap source");
    assert.ok((course.flags & COURSE_FLAG_GATE_CROSSING_BLOCKED) !== 0);
    assert.ok((course.flags & COURSE_FLAG_LAP_PROGRESS_PROXY) !== 0);
    assert.ok((course.flags & COURSE_FLAG_TIMER_START_RELEASE) !== 0);
    assert.equal(u32(ex.rekart_phys_step_snapshot_course_crossing_present()), 1,
      "C snapshot course_crossing_present is set when the crossing exists");

    stageCrossing(1);
    result = frame(2);
    course = result.snapshot.course;
    assert.equal(course.lap, 2);
    assert.equal(course.lapCompleted, true);
    assert.equal(course.bestLapMs, 4,
      "lap 1 started at the GO-edge 0 ms, so this lap spans the full 4 ms");
    assert.equal(course.finished, true);
    assert.equal(course.finalTimeMs, 4);
    assert.equal(course.raceTimeMs, 4);

    stageCrossing(1);
    result = frame(2);
    course = result.snapshot.course;
    assert.equal(course.crossingIgnored, true, "crossing after finish is ignored");
    assert.equal(course.raceTimeMs, 4, "race clock freezes after finish");
    assert.equal(course.finalTimeMs, 4);
  });

  await test("GO-edge crossing: lap 1 at 0 ms and record counter +1", () => {
    baseScenario();
    assert.equal(loadRailBlob(syntheticOfficialRailBlob()), 0,
      "load official rail graph");
    assert.equal(u32(ex.rekart_phys_rail_graph_state()), 1, "official graph state");
    assert.equal(u32(ex.rekart_phys_rail_record_counter()), 0,
      "record counter starts at 0");
    assert.equal(configureCourse({
      lapCount: 1,
      lapSource: 1,
      markers: 1,
      courseGates: 1,
    }), OK, "course configure");
    assert.equal(armCourse(1, 0), OK, "explicit GO=0 (immediate release)");

    stageCrossing(1);
    const result = frame(2);
    const course = result.snapshot.course;
    assert.equal(course.released, true);
    assert.equal(course.cueFlags & COURSE_CUE_GO, COURSE_CUE_GO,
      "the seeded crossing is on the exact GO-cue frame");
    assert.equal(course.lap, 1);
    assert.equal(course.lapStartMs, 0,
      "a GO-edge standing-start crossing starts lap 1 at 0 ms");
    assert.equal(course.crossingIgnored, false);
    assert.equal(u32(ex.rekart_phys_rail_lap_target()), 1,
      "step synced the course lap target into the rail counter gate");
    assert.equal(u32(ex.rekart_phys_rail_record_counter()), 1,
      "the explicit GO-edge crossing advances record+4 like the native start gate");
    assert.equal(u32(ex.rekart_phys_rail_reset()), 0, "cleanup rail reset");
  });

  await test("post-GO crossing keeps the accumulated lap start", () => {
    baseScenario();
    assert.equal(loadRailBlob(syntheticOfficialRailBlob()), 0);
    assert.equal(configureCourse({
      lapCount: 1,
      lapSource: 1,
      markers: 1,
      courseGates: 1,
    }), OK);
    assert.equal(armCourse(1, 0), OK);
    clearExtras();
    const go = frame(2);
    assert.equal(go.snapshot.course.released, true);
    assert.equal(go.snapshot.course.lap, 0, "no crossing on the GO frame");
    stageCrossing(1);
    const crossing = frame(2);
    assert.equal(crossing.snapshot.course.lap, 1);
    assert.equal(crossing.snapshot.course.lapStartMs,
      crossing.snapshot.course.raceTimeMs,
      "a post-GO crossing keeps the accumulated race time");
    assert.equal(u32(ex.rekart_phys_rail_record_counter()), 1,
      "the explicit post-GO crossing also advances record+4");
    assert.equal(u32(ex.rekart_phys_rail_reset()), 0, "cleanup rail reset");
  });

  await test("course timer: release gates the clock and ignores a pre-GO crossing", () => {
    baseScenario();
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 100), OK, "explicit GO=100");

    stageCrossing(1);
    const result = frame(2);
    const course = result.snapshot.course;
    assert.equal(course.released, false);
    assert.equal(course.countdownStage, 1);
    assert.equal(course.raceTimeMs, 0);
    assert.equal(course.lap, 0);
    assert.equal(course.advance, 0);
    assert.equal(course.crossingIgnored, true);

    clearExtras();
    const withoutCrossing = frame(2);
    assert.equal(withoutCrossing.snapshot.course.crossingAdvance, null,
      "an absent crossing is null, not 0");
    assert.equal(withoutCrossing.snapshot.course.crossingIgnored, false);
  });

  await test("explicit GO=0 is a real GO (presence flag, not substitute)", () => {
    baseScenario();
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 0), OK, "explicit GO=0");
    const result = frame(2);
    assert.equal(result.snapshot.course.released, true);
    assert.equal(result.snapshot.course.countdownStage, 4);
    assert.equal(result.snapshot.course.raceTimeMs, 2);
    assert.equal(result.snapshot.course.flags & 0x10, 0,
      "COUNTDOWN_ARM_SUBSTITUTE must be clear");
  });

  await test("explicit arm GO and substitute are bounded by the RKST u32 domain", () => {
    /* A future GO that makes remaining > 0xFFFFFF is rejected before arming. */
    baseScenario();
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 0xFFFFFFFF), INVALID_ARGUMENT,
      "GO=0xFFFFFFFF at time 0 is out of domain");
    assert.equal(armCourse(1, 0x1000000), INVALID_ARGUMENT,
      "GO=2^24 at time 0 is out of domain");
    const rejected = frame(0);
    assert.equal(rejected.snapshot.course.released, false,
      "rejected arm left the timer unarmed");

    /* Largest representable remaining is accepted and decodes. */
    baseScenario();
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 0xFFFFFF), OK);
    let result = frame(0);
    assert.equal(result.snapshot.course.countdownRemainingMs, 0xFFFFFF);
    baseScenario();
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 0xFFFFFF), OK);
    result = frame(2);
    assert.equal(result.snapshot.course.countdownRemainingMs, 0xFFFFFD);

    /* The bound is relative to the current step clock, not absolute. */
    baseScenario({ timeMs: 100 });
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 100 + 0xFFFFFF), OK,
      "time+0xFFFFFF is at the domain boundary");
    result = frame(0);
    assert.equal(result.snapshot.course.countdownRemainingMs, 0xFFFFFF);
    baseScenario({ timeMs: 100 });
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 100 + 0x1000000), INVALID_ARGUMENT,
      "time+2^24 is one above the boundary");

    /* Substitute near the domain end is still legal (remaining 3000/2998). */
    baseScenario({ timeMs: 0xFFFFFF - 3000 });
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(0, 0), OK);
    result = frame(0);
    assert.equal(result.snapshot.course.countdownRemainingMs, 3000);
    assert.equal(result.snapshot.course.flags & 0x10, 0x10,
      "substitute flag is set");
    result = frame(2);
    assert.equal(result.snapshot.course.countdownRemainingMs, 2998);

    /* Frame clock guards reject before any substep mutation. */
    baseScenario({ timeMs: 0x1000000 });
    commitInput(2);
    assert.equal(runStep(2).status, INVALID_ARGUMENT,
      "TIME_MS above the wire domain is rejected");
    baseScenario({ timeMs: 0xFFFFFF });
    commitInput(2);
    assert.equal(runStep(2).status, INVALID_ARGUMENT,
      "TIME_MS=0xFFFFFF + 2 ms overflows the wire domain");
  });

  await test("configure rejects markers/race laps above the RKST u32 domain", () => {
    baseScenario();
    assert.equal(configureCourse({
      lapCount: 3,
      lapSource: 1,
      markers: 0x1000000,
    }), INVALID_ARGUMENT, "course_markers above 0xFFFFFF");
    baseScenario();
    assert.equal(configureCourse({
      lapCount: 3,
      lapSource: 1,
      raceLaps: 0x1000000,
      raceLapsPresent: 1,
    }), INVALID_ARGUMENT, "race_laps above 0xFFFFFF");
    assert.equal(frame(0).snapshot.course.configured, null);
  });

  await test("4 ms frame applies a non-cooldown surface twice and cooldown JM once", () => {
    baseScenario();
    assert.equal(configureCourse({ lapCount: 3, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 0), OK);
    stageSurface({
      surfaceCode: SURFACE_CODE_OTHER,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_BH_REPLACE,
      v: [0, 10, 0, 1],
    });
    writeExtras("FLAGS",
      stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING |
      stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE);
    writeExtras("START_LINE_ADVANCE", 1);
    writeExtras("SURFACE_EVENT_COUNT", 1);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), OK);
    const result = frame(4);
    assert.equal(result.snapshot.frame.substeps, 2);
    assert.equal(result.snapshot.surface.applied, 2,
      "non-cooldown payload applies once per substep");
    assert.equal(result.snapshot.course.raceTimeMs, 4,
      "the course timer advances once per frame, not per substep");
    assert.equal(result.snapshot.course.lap, 1);
    assert.equal(result.snapshot.course.crossingAdvance, 1);
    /* Additive BH: substep 1 adds (1/10)*25 = 2.5 -> pos.y = 0.005;
       substep 2 adds (1/9.995)*25 = 2.5012506 -> vel.y = 5.0012506. */
    closeVec(result.snapshot.kart.velocity, [0, 2.5 + 25.0 / 9.995, 0], 1e-5,
      "substep 2 re-evaluates additive BH target at updated pos=(0,0.005,0)");

    /* JM/DJ sets 0.3s cooldown and gates substep 2. */
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    });
    const cooled = frame(4);
    assert.equal(cooled.snapshot.frame.substeps, 2);
    assert.equal(cooled.snapshot.surface.applied, 1,
      "300ms surface cooldown blocks substep 2 JM");
    closeVec(cooled.snapshot.kart.velocity, [0, 10, 0], 1e-6);
  });

  await test("frame time at 0xFFFFFF with dt=0 is accepted and decodes", () => {
    baseScenario({ timeMs: 0xFFFFFF });
    const result = frame(0);
    assert.equal(result.snapshot.frame.timeMs, 0xFFFFFF);
    assert.equal(result.snapshot.frame.substeps, 0);
    assert.equal(result.snapshot.course.configured, null);
  });

  await test("surface kind 0 through the step is a valid no-event result", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: 0,
      v: [0, 0, 0, 0],
    });
    const result = frame(2);
    const surface = result.snapshot.surface;
    assert.equal(surface.applied, 0);
    assert.equal(surface.valid, 1);
    assert.equal(surface.lastBlocked, 1, "NO_EVENT");
    assert.equal(surface.lastVelocity, null);
    assert.equal(surface.lastFlags, 0x0400, "NO_EVENT flag is reported");
    closeVec(result.snapshot.kart.velocity, [0, 0, 0], 1e-6,
      "no handler did not change velocity");
  });

  await test("surface JM_REPLACE applies through the step (velocity/anim/state6 null policy)", () => {
    /* Ownership witness: the JM/DJ state-6 path is core-owned.  The
     * caller instant-effect flag stays 0 and must not be required for it. */
    baseScenario({ flags: { EFFECT_EVENT: 0 } });
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      meshIndex: 7,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    });
    const result = frame(2);
    const surface = result.snapshot.surface;
    assert.equal(surface.requested, 1);
    assert.equal(surface.applied, 1);
    assert.equal(surface.valid, 1);
    assert.equal(surface.verticalBlocked, 0);
    assert.equal(surface.lastKind, SURFACE_EVENT_JM_REPLACE);
    assert.equal(surface.lastCode, SURFACE_CODE_JM);
    assert.equal(surface.lastMesh, 7);
    assert.deepEqual(surface.lastVelocity, [0, 10, 0]);
    assert.equal(surface.lastVelocityDelta, null);
    assert.equal(surface.lastForce, null);
    assert.equal(surface.lastDragScale, null);
    assert.equal(surface.lastAnimState, 15);
    assert.equal(surface.lastAnimMs, 1000);
    assert.equal(surface.lastState6, true);
    assert.equal(surface.lastCooldownMs, 300);
    closeVec(result.snapshot.kart.velocity, [0, 10, 0], 1e-6, "velocity");
    assert.equal(result.snapshot.drift.state, 6,
      "JM_REPLACE state-6 transition request is applied before the composite");

    baseScenario({ config: { SURFACE_BOOST_FLAG: 1 } });
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    });
    const boosted = frame(2);
    closeVec(boosted.snapshot.kart.velocity, [0, 12, 0], 1e-6,
      "state_field boost flag scales JM by 1.2");
  });

  await test("surface state6 + caller EFFECT_EVENT=1 is an ordered idempotent double request", () => {
    /* Call 27 (surface handler) writes state 6, then the drift composite's
     * caller effect_event gate requests it again in the same substep.  The two
     * calls are intentional (call 27, then effect_event input) and
     * idempotent: both write state 6 / transition 0.1.  No dedup is required;
     * surface.state6Requested counts only the surface handler. */
    baseScenario({ flags: { EFFECT_EVENT: 1 } });
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    });
    const result = frame(2);
    assert.equal(result.snapshot.surface.lastState6, true);
    assert.equal(result.snapshot.surface.state6Requested, 1,
      "only the surface handler increments the state6 request counter");
    assert.equal(result.snapshot.drift.state, 6);
    close(result.snapshot.drift.transitionS, 0.1, 1e-6,
      "double request keeps one state-6 transition");
    closeVec(result.snapshot.kart.velocity, [0, 10, 0], 1e-6, "velocity");
  });

  await test("native invariant: call-12 state 2->3 runs before call-27 surface events", () => {
    // When a substep starts in state 2 with C58 < dt, C5C < dt, 0.2*fwd > |lat|
    // AND a call-27 JM surface event fires in the same substep:
    //   1. Call 12 runs first -> transitions 2 -> 3, opens instant-boost window = 0.5s,
    //      and settles pending gauge (250) into committed!
    //   2. Call 27 (surface event) runs next -> transitions state -> 6.
    // Previously call 12 ran late (after call 27), so JM clobbered state to 6 first
    // and silently dropped the rail gauge settle and instant-boost window.
    baseScenario({ velocity: [0, 20, 0] });
    writeState("DRIFT_STATE", 2);
    writeState("DRIFT_RAIL_AGE_S", 0.001);
    writeState("DRIFT_CHARGE_AGE_S", 0.001);
    writeState("GAUGE_SESSION", 1);
    writeState("GAUGE_PENDING", 250);
    writeState("GAUGE_COMMITTED", 100);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "reload state-2 scenario");
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 15, 0, 0],
    });
    const res = frame(2, { throttle: 1 });
    assert.equal(res.snapshot.drift.state, 6,
      "call-27 JM event still transitions final state to 6");
    close(res.snapshot.gauge.committed, 350, 1e-3,
      "call-12 2->3 settled pending (250) into committed (100 -> 350) before call-27 JM");
    close(res.snapshot.gauge.pending, 0, 1e-6,
      "call-12 2->3 cleared pending after settle");
    assert.equal(res.snapshot.gauge.session, 0,
      "call-12 2->3 closed gauge session");
    // Also verify instant-boost window=0.5s was opened at call 12 using call-27 EFFECT_EVENT=1
    // (which transitions state -> 6 without overwriting actionState with JM's 1000ms anim 15).
    baseScenario({ velocity: [0, 20, 0], flags: { EFFECT_EVENT: 1 } });
    writeState("DRIFT_STATE", 2);
    writeState("DRIFT_RAIL_AGE_S", 0.001);
    writeState("DRIFT_CHARGE_AGE_S", 0.001);
    writeState("GAUGE_SESSION", 1);
    writeState("GAUGE_PENDING", 250);
    writeState("GAUGE_COMMITTED", 100);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK, "reload state-2 effect_event scenario");
    const eff = frame(2, { throttle: 1 });
    assert.equal(eff.snapshot.drift.state, 6,
      "call-27 EFFECT_EVENT transitions final state to 6");
    close(eff.snapshot.gauge.committed, 350, 1e-3,
      "call-12 2->3 settled gauge before call-27 EFFECT_EVENT");
    // Commit an explicit throttle=0 -> throttle=1 rising edge to consume the 0.5s instant-boost window!
    frame(2);
    assert.equal(u32(ex.rekart_phys_input_begin_frame(2, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(THROTTLE, 1)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(REVERSE, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_number(STEER, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_set_flag(DRIFT, 0)), OK);
    assert.equal(u32(ex.rekart_phys_input_commit_frame()), OK);
    const boost = runStep(2);
    assert.equal(boost.snapshot.boost.actionState, 2,
      "call-12 2->3 opened state_field=0.5s before call-27 EFFECT_EVENT");
  });

  await test("surface DJ_REPLACE applies the three-component replace", () => {
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_DJ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_DJ_REPLACE,
      v: [0, 20, 0, 0],
    });
    const result = frame(2);
    assert.deepEqual(result.snapshot.surface.lastVelocity, [0, 20, 0]);
    assert.equal(result.snapshot.surface.lastAnimState, 15);
    assert.equal(result.snapshot.drift.state, 6);
    closeVec(result.snapshot.kart.velocity, [0, 20, 0], 1e-6, "velocity");
  });

  await test("surface BS force, JM impulse, MZ and BH through the step", () => {
    /* BS: surface force accumulator is reported and replaced. */
    baseScenario({ mass: 1, velocity: [0, 10, 0] });
    stageSurface({
      surfaceCode: SURFACE_CODE_BS,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_DJ5_IMPULSE,
      v: [1, 0, 0, 0],
    });
    let result = frame(2);
    let surface = result.snapshot.surface;
    assert.equal(surface.applied, 1);
    assert.equal(surface.lastKind, SURFACE_EVENT_DJ5_IMPULSE);
    assert.deepEqual(surface.lastVelocity, null,
      "BS does not replace velocity");
    closeVec(surface.lastForce, [0, -2.1, 3], 1e-6, "BS force");
    assert.equal(surface.lastAnimState, 13);
    assert.equal(surface.lastState6, false);

    /* JM impulse: normal impulse is added to the current velocity. */
    baseScenario({ velocity: [0, 10, 0] });
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_IMPULSE,
      v: [5, 0, 0, 0],
    });
    result = frame(2);
    surface = result.snapshot.surface;
    assert.deepEqual(surface.lastVelocity, [0, 10, 5]);
    assert.deepEqual(surface.lastVelocityDelta, [0, 0, 5]);
    assert.equal(surface.lastAnimState, 14);
    assert.equal(surface.lastState6, true);
    closeVec(result.snapshot.kart.velocity, [0, 10, 5], 1e-6,
      "impulse velocity");

    /* MZ: target replace with anim 16/3000, no state 6. */
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_MZ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_MZ,
      v: [0, 20, 0, 1],
    });
    result = frame(2);
    surface = result.snapshot.surface;
    assert.deepEqual(surface.lastVelocity, [0, 20, 0]);
    assert.equal(surface.lastAnimState, 16);
    assert.equal(surface.lastAnimMs, 3000);
    assert.equal(surface.lastState6, false);

    /* BH: additive (dir/dist)*(strength*25) with dv.z=0, no anim/state write. */
    baseScenario();
    stageSurface({
      surfaceCode: SURFACE_CODE_OTHER,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_BH_REPLACE,
      v: [0, 15, 0, 1],
    });
    result = frame(2);
    surface = result.snapshot.surface;
    closeVec(surface.lastVelocity, [0, 25 / 15, 0], 1e-5, "BH additive velocity");
    closeVec(surface.lastVelocityDelta, [0, 25 / 15, 0], 1e-5, "BH velocityDelta");
    assert.equal(surface.lastAnimState, null);
    assert.equal(surface.lastState6, false);
    assert.ok((surface.lastFlags & 0x1) !== 0, "impulse flag is reported");
  });

  await test("multi-event surface frame uses the fixed call order (BH before DJ)", () => {
    function run(requests) {
      baseScenario();
      assert.equal(stageSurfaceList(requests), OK);
      return frame(2).snapshot.surface;
    }
    const dj = {
      surfaceCode: SURFACE_CODE_DJ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_DJ_REPLACE,
      v: [0, 20, 0, 0],
    };
    const bh = {
      surfaceCode: SURFACE_CODE_OTHER,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_BH_REPLACE,
      v: [0, 15, 0, 1],
    };
    const forward = run([dj, bh]);
    const reverse = run([bh, dj]);
    assert.equal(forward.applied, 2);
    assert.equal(reverse.applied, 2);
    assert.deepEqual(forward.lastVelocity, [0, 20, 0],
      "DJ (call 27) is applied after BH (call 24)");
    assert.deepEqual(reverse.lastVelocity, [0, 20, 0],
      "caller order inside one bucket must not change the fixed call order");
    assert.equal(forward.lastKind, SURFACE_EVENT_DJ_REPLACE);
    assert.equal(reverse.lastKind, SURFACE_EVENT_DJ_REPLACE);

    /* Inside Call 27's JM/DJ bucket, the first event arms the 0.3s cooldown
       gate, blocking any later JM/DJ event in the same substep. */
    const jmReplace = {
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    };
    const djReplace = {
      surfaceCode: SURFACE_CODE_DJ,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_DJ_REPLACE,
      v: [0, 20, 0, 0],
    };
    const djThenJm = run([djReplace, jmReplace]);
    const jmThenDj = run([jmReplace, djReplace]);
    assert.equal(djThenJm.applied, 1,
      "first call-27 event arms state_field and blocks the second");
    assert.equal(jmThenDj.applied, 1,
      "first call-27 event arms state_field and blocks the second");
    assert.deepEqual(djThenJm.lastVelocity, [0, 20, 0],
      "caller order [DJ, JM] fires DJ first and gates JM via state_field");
    assert.deepEqual(jmThenDj.lastVelocity, [0, 10, 0],
      "caller order [JM, DJ] fires JM first and gates DJ via state_field");
  });

  await test("surface DF drag multiplier is used by the drag row (0.3 vs 1.0)", () => {
    function run(df) {
      baseScenario({
        mass: 1,
        velocity: [0, 30, 0],
        config: { AIR_FRICTION: 0, DRAG_FACTOR: 1, DRAG_SCALE: 1, DF_MULTIPLIER: 1 },
      });
      if (df !== null) {
        stageSurface({
          surfaceCode: SURFACE_CODE_DF,
          normal: [0, 0, 1],
          kind: SURFACE_EVENT_DF,
          v: [df, 0, 0, 0],
        });
      } else {
        clearExtras();
      }
      const result = frame(2);
      assert.equal(result.status, OK);
      return result.snapshot;
    }
    const baseline = run(null);
    const withDf = run(0.3);
    closeVec(baseline.kart.velocity, [0, 28.2, 0], 1e-5,
      "quadratic drag with df=1");
    closeVec(withDf.kart.velocity, [0, 29.46, 0], 1e-5,
      "quadratic drag with df=0.3");
    assert.equal(withDf.surface.dfApplied, 1);
    close(withDf.surface.lastDragScale, 0.3, 1e-6, "DF drag scale");
    assert.equal(withDf.surface.lastVelocity, null,
      "DF does not replace velocity; the slots stay null");
    assert.equal(withDf.surface.lastForce, null);
  });

  await test("vertical surface is a successful gate miss (no handler, no clamp)", () => {
    baseScenario({ velocity: [0, 5, 0] });
    stageSurface({
      surfaceCode: SURFACE_CODE_DJ,
      normal: [1, 0, 0],
      kind: SURFACE_EVENT_DJ_REPLACE,
      v: [0, 20, 0, 0],
    });
    const result = frame(2);
    assert.equal(result.snapshot.surface.applied, 0);
    assert.equal(result.snapshot.surface.verticalBlocked, 1);
    assert.equal(result.snapshot.surface.valid, 1);
    assert.equal(result.snapshot.surface.lastKind, SURFACE_EVENT_DJ_REPLACE);
    assert.equal(result.snapshot.surface.lastBlocked, SURFACE_BLOCKED_VERTICAL_GATE);
    assert.equal(result.snapshot.surface.lastVelocity, null);
    assert.equal(result.snapshot.surface.lastAnimState, null);
    assert.equal(result.snapshot.surface.lastState6, null);
    assert.ok((result.snapshot.surface.lastFlags & 0x0100) !== 0,
      "vertical-blocked flag is reported for the valid miss");
    closeVec(result.snapshot.kart.velocity, [0, 5, 0], 1e-6,
      "vertical gate leaves velocity unchanged");
  });

  await test("malformed surface payload is rejected before any substep mutation", () => {
    baseScenario({ velocity: [0, 5, 0] });
    const loadStatus = stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      kind: SURFACE_EVENT_DJ_REPLACE, /* kind/code mismatch */
      normal: [0, 0, 1],
      v: [0, 10, 0, 0],
    }, { expectOk: false });
    assert.equal(loadStatus, INVALID_ARGUMENT,
      "flat transport rejects the malformed payload before the frame");
    const result = frame(2);
    assert.equal(result.status, INVALID_ARGUMENT);
    assert.equal(result.wire, null);
    /* A subsequent valid frame must still see time 0 / the original velocity. */
    clearExtras();
    const clean = frame(2);
    assert.equal(clean.status, OK);
    assert.equal(clean.snapshot.frame.timeMs, 2);
    closeVec(clean.snapshot.kart.velocity, [0, 5, 0], 1e-6,
      "rejected frame did not mutate state");
  });

  await test("rail registration/blob/clamp permission in RKST v3 and step reset ownership", () => {
    assert.equal(loadRailBlob(syntheticRailBlob()), 0, "load rail blob");
    assert.equal(u32(ex.rekart_phys_rail_register(0)), 0, "register mesh 0");
    assert.equal(u32(ex.rekart_phys_rail_registration_state()),
      RAIL_REGISTRATION_REGISTERED);

    baseScenario({
      driftState: 2,
      scene: {
        flags: 0x1,
        railMeshIndex: 0,
        railMinSpeed: 13.8889,
        railMaxSpeed: 83.3333,
      },
    });
    clearExtras();
    let result = frame(2, { scene: true });
    let rail = result.snapshot.rail;
    assert.equal(rail.registrationState, RAIL_REGISTRATION_REGISTERED);
    assert.equal(rail.registrationMesh, 0);
    assert.ok(rail.registrationGeneration > 0);
    assert.equal(rail.blobCurrent, true);
    assert.equal(rail.blobStale, false);
    assert.equal(rail.clampPermitted, true);
    close(rail.projectionDistance, 0, 1e-6, "on-chain projection distance");
    assert.equal(rail.clampMode, RAIL_CLAMP_MIN);
    close(rail.minSpeed, 13.8889, 1e-3, "rail min speed");

    /* Step reset clears step state but not caller rail registration. */
    resetTransport();
    assert.equal(u32(ex.rekart_phys_rail_registration_state()),
      RAIL_REGISTRATION_REGISTERED, "step reset keeps caller registration");
    assert.equal(u32(ex.rekart_phys_rail_blob_current()), 1);

    baseScenario({
      driftState: 2,
      position: [10, 5, 0],
      scene: {
        flags: 0x1,
        railMeshIndex: 0,
        railMinSpeed: 13.8889,
        railMaxSpeed: 83.3333,
      },
    });
    clearExtras();
    result = frame(2, { scene: true });
    rail = result.snapshot.rail;
    assert.equal(rail.clampPermitted, false, "far chain guard blocks the clamp");
    close(rail.projectionDistance, 5, 1e-4, "far projection distance");
    assert.equal(rail.clampMode, null, "no clamp mode without permission");

    ex.rekart_phys_track_unload();
    baseScenario({
      driftState: 2,
      scene: {
        flags: 0x1,
        railMeshIndex: 0,
        railMinSpeed: 13.8889,
        railMaxSpeed: 83.3333,
      },
    });
    clearExtras();
    result = frame(2, { scene: true });
    rail = result.snapshot.rail;
    assert.equal(rail.registrationState, RAIL_REGISTRATION_STALE);
    assert.equal(rail.blobCurrent, false);
    assert.equal(rail.blobStale, true);
    assert.equal(rail.clampPermitted, false);
    assert.equal(rail.clampMode, null);

    assert.equal(u32(ex.rekart_phys_rail_reset()), 0, "cleanup rail reset");
  });

  await test("extras transport negatives: count, crossing, NaN, flags, magic", () => {
    baseScenario();
    /* count 5 */
    stageSurfaceList([]);
    writeExtras("FLAGS", stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE);
    writeExtras("SURFACE_EVENT_COUNT", 5);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), INVALID_ARGUMENT);
    /* crossing 2 */
    writeExtras("FLAGS", stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING);
    writeExtras("START_LINE_ADVANCE", 2);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), INVALID_ARGUMENT);
    /* NaN payload value */
    writeExtras("FLAGS", stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE);
    writeExtras("START_LINE_ADVANCE", 0);
    writeExtras("SURFACE_EVENT_COUNT", 1);
    writeSurfaceRequest(0, "SURFACE_CODE", SURFACE_CODE_JM);
    writeSurfaceRequest(0, "KIND", SURFACE_EVENT_JM_REPLACE);
    writeSurfaceRequest(0, "NORMAL_X", 0);
    writeSurfaceRequest(0, "NORMAL_Y", 0);
    writeSurfaceRequest(0, "NORMAL_Z", 1);
    writeSurfaceRequest(0, "VALUE_0", NaN);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), INVALID_ARGUMENT);
    /* unknown flag */
    writeExtras("FLAGS", 4);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), INVALID_ARGUMENT);
    /* NaN flags/count must be rejected before the float->u32 cast */
    writeExtras("FLAGS", NaN);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), INVALID_ARGUMENT);
    writeExtras("FLAGS", stepSchema.REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE);
    writeExtras("SURFACE_EVENT_COUNT", NaN);
    assert.equal(u32(ex.rekart_phys_step_load_extras()), INVALID_ARGUMENT);
    writeExtras("SURFACE_EVENT_COUNT", 0);
    /* bad magic on the typed struct (dev transport pointer) */
    baseScenario();
    const extrasPtr = u32(ex.rekart_phys_step_extras_ptr());
    new DataView(ex.memory.buffer).setUint32(extrasPtr, 0x12345678, true);
    commitInput(2);
    let result = runStep(2);
    assert.equal(result.status, INVALID_ARGUMENT);
    assert.equal(result.wire, null);
    resetTransport();
  });

  await test("rail register rejects ABSENT / out-of-domain mesh indices", () => {
    assert.equal(loadRailBlob(syntheticRailBlob()), 0);
    assert.equal(u32(ex.rekart_phys_rail_register(0xFFFFFFFF)), 4,
      "0xFFFFFFFF sentinel is not a registrable mesh");
    assert.equal(u32(ex.rekart_phys_rail_register(0x1000000)), 4,
      "2^24 is outside the RKST v2 u32 domain");
    assert.equal(u32(ex.rekart_phys_rail_register(0xFFFFFF)), 0,
      "0xFFFFFF is the largest legal wire-domain mesh index");
    assert.equal(u32(ex.rekart_phys_rail_registration_state()), 1);
    assert.equal(u32(ex.rekart_phys_rail_reset()), 0);
  });

  await test("step reset clears course/surface/tire-slip/gauge state", () => {
    baseScenario({ velocity: [0, 10, 0], tireSlipLon: 0.25, tireSlipLat: 0.5 });
    writeState("GAUGE_COMMITTED", 123);
    writeState("GAUGE_PENDING", 45);
    assert.equal(u32(ex.rekart_phys_step_load_io()), OK);
    stageSurface({
      surfaceCode: SURFACE_CODE_JM,
      normal: [0, 0, 1],
      kind: SURFACE_EVENT_JM_REPLACE,
      v: [0, 10, 0, 0],
    });
    assert.equal(configureCourse({ lapCount: 1, lapSource: 1 }), OK);
    assert.equal(armCourse(1, 0), OK);
    let result = frame(2);
    assert.equal(result.snapshot.surface.requested, 1);
    assert.equal(result.snapshot.course.configured, true);

    resetTransport();
    baseScenario();
    clearExtras();
    result = frame(0);
    assert.equal(result.snapshot.course.configured, null,
      "step reset clears the course timer");
    assert.equal(result.snapshot.surface.requested, null,
      "step reset clears surface scratch");
    close(result.snapshot.kart.tireSlipLon, 0, 1e-12, "tire slip lon reset");
    close(result.snapshot.kart.tireSlipLat, 0, 1e-12, "tire slip lat reset");
    close(result.snapshot.gauge.committed, 0, 1e-12, "gauge committed reset");
    close(result.snapshot.gauge.pending, 0, 1e-12, "gauge pending reset");
  });

  await test("determinism: same frame sequence produces identical RKST v3 wires", () => {
    function sequence() {
      baseScenario({ velocity: [0, 5, 0], driftState: 2 });
      assert.equal(configureCourse({ lapCount: 2, lapSource: 1 }), OK);
      assert.equal(armCourse(1, 0), OK);
      const wires = [];
      for (let i = 0; i < 6; i++) {
        stageCrossing(i === 0 ? 1 : 0);
        wires.push(Buffer.from(wireOf(frame(2))));
      }
      return wires;
    }
    const first = sequence();
    const second = sequence();
    assert.equal(first.length, second.length);
    for (let i = 0; i < first.length; i++) {
      assert.equal(sha256(first[i]), sha256(second[i]),
        `frame ${i} wire differs`);
    }
  });

  await test("12-legacy authored surface set remains 2/12 (no fabrication)", () => {
    let tracks;
    let surfaces;
    try {
      tracks = JSON.parse(fs.readFileSync(TRACKS_PATH, "utf8"));
      surfaces = JSON.parse(fs.readFileSync(SURFACES_PATH, "utf8"));
    } catch (err) {
      if (!REQUIRE_ASSETS && err && (err.code === "ENOENT" || err.code === "EPERM" || err.code === "EACCES")) {
        return "skip";
      }
      throw err;
    }
    const allPlayable = Object.keys(tracks.tracks);
    assert.equal(allPlayable.length, 443, "443 playable tracks");
    const playable = new Set(allPlayable.filter(
      (id) => tracks.tracks[id].legacyCourse !== false));
    assert.equal(playable.size, 12, "12 legacyCourse tracks");
    const authored = Object.keys(surfaces.tracks).filter((id) =>
      playable.has(id) &&
      surfaces.tracks[id].meshes.some((mesh) =>
        mesh.descriptorKind === "code"));
    assert.equal(authored.length, 2, "exactly 2 legacy tracks carry authored surface codes");
    let entries = 0;
    const codes = new Set();
    for (const id of authored) {
      const list = surfaces.tracks[id].meshes.filter((mesh) =>
        mesh.descriptorKind === "code");
      assert.ok(Array.isArray(list) && list.length > 0, `${id}: meshes`);
      entries += list.length;
      for (const entry of list) {
        const text = String(entry.surface || "");
        if (text.startsWith("JM")) codes.add("JM");
        else if (text.startsWith("DJ")) codes.add("DJ");
        else if (text.startsWith("MZ")) codes.add("MZ");
        else if (text.startsWith("DF")) codes.add("DF");
        else if (text.startsWith("BS")) codes.add("BS");
        else if (text.startsWith("MR")) codes.add("MR");
      }
    }
    assert.equal(entries, 6, "exactly the six authored surface records (mine_I05=5 + desert_I01=1)");
    assert.deepEqual([...codes].sort(), ["DF", "DJ"]);
    assert.ok(!codes.has("JM") && !codes.has("MZ") &&
              !codes.has("BS") && !codes.has("MR"));
  });

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`\n${failure.name}\n${failure.error.stack || failure.error.message}`);
    }
    console.error(
      `FAIL step wiring suite: ${passed} passed, ${failures.length} failed`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `PASS step wiring suite: ${passed} checks; course timer, ` +
    `surface events, rail registration snapshot, reset ownership, ` +
    `RKST v3 null/v1/determinism`,
  );
}

main().catch((error) => {
  console.error("FAIL step wiring suite:", error.stack || error.message);
  process.exitCode = 1;
});
