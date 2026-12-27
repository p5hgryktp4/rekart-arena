/*
 * REKART_PHYS modern core -- dev-only composed step schema (ABI 7).
 *
 * `rekart-phys-step-snapshot` v3 is the output of `rekart_phys_step_frame` in
 * `WebClient/rekart_phys/src/step.c`.  It is NOT the product
 * `rekart-phys-physics-snapshot` v1 (that schema stays 35 fields / 244 B and is
 * unchanged).  v2 (124 fields / 147 components / 628 B) is the frozen
 * base schema and remains decodable; v3 appends the 21-field boost group.
 * boost/start/transform group after the v2 ids 0..123 using the spare
 * presence bits 124..159.  The header stays 40 bytes; a v1 wire is rejected
 * explicitly by schema version, never reinterpreted.
 *
 * Wire (little-endian):
 *   0   uint8[4] magic "RKST"
 *   4   uint16   abi            = 7
 *   6   uint16   schema_version = 3
 *   8   uint32   field_count    = 145
 *   12  uint32   component_count= 170
 *   16  uint32   presence_lo     (fields 0..31)
 *   20  uint32   presence_hi     (fields 32..63)
 *   24  uint32   payload_bytes  = 680
 *   28  uint32   presence_extra0 (fields 64..95)
 *   32  uint32   presence_extra1 (fields 96..127)
 *   36  uint32   presence_extra2 (fields 128..159)
 *   40  float32[170] components in field order (720 B total)
 *
 * A cleared presence bit means null / not produced; the slot is not
 * interpreted.  `0xFFFFFF` is a normal u32 value, never a null sentinel; the
 * only null sentinels are the frozen v2-defined `0xFFFFFFFF` producer values
 * (courseGates/surface.lastMesh), which clear the presence bit.
 *
 * The flat IO lists (`REKART_PHYS_STEP_*_IO_FIELDS`, `REKART_PHYS_BOOST_IO_*`) mirror the C
 * macros and are only the WASM dev transport; they are not product state.
 * `test-rekart-phys-modern-step.js` cross-checks both sides.
 */

export const REKART_PHYS_STEP_SNAPSHOT_SCHEMA = "rekart-phys-step-snapshot";
export const REKART_PHYS_STEP_SNAPSHOT_VERSION = 3;
export const REKART_PHYS_STEP_SNAPSHOT_ABI = 7;
export const REKART_PHYS_STEP_SNAPSHOT_MAGIC_U32 = 0x54534b52; // "RKST" bytes
export const REKART_PHYS_STEP_SNAPSHOT_MAGIC_BYTES = Object.freeze([0x52, 0x4b, 0x53, 0x54]);
export const REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES = 40;
export const REKART_PHYS_STEP_SNAPSHOT_PRESENCE_BITS = 160;
export const REKART_PHYS_STEP_SNAPSHOT_V2_FIELD_COUNT = 124;
export const REKART_PHYS_STEP_SNAPSHOT_V2_COMPONENT_COUNT = 147;
export const REKART_PHYS_STEP_SNAPSHOT_V2_PAYLOAD_BYTES =
  REKART_PHYS_STEP_SNAPSHOT_V2_COMPONENT_COUNT * 4;
export const REKART_PHYS_STEP_SNAPSHOT_V2_WIRE_BYTES =
  REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES + REKART_PHYS_STEP_SNAPSHOT_V2_PAYLOAD_BYTES;
export const REKART_PHYS_U32_WIRE_MAX = 0xffffff; // float32-exact integer limit
export const REKART_PHYS_I32_WIRE_MAX = 0x7fffff;
export const REKART_PHYS_I32_WIRE_MIN = -0x800000;
export const REKART_PHYS_STEP_MESH_INDEX_ABSENT = 0xffffffff;
export const REKART_PHYS_STEP_SURFACE_MESH_ABSENT = -1; // flat transport sentinel

const KIND_COMPONENTS = Object.freeze({
  u32: 1,
  i32: 1,
  f32: 1,
  bool: 1,
  vec3: 3,
  quat4: 4,
});

function field(id, path, kind, nullable, options = null) {
  return Object.freeze({
    id,
    path,
    kind,
    nullable,
    ...(options && options.allowPositiveInfinity === true
      ? { allowPositiveInfinity: true }
      : {}),
  });
}

/*
 * Field order is part of step schema v2.  It mirrors the C
 * `rekart_phys_step_snapshot_field` enum one-for-one; do not renumber in place.
 * v1 field ids 0..67 are frozen; the course/surface/rail groups append at 68.
 * v3 appends the boost group at 124 without changing this table.
 */
export const REKART_PHYS_STEP_SNAPSHOT_V2_FIELDS = Object.freeze([
  field("SUBSTEPS", "frame.substeps", "u32", false),
  field("SKIPPED_FRAMES", "frame.skippedFrames", "u32", false),
  field("FRAME_COMPLETE", "frame.frameComplete", "bool", false),
  field("TIME_MS", "frame.timeMs", "u32", false),
  field("POSITION", "kart.position", "vec3", true),
  field("ORIENTATION", "kart.orientation", "quat4", true),
  field("VELOCITY", "kart.velocity", "vec3", true),
  field("ANGULAR_VELOCITY", "kart.angularVelocity", "vec3", true),
  field("FORWARD", "kart.forward", "vec3", true),
  field("RIGHT", "kart.right", "vec3", true),
  field("UP", "kart.up", "vec3", true),
  field("SPEED", "kart.speed", "f32", true),
  field("STEER_ANGLE_RAD", "kart.steerAngleRad", "f32", true),
  field("GROUNDED", "kart.grounded", "bool", true),
  field("WHEEL_CONTACTS", "kart.wheelContacts", "u32", true),
  field("BODY_CONTACTS", "kart.bodyContacts", "u32", true),
  field("WALL_CONTACTS", "kart.wallContacts", "u32", true),
  field("STEER_EXPONENT_SCALE", "kart.steerExponentScale", "f32", true),
  field("GROUNDED_DRAG_SCALE", "kart.groundedDragScale", "f32", true),
  /* Native `[ref]` (`track_wall && slot_equipped && slot_active`) multiplies
   * unclamped `gauge.pending` (`[field]`) by `100.0f` per substep, which can
   * overflow float32 `FLT_MAX` to IEEE-754 `+Infinity`; settle (`[ref]`) copies
   * `pending` to `gauge.lastPending` (`[field]`) while clamping
   * `committed = min(cap, committed + pending)`. */
  field("GAUGE_COMMITTED", "gauge.committed", "f32", true),
  field("GAUGE_PENDING", "gauge.pending", "f32", true, { allowPositiveInfinity: true }),
  field("GAUGE_AGE", "gauge.age", "f32", true),
  field("GAUGE_LAST_PENDING", "gauge.lastPending", "f32", true, { allowPositiveInfinity: true }),
  field("GAUGE_SESSION", "gauge.session", "u32", true),
  field("GAUGE_PENDING_NONZERO", "gauge.pendingNonzero", "bool", true),
  field("GAUGE_WALL_RATE", "gauge.wallRate", "f32", true),
  field("GAUGE_WALL_PENDING", "gauge.wallPending", "f32", true),
  field("GAUGE_WALL_ARM_SPEED_KMH", "gauge.wallArmSpeedKmh", "f32", true),
  field("GAUGE_WALL_ARM_MS", "gauge.wallArmMs", "u32", true),
  field("GAUGE_WALL_LAST_MS", "gauge.wallLastMs", "u32", true),
  field("DRIFT_STATE", "drift.state", "u32", true),
  field("DRIFT_TRANSITION_S", "drift.transitionS", "f32", true),
  field("DRIFT_RAIL_AGE_S", "drift.railAgeS", "f32", true),
  field("DRIFT_CHARGE_AGE_S", "drift.chargeAgeS", "f32", true),
  field("DRIFT_TRIGGER_TIMER_S", "drift.triggerTimerS", "f32", true),
  field("DRIFT_COOLDOWN_S", "drift.cooldownS", "f32", true),
  field("DRIFT_POST_DRIFT_S", "drift.postDriftS", "f32", true),
  field("DRIFT_AIR_TIMER_S", "drift.airTimerS", "f32", true),
  field("DRIFT_WHEEL_SLIP_THRESHOLD", "drift.wheelSlipThreshold", "f32", true),
  field("DRIFT_INPUT_ACTIVE", "drift.inputActive", "bool", true),
  field("DRIFT_TRIGGER_ACTIVE", "drift.triggerActive", "bool", true),
  field("DRIFT_ENTRY_WAS_FORWARD", "drift.entryWasForward", "bool", true),
  field("DRIFT_AIR_MARK", "drift.airMark", "bool", true),
  field("COLLISION_PROCESSED", "collision.processed", "u32", true),
  field("COLLISION_IGNORED", "collision.ignored", "u32", true),
  field("COLLISION_INCOMING", "collision.incoming", "u32", true),
  field("COLLISION_SOFT", "collision.soft", "u32", true),
  field("COLLISION_HARD", "collision.hard", "u32", true),
  field("COLLISION_WALL_EVENT_ELIGIBLE", "collision.wallEventEligible", "u32", true),
  field("COLLISION_LOW_SPEED_SPINS", "collision.lowSpeedSpins", "u32", true),
  field("COLLISION_GAUGE_REQUESTS", "collision.gaugeRequests", "u32", true),
  field("COLLISION_STRONGEST_DEPTH", "collision.strongestDepth", "f32", true),
  field("COLLISION_WALL_EVENT_FIRED", "collision.wallEventFired", "bool", true),
  field("COLLISION_WALL_EVENT_COUNT", "collision.wallEventCount", "u32", true),
  field("RAIL_PRESENT", "rail.present", "bool", true),
  field("RAIL_RESULT", "rail.result", "u32", true),
  field("RAIL_GATE_OK", "rail.gateOk", "bool", true),
  field("RAIL_DOT_OK", "rail.dotOk", "bool", true),
  field("RAIL_DISTANCE", "rail.distance", "f32", true),
  field("RAIL_DOT", "rail.dot", "f32", true),
  field("RAIL_PROJ", "rail.proj", "vec3", true),
  field("RAIL_ENTRY_INDEX", "rail.entryIndex", "u32", true),
  field("RAIL_CLAMP_MODE", "rail.clampMode", "u32", true),
  field("RAIL_MIN_SPEED", "rail.minSpeed", "f32", true),
  field("RAIL_MAX_SPEED", "rail.maxSpeed", "f32", true),
  field("RAIL_WITHIN_BOUNDS", "rail.withinBounds", "bool", true),
  field("TIRE_SLIP_LON", "kart.tireSlipLon", "f32", true),
  field("TIRE_SLIP_LAT", "kart.tireSlipLat", "f32", true),
  field("COURSE_CONFIGURED", "course.configured", "bool", true),
  field("COURSE_LAP_TARGET", "course.lapTarget", "u32", true),
  field("COURSE_LAP_TARGET_SOURCE", "course.lapTargetSource", "u32", true),
  field("COURSE_LAP", "course.lap", "u32", true),
  field("COURSE_ADVANCE", "course.advance", "i32", true),
  field("COURSE_LAP_COMPLETED", "course.lapCompleted", "bool", true),
  field("COURSE_LAP_START_MS", "course.lapStartMs", "u32", true),
  field("COURSE_BEST_LAP_MS", "course.bestLapMs", "u32", true),
  field("COURSE_RACE_TIME_MS", "course.raceTimeMs", "u32", true),
  field("COURSE_FINAL_TIME_MS", "course.finalTimeMs", "u32", true),
  field("COURSE_FINISHED", "course.finished", "bool", true),
  field("COURSE_RELEASED", "course.released", "bool", true),
  field("COURSE_COUNTDOWN_STAGE", "course.countdownStage", "u32", true),
  field("COURSE_COUNTDOWN_REMAINING_MS", "course.countdownRemainingMs", "u32", true),
  field("COURSE_CUE_FLAGS", "course.cueFlags", "u32", true),
  field("COURSE_FLAGS", "course.flags", "u32", true),
  field("COURSE_TRACK_PRESENT", "course.trackPresent", "bool", true),
  field("COURSE_TRACK_LAP_COUNT", "course.trackLapCount", "u32", true),
  field("COURSE_TRACK_LAP_SOURCE", "course.trackLapSource", "u32", true),
  field("COURSE_MARKERS", "course.markers", "u32", true),
  field("COURSE_REVERSE_MARKERS", "course.reverseMarkers", "u32", true),
  field("COURSE_CHECKPOINT_MARKERS", "course.checkpointMarkers", "u32", true),
  field("COURSE_GATES", "course.courseGates", "u32", true),
  field("COURSE_GATE_GEOMETRY_AVAILABLE", "course.gateGeometryAvailable", "bool", true),
  field("COURSE_DISPLAY_TIME_MS", "course.displayTimeMs", "u32", true),
  field("COURSE_MARKERS_TOTAL", "course.markersTotal", "u32", true),
  field("COURSE_CROSSING_IGNORED", "course.crossingIgnored", "bool", true),
  field("COURSE_CROSSING_ADVANCE", "course.crossingAdvance", "i32", true),
  field("SURFACE_REQUESTED", "surface.requested", "u32", true),
  field("SURFACE_APPLIED", "surface.applied", "u32", true),
  field("SURFACE_VERTICAL_BLOCKED", "surface.verticalBlocked", "u32", true),
  field("SURFACE_VALID", "surface.valid", "u32", true),
  field("SURFACE_DF_APPLIED", "surface.dfApplied", "u32", true),
  field("SURFACE_STATE6_REQUESTED", "surface.state6Requested", "u32", true),
  field("SURFACE_LAST_KIND", "surface.lastKind", "u32", true),
  field("SURFACE_LAST_BLOCKED", "surface.lastBlocked", "u32", true),
  field("SURFACE_LAST_CODE", "surface.lastCode", "u32", true),
  field("SURFACE_LAST_MESH", "surface.lastMesh", "u32", true),
  field("SURFACE_LAST_VELOCITY", "surface.lastVelocity", "vec3", true),
  field("SURFACE_LAST_VELOCITY_DELTA", "surface.lastVelocityDelta", "vec3", true),
  field("SURFACE_LAST_FORCE", "surface.lastForce", "vec3", true),
  field("SURFACE_LAST_DRAG_SCALE", "surface.lastDragScale", "f32", true),
  field("SURFACE_LAST_PARAM", "surface.lastParam", "f32", true),
  field("SURFACE_LAST_ANIM_STATE", "surface.lastAnimState", "u32", true),
  field("SURFACE_LAST_ANIM_MS", "surface.lastAnimMs", "u32", true),
  field("SURFACE_LAST_STATE6", "surface.lastState6", "bool", true),
  field("SURFACE_LAST_COOLDOWN_MS", "surface.lastCooldownMs", "u32", true),
  field("SURFACE_LAST_FLAGS", "surface.lastFlags", "u32", true),
  field("RAIL_REGISTRATION_STATE", "rail.registrationState", "u32", true),
  field("RAIL_REGISTRATION_MESH", "rail.registrationMesh", "u32", true),
  field("RAIL_REGISTRATION_GENERATION", "rail.registrationGeneration", "u32", true),
  field("RAIL_BLOB_GENERATION", "rail.blobGeneration", "u32", true),
  field("RAIL_BLOB_CURRENT", "rail.blobCurrent", "bool", true),
  field("RAIL_BLOB_STALE", "rail.blobStale", "bool", true),
  field("RAIL_CLAMP_PERMITTED", "rail.clampPermitted", "bool", true),
  field("RAIL_PROJECTION_DISTANCE", "rail.projectionDistance", "f32", true),
]);

/*
 * v3 boost/start/transform group (ids 124..144).  Append only: the
 * v2 ids above remain frozen.  `0xFFFFFF` is a legal value when present.
 */
export const REKART_PHYS_STEP_SNAPSHOT_BOOST_FIELDS = Object.freeze([
  field("BOOST_ACTION_STATE", "boost.actionState", "u32", true),
  field("BOOST_ACTION_REMAINING_MS", "boost.actionRemainingMs", "f32", true),
  field("BOOST_ACTIVE", "boost.active", "bool", true),
  field("BOOST_KIND", "boost.kind", "u32", true),
  field("BOOST_DRIVE_BASE", "boost.driveBase", "f32", true),
  field("BOOST_DRIVE_FACTOR", "boost.driveFactor", "f32", true),
  field("BOOST_EXTRA_FORCE", "boost.extraForce", "vec3", true),
  field("BOOST_EXTRA_ACCEL", "boost.extraAccel", "f32", true),
  field("BOOST_V_TERM_APPLIED", "boost.vTermApplied", "bool", true),
  field("BOOST_V_TERM_WINDOW_BLOCKED", "boost.vTermWindowBlocked", "bool", true),
  field("BOOST_START_ACTIVE", "boost.startActive", "bool", true),
  field("BOOST_START_FORCE", "boost.startForce", "f32", true),
  field("BOOST_TRANSFORM_ACTIVE", "boost.transformActive", "bool", true),
  field("BOOST_TRANSFORM_REMAINING_MS", "boost.transformRemainingMs", "f32", true),
  field("BOOST_RAIL_ACCEL_FACTOR", "boost.railAccelFactor", "f32", true),
  field("BOOST_RAIL_ACCEL_SOURCE", "boost.railAccelSource", "u32", true),
  field("BOOST_FLAGS_PRESENT", "boost.flagsPresent", "u32", true),
  field("BOOST_PARTIAL_FLAGS", "boost.partialFlags", "u32", true),
  field("BOOST_DURATION_SOURCE", "boost.durationSource", "u32", true),
  field("BOOST_ITEM_TYPE", "boost.itemType", "u32", true),
  field("BOOST_EFFECT_COOLDOWN_MS", "boost.effectCooldownMs", "f32", true),
]);

export const REKART_PHYS_STEP_SNAPSHOT_FIELDS = Object.freeze([
  ...REKART_PHYS_STEP_SNAPSHOT_V2_FIELDS,
  ...REKART_PHYS_STEP_SNAPSHOT_BOOST_FIELDS,
]);

export const REKART_PHYS_STEP_SNAPSHOT_V3_FIELD_COUNT =
  REKART_PHYS_STEP_SNAPSHOT_FIELDS.length;
export const REKART_PHYS_STEP_SNAPSHOT_V3_COMPONENT_COUNT =
  REKART_PHYS_STEP_SNAPSHOT_FIELDS.reduce(
    (sum, entry) => sum + KIND_COMPONENTS[entry.kind],
    0,
  );
export const REKART_PHYS_STEP_SNAPSHOT_V3_PAYLOAD_BYTES =
  REKART_PHYS_STEP_SNAPSHOT_V3_COMPONENT_COUNT * 4;
export const REKART_PHYS_STEP_SNAPSHOT_V3_WIRE_BYTES =
  REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES + REKART_PHYS_STEP_SNAPSHOT_V3_PAYLOAD_BYTES;

export const REKART_PHYS_STEP_SNAPSHOT_FIELD_INDEX = Object.freeze(
  Object.fromEntries(REKART_PHYS_STEP_SNAPSHOT_FIELDS.map((entry, index) => [
    entry.id,
    index,
  ])),
);

/*
 * Single-source-of-truth RKST v3 wire word layout derived directly from
 * `REKART_PHYS_STEP_SNAPSHOT_FIELDS`. `presenceHeaderWord` is the 32-bit word
 * offset inside the 40-byte RKST header (bytes 16, 20, 28, 32, 36 -> words
 * 4, 5, 7, 8, 9); `payloadWordOffset` is the 32-bit float32 word offset from
 * the start of the wire (header 10 words + component offset).
 */
const RKST_PRESENCE_HEADER_WORDS = Object.freeze([4, 5, 7, 8, 9]);
export const REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT = Object.freeze((() => {
  const layout = Object.create(null);
  let componentCursor = 0;
  const headerWords = REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES >>> 2;
  for (let index = 0; index < REKART_PHYS_STEP_SNAPSHOT_FIELDS.length; index++) {
    const entry = REKART_PHYS_STEP_SNAPSHOT_FIELDS[index];
    const components = KIND_COMPONENTS[entry.kind];
    const wordIdx = index >>> 5;
    layout[entry.id] = Object.freeze({
      index,
      presenceHeaderWord: RKST_PRESENCE_HEADER_WORDS[wordIdx],
      presenceMask: (1 << (index & 31)) >>> 0,
      payloadWordOffset: headerWords + componentCursor,
      kind: entry.kind,
      components,
    });
    componentCursor += components;
  }
  return layout;
})());

export const REKART_PHYS_STEP_SNAPSHOT_FIELD_COUNT = REKART_PHYS_STEP_SNAPSHOT_FIELDS.length;
export const REKART_PHYS_STEP_SNAPSHOT_COMPONENT_COUNT =
  REKART_PHYS_STEP_SNAPSHOT_FIELDS.reduce(
    (sum, entry) => sum + KIND_COMPONENTS[entry.kind],
    0,
  );
export const REKART_PHYS_STEP_SNAPSHOT_PAYLOAD_BYTES =
  REKART_PHYS_STEP_SNAPSHOT_COMPONENT_COUNT * 4;
export const REKART_PHYS_STEP_SNAPSHOT_WIRE_BYTES =
  REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES + REKART_PHYS_STEP_SNAPSHOT_PAYLOAD_BYTES;

const GROUP_NAMES = Object.freeze([
  "frame",
  "kart",
  "gauge",
  "drift",
  "collision",
  "rail",
  "course",
  "surface",
  "boost",
]);
const GROUP_KEYS = Object.freeze(Object.fromEntries(GROUP_NAMES.map((group) => [
  group,
  REKART_PHYS_STEP_SNAPSHOT_FIELDS
    .filter((entry) => entry.path.startsWith(`${group}.`))
    .map((entry) => entry.path.slice(group.length + 1)),
])));

/* ------------------------- flat WASM IO layout --------------------------- */

export const REKART_PHYS_STEP_IO_FLOATS = 340;
export const REKART_PHYS_STEP_STATE_OFFSET = 0;
export const REKART_PHYS_STEP_CONFIG_OFFSET = 56;
export const REKART_PHYS_STEP_FLAGS_OFFSET = 143;
export const REKART_PHYS_STEP_CONTACT_OFFSET = 175;
export const REKART_PHYS_STEP_SCENE_OFFSET = 280;
export const REKART_PHYS_STEP_EXTRAS_OFFSET = 296;
export const REKART_PHYS_STEP_STATE_FLOATS = 56;
export const REKART_PHYS_STEP_CONFIG_FLOATS = 87;
export const REKART_PHYS_STEP_FLAGS_FLOATS = 32;
export const REKART_PHYS_STEP_SCENE_FLOATS = 16;
export const REKART_PHYS_STEP_EXTRAS_FLOATS = 44;
export const REKART_PHYS_STEP_CONTACT_FLOATS = 7;
export const REKART_PHYS_STEP_CONTACT_LIMIT = 15;
export const REKART_PHYS_STEP_CONTACT_REGION_FLOATS =
  REKART_PHYS_STEP_CONTACT_LIMIT * REKART_PHYS_STEP_CONTACT_FLOATS;
export const REKART_PHYS_STEP_CONTACT_SCENE_OFFSET =
  REKART_PHYS_STEP_CONTACT_OFFSET + REKART_PHYS_STEP_CONTACT_REGION_FLOATS;
export const REKART_PHYS_STEP_EXTRAS_HEADER_FLOATS = 4;
export const REKART_PHYS_STEP_SURFACE_REQUEST_FLOATS = 10;
export const REKART_PHYS_STEP_SURFACE_EVENT_LIMIT = 4;
export const REKART_PHYS_STEP_EXTRAS_MAGIC = 0x58454b52; // "RKEX"
export const REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING = 0x1;
export const REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE = 0x2;

export const REKART_PHYS_STEP_STATE_IO_FIELDS = Object.freeze([
  "POSITION_X", "POSITION_Y", "POSITION_Z",
  "ORIENTATION_W", "ORIENTATION_X", "ORIENTATION_Y", "ORIENTATION_Z",
  "VELOCITY_X", "VELOCITY_Y", "VELOCITY_Z",
  "ANGULAR_X", "ANGULAR_Y", "ANGULAR_Z",
  "RIGHT_X", "RIGHT_Y", "RIGHT_Z",
  "UP_X", "UP_Y", "UP_Z",
  "FORWARD_X", "FORWARD_Y", "FORWARD_Z",
  "STEER_ANGLE", "PREVIOUS_STEER_ANGLE", "REVERSE_TIMER",
  "TIRE_SLIP_LON", "TIRE_SLIP_LAT",
  "DRIFT_STATE", "DRIFT_TRANSITION_S", "DRIFT_RAIL_AGE_S",
  "DRIFT_CHARGE_AGE_S", "DRIFT_TRIGGER_TIMER_S", "DRIFT_COOLDOWN_S",
  "DRIFT_POST_DRIFT_S", "DRIFT_AIR_TIMER_S", "DRIFT_WHEEL_SLIP_THRESHOLD",
  "DRIFT_INPUT_ACTIVE", "DRIFT_TRIGGER_ACTIVE", "DRIFT_ENTRY_WAS_FORWARD",
  "DRIFT_AIR_MARK",
  "GAUGE_COMMITTED", "GAUGE_PENDING", "GAUGE_AGE", "GAUGE_LAST_PENDING",
  "GAUGE_SESSION", "GAUGE_PENDING_NONZERO", "GAUGE_WALL_RATE",
  "GAUGE_WALL_PENDING", "GAUGE_WALL_ARM_SPEED_KMH", "GAUGE_WALL_ARM_MS",
  "GAUGE_WALL_LAST_MS",
  "WALL_EVENT_ARMED", "WALL_EVENT_LAST_MS", "WALL_EVENT_COUNT",
  "TIME_MS", "DRIFT_RECHECK_S",
]);

export const REKART_PHYS_STEP_CONFIG_IO_FIELDS = Object.freeze([
  "MASS", "WEIGHT", "FORWARD_ACCEL_FORCE", "BACKWARD_ACCEL_FORCE",
  "ACCELERATOR_SCALE", "GRIP_BRAKE_FORCE", "SLIP_BRAKE_FORCE",
  "DRIFT_ESCAPE_FORCE", "DRIFT_BOOST_MUL", "DRAFT_MUL", "AIR_FRICTION",
  "DRAG_FACTOR", "DRAG_SCALE", "DF_MULTIPLIER",
  "DRIVE_AXIS_X", "DRIVE_AXIS_Y", "DRIVE_AXIS_Z",
  "CONTACT_AXIS_X", "CONTACT_AXIS_Y", "CONTACT_AXIS_Z",
  "MAX_STEER_DEG", "STEER_CONSTRAINT", "STEER_EXPONENT_SCALE",
  "FRONT_GRIP_FACTOR", "REAR_GRIP_FACTOR", "DRIFT_SLIP_FACTOR",
  "DRIFT_LEAN_FACTOR", "STEER_LEAN_FACTOR", "CORNER_DRAW_FACTOR",
  "DRIFT_TRIGGER_FACTOR", "MOTORCYCLE_CHARGE", "WHEEL_CURVE_A",
  "WHEEL_CURVE_B",
  "WHEEL_PARAM_0", "WHEEL_PARAM_1", "WHEEL_PARAM_2", "WHEEL_PARAM_3", "WHEEL_PARAM_4",
  "WHEEL_PARAM_5", "WHEEL_PARAM_6", "WHEEL_PARAM_7", "WHEEL_PARAM_8", "WHEEL_PARAM_9",
  "WHEEL_PARAM_10",
  "GAUGE_CAP", "DRIFT_GAUGE_FACTOR", "GAUGE_PRESERVE_FRACTION",
  "CHARGE_BOOST_BY_SPEED", "CHARGE_BOOST_BY_SPEED_ADDED",
  "AUTO_CHARGE_LOW_SPEED_KMH", "SPEED_KMH", "DRAFT_TICK",
  "DRIFT_TRIGGER_TIME_S", "WALL_MAX_VEL_LOSS", "WALL_MIN_VEL_LOSS",
  "WALL_MIN_VEL_BOUND", "WALL_COOLDOWN_MS",
  "BODY_TO_WORLD_00", "BODY_TO_WORLD_01", "BODY_TO_WORLD_02",
  "BODY_TO_WORLD_10", "BODY_TO_WORLD_11", "BODY_TO_WORLD_12",
  "BODY_TO_WORLD_20", "BODY_TO_WORLD_21", "BODY_TO_WORLD_22",
  "RESERVED_CONFIG_0", "RESERVED_CONFIG_1", "RESERVED_CONFIG_2",
  "RESERVED_CONFIG_3", "RESERVED_CONFIG_4", "RESERVED_CONFIG_5",
  "RESERVED_CONFIG_6", "RESERVED_CONFIG_7", "RESERVED_CONFIG_8",
  "RESERVED_CONFIG_9", "RESERVED_CONFIG_10", "RESERVED_CONFIG_11",
  "RESERVED_CONFIG_12", "SURFACE_BOOST_FLAG",
  "BOOST_START_BOOSTER_TIME_ITEM_MS", "BOOST_ITEM_BOOSTER_TIME_MS",
  "BOOST_TEAM_BOOSTER_TIME_MS", "BOOST_ANIMAL_BOOSTER_TIME_MS",
  "BOOST_SPEED_TYPE",
  "ITEM_USE_COUNT", "ITEM_USE_TIME",
]);

export const REKART_PHYS_STEP_FLAG_IO_FIELDS = Object.freeze([
  "AUX_BLOCKED", "REAR_CONTACT", "GROUNDED", "BRAKE_GATE",
  "AUX_BRAKE_ACTIVE", "DRAFT", "DRIFT_LOCK", "SELECTOR",
  "REVERSE_STEERING", "WHEEL_SLIP_INDEX", "WHEEL_EVENT",
  "MOTORCYCLE_TYPE", "MOTORCYCLE_ROLL_WINDOW_EXPIRED",
  "SOFT_CONTACT_PRIMARY", "SOFT_CONTACT_REAR", "WALL_EVENT_SUPPRESSED",
  "GAUGE_CONTAINER_ACTIVE", "SLOT_EQUIPPED", "SLOT_ACTIVE", "PEER_COLLISION_ALLOWED",
  "COLLISION_SOURCE", "RAIL_MISSING", "RAIL_STATE1_ENTRY", "EFFECT_EVENT",
  "WALL_HIT", "WALL_FULL_EVENT", "AUTO_CHARGE_ANIM_ACTIVE",
  "CONTACT_COUNT", "DYNAMICS_DISABLED", "RESERVED_FLAG_0",
  "RESERVED_FLAG_1", "RESERVED_FLAG_2",
]);

export const REKART_PHYS_STEP_SCENE_IO_FIELDS = Object.freeze([
  "ACTIVE", "FLAGS", "RAIL_MESH_INDEX", "BOUNDS_MIN_X", "BOUNDS_MIN_Y",
  "BOUNDS_MIN_Z", "BOUNDS_MAX_X", "BOUNDS_MAX_Y", "BOUNDS_MAX_Z",
  "RAIL_MIN_SPEED", "RAIL_MAX_SPEED", "GROUND_COLLISION_SCALE_X",
  "GROUND_COLLISION_SCALE_Y", "GROUND_WHEEL_OFFSET_SCALE",
  "GROUND_HW_HIT", "GROUND_ITEM_OBSTACLE_COUNT",
]);

export const REKART_PHYS_STEP_EXTRAS_IO_FIELDS = Object.freeze([
  "FLAGS", "START_LINE_ADVANCE", "SURFACE_EVENT_COUNT", "RESERVED_EXTRAS",
]);

/* MESH_INDEX is a diagnostic f32 slot: -1 is the flat-transport absent
 * sentinel (maps to REKART_PHYS_STEP_MESH_INDEX_ABSENT in C); other values must be
 * 0..REKART_PHYS_U32_WIRE_MAX. */
export const REKART_PHYS_STEP_SURFACE_REQUEST_IO_FIELDS = Object.freeze([
  "SURFACE_CODE", "MESH_INDEX", "NORMAL_X", "NORMAL_Y", "NORMAL_Z",
  "KIND", "VALUE_0", "VALUE_1", "VALUE_2", "VALUE_3",
]);

function indexMap(list) {
  return Object.freeze(Object.fromEntries(list.map((name, index) => [name, index])));
}

export const REKART_PHYS_STEP_STATE_IO_INDEX = indexMap(REKART_PHYS_STEP_STATE_IO_FIELDS);
export const REKART_PHYS_STEP_CONFIG_IO_INDEX = indexMap(REKART_PHYS_STEP_CONFIG_IO_FIELDS);
export const REKART_PHYS_STEP_FLAG_IO_INDEX = indexMap(REKART_PHYS_STEP_FLAG_IO_FIELDS);
export const REKART_PHYS_STEP_SCENE_IO_INDEX = indexMap(REKART_PHYS_STEP_SCENE_IO_FIELDS);
export const REKART_PHYS_STEP_EXTRAS_IO_INDEX = indexMap(REKART_PHYS_STEP_EXTRAS_IO_FIELDS);
export const REKART_PHYS_STEP_SURFACE_REQUEST_IO_INDEX =
  indexMap(REKART_PHYS_STEP_SURFACE_REQUEST_IO_FIELDS);

/* ------------------------ boost module IO --------------------------- */
/*
 * Flat WASM test transport for `rekart_phys_boost_evaluate` (mirrors
 * `rekart_phys_boost.h`).  This is not step state; the step uses the typed C
 * structs.  `REKART_PHYS_BOOST_IO_ABSENT` is the transport null sentinel (-1).
 */
export const REKART_PHYS_BOOST_IO_ABSENT = -1;
/* Step transport: RESERVED_CONFIG_12 speed/wall presence enum. */
export const REKART_PHYS_STEP_BOOST_PARAM_PRESENCE_LEGACY = 0;
export const REKART_PHYS_STEP_BOOST_PARAM_PRESENCE_NONE = 1;
export const REKART_PHYS_STEP_BOOST_PARAM_PRESENCE_SPEED = 2;
export const REKART_PHYS_STEP_BOOST_PARAM_PRESENCE_WALL = 3;
export const REKART_PHYS_STEP_BOOST_PARAM_PRESENCE_BOTH = 4;
export const REKART_PHYS_BOOST_IO_PARAM_OFFSET = 0;
export const REKART_PHYS_BOOST_IO_INPUT_OFFSET = 19;
export const REKART_PHYS_BOOST_IO_OUTPUT_OFFSET = 50;
export const REKART_PHYS_BOOST_IO_PARAM_FLOATS = 19;
export const REKART_PHYS_BOOST_IO_INPUT_FLOATS = 31;
export const REKART_PHYS_BOOST_IO_OUTPUT_FLOATS = 22;
export const REKART_PHYS_BOOST_IO_FLOATS =
  REKART_PHYS_BOOST_IO_PARAM_FLOATS + REKART_PHYS_BOOST_IO_INPUT_FLOATS +
  REKART_PHYS_BOOST_IO_OUTPUT_FLOATS;

export const REKART_PHYS_BOOST_IO_PARAM_FIELDS = Object.freeze([
  "FORWARD_ACCEL_FORCE", "MASS", "ACCELERATOR_SCALE",
  "BOOST_ACCEL_FACTOR", "TRANS_ACCEL_FACTOR", "DUAL_MUL_ACCEL_FACTOR",
  "INST_ACCEL_FACTOR", "DRIFT_BOOST_MUL", "DRAFT_MUL",
  "RAIL_ACCEL_FACTOR", "START_FORCE_SPEED", "START_FORCE_ITEM",
  "START_BOOSTER_TIME_MS", "NORMAL_BOOSTER_TIME_MS",
  "DRIFT_ESCAPE_FORCE", "GRIP_BRAKE_FORCE", "SLIP_BRAKE_FORCE",
  "SPEED_KMH", "WALL_MIN_VEL_BOUND",
]);

export const REKART_PHYS_BOOST_IO_INPUT_FIELDS = Object.freeze([
  "FLAGS_PRESENT", "ACTION_STATE", "ACTION_REMAINING_MS",
  "START_ACTIVE", "AFTER_BOOST_ACTIVE", "TRANSFORM_ITEM_ACTIVE", "DUAL_ACTIVE",
  "INST_ACTIVE", "INST_DOUBLE", "BOOST_INPUT_AUX_A", "BOOST_INPUT_AUX_B",
  "DRIFT_LOCK", "DRAFT", "DRIFT_ESCAPE_ACTIVE",
  "CONTROL_LOCK", "RAIL_GATE_OK", "ITEM_TYPE", "DURATION_SOURCE",
  "EFFECT_COOLDOWN_MS", "RAIL_PROJ_X", "RAIL_PROJ_Y", "RAIL_PROJ_Z",
  "POSITION_X", "POSITION_Y", "POSITION_Z",
  "FORWARD_X", "FORWARD_Y", "FORWARD_Z", "DRIFT_STATE",
  "RAIL_ACCEL_SOURCE", "SPEED_TYPE",
]);

export const REKART_PHYS_BOOST_IO_OUTPUT_FIELDS = Object.freeze([
  "DRIVE_BASE", "DRIVE_FACTOR", "EXTRA_FORCE_X", "EXTRA_FORCE_Y",
  "EXTRA_FORCE_Z", "EXTRA_ACCEL", "START_FORCE", "RAIL_ACCEL_FACTOR",
  "RAIL_ACCEL_SOURCE", "DURATION_SOURCE", "ITEM_TYPE",
  "EFFECT_COOLDOWN_MS", "FLAGS_PRESENT", "START_ACTIVE",
  "BOOST_ACTIVE", "TRANSFORM_ACTIVE", "BOOST_KIND", "V_TERM_APPLIED",
  "V_TERM_WINDOW_BLOCKED", "ACTION_STATE", "ACTION_REMAINING_MS",
  "PARTIAL_FLAGS",
]);

export const REKART_PHYS_BOOST_IO_PARAM_INDEX = indexMap(REKART_PHYS_BOOST_IO_PARAM_FIELDS);
export const REKART_PHYS_BOOST_IO_INPUT_INDEX = indexMap(REKART_PHYS_BOOST_IO_INPUT_FIELDS);
export const REKART_PHYS_BOOST_IO_OUTPUT_INDEX = indexMap(REKART_PHYS_BOOST_IO_OUTPUT_FIELDS);

export function boostIoParamIndex(name) {
  if (!(name in REKART_PHYS_BOOST_IO_PARAM_INDEX)) {
    throw new TypeError(`unknown boost param IO field ${name}`);
  }
  return REKART_PHYS_BOOST_IO_PARAM_OFFSET + REKART_PHYS_BOOST_IO_PARAM_INDEX[name];
}
export function boostIoInputIndex(name) {
  if (!(name in REKART_PHYS_BOOST_IO_INPUT_INDEX)) {
    throw new TypeError(`unknown boost input IO field ${name}`);
  }
  return REKART_PHYS_BOOST_IO_INPUT_OFFSET + REKART_PHYS_BOOST_IO_INPUT_INDEX[name];
}
export function boostIoOutputIndex(name) {
  if (!(name in REKART_PHYS_BOOST_IO_OUTPUT_INDEX)) {
    throw new TypeError(`unknown boost output IO field ${name}`);
  }
  return REKART_PHYS_BOOST_IO_OUTPUT_OFFSET + REKART_PHYS_BOOST_IO_OUTPUT_INDEX[name];
}

/* ------------------ action grant transport -------------------- */
/*
 * Mirror of the C `rekart_phys_step_grant_kind` enum and the flat grant probes.
 * The C table (`rekart_phys_step_grant_table_ptr`) remains the single truth; these
 * constants only name the rows for callers/tests.  `RESERVED_CONFIG_0` now
 * carries the kind (not a raw action state) and `RESERVED_CONFIG_1` the
 * optional duration override (negative = table).
 *
 * Every timed action state (state 3 included) stores the granted ms
 * as remaining duration and clears to state 0 on expiry; the state-10 dual
 * row uses the remaining-duration dual grant path.
 * The surface producer applies the repeat-contact gate (action state
 * already 13..16) before the JM/DJ/MZ grant, so a repeated contact does not
 * reset the 1000/3000 ms; the general applier still refreshes caller grants.
 * The diagnostic index ELAPSED_MS (15) is `granted_duration_ms -
 * remaining_ms` for dual eligibility comparison;
 * SURFACE_REPEAT_SKIPPED (18) is the repeat-contact gate counter.
 */
export const REKART_PHYS_STEP_GRANT_KIND = Object.freeze({
  NONE: 0,
  CLEAR: 1,
  INPUT_STATE: 2,
  START_SPEED: 3,
  START_ITEM: 4,
  ITEM_NORMAL: 5,
  ITEM_ITEM: 6,
  TEAM: 7,
  ANIMAL: 8,
  ANIMAL_VARIANT: 9,
  STATE7: 10,
  STATE8_LONG: 11,
  STATE8_SHORT: 12,
  DUAL_REMAINING: 13,
  SURFACE_DJ5: 14,
  SURFACE_JM: 15,
  SURFACE_JM_REPLACE: 16,
  SURFACE_MZ: 17,
  AFTER_BOOSTER: 18,
  KIND_COUNT: 19,
});

export const REKART_PHYS_STEP_GRANT_DURATION = Object.freeze({
  NONE: 0,
  CONSTANT: 1,
  SPEC: 2,
  CURRENT: 3,
  SURFACE: 4,
  OVERRIDE: 5,
});

export const REKART_PHYS_STEP_GRANT_STATUS = Object.freeze({
  OK: 0,
  INVALID_KIND: 1,
  SURFACE_OWNED: 2,
  NO_DURATION: 3,
  THROTTLE_GATE: 4,
  INVALID_ARGUMENT: 5,
});

export const REKART_PHYS_STEP_GRANT_TABLE_FLOATS_PER_ROW = 6;
export const REKART_PHYS_STEP_GRANT_STATE_FLOATS = 19;
export const REKART_PHYS_STEP_GRANT_STATE_INDEX = Object.freeze({
  STATE: 0,
  REMAINING_MS: 1,
  KIND: 2,
  DURATION_SOURCE: 3,
  PURE: 4,
  GRANT_COUNT: 5,
  REFRESH_COUNT: 6,
  SIDE_EFFECT_COUNT: 7,
  PURE_SET_COUNT: 8,
  START_COUNT: 9,
  STATE34_COUNT: 10,
  GATE_REJECT_COUNT: 11,
  NO_DURATION_COUNT: 12,
  GRANTED_DURATION_MS: 13,
  LAST_STATUS: 14,
  ELAPSED_MS: 15,
  TABLE_STATE: 16,
  TABLE_SIDE_EFFECTS: 17,
  SURFACE_REPEAT_SKIPPED: 18,
});

/*
 * Dev-only slot-consume mirror (`rekart_phys_step_slot_consume_ptr`).  The
 * C state is authoritative; this only names the 14-float probe.  The caller
 * supplies slotEquipped + spec useCount/useTime; active/expiry/totals/counts
 * are core state.
 */
export const REKART_PHYS_STEP_SLOT_CONSUME_FLOATS = 14;
export const REKART_PHYS_STEP_SLOT_CONSUME_INDEX = Object.freeze({
  SLOT_ACTIVE: 0,
  SLOT_USE_TOTAL: 1,
  SLOT_USE_COUNT: 2,
  CONSUME_COUNT: 3,
  RELEASE_COUNT: 4,
  LAST_STATUS: 5,
  RESERVED: 6,
  SLOT_EXPIRY_MS: 7,
  COOLDOWN_MS: 8,
  USE_COUNT: 9,
  USE_TIME_MS: 10,
  SLOT_GATE_STATE: 11,
  NOW_MS: 12,
  SLOT_EQUIPPED: 13,
});
export const REKART_PHYS_STEP_SLOT_CONSUME_STATUS = Object.freeze({
  OK: 0,
  APPLIED: 1,
  RELEASED: 2,
  NO_SLOT_EQUIPPED: 3,
  DORMANT: 4,
  SLOT_ACTIVE: 5,
  COOLDOWN: 6,
  SLOT_COUNT_MISMATCH: 7,
  SLOT_GATE_BLOCKED: 8,
  INVALID_ARGUMENT: 9,
});

/*
 * Dev-only nitro mirror (`rekart_phys_step_nitro_ptr`).  The C state is
 * authoritative; this only names the 12-float probe.  Not RKST/flat IO.
 */
export const REKART_PHYS_STEP_NITRO_FLOATS = 12;
export const REKART_PHYS_STEP_NITRO_INDEX = Object.freeze({
  PREV_BOOST: 0,
  PRESS_COUNT: 1,
  GRANTED_COUNT: 2,
  WINDOW_SKIPPED: 3,
  THROTTLE_SKIPPED: 4,
  SPEND_ATTEMPTS: 5,
  SPEND_COUNT: 6,
  INSUFFICIENT_COUNT: 7,
  PARTIAL_FLAGS: 8,
  LAST_GRANT_STATUS: 9,
  LAST_GRANT_DURATION_MS: 10,
  GAUGE_COMMITTED: 11,
});
export const REKART_PHYS_STEP_NITRO_PARTIAL = Object.freeze({
  MODE_ABSENT: 0x00000001,
  EDGE: 0x00000002,
  SPEND_CADENCE: 0x00000004,
  GRANT_NO_GAUGE: 0x00000008,
  KNOWN: 0x0000000f,
});

/*
 * Ctrl item attempt status (`rekart_phys_step_nitro_last_status`).  This is a
 * shared C/JS enum; `test-rekart-phys-modern-nitro.js` checks it against the C
 * header so the app cannot grow a third copy.  The item-consume flow is a
 * user-confirmed product model, not an official event-6 identity.
 */
export const REKART_PHYS_STEP_NITRO_STATUS = Object.freeze({
  NONE: 0,
  OK: 1,
  WINDOW: 2,
  NO_THROTTLE: 3,
  NO_ITEM: 4,
  GRANT_REJECTED: 5,
});

/*
 * Flat-buffer index helpers.  The C enum values are region-relative; these
 * helpers add the region base so a test cannot accidentally write config
 * fields over state fields.
 */
export function stepStateIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_STATE_IO_INDEX)) {
    throw new TypeError(`unknown step state IO field ${name}`);
  }
  return REKART_PHYS_STEP_STATE_OFFSET + REKART_PHYS_STEP_STATE_IO_INDEX[name];
}
export function stepConfigIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_CONFIG_IO_INDEX)) {
    throw new TypeError(`unknown step config IO field ${name}`);
  }
  return REKART_PHYS_STEP_CONFIG_OFFSET + REKART_PHYS_STEP_CONFIG_IO_INDEX[name];
}
export function stepFlagIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_FLAG_IO_INDEX)) {
    throw new TypeError(`unknown step flag IO field ${name}`);
  }
  return REKART_PHYS_STEP_FLAGS_OFFSET + REKART_PHYS_STEP_FLAG_IO_INDEX[name];
}
export function stepSceneIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_SCENE_IO_INDEX)) {
    throw new TypeError(`unknown step scene IO field ${name}`);
  }
  return REKART_PHYS_STEP_SCENE_OFFSET + REKART_PHYS_STEP_SCENE_IO_INDEX[name];
}
export function stepExtrasIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_EXTRAS_IO_INDEX)) {
    throw new TypeError(`unknown step extras IO field ${name}`);
  }
  return REKART_PHYS_STEP_EXTRAS_OFFSET + REKART_PHYS_STEP_EXTRAS_IO_INDEX[name];
}
export function stepSurfaceRequestIoIndex(requestIndex, name) {
  if (requestIndex < 0 || requestIndex >= REKART_PHYS_STEP_SURFACE_EVENT_LIMIT) {
    throw new TypeError("step surface request index out of range");
  }
  if (!(name in REKART_PHYS_STEP_SURFACE_REQUEST_IO_INDEX)) {
    throw new TypeError(`unknown step surface request IO field ${name}`);
  }
  return REKART_PHYS_STEP_EXTRAS_OFFSET + REKART_PHYS_STEP_EXTRAS_HEADER_FLOATS +
    requestIndex * REKART_PHYS_STEP_SURFACE_REQUEST_FLOATS +
    REKART_PHYS_STEP_SURFACE_REQUEST_IO_INDEX[name];
}
export function stepContactIoIndex(contactIndex, component) {
  if (contactIndex < 0 || contactIndex >= REKART_PHYS_STEP_CONTACT_LIMIT ||
      component < 0 || component >= REKART_PHYS_STEP_CONTACT_FLOATS) {
    throw new TypeError("step contact IO index out of range");
  }
  return REKART_PHYS_STEP_CONTACT_OFFSET +
    contactIndex * REKART_PHYS_STEP_CONTACT_FLOATS + component;
}

/* ---------------------- core-owned query transport ------------------ */

/*
 * The typed `rekart_phys_step_query` is written directly at
 * `rekart_phys_step_query_ptr()` (12 32-bit words) and validated by
 * `rekart_phys_step_load_query()`.  The list below mirrors the C struct order; the
 * u32/f32 kind is only documentation for the test writer.  The query block is
 * NOT part of the 338-float `rekart_phys_step_io` staging block and NOT part of
 * RKST.
 */
export const REKART_PHYS_STEP_QUERY_MAGIC = 0x51534b52; // "RKSQ" bytes
export const REKART_PHYS_STEP_QUERY_FLAG_ENABLED = 0x1;
export const REKART_PHYS_STEP_QUERY_FLAG_SOURCE_TRACK = 0x2;
export const REKART_PHYS_STEP_QUERY_FLAG_KNOWN = 0x3;
export const REKART_PHYS_STEP_QUERY_CONTACT_CAP = 39;
export const REKART_PHYS_STEP_QUERY_WORDS = 12;

export const REKART_PHYS_STEP_QUERY_IO_FIELDS = Object.freeze([
  field(0, "QUERY_MAGIC", "u32", false),
  field(1, "QUERY_FLAGS", "u32", false),
  field(2, "QUERY_SCENE_GENERATION", "u32", false),
  field(3, "QUERY_RESERVED0", "u32", false),
  field(4, "QUERY_COLLISION_SCALE_X", "f32", false),
  field(5, "QUERY_COLLISION_SCALE_Y", "f32", false),
  field(6, "QUERY_RAY_SCALE_0", "f32", false),
  field(7, "QUERY_RAY_SCALE_1", "f32", false),
  field(8, "QUERY_RAY_SCALE_2", "f32", false),
  field(9, "QUERY_RESERVED1", "f32", false),
  field(10, "QUERY_RESERVED2", "u32", false),
  field(11, "QUERY_RESERVED3", "u32", false),
]);

export const REKART_PHYS_STEP_QUERY_DIAG_MAGIC = 0x51444b52; // "RKDQ" bytes
export const REKART_PHYS_STEP_QUERY_DIAG_TRACE = 4;
export const REKART_PHYS_STEP_QUERY_DIAG_WORDS = 21;

export const REKART_PHYS_STEP_QUERY_DIAG_FIELDS = Object.freeze([
  "DIAG_MAGIC",
  "DIAG_ENABLED",
  "DIAG_SUBSTEPS",
  "DIAG_QUERIES",
  "DIAG_COLLECTED_TOTAL",
  "DIAG_PACKED_TOTAL",
  "DIAG_IGNORED_TOTAL",
  "DIAG_TRUNCATED_BY_SCRATCH",
  "DIAG_SCENE_GENERATION",
  "DIAG_CAPACITY",
  "DIAG_LAST_COLLECTED",
  "DIAG_LAST_PACKED",
  "DIAG_LAST_MESH",
  "DIAG_LAST_TRIANGLE",
  "DIAG_LAST_SURFACE_CODE",
  "DIAG_LAST_RAIL_SURFACE_ID",
  "DIAG_TRACE_COUNT",
  "DIAG_TRACE_COLLECTED_0",
  "DIAG_TRACE_COLLECTED_1",
  "DIAG_TRACE_COLLECTED_2",
  "DIAG_TRACE_COLLECTED_3",
]);

export const REKART_PHYS_STEP_QUERY_DIAG_INDEX = Object.freeze(
  Object.fromEntries(
    REKART_PHYS_STEP_QUERY_DIAG_FIELDS.map((name, index) => [name, index]),
  ),
);

export function stepQueryIoIndex(name) {
  const entry = REKART_PHYS_STEP_QUERY_IO_FIELDS.find((item) => item.path === name);
  if (entry === undefined) {
    throw new TypeError(`unknown step query IO field ${name}`);
  }
  return entry.id;
}

export function stepQueryDiagIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_QUERY_DIAG_INDEX)) {
    throw new TypeError(`unknown step query diagnostic field ${name}`);
  }
  return REKART_PHYS_STEP_QUERY_DIAG_INDEX[name];
}

export function stepQueryDiagTraceIndex(index) {
  if (!Number.isInteger(index) || index < 0 ||
      index >= REKART_PHYS_STEP_QUERY_DIAG_TRACE) {
    throw new TypeError("step query diagnostic trace index out of range");
  }
  return REKART_PHYS_STEP_QUERY_DIAG_INDEX.DIAG_TRACE_COLLECTED_0 + index;
}

/* -------------------- dev-only step ground producer ------------------- */
/*
 * Mirrors `rekart_phys_step_ground_diag` (50 words).  This is a separate dev
 * transport, not a RKST group and not part of the 340-float step IO block.
 * The producer is enabled by the scene FLAG_GROUND (0x4); the diag records
 * the produced query outputs and the explicit caller-fallback reason.  The
 * suspension contact axis (`SUSPENSION_CONTACT_AXIS`) is separate from the 4-wheel
 * `CONTACT_AXIS`.
 */
export const REKART_PHYS_STEP_SCENE_FLAG_RAIL = 0x1;
export const REKART_PHYS_STEP_SCENE_FLAG_BOUNDS = 0x2;
export const REKART_PHYS_STEP_SCENE_FLAG_GROUND = 0x4;
export const REKART_PHYS_STEP_SCENE_FLAG_KNOWN = 0x7;
export const REKART_PHYS_STEP_GROUND_DIAG_MAGIC = 0x47444b52; // "RKDG" bytes
export const REKART_PHYS_STEP_GROUND_DIAG_WORDS = 50;
export const REKART_PHYS_STEP_GROUND_FALLBACK_NONE = 0;
export const REKART_PHYS_STEP_GROUND_FALLBACK_ABSENT = 1;
export const REKART_PHYS_STEP_GROUND_FALLBACK_NOT_READY = 2;
export const REKART_PHYS_STEP_GROUND_FALLBACK_STALE = 3;
export const REKART_PHYS_STEP_GROUND_FALLBACK_INVALID = 4;
export const REKART_PHYS_STEP_GROUND_SCALE_SOURCE_NONE = 0;
export const REKART_PHYS_STEP_GROUND_SCALE_SOURCE_SCENE = 1;
export const REKART_PHYS_STEP_GROUND_SCALE_SOURCE_QUERY = 2;

export const REKART_PHYS_STEP_GROUND_DIAG_FIELDS = Object.freeze([
  "DIAG_MAGIC",
  "DIAG_ENABLED",
  "DIAG_SUBSTEPS",
  "DIAG_QUERIES",
  "DIAG_PRODUCED",
  "DIAG_FALLBACK",
  "DIAG_FALLBACK_REASON",
  "DIAG_RAN",
  "DIAG_STATUS",
  "DIAG_SCALE_SOURCE",
  "DIAG_GROUNDED_ANY",
  "DIAG_HIT_COUNT",
  "DIAG_SOFT_PRIMARY",
  "DIAG_SOFT_REAR",
  "DIAG_REAR_CONTACT",
  "DIAG_PARTIAL_FLAGS",
  "DIAG_SUSPENSION_COUNT",
  "DIAG_SUSPENSION_RAN",
  "DIAG_SUSPENSION_HIT_COUNT",
  "DIAG_SUSPENSION_A_RAN",
  "DIAG_SUSPENSION_B_RAN",
  "DIAG_SUSPENSION_A_HIT_COUNT",
  "DIAG_SUSPENSION_B_HIT_COUNT",
  "DIAG_DESCRIPTOR_KIND_AGGREGATE",
  "DIAG_DESCRIPTOR_RETURN_AGGREGATE",
  "DIAG_DESCRIPTOR_FLAGS_AGGREGATE",
  "DIAG_ITEM_OBSTACLE_PRESENT",
  "DIAG_SECOND_QUERY_RAN",
  "DIAG_SECOND_QUERY_HIT_COUNT",
  "DIAG_RESERVED",
  "DIAG_CONTACT_AXIS_0",
  "DIAG_CONTACT_AXIS_1",
  "DIAG_CONTACT_AXIS_2",
  "DIAG_SUSPENSION_CONTACT_AXIS_0",
  "DIAG_SUSPENSION_CONTACT_AXIS_1",
  "DIAG_SUSPENSION_CONTACT_AXIS_2",
  "DIAG_SUSPENSION_GRAVITY_0",
  "DIAG_SUSPENSION_GRAVITY_1",
  "DIAG_SUSPENSION_GRAVITY_2",
  "DIAG_DESCRIPTOR_DIR_AGGREGATE_0",
  "DIAG_DESCRIPTOR_DIR_AGGREGATE_1",
  "DIAG_DESCRIPTOR_DIR_AGGREGATE_2",
  "DIAG_WHEEL_GROUNDED_0",
  "DIAG_WHEEL_GROUNDED_1",
  "DIAG_WHEEL_GROUNDED_2",
  "DIAG_WHEEL_GROUNDED_3",
  "DIAG_WHEEL_SURFACE_CODE_0",
  "DIAG_WHEEL_SURFACE_CODE_1",
  "DIAG_WHEEL_SURFACE_CODE_2",
  "DIAG_WHEEL_SURFACE_CODE_3",
]);

export const REKART_PHYS_STEP_GROUND_DIAG_INDEX = Object.freeze(
  Object.fromEntries(
    REKART_PHYS_STEP_GROUND_DIAG_FIELDS.map((name, index) => [name, index]),
  ),
);

export function stepGroundDiagIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_GROUND_DIAG_INDEX)) {
    throw new TypeError(`unknown step ground diagnostic field ${name}`);
  }
  return REKART_PHYS_STEP_GROUND_DIAG_INDEX[name];
}

/* Dev-only suspension-row transport (25 words).  Same lifecycle
 * as the ground diag; not RKST and not the 340-float flat IO. */
export const REKART_PHYS_STEP_SUSPENSION_DIAG_MAGIC = 0x53444b52; // "RKDS"
export const REKART_PHYS_STEP_SUSPENSION_DIAG_WORDS = 25;
export const REKART_PHYS_STEP_SUSPENSION_SKIP_NONE = 0;
export const REKART_PHYS_STEP_SUSPENSION_SKIP_STATE_FLAG = 1;
export const REKART_PHYS_STEP_SUSPENSION_SKIP_NO_GROUND = 2;
export const REKART_PHYS_STEP_SUSPENSION_SKIP_AIR = 3;
export const REKART_PHYS_STEP_SUSPENSION_SKIP_INVALID = 4;

export const REKART_PHYS_STEP_SUSPENSION_DIAG_FIELDS = Object.freeze([
  "DIAG_MAGIC",
  "DIAG_RAN",
  "DIAG_SKIP_REASON",
  "DIAG_STATE_FLAG",
  "DIAG_LENGTH_0",
  "DIAG_LENGTH_1",
  "DIAG_LENGTH_2",
  "DIAG_LENGTH_3",
  "DIAG_VELOCITY_0",
  "DIAG_VELOCITY_1",
  "DIAG_VELOCITY_2",
  "DIAG_VELOCITY_3",
  "DIAG_S_0",
  "DIAG_S_1",
  "DIAG_S_2",
  "DIAG_S_3",
  "DIAG_GRAVITY_0",
  "DIAG_GRAVITY_1",
  "DIAG_GRAVITY_2",
  "DIAG_FORCE_0",
  "DIAG_FORCE_1",
  "DIAG_FORCE_2",
  "DIAG_TORQUE_0",
  "DIAG_TORQUE_1",
  "DIAG_TORQUE_2",
]);

export const REKART_PHYS_STEP_SUSPENSION_DIAG_INDEX = Object.freeze(
  Object.fromEntries(
    REKART_PHYS_STEP_SUSPENSION_DIAG_FIELDS.map((name, index) => [name, index]),
  ),
);

export function stepSuspensionDiagIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_SUSPENSION_DIAG_INDEX)) {
    throw new TypeError(`unknown step suspension diagnostic field ${name}`);
  }
  return REKART_PHYS_STEP_SUSPENSION_DIAG_INDEX[name];
}

/* Dev-only drift-attach producer transport (40 words). */
export const REKART_PHYS_STEP_DRIFT_ATTACH_DIAG_MAGIC = 0x41444b52; // "RKDA"
export const REKART_PHYS_STEP_DRIFT_ATTACH_DIAG_WORDS = 40;
export const REKART_PHYS_STEP_DRIFT_ATTACH_FALLBACK_NONE = 0;
export const REKART_PHYS_STEP_DRIFT_ATTACH_FALLBACK_NOT_READY = 2;
export const REKART_PHYS_STEP_DRIFT_ATTACH_FALLBACK_NO_REGISTRATION = 3; // retired
export const REKART_PHYS_STEP_DRIFT_ATTACH_FALLBACK_INVALID = 5;
export const REKART_PHYS_STEP_DRIFT_ATTACH_FALLBACK_RAIL_PROXY = 6; // retired
// No official state-1 entry (state != 1); the product drift path.
export const REKART_PHYS_STEP_DRIFT_ATTACH_FALLBACK_NO_STATE1 = 7;
// State 1 but no official rail-manager entry / query failed (fail closed).
export const REKART_PHYS_STEP_DRIFT_ATTACH_FALLBACK_NO_OFFICIAL_ENTRY = 8;
export const REKART_PHYS_STEP_DRIFT_ATTACH_ENT_NONE = 0;
export const REKART_PHYS_STEP_DRIFT_ATTACH_ENT_GROUND_DESCRIPTOR = 1;
export const REKART_PHYS_STEP_DRIFT_ATTACH_ENT_CENTER_RAY = 2;
/* Course graph current rail element as the attach entity. */
export const REKART_PHYS_STEP_DRIFT_ATTACH_ENT_RAIL_GRAPH = 3;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_CENTER_RAY = 0x00000001;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_DESCRIPTOR_PROXY = 0x00000002;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_DIST_PROXY = 0x00000004;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_RAIL_ENTRY = 0x00000008;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_REGISTRATION_DEV = 0x00000010;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_GROUND_PROXY = 0x00000020;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_CALLER_FALLBACK = 0x00000040;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_AIR_PROXY = 0x00000080;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_ENT_PROXY = 0x00000100;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_DESCRIPTOR_NONE = 0x00000200;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_GROUNDED_FALLBACK = 0x00000400;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_RAIL_GRAPH_ENT = 0x00000800;
export const REKART_PHYS_STEP_DRIFT_ATTACH_PARTIAL_KNOWN = 0x00000fff;
/* Default drift attach distance threshold (dist < 4.0). */
export const REKART_PHYS_STEP_DRIFT_ATTACH_DISTANCE_PROXY = 4.0;
export const REKART_PHYS_STEP_DRIFT_ATTACH_HEIGHT_MARGIN = 1.0;
export const REKART_PHYS_STEP_DRIFT_ATTACH_CENTER_RAY_RADIUS = 0.5;
export const REKART_PHYS_STEP_DRIFT_ATTACH_RECHECK_S = 0.01;

/* Dev-only surface-payload producer partial flags (step probe). */
export const REKART_PHYS_STEP_SURFACE_PARTIAL_EVENT_PAYLOAD = 0x00000001;
export const REKART_PHYS_STEP_SURFACE_PARTIAL_KNOWN = 0x00000001;

export const REKART_PHYS_STEP_DRIFT_ATTACH_DIAG_FIELDS = Object.freeze([
  "DIAG_MAGIC",
  "DIAG_ENABLED",
  "DIAG_SUBSTEPS",
  "DIAG_ATTEMPTS",
  "DIAG_PRODUCED",
  "DIAG_FALLBACK",
  "DIAG_FALLBACK_REASON",
  "DIAG_STATE_FRONT",
  "DIAG_ENT_SOURCE",
  "DIAG_ENT_OK",
  "DIAG_DESCRIPTOR_KIND",
  "DIAG_DESCRIPTOR_FLAGS",
  "DIAG_CENTER_RAY_RAN",
  "DIAG_CENTER_RAY_HIT",
  "DIAG_RAIL_QUERIED",
  "DIAG_RAIL_RESULT",
  "DIAG_DISTANCE_OK",
  "DIAG_HEIGHT_OK",
  "DIAG_RECHECK_OK",
  "DIAG_ATTACH",
  "DIAG_AIR_PATH",
  "DIAG_PARTIAL_FLAGS",
  "DIAG_RAIL_ENTRY_INDEX",
  "DIAG_RAIL_ENTRY_PRESENT",
  "DIAG_RESERVED_0",
  "DIAG_RESERVED_1",
  "DIAG_RESERVED_2",
  "DIAG_RESERVED_3",
  "DIAG_RECHECK_S",
  "DIAG_RAIL_PROJECTION_DISTANCE",
  "DIAG_RAIL_PROJ_DISTANCE",
  "DIAG_RAIL_PROJ_0",
  "DIAG_RAIL_PROJ_1",
  "DIAG_RAIL_PROJ_2",
  "DIAG_RAIL_POINT_Z",
  "DIAG_RAIL_ACCEL_FACTOR",
  "DIAG_RAIL_MIN_SPEED",
  "DIAG_RAIL_MAX_SPEED",
  "DIAG_HEIGHT_MARGIN",
  "DIAG_RESERVED_4",
]);

export const REKART_PHYS_STEP_DRIFT_ATTACH_DIAG_INDEX = Object.freeze(
  Object.fromEntries(
    REKART_PHYS_STEP_DRIFT_ATTACH_DIAG_FIELDS.map((name, index) => [name, index]),
  ),
);

export function stepDriftAttachDiagIoIndex(name) {
  if (!(name in REKART_PHYS_STEP_DRIFT_ATTACH_DIAG_INDEX)) {
    throw new TypeError(`unknown step drift-attach diagnostic field ${name}`);
  }
  return REKART_PHYS_STEP_DRIFT_ATTACH_DIAG_INDEX[name];
}

/* ------------------------------- codec ---------------------------------- */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resultValue(entry, value) {
  if (value === undefined || value === null) {
    if (!entry.nullable) {
      throw new TypeError(`${entry.path}: required field is absent`);
    }
    return null;
  }
  return value;
}

function readValue(view, offset, kind, allowPositiveInfinity = false) {
  if (kind === "bool") {
    const raw = view.getFloat32(offset, true);
    if (raw !== 0 && raw !== 1) {
      throw new TypeError(`bool slot has non-boolean value ${raw}`);
    }
    return raw === 1;
  }
  if (kind === "u32") {
    const raw = view.getFloat32(offset, true);
    if (!Number.isInteger(raw) || raw < 0 || raw > REKART_PHYS_U32_WIRE_MAX) {
      throw new TypeError(
        `u32 slot value ${raw} is outside the 0..${REKART_PHYS_U32_WIRE_MAX} wire domain`,
      );
    }
    return raw;
  }
  if (kind === "i32") {
    const raw = view.getFloat32(offset, true);
    if (!Number.isInteger(raw) || raw < REKART_PHYS_I32_WIRE_MIN ||
        raw > REKART_PHYS_I32_WIRE_MAX) {
      throw new TypeError(
        `i32 slot value ${raw} is outside the ${REKART_PHYS_I32_WIRE_MIN}..${REKART_PHYS_I32_WIRE_MAX} wire domain`,
      );
    }
    return raw;
  }
  if (kind === "f32") {
    const raw = view.getFloat32(offset, true);
    if (!Number.isFinite(raw) && !(allowPositiveInfinity && raw === Infinity)) {
      throw new TypeError(`f32 slot has non-finite value ${raw}`);
    }
    return raw;
  }
  const components = KIND_COMPONENTS[kind];
  const out = [];
  for (let i = 0; i < components; i++) {
    const raw = view.getFloat32(offset + i * 4, true);
    if (!Number.isFinite(raw)) {
      throw new TypeError(`${kind} slot has non-finite component ${raw}`);
    }
    out.push(raw);
  }
  return out;
}

function writeValue(view, offset, kind, value) {
  if (kind === "bool") {
    view.setFloat32(offset, value ? 1 : 0, true);
    return;
  }
  if (kind === "u32") {
    if (!Number.isInteger(value) || value < 0 || value > REKART_PHYS_U32_WIRE_MAX) {
      throw new TypeError(
        `u32 value ${value} is outside the float32-exact 0..${REKART_PHYS_U32_WIRE_MAX} wire domain`,
      );
    }
    view.setFloat32(offset, value, true);
    return;
  }
  if (kind === "i32") {
    if (!Number.isInteger(value) || value < REKART_PHYS_I32_WIRE_MIN ||
        value > REKART_PHYS_I32_WIRE_MAX) {
      throw new TypeError(
        `i32 value ${value} is outside the wire domain ${REKART_PHYS_I32_WIRE_MIN}..${REKART_PHYS_I32_WIRE_MAX}`,
      );
    }
    view.setFloat32(offset, value, true);
    return;
  }
  if (kind === "f32") {
    view.setFloat32(offset, value, true);
    return;
  }
  for (let i = 0; i < value.length; i++) {
    view.setFloat32(offset + i * 4, value[i], true);
  }
}

function getPath(target, path) {
  const parts = path.split(".");
  let current = target;
  for (const part of parts) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, part)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function snapshotTableForVersion(version) {
  if (version === 2) {
    return {
      fields: REKART_PHYS_STEP_SNAPSHOT_V2_FIELDS,
      fieldCount: REKART_PHYS_STEP_SNAPSHOT_V2_FIELD_COUNT,
      componentCount: REKART_PHYS_STEP_SNAPSHOT_V2_COMPONENT_COUNT,
      payloadBytes: REKART_PHYS_STEP_SNAPSHOT_V2_PAYLOAD_BYTES,
      wireBytes: REKART_PHYS_STEP_SNAPSHOT_V2_WIRE_BYTES,
    };
  }
  if (version === REKART_PHYS_STEP_SNAPSHOT_VERSION) {
    return {
      fields: REKART_PHYS_STEP_SNAPSHOT_FIELDS,
      fieldCount: REKART_PHYS_STEP_SNAPSHOT_FIELD_COUNT,
      componentCount: REKART_PHYS_STEP_SNAPSHOT_COMPONENT_COUNT,
      payloadBytes: REKART_PHYS_STEP_SNAPSHOT_PAYLOAD_BYTES,
      wireBytes: REKART_PHYS_STEP_SNAPSHOT_WIRE_BYTES,
    };
  }
  return null;
}

/**
 * Decode a step snapshot wire.  v2 (base groups) and v3 (boost append)
 * are accepted; v1 and unknown versions fail closed.  Absent nullable fields
 * become null; absent required fields throw unless `allowPartial` is true.
 */
export function decodeStepSnapshot(bytes, options = {}) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 8) {
    throw new TypeError("step snapshot: truncated header");
  }
  if (view.getUint32(0, true) !== REKART_PHYS_STEP_SNAPSHOT_MAGIC_U32) {
    throw new TypeError("step snapshot: bad magic");
  }
  if (view.getUint16(4, true) !== REKART_PHYS_STEP_SNAPSHOT_ABI) {
    throw new TypeError("step snapshot: bad ABI");
  }
  const version = view.getUint16(6, true);
  if (version === 1) {
    throw new TypeError(
      "step snapshot: v1 wire is not supported (frozen 32-byte header); " +
      "the C core emits RKST v3 with a 40-byte header - reject explicitly " +
      "instead of reinterpreting the v1 payload",
    );
  }
  const table = snapshotTableForVersion(version);
  if (table === null) {
    throw new TypeError(
      `step snapshot: unsupported schema version ${version}`,
    );
  }
  if (bytes.byteLength < table.wireBytes) {
    throw new TypeError(
      `step snapshot: truncated v${version} wire`,
    );
  }
  if (view.getUint32(8, true) !== table.fieldCount) {
    throw new TypeError(`step snapshot: bad v${version} field count`);
  }
  if (view.getUint32(12, true) !== table.componentCount) {
    throw new TypeError(`step snapshot: bad v${version} component count`);
  }
  if (view.getUint32(24, true) !== table.payloadBytes) {
    throw new TypeError(`step snapshot: bad v${version} payload size`);
  }
  const presenceLo = view.getUint32(16, true);
  const presenceHi = view.getUint32(20, true);
  const presenceExtra0 = view.getUint32(28, true);
  const presenceExtra1 = view.getUint32(32, true);
  const presenceExtra2 = view.getUint32(36, true);
  const presenceWords = [
    presenceLo,
    presenceHi,
    presenceExtra0,
    presenceExtra1,
    presenceExtra2,
  ];
  const snapshot = {
    schema: REKART_PHYS_STEP_SNAPSHOT_SCHEMA,
    version,
    abi: REKART_PHYS_STEP_SNAPSHOT_ABI,
  };
  for (const group of GROUP_NAMES) {
    snapshot[group] = {};
  }
  let offset = REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES;
  for (let index = 0; index < table.fields.length; index++) {
    const entry = table.fields[index];
    const wordIndex = Math.floor(index / 32);
    const word = wordIndex < presenceWords.length ? presenceWords[wordIndex] : 0;
    const bit = index % 32;
    const present = wordIndex < presenceWords.length &&
      ((word >>> bit) & 1) !== 0;
    const components = KIND_COMPONENTS[entry.kind];
    if (!present) {
      if (!entry.nullable && !options.allowPartial) {
        throw new TypeError(`${entry.path}: required field is absent`);
      }
      setPath(snapshot, entry.path, entry.nullable ? null : undefined);
      offset += components * 4;
      continue;
    }
    let decoded;
    try {
      decoded = readValue(view, offset, entry.kind, entry.allowPositiveInfinity === true);
    } catch (err) {
      throw new TypeError(`${entry.path}: ${err && err.message || err}`);
    }
    setPath(snapshot, entry.path, resultValue(entry, decoded));
    offset += components * 4;
  }
  return snapshot;
}

function setPath(target, path, value) {
  const parts = path.split(".");
  let current = target;
  for (let i = 0; i < parts.length - 1; i++) {
    current = current[parts[i]];
  }
  current[parts[parts.length - 1]] = value;
}

/**
 * Encode a nested step snapshot object; used only for schema self-tests.
 * `options.version` defaults to the current v3; version 2 encodes the frozen
 * v2 base table (boost fields are ignored).
 */
export function encodeStepSnapshot(snapshot, options = {}) {
  const version = options.version === undefined
    ? REKART_PHYS_STEP_SNAPSHOT_VERSION : options.version;
  const table = snapshotTableForVersion(version);
  if (table === null) {
    throw new TypeError(`step snapshot: unsupported encode version ${version}`);
  }
  const bytes = new Uint8Array(table.wireBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, REKART_PHYS_STEP_SNAPSHOT_MAGIC_U32, true);
  view.setUint16(4, REKART_PHYS_STEP_SNAPSHOT_ABI, true);
  view.setUint16(6, version, true);
  view.setUint32(8, table.fieldCount, true);
  view.setUint32(12, table.componentCount, true);
  view.setUint32(24, table.payloadBytes, true);
  view.setUint32(28, 0, true);
  view.setUint32(32, 0, true);
  view.setUint32(36, 0, true);
  const presenceWords = [0, 0, 0, 0, 0];
  let offset = REKART_PHYS_STEP_SNAPSHOT_HEADER_BYTES;
  for (let index = 0; index < table.fields.length; index++) {
    const entry = table.fields[index];
    const value = getPath(snapshot, entry.path);
    const components = KIND_COMPONENTS[entry.kind];
    if (value === undefined || value === null) {
      if (!entry.nullable) {
        throw new TypeError(`${entry.path}: required field is absent`);
      }
      offset += components * 4;
      continue;
    }
    const word = Math.floor(index / 32);
    const bit = index % 32;
    if (word >= presenceWords.length) {
      throw new TypeError(`${entry.path}: presence index out of range`);
    }
    presenceWords[word] = (presenceWords[word] | (1 << bit)) >>> 0;
    writeValue(view, offset, entry.kind, value);
    offset += components * 4;
  }
  view.setUint32(16, presenceWords[0], true);
  view.setUint32(20, presenceWords[1], true);
  view.setUint32(28, presenceWords[2], true);
  view.setUint32(32, presenceWords[3], true);
  view.setUint32(36, presenceWords[4], true);
  return bytes;
}

/** True when the wire has no presence bits (error / cleared snapshot). */
export function stepSnapshotIsEmpty(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(16, true) === 0 &&
    view.getUint32(20, true) === 0 &&
    view.getUint32(28, true) === 0 &&
    view.getUint32(32, true) === 0 &&
    view.getUint32(36, true) === 0;
}

export function getStepField(snapshot, path) {
  return getPath(snapshot, path);
}
