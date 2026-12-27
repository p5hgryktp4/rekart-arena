/*
 * REKART_PHYS modern core -- dev-only play bridge.
 *
 * Pure mapping only: it does NOT simulate, integrate or re-derive a REKART_PHYS
 * formula.  It consumes a decoded `rekart-phys-step-snapshot` (RKST v3; v2 is
 * accepted by the step codec but its boost group is absent) and produces:
 *
 *   1. `legacy`  -- the ABI 6 snapshot object shape that `app.js` already
 *      consumes (`engine/snapshot.js#decodeSnapshot`), so a dev-gated
 *      backend can feed the existing renderer/HUD/audio without a second
 *      field table.  Every value is traced to a RKST field, a JS-owned
 *      value, or `null` (never a fabricated 0/false).
 *   2. `v1`      -- a product `rekart-phys-physics-snapshot` v1 candidate (35
 *      fields).  `ok` is true only when `validateSnapshot` accepts it; the
 *      blocked group (`race.node`) stays null (while `race.wrongWay` is wired
 *      from `coreFx.wrongWay`) and therefore keeps the candidate invalid until
 *      a `race.node` producer exists.  No 0/false is used to fake a valid v1.
 *   3. `physicsDev` -- a dev-only extension that references the decoded RKST
 *      frame/gauge/drift/collision/rail/course/surface/boost groups.  It is
 *      not encoded into v1 and it is not a second field table.
 *
 * Null policy: a cleared RKST presence bit is `null`; it is never written as
 * 0.  `0xFFFFFF` is a legal present u32 value, not a null sentinel.
 *
 * Not in scope: physics, camera inputs, app.js dispatch,
 * network snapshots and replay baselines.
 */
import {
  decodeStepSnapshot,
  REKART_PHYS_STEP_SNAPSHOT_VERSION,
  REKART_PHYS_STEP_SNAPSHOT_V2_FIELD_COUNT,
  REKART_PHYS_STEP_SNAPSHOT_V3_FIELD_COUNT,
} from "./rekart-phys-step.js";
import {
  REKART_PHYS_SNAPSHOT_ABI,
  REKART_PHYS_SNAPSHOT_SCHEMA,
  REKART_PHYS_SNAPSHOT_VERSION,
  validateSnapshot,
} from "./rekart-phys-snapshot.js";
import { gaugeUnit } from "./rekart-phys-rules.js";

export const REKART_PHYS_PLAY_BRIDGE_SCHEMA = "rekart-phys-play-bridge";
export const REKART_PHYS_PLAY_BRIDGE_VERSION = 1;
export const REKART_PHYS_PHYSICS_DEV_SCHEMA = "rekart-phys-physics-dev";
export const REKART_PHYS_PHYSICS_DEV_VERSION = 1;
export const REKART_PHYS_PLAY_STEP_VERSION = REKART_PHYS_STEP_SNAPSHOT_VERSION;

/* RKST v2 is still decodable (frozen base groups); v3 adds boost.
 * v1 and unknown versions are rejected by the step codec. */
export const REKART_PHYS_PLAY_SUPPORTED_STEP_VERSIONS = Object.freeze([2, 3]);

export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new BridgeError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function nullableFinite(value, path) {
  if (value === null || value === undefined) return null;
  if (!isFiniteNumber(value)) fail("invalid-field", `${path}: finite number or null`);
  return value;
}

function nullableFiniteOrPositiveInfinity(value, path) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || (!Number.isFinite(value) && value !== Infinity)) {
    fail("invalid-field", `${path}: finite number, +Infinity, or null`);
  }
  return value;
}

function nullableInteger(value, path) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value)) fail("invalid-field", `${path}: integer or null`);
  return value;
}

function nullableU32(value, path) {
  const result = nullableInteger(value, path);
  if (result !== null && (result < 0 || result > 0xffffff)) {
    fail("invalid-field", `${path}: u32 wire domain 0..0xFFFFFF or null`);
  }
  return result;
}

function nullableBool(value, path) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") fail("invalid-field", `${path}: boolean or null`);
  return value;
}

function requireFinite(value, path) {
  if (!isFiniteNumber(value)) fail("missing-required", `${path}: required finite number`);
  return value;
}

function requireU32(value, path) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
    fail("missing-required", `${path}: required u32 wire value`);
  }
  return value;
}

function requireBool(value, path) {
  if (typeof value !== "boolean") fail("missing-required", `${path}: required boolean`);
  return value;
}

function requireVec(value, components, path) {
  if (!Array.isArray(value) || value.length !== components) {
    fail("missing-required", `${path}: required ${components}-component vector`);
  }
  for (let index = 0; index < components; index++) {
    if (!isFiniteNumber(value[index])) {
      fail("missing-required", `${path}[${index}]: required finite number`);
    }
  }
  return value;
}

function requireGroup(step, group) {
  const value = step[group];
  if (!isPlainObject(value)) fail("missing-group", `step.${group}: missing group`);
  return value;
}

function assertStepSnapshot(step) {
  if (!isPlainObject(step)) fail("invalid-step", "step snapshot must be an object");
  if (step.schema !== "rekart-phys-step-snapshot") {
    fail("invalid-step", `unexpected step schema ${JSON.stringify(step.schema)}`);
  }
  if (!REKART_PHYS_PLAY_SUPPORTED_STEP_VERSIONS.includes(step.version)) {
    fail(
      "unsupported-step-version",
      `RKST v${step.version} is not supported (v2/v3 only)`,
    );
  }
  return step;
}

/** Decode a RKST wire with the single step codec, then gate the version. */
export function decodePlayStepSnapshot(bytes, options = {}) {
  const snapshot = decodeStepSnapshot(bytes, options);
  return assertStepSnapshot(snapshot);
}

function deriveLanded(legacy, previousLegacy) {
  if (!isPlainObject(previousLegacy) || typeof previousLegacy.grounded !== "boolean") {
    return null;
  }
  return legacy.grounded === true && previousLegacy.grounded === false;
}

function driftSlipFromState(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value)) fail("invalid-field", "drift.state: integer or null");
  return value === 2 || value === 3;
}

function secondsToMs(value, path) {
  const seconds = nullableFinite(value, path);
  return seconds === null ? null : seconds * 1000;
}

/* `boost.actionRemainingMs` is the active action lifetime, already
 * in milliseconds.  It is null when RKST v2 has no boost group or when the
 * producer clears the presence bit (no timed action); null is never 0. */
function boostActionRemainingMs(step) {
  const boost = isPlainObject(step.boost) ? step.boost : {};
  return nullableFinite(boost.actionRemainingMs, "boost.actionRemainingMs");
}

/* DEPRECATED (G-CLEAN T7): `boosterCount` below is a legacy ABI 6 display
 * field with no product consumer.  The product item truth is the pinned core
 * `rekart_phys_step_gauge_items()` exposed by `rekart_physBackend.gaugeItem()` and
 * published as `state.rekartPhysGaugeItems`; never derive an item from
 * `boosterCount` or from this gauge mirror.  The unit split is kept only so the
 * legacy snapshot shape stays ABI 6; do not add new consumers. */
function resolveGaugeMirror(gauge, context) {
  const rawCap = context ? context.gaugeCap : null;
  const validCap = isFiniteNumber(rawCap) && rawCap > 0 ? rawCap : null;
  const committed = nullableFinite(gauge.committed, "gauge.committed");
  const pending = nullableFiniteOrPositiveInfinity(gauge.pending, "gauge.pending");
  if (committed === null || pending === null) {
    return Object.freeze({
      gaugeCap: validCap,
      boostGauge: null,
      boostGaugeCommitted: committed,
      gaugePending: pending,
      /* DEPRECATED (T7): legacy ABI 6 shape only; not an item count. */
      boosterCount: null,
    });
  }
  if (validCap === null) {
    fail("missing-context", "context.gaugeCap: required positive gauge cap");
  }
  const cap = validCap;
  return Object.freeze({
    gaugeCap: cap,
    /* Legacy snapshotView() semantics: committed + uncommitted drift charge,
     * clamped at the kart gauge cap.  Display mirror only; not a producer. */
    boostGauge: Math.min(cap, committed + pending),
    boostGaugeCommitted: committed,
    gaugePending: pending,
    /* DEPRECATED (T7): single-unit legacy gauge mirror (superseded by multi-slot inventory
     * with the core-owned held-item count); never read it as the item count. */
    boosterCount: committed >= gaugeUnit(cap) ? 1 : 0,
  });
}

/**
 * Map one RKST snapshot to the legacy ABI 6 object shape.
 *
 * Throws `BridgeError` when a required field (position/orientation/velocity/
 * axes/speed/steerAngle/grounded/substeps, or the configured course release/
 * countdown/race clock) is absent.  Nullable fields stay `null`; no consumer
 * value is invented.
 */
export function mapStepSnapshotToLegacy(step, context = {}) {
  assertStepSnapshot(step);
  const frame = requireGroup(step, "frame");
  const kart = requireGroup(step, "kart");
  const course = requireGroup(step, "course");
  const gauge = requireGroup(step, "gauge");
  const drift = requireGroup(step, "drift");
  const collision = requireGroup(step, "collision");
  const boost = requireGroup(step, "boost");

  const substeps = requireU32(frame.substeps, "frame.substeps");
  const position = requireVec(kart.position, 3, "kart.position").slice();
  const orientation = requireVec(kart.orientation, 4, "kart.orientation").slice();
  const velocity = requireVec(kart.velocity, 3, "kart.velocity").slice();
  const angularVelocity = requireVec(
    kart.angularVelocity,
    3,
    "kart.angularVelocity",
  ).slice();
  const forward = requireVec(kart.forward, 3, "kart.forward").slice();
  const right = requireVec(kart.right, 3, "kart.right").slice();
  const up = requireVec(kart.up, 3, "kart.up").slice();
  const speed = requireFinite(kart.speed, "kart.speed");
  const steerAngle = requireFinite(kart.steerAngleRad, "kart.steerAngleRad");
  const grounded = requireBool(kart.grounded, "kart.grounded");

  if (course.configured !== true) {
    fail("course-not-configured", "course.configured: required for the legacy view");
  }
  const released = requireBool(course.released, "course.released");
  const countdownStage = requireU32(course.countdownStage, "course.countdownStage");
  const countdownRemainingMs = requireU32(
    course.countdownRemainingMs,
    "course.countdownRemainingMs",
  );
  const raceTimeMs = requireU32(course.raceTimeMs, "course.raceTimeMs");
  const lap = requireU32(course.lap, "course.lap");
  const lapStartMs = requireU32(course.lapStartMs, "course.lapStartMs");
  const finished = requireBool(course.finished, "course.finished");
  const gaugeMirror = resolveGaugeMirror(gauge, context);
  let coreFx = null;
  if (context.coreFx !== undefined && context.coreFx !== null) {
    if (!isPlainObject(context.coreFx)) {
      fail("invalid-field", "context.coreFx: expected plain object or null");
    }
    coreFx = context.coreFx;
  }
  const baseDriftSlip = driftSlipFromState(drift.state);
  const coreDriftSlip = coreFx !== null
    ? nullableBool(coreFx.driftSlip, "coreFx.driftSlip")
    : null;
  const driftSlip = coreDriftSlip !== null
    ? (baseDriftSlip === true || coreDriftSlip)
    : baseDriftSlip;
  const transformActive = coreFx !== null
    ? nullableBool(coreFx.transformActive, "coreFx.transformActive")
    : null;
  const exceedActive = coreFx !== null && coreFx.exceedActive !== undefined
    ? nullableBool(coreFx.exceedActive, "coreFx.exceedActive")
    : null;
  const exceedGauge = coreFx !== null && coreFx.exceedGauge !== undefined
    ? nullableFinite(coreFx.exceedGauge, "coreFx.exceedGauge")
    : null;
  const exceedCap = coreFx !== null && coreFx.exceedCap !== undefined
    ? nullableFinite(coreFx.exceedCap, "coreFx.exceedCap")
    : null;
  const exceedMinUsable = coreFx !== null && coreFx.exceedMinUsable !== undefined
    ? nullableFinite(coreFx.exceedMinUsable, "coreFx.exceedMinUsable")
    : null;
  const exceedUsable = coreFx !== null && coreFx.exceedUsable !== undefined
    ? nullableBool(coreFx.exceedUsable, "coreFx.exceedUsable")
    : null;
  const exceedFraction = exceedGauge !== null && exceedCap !== null
    ? (exceedCap > 0 ? exceedGauge / exceedCap : 0)
    : null;
  /* Official ChargerSystem telemetry (from rekart-phys-backend _readPlayFx;
   * effective useTime comes from slot_consume cooldown_ms so catchup fc8
   * windows are reflected without a second formula). */
  const chargerActive = coreFx !== null && coreFx.chargerActive !== undefined
    ? nullableBool(coreFx.chargerActive, "coreFx.chargerActive")
    : null;
  const chargerFc4 = coreFx !== null && coreFx.chargerFc4 !== undefined
    ? nullableFinite(coreFx.chargerFc4, "coreFx.chargerFc4")
    : null;
  const chargerUseCount = coreFx !== null && coreFx.chargerUseCount !== undefined
    ? nullableFinite(coreFx.chargerUseCount, "coreFx.chargerUseCount")
    : null;
  const chargerUseTimeMs = coreFx !== null && coreFx.chargerUseTimeMs !== undefined
    ? nullableFinite(coreFx.chargerUseTimeMs, "coreFx.chargerUseTimeMs")
    : null;
  const chargerRemainingMs = coreFx !== null && coreFx.chargerRemainingMs !== undefined
    ? nullableFinite(coreFx.chargerRemainingMs, "coreFx.chargerRemainingMs")
    : null;
  const chargerFbcMs = coreFx !== null && coreFx.chargerFbcMs !== undefined
    ? nullableFinite(coreFx.chargerFbcMs, "coreFx.chargerFbcMs")
    : null;
  const chargerCooldownMs = coreFx !== null && coreFx.chargerCooldownMs !== undefined
    ? nullableFinite(coreFx.chargerCooldownMs, "coreFx.chargerCooldownMs")
    : null;

  const legacy = {
    position,
    velocity,
    angularVelocity,
    orientation,
    forward,
    right,
    up,
    speed,
    steerAngle,
    /* No wheel query in this core: do not claim zero compression. */
    wheels: null,
    grounded,
    /* RKST producer explicitly reports 0 (no wheel query); the legacy view
     * keeps null so a consumer cannot read it as "no wheel contact". */
    wheelContacts: null,
    bodyContacts: nullableU32(kart.bodyContacts, "kart.bodyContacts"),
    substeps,
    driftInput: nullableBool(drift.inputActive, "drift.inputActive"),
    driftSlip,
    driftTrigger: nullableBool(drift.triggerActive, "drift.triggerActive"),
    boostActive: nullableBool(boost.active, "boost.active"),
    boostRemainingMs: boostActionRemainingMs(step),
    actionState: nullableU32(boost.actionState, "boost.actionState"),
    driftTriggerTimer: secondsToMs(drift.triggerTimerS, "drift.triggerTimerS"),
    driftLingerTimer: secondsToMs(drift.postDriftS, "drift.postDriftS"),
    landed: deriveLanded({ grounded }, context.previousLegacy),
    /* Core play-FX telemetry (when supplied by rekart_physBackend); stays null for
     * bare RKST snapshots with no coreFx channel. */
    wallImpactSpeed: coreFx !== null
      ? nullableFinite(coreFx.wallImpactSpeed, "coreFx.wallImpactSpeed")
      : null,
    groundImpactSpeed: coreFx !== null
      ? nullableFinite(coreFx.groundImpactSpeed, "coreFx.groundImpactSpeed")
      : null,
    instantBoostTimer: coreFx !== null
      ? nullableFinite(coreFx.instantBoostTimer, "coreFx.instantBoostTimer")
      : null,
    instantBoostActive: coreFx !== null
      ? nullableBool(coreFx.instantBoostActive, "coreFx.instantBoostActive")
      : null,
    countdownStage,
    countdownRemainingMs,
    released,
    lap,
    advance: nullableInteger(course.advance, "course.advance"),
    /* No REKART_PHYS course-node index yet (PROXY only for advance);
     * wrongWay comes from the core course rail graph when an
     * active rail graph is loaded, otherwise stays fail-closed null. */
    node: null,
    wrongWay: coreFx !== null && coreFx.wrongWay !== undefined
      ? nullableBool(coreFx.wrongWay, "coreFx.wrongWay")
      : null,
    lapCompleted: nullableBool(course.lapCompleted, "course.lapCompleted"),
    bestLapMs: nullableU32(course.bestLapMs, "course.bestLapMs"),
    raceTimeMs,
    lapStartMs,
    cameraPosition: null,
    cameraForward: null,
    cameraUp: null,
    cameraFov: null,
    trackLoaded: typeof context.trackLoaded === "boolean" ? context.trackLoaded : null,
    courseReady: true,
    respawnCount: Number.isInteger(context.respawnCount) ? context.respawnCount : 0,
    finished,
    finalTimeMs: nullableU32(course.finalTimeMs, "course.finalTimeMs"),
    wallContacts: nullableU32(kart.wallContacts, "kart.wallContacts"),
    steerExponentScale: nullableFinite(
      kart.steerExponentScale,
      "kart.steerExponentScale",
    ),
    /* Removed product fields; kept as explicit null for the legacy shape. */
    steerClampGate: null,
    bodyPenetration: null,
    wallEventFired: nullableBool(collision.wallEventFired, "collision.wallEventFired"),
    wallEventCount: nullableU32(collision.wallEventCount, "collision.wallEventCount"),
    wallEventLastMs: null,
    impactExtraTorque: null,
    impactTiltApplied: null,
    collisionScaleX: nullableFinite(context.query?.collisionScaleX, "context.query.collisionScaleX"),
    collisionScaleY: nullableFinite(context.query?.collisionScaleY, "context.query.collisionScaleY"),
    collisionRadius: nullableFinite(context.query?.f220, "context.query.f220"),
    softContactFrontMr: null,
    softContactRearMr: null,
    instantBoostOpportunityTimer: coreFx !== null
      ? nullableFinite(
        coreFx.instantBoostOpportunityTimer,
        "coreFx.instantBoostOpportunityTimer",
      )
      : null,
    /* Legacy snapshotView() extensions.  When coreFx is supplied by
     * rekart_physBackend, reflects kart spec transform-booster flag and
     * action-10 dual state; stays null for bare RKST snapshots. */
    transformActive,
    transformVisual: transformActive,
    transformState: coreFx !== null && coreFx.transformState !== undefined
      ? nullableU32(coreFx.transformState, "coreFx.transformState")
      : null,
    dualBurst: coreFx !== null
      ? nullableBool(coreFx.dualBurst, "coreFx.dualBurst")
      : null,
    motorcycleVisualRoll: coreFx !== null && coreFx.motorcycleVisualRoll !== undefined
      ? nullableFinite(coreFx.motorcycleVisualRoll, "coreFx.motorcycleVisualRoll")
      : null,
    squishMode: coreFx !== null && coreFx.squishMode !== undefined
      ? nullableU32(coreFx.squishMode, "coreFx.squishMode")
      : null,
    squishTimerMs: coreFx !== null && coreFx.squishTimerMs !== undefined
      ? nullableU32(coreFx.squishTimerMs, "coreFx.squishTimerMs")
      : null,
    pressLock: coreFx !== null && coreFx.pressLock !== undefined
      ? nullableBool(coreFx.pressLock, "coreFx.pressLock")
      : null,
    exceedActive,
    exceedGauge,
    exceedCap,
    exceedMinUsable,
    exceedUsable,
    exceedFraction,
    chargerActive,
    chargerFc4,
    chargerUseCount,
    chargerUseTimeMs,
    chargerRemainingMs,
    chargerFbcMs,
    chargerCooldownMs,
    /* DEPRECATED (T7): legacy ABI 6 shape only; never an item source. */
    boosterCount: gaugeMirror.boosterCount,
    gaugeCap: gaugeMirror.gaugeCap,
    boostGauge: gaugeMirror.boostGauge,
    boostGaugeCommitted: gaugeMirror.boostGaugeCommitted,
    gaugePending: gaugeMirror.gaugePending,
  };
  return legacy;
}

/**
 * Build the product `rekart-phys-physics-snapshot` v1 candidate.  The object always
 * has the 35 schema fields; `ok` is `validateSnapshot().ok`.  Blocked fields
 * (race.node, and race.wrongWay when no active course rail graph is loaded)
 * stay null and make `ok` false until a producer exists.  Callers must check
 * `ok` before using the snapshot.
 */
export function buildProductV1Snapshot(step, context = {}) {
  assertStepSnapshot(step);
  const frame = isPlainObject(step.frame) ? step.frame : {};
  const kart = isPlainObject(step.kart) ? step.kart : {};
  const course = isPlainObject(step.course) ? step.course : {};
  const rail = isPlainObject(step.rail) ? step.rail : {};
  const configured = course.configured === true;

  const snapshot = {
    schema: REKART_PHYS_SNAPSHOT_SCHEMA,
    version: REKART_PHYS_SNAPSHOT_VERSION,
    abi: REKART_PHYS_SNAPSHOT_ABI,
    frame: {
      substeps: nullableU32(frame.substeps, "frame.substeps"),
      skippedFrames: nullableU32(frame.skippedFrames, "frame.skippedFrames"),
      frameComplete: nullableBool(frame.frameComplete, "frame.frameComplete"),
    },
    kart: {
      position: kart.position === null || kart.position === undefined
        ? null : requireVec(kart.position, 3, "kart.position").slice(),
      orientation: kart.orientation === null || kart.orientation === undefined
        ? null : requireVec(kart.orientation, 4, "kart.orientation").slice(),
      velocity: kart.velocity === null || kart.velocity === undefined
        ? null : requireVec(kart.velocity, 3, "kart.velocity").slice(),
      angularVelocity: kart.angularVelocity === null ||
          kart.angularVelocity === undefined
        ? null : requireVec(kart.angularVelocity, 3, "kart.angularVelocity").slice(),
      forward: kart.forward === null || kart.forward === undefined
        ? null : requireVec(kart.forward, 3, "kart.forward").slice(),
      right: kart.right === null || kart.right === undefined
        ? null : requireVec(kart.right, 3, "kart.right").slice(),
      up: kart.up === null || kart.up === undefined
        ? null : requireVec(kart.up, 3, "kart.up").slice(),
      speed: nullableFinite(kart.speed, "kart.speed"),
      steerAngleRad: nullableFinite(kart.steerAngleRad, "kart.steerAngleRad"),
      wheels: null,
      grounded: nullableBool(kart.grounded, "kart.grounded"),
      /* RKST has no wheel query: the producer's explicit zero is represented,
       * and physicsDev.wheelContactsKnown=false prevents reading it as truth. */
      wheelContacts: 0,
      bodyContacts: nullableU32(kart.bodyContacts, "kart.bodyContacts"),
      wallContacts: nullableU32(kart.wallContacts, "kart.wallContacts"),
      steerExponentScale: nullableFinite(
        kart.steerExponentScale,
        "kart.steerExponentScale",
      ),
      groundedDragScale: nullableFinite(
        kart.groundedDragScale,
        "kart.groundedDragScale",
      ),
    },
    race: {
      lap: nullableU32(course.lap, "course.lap"),
      /* Legacy fallback proxy, not REKART_PHYS course-graph parity. */
      advance: nullableFinite(course.advance, "course.advance"),
      /* No course-node index producer in RKST v3; wrongWay uses the core
       * course rail graph when present, else null. */
      node: null,
      wrongWay: isPlainObject(context.coreFx) && context.coreFx.wrongWay !== undefined
        ? nullableBool(context.coreFx.wrongWay, "coreFx.wrongWay")
        : null,
      lapCompleted: nullableBool(course.lapCompleted, "course.lapCompleted"),
      bestLapMs: nullableU32(course.bestLapMs, "course.bestLapMs"),
      raceTimeMs: nullableU32(course.raceTimeMs, "course.raceTimeMs"),
      lapStartMs: nullableU32(course.lapStartMs, "course.lapStartMs"),
      finished: nullableBool(course.finished, "course.finished"),
      finalTimeMs: nullableU32(course.finalTimeMs, "course.finalTimeMs"),
    },
    diagnostics: {
      bodyPenetration: null,
      impactExtraTorque: null,
      impactTiltApplied: null,
      softContactFrontMr: null,
      softContactRearMr: null,
      rekartPhysRailPresent: nullableBool(rail.present, "rail.present"),
    },
  };
  const validation = validateSnapshot(snapshot);
  return {
    ok: validation.ok && configured,
    configured,
    snapshot,
    errors: configured
      ? validation.errors.slice()
      : [...validation.errors, "course: not configured (no legacy/v1 race clock)"],
  };
}

function buildPhysicsDev(step, context = {}) {
  const coreFx = isPlainObject(context.coreFx) ? context.coreFx : null;
  return {
    schema: REKART_PHYS_PHYSICS_DEV_SCHEMA,
    version: REKART_PHYS_PHYSICS_DEV_VERSION,
    stepSchemaVersion: step.version,
    stepAbi: step.abi,
    frame: step.frame,
    gauge: step.gauge,
    drift: step.drift,
    collision: step.collision,
    rail: step.rail,
    course: step.course,
    surface: step.surface,
    boost: step.boost,
    flags: {
      /* Presence facts, not physics values.  A consumer must check these
       * before reading a 0 / null as physical truth. */
      wheelContactsKnown: false,
      boostRemainingMsKnown: boostActionRemainingMs(step) !== null,
      instantBoostKnown: coreFx !== null && typeof coreFx.instantBoostActive === "boolean",
      transformItemActiveKnown: coreFx !== null && typeof coreFx.transformActive === "boolean",
      groundedSource: "caller-config",
      actionStateEcho: "last-substep",
      frameCount: step.version === 2
        ? REKART_PHYS_STEP_SNAPSHOT_V2_FIELD_COUNT
        : REKART_PHYS_STEP_SNAPSHOT_V3_FIELD_COUNT,
      v2FieldCount: REKART_PHYS_STEP_SNAPSHOT_V2_FIELD_COUNT,
    },
  };
}

/**
 * The single bridge entry.  Required legacy fields throw `BridgeError`;
 * the v1 candidate is returned with `ok` (usually false until the blocked
 * race.node producer exists; race.wrongWay is mapped from coreFx.wrongWay).
 */
export function mapRekartPhysStepSnapshot(step, context = {}) {
  const legacy = mapStepSnapshotToLegacy(step, context);
  const v1 = buildProductV1Snapshot(step, context);
  return {
    ok: true,
    bridgeSchema: REKART_PHYS_PLAY_BRIDGE_SCHEMA,
    bridgeVersion: REKART_PHYS_PLAY_BRIDGE_VERSION,
    stepSchemaVersion: step.version,
    legacy,
    v1,
    physicsDev: buildPhysicsDev(step, context),
  };
}

/** Frozen module handle for composition roots; pure functions above stay exported. */
export function createPlayBridge() {
  return Object.freeze({
    schema: REKART_PHYS_PLAY_BRIDGE_SCHEMA,
    version: REKART_PHYS_PLAY_BRIDGE_VERSION,
    decode: decodePlayStepSnapshot,
    map: mapRekartPhysStepSnapshot,
    mapLegacy: mapStepSnapshotToLegacy,
    buildV1: buildProductV1Snapshot,
  });
}
