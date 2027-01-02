/*
 * Physics backend adapter: the pinned REKART_PHYS core (ABI 7 `rekart_phys.wasm`).
 *
 * `rekart_physBackend` verifies the boundary (ABI/status/RKST/query exports), loads
 * the already-downloaded KTKZ+sidecar+rail bytes, seeds the start pose, calls
 * `rekart_phys_step_frame_query` once per physics frame, decodes the RKST v3 wire
 * and maps it through `rekart-phys-play-bridge.js`.
 *
 * Scope limits:
 *   - no `app.js`; no product dispatch; the gate lives in `physics-gate.js`;
 *   - `rekart_physBackend.setPose` returns `{ok:false,status:"unsupported"}` and
 *     does not mutate state (the pinned C has no safe pose-write export);
 *     `rekart_physBackend.respawn` is the separate controlled checkpoint restore:
 *     it rebuilds the flat IO from the live RKST state plus the checkpoint
 *     pose and reloads it with `rekart_phys_step_load_io`, preserving the course
 *     timer/lap and action state;
 *   - caller data is caller-owned: this module applies it to the typed
 *     `rekart_phys_step_config` struct with an RKCF magic guard (the C header has
 *     no config-only load entry; `rekart_phys_step_load_io` reloads the whole
 *     state and is used only at reset/respawn). Live axes/body/speed, the blocked
 *     ground/suspension fields and the caller-owned row-31/effect slots must
 *     come from the frame provider; a reset start pose is not current-frame
 *     presence. retires `RAIL_MISSING` (the core derives it from the
 *     rail gate result) and accepts an explicit kart runtime
 *     `gaugePreservePercent`; absent gauge data still fails closed.
 *     accepts the optional kart runtime Item/StartItem/Team/Animal booster
 *     times from the dev `rekart_phys/data/boost-grant-times.json` sidecar (the
 *     product karts.json provenance is not rewritten); an absent time stays
 *     absent (-1 flat sentinel), and start-force config remains caller data;
 *   - product drive/start/N2O/transform/grounded producers, camera and
 *     online/replay integration are still blocked and are reported in health.
 */
import {
  PHYSICS_FAIL_VALUES,
  PhysicsBackendError,
  isPlainObject,
  isFiniteNumber,
  toU32,
  nowMs,
  cloneHealth,
  asBytes,
  fail,
} from "./physics-gate.js";

export const TRANSFORM_GATE_MODES = Object.freeze({
  DEFAULT: "default",
  LEGACY_4STATE: "legacy_4state",
});

export const DEFAULT_PRE_GO_SETTLE_MS = 3000;
export const MIN_PRE_GO_SETTLE_MS = 2000;
export const MAX_PRE_GO_SETTLE_MS = 10000;

export function normalizeTransformGateMode(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null || raw === "") {
    return TRANSFORM_GATE_MODES.DEFAULT;
  }
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (clean === TRANSFORM_GATE_MODES.DEFAULT) return TRANSFORM_GATE_MODES.DEFAULT;
    if (clean === TRANSFORM_GATE_MODES.LEGACY_4STATE) return TRANSFORM_GATE_MODES.LEGACY_4STATE;
  }
  if (strict) {
    fail(
      "transform-gate-mode-invalid",
      `transformGateMode must be "${TRANSFORM_GATE_MODES.DEFAULT}" or "${TRANSFORM_GATE_MODES.LEGACY_4STATE}"`,
    );
  }
  return null;
}
import {
  COORDINATE_FRAME_NATIVE,
  COORDINATE_FRAME_WEB_MIRRORED,
} from "./coord-frame.js";
import {
  decodeStepSnapshot,
  REKART_PHYS_STEP_CONTACT_LIMIT,
  REKART_PHYS_STEP_CONFIG_IO_FIELDS,
  REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING,
  REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE,
  REKART_PHYS_STEP_FLAG_IO_FIELDS,
  REKART_PHYS_STEP_FLAGS_OFFSET,
  REKART_PHYS_STEP_GRANT_KIND,
  REKART_PHYS_STEP_IO_FLOATS,
  REKART_PHYS_STEP_QUERY_CONTACT_CAP,
  REKART_PHYS_STEP_QUERY_DIAG_WORDS,
  REKART_PHYS_STEP_QUERY_FLAG_ENABLED,
  REKART_PHYS_STEP_QUERY_FLAG_SOURCE_TRACK,
  REKART_PHYS_STEP_QUERY_MAGIC,
  REKART_PHYS_STEP_GROUND_DIAG_WORDS,
  REKART_PHYS_STEP_QUERY_WORDS,
  REKART_PHYS_STEP_SCENE_FLAG_BOUNDS,
  REKART_PHYS_STEP_SCENE_FLAG_GROUND,
  REKART_PHYS_STEP_SCENE_FLAG_RAIL,
  REKART_PHYS_STEP_SNAPSHOT_MAGIC_U32,
  REKART_PHYS_STEP_SNAPSHOT_VERSION,
  REKART_PHYS_STEP_SNAPSHOT_V3_COMPONENT_COUNT,
  REKART_PHYS_STEP_SNAPSHOT_V3_FIELD_COUNT,
  REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT,
  REKART_PHYS_STEP_SNAPSHOT_V3_WIRE_BYTES,
  REKART_PHYS_STEP_SURFACE_EVENT_LIMIT,
  REKART_PHYS_U32_WIRE_MAX,
  stepConfigIoIndex,
  stepExtrasIoIndex,
  stepFlagIoIndex,
  stepGroundDiagIoIndex,
  stepSceneIoIndex,
  stepStateIoIndex,
  stepSurfaceRequestIoIndex,
  stepQueryIoIndex,
} from "./rekart-phys-step.js";
import { REKART_PHYS_INPUT_PRESENCE_FIELDS } from "./rekart-phys-input.js";
import { REKART_PHYS_RAIL_SURFACE_BINDINGS } from "./rekart-phys-rail-blob.js";
import { mapRekartPhysStepSnapshot } from "./rekart-phys-play-bridge.js";
import {
  REKART_PHYS_RAIL_DEFAULT_SURFACE,
  railBounds,
  startForwardAccelForce,
} from "./rekart-phys-rules.js";
import { resolveExplicitCatchupVariant } from "./rekart-phys-multiplayer.js";
import { KART_CATALOG_TUPLES } from "./catalog-metadata.js";

/* --------------------------- typed config mirror ------------------------- */

/*
 * Exact float32 sum matching speed-tier parameter offset + kart XML base value.
 */
export function s7PacketFloat32(combined, s7Offset) {
  const xmlVal = Math.round((combined - s7Offset) * 1e6) / 1e6;
  return Math.fround(Math.fround(s7Offset) + Math.fround(xmlVal));
}

/*
 * The C `rekart_phys_step_config` struct is the caller-owned config ABI. The flat
 * `rekart_phys_step_load_io` transport cannot update config alone: it reloads the
 * whole step state. Per-frame caller data is therefore
 * written into the typed struct at `rekart_phys_step_config_ptr` after an RKCF
 * magic guard; this is the same documented transport used by the
 * parity harness (config float offsets 15..17 and 58..66).
 *
 * `word` is the 32-bit word offset from the struct base (magic = 0). The
 * test suite parses `rekart_phys_step.h` and asserts the anchor offsets so this
 * mirror cannot silently drift. keeps the retired `RAIL_MISSING` word
 * in the mirror for layout/offset stability but rejects it as caller data;
 * the core derives the value. words 96/97 are the grant kind and the
 * optional duration override (negative/NaN = table); words 113..117 are the
 * grant-time sidecar transport and the nullable start-type selector.
 * The C struct is 126 words (test-rekart-phys-play-backend.js `layout.words` and
 * rekart_phys/reference-manifest.json agree). Words 118..121 (`item_use_count`,
 * `item_use_time`, `item_inventory_max`, `suspension_extra_001`) are supplied
 * through dedicated caller channels -- the flat IO fields ITEM_USE_COUNT /
 * ITEM_USE_TIME and the C exports rekart_phys_step_set_item_inventory_max /
 * rekart_phys_step_set_suspension_extra_001 -- rather than
 * `REKART_PHYS_STEP_CONFIG_STRUCT_FIELDS`. Words 122..124 (`mode_vec[3]`) and
 * 125 (`drift_attach_distance`) are likewise typed exports
 * (rekart_phys_step_set_mode_vec/rekart_phys_step_set_mode and
 * rekart_phys_step_set_drift_attach_distance). The mirror deliberately stops at
 * word 117; the DataView width must still cover the full struct.
 */
const CONFIG_MAGIC = 0x46434b52; /* "RKCF" */
const CONFIG_STRUCT_WORDS = 127; /* mode_vec[3] + drift_attach_distance + drift_boost_time_ms */
const VALID_ACTION_EVENT_IDS = new Set([0, 1, 2, 3, 4, 5, 8]);
const ACTION_EVENT_QUEUE_CAP = 64;

/* X-119-A2/A3 AI knock scratch transport (mirrors rekart_phys_multiplayer.h:
 * step out (224..226 f32 bits), query state (232..238), 8 stable slots). */
const MP_AI_KNOCK_OUT_BASE = 224;
const MP_AI_KNOCK_STATE_OUT_BASE = 232;
const MP_AI_KNOCK_STATE_WORDS = 7;
const MP_AI_KNOCK_SCRATCH_MIN_WORDS =
  MP_AI_KNOCK_STATE_OUT_BASE + MP_AI_KNOCK_STATE_WORDS;
const MP_AI_KNOCK_MAX_SLOTS = 8;
const MP_AI_KNOCK_APPLY_OWNER_SKIPPED = 0;
const MP_AI_KNOCK_APPLY_APPLIED = 1;
const MP_AI_KNOCK_APPLY_INVALID_ARGUMENT = 2;
const MP_AI_KNOCK_STEP_NO_DISPLACEMENT = 0;
const MP_AI_KNOCK_STEP_APPLIED = 1;
const MP_AI_KNOCK_STEP_INVALID_ARGUMENT = 2;

/* Track-class rail-attach distance: fairy_* tracks use 10 m; every other track
 * keeps the default 4.0 m rail-attach distance. Track ids are authored strings. */
function isFairyTrackId(trackId) {
  return typeof trackId === "string" && trackId.toLowerCase().includes("fairy");
}

const CONFIG_FLOAT_NAMES = Object.freeze([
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
]);

const CONFIG_FLAG_NAMES = Object.freeze([
  "AUX_BLOCKED", "REAR_CONTACT", "GROUNDED", "BRAKE_GATE",
  "AUX_BRAKE_ACTIVE", "DRAFT", "DRIFT_LOCK", "SELECTOR",
  "REVERSE_STEERING", "WHEEL_SLIP_INDEX", "WHEEL_EVENT",
  "MOTORCYCLE_TYPE", "MOTORCYCLE_ROLL_WINDOW_EXPIRED",
  "SOFT_CONTACT_PRIMARY", "SOFT_CONTACT_REAR", "WALL_EVENT_SUPPRESSED",
  "GAUGE_CONTAINER_ACTIVE", "SLOT_EQUIPPED", "SLOT_ACTIVE", "PEER_COLLISION_ALLOWED",
  "COLLISION_SOURCE", "RAIL_MISSING", "RAIL_STATE1_ENTRY", "EFFECT_EVENT",
  "WALL_HIT", "WALL_FULL_EVENT", "AUTO_CHARGE_ANIM_ACTIVE",
  "DYNAMICS_DISABLED",
]);

const CONFIG_BOOST_FIELDS = Object.freeze([
  Object.freeze({ name: "RESERVED_CONFIG_0", kind: "u32", word: 96, nullable: false }),
  Object.freeze({ name: "RESERVED_CONFIG_1", kind: "f32", word: 97, nullable: true }),
  Object.freeze({ name: "RESERVED_CONFIG_2", kind: "f32", word: 98, nullable: true }),
  Object.freeze({ name: "RESERVED_CONFIG_3", kind: "f32", word: 99, nullable: true }),
  Object.freeze({ name: "RESERVED_CONFIG_4", kind: "f32", word: 100, nullable: false }),
  Object.freeze({ name: "RESERVED_CONFIG_5", kind: "f32", word: 101, nullable: false }),
  Object.freeze({ name: "RESERVED_CONFIG_6", kind: "f32", word: 102, nullable: false }),
  Object.freeze({ name: "RESERVED_CONFIG_7", kind: "f32", word: 103, nullable: false }),
  Object.freeze({ name: "RESERVED_CONFIG_8", kind: "f32", word: 104, nullable: true }),
  Object.freeze({ name: "RESERVED_CONFIG_9", kind: "f32", word: 105, nullable: true }),
  Object.freeze({ name: "RESERVED_CONFIG_10", kind: "f32", word: 106, nullable: true }),
  Object.freeze({ name: "RESERVED_CONFIG_11", kind: "f32", word: 107, nullable: true }),
  Object.freeze({ name: "RESERVED_FLAG_0", kind: "u32", word: 108, nullable: false }),
  Object.freeze({ name: "RESERVED_FLAG_1", kind: "u32", word: 109, nullable: false }),
  Object.freeze({ name: "RESERVED_FLAG_2", kind: "packed", word: 110, nullable: false }),
  Object.freeze({ name: "RESERVED_CONFIG_12", kind: "u32", word: 112, nullable: false }),
  Object.freeze({ name: "BOOST_START_BOOSTER_TIME_ITEM_MS", kind: "f32", word: 113, nullable: true }),
  Object.freeze({ name: "BOOST_ITEM_BOOSTER_TIME_MS", kind: "f32", word: 114, nullable: true }),
  Object.freeze({ name: "BOOST_TEAM_BOOSTER_TIME_MS", kind: "f32", word: 115, nullable: true }),
  Object.freeze({ name: "BOOST_ANIMAL_BOOSTER_TIME_MS", kind: "f32", word: 116, nullable: true }),
  Object.freeze({ name: "BOOST_SPEED_TYPE", kind: "f32", word: 117, nullable: true }),
]);

export const REKART_PHYS_STEP_CONFIG_STRUCT_FIELDS = Object.freeze([
  Object.freeze({ name: "MAGIC", kind: "u32", word: 0, nullable: false }),
  ...CONFIG_FLOAT_NAMES.map((name, index) => Object.freeze({
    name, kind: "f32", word: index + 1, nullable: false,
  })),
  ...CONFIG_FLAG_NAMES.map((name, index) => Object.freeze({
    name, kind: "u32", word: 67 + index, nullable: false,
  })),
  Object.freeze({ name: "SURFACE_BOOST_FLAG", kind: "u32", word: 95, nullable: false }),
  ...CONFIG_BOOST_FIELDS,
]);

export const REKART_PHYS_STEP_CONFIG_STRUCT_INDEX = Object.freeze(
  Object.fromEntries(REKART_PHYS_STEP_CONFIG_STRUCT_FIELDS.map((entry) => [entry.name, entry])),
);

const NULLABLE_FLAT_FIELDS = new Set([
  "RESERVED_CONFIG_1", "RESERVED_CONFIG_2", "RESERVED_CONFIG_3",
  "RESERVED_CONFIG_8", "RESERVED_CONFIG_9", "RESERVED_CONFIG_10",
  "RESERVED_CONFIG_11",
  "BOOST_START_BOOSTER_TIME_ITEM_MS", "BOOST_ITEM_BOOSTER_TIME_MS",
  "BOOST_TEAM_BOOSTER_TIME_MS", "BOOST_ANIMAL_BOOSTER_TIME_MS",
  "BOOST_SPEED_TYPE",
]);

/*
 * retired caller slots. The typed/flat layout keeps the word for ABI
 * stability, but the step derives the value and never reads it. Rejecting it
 * is fail-closed: a stale provider cannot silently supply a second truth.
 */
const RETIRED_CALLER_FIELDS = new Set([
  "RAIL_MISSING",
]);

const CALLER_CONFIG_KEYS = new Set([
  ...CONFIG_FLOAT_NAMES,
  ...CONFIG_FLAG_NAMES,
  "SURFACE_BOOST_FLAG",
  ...CONFIG_BOOST_FIELDS.map((entry) => entry.name),
]);

/*
 * Caller-data completeness gate. The blocked
 * ground/suspension fields and the caller-owned row-31/effect slots stay
 * required. `RAIL_MISSING` is retired: the core derives it from the rail
 * gate result, so a caller value is rejected instead of silently ignored.
 * `GAUGE_PRESERVE_FRACTION` is required until the kart runtime or the caller
 * supplies an explicit value; the backend never defaults it to the 0.5
 * fixture.
 */
/*
 * Live per-frame caller data. Start-pose values are valid for the first reset
 * but they are not evidence that the current frame's provider supplied them;
 * completeness must therefore come from the provider (or explicit static
 * caller data), not from the reset-time kart image.
 */
export const REKART_PHYS_BACKEND_LIVE_CALLER_FIELDS = Object.freeze([
  "DRIVE_AXIS_X", "DRIVE_AXIS_Y", "DRIVE_AXIS_Z",
  "CONTACT_AXIS_X", "CONTACT_AXIS_Y", "CONTACT_AXIS_Z",
  "BODY_TO_WORLD_00", "BODY_TO_WORLD_01", "BODY_TO_WORLD_02",
  "BODY_TO_WORLD_10", "BODY_TO_WORLD_11", "BODY_TO_WORLD_12",
  "BODY_TO_WORLD_20", "BODY_TO_WORLD_21", "BODY_TO_WORLD_22",
  "SPEED_KMH",
]);

export const REKART_PHYS_BACKEND_REQUIRED_CALLER_FIELDS = Object.freeze([  "MASS", "WEIGHT", "FORWARD_ACCEL_FORCE", "BACKWARD_ACCEL_FORCE",
  "ACCELERATOR_SCALE", "GRIP_BRAKE_FORCE", "SLIP_BRAKE_FORCE",
  "DRIFT_ESCAPE_FORCE", "DRIFT_BOOST_MUL", "DRAFT_MUL", "AIR_FRICTION",
  "DRAG_FACTOR", "DRAG_SCALE", "DF_MULTIPLIER",
  "MAX_STEER_DEG", "STEER_CONSTRAINT", "STEER_EXPONENT_SCALE",
  "FRONT_GRIP_FACTOR", "REAR_GRIP_FACTOR", "DRIFT_SLIP_FACTOR",
  "DRIFT_LEAN_FACTOR", "STEER_LEAN_FACTOR", "CORNER_DRAW_FACTOR",
  "DRIFT_TRIGGER_FACTOR", "GAUGE_CAP", "DRIFT_GAUGE_FACTOR",
  "CHARGE_BOOST_BY_SPEED", "CHARGE_BOOST_BY_SPEED_ADDED",
  "AUTO_CHARGE_LOW_SPEED_KMH", "DRAFT_TICK", "DRIFT_TRIGGER_TIME_S",
  "WALL_MAX_VEL_LOSS", "WALL_MIN_VEL_LOSS", "WALL_MIN_VEL_BOUND",
  "WALL_COOLDOWN_MS",
  "GROUNDED", "DRIVE_AXIS_X", "DRIVE_AXIS_Y", "DRIVE_AXIS_Z",
  "CONTACT_AXIS_X", "CONTACT_AXIS_Y", "CONTACT_AXIS_Z",
  "BODY_TO_WORLD_00", "BODY_TO_WORLD_01", "BODY_TO_WORLD_02",
  "BODY_TO_WORLD_10", "BODY_TO_WORLD_11", "BODY_TO_WORLD_12",
  "BODY_TO_WORLD_20", "BODY_TO_WORLD_21", "BODY_TO_WORLD_22",
  "SPEED_KMH", "COLLISION_SOURCE", "PEER_COLLISION_ALLOWED",
  /* Blocked per-frame caller producers:
   * a product drive must supply them explicitly; the backend never defaults
   * them.  Keeping them required makes `callerDataComplete` false for a
   * provider that omits them. closes the collision-soft drift attach
   * and surface JM/DJ state-6 paths in C. the rail state-1 entry is
   * NOT required and NOT product-supplied (there is no official `in:next`
   * source yet); the core owns the fail-closed "no entry / no attach" answer,
   * so `RAIL_STATE1_ENTRY` stays a writable dev-only caller slot.
   * makes `EFFECT_EVENT` conditional on the sidecar payload
   * producer (still caller overrideable); extends that to a track with
   * no authored payload records (core-owned-empty, partial `NO_PAYLOAD`).
   * `GAUGE_PRESERVE_FRACTION` remains required. */
  "REAR_CONTACT", "SOFT_CONTACT_PRIMARY", "SOFT_CONTACT_REAR",
  "EFFECT_EVENT",
  "GAUGE_PRESERVE_FRACTION",
]);

/*
 * ownership metadata. Core-owned means the C step derives the value
 * itself; a caller value is retired (`RETIRED_CALLER_FIELDS`) or not required.
 * Partial means the field is still a caller input, but the producer/semantics
 * are partial (no ground scan, row-31 attach geometry, instant effect frame,
 * or gauge default provenance). Both lists are diagnostic; only
 * `REKART_PHYS_BACKEND_REQUIRED_CALLER_FIELDS` gates completeness.
 */
export const REKART_PHYS_BACKEND_CORE_OWNED_CALLER_FIELDS = Object.freeze([
  "RAIL_MISSING",
]);
export const REKART_PHYS_BACKEND_PARTIAL_CALLER_FIELDS = Object.freeze([
  "GROUNDED",
  "REAR_CONTACT",
  "CONTACT_AXIS_X", "CONTACT_AXIS_Y", "CONTACT_AXIS_Z",
  "SOFT_CONTACT_PRIMARY", "SOFT_CONTACT_REAR",
  "RAIL_STATE1_ENTRY",
  "EFFECT_EVENT",
  "GAUGE_PRESERVE_FRACTION",
]);

/* ------------------- dev rail registration / attach ----------- */
/*
 * the row-31 producer attaches only after an official state-1 entry
 * (the rail `"in:next"` event). The product has no official
 * `in:next` producer and the backend no longer auto-registers a rail, so the
 * product path never attaches and the drift state stays 0. The dev
 * registration (`registerRail` or `ctx.devRail`) only exists to exercise the
 * state-1 -> 2 C logic in tests. The registration is a dev fixture
 * (`rekart_phys_rail_register(mesh)`), not a runtime kart->rail writer; the backend
 * reads the existing registration state and never infers a kart->rail
 * association from distance/nearest chain. No second rail query is added: the
 * C step owns the single `rekart_phys_rail_gate` call; this module only supplies the
 * scene rail inputs (mesh + authored rail surface min/max pair) and the health metadata.
 */
/* health policy: official-state1-only with no product source; adds
 * the dev-gated official graph source. */
export const REKART_PHYS_BACKEND_DRIFT_ATTACH_POLICY = "official-state1-only";
export const REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE = "unavailable";
export const REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE_GRAPH = "core-graph";
export const REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE_GRAPH_PROXY = "core-graph-proxy";
export const REKART_PHYS_BACKEND_RAIL_GRAPH_STATE_NAMES = Object.freeze({
  0: "none",
  1: "official",
  2: "reserved",
  3: "proxy-manual",
});

/* Summary, not exhaustive: the authoritative partial bits are the RKDA
 * `DIAG_PARTIAL_FLAGS` (center ray, descriptor/ground/air/ent/caller proxies
 * included). This table names the four backend-visible reasons only. */
export const REKART_PHYS_BACKEND_DRIFT_ATTACH_PARTIAL_REASONS = Object.freeze({
  registration: "dev-rail-registration-not-native-entity-map",
  railEntry: "partial-rail-entry-copy-no-resist-gravity",
  distance: "attach-distance-4.0-ctor-partial",
  descriptor: "descriptor-kind-flags-proxy",
});

/* The course-graph gate sweep is implemented; the
 * remaining partials are the fields the v8 sidecar cannot yet expose or the
 * core does not consume. These reasons are surfaced in
 * `health.rail.graphPartial` and `health.config.driftAttach.graphPartial`
 * whenever a graph blob is loaded. */
export const REKART_PHYS_BACKEND_RAIL_GRAPH_PARTIAL_REASONS = Object.freeze({
  contactFlag: "contact-flag-spatial-index-full-scan",
  tracker: "rail-tracker-not-consumed",
  finishGate: "finish-gate-counter-condition-blocked",
  surface: "graph-element-surface-unmapped",
});

/* The element -> mesh association is inferred (exact authored-point identity
 * against the v6 mesh-keyed polyline), not an explicit element field.
 * A current element whose rail-accel source is SURFACE keeps a product-visible
 * partial with the distinct reason `inferred-surface-binding`; only a DEFAULT
 * element without a resolved surface keeps `graph-element-surface-unmapped`.
 * The proxy-manual v2 graph keeps its own partial map. */
export const REKART_PHYS_BACKEND_RAIL_GRAPH_INFERRED_SURFACE_REASON =
  "inferred-surface-binding";
/* Single binding-string contract with the blob writer/validator. */
export const REKART_PHYS_BACKEND_RAIL_SURFACE_BINDINGS = REKART_PHYS_RAIL_SURFACE_BINDINGS;
const REKART_PHYS_BACKEND_RAIL_SURFACE_BINDING_SET =
  new Set(REKART_PHYS_RAIL_SURFACE_BINDINGS);

/* read the sidecar `surfaceBinding` for the graph element the core last
 * selected. The binding is metadata only (the blob wire/ABI does not carry
 * it); the product surface value still comes from the blob's `surface_id`.
 * Unknown bindings fail closed in `normalizeTrackContext`, not here. */
export function rekartPhysRailGraphSurfaceBinding(graph, elementId) {
  if (!graph || !Array.isArray(graph.elements) ||
      !Number.isInteger(elementId)) {
    return null;
  }
  const element = graph.elements[elementId] &&
    graph.elements[elementId].id === elementId
    ? graph.elements[elementId]
    : graph.elements.find((item) => item && item.id === elementId);
  if (!element) return null;
  const binding = element.surfaceBinding;
  return typeof binding === "string" &&
    REKART_PHYS_BACKEND_RAIL_SURFACE_BINDING_SET.has(binding)
    ? binding : null;
}

export function rekartPhysRailGraphPartial(graph, accelSourceName) {
  if (!graph || !graph.available) return {};
  if (graph.state === 3) {
    return { ...REKART_PHYS_BACKEND_RAIL_GRAPH_PROXY_PARTIAL_REASONS };
  }
  const reasons = { ...REKART_PHYS_BACKEND_RAIL_GRAPH_PARTIAL_REASONS };
  if (accelSourceName === "surface") {
    reasons.surface = REKART_PHYS_BACKEND_RAIL_GRAPH_INFERRED_SURFACE_REASON;
  }
  return reasons;
}

/* The explicit railProxy=1 v2 graph is the old nearest/stay model; its health
 * partials are the ones, not the official gate-sweep residuals. */
export const REKART_PHYS_BACKEND_RAIL_GRAPH_PROXY_PARTIAL_REASONS = Object.freeze({
  sideProgress: "rail-side-progress-proxy",
  selection: "entry-stay-radius-branch-order-proxy",
  surface: "per-track-surface-mapping-blocked",
  reverse: "reverse-traversal-source-blocked",
});

/* Mirrors `rekart_phys_rail.h` REKART_PHYS_RAIL_ACCEL_SOURCE_*: 0 none, 1 surface,
 * 2 default. The graph gate reports the last step's resolved rail-accel source so a
 * graph element without an exact v6 mesh mapping is explicitly
 * DEFAULT, never silently claimed as a per-track surface. */
export const REKART_PHYS_BACKEND_RAIL_ACCEL_SOURCE_NAMES = Object.freeze({
  0: "none",
  1: "surface",
  2: "default",
});

/* Mirrors `rekart_phys_track.h` REKART_PHYS_TRACK_RAIL_SURFACE_* (0 none/default,
 * 1 highSpeed, 2 kazamaspeed01); the clamp values come from the single
 * `REKART_PHYS_RAIL_SURFACES` table in rekart-phys-rules.js. */
export const REKART_PHYS_BACKEND_RAIL_SURFACE_ID_NAMES = Object.freeze({
  0: "normal",
  1: "highSpeed",
  2: "kazamaspeed01",
});

export const REKART_PHYS_BACKEND_RAIL_REGISTRATION_STATES = Object.freeze({
  NONE: 0,
  REGISTERED: 1,
  STALE: 2,
});

/* ------------------- dev auto rail registration -------------------- */
/*
 * automatic registration is DEV-ONLY. The product backend never
 * registers a rail (the official `in:next` entry and the rail-manager current
 * entry are both blocked), so the product path has no state-1 source and the
 * drift state stays 0. A test/diagnostic opts in with `ctx.devRail === true`
 * or the explicit `registerRail` fixture. When enabled:
 *
 *   - the rail blob must be loaded and current for the scene;
 *   - the sidecar must carry an authored rail-surface id for a gate entry;
 *   - the backend registers the lowest gate mesh with a non-zero sidecar rail
 *     surface id through the same `rekart_phys_rail_register` export.
 *
 * This is a dev proxy, not a runtime kart->rail writer: the
 * association is derived from the rail blob + authored sidecar rail surface,
 * not from a per-frame kart query. Multiple gate rails are partial (the
 * lowest mesh is chosen); absent/no-gate/stale -> no registration. The
 * registration is cleared on load/dispose and is never reported as an
 * official product registration.
 */
export const REKART_PHYS_BACKEND_AUTO_RAIL_REGISTRATION = Object.freeze({
  PARTIAL: "DEV_REGISTRATION",
  SOURCE: "sidecar-rail-surface",
  SOURCE_MULTI: "sidecar-rail-surface-multi-rail",
  REASON: Object.freeze({
    NOT_INITIALIZED: "not-initialized",
    TRACK_ABSENT: "track-absent",
    RAIL_NOT_LOADED: "rail-not-loaded",
    SIDECAR_NOT_LOADED: "sidecar-not-loaded",
    TRACK_NOT_READY: "track-not-ready",
    MESH_COUNT_EXPORT_MISSING: "mesh-count-export-missing",
    CLASSIFY_EXPORT_MISSING: "rail-classify-export-missing",
    SURFACE_EXPORT_MISSING: "rail-surface-export-missing",
    REGISTER_EXPORT_MISSING: "rail-register-export-missing",
    NO_GATE_RAIL_SURFACE: "no-gate-rail-surface",
    REGISTER_FAILED: "register-failed",
  }),
});

/* ------------------- dev sidecar payload effect gate ---------------- */
/*
 * added the typed TSB2 payload producer in the C step: when the ground
 * query hits a mesh with a non-zero payload, the step applies the surface
 * event (including the `state6` drift effect event) without a caller list.
 * makes the caller `EFFECT_EVENT` conditional on the C-owned
 * effect-event source being available (ground scene active + a loaded sidecar
 * with payloads or a 0 count + the step exports). The caller may still
 * supply `EFFECT_EVENT` as an explicit override; it is never retired. The
 * producer/force/timer stay C-owned and no second parser is added: the backend
 * only reads the sidecar payload count.
 *
 * extends the same conditional projection to tracks with no authored
 * payload records (TSB2 header count 0): prove the C
 * contact-surface poll produces no effect event for a mesh with no payload
 * (the empty descriptor path is air/state5), so the core-owned answer is
 * "no event", not a fabricated one. That state is reported as
 * `coreOwned-empty` / partial `NO_PAYLOAD`; the caller override stays
 * allowed.  It is not a claim that the per-frame element/descriptor set is
 * exact: the empty/state5 semantics remain partial.
 */
export const REKART_PHYS_BACKEND_EFFECT_EVENT_CALLER_FIELDS = Object.freeze([
  "EFFECT_EVENT",
]);
export const REKART_PHYS_BACKEND_EFFECT_EVENT_PARTIAL_REASONS = Object.freeze({
  producer: "sidecar-payload-producer",
  callerOverride: "caller-override-allowed",
  state6: "surface-state6-effect-event",
});
export const REKART_PHYS_BACKEND_EFFECT_EVENT_PAYLOAD = Object.freeze({
  PRODUCER: "sidecar-payload",
});
export const REKART_PHYS_BACKEND_EFFECT_EVENT_EMPTY = Object.freeze({
  PRODUCER: "sidecar-empty",
  PARTIAL: "NO_PAYLOAD",
});
export const REKART_PHYS_BACKEND_EFFECT_EVENT_EMPTY_PARTIAL_REASONS = Object.freeze({
  payload: REKART_PHYS_BACKEND_EFFECT_EVENT_EMPTY.PARTIAL,
  callerOverride: REKART_PHYS_BACKEND_EFFECT_EVENT_PARTIAL_REASONS.callerOverride,
  descriptor: "empty-descriptor-air-state5-partial",
});
export const REKART_PHYS_BACKEND_EFFECT_EVENT_REASONS = Object.freeze({
  NOT_INITIALIZED: "not-initialized",
  GROUND_DISABLED: "ground-disabled",
  TRACK_NOT_READY: "track-not-ready",
  PRODUCER_EXPORT_MISSING: "producer-export-missing",
});

/* ------------------------- dev ground producer --------------------- */
/*
 * shipped the single C-owned ground producer behind the scene
 * FLAG_GROUND. The dev backend is the only place that builds the scene, so
 * it owns the flag/inputs. This is still dev-only: the product path still
 * refuses activation on `callerDataComplete`, and the frozen ABI 6 reference
 * is untouched.
 *
 * When the track scene is ready the backend sets BOUNDS|GROUND and
 * supplies the caller scale/F/HW/obstacle transport:
 *   - collision scale X/Y = the caller query scale (kart geometry; the C
 *     query mode consumes rekart_phys_step_query, the scene slots are a documented
 *     cross-check, never summed);
 *   - F = -1 typed absent by default -> the official 0.8 WheelPosition default
 *     inside the single ground query (no guessed per-kart value);
 *   - HW hit = 0 (the shipped sidecar numeric domain 0..7 has no HW code);
 *   - Dynamic obstacle count = 0 (KTKZ has no obstacle list) or an explicit
 *     caller triangle list.
 * When the track is absent/not ready the scene carries no flags at all (the C
 * bounds exports return NaN after unload and `rekart_phys_step_load_io` rejects
 * non-finite floats even with BOUNDS clear); the caller ground fields stay in
 * effect (explicit fallback, never a silent 0/default).
 */
export const REKART_PHYS_BACKEND_GROUND_SCENE_FLAGS = Object.freeze({
  BOUNDS: REKART_PHYS_STEP_SCENE_FLAG_BOUNDS,
  GROUND: REKART_PHYS_STEP_SCENE_FLAG_GROUND,
  RAIL: REKART_PHYS_STEP_SCENE_FLAG_RAIL,
});

export const REKART_PHYS_BACKEND_GROUND_CALLER_FIELDS = Object.freeze([
  "GROUNDED",
  "CONTACT_AXIS_X", "CONTACT_AXIS_Y", "CONTACT_AXIS_Z",
  "REAR_CONTACT",
  "SOFT_CONTACT_PRIMARY", "SOFT_CONTACT_REAR",
]);

/* These fields are produced by the core when FLAG_GROUND
 * is active, but the producer is a faithful partial (4-wheel proxy, MR sidecar
 * proxy, rear-contact shipped data). They stay in the partial metadata even though they
 * are no longer required caller fields. */
export const REKART_PHYS_BACKEND_GROUND_PARTIAL_REASONS = Object.freeze({
  GROUNDED: "4-wheel-proxy",
  CONTACT_AXIS_X: "4-wheel-proxy",
  CONTACT_AXIS_Y: "4-wheel-proxy",
  CONTACT_AXIS_Z: "4-wheel-proxy",
  REAR_CONTACT: "rear-contact-blocked",
  SOFT_CONTACT_PRIMARY: "mr-sidecar-proxy",
  SOFT_CONTACT_REAR: "hw-blocked",
});

export const REKART_PHYS_BACKEND_GROUND_DEFAULTS = Object.freeze({
  wheelOffsetScale: -1,       /* typed absent -> official 0.8 model default */
  hwHit: 0,                   /* shipped HW data has no sidecar code */
  itemObstacleCount: 0,       /* KTKZ has no dynamic obstacle list */
  itemObstacleMaxTriangles: 16384,
  itemObstacleStrideFloats: 9,
});

/**
 * Pure scene-input builder. `enabled` is the dev-gate decision; `trackReady`
 * is the readiness. Missing documented values use the typed absent
 * sentinel/defaults above; malformed values fail closed. No second ground
 * formula lives here.
 */
export function buildRekartPhysGroundScene(options = {}) {
  if (!isPlainObject(options)) {
    fail("ground-scene", "ground scene options: plain object required");
  }
  const enabled = options.enabled === undefined ? true : options.enabled;
  if (typeof enabled !== "boolean") {
    fail("ground-scene", "ground.enabled must be boolean");
  }
  const trackPresent = options.trackPresent === true;
  const trackReady = options.trackReady === true;
  if (trackReady && !trackPresent) {
    fail("ground-scene", "trackReady requires trackPresent");
  }
  const active = enabled && trackPresent && trackReady;
  const fallbackReason = active
    ? null
    : (!enabled ? "disabled" : (!trackPresent ? "track-absent" : "track-not-ready"));

  const optionalScale = (value, label) => {
    if (value === undefined || value === null) {
      if (active) {
        fail("ground-scene", `${label}: required when the producer runs`);
      }
      return -1;
    }
    if (!isFiniteNumber(value)) {
      fail("ground-scene", `${label}: finite number required`);
    }
    if (active && value < 0) {
      fail("ground-scene", `${label}: non-negative required when the producer runs`);
    }
    return value;
  };
  const scaleX = optionalScale(options.collisionScaleX, "ground.collisionScaleX");
  const scaleY = optionalScale(options.collisionScaleY, "ground.collisionScaleY");

  const wheelOffsetScale = options.wheelOffsetScale === undefined ||
    options.wheelOffsetScale === null
    ? REKART_PHYS_BACKEND_GROUND_DEFAULTS.wheelOffsetScale
    : options.wheelOffsetScale;
  if (!isFiniteNumber(wheelOffsetScale)) {
    fail("ground-scene", "ground.wheelOffsetScale: finite number required");
  }

  const hwHit = options.hwHit === undefined || options.hwHit === null
    ? REKART_PHYS_BACKEND_GROUND_DEFAULTS.hwHit
    : options.hwHit;
  if (!Number.isInteger(hwHit) || hwHit < 0 || hwHit > 1) {
    fail("ground-scene", "ground.hwHit: integer 0/1 required");
  }

  const itemObstacleCount = options.itemObstacleCount === undefined ||
    options.itemObstacleCount === null
    ? REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleCount
    : options.itemObstacleCount;
  if (!Number.isInteger(itemObstacleCount) ||
      itemObstacleCount < 0 ||
      itemObstacleCount > REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleMaxTriangles) {
    fail(
      "ground-scene",
      `ground.itemObstacleCount: integer 0..${REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleMaxTriangles} required`,
    );
  }

  return Object.freeze({
    enabled,
    trackPresent,
    trackReady,
    active,
    fallbackReason,
    /* BOUNDS only when the scene is ready: the C bounds exports are NaN
     * after unload, and `step_validate_scene` rejects NaN when BOUNDS is set.
     * An absent/not-ready scene therefore carries no scene flags at all. */
    flags: (trackReady ? REKART_PHYS_BACKEND_GROUND_SCENE_FLAGS.BOUNDS : 0) |
      (active ? REKART_PHYS_BACKEND_GROUND_SCENE_FLAGS.GROUND : 0),
    scaleSource: active ? "query" : "none",
    collisionScaleX: scaleX,
    collisionScaleY: scaleY,
    wheelOffsetScale,
    wheelOffsetScaleSource: wheelOffsetScale < 0
      ? "absent-official-default" : "caller",
    hwHit,
    hwHitSource: hwHit === 0 ? "shipped-zero" : "caller",
    itemObstacleCount,
    itemObstacleSource: itemObstacleCount === 0 ? "none" : "caller",
  });
}

/**
 * The single conditional required-field list. FLAG_GROUND + a ready track
 * means the C producer owns the seven ground fields; they are still partial
 * (see REKART_PHYS_BACKEND_GROUND_PARTIAL_REASONS) but no longer required caller
 * data.  When the sidecar payload producer is available, the C
 * surface-event path owns the effect-event source, so `EFFECT_EVENT` is no
 * longer required caller data (still partial; the caller may override it).
 * extends that to a track with no authored payload records (TSB2 header
 * count 0): the C producer produces nothing and the empty descriptor path is
 * air/state5, so the core owns the empty answer (core-owned-empty, partial
 * `NO_PAYLOAD`; the caller override stays allowed).
 * `RAIL_STATE1_ENTRY` is never required and never core-owned: the core
 * owns the fail-closed "no official entry -> stay state 0, no attach" answer,
 * and the official `in:next` source is still blocked.
 * `GAUGE_PRESERVE_FRACTION` remains required, so `callerDataComplete` stays
 * false until every remaining required field is supplied; it is never forced
 * true.
 */
export function rekartPhysRequiredCallerFields(
  groundActive = false,
  effectEventCoreOwned = false,
) {
  const active = groundActive === true;
  const drop = new Set(active ? REKART_PHYS_BACKEND_GROUND_CALLER_FIELDS : []);
  if (active && effectEventCoreOwned === true) {
    for (const field of REKART_PHYS_BACKEND_EFFECT_EVENT_CALLER_FIELDS) drop.add(field);
  }
  const required = REKART_PHYS_BACKEND_REQUIRED_CALLER_FIELDS.filter(
    (field) => !drop.has(field),
  );
  return Object.freeze(required);
}

export const REKART_PHYS_BACKEND_MIN_STATUS = 21;
export const REKART_PHYS_BACKEND_REQUIRED_EXPORTS = Object.freeze([
  "rekart_phys_abi_version",
  "rekart_phys_input_schema_version",
  "rekart_phys_snapshot_schema_version",
  "rekart_phys_core_status",
  "rekart_phys_input_begin_frame",
  "rekart_phys_input_set_flag",
  "rekart_phys_input_set_number",
  "rekart_phys_input_commit_frame",
  "rekart_phys_input_active_frame_ptr",
  "rekart_phys_track_unload",
  "rekart_phys_track_ktkz_staging_ptr",
  "rekart_phys_track_ktkz_staging_capacity",
  "rekart_phys_track_load_ktkz",
  "rekart_phys_track_sidecar_staging_ptr",
  "rekart_phys_track_sidecar_staging_capacity",
  "rekart_phys_track_attach_sidecar",
  "rekart_phys_track_sidecar_loaded",
  "rekart_phys_track_query_ready",
  "rekart_phys_track_scene_generation",
  "rekart_phys_track_bounds_min_x",
  "rekart_phys_track_bounds_min_y",
  "rekart_phys_track_bounds_min_z",
  "rekart_phys_track_bounds_max_x",
  "rekart_phys_track_bounds_max_y",
  "rekart_phys_track_bounds_max_z",
  "rekart_phys_rail_reset",
  "rekart_phys_rail_load_blob",
  "rekart_phys_rail_staging_ptr",
  "rekart_phys_rail_staging_capacity",
  "rekart_phys_rail_blob_loaded",
  "rekart_phys_rail_registration_state",
  "rekart_phys_step_reset",
  "rekart_phys_step_io_ptr",
  "rekart_phys_step_io_floats",
  "rekart_phys_step_load_io",
  "rekart_phys_step_load_extras",
  "rekart_phys_step_state_ptr",
  "rekart_phys_step_config_ptr",
  "rekart_phys_step_scene_ptr",
  "rekart_phys_step_scene_active",
  "rekart_phys_step_extras_ptr",
  "rekart_phys_step_snapshot_ptr",
  "rekart_phys_step_wire_ptr",
  "rekart_phys_step_wire_bytes",
  "rekart_phys_step_contact_limit",
  "rekart_phys_step_last_status",
  "rekart_phys_step_encode",
  "rekart_phys_step_frame_query",
  "rekart_phys_step_query_ptr",
  "rekart_phys_step_query_words",
  "rekart_phys_step_load_query",
  "rekart_phys_step_query_active",
  "rekart_phys_step_query_capacity",
  "rekart_phys_step_query_diag_ptr",
  "rekart_phys_step_query_diag_words",
  "rekart_phys_step_course_config_apply",
  "rekart_phys_step_course_arm_at",
]);

/* the frame-level gauge-item read extras. These are
 * deliberately NOT in `REKART_PHYS_BACKEND_REQUIRED_EXPORTS`: a core without them
 * still initializes, and the product seam
 * `gaugeItem` fails closed instead of turning a feature fallback into an
 * init failure. Only the read names live here; the grant setter is the one
 * approved mutation in `grantGaugeItem`. */
const REKART_PHYS_GAUGE_ITEM_READ_EXPORTS = Object.freeze([
  "rekart_phys_step_gauge_items",
  "rekart_phys_step_gauge_item_grants",
  "rekart_phys_step_gauge_item_drops",
  "rekart_phys_step_gauge_item_uses",
  "rekart_phys_step_nitro_last_status",
]);

/* Core caller-setter bound (`REKART_PHYS_STEP_ITEM_INVENTORY_LIMIT`,
 * rekart_phys_step.h). Argument validation only; this is not a per-kart inventory
 * value and the backend never invents one. */
const REKART_PHYS_STEP_ITEM_INVENTORY_LIMIT = 255;

/* ------------------------ course record (X-119-D3b) --------------------- */
/* Thin seam over the pure C course-record module (`rekart_phys_course_record.h`).
 * State stays in C slots 0..7; no raw struct or memory pointer is exposed.
 * Query exports are optional at init (an older core still boots); wrappers
 * fail closed when the needed export is absent.  These wrappers are not yet
 * consumed by race-online/race-ai/app (D3 product wiring is a separate task). */
const COURSE_RECORD_QUERY_EXPORTS = Object.freeze([
  "rekart_phys_course_record_slot_valid",
  "rekart_phys_course_record_current_element_index",
  "rekart_phys_course_record_section_id",
  "rekart_phys_course_record_progress",
  "rekart_phys_course_record_offset",
  "rekart_phys_course_record_total_arc",
  "rekart_phys_course_record_counter",
  "rekart_phys_course_record_lap",
  "rekart_phys_course_record_lap_start_ms",
  "rekart_phys_course_record_best_lap_ms",
  "rekart_phys_course_record_lap_complete",
  "rekart_phys_course_record_contact_latch",
  "rekart_phys_course_record_finish_event_triggered",
  "rekart_phys_course_record_wrong_way_active_ms",
  "rekart_phys_course_record_wrong_way_first_ms",
  "rekart_phys_course_record_wrong_way_snapshot_ms",
  "rekart_phys_course_record_wrong_way_prev_end_ms",
]);

/* X-119-D3-I WASM step course-record bridge (step_wasm_api.c).  Optional at
 * init: an older core without the bridge exports still boots; every bridge
 * wrapper/status read fails closed (no throw), and reset/loadTrack/dispose
 * never bind a record without the full export set. */
const COURSE_RECORD_BRIDGE_EXPORTS = Object.freeze({
  bind: "rekart_phys_step_course_record_bind",
  unbind: "rekart_phys_step_course_record_unbind",
  reset: "rekart_phys_step_course_record_reset",
  lastStatus: "rekart_phys_step_course_record_last_status",
  boundSlot: "rekart_phys_step_course_record_bound_slot",
});
const COURSE_RECORD_BRIDGE_STATUS_EXPORTS = Object.freeze([
  COURSE_RECORD_BRIDGE_EXPORTS.boundSlot,
  COURSE_RECORD_BRIDGE_EXPORTS.lastStatus,
  "rekart_phys_rail_runtime_record_ready",
]);
const COURSE_RECORD_BRIDGE_STATUS_REQUIRED_EXPORTS = Object.freeze([
  COURSE_RECORD_BRIDGE_EXPORTS.bind,
  COURSE_RECORD_BRIDGE_EXPORTS.reset,
]);
const COURSE_RECORD_SLOT_COUNT = 8;
const COURSE_RECORD_NO_SLOT = 0xFFFFFFFF;
const COURSE_RECORD_BRIDGE_STATUS_SENTINEL = 0xFFFFFFFF;
/* Rail graph state OFFICIAL (rekart_phys_rail.h REKART_PHYS_RAIL_GRAPH_STATE_OFFICIAL). */
const RAIL_GRAPH_STATE_OFFICIAL = 1;

function isCourseRecordU32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xFFFFFFFF;
}

function isCourseRecordSlot(value) {
  return Number.isInteger(value) && value >= 0 && value < COURSE_RECORD_SLOT_COUNT;
}

function isCourseRecordI32(value) {
  return Number.isInteger(value) && value >= -0x80000000 && value <= 0x7FFFFFFF;
}

const INPUT_FIELD_IDS = Object.freeze(
  Object.fromEntries(REKART_PHYS_INPUT_PRESENCE_FIELDS.map((entry, index) => [
    entry.cFlag,
    index,
  ])),
);

/* Precomputed numeric field/word indices from single-source schema tables for
 * zero-lookup headless fast-step execution (`stepFast`). */
const FAST_INPUT_THROTTLE = INPUT_FIELD_IDS.REKART_PHYS_INPUT_PRESENT_THROTTLE;
const FAST_INPUT_REVERSE = INPUT_FIELD_IDS.REKART_PHYS_INPUT_PRESENT_REVERSE;
const FAST_INPUT_DRIFT = INPUT_FIELD_IDS.REKART_PHYS_INPUT_PRESENT_DRIFT;
const FAST_INPUT_BOOST = INPUT_FIELD_IDS.REKART_PHYS_INPUT_PRESENT_BOOST;
const FAST_INPUT_STEER = INPUT_FIELD_IDS.REKART_PHYS_INPUT_PRESENT_STEER;

const CFG_W_DRIVE_X = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.DRIVE_AXIS_X.word;
const CFG_W_DRIVE_Y = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.DRIVE_AXIS_Y.word;
const CFG_W_DRIVE_Z = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.DRIVE_AXIS_Z.word;
const CFG_W_CONTACT_X = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.CONTACT_AXIS_X.word;
const CFG_W_CONTACT_Y = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.CONTACT_AXIS_Y.word;
const CFG_W_CONTACT_Z = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.CONTACT_AXIS_Z.word;
const CFG_W_SPEED_KMH = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.SPEED_KMH.word;
const CFG_W_B2W_00 = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.BODY_TO_WORLD_00.word;
const CFG_W_GROUNDED = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.GROUNDED.word;

const RKST_L_TIME_MS = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.TIME_MS;
const RKST_L_POSITION = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.POSITION;
const RKST_L_ORIENTATION = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.ORIENTATION;
const RKST_L_VELOCITY = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.VELOCITY;
const RKST_L_ANGULAR_VELOCITY = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.ANGULAR_VELOCITY;
const RKST_L_FORWARD = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.FORWARD;
const RKST_L_RIGHT = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.RIGHT;
const RKST_L_UP = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.UP;
const RKST_L_SPEED = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.SPEED;
const RKST_L_STEER_ANGLE_RAD = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.STEER_ANGLE_RAD;
const RKST_L_GROUNDED = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.GROUNDED;
const RKST_L_WALL_CONTACTS = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.WALL_CONTACTS;
const RKST_L_GAUGE_COMMITTED = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.GAUGE_COMMITTED;
const RKST_L_GAUGE_PENDING = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.GAUGE_PENDING;
const RKST_L_DRIFT_STATE = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.DRIFT_STATE;
const RKST_L_WALL_EVENT_FIRED = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.COLLISION_WALL_EVENT_FIRED;
const RKST_L_COURSE_LAP = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.COURSE_LAP;
const RKST_L_COURSE_ADVANCE = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.COURSE_ADVANCE;
const RKST_L_COURSE_RACE_TIME_MS = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.COURSE_RACE_TIME_MS;
const RKST_L_COURSE_FINISHED = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.COURSE_FINISHED;
const RKST_L_COURSE_RELEASED = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.COURSE_RELEASED;
const RKST_L_SURFACE_LAST_KIND = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.SURFACE_LAST_KIND;
const RKST_L_SURFACE_LAST_CODE = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.SURFACE_LAST_CODE;
const RKST_L_BOOST_ACTION_STATE = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.BOOST_ACTION_STATE;
const RKST_L_BOOST_REMAINING_MS = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.BOOST_ACTION_REMAINING_MS;
const RKST_L_BOOST_ACTIVE = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.BOOST_ACTIVE;
const RKST_L_BOOST_TRANSFORM_ACTIVE = REKART_PHYS_STEP_SNAPSHOT_V3_LAYOUT.BOOST_TRANSFORM_ACTIVE;
const FAST_F32_3P6 = Math.fround(3.6);

function inputFieldId(name) {
  const value = INPUT_FIELD_IDS[name];
  if (value === undefined) {
    throw new PhysicsBackendError("input-field", `unknown input presence field ${name}`);
  }
  return value;
}

function normalizeVec(value, components, label, code = "start-pose-incomplete") {
  if (!Array.isArray(value) || value.length !== components) {
    fail(code, `${label}: expected ${components} numbers`);
  }
  const out = new Array(components);
  for (let index = 0; index < components; index++) {
    if (!isFiniteNumber(value[index])) {
      fail(code, `${label}[${index}]: finite number required`);
    }
    out[index] = value[index];
  }
  return out;
}

function crossAxes(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalizeStartPose(pose) {
  if (!isPlainObject(pose)) fail("start-pose-missing", "startPose: plain object required");
  const position = normalizeVec(pose.position, 3, "startPose.position");
  const orientation = normalizeVec(pose.orientation, 4, "startPose.orientation");
  const right = normalizeVec(pose.right, 3, "startPose.right");
  const up = normalizeVec(pose.up, 3, "startPose.up");
  const forward = normalizeVec(pose.forward, 3, "startPose.forward");
  const bodyToWorld = normalizeVec(pose.bodyToWorld, 9, "startPose.bodyToWorld");
  const velocity = pose.velocity === undefined || pose.velocity === null
    ? [0, 0, 0]
    : normalizeVec(pose.velocity, 3, "startPose.velocity");
  const coordinateFrame = typeof pose.coordinateFrame === "string" && pose.coordinateFrame
    ? pose.coordinateFrame
    : null;
  const out = {
    position,
    orientation,
    velocity,
    right,
    up,
    forward,
    bodyToWorld,
    driveAxis: crossAxes(right, up),
    ...(coordinateFrame ? { coordinateFrame } : {}),
  };
  if (pose.groundSnapCoursePlane === true) {
    Object.defineProperty(out, "groundSnapCoursePlane", {
      value: true,
      enumerable: false,
    });
  }
  return out;
}

/**
 * shared adapter: one `assets/track-start.json` record ->
 * `track.startPose`. The table is the single product
 * start-pose truth; this function carries no track constants and does not
 * re-derive the course rule.
 *
 * `status !== "official"` fails closed (`start-pose-status`): a partial or
 * blocked record is never silently promoted to a product start pose. A
 * malformed record fails with `start-pose-incomplete` from `normalizeVec`.
 *
 * `bodyToWorld` is the row-major column layout
 * `[right, -forward, up]` (kart body forward is local -Y), identical to
 * `test-rekart-phys-modern-parity.js` `bodyToWorldFromAxes`.
 */
export function startPoseFromTrackStart(record, options = null) {
  if (!isPlainObject(record)) {
    fail("start-pose-record", "track-start record: plain object required");
  }
  if (record.status !== "official") {
    fail(
      "start-pose-status",
      `track-start record status ${JSON.stringify(record.status)} is not official` +
        (typeof record.statusReason === "string" && record.statusReason.length > 0
          ? `: ${record.statusReason}`
          : ""),
    );
  }
  const wantNative = Boolean(
    options && (options.native === true || options.coordinateFrame === COORDINATE_FRAME_NATIVE),
  );
  const src = wantNative ? record.native : record;
  if (wantNative && !isPlainObject(src)) {
    fail("start-pose-native", "track-start record: native pose block missing");
  }
  const position = normalizeVec(src.position, 3, "trackStart.position");
  const orientation = normalizeVec(src.orientation, 4, "trackStart.orientation");
  const right = normalizeVec(src.right, 3, "trackStart.right");
  const up = normalizeVec(src.up, 3, "trackStart.up");
  const forward = normalizeVec(src.forward, 3, "trackStart.forward");
  const pose = {
    position,
    orientation,
    right,
    up,
    forward,
    bodyToWorld: [
      right[0], -forward[0], up[0],
      right[1], -forward[1], up[1],
      right[2], -forward[2], up[2],
    ],
    velocity: [0, 0, 0],
    ...(wantNative ? { coordinateFrame: COORDINATE_FRAME_NATIVE } : {}),
  };
  Object.defineProperty(pose, "groundSnapCoursePlane", {
    value: true,
    enumerable: false,
  });
  return pose;
}

export function nativeStartPoseFromTrackStart(record) {
  return startPoseFromTrackStart(record, { native: true });
}

/* the optional sidecar v8 `elementGraphs[track]` record. Only the
 * `surfaceBinding` of the current element is consumed (health), but the whole
 * record is the single existing sidecar contract; no second schema is added.
 * An unknown non-null binding fails closed like the blob writer's unknown
 * surface string. */
function normalizeRailGraph(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    fail("track-rail-graph", "ctx.track.railGraph: plain object required");
  }
  if (!Array.isArray(value.elements)) {
    fail("track-rail-graph", "ctx.track.railGraph.elements: array required");
  }
  for (let index = 0; index < value.elements.length; index++) {
    const element = value.elements[index];
    if (!isPlainObject(element)) {
      fail("track-rail-graph",
        `ctx.track.railGraph.elements[${index}]: plain object required`);
    }
    if (!Number.isInteger(element.id)) {
      fail("track-rail-graph",
        `ctx.track.railGraph.elements[${index}].id: integer required`);
    }
    const binding = element.surfaceBinding;
    if (binding !== undefined && binding !== null &&
        (typeof binding !== "string" ||
          !REKART_PHYS_BACKEND_RAIL_SURFACE_BINDING_SET.has(binding))) {
      fail("track-rail-graph-surface-binding",
        `ctx.track.railGraph.elements[${index}].surfaceBinding: ` +
        `unknown value ${JSON.stringify(binding)}`);
    }
  }
  return value;
}

function normalizeTrackContext(track) {
  if (!isPlainObject(track)) fail("track-missing", "ctx.track: required");
  if (typeof track.id !== "string" || track.id.length === 0) {
    fail("track-missing", "ctx.track.id: non-empty string required");
  }
  if (track.ktkzBytes === undefined || track.ktkzBytes === null) {
    fail("track-missing", "ctx.track.ktkzBytes: required");
  }
  if (track.sidecarBytes === undefined || track.sidecarBytes === null) {
    fail("track-missing", "ctx.track.sidecarBytes: required");
  }
  const rail = track.railBlobBytes === undefined || track.railBlobBytes === null
    ? null
    : asBytes(track.railBlobBytes, "ctx.track.railBlobBytes");
  /* the explicit `ctx.track.railGraph` wins; otherwise read the
   * non-enumerable metadata `buildTrackRailBlob` attaches to its bytes. The
   * app's existing `railBlobBytes` handoff therefore carries surfaceBinding
   * without a new field or wire change. */
  const railGraph = track.railGraph !== undefined
    ? track.railGraph
    : (rail !== null && rail.railGraph !== undefined ? rail.railGraph : null);
  return {
    id: track.id,
    ktkzBytes: asBytes(track.ktkzBytes, "ctx.track.ktkzBytes"),
    sidecarBytes: asBytes(track.sidecarBytes, "ctx.track.sidecarBytes"),
    railBlobBytes: rail !== null && rail.length > 0 ? rail : null,
    startPose: track.startPose,
    startPoseSource: track.startPoseSource,
    startPoseProvider: track.startPoseProvider,
    railGraphInvalid: track.railGraphInvalid === true,
    railGraph: normalizeRailGraph(railGraph),
    lapCount: Number.isInteger(track.lapCount) && track.lapCount >= 0
      ? track.lapCount : null,
  };
}

function normalizeCallerDataValue(key, value) {
  const entry = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX[key];
  if (!entry) {
    fail("caller-field-unknown", `caller data field ${key} is not a step config field`);
  }
  if (key === "MAGIC") fail("caller-field-reserved", "caller data must not write MAGIC");
  if (value === null) {
    if (!entry.nullable) {
      fail("caller-field-null", `${key}: non-nullable config field`);
    }
    return null;
  }
  if (entry.kind === "packed") {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      fail("caller-field-type", `${key}: packed integer 0..255 required`);
    }
    return value;
  }
  if (entry.kind === "u32") {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      fail("caller-field-type", `${key}: u32 required`);
    }
    if (key === "RESERVED_CONFIG_0" && value >= REKART_PHYS_STEP_GRANT_KIND.KIND_COUNT) {
      fail("caller-field-type", `${key}: grant kind 0..${REKART_PHYS_STEP_GRANT_KIND.KIND_COUNT - 1}`);
    }
    return value;
  }
  if (!isFiniteNumber(value)) {
    fail("caller-field-type", `${key}: finite number required`);
  }
  return value;
}

function flattenCallerData(data, label) {
  if (data === undefined || data === null) return new Map();
  if (!isPlainObject(data)) fail("caller-data-invalid", `${label}: plain object required`);
  const out = new Map();
  for (const [key, value] of Object.entries(data)) {
    if (RETIRED_CALLER_FIELDS.has(key)) {
      fail(
        "caller-field-retired",
        `${label}.${key}: retired caller slot; the core now derives it`,
      );
    }
    if (!CALLER_CONFIG_KEYS.has(key)) {
      fail("caller-field-unknown", `${label}.${key}: not a step config field`);
    }
    out.set(key, normalizeCallerDataValue(key, value));
  }
  return out;
}

function flatTransportValue(key, value) {
  if (value === null) {
    if (!NULLABLE_FLAT_FIELDS.has(key)) {
      fail("caller-field-null", `${key}: flat transport cannot express null`);
    }
    return -1;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

/* ----------------------- dev ground config ------------------------ */

/* Accept a plain array or a typed array (Float32Array/Float64Array/...).
 * DataView has no length and is not accepted. */
function isIndexableArray(value) {
  return Array.isArray(value) ||
    (ArrayBuffer.isView(value) && typeof value.length === "number");
}

function normalizeObstacleTriangles(triangles) {
  if (triangles === undefined || triangles === null) {
    return { count: 0, data: null };
  }
  if (!isIndexableArray(triangles)) {
    fail("ground-config", "ctx.ground.itemObstacleTriangles must be an array or typed array");
  }
  const stride = REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleStrideFloats;
  if (triangles.length > REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleMaxTriangles) {
    fail(
      "ground-config",
      `ctx.ground.itemObstacleTriangles: at most ${REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleMaxTriangles} triangles`,
    );
  }
  if (triangles.length === 0) return { count: 0, data: null };
  const data = new Float32Array(triangles.length * stride);
  for (let index = 0; index < triangles.length; index++) {
    const triangle = triangles[index];
    if (!isIndexableArray(triangle) || triangle.length !== stride) {
      fail(
        "ground-config",
        `ctx.ground.itemObstacleTriangles[${index}]: ${stride} finite numbers required`,
      );
    }
    for (let component = 0; component < stride; component++) {
      const value = triangle[component];
      if (!isFiniteNumber(value)) {
        fail(
          "ground-config",
          `ctx.ground.itemObstacleTriangles[${index}][${component}]: finite number required`,
        );
      }
      data[index * stride + component] = value;
    }
  }
  return { count: triangles.length, data };
}

function normalizeGroundConfig(value) {
  const defaults = {
    enabled: true,
    wheelOffsetScale: REKART_PHYS_BACKEND_GROUND_DEFAULTS.wheelOffsetScale,
    hwHit: REKART_PHYS_BACKEND_GROUND_DEFAULTS.hwHit,
    itemObstacleTriangles: null,
    itemObstacleCount: 0,
  };
  if (value === undefined || value === null || value === true) return defaults;
  if (value === false) return { ...defaults, enabled: false };
  if (!isPlainObject(value)) {
    fail("ground-config", "ctx.ground must be boolean or a plain object");
  }
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") {
    fail("ground-config", "ctx.ground.enabled must be boolean");
  }
  const wheelOffsetScale = value.wheelOffsetScale === undefined ||
    value.wheelOffsetScale === null
    ? REKART_PHYS_BACKEND_GROUND_DEFAULTS.wheelOffsetScale
    : value.wheelOffsetScale;
  if (!isFiniteNumber(wheelOffsetScale)) {
    fail("ground-config", "ctx.ground.wheelOffsetScale: finite number required");
  }
  const hwHit = value.hwHit === undefined || value.hwHit === null
    ? REKART_PHYS_BACKEND_GROUND_DEFAULTS.hwHit
    : value.hwHit;
  if (!Number.isInteger(hwHit) || hwHit < 0 || hwHit > 1) {
    fail("ground-config", "ctx.ground.hwHit: integer 0/1 required");
  }
  const obstacles = normalizeObstacleTriangles(value.itemObstacleTriangles);
  return {
    enabled,
    wheelOffsetScale,
    hwHit,
    itemObstacleTriangles: obstacles.data,
    itemObstacleCount: obstacles.count,
  };
}

/* --------------------------- REKART_PHYS backend ------------------------------- */

function rekartPhysHealth(ctx = {}) {
  const expected = isPlainObject(ctx.expected) ? ctx.expected : {};
  return {
    id: "rekart_phys",
    ok: false,
    abi: null,
    status: null,
    sha256: null,
    bytes: null,
    schemaVersion: null,
    wasmUrl: ctx.wasmUrl !== undefined
      ? ctx.wasmUrl
      : (ctx.wasm && typeof ctx.wasm.url === "string" ? ctx.wasm.url : null),
    pin: {
      sha256: typeof expected.sha256 === "string" ? expected.sha256 : null,
      bytes: Number.isInteger(expected.bytes) ? expected.bytes : null,
      abi: Number.isInteger(expected.abi) ? expected.abi : 7,
      statusMin: Number.isInteger(expected.statusMin)
        ? expected.statusMin : REKART_PHYS_BACKEND_MIN_STATUS,
    },
    track: {
      loaded: false,
      sidecar: false,
      generation: null,
      railBlob: false,
      railRegistration: "none",
    },
    config: {
      fieldsMapped: 0,
      missing: [],
      callerDataComplete: false,
      provider: "none",
      coreOwnedFields: [...REKART_PHYS_BACKEND_CORE_OWNED_CALLER_FIELDS],
      partialFields: [],
      driftAttach: {
        coreOwned: false,
        partial: true,
        partialReasons: {},
        graphSurfaceBinding: null,
        graphPartial: {},
        fallbackReason: "not-initialized",
        registration: "none",
        registrationSource: null,
        devRegistration: false,
      },
      effectEvent: {
        coreOwned: false,
        available: false,
        empty: false,
        partial: true,
        producer: null,
        payloadCount: 0,
        callerOverrideAllowed: true,
        partialReasons: {},
        fallbackReason: "not-initialized",
      },
      gaugePreserveSource: "missing",
      grantTimesSource: "missing",
    },
    query: { entryPresent: false, enabled: false, reason: "not-initialized" },
    camera: { backend: "legacy", ready: true },
    shadowOnly: ctx.purpose === "shadow",
    lastStepStatus: null,
    lastEncodeStatus: null,
    errors: [],
    fallbackReason: null,
    timing: { initMs: 0, lastStepMs: 0 },
  };
}

/*
 * checkpoint respawn. The pinned core has no raw `set_pose`; this
 * controlled path rebuilds the flat step IO from the live decoded RKST state
 * plus the checkpoint pose and calls `rekart_phys_step_load_io`. The course
 * timer/lap, action state and surface scratch are outside the flat state
 * block, so the load leaves them intact. This is NOT a general teleport:
 * the caller must supply the live axes (the core never derives them) and the
 * product snapshot must exist (`this._lastStep`).
 */
function normalizeRespawnPose(pose) {
  if (!isPlainObject(pose)) fail("respawn-pose", "respawn pose: plain object required");
  return {
    position: normalizeVec(pose.position, 3, "respawn.position"),
    orientation: normalizeVec(pose.orientation, 4, "respawn.orientation"),
    right: normalizeVec(pose.right, 3, "respawn.right"),
    up: normalizeVec(pose.up, 3, "respawn.up"),
    forward: normalizeVec(pose.forward, 3, "respawn.forward"),
  };
}

function respawnNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function respawnPendingNumber(value, fallback = 0) {
  if (value === Infinity) return 3.4028234663852886e38;
  return respawnNumber(value, fallback);
}

function respawnU32(value, fallback = 0) {
  return Number.isInteger(value) && value >= 0 && value <= REKART_PHYS_U32_WIRE_MAX
    ? value : fallback;
}

function respawnStateFromLive(pose, live, frameMs) {
  const state = {};
  const setVec = (prefix, values) => {
    state[`${prefix}_X`] = values[0];
    state[`${prefix}_Y`] = values[1];
    state[`${prefix}_Z`] = values[2];
  };
  setVec("POSITION", pose.position);
  state.ORIENTATION_W = pose.orientation[0];
  state.ORIENTATION_X = pose.orientation[1];
  state.ORIENTATION_Y = pose.orientation[2];
  state.ORIENTATION_Z = pose.orientation[3];
  setVec("VELOCITY", [0, 0, 0]);
  setVec("ANGULAR", [0, 0, 0]);
  setVec("RIGHT", pose.right);
  setVec("UP", pose.up);
  setVec("FORWARD", pose.forward);
  state.STEER_ANGLE = 0;
  state.PREVIOUS_STEER_ANGLE = 0;
  state.REVERSE_TIMER = 0;
  state.TIRE_SLIP_LON = 0;
  state.TIRE_SLIP_LAT = 0;
  /* The respawn ends drift/air in the official stable idle state 0.
   * The product has no official `"in:next"` source, so a synthetic state 1
   * would never be official and could only attach through a dev registration.
   * The gauge values below are preserved. */
  const drift = isPlainObject(live.drift) ? live.drift : {};
  state.DRIFT_STATE = 0;
  state.DRIFT_TRANSITION_S = 0;
  state.DRIFT_RAIL_AGE_S = 0;
  state.DRIFT_CHARGE_AGE_S = 0;
  state.DRIFT_TRIGGER_TIMER_S = 0;
  state.DRIFT_COOLDOWN_S = 0;
  state.DRIFT_POST_DRIFT_S = 0;
  state.DRIFT_AIR_TIMER_S = 0;
  state.DRIFT_WHEEL_SLIP_THRESHOLD = respawnNumber(drift.wheelSlipThreshold);
  state.DRIFT_INPUT_ACTIVE = 0;
  state.DRIFT_TRIGGER_ACTIVE = 0;
  state.DRIFT_ENTRY_WAS_FORWARD = 0;
  state.DRIFT_AIR_MARK = 0;
  /* gauge ownership: preserve the core values; respawn is
   * a pose restore, not a gauge reset. */
  const gauge = isPlainObject(live.gauge) ? live.gauge : {};
  state.GAUGE_COMMITTED = respawnNumber(gauge.committed);
  state.GAUGE_PENDING = respawnPendingNumber(gauge.pending);
  state.GAUGE_AGE = respawnNumber(gauge.age);
  state.GAUGE_LAST_PENDING = respawnPendingNumber(gauge.lastPending);
  state.GAUGE_SESSION = respawnU32(gauge.session);
  state.GAUGE_PENDING_NONZERO = gauge.pendingNonzero === true ? 1 : 0;
  state.GAUGE_WALL_RATE = respawnNumber(gauge.wallRate);
  state.GAUGE_WALL_PENDING = respawnNumber(gauge.wallPending);
  state.GAUGE_WALL_ARM_SPEED_KMH = respawnNumber(gauge.wallArmSpeedKmh);
  state.GAUGE_WALL_ARM_MS = respawnU32(gauge.wallArmMs);
  state.GAUGE_WALL_LAST_MS = respawnU32(gauge.wallLastMs);
  /* RKST has no armed/last-ms fields; preserve the persistent event count
   * only.  The next wall event re-arms under the core rule. */
  const collision = isPlainObject(live.collision) ? live.collision : {};
  state.WALL_EVENT_ARMED = 0;
  state.WALL_EVENT_LAST_MS = 0;
  state.WALL_EVENT_COUNT = respawnU32(collision.wallEventCount);
  /* The step clock must stay monotonic for the preserved course timer. */
  state.TIME_MS = frameMs;
  /* Recheck timer is written only by the official state-1 entry; a respawn has
   * no entry, so the value is 0 (not the former negative -> 0.01 sentinel). */
  state.DRIFT_RECHECK_S = 0;
  return state;
}

function respawnLegacyView(previous, pose) {
  if (!isPlainObject(previous)) return previous;
  return {
    ...previous,
    position: pose.position.slice(),
    orientation: pose.orientation.slice(),
    right: pose.right.slice(),
    up: pose.up.slice(),
    forward: pose.forward.slice(),
    velocity: [0, 0, 0],
    angularVelocity: [0, 0, 0],
    speed: 0,
    steerAngle: 0,
    grounded: true,
    driftInput: false,
    driftSlip: false,
    driftTrigger: false,
    landed: false,
    wallImpactSpeed: 0,
    groundImpactSpeed: 0,
    instantBoostActive: false,
    instantBoostTimer: 0,
    instantBoostOpportunityTimer: 0,
    transformActive: false,
    transformVisual: false,
    dualBurst: false,
    actionState: 0,
    transformState: 0,
    motorcycleVisualRoll: previous.motorcycleVisualRoll === null ? null : 0,
    squishMode: previous.squishMode === null || previous.squishMode === undefined
      ? previous.squishMode : 0,
    squishTimerMs: previous.squishTimerMs === null || previous.squishTimerMs === undefined
      ? previous.squishTimerMs : 0,
    pressLock: previous.pressLock === null || previous.pressLock === undefined
      ? previous.pressLock : false,
    kartScale: Array.isArray(previous.kartScale) && previous.kartScale.length === 3
      ? previous.kartScale.slice() : [1, 1, 1],
    wrongWay: previous.wrongWay === null ? null : false,
  };
}

/**
 * ABI 7 backend around one pinned `rekart_phys.wasm` instance. Construct with the
 * context, then `await init`; `createRekartPhysBackend` is the async factory.
 *
 * Required context:
 *   wasmBytes | loadWasm pinned wasm bytes (gate on only)
 *   expected {sha256?,bytes?,abi?,statusMin?}
 *   kart { id, core, runtime, geometry {halfWidth,halfLength} }
 *   track { id, ktkzBytes, sidecarBytes, railBlobBytes?, startPose,
 *           startPoseSource? }
 *   query { f218, f21C, f220 }
 *   callerDataProvider(frame) | callerData static | "shadow-legacy"
 * Optional: purpose ("product"|"shadow"), extrasProvider, sha256(bytes),
 *           wasm.instantiate, fail (dev failure injection), respawnCount.
 */
export class rekart_physBackend {
  constructor(ctx = {}) {
    this.id = "rekart_phys";
    this._ctx = isPlainObject(ctx) ? ctx : {};
    this._ex = null;
    this._wasmBytes = null;
    this._track = null;
    this._sceneGeneration = null;
    this._query = null;
    this._kart = null;
    this._startPose = null;
    /* dev ground producer: one normalized caller config and the last
     * scene state written by `_writeStepIo`. The C step owns the producer;
     * this backend owns only the flag/transport. */
    this._groundConfig = null;
    this._groundScene = null;
    /* the rail scene inputs latched at reset (only when a current dev
     * registration exists). `_railRegistrationSnapshot` reads the existing
     * rail module probe; no second rail query is added. */
    this._railScene = null;
    /* the dev-only automatic registration attempt (rail blob + authored
     * sidecar rail surface) and the current writer source. Cleared on
     * load/dispose; an explicit `registerRail` overrides the source. */
    this._autoRailRegistration = null;
    this._railRegistrationSource = null;
    this._staticCaller = new Map();
    this._present = new Set();
    this._gaugeFromCaller = false;
    this._provider = null;
    this._extrasProvider = null;
    this._input = null;
    this._lastStep = null;
    this._lastLegacy = null;
    this._lastV1 = null;
    this._lastPhysicsDev = null;
    this._lastWire = null;
    this._stepFrameMaterialized = true;
    this._hasLiveRkstFrame = false;
    this._fastCallerActive = false;
    this._queryWrittenGen = -1;
    this._cachedMemBuf = null;
    this._cachedF32 = null;
    this._cachedU32 = null;
    this._fastPtrs = null;
    this._trackMirrorCached = false;
    this._railGraphAvailCached = false;
    this._railGraphCountCached = 0;
    this._disposed = false;
    this._chargerDurationScale = 1.0;
    this._transformGateMode = TRANSFORM_GATE_MODES.DEFAULT;
    this._health = rekartPhysHealth(this._ctx);
    this._fail = typeof this._ctx.fail === "string" ? this._ctx.fail : null;
  }

  /* ----------------------------- init ---------------------------------- */

  async init() {
    const started = nowMs();
    try {
      this._validateInitContext();
      const bytes = await this._loadWasm();
      this._wasmBytes = bytes;
      this._health.bytes = bytes.length;
      const expected = this._expected();
      this._health.pin = {
        sha256: expected.sha256 ?? null,
        bytes: expected.bytes ?? null,
        abi: expected.abi,
        statusMin: expected.statusMin,
      };
      if (this._fail === "wasmabi") {
        fail("injected-wasmabi", "physicsFail=wasmabi");
      }
      if (expected.bytes !== null && bytes.length !== expected.bytes) {
        fail(
          "pin-bytes",
          `wasm bytes ${bytes.length} != expected ${expected.bytes}`,
        );
      }
      let actualSha = null;
      if (expected.sha256 !== null) {
        if (typeof this._ctx.sha256 !== "function") {
          fail("pin-sha-unavailable", "expected.sha256 requires ctx.sha256(bytes)");
        }
        actualSha = await this._ctx.sha256(bytes);
        if (typeof actualSha !== "string" ||
            actualSha.toLowerCase() !== expected.sha256.toLowerCase()) {
          fail("pin-sha256", "wasm SHA-256 does not match the pinned value");
        }
      }
      this._health.sha256 = actualSha;

      this._ex = await this._instantiate(bytes);
      this._checkExports();
      this._checkBoundary(expected);
      this._initKart();
      this._initProviders();
      this._checkP3st();
      await this.loadTrack(this._ctx.track);
      this.reset();
      this._health.ok = true;
      this._health.timing.initMs = nowMs() - started;
      return this.health();
    } catch (error) {
      const wrapped = error instanceof PhysicsBackendError
        ? error
        : new PhysicsBackendError("init-failed", String(error && error.message || error));
      this._markFailure(wrapped);
      this._disposePartial();
      throw wrapped;
    } finally {
      this._health.timing.initMs = nowMs() - started;
    }
  }

  _validateInitContext() {
    const ctx = this._ctx;
    if (this._ctx.startPoseSource !== undefined) {
      fail(
        "start-pose-source-top-level",
        "startPoseSource must be nested under ctx.track",
      );
    }
    if (ctx.purpose !== undefined && ctx.purpose !== "product" && ctx.purpose !== "shadow") {
      fail("purpose-invalid", "ctx.purpose must be product or shadow");
    }
    if (ctx.mode !== undefined && ctx.mode !== "rekart_phys") {
      fail("mode-invalid", "rekart_physBackend requires gate mode rekart_phys");
    }
    /* the dev ground producer config is validated before any WASM
     * load/reset; malformed values fail closed instead of being defaulted. */
    this._groundConfig = normalizeGroundConfig(ctx.ground);
    if (this._fail !== null && !PHYSICS_FAIL_VALUES.includes(this._fail)) {
      fail("fail-injection-unknown", `unknown physicsFail ${this._fail}`);
    }
    const hasBytes = ctx.wasmBytes !== undefined && ctx.wasmBytes !== null;
    const hasLoader = typeof ctx.loadWasm === "function" ||
      (isPlainObject(ctx.wasm) && typeof ctx.wasm.loadBytes === "function");
    if (!hasBytes && !hasLoader) {
      fail("wasm-loader-missing", "ctx.wasmBytes or ctx.loadWasm() required");
    }
    if (!isPlainObject(ctx.kart)) fail("kart-missing", "ctx.kart required");
    if (!isPlainObject(ctx.kart.core)) fail("kart-missing", "ctx.kart.core required");
    if (!isPlainObject(ctx.kart.runtime)) fail("kart-missing", "ctx.kart.runtime required");
    const geometry = ctx.kart.geometry;
    if (!isPlainObject(geometry) ||
        !(geometry.halfWidth > 0) || !(geometry.halfLength > 0)) {
      fail("query-config", "ctx.kart.geometry.halfWidth/halfLength must be > 0");
    }
    if (!isPlainObject(ctx.track)) fail("track-missing", "ctx.track required");
    this._queryContext = this._readQueryContext();
    if (!isPlainObject(ctx.race)) this._ctx.race = {};
    for (const key of ["lapCount", "laps"]) {
      const value = ctx.race[key];
      if (value !== undefined && value !== null &&
          (!Number.isInteger(value) || value < 0)) {
        fail("race-invalid", `ctx.race.${key} must be a non-negative integer or null`);
      }
    }
    if (Number.isInteger(ctx.race.lapCount) && Number.isInteger(ctx.race.laps) &&
        ctx.race.lapCount !== ctx.race.laps) {
      fail("race-invalid", "ctx.race.lapCount and ctx.race.laps disagree");
    }
    if (ctx.race.finished !== undefined && typeof ctx.race.finished !== "boolean") {
      fail("race-invalid", "ctx.race.finished must be boolean");
    }
    if (ctx.respawnCount !== undefined &&
        (!Number.isInteger(ctx.respawnCount) || ctx.respawnCount < 0)) {
      fail("respawn-invalid", "ctx.respawnCount must be a non-negative integer");
    }
    const providedGates = [
      ctx.transformGateMode,
      isPlainObject(ctx.rules) ? ctx.rules.transformGateMode : undefined,
      isPlainObject(ctx.race) ? ctx.race.transformGateMode : undefined,
    ].filter((v) => v !== undefined && v !== null);
    const normalizedGates = providedGates.map((v) =>
      normalizeTransformGateMode(v, { strict: true }),
    );
    for (let i = 1; i < normalizedGates.length; i += 1) {
      if (normalizedGates[i] !== normalizedGates[0]) {
        fail(
          "transform-gate-mode-conflict",
          "conflicting transformGateMode across ctx/rules/race",
        );
      }
    }
    this._transformGateMode = normalizedGates.length > 0
      ? normalizedGates[0]
      : TRANSFORM_GATE_MODES.DEFAULT;
  }

  _readQueryContext() {
    const query = this._ctx.query;
    if (!isPlainObject(query)) {
      fail("query-config", "ctx.query {f218,f21C,f220} required");
    }
    for (const key of ["f218", "f21C", "f220"]) {
      if (!isFiniteNumber(query[key]) || query[key] < 0) {
        fail("query-config", `ctx.query.${key}: finite non-negative required (no default)`);
      }
    }
    return {
      /* Clamp kart halfWidth to 0.98 m as single source of truth. */
      collisionScaleX: Math.min(0.98, this._ctx.kart.geometry.halfWidth),
      collisionScaleY: this._ctx.kart.geometry.halfLength,
      f218: query.f218,
      f21C: query.f21C,
      f220: query.f220,
    };
  }

  _expected() {
    const expected = isPlainObject(this._ctx.expected) ? this._ctx.expected : {};
    return {
      abi: Number.isInteger(expected.abi)
        ? expected.abi
        : (Number.isInteger(this._ctx.expectedAbi) ? this._ctx.expectedAbi : 7),
      statusMin: Number.isInteger(expected.statusMin)
        ? expected.statusMin
        : (Number.isInteger(this._ctx.expectedStatusMin)
          ? this._ctx.expectedStatusMin : REKART_PHYS_BACKEND_MIN_STATUS),
      sha256: typeof expected.sha256 === "string"
        ? expected.sha256
        : (typeof this._ctx.wasmSha256 === "string" ? this._ctx.wasmSha256 : null),
      bytes: Number.isInteger(expected.bytes)
        ? expected.bytes
        : (Number.isInteger(this._ctx.expectedBytes) ? this._ctx.expectedBytes : null),
    };
  }

  async _loadWasm() {
    if (this._fail === "wasm404") {
      fail("injected-wasm404", "physicsFail=wasm404");
    }
    let source;
    try {
      if (this._ctx.wasmBytes !== undefined && this._ctx.wasmBytes !== null) {
        source = this._ctx.wasmBytes;
      } else if (typeof this._ctx.loadWasm === "function") {
        source = await this._ctx.loadWasm();
      } else {
        source = await this._ctx.wasm.loadBytes();
      }
    } catch (error) {
      throw new PhysicsBackendError(
        "wasm-load",
        `rekart_phys.wasm load failed: ${error && error.message || error}`,
      );
    }
    if (isPlainObject(source) && source.bytes !== undefined) source = source.bytes;
    return asBytes(source, "rekart_phys.wasm");
  }

  async _instantiate(bytes) {
    const custom = isPlainObject(this._ctx.wasm) && typeof this._ctx.wasm.instantiate === "function"
      ? this._ctx.wasm.instantiate
      : (typeof this._ctx.instantiate === "function" ? this._ctx.instantiate : null);
    const compiledModule = this._ctx.wasmModule ||
      (isPlainObject(this._ctx.wasm) ? this._ctx.wasm.module : null);
    try {
      const result = custom
        ? await custom(bytes)
        : (compiledModule instanceof WebAssembly.Module
          ? await WebAssembly.instantiate(compiledModule, {})
          : await WebAssembly.instantiate(bytes, {}));
      const instance = result && result.instance ? result.instance : result;
      if (!instance || typeof instance.exports !== "object") {
        fail("wasm-instantiate", "instantiate returned no instance.exports");
      }
      return instance.exports;
    } catch (error) {
      if (error instanceof PhysicsBackendError) throw error;
      throw new PhysicsBackendError(
        "wasm-instantiate",
        `rekart_phys.wasm instantiate failed: ${error && error.message || error}`,
      );
    }
  }

  _u32Export(name) {
    return toU32(this._ex[name]());
  }

  _f32Export(name) {
    return Number(this._ex[name]());
  }

  _checkExports() {
    const ex = this._ex;
    if (!ex || !ex.memory || typeof ex.memory.buffer !== "object") {
      fail("wasm-memory", "rekart_phys.wasm has no exported memory");
    }
    for (const name of REKART_PHYS_BACKEND_REQUIRED_EXPORTS) {
      if (typeof ex[name] !== "function") {
        fail("missing-export", `rekart_phys.wasm is missing export ${name}`);
      }
    }
  }

  _checkBoundary(expected) {
    const abi = this._fail === "wasmabi" ? 6 : this._u32Export("rekart_phys_abi_version");
    const status = this._fail === "status" ? 0 : this._u32Export("rekart_phys_core_status");
    this._health.abi = abi;
    this._health.status = status;
    if (abi !== expected.abi) {
      fail("abi-mismatch", `rekart_phys ABI ${abi}, expected ${expected.abi}`);
    }
    if (status < expected.statusMin) {
      fail(
        "status-too-old",
        `rekart_phys core status ${status}, expected >= ${expected.statusMin}`,
      );
    }
    if (this._u32Export("rekart_phys_input_schema_version") !== 1) {
      fail("input-schema", "rekart_phys input schema is not v1");
    }
    if (this._u32Export("rekart_phys_snapshot_schema_version") !== 1) {
      fail("snapshot-schema", "rekart_phys snapshot schema is not v1");
    }
    if (this._u32Export("rekart_phys_step_wire_bytes") !== REKART_PHYS_STEP_SNAPSHOT_V3_WIRE_BYTES) {
      fail(
        "rkst-wire-bytes",
        `RKST wire bytes ${this._u32Export("rekart_phys_step_wire_bytes")}, expected ${REKART_PHYS_STEP_SNAPSHOT_V3_WIRE_BYTES}`,
      );
    }
    if (this._u32Export("rekart_phys_step_query_words") !== REKART_PHYS_STEP_QUERY_WORDS) {
      fail("query-words", "step query transport is not 12 words");
    }
    if (this._u32Export("rekart_phys_step_query_diag_words") !== REKART_PHYS_STEP_QUERY_DIAG_WORDS) {
      fail("query-diag-words", "step query diag transport is not 21 words");
    }
    if (this._u32Export("rekart_phys_step_query_capacity") !== REKART_PHYS_STEP_QUERY_CONTACT_CAP) {
      fail(
        "query-capacity",
        `step query capacity ${this._u32Export("rekart_phys_step_query_capacity")}, expected ${REKART_PHYS_STEP_QUERY_CONTACT_CAP}`,
      );
    }
    if (this._u32Export("rekart_phys_step_contact_limit") !== REKART_PHYS_STEP_CONTACT_LIMIT) {
      fail("contact-limit", "step contact limit is not 15");
    }
    if (REKART_PHYS_STEP_SNAPSHOT_V3_FIELD_COUNT !== 145 ||
        REKART_PHYS_STEP_SNAPSHOT_V3_COMPONENT_COUNT !== 170) {
      fail("schema-drift", "rekart-phys-step.js RKST v3 table is not 145/170");
    }
  }

  _checkP3st() {
    if (this._fail === "encode") {
      fail("injected-encode", "physicsFail=encode");
    }
    const status = this._u32Export("rekart_phys_step_reset");
    if (status !== 0) fail("step-reset", `rekart_phys_step_reset status ${status}`);
    const encodeStatus = this._u32ExportEncode();
    if (encodeStatus !== 0) {
      fail("step-encode", `rekart_phys_step_encode status ${encodeStatus}`);
    }
    const wire = this._readWire();
    if (wire.length !== REKART_PHYS_STEP_SNAPSHOT_V3_WIRE_BYTES) {
      fail("rkst-length", `RKST wire ${wire.length} bytes`);
    }
    if (wire[0] !== 0x52 || wire[1] !== 0x4b || wire[2] !== 0x53 || wire[3] !== 0x54) {
      fail("rkst-magic", "RKST magic missing");
    }
    const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
    if (view.getUint16(4, true) !== 7) fail("rkst-abi", "RKST ABI is not 7");
    if (view.getUint16(6, true) !== 3) fail("rkst-version", "RKST schema is not v3");
    if (view.getUint32(8, true) !== REKART_PHYS_STEP_SNAPSHOT_V3_FIELD_COUNT) {
      fail("rkst-fields", "RKST field count mismatch");
    }
    if (view.getUint32(12, true) !== REKART_PHYS_STEP_SNAPSHOT_V3_COMPONENT_COUNT) {
      fail("rkst-components", "RKST component count mismatch");
    }
    if (view.getUint32(24, true) !==
        REKART_PHYS_STEP_SNAPSHOT_V3_COMPONENT_COUNT * 4) {
      fail("rkst-payload", "RKST payload size mismatch");
    }
    try {
      decodeStepSnapshot(wire, { allowPartial: true });
    } catch (error) {
      fail("rkst-decode", `RKST decode failed: ${error && error.message || error}`);
    }
    if (this._u32Export("rekart_phys_step_last_status") !== 0) {
      fail("step-last-status", "rekart_phys step last status is not OK after reset");
    }
    this._health.schemaVersion = 3;
    this._health.query.entryPresent = true;
  }

  _u32ExportEncode() {
    const ex = this._ex;
    return toU32(ex.rekart_phys_step_encode(
      toU32(ex.rekart_phys_step_snapshot_ptr()),
      toU32(ex.rekart_phys_step_wire_ptr()),
      toU32(ex.rekart_phys_step_wire_bytes()),
    ));
  }

  _readWire() {
    const ex = this._ex;
    const pointer = toU32(ex.rekart_phys_step_wire_ptr());
    const bytes = toU32(ex.rekart_phys_step_wire_bytes());
    return new Uint8Array(ex.memory.buffer, pointer, bytes).slice();
  }

  _initKart() {
    const kart = this._ctx.kart;
    const core = kart.core;
    const runtime = kart.runtime;
    const num = (value, path) => {
      if (!isFiniteNumber(value)) fail("kart-field", `kart.${path}: finite number required`);
      return value;
    };
    const optNum = (value, path) => value === undefined || value === null
      ? null : num(value, path);
    const isOracleKart = kart.paramStatus === "oracle";
    const isV2PartsKart = runtime.v2PartsApplied === true;
    const s7Num = (value, path, s7Offset) => {
      const v = num(value, path);
      return isOracleKart ? s7PacketFloat32(v, s7Offset) : v;
    };
    const s7V2Num = (value, path, s7Offset) => {
      const v = num(value, path);
      if (!isOracleKart) return v;
      return isV2PartsKart ? Math.fround(v) : s7PacketFloat32(v, s7Offset);
    };
    const kartId = typeof kart.id === "string" ? kart.id : null;
    const catalogTuple = kartId ? (KART_CATALOG_TUPLES[kartId.toLowerCase()] || null) : null;
    const hasExplicitGrade = Number.isInteger(kart.engineGrade);
    const engineGrade = hasExplicitGrade
      ? kart.engineGrade
      : (catalogTuple ? catalogTuple[1] : null);
    const itemId = Number.isInteger(kart.itemId)
      ? kart.itemId
      : (catalogTuple ? catalogTuple[4] : null);
    const engineSound = typeof runtime.engineSound === "string" ? runtime.engineSound : null;
    const instAccelGaugeLengthVal =
      optNum(runtime.instAccelGaugeLength, "runtime.instAccelGaugeLength") ?? 0;
    /* Dual Booster is restricted to itemId === 0 or engineGrade > 6
     * (X / V1 / XUN). For uncataloged oracle karts without explicit engineGrade,
     * derive from engineSound/Exceed; synthetic non-oracle fixtures keep eligibility. */
    const dualEligible = (catalogTuple || hasExplicitGrade)
      ? (itemId === 0 || (engineGrade !== null && engineGrade > 6))
      : (isOracleKart
        ? (engineSound === "X" || engineSound === "V1" || instAccelGaugeLengthVal > 0)
        : true);
    /* Vehicle-ID overrides: id 1097 forces manual (0),
     * ids 1096 and 1106 force auto (1),
     * otherwise player setting (default auto=1). */
    const dualAuto = itemId === 1097
      ? 0
      : ((itemId === 1096 || itemId === 1106)
        ? 1
        : (runtime.dualBoosterSetAutoOption !== undefined
          ? (runtime.dualBoosterSetAutoOption ? 1 : 0)
          : 1));
    const chargerEligible = runtime.chargerEligible !== undefined
      ? Boolean(runtime.chargerEligible)
      : (engineGrade === 9);
    const isTransformAutoCharge = (
      runtime.isTransformAutoCharge === undefined ||
      runtime.isTransformAutoCharge === null ||
      runtime.isTransformAutoCharge === true ||
      runtime.isTransformAutoCharge === 1
    );
    this._kart = {
      id: kartId,
      engineGrade,
      itemId,
      engineSound,
      dualEligible,
      dualAuto,
      chargerEligible,
      isTransformAutoCharge,
      mass: num(core.mass, "core.mass"),
      weight: num(core.mass, "core.mass") * 9.8,
      forward: num(core.forward, "core.forward"),
      backward: num(core.backward, "core.backward"),
      grip: num(core.grip, "core.grip"),
      slip: num(core.slip, "core.slip"),
      maxSteer: num(core.maxSteer, "core.maxSteer"),
      steerConstraint: s7V2Num(core.steerConstraint, "core.steerConstraint", 22.25),
      frontGrip: num(core.frontGrip, "core.frontGrip"),
      rearGrip: num(core.rearGrip, "core.rearGrip"),
      driftTrigger: num(core.driftTrigger, "core.driftTrigger"),
      driftTriggerTime: num(core.driftTriggerTime, "core.driftTriggerTime"),
      driftSlip: num(core.driftSlip, "core.driftSlip"),
      driftEscape: num(core.driftEscape, "core.driftEscape"),
      cornerDraw: s7Num(core.cornerDraw, "core.cornerDraw", 0.18),
      driftLean: num(core.driftLean, "core.driftLean"),
      steerLean: num(core.steerLean, "core.steerLean"),
      air: num(core.air, "core.air"),
      drag: s7Num(core.drag, "core.drag", 0.75),
      driftMaxGauge: num(runtime.driftMaxGauge, "runtime.driftMaxGauge"),
      driftBoostMul: num(runtime.driftBoostMul, "runtime.driftBoostMul"),
      driftBoostTickMs: optNum(runtime.driftBoostTickMs, "runtime.driftBoostTickMs"),
      draftMul: num(runtime.draftMul, "runtime.draftMul"),
      driftGaugeFactor: num(runtime.driftGaugeFactor, "runtime.driftGaugeFactor"),
      chargeBoostBySpeed: num(runtime.chargeBoostBySpeed, "runtime.chargeBoostBySpeed"),
      chargeBoostBySpeedAdded: num(
        runtime.chargeBoostBySpeedAdded,
        "runtime.chargeBoostBySpeedAdded",
      ),
      autoChargeLowSpeed: num(runtime.autoChargeLowSpeed, "runtime.autoChargeLowSpeed"),
      autoChargeLowSpeedKmh: optNum(runtime.autoChargeLowSpeedKmh, "runtime.autoChargeLowSpeedKmh"),
      draftTick: num(runtime.draftTick, "runtime.draftTick"),
      boostAccelFactor: s7Num(runtime.boostAccelFactor, "runtime.boostAccelFactor", -0.006),
      transAccelFactor: s7V2Num(runtime.transAccelFactor, "runtime.transAccelFactor", -0.0045),
      dualMul: num(runtime.dualMul, "runtime.dualMul"),
      motorcycleType: (runtime.motorcycleType === true || runtime.motorcycleType === 1) ? 1 : 0,
      /* BodyParam/@DriftGaugeReset (default true/1). */
      driftGaugeReset: (
        runtime.driftGaugeReset === undefined ||
        runtime.driftGaugeReset === null ||
        runtime.driftGaugeReset === true ||
        runtime.driftGaugeReset === 1
      ) ? 1 : ((runtime.driftGaugeReset === false || runtime.driftGaugeReset === 0)
        ? 0
        : fail("kart-field", "kart.runtime.driftGaugeReset: expected boolean or 0/1")),
      useTransformBooster: runtime.useTransformBooster === true,
      transformTimeMs: optNum(runtime.transformTimeMs, "runtime.transformTimeMs"),
      untransformTimeMs: optNum(runtime.untransformTimeMs, "runtime.untransformTimeMs"),
      dualTickMin: optNum(runtime.dualTickMin, "runtime.dualTickMin"),
      dualTickMax: optNum(runtime.dualTickMax, "runtime.dualTickMax"),
      dualTransLowSpeed: optNum(
        runtime.dualTransLowSpeed,
        "runtime.dualTransLowSpeed",
      ),
      dualTransLowSpeedKmh: optNum(
        runtime.dualTransLowSpeedKmh,
        "runtime.dualTransLowSpeedKmh",
      ),
      chargerSystemboosterUseCount:
        optNum(runtime.chargerSystemboosterUseCount, "runtime.chargerSystemboosterUseCount") ?? 0,
      chargerSystemUseTime:
        optNum(runtime.chargerSystemUseTime, "runtime.chargerSystemUseTime") ?? 0,
      instMul: num(runtime.instMul, "runtime.instMul"),
      instAccelGaugeLength: instAccelGaugeLengthVal,
      instAccelGaugeMinUsable:
        optNum(runtime.instAccelGaugeMinUsable, "runtime.instAccelGaugeMinUsable") ?? 0,
      instAccelGaugeMinVelBound:
        optNum(runtime.instAccelGaugeMinVelBound, "runtime.instAccelGaugeMinVelBound") ?? 0,
      instAccelGaugeMinVelLoss:
        optNum(runtime.instAccelGaugeMinVelLoss, "runtime.instAccelGaugeMinVelLoss") ?? 0,
      chargeInstAccelGaugeByGrip:
        optNum(runtime.chargeInstAccelGaugeByGrip, "runtime.chargeInstAccelGaugeByGrip") ?? 0,
      chargeInstAccelGaugeByBoost:
        optNum(runtime.chargeInstAccelGaugeByBoost, "runtime.chargeInstAccelGaugeByBoost") ?? 0,
      chargeInstAccelGaugeByWall:
        optNum(runtime.chargeInstAccelGaugeByWall, "runtime.chargeInstAccelGaugeByWall") ?? 0,
      chargeInstAccelGaugeByWallAdded:
        optNum(runtime.chargeInstAccelGaugeByWallAdded, "runtime.chargeInstAccelGaugeByWallAdded") ?? 0,
      chargeInstAccelGaugeByBoostAdded:
        optNum(runtime.chargeInstAccelGaugeByBoostAdded, "runtime.chargeInstAccelGaugeByBoostAdded") ?? 0,
      instAccelGaugeCooldownTime:
        optNum(runtime.instAccelGaugeCooldownTime, "runtime.instAccelGaugeCooldownTime") ?? 0,
      startBoosterTime: num(runtime.startBoosterTimeMs, "runtime.startBoosterTimeMs"),
      /* the server start factor. It is spec data, not a
       * force: the core only accepts the absolute force below. */
      startMul: optNum(runtime.startMul, "runtime.startMul"),
      normalBoosterTime: num(runtime.normalBoosterTimeMs, "runtime.normalBoosterTimeMs"),
      wallMaxVelLoss: num(runtime.wallCollGaugeMaxVelLoss, "runtime.wallCollGaugeMaxVelLoss"),
      wallMinVelLoss: num(runtime.wallCollGaugeMinVelLoss, "runtime.wallCollGaugeMinVelLoss"),
      wallMinVelBound: num(runtime.wallCollGaugeMinVelBound, "runtime.wallCollGaugeMinVelBound"),
      wallCooldown: num(runtime.wallCollGaugeCooldownTime, "runtime.wallCollGaugeCooldownTime"),
      /* DriftGaguePreservePercent spec field (default 0.0f). Absent stays
       * null so completeness fails closed instead of inventing 0/0.5. */
      gaugePreserve: runtime.gaugePreservePercent === undefined ||
        runtime.gaugePreservePercent === null
        ? null
        : num(runtime.gaugePreservePercent, "runtime.gaugePreservePercent"),
      /* grant durations from the dev `rekart_phys/data/boost-grant-times.json`
       * sidecar. Absent stays null; the backend never invents ms. */
      startBoosterTimeItem: optNum(
        runtime.startBoosterTimeItemMs, "runtime.startBoosterTimeItemMs"),
      itemBoosterTime: optNum(
        runtime.itemBoosterTimeMs, "runtime.itemBoosterTimeMs"),
      teamBoosterTime: optNum(
        runtime.teamBoosterTimeMs, "runtime.teamBoosterTimeMs"),
      animalBoosterTime: optNum(
        runtime.animalBoosterTimeMs, "runtime.animalBoosterTimeMs"),
    };
    if (this._kart.gaugePreserve !== null &&
        (this._kart.gaugePreserve < 0 || this._kart.gaugePreserve > 1)) {
      fail(
        "kart-field",
        "kart.runtime.gaugePreservePercent: expected 0..1",
      );
    }
    for (const [key, value] of [
      ["startBoosterTimeItemMs", this._kart.startBoosterTimeItem],
      ["itemBoosterTimeMs", this._kart.itemBoosterTime],
      ["teamBoosterTimeMs", this._kart.teamBoosterTime],
      ["animalBoosterTimeMs", this._kart.animalBoosterTime],
    ]) {
      if (value !== null && value < 0) {
        fail("kart-field", `kart.runtime.${key}: non-negative ms required`);
      }
    }
  }

  _initProviders() {
    const ctx = this._ctx;
    if (ctx.callerData !== undefined && ctx.callerData !== null) {
      this._staticCaller = flattenCallerData(ctx.callerData, "ctx.callerData");
    }
    const provider = ctx.callerDataProvider;
    if (provider === undefined || provider === null) {
      this._provider = { kind: "static", fn: null };
    } else if (typeof provider === "function") {
      this._provider = { kind: "function", fn: provider };
    } else if (provider === "shadow-legacy") {
      if (ctx.purpose !== "shadow") {
        fail(
          "caller-provider-selector-not-shadow",
          "callerDataProvider shadow-legacy is only valid with purpose:shadow",
        );
      }
      if (typeof ctx.legacySnapshotProvider !== "function") {
        fail(
          "caller-provider-legacy-missing",
          "shadow-legacy requires ctx.legacySnapshotProvider()",
        );
      }
      this._provider = {
        kind: "shadow-legacy",
        fn: () => {
          const snapshot = ctx.legacySnapshotProvider();
          if (!snapshot) return { ok: false, reason: "no-legacy-snapshot" };
          return { ok: true, data: legacySnapshotToCallerData(snapshot) };
        },
      };
    } else {
      fail(
        "caller-provider-invalid",
        "ctx.callerDataProvider must be a function or the shadow-legacy selector",
      );
    }
    if (ctx.extrasProvider !== undefined && ctx.extrasProvider !== null &&
        typeof ctx.extrasProvider !== "function") {
      fail("extras-provider-invalid", "ctx.extrasProvider must be a function");
    }
    this._extrasProvider = typeof ctx.extrasProvider === "function"
      ? ctx.extrasProvider : null;
    if (this._provider.kind === "static" && this._staticCaller.size === 0) {
      fail(
        "caller-data-missing",
        "product rekart_phys backend requires callerDataProvider or static ctx.callerData",
      );
    }
    this._resetPresentSet();
  }

  _resetPresentSet() {
    this._resetFramePresent();
  }

  /**
   * Recompute presence for the current frame: kart/static base only. The
   * provider result is added by `_applyCallerData`; a later provider frame that
   * omits a field must not inherit the previous frame's presence.
   */
  _resetFramePresent() {
    this._present = new Set(this._kartPresentFields || []);
    for (const key of this._staticCaller.keys()) this._present.add(key);
    this._gaugeFromCaller = false;
    this._refreshConfigHealth();
  }

  /**
   * the C producer runs only when the scene FLAG_GROUND is set and the
   * scene is ready. If the track was unloaded after `reset`, the flag
   * stays set but the C falls back to the caller values; the health must then
   * report the ground fields as required again instead of core-owned.
   */
  _groundProducerActive() {
    return this._groundScene !== null &&
      (this._groundScene.flags & REKART_PHYS_STEP_SCENE_FLAG_GROUND) !== 0 &&
      this._trackReady();
  }

  _groundProducerReason() {
    if (this._groundScene === null) {
      return REKART_PHYS_BACKEND_EFFECT_EVENT_REASONS.NOT_INITIALIZED;
    }
    if ((this._groundScene.flags & REKART_PHYS_STEP_SCENE_FLAG_GROUND) === 0) {
      return REKART_PHYS_BACKEND_EFFECT_EVENT_REASONS.GROUND_DISABLED;
    }
    if (!this._trackReady()) {
      return REKART_PHYS_BACKEND_EFFECT_EVENT_REASONS.TRACK_NOT_READY;
    }
    return null;
  }

  _surfaceEventCount() {
    const ex = this._ex;
    if (!ex || typeof ex.rekart_phys_track_surface_event_count !== "function") {
      return null;
    }
    try {
      return toU32(ex.rekart_phys_track_surface_event_count());
    } catch {
      return null;
    }
  }

  /**
   * diagnostic read of the sidecar payload producer
   * availability. This is not a payload parser: it reads the TSB2 header
   * count and the producer/partial exports only. The C step remains the
   * single producer and owns the event/force/timer path.
   *
   * `empty` reports the track-level data state (the TSB2 header count is 0)
   * even when the producer is not core-owned, mirroring `payloadCount`.
   * with the ground producer active, the exports present and count 0,
   * the C owns the empty answer (`sidecar-empty`, partial `NO_PAYLOAD`); a
   * count above 0 keeps the payload-producer path.
   */
  _effectEventProducerState() {
    const payloadCount = this._surfaceEventCount();
    const countKnown = payloadCount !== null;
    const emptyData = countKnown && payloadCount === 0;
    const groundReason = this._groundProducerReason();
    if (groundReason !== null) {
      return {
        available: false,
        empty: emptyData,
        producer: null,
        reason: groundReason,
        payloadCount: countKnown ? payloadCount : 0,
      };
    }
    if (!countKnown) {
      return {
        available: false,
        empty: false,
        producer: null,
        reason: REKART_PHYS_BACKEND_EFFECT_EVENT_REASONS.PRODUCER_EXPORT_MISSING,
        payloadCount: 0,
      };
    }
    const ex = this._ex;
    if (!ex ||
        typeof ex.rekart_phys_track_mesh_surface_event !== "function" ||
        typeof ex.rekart_phys_step_surface_payload_partial_flags !== "function") {
      return {
        available: false,
        empty: emptyData,
        producer: null,
        reason: REKART_PHYS_BACKEND_EFFECT_EVENT_REASONS.PRODUCER_EXPORT_MISSING,
        payloadCount,
      };
    }
    if (payloadCount === 0) {
      return {
        available: true,
        empty: true,
        producer: REKART_PHYS_BACKEND_EFFECT_EVENT_EMPTY.PRODUCER,
        reason: null,
        payloadCount: 0,
      };
    }
    return {
      available: true,
      empty: false,
      producer: REKART_PHYS_BACKEND_EFFECT_EVENT_PAYLOAD.PRODUCER,
      reason: null,
      payloadCount,
    };
  }

  /**
   * diagnostic/test read of the existing rail registration probe. This
   * is not a query: it reads `rekart_phys_rail_registration_state` and the
   * registration mesh/generation only. An older core without the optional
   * exports reports the state it can prove; `registered` requires the current
   * scene generation and a float32-exact mesh index.
   */
  _railRegistrationSnapshot() {
    const none = {
      state: "none",
      registered: false,
      stale: false,
      mesh: null,
      generation: null,
      blobLoaded: false,
      blobCurrent: false,
    };
    const ex = this._ex;
    if (!ex || typeof ex.rekart_phys_rail_registration_state !== "function") {
      return none;
    }
    let raw;
    try {
      raw = toU32(ex.rekart_phys_rail_registration_state());
    } catch {
      return none;
    }
    const mesh = typeof ex.rekart_phys_rail_registration_mesh_index === "function"
      ? toU32(ex.rekart_phys_rail_registration_mesh_index())
      : 0xFFFFFFFF;
    const generation = typeof ex.rekart_phys_rail_registration_generation === "function"
      ? toU32(ex.rekart_phys_rail_registration_generation())
      : 0;
    const blobLoaded = typeof ex.rekart_phys_rail_blob_loaded === "function"
      ? toU32(ex.rekart_phys_rail_blob_loaded()) === 1
      : raw !== REKART_PHYS_BACKEND_RAIL_REGISTRATION_STATES.NONE;
    const blobCurrent = typeof ex.rekart_phys_rail_blob_current === "function"
      ? toU32(ex.rekart_phys_rail_blob_current()) === 1
      : raw === REKART_PHYS_BACKEND_RAIL_REGISTRATION_STATES.REGISTERED;
    const state = raw === REKART_PHYS_BACKEND_RAIL_REGISTRATION_STATES.REGISTERED
      ? "registered"
      : (raw === REKART_PHYS_BACKEND_RAIL_REGISTRATION_STATES.STALE
        ? "stale" : "none");
    const registered = state === "registered" &&
      mesh !== 0xFFFFFFFF &&
      mesh <= REKART_PHYS_U32_WIRE_MAX;
    return {
      state,
      registered,
      stale: state === "stale",
      mesh: mesh === 0xFFFFFFFF ? null : mesh,
      generation: generation === 0 ? null : generation,
      blobLoaded,
      blobCurrent,
    };
  }

  /* read the existing rail graph probes. This is not a query and does
   * not infer a kart->rail association: it only reports whether the loaded v2
   * blob has the official `.1s` graph, the current element from the last
   * `rekart_phys_rail_update` substep, and the rail accel factor the graph gate path resolves for
   * that element (exact v6 mesh surface when mapped, else DEFAULT). */
  _railGraphSnapshot() {
    const none = {
      available: false,
      state: 0,
      source: "none",
      stale: false,
      elementCount: 0,
      currentElement: null,
      accelFactor: null,
      accelSource: null,
    };
    const ex = this._ex;
    if (!ex || typeof ex.rekart_phys_rail_graph_available !== "function") {
      return none;
    }
    let available = false;
    let state = 0;
    let stale = false;
    let elementCount = 0;
    let current = 0xFFFFFFFF;
    try {
      available = toU32(ex.rekart_phys_rail_graph_available()) === 1;
      if (typeof ex.rekart_phys_rail_graph_state === "function") {
        state = toU32(ex.rekart_phys_rail_graph_state());
      }
      if (typeof ex.rekart_phys_rail_blob_stale === "function") {
        stale = toU32(ex.rekart_phys_rail_blob_stale()) === 1;
      }
      if (typeof ex.rekart_phys_rail_element_count === "function") {
        elementCount = toU32(ex.rekart_phys_rail_element_count());
      }
      if (typeof ex.rekart_phys_rail_current_element === "function") {
        current = toU32(ex.rekart_phys_rail_current_element());
      }
    } catch {
      return none;
    }
    let accelFactor = null;
    let accelSource = null;
    if (available && current !== 0xFFFFFFFF &&
        typeof ex.rekart_phys_rail_element_accel_factor === "function" &&
        typeof ex.rekart_phys_rail_element_accel_source === "function") {
      try {
        const factor = ex.rekart_phys_rail_element_accel_factor(current);
        if (Number.isFinite(factor)) accelFactor = factor;
        accelSource = toU32(ex.rekart_phys_rail_element_accel_source(current));
      } catch {
        accelFactor = null;
        accelSource = null;
      }
    }
    const source = REKART_PHYS_BACKEND_RAIL_GRAPH_STATE_NAMES[state] || "none";
    return {
      available,
      state,
      source,
      stale,
      elementCount,
      currentElement: current === 0xFFFFFFFF ? null : current,
      accelFactor,
      accelSource,
    };
  }

  /* The sidecar's rail-surface id is the single authored association; the
   * clamp pair itself comes from REKART_PHYS_RAIL_SURFACES. A missing
   * export or an unknown id uses the rail surface normal default. */
  _readRailSurfaceId(meshIndex) {
    const ex = this._ex;
    if (!ex || typeof ex.rekart_phys_track_mesh_rail_surface_id !== "function") {
      return 0;
    }
    try {
      return toU32(ex.rekart_phys_track_mesh_rail_surface_id(meshIndex));
    } catch {
      return 0;
    }
  }

  /**
   * scene rail inputs. The dev backend never infers a kart->rail
   * association: it uses the current dev registration state (auto or
   * explicit) only. When REGISTERED for the current scene generation, the
   * scene carries FLAG_RAIL + the registered mesh + the rail surface min/max pair
   * so the C row-31 producer and the state 2/3 clamp read one coherent rail
   * input.
   */
  _railSceneInputs() {
    const snap = this._railRegistrationSnapshot();
    const inactive = () => ({
      active: false,
      mesh: null,
      minSpeed: null,
      maxSpeed: null,
      surface: null,
      surfaceId: null,
    });
    if (!snap.registered) {
      return inactive();
    }
    if (this._track === null || this._track.railBlobBytes === null) {
      return inactive();
    }
    if (!this._trackReady()) return inactive();
    const mesh = snap.mesh;
    if (mesh === null || mesh > REKART_PHYS_U32_WIRE_MAX) {
      return inactive();
    }
    const surfaceId = this._readRailSurfaceId(mesh);
    const surfaceName = REKART_PHYS_BACKEND_RAIL_SURFACE_ID_NAMES[surfaceId] ||
      REKART_PHYS_RAIL_DEFAULT_SURFACE;
    const surface = railBounds(surfaceName);
    return {
      active: true,
      mesh,
      minSpeed: surface.min,
      maxSpeed: surface.max,
      surface: surfaceName,
      surfaceId,
    };
  }

  /**
   * the drift attach is never core-owned by a product registration.
   * Native state 1 comes only from the rail `"in:next"` event and the
   * rail-manager current entry; there is no product source for either, so the
   * backend never auto-registers a rail and the product path stays in state 0.
   * The dev `registerRail` fixture only feeds the C state-1 -> 2 drill.
   */
  _devRailRegistrationEnabled() {
    return this._ctx.devRail === true;
  }

  /** dev-only auto registration (`ctx.devRail === true`). */
  registerRail(meshIndex) {
    return this._registerRail(meshIndex, "explicit");
  }

  /**
   * The single registration writer. `source` is diagnostic only: "auto" for
   * the dev proxy, "explicit" for the caller fixture. Both use the same
   * `rekart_phys_rail_register` export and validation; there is no second
   * registration path.
   */
  _registerRail(meshIndex, source) {
    if (this._disposed) fail("disposed", "backend disposed");
    const ex = this._ex;
    if (!ex) fail("not-initialized", "backend has no wasm instance");
    if (typeof ex.rekart_phys_rail_register !== "function") {
      fail("rail-register", "rekart_phys.wasm is missing export rekart_phys_rail_register");
    }
    if (!Number.isInteger(meshIndex) ||
        meshIndex < 0 ||
        meshIndex > REKART_PHYS_U32_WIRE_MAX) {
      fail(
        "rail-mesh-index",
        `rail mesh index ${meshIndex} outside 0..${REKART_PHYS_U32_WIRE_MAX}`,
      );
    }
    if (typeof ex.rekart_phys_rail_blob_loaded === "function" &&
        toU32(ex.rekart_phys_rail_blob_loaded()) !== 1) {
      fail("rail-not-loaded", "registerRail requires a loaded rail blob");
    }
    const status = toU32(ex.rekart_phys_rail_register(meshIndex));
    if (status !== 0) {
      fail("rail-register", `rekart_phys_rail_register status ${status}`);
    }
    this._railRegistrationSource = source;
    return {
      ok: true,
      meshIndex,
      registration: this._railRegistrationSnapshot().state,
      source,
    };
  }

  /**
   * dev-only automatic registration. This never queries the rail and
   * never infers a kart->rail association from the kart pose: it scans the
   * loaded rail blob for gate entries whose sidecar record carries an authored
   * rail-surface id and registers the lowest mesh index. The association is
   * a dev proxy (partial `DEV_REGISTRATION`), not a runtime rail registration
   * writer. A missing blob/sidecar/no-gate/stale/export path returns a typed
   * reason and leaves the product path without a dev registration (fail
   * closed: no state-1 entry source, no attach).
   */
  _autoRegisterRail() {
    const reason = REKART_PHYS_BACKEND_AUTO_RAIL_REGISTRATION.REASON;
    const state = {
      attempted: false,
      registered: false,
      mesh: null,
      reason: reason.NOT_INITIALIZED,
      multiRail: false,
    };
    const ex = this._ex;
    if (!ex) return state;
    if (this._track === null) {
      state.reason = reason.TRACK_ABSENT;
      return state;
    }
    if (this._track.railBlobBytes === null || this._track.railLoaded !== true) {
      state.reason = reason.RAIL_NOT_LOADED;
      return state;
    }
    if (typeof ex.rekart_phys_track_sidecar_loaded === "function" &&
        toU32(ex.rekart_phys_track_sidecar_loaded()) !== 1) {
      state.reason = reason.SIDECAR_NOT_LOADED;
      return state;
    }
    if (!this._trackReady()) {
      state.reason = reason.TRACK_NOT_READY;
      return state;
    }
    if (typeof ex.rekart_phys_track_mesh_count !== "function") {
      state.reason = reason.MESH_COUNT_EXPORT_MISSING;
      return state;
    }
    if (typeof ex.rekart_phys_rail_classify !== "function") {
      state.reason = reason.CLASSIFY_EXPORT_MISSING;
      return state;
    }
    if (typeof ex.rekart_phys_track_mesh_rail_surface_id !== "function") {
      state.reason = reason.SURFACE_EXPORT_MISSING;
      return state;
    }
    if (typeof ex.rekart_phys_rail_register !== "function") {
      state.reason = reason.REGISTER_EXPORT_MISSING;
      return state;
    }
    state.attempted = true;
    const meshCount = Math.min(toU32(ex.rekart_phys_track_mesh_count()),
      REKART_PHYS_U32_WIRE_MAX + 1);
    const candidates = [];
    for (let mesh = 0; mesh < meshCount; mesh++) {
      if (toU32(ex.rekart_phys_rail_classify(mesh)) !== 1) continue;
      if (this._readRailSurfaceId(mesh) === 0) continue;
      candidates.push(mesh);
    }
    if (candidates.length === 0) {
      state.reason = reason.NO_GATE_RAIL_SURFACE;
      return state;
    }
    const mesh = candidates[0];
    state.multiRail = candidates.length > 1;
    try {
      this._registerRail(mesh, "auto");
      state.registered = true;
      state.mesh = mesh;
      state.reason = state.multiRail
        ? REKART_PHYS_BACKEND_AUTO_RAIL_REGISTRATION.SOURCE_MULTI
        : REKART_PHYS_BACKEND_AUTO_RAIL_REGISTRATION.SOURCE;
      return state;
    } catch (error) {
      state.reason = reason.REGISTER_FAILED;
      state.error = error instanceof PhysicsBackendError
        ? error.code : "register-failed";
      return state;
    }
  }

  _autoRegistrationHealth() {
    if (this._autoRailRegistration === null) {
      return {
        attempted: false,
        registered: false,
        mesh: null,
        reason: REKART_PHYS_BACKEND_AUTO_RAIL_REGISTRATION.REASON.NOT_INITIALIZED,
        multiRail: false,
        partial: null,
      };
    }
    return {
      ...this._autoRailRegistration,
      partial: this._autoRailRegistration.registered
        ? REKART_PHYS_BACKEND_AUTO_RAIL_REGISTRATION.PARTIAL : null,
    };
  }

  _railHealth() {
    const snap = this._railRegistrationSnapshot();
    const graph = this._railGraphSnapshot();
    const rail = this._railScene;
    const groundActive = this._groundProducerActive();
    const graphAccelSource = graph.accelSource === null
      ? null
      : (REKART_PHYS_BACKEND_RAIL_ACCEL_SOURCE_NAMES[graph.accelSource] || null);
    const graphSurfaceBinding = graph.available && graph.state !== 3
      ? rekartPhysRailGraphSurfaceBinding(
        this._track === null ? null : this._track.railGraph,
        graph.currentElement,
      )
      : null;
    return {
      registration: snap.state,
      registered: snap.registered,
      mesh: snap.mesh,
      generation: snap.generation,
      blobLoaded: snap.blobLoaded,
      blobCurrent: snap.blobCurrent,
      registrationSource: this._railRegistrationSource,
      autoRegistration: this._autoRegistrationHealth(),
      source: graph.available
        ? (graph.state === 3 ? "proxy-manual" : "official")
        : (this._track && this._track.railGraphInvalid ? "graph-invalid" : "none"),
      graphAvailable: graph.available,
      graphState: graph.state,
      graphInvalid: Boolean(this._track && this._track.railGraphInvalid),
      graphStale: graph.stale,
      graphElementCount: graph.elementCount,
      graphCurrentElement: graph.currentElement,
      /* Rail-accel provenance the graph gate path resolves for the
       * current element. `default` is the documented partial when the
       * element has no authored rail surface; `surface`
       * means the inferred element -> v6 mesh binding resolved a surface. */
      graphAccelFactor: graph.available ? graph.accelFactor : null,
      graphAccelSource: graph.available ? graphAccelSource : null,
      /* `surfaceBinding` is inferred sidecar metadata; `graphPartial`
       * keeps `inferred-surface-binding` visible for a SURFACE element. */
      graphSurfaceBinding,
      graphPartial: rekartPhysRailGraphPartial(graph, graphAccelSource),
      sceneFlag: rail !== null,
      sceneMesh: rail !== null ? rail.mesh : null,
      sceneMinSpeed: rail !== null ? rail.minSpeed : null,
      sceneMaxSpeed: rail !== null ? rail.maxSpeed : null,
      surface: rail !== null ? rail.surface : null,
      surfaceId: rail !== null ? rail.surfaceId : null,
      groundActive,
      /* the official graph is a core-owned state-1 source. Without a
         graph the product remains official-state1-only fail closed. */
      coreOwned: graph.available,
      policy: REKART_PHYS_BACKEND_DRIFT_ATTACH_POLICY,
      state1Source: graph.available
        ? (graph.state === 3
          ? REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE_GRAPH_PROXY
          : REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE_GRAPH)
        : REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE,
      fallbackReason: null,
      partial: { ...REKART_PHYS_BACKEND_DRIFT_ATTACH_PARTIAL_REASONS },
    };
  }


  _refreshConfigHealth() {
    const groundActive = this._groundProducerActive();
    const effectEvent = this._effectEventProducerState();
    const effectEventCoreOwned = groundActive && effectEvent.available;
    const required = rekartPhysRequiredCallerFields(
      groundActive,
      effectEventCoreOwned,
    );
    const missing = required.filter(
      (field) => !this._present.has(field),
    );
    const partial = new Set(REKART_PHYS_BACKEND_PARTIAL_CALLER_FIELDS.filter(
      (field) => this._present.has(field),
    ));
    if (groundActive) {
      /* The producer is a faithful partial; keep the metadata explicit even
       * when the caller no longer supplies these fields. */
      for (const field of REKART_PHYS_BACKEND_GROUND_CALLER_FIELDS) partial.add(field);
    }
    if (effectEventCoreOwned) {
      for (const field of REKART_PHYS_BACKEND_EFFECT_EVENT_CALLER_FIELDS) {
        partial.add(field);
      }
    }
    const coreOwned = [...REKART_PHYS_BACKEND_CORE_OWNED_CALLER_FIELDS];
    if (groundActive) coreOwned.push(...REKART_PHYS_BACKEND_GROUND_CALLER_FIELDS);
    if (effectEventCoreOwned) {
      coreOwned.push(...REKART_PHYS_BACKEND_EFFECT_EVENT_CALLER_FIELDS);
    }
    let gaugePreserveSource = "missing";
    if (this._present.has("GAUGE_PRESERVE_FRACTION")) {
      gaugePreserveSource =
        this._gaugeFromCaller ||
        this._staticCaller.has("GAUGE_PRESERVE_FRACTION")
          ? "caller"
          : (this._kart && this._kart.gaugePreserve !== null
            ? "runtime"
            : "caller");
    }
    const grantTimeValues = this._kart === null ? []
      : [this._kart.startBoosterTimeItem, this._kart.itemBoosterTime,
        this._kart.teamBoosterTime, this._kart.animalBoosterTime];
    const grantTimeCount = grantTimeValues.filter((value) => value !== null).length;
    const grantTimesSource = grantTimeCount === grantTimeValues.length
      ? "runtime"
      : (grantTimeCount === 0 ? "missing" : "partial");
    const railGraph = this._railGraphSnapshot();
    const railGraphAccelSourceName = railGraph.accelSource === null
      ? null
      : (REKART_PHYS_BACKEND_RAIL_ACCEL_SOURCE_NAMES[railGraph.accelSource] || null);
    const railGraphSurfaceBinding = railGraph.available && railGraph.state !== 3
      ? rekartPhysRailGraphSurfaceBinding(
        this._track === null ? null : this._track.railGraph,
        railGraph.currentElement,
      )
      : null;
    this._health.config = {
      fieldsMapped: this._present.size,
      missing,
      callerDataComplete: missing.length === 0,
      provider: this._provider ? this._provider.kind : "none",
      coreOwnedFields: coreOwned,
      partialFields: [...partial],
      groundFields: groundActive ? [...REKART_PHYS_BACKEND_GROUND_CALLER_FIELDS] : [],
      groundPartial: groundActive ? { ...REKART_PHYS_BACKEND_GROUND_PARTIAL_REASONS } : {},
      driftAttach: {
        /* the official `.1s` graph is the core-owned state-1 source.
           Without a graph the product stays in state 0 and never attaches; the
           backend never reports a dev registration as official. */
        coreOwned: railGraph.available,
        policy: REKART_PHYS_BACKEND_DRIFT_ATTACH_POLICY,
        state1Source: railGraph.available
          ? (railGraph.state === 3
            ? REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE_GRAPH_PROXY
            : REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE_GRAPH)
          : REKART_PHYS_BACKEND_RAIL_STATE1_SOURCE,
        partial: true,
        partialReasons: { ...REKART_PHYS_BACKEND_DRIFT_ATTACH_PARTIAL_REASONS },
        graphSurfaceBinding: railGraphSurfaceBinding,
        graphPartial: rekartPhysRailGraphPartial(railGraph, railGraphAccelSourceName),
        fallbackReason: null,
        registration: this._railRegistrationSnapshot().state,
        registrationSource: this._railRegistrationSource,
        devRegistration: this._railRegistrationSource !== null,
      },
      effectEvent: {
        coreOwned: effectEventCoreOwned,
        available: effectEventCoreOwned,
        empty: effectEvent.empty === true,
        partial: true,
        producer: effectEventCoreOwned ? effectEvent.producer : null,
        payloadCount: effectEvent.payloadCount,
        callerOverrideAllowed: true,
        partialReasons: effectEventCoreOwned
          ? (effectEvent.empty
            ? { ...REKART_PHYS_BACKEND_EFFECT_EVENT_EMPTY_PARTIAL_REASONS }
            : { ...REKART_PHYS_BACKEND_EFFECT_EVENT_PARTIAL_REASONS })
          : {},
        fallbackReason: effectEventCoreOwned ? null : effectEvent.reason,
      },
      gaugePreserveSource,
      grantTimesSource,
    };
  }

  _trackReady() {
    if (!this._ex || this._track === null) return false;
    try {
      return toU32(this._ex.rekart_phys_track_query_ready()) === 1;
    } catch {
      return false;
    }
  }

  /**
   * diagnostic only: read the separate 50-word `RKDG` ground producer
   * transport. It is not part of RKST and not part of the 340-float IO. An
   * older core without the export returns null (the backend still works).
   */
  _readGroundDiag() {
    const ex = this._ex;
    if (!ex ||
        typeof ex.rekart_phys_step_ground_diag_ptr !== "function" ||
        typeof ex.rekart_phys_step_ground_diag_words !== "function") {
      return null;
    }
    const words = toU32(ex.rekart_phys_step_ground_diag_words());
    if (words !== REKART_PHYS_STEP_GROUND_DIAG_WORDS) return null;
    const pointer = toU32(ex.rekart_phys_step_ground_diag_ptr());
    const u32 = new Uint32Array(ex.memory.buffer, pointer, words);
    const f32 = new Float32Array(ex.memory.buffer, pointer, words);
    const u = (name) => u32[stepGroundDiagIoIndex(name)];
    const f = (name) => f32[stepGroundDiagIoIndex(name)];
    return {
      magic: u("DIAG_MAGIC"),
      enabled: u("DIAG_ENABLED"),
      substeps: u("DIAG_SUBSTEPS"),
      queries: u("DIAG_QUERIES"),
      produced: u("DIAG_PRODUCED"),
      fallback: u("DIAG_FALLBACK"),
      fallbackReason: u("DIAG_FALLBACK_REASON"),
      ran: u("DIAG_RAN"),
      status: u("DIAG_STATUS"),
      scaleSource: u("DIAG_SCALE_SOURCE"),
      groundedAny: u("DIAG_GROUNDED_ANY"),
      hitCount: u("DIAG_HIT_COUNT"),
      softPrimary: u("DIAG_SOFT_PRIMARY"),
      softRear: u("DIAG_SOFT_REAR"),
      rearContact: u("DIAG_REAR_CONTACT"),
      partialFlags: u("DIAG_PARTIAL_FLAGS"),
      suspensionCount: u("DIAG_SUSPENSION_COUNT"),
      suspensionRan: u("DIAG_SUSPENSION_RAN"),
      suspensionHitCount: u("DIAG_SUSPENSION_HIT_COUNT"),
      itemObstaclePresent: u("DIAG_ITEM_OBSTACLE_PRESENT"),
      secondQueryRan: u("DIAG_SECOND_QUERY_RAN"),
      secondQueryHitCount: u("DIAG_SECOND_QUERY_HIT_COUNT"),
      contactAxis: [
        f("DIAG_CONTACT_AXIS_0"),
        f("DIAG_CONTACT_AXIS_1"),
        f("DIAG_CONTACT_AXIS_2"),
      ],
      suspensionContactAxis: [
        f("DIAG_SUSPENSION_CONTACT_AXIS_0"),
        f("DIAG_SUSPENSION_CONTACT_AXIS_1"),
        f("DIAG_SUSPENSION_CONTACT_AXIS_2"),
      ],
      suspensionGravity: [
        f("DIAG_SUSPENSION_GRAVITY_0"),
        f("DIAG_SUSPENSION_GRAVITY_1"),
        f("DIAG_SUSPENSION_GRAVITY_2"),
      ],
      wheelGrounded: [
        u("DIAG_WHEEL_GROUNDED_0"),
        u("DIAG_WHEEL_GROUNDED_1"),
        u("DIAG_WHEEL_GROUNDED_2"),
        u("DIAG_WHEEL_GROUNDED_3"),
      ],
      wheelSurfaceCode: [
        u("DIAG_WHEEL_SURFACE_CODE_0"),
        u("DIAG_WHEEL_SURFACE_CODE_1"),
        u("DIAG_WHEEL_SURFACE_CODE_2"),
        u("DIAG_WHEEL_SURFACE_CODE_3"),
      ],
    };
  }

  _groundHealth() {
    const scene = this._groundScene;
    const ready = this._trackReady();
    const sceneFlag = scene !== null &&
      (scene.flags & REKART_PHYS_STEP_SCENE_FLAG_GROUND) !== 0;
    const active = sceneFlag && ready;
    /* Reuse the builder's written-state reason (single source for the
     * disabled/track-absent/track-not-ready strings); only the runtime
     * ready-transition needs an override. The scene flag stays clear until
     * the next reset, so the caller values remain in effect. */
    let fallbackReason = scene === null ? "not-initialized" : scene.fallbackReason;
    if (scene !== null && scene.fallbackReason === null && !ready) {
      fallbackReason = "track-not-ready";
    }
    return {
      enabled: this._groundConfig ? this._groundConfig.enabled : null,
      active,
      ready,
      sceneFlag,
      /* the typed scene flags are shared with the rail latch. This
       * section reports only the ground-owned flags (BOUNDS|GROUND); the full
       * typed flags are available through `groundScene` and `health.rail`. */
      flags: scene
        ? scene.flags & (REKART_PHYS_BACKEND_GROUND_SCENE_FLAGS.BOUNDS |
          REKART_PHYS_BACKEND_GROUND_SCENE_FLAGS.GROUND)
        : null,
      fallbackReason,
      scaleSource: active ? scene.scaleSource : "none",
      collisionScaleX: scene ? scene.collisionScaleX : null,
      collisionScaleY: scene ? scene.collisionScaleY : null,
      wheelOffsetScale: scene ? scene.wheelOffsetScale : null,
      wheelOffsetScaleSource: scene ? scene.wheelOffsetScaleSource : null,
      hwHit: scene ? scene.hwHit : null,
      hwHitSource: scene ? scene.hwHitSource : null,
      itemObstacleCount: scene ? scene.itemObstacleCount : null,
      itemObstacleSource: scene ? scene.itemObstacleSource : null,
      partial: active ? { ...REKART_PHYS_BACKEND_GROUND_PARTIAL_REASONS } : {},
      producedFields: active ? [...REKART_PHYS_BACKEND_GROUND_CALLER_FIELDS] : [],
      diag: this._readGroundDiag(),
    };
  }

  /**
   * Diagnostic/test-only read of the typed `rekart_phys_step_scene` (17 words:
   * magic/flags/rail/reserved + the 13 transport fields). The flat scene
   * block is 16 floats; the typed struct adds magic/reserved. The C has no
   * scene_words export, so this layout is anchored by the suite's magic/flags/
   * bounds assertions and is not part of the product wire. Used by the
   * suite to assert the flag/scene contract without copying the layout into
   * the test.
   */
  groundScene() {
    if (!this._ex) return null;
    const pointer = toU32(this._ex.rekart_phys_step_scene_ptr());
    const u32 = new Uint32Array(this._ex.memory.buffer, pointer, 17);
    const f32 = new Float32Array(this._ex.memory.buffer, pointer, 17);
    return {
      magic: u32[0],
      flags: u32[1],
      railMeshIndex: u32[2],
      reserved: u32[3],
      boundsMin: [f32[4], f32[5], f32[6]],
      boundsMax: [f32[7], f32[8], f32[9]],
      railMinSpeed: f32[10],
      railMaxSpeed: f32[11],
      groundCollisionScaleX: f32[12],
      groundCollisionScaleY: f32[13],
      groundWheelOffsetScale: f32[14],
      groundHwHit: u32[15],
      groundItemObstacleCount: u32[16],
    };
  }

  /* ---------------------------- track / reset -------------------------- */

  async loadTrack(trackContext) {
    if (this._disposed) fail("disposed", "backend disposed");
    if (!this._ex) fail("not-initialized", "backend has no wasm instance");
    if (this._fail === "track") fail("injected-track", "physicsFail=track");
    /* X-119-D3-I: a new scene load invalidates any previous course-record
     * slots/bridge binding (optional exports fail closed, never throw). */
    this._courseRecordBridgeCleanup("loadTrack");
    const track = normalizeTrackContext(trackContext);
    const ex = this._ex;
    /* a new scene load clears the previous dev auto registration and
     * its writer source; the automatic registration is attempted only after
     * the new rail blob/sidecar are loaded and the scene is query-ready. */
    this._autoRailRegistration = null;
    this._railRegistrationSource = null;
    try {
      toU32(ex.rekart_phys_rail_reset());
      ex.rekart_phys_track_unload();

      let pointer = toU32(ex.rekart_phys_track_ktkz_staging_ptr());
      let capacity = toU32(ex.rekart_phys_track_ktkz_staging_capacity());
      if (track.ktkzBytes.length > capacity) {
        fail("track-ktkz-size", `KTKZ ${track.ktkzBytes.length} > staging ${capacity}`);
      }
      new Uint8Array(ex.memory.buffer, pointer, track.ktkzBytes.length)
        .set(track.ktkzBytes);
      const loadStatus = toU32(
        ex.rekart_phys_track_load_ktkz(pointer, track.ktkzBytes.length),
      );
      if (loadStatus !== 0) {
        fail("track-ktkz", `rekart_phys_track_load_ktkz status ${loadStatus}`);
      }

      pointer = toU32(ex.rekart_phys_track_sidecar_staging_ptr());
      capacity = toU32(ex.rekart_phys_track_sidecar_staging_capacity());
      if (track.sidecarBytes.length > capacity) {
        fail("track-sidecar-size", `sidecar ${track.sidecarBytes.length} > staging ${capacity}`);
      }
      new Uint8Array(ex.memory.buffer, pointer, track.sidecarBytes.length)
        .set(track.sidecarBytes);
      const sidecarStatus = toU32(
        ex.rekart_phys_track_attach_sidecar(pointer, track.sidecarBytes.length),
      );
      if (sidecarStatus !== 0) {
        fail("track-sidecar", `rekart_phys_track_attach_sidecar status ${sidecarStatus}`);
      }

      let railLoaded = false;
      if (track.railBlobBytes !== null) {
        pointer = toU32(ex.rekart_phys_rail_staging_ptr());
        capacity = toU32(ex.rekart_phys_rail_staging_capacity());
        if (track.railBlobBytes.length > capacity) {
          fail("track-rail-size", `rail blob ${track.railBlobBytes.length} > staging ${capacity}`);
        }
        new Uint8Array(ex.memory.buffer, pointer, track.railBlobBytes.length)
          .set(track.railBlobBytes);
        const railStatus = toU32(
          ex.rekart_phys_rail_load_blob(pointer, track.railBlobBytes.length),
        );
        if (railStatus !== 0) {
          fail("track-rail", `rekart_phys_rail_load_blob status ${railStatus}`);
        }
        railLoaded = toU32(ex.rekart_phys_rail_blob_loaded()) === 1;
      }

      const generation = toU32(ex.rekart_phys_track_scene_generation());
      const queryReady = toU32(ex.rekart_phys_track_query_ready()) === 1;
      if (!queryReady) fail("track-query", "rekart_phys_track_query_ready() != 1");
      this._track = { ...track, sceneGeneration: generation, railLoaded };
      /* A track change selects the track-class rail-attach distance. */
      this._applyDriftAttachDistance(this._track.id);
      this._sceneGeneration = generation;
      /* A new scene invalidates the previous ground/rail scene until reset. */
      this._groundScene = null;
      this._railScene = null;
      /* dev-only auto registration (`ctx.devRail === true`). The
       * product never registers a rail, so the product path has no state-1
       * source and the drift state stays 0. */
      this._autoRailRegistration = this._devRailRegistrationEnabled()
        ? this._autoRegisterRail() : null;
      const registration = toU32(ex.rekart_phys_rail_registration_state());
      this._health.track = {
        loaded: true,
        sidecar: toU32(ex.rekart_phys_track_sidecar_loaded()) === 1,
        generation,
        railBlob: railLoaded,
        railRegistration: registration === 0
          ? "none" : (registration === 1 ? "registered" : "stale"),
      };
      /* A new scene generation invalidates the previous frame/query; the
       * caller must reset before stepping again. */
      this._lastStep = null;
      this._lastLegacy = null;
      this._lastV1 = null;
      this._lastPhysicsDev = null;
      this._lastWire = null;
      this._invalidateFastCache();
      this._refreshTrackFastMeta();
      this._health.query.enabled = false;
      return;
    } catch (error) {
      this._health.track.loaded = false;
      this._groundScene = null;
      this._railScene = null;
      this._autoRailRegistration = null;
      this._railRegistrationSource = null;
      throw error instanceof PhysicsBackendError
        ? error
        : new PhysicsBackendError(
          "track-load",
          `track load failed: ${error && error.message || error}`,
        );
    }
  }

  reset(options) {
    const ex = this._ex;
    if (!ex) fail("not-initialized", "backend has no wasm instance");
    if (this._disposed) fail("disposed", "backend disposed");
    if (options !== undefined && options !== null && !isPlainObject(options)) {
      fail("reset-options", "reset(options): plain object required");
    }
    const started = nowMs();
    let bridgeBound = false;
    try {
      /* X-030: replay/review supply the exact recorded start pose instead of
       * the shared track-start table. Omitting the option keeps the original
       * table/provider path unchanged. */
      const customPose = options && options.startPose !== undefined &&
        options.startPose !== null;
      const trackStartPose = !customPose && this._track && this._track.startPose
        ? this._track.startPose
        : (!customPose && this._ctx.track ? this._ctx.track.startPose : null);
      const immediateRelease = Boolean(options && options.immediateRelease === true);
      const standingGoTemplate = Boolean(options && options.standingGoTemplate === true);
      if (immediateRelease && standingGoTemplate) {
        fail("reset-options", "reset(options): immediateRelease and standingGoTemplate are mutually exclusive");
      }
      const rawPreGoSettleMs =
        options && options.preGoSettleMs !== undefined && options.preGoSettleMs !== null
          ? options.preGoSettleMs
          : null;
      if (rawPreGoSettleMs !== null) {
        if (!standingGoTemplate) {
          fail("reset-options", "reset(options): preGoSettleMs requires standingGoTemplate: true");
        }
        if (
          typeof rawPreGoSettleMs !== "number" ||
          !Number.isInteger(rawPreGoSettleMs) ||
          rawPreGoSettleMs < MIN_PRE_GO_SETTLE_MS ||
          rawPreGoSettleMs > MAX_PRE_GO_SETTLE_MS
        ) {
          fail(
            "reset-options",
            `reset(options): preGoSettleMs must be an integer in [${MIN_PRE_GO_SETTLE_MS}, ${MAX_PRE_GO_SETTLE_MS}]`,
          );
        }
      }
      const preGoSettleMs = rawPreGoSettleMs !== null ? rawPreGoSettleMs : DEFAULT_PRE_GO_SETTLE_MS;
      const skipStartSnap = Boolean(options && options.skipStartSnap === true);
      const normCustom = customPose ? normalizeStartPose(options.startPose) : null;
      this._startPose = customPose
        ? (skipStartSnap
          ? normCustom
          : this._snapStartPoseToTrack(normCustom, options.startPose))
        : (skipStartSnap
          ? this._resolveStartPose()
          : this._snapStartPoseToTrack(this._resolveStartPose(), trackStartPose));
      /* X-119-D3-I: clear old record slots and unbind the C bridge before any
       * state write.  Optional exports / failures record a diagnostic and
       * never throw, so the existing reset path is unchanged on older cores. */
      const bridgeCleanup = this._courseRecordBridgeCleanup("reset");
      /* Reset rail graph runtime state (current element / lap counter / contact)
       * alongside step reset so countdown settling or a prior run cannot leave
       * the course cursor on finishElementId across reset. Preserve any
       * active explicit/dev rail registration. */
      if (this._track && this._track.railBlobBytes !== null && this._track.railLoaded) {
        const hadRegistration =
          typeof ex.rekart_phys_rail_registration_state === "function" &&
          toU32(ex.rekart_phys_rail_registration_state()) === 1 &&
          typeof ex.rekart_phys_rail_registration_mesh_index === "function";
        const registeredMesh = hadRegistration
          ? toU32(ex.rekart_phys_rail_registration_mesh_index())
          : 0xFFFFFFFF;
        const pointer = toU32(ex.rekart_phys_rail_staging_ptr());
        const capacity = toU32(ex.rekart_phys_rail_staging_capacity());
        if (this._track.railBlobBytes.length <= capacity) {
          new Uint8Array(ex.memory.buffer, pointer, this._track.railBlobBytes.length)
            .set(this._track.railBlobBytes);
          const railStatus = toU32(
            ex.rekart_phys_rail_load_blob(pointer, this._track.railBlobBytes.length),
          );
          if (railStatus !== 0) {
            fail("track-rail", `rekart_phys_rail_load_blob status ${railStatus}`);
          }
          if (hadRegistration && typeof ex.rekart_phys_rail_register === "function") {
            const regStatus = toU32(ex.rekart_phys_rail_register(registeredMesh));
            if (regStatus !== 0) {
              fail("rail-register", `rekart_phys_rail_register status ${regStatus}`);
            }
          }
        }
      }
      const resetStatus = toU32(ex.rekart_phys_step_reset());
      if (resetStatus !== 0) fail("step-reset", `rekart_phys_step_reset status ${resetStatus}`);
      this._chargerDurationScale = 1.0;
      this.raceoverReset();
      /* rekart_phys_step_reset restores 4.0f; re-apply the track-class distance
       * (10.0f for fairy_*) after the reset and before the first frame. */
      this._applyDriftAttachDistance(this._track ? this._track.id : null);
      this._writeStepIo();
      const lapCount = this._track && Number.isInteger(this._track.lapCount)
        ? this._track.lapCount
        : (this._ctx.race && Number.isInteger(this._ctx.race.lapCount)
          ? this._ctx.race.lapCount
          : (this._ctx.race && Number.isInteger(this._ctx.race.laps)
            ? this._ctx.race.laps : null));
      const courseStatus = toU32(ex.rekart_phys_step_course_config_apply(
        lapCount === null ? 0 : lapCount,
        lapCount === null ? 0 : 1,
      ));
      if (courseStatus !== 0) {
        fail("course-config", `course config status ${courseStatus}`);
      }
      const armStatus = standingGoTemplate
        ? toU32(ex.rekart_phys_step_course_arm_at(1, preGoSettleMs))
        : toU32(ex.rekart_phys_step_course_arm_at(immediateRelease ? 1 : 0, 0));
      if (armStatus !== 0) fail("course-arm", `course arm status ${armStatus}`);
      /* X-119-D3-I: after load_io (start-pose position in g_step_state) and
       * course_config_apply (course.configured set; reset throws on non-zero
       * status), bind + reset the C course-record bridge before any zero-dt /
       * standing-GO frame runs.  `recordSlot` defaults to 0; invalid slots
       * fail closed (no bind, lifecycle diagnostic) without failing reset.
       * Unsupported/not-ready graphs stay unbound with cleared slots; there is
       * no JS record fallback.  Observed zero-frame behavior: a
       * standingGoTemplate({seedStartLine:true}) reset consumes its explicit
       * GO crossing in the zero-dt frame inside reset (record finish->start,
       * counter 1/lap 1/offset 0); immediateRelease/plain reset leaves the
       * record at finish/pre-GO, so the first later step whose extras/course
       * timer delivers an accepted crossing consumes it then. */
      const bridgeLifecycle = this._courseRecordBridgeAfterReset(
        options && options.recordSlot !== undefined ? options.recordSlot : 0,
        bridgeCleanup,
      );
      bridgeBound = bridgeLifecycle.ok === true;
      this._writeQuery();
      this._resetPresentSet();
      this._lastStep = null;
      this._lastLegacy = null;
      this._lastV1 = null;
      this._lastPhysicsDev = null;
      this._lastWire = null;
      this._stepFrameMaterialized = true;
      this._hasLiveRkstFrame = false;
      this._fastCallerActive = false;
      this._refreshTrackFastMeta();
      this._health.lastStepStatus = null;
      this._health.lastEncodeStatus = null;
      this._health.query = {
        entryPresent: true,
        enabled: true,
        reason: "loaded",
      };
      /* X-030: replay/review start after GO. One dt=0 neutral frame publishes
       * the first snapshot (released, raceTimeMs 0) without advancing the
       * simulation, so position/orientation/velocity stay exactly the start
       * pose. */
      if (immediateRelease) {
        this._runZeroFrame();
      } else if (standingGoTemplate) {
        /* Exact `.rkpack` / `v8a_env.c` standing-start GO template: ground-snapped
         * `track-start.json` pose (when `groundSnapCoursePlane === true`) + `6 x 500ms`
         * (`3000ms` total, `go_ms = 3000`) neutral pre-GO countdown settle advancing
         * `IDLE -> THREE -> TWO -> ONE -> GO` across 1,500 locked 2ms substeps,
         * followed by one zero-dt frame to seed `lap = 1` at `raceTimeMs = 0` so
         * sloped start grids start at 0-ULP parity with start-boost armed at GO. */
        const savedExtrasProvider = this._extrasProvider;
        const seedStartLine = Boolean(options && options.seedStartLine === true);
        const neutral = {
          throttle: false,
          reverse: false,
          steer: 0,
          leftDown: false,
          rightDown: false,
          drift: false,
          boost: false,
          exceed: false,
          respawn: false,
          heldInputFlag: false,
          finished: false,
        };
        this._extrasProvider = null;
        try {
          const fullChunks = Math.trunc(preGoSettleMs / 500);
          const remMs = preGoSettleMs % 500;
          for (let settleIdx = 0; settleIdx < fullChunks; settleIdx += 1) {
            this.setInput(neutral);
            this.step(500);
          }
          if (remMs > 0) {
            this.setInput(neutral);
            this.step(remMs);
          }
          this._runZeroFrame({
            useLastSnapshot: true,
            extras: seedStartLine
              ? { flags: REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING, startLineAdvance: 1 }
              : null,
          });
        } finally {
          this._extrasProvider = savedExtrasProvider;
        }
      }
    } catch (error) {
      /* A reset that fails after binding (e.g. a standing-GO template step
       * error) must not leak a live record binding/slots.  Clearing failures
       * are recorded, never thrown, and the original reset error rethrows. */
      if (bridgeBound) {
        this._courseRecordBridgeCleanup("reset-failed",
          error && (error.code || error.message) || String(error));
      }
      throw error;
    } finally {
      this._health.timing.lastStepMs = nowMs() - started;
    }
  }

  _prepareStandingGoSettleScan({
    minMs = MIN_PRE_GO_SETTLE_MS,
    maxMs = MAX_PRE_GO_SETTLE_MS,
    stepMs = 2,
    startPose = undefined,
    skipStartSnap = false,
  } = {}) {
    if (this._disposed) fail("disposed", "backend disposed");
    const ex = this._ex;
    if (!ex) fail("not-initialized", "backend has no wasm instance");
    if (
      !Number.isInteger(minMs) ||
      !Number.isInteger(maxMs) ||
      !Number.isInteger(stepMs) ||
      minMs < MIN_PRE_GO_SETTLE_MS ||
      maxMs > MAX_PRE_GO_SETTLE_MS ||
      minMs > maxMs ||
      stepMs < 1 ||
      stepMs > 500
    ) {
      fail("reset-options", "scanStandingGoSettleWindow: invalid minMs/maxMs/stepMs bounds");
    }
    const neutral = {
      throttle: false,
      reverse: false,
      steer: 0,
      leftDown: false,
      rightDown: false,
      drift: false,
      boost: false,
      exceed: false,
      respawn: false,
      heldInputFlag: false,
      finished: false,
    };
    this.reset({
      ...(startPose !== undefined && startPose !== null ? { startPose } : {}),
      ...(skipStartSnap ? { skipStartSnap: true } : {}),
      immediateRelease: false,
    });
    const armHorizonMs = maxMs + 2000;
    const armStatus = toU32(ex.rekart_phys_step_course_arm_at(1, armHorizonMs));
    if (armStatus !== 0) fail("course-arm", `course arm status ${armStatus}`);

    const fullChunks = Math.trunc(minMs / 500);
    const remMs = minMs % 500;
    for (let i = 0; i < fullChunks; i += 1) {
      if (this.canStepFast()) {
        this.stepFast(500, neutral);
      } else {
        this.setInput(neutral);
        this.step(500);
      }
    }
    if (remMs > 0) {
      if (this.canStepFast()) {
        this.stepFast(remMs, neutral);
      } else {
        this.setInput(neutral);
        this.step(remMs);
      }
    }
    return neutral;
  }

  _readCurrentWireOrientation(out4) {
    if (this._hasLiveRkstFrame && this._ex) {
      this._ensureFastViews();
      const f32 = this._cachedF32;
      const oriBase = this._fastPtrs.wireWord + RKST_L_ORIENTATION.payloadWordOffset;
      out4[0] = f32[oriBase];
      out4[1] = f32[oriBase + 1];
      out4[2] = f32[oriBase + 2];
      out4[3] = f32[oriBase + 3];
      return out4;
    }
    const snap = this.snapshot();
    const ori = snap && Array.isArray(snap.orientation) ? snap.orientation : [1, 0, 0, 0];
    out4[0] = ori[0];
    out4[1] = ori[1];
    out4[2] = ori[2];
    out4[3] = ori[3];
    return out4;
  }

  /**
   * Single-pass pre-GO slope settle orientation scanner across `[minMs, maxMs]`.
   * Keeps the countdown control lock engaged and uses zero-allocation `stepFast`
   * after the initial chunk so 4,001 2ms samples execute in ~15-25 ms.
   * Caller must invoke a normal `reset(...)` before starting the actual race run.
   */
  scanStandingGoSettleWindow({
    minMs = MIN_PRE_GO_SETTLE_MS,
    maxMs = MAX_PRE_GO_SETTLE_MS,
    stepMs = 2,
    startPose = undefined,
    skipStartSnap = false,
    onSample,
  } = {}) {
    if (typeof onSample !== "function") {
      fail("reset-options", "scanStandingGoSettleWindow: onSample callback required");
    }
    const savedExtrasProvider = this._extrasProvider;
    this._extrasProvider = null;
    try {
      const neutral = this._prepareStandingGoSettleScan({
        minMs,
        maxMs,
        stepMs,
        startPose,
        skipStartSnap,
      });
      const qBuf = [1, 0, 0, 0];
      for (let ms = minMs; ms <= maxMs; ms += stepMs) {
        this._readCurrentWireOrientation(qBuf);
        if (onSample(ms, qBuf) === true) {
          break;
        }
        if (ms + stepMs <= maxMs) {
          if (this.canStepFast()) {
            this.stepFast(stepMs, neutral);
          } else {
            this.setInput(neutral);
            this.step(stepMs);
          }
        }
      }
    } finally {
      this._extrasProvider = savedExtrasProvider;
    }
  }

  /**
   * Event-loop-sliced async variant of `scanStandingGoSettleWindow` for browser
   * Replay Theater hydration (yields every `sliceBudgetMs` wall-clock ms).
   */
  async scanStandingGoSettleWindowSliced({
    minMs = MIN_PRE_GO_SETTLE_MS,
    maxMs = MAX_PRE_GO_SETTLE_MS,
    stepMs = 2,
    startPose = undefined,
    skipStartSnap = false,
    sliceBudgetMs = 4,
    shouldAbort = null,
    onSample,
  } = {}) {
    if (typeof onSample !== "function") {
      fail("reset-options", "scanStandingGoSettleWindowSliced: onSample callback required");
    }
    const savedExtrasProvider = this._extrasProvider;
    this._extrasProvider = null;
    try {
      const neutral = this._prepareStandingGoSettleScan({
        minMs,
        maxMs,
        stepMs,
        startPose,
        skipStartSnap,
      });
      const qBuf = [1, 0, 0, 0];
      let sliceStart = nowMs();
      for (let ms = minMs; ms <= maxMs; ms += stepMs) {
        if (typeof shouldAbort === "function" && shouldAbort()) {
          return { aborted: true };
        }
        this._readCurrentWireOrientation(qBuf);
        if (onSample(ms, qBuf) === true) {
          break;
        }
        if (ms + stepMs <= maxMs) {
          if (this.canStepFast()) {
            this.stepFast(stepMs, neutral);
          } else {
            this.setInput(neutral);
            this.step(stepMs);
          }
        }
        if (nowMs() - sliceStart >= sliceBudgetMs) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          sliceStart = nowMs();
        }
      }
      return { aborted: false };
    } finally {
      this._extrasProvider = savedExtrasProvider;
    }
  }

  /* One committed neutral frame at dt=0: no substeps run, so the state stays
   * the reset pose while the course release and RKST snapshot are published. */
  _runZeroFrame({ useLastSnapshot = false, extras = null } = {}) {
    const ex = this._ex;
    if (!ex) fail("not-initialized", "backend has no wasm instance");
    const begin = toU32(ex.rekart_phys_input_begin_frame(0, 0));
    if (begin !== 0) fail("input-begin", `rekart_phys_input_begin_frame status ${begin}`);
    const setFlag = (name, value) => {
      const status = toU32(ex.rekart_phys_input_set_flag(inputFieldId(name), value ? 1 : 0));
      if (status !== 0) fail("input-set", `rekart_phys_input_set_flag ${name} status ${status}`);
    };
    setFlag("REKART_PHYS_INPUT_PRESENT_THROTTLE", false);
    setFlag("REKART_PHYS_INPUT_PRESENT_REVERSE", false);
    setFlag("REKART_PHYS_INPUT_PRESENT_DRIFT", false);
    const steerStatus = toU32(
      ex.rekart_phys_input_set_number(inputFieldId("REKART_PHYS_INPUT_PRESENT_STEER"), 0),
    );
    if (steerStatus !== 0) {
      fail("input-set", `rekart_phys_input_set_number STEER status ${steerStatus}`);
    }
    if (typeof ex.rekart_phys_step_set_exceed_input === "function") {
      ex.rekart_phys_step_set_exceed_input(0);
    }
    const commit = toU32(ex.rekart_phys_input_commit_frame());
    if (commit !== 0) fail("input-commit", `rekart_phys_input_commit_frame status ${commit}`);
    if (useLastSnapshot) {
      this._ensurePublishedFrame();
    }
    if (useLastSnapshot && this._lastLegacy !== null) {
      this._resetFramePresent();
      const data = this._invokeCallerProvider(0);
      if (data !== null) this._applyCallerData(data, "callerDataProvider");
    } else {
      const prime = this.primeCallerData();
      if (!prime.ok) {
        fail("caller-data", `reset caller data failed: ${prime.reason || "unknown"}`);
      }
    }
    const extrasPointer = extras !== null ? this._writeExtrasObject(extras) : 0;
    this._writeQuery();
    const status = toU32(ex.rekart_phys_step_frame_query(
      toU32(ex.rekart_phys_step_scene_ptr()),
      toU32(ex.rekart_phys_input_active_frame_ptr()),
      0,
      toU32(ex.rekart_phys_step_state_ptr()),
      toU32(ex.rekart_phys_step_config_ptr()),
      toU32(ex.rekart_phys_step_query_ptr()),
      extrasPointer,
      toU32(ex.rekart_phys_step_snapshot_ptr()),
    ));
    this._health.lastStepStatus = status;
    if (status !== 0) {
      throw new PhysicsBackendError(
        `step-status-${status}`,
        `rekart_phys_step_frame_query status ${status}`,
      );
    }
    this._publishStepFrame();
  }

  /**
   * X-030 gauge seed transport. The dev-only export sets the committed gauge
   * directly; no ABI/wire change. Missing export/instance or an invalid value
   * fails closed instead of throwing (the caller owns the policy).
   */
  seedGauge(committed) {
    if (this._disposed) return { ok: false, status: "disposed" };
    if (!this._ex) return { ok: false, status: "not-initialized" };
    if (!isFiniteNumber(committed) || committed < 0) {
      return { ok: false, status: "invalid-argument" };
    }
    const ex = this._ex;
    if (typeof ex.rekart_phys_step_nitro_seed_gauge !== "function") {
      return { ok: false, status: "missing-export" };
    }
    const status = toU32(ex.rekart_phys_step_nitro_seed_gauge(committed));
    return { ok: status === 0, status };
  }

  _snapStartPoseToTrack(startPose, rawStartPose = null) {
    const ex = this._ex;
    const track = this._track || this._ctx.track;
    const source = track && track.startPoseSource !== undefined && track.startPoseSource !== null
      ? track.startPoseSource : "shared-table";
    if (!ex || !startPose || source === "shadow-legacy" ||
        !(rawStartPose && rawStartPose.groundSnapCoursePlane === true)) {
      return startPose;
    }
    if (typeof ex.rekart_phys_track_query_ready !== "function" ||
        toU32(ex.rekart_phys_track_query_ready()) !== 1 ||
        typeof ex.rekart_phys_track_query_ray !== "function" ||
        typeof ex.rekart_phys_track_query_scratch_ptr !== "function" ||
        typeof ex.rekart_phys_track_query_scratch_capacity !== "function") {
      return startPose;
    }
    const capacity = toU32(ex.rekart_phys_track_query_scratch_capacity());
    const ptr = toU32(ex.rekart_phys_track_query_scratch_ptr());
    if (!ptr || capacity < 19) return startPose;
    const pos = startPose.position;
    const scratch = new Float32Array(ex.memory.buffer, ptr, 19);
    scratch.fill(0);
    scratch[0] = pos[0];
    scratch[1] = pos[1];
    scratch[2] = Math.fround(Math.fround(pos[2] + 0.05) + 10.0);
    scratch[3] = 0;
    scratch[4] = 0;
    scratch[5] = -1;
    const hit = toU32(ex.rekart_phys_track_query_ray(ptr, ptr + 12, 100.0, 0, ptr + 24));
    if (hit === 1) {
      // rekart_phys_track_query_contact layout: normal[3] (0..2), point[3] (3..5), depth (6)
      const view = new Float32Array(ex.memory.buffer, ptr, 19);
      const hitZ = view[6 + 5];
      if (Number.isFinite(hitZ)) {
        return { ...startPose, position: [pos[0], pos[1], hitZ] };
      }
    }
    return startPose;
  }

  _resolveStartPose() {
    const track = this._track || this._ctx.track;
    const source = track.startPoseSource === undefined || track.startPoseSource === null
      ? "shared-table" : track.startPoseSource;
    if (source === "shadow-legacy") {
      if (this._ctx.purpose !== "shadow") {
        fail(
          "start-pose-source-not-shadow",
          "track.startPoseSource=shadow-legacy requires purpose:shadow",
        );
      }
      const provider = typeof track.startPoseProvider === "function"
        ? track.startPoseProvider
        : (typeof track.startPose === "function" ? track.startPose : null);
      if (provider === null) {
        fail(
          "start-pose-provider",
          "shadow-legacy start pose requires track.startPoseProvider()",
        );
      }
      return normalizeStartPose(provider());
    }
    if (source !== "shared-table") {
      fail("start-pose-source", `unknown startPoseSource ${JSON.stringify(source)}`);
    }
    if (track.startPose === undefined || track.startPose === null) {
      fail(
        "start-pose-missing",
        "product REKART_PHYS start pose is unavailable (track-start table missing, " +
          "partial/blocked, or no record for this track); pass track.startPose",
      );
    }
    return normalizeStartPose(track.startPose);
  }

  _buildFlatConfig(startPose) {
    const kart = this._kart;
    const wheelDefaults = [120, 0, 0, 1, 0, 0, 1, 1, 1, 1, 120];
    const values = {
      MASS: kart.mass,
      WEIGHT: kart.weight,
      FORWARD_ACCEL_FORCE: kart.forward,
      BACKWARD_ACCEL_FORCE: kart.backward,
      ACCELERATOR_SCALE: 1,
      GRIP_BRAKE_FORCE: kart.grip,
      SLIP_BRAKE_FORCE: kart.slip,
      DRIFT_ESCAPE_FORCE: kart.driftEscape,
      DRIFT_BOOST_MUL: kart.driftBoostMul,
      DRAFT_MUL: kart.draftMul,
      AIR_FRICTION: kart.air,
      DRAG_FACTOR: kart.drag,
      DRAG_SCALE: 1,
      DF_MULTIPLIER: 1,
      DRIVE_AXIS_X: startPose.driveAxis[0],
      DRIVE_AXIS_Y: startPose.driveAxis[1],
      DRIVE_AXIS_Z: startPose.driveAxis[2],
      CONTACT_AXIS_X: startPose.up[0],
      CONTACT_AXIS_Y: startPose.up[1],
      CONTACT_AXIS_Z: startPose.up[2],
      MAX_STEER_DEG: kart.maxSteer,
      STEER_CONSTRAINT: kart.steerConstraint,
      STEER_EXPONENT_SCALE: 1,
      FRONT_GRIP_FACTOR: kart.frontGrip,
      REAR_GRIP_FACTOR: kart.rearGrip,
      DRIFT_SLIP_FACTOR: kart.driftSlip,
      DRIFT_LEAN_FACTOR: kart.driftLean,
      STEER_LEAN_FACTOR: kart.steerLean,
      CORNER_DRAW_FACTOR: kart.cornerDraw,
      DRIFT_TRIGGER_FACTOR: kart.driftTrigger,
      MOTORCYCLE_CHARGE: 0,
      WHEEL_CURVE_A: 2,
      WHEEL_CURVE_B: 0.5,
      WHEEL_PARAM_0: wheelDefaults[0],
      WHEEL_PARAM_1: wheelDefaults[1],
      WHEEL_PARAM_2: wheelDefaults[2],
      WHEEL_PARAM_3: wheelDefaults[3],
      WHEEL_PARAM_4: wheelDefaults[4],
      WHEEL_PARAM_5: wheelDefaults[5],
      WHEEL_PARAM_6: wheelDefaults[6],
      WHEEL_PARAM_7: wheelDefaults[7],
      WHEEL_PARAM_8: wheelDefaults[8],
      WHEEL_PARAM_9: wheelDefaults[9],
      WHEEL_PARAM_10: wheelDefaults[10],
      GAUGE_CAP: kart.driftMaxGauge,
      DRIFT_GAUGE_FACTOR: kart.driftGaugeFactor,
      /* explicit kart runtime data (dev sidecar) or caller data; the
       * backend never invents 0.5/0. 0 is written to the finite flat image but
       * presence is removed below when neither source supplied a value. */
      GAUGE_PRESERVE_FRACTION: kart.gaugePreserve === null ? 0 : kart.gaugePreserve,
      CHARGE_BOOST_BY_SPEED: kart.chargeBoostBySpeed,
      CHARGE_BOOST_BY_SPEED_ADDED: kart.chargeBoostBySpeedAdded,
      AUTO_CHARGE_LOW_SPEED_KMH:
        kart.autoChargeLowSpeedKmh !== null
          ? kart.autoChargeLowSpeedKmh
          : kart.autoChargeLowSpeed * 3.6,
      SPEED_KMH: 0,
      DRAFT_TICK: kart.draftTick,
      DRIFT_TRIGGER_TIME_S: kart.driftTriggerTime,
      WALL_MAX_VEL_LOSS: kart.wallMaxVelLoss,
      WALL_MIN_VEL_LOSS: kart.wallMinVelLoss,
      WALL_MIN_VEL_BOUND: kart.wallMinVelBound,
      WALL_COOLDOWN_MS: kart.wallCooldown,
      BODY_TO_WORLD_00: startPose.bodyToWorld[0],
      BODY_TO_WORLD_01: startPose.bodyToWorld[1],
      BODY_TO_WORLD_02: startPose.bodyToWorld[2],
      BODY_TO_WORLD_10: startPose.bodyToWorld[3],
      BODY_TO_WORLD_11: startPose.bodyToWorld[4],
      BODY_TO_WORLD_12: startPose.bodyToWorld[5],
      BODY_TO_WORLD_20: startPose.bodyToWorld[6],
      BODY_TO_WORLD_21: startPose.bodyToWorld[7],
      BODY_TO_WORLD_22: startPose.bodyToWorld[8],
      RESERVED_CONFIG_0: 0,
      RESERVED_CONFIG_1: -1,
      /* RESERVED_CONFIG_2 is the absolute start force the
       * core trigger needs; -1 means absent (core fails closed). The
       * factor->force conversion is the one shared rule, never re-derived. */
      RESERVED_CONFIG_2: kart.startMul === null
        ? -1
        : startForwardAccelForce(kart.startMul, kart.forward),
      RESERVED_CONFIG_3: -1,
      RESERVED_CONFIG_4: kart.boostAccelFactor,
      RESERVED_CONFIG_5: kart.transAccelFactor,
      RESERVED_CONFIG_6: kart.dualMul,
      RESERVED_CONFIG_7: kart.instMul,
      RESERVED_CONFIG_8: 1,
      RESERVED_CONFIG_9: kart.startBoosterTime,
      RESERVED_CONFIG_10: kart.normalBoosterTime,
      RESERVED_CONFIG_11: -1,
      RESERVED_CONFIG_12: 0,
      SURFACE_BOOST_FLAG: 0,
      BOOST_START_BOOSTER_TIME_ITEM_MS:
        kart.startBoosterTimeItem === null ? -1 : kart.startBoosterTimeItem,
      BOOST_ITEM_BOOSTER_TIME_MS:
        kart.itemBoosterTime === null ? -1 : kart.itemBoosterTime,
      BOOST_TEAM_BOOSTER_TIME_MS:
        kart.teamBoosterTime === null ? -1 : kart.teamBoosterTime,
      BOOST_ANIMAL_BOOSTER_TIME_MS:
        kart.animalBoosterTime === null ? -1 : kart.animalBoosterTime,
      BOOST_SPEED_TYPE: -1,
    };
    for (const [key, value] of this._staticCaller) {
      values[key] = flatTransportValue(key, value);
    }
    const present = new Set(Object.keys(values));
    /* Live caller data (axes/body/speed) must be supplied by the frame
     * provider; a start-pose value is not current-frame evidence. Static
     * caller data is added back by `_resetFramePresent`. */
    for (const key of REKART_PHYS_BACKEND_LIVE_CALLER_FIELDS) present.delete(key);
    /* Fields with no product source are reported incomplete, not "mapped".
     * An explicit caller/provider value is allowed (it is the caller's
     * decision); the backend itself never defaults gauge preserve to 0.5.
     * a kart runtime value from the dev gauge data sidecar is an
     * explicit data source, not a default. */
    if (kart.gaugePreserve === null &&
        !this._staticCaller.has("GAUGE_PRESERVE_FRACTION")) {
      present.delete("GAUGE_PRESERVE_FRACTION");
    }
    for (const [key, value] of [
      ["BOOST_START_BOOSTER_TIME_ITEM_MS", kart.startBoosterTimeItem],
      ["BOOST_ITEM_BOOSTER_TIME_MS", kart.itemBoosterTime],
      ["BOOST_TEAM_BOOSTER_TIME_MS", kart.teamBoosterTime],
      ["BOOST_ANIMAL_BOOSTER_TIME_MS", kart.animalBoosterTime],
    ]) {
      if (value === null && !this._staticCaller.has(key)) present.delete(key);
    }
    if (!this._staticCaller.has("BOOST_SPEED_TYPE")) {
      present.delete("BOOST_SPEED_TYPE");
    }
    if (!this._staticCaller.has("MOTORCYCLE_CHARGE")) {
      present.delete("MOTORCYCLE_CHARGE");
    }
    present.add("GAUGE_CONTAINER_ACTIVE");
    this._kartPresentFields = [...present];
    return values;
  }

  _writeStepIo(stateOverride = null) {
    const ex = this._ex;
    const pointer = toU32(ex.rekart_phys_step_io_ptr());
    const floats = toU32(ex.rekart_phys_step_io_floats());
    if (floats !== REKART_PHYS_STEP_IO_FLOATS) {
      fail("step-io-size", `step IO floats ${floats}, expected ${REKART_PHYS_STEP_IO_FLOATS}`);
    }
    const io = new Float32Array(ex.memory.buffer, pointer, floats);
    io.fill(0);

    const startPose = this._startPose;
    const state = (name, value) => {
      io[stepStateIoIndex(name)] = value;
    };
    if (stateOverride === null) {
      for (let axis = 0; axis < 3; axis++) {
        const suffix = "XYZ"[axis];
        state(`POSITION_${suffix}`, startPose.position[axis]);
        state(`VELOCITY_${suffix}`, startPose.velocity[axis]);
        state(`RIGHT_${suffix}`, startPose.right[axis]);
        state(`UP_${suffix}`, startPose.up[axis]);
        state(`FORWARD_${suffix}`, startPose.forward[axis]);
        state(`ANGULAR_${suffix}`, 0);
      }
      state("ORIENTATION_W", startPose.orientation[0]);
      state("ORIENTATION_X", startPose.orientation[1]);
      state("ORIENTATION_Y", startPose.orientation[2]);
      state("ORIENTATION_Z", startPose.orientation[3]);
      state("STEER_ANGLE", 0);
      state("PREVIOUS_STEER_ANGLE", 0);
      state("REVERSE_TIMER", 0);
      state("TIRE_SLIP_LON", 0);
      state("TIRE_SLIP_LAT", 0);
      /* the race start/reset is the default idle state 0,
       * not the former synthetic state 1. There is no official rail
       * `"in:next"` entry at start, so the drift stays idle and the gauge
       * grows from the state-0 producer without x2. load_io does not
       * re-apply the core ctor's state-1 C50 grace. */
      state("DRIFT_STATE", 0);
      state("DRIFT_AIR_TIMER_S", 0);
      state("DRIFT_RECHECK_S", 0);
    } else {
      /* respawn: the caller supplies the complete 56-float state block
       * (checkpoint pose + the live RKST gauge/time/drift values). The
       * single config/scene/extras writer below is shared with reset. */
      for (const [name, value] of Object.entries(stateOverride)) {
        state(name, value);
      }
    }

    const configValues = this._buildFlatConfig(startPose);
    for (const name of REKART_PHYS_STEP_CONFIG_IO_FIELDS) {
      const value = configValues[name];
      io[stepConfigIoIndex(name)] = value === undefined ? 0 : value;
    }

    /* Flags: static caller data only; per-frame flags arrive through the
     * provider and are written into the typed config in step. */
    for (let index = 0; index < REKART_PHYS_STEP_FLAG_IO_FIELDS.length; index++) {
      io[REKART_PHYS_STEP_FLAGS_OFFSET + index] = 0;
    }
    for (const [key, value] of this._staticCaller) {
      if (key in REKART_PHYS_STEP_CONFIG_STRUCT_INDEX &&
          REKART_PHYS_STEP_FLAG_IO_FIELDS.includes(key)) {
        /* Flags are 0/1 or small enums; do not booleanize enum values. */
        io[stepFlagIoIndex(key)] = value === null ? 0 : Number(value);
      }
    }
    if (!this._staticCaller.has("MOTORCYCLE_TYPE")) {
      io[stepFlagIoIndex("MOTORCYCLE_TYPE")] = this._kart.motorcycleType;
    }
    if (!this._staticCaller.has("GAUGE_CONTAINER_ACTIVE")) {
      io[stepFlagIoIndex("GAUGE_CONTAINER_ACTIVE")] = this._kart.driftGaugeReset;
    }
    if (!this._staticCaller.has("COLLISION_SOURCE")) {
      io[stepFlagIoIndex("COLLISION_SOURCE")] = 0;
    }
    if (!this._staticCaller.has("PEER_COLLISION_ALLOWED")) {
      io[stepFlagIoIndex("PEER_COLLISION_ALLOWED")] = 0;
    }

    /* Scene: bounds diagnostics + the dev ground producer transport and
     * the dev rail registration transport.
     * The deprecated rail_mesh_index slot is written only when a current dev
     * registration exists (float32 cannot represent 0xFFFFFFFF exactly).
     * FLAG_GROUND is set only when the dev backend is enabled and the
     * scene is ready; an absent/not-ready scene carries no flags (the C
     * bounds are NaN) and the caller ground fields stay in effect. FLAG_RAIL
     * is set only when the current dev registration (auto/explicit) is
     * REGISTERED for this scene generation; otherwise the scene keeps the
     * initial zero rail slots and the product path stays fail-closed (no
     * state-1 entry, no attach). */
    const ground = buildRekartPhysGroundScene({
      enabled: this._groundConfig.enabled,
      trackPresent: this._track !== null,
      trackReady: this._trackReady(),
      collisionScaleX: this._queryContext.collisionScaleX,
      collisionScaleY: this._queryContext.collisionScaleY,
      wheelOffsetScale: this._groundConfig.wheelOffsetScale,
      hwHit: this._groundConfig.hwHit,
      itemObstacleCount: this._groundConfig.itemObstacleCount,
    });
    const rail = this._railSceneInputs();
    const sceneFlags = ground.flags |
      (rail.active ? REKART_PHYS_BACKEND_GROUND_SCENE_FLAGS.RAIL : 0);
    const scene = (name, value) => {
      io[stepSceneIoIndex(name)] = value;
    };
    scene("ACTIVE", 1);
    scene("FLAGS", sceneFlags);
    scene("RAIL_MESH_INDEX", rail.active ? rail.mesh : 0);
    /* The C bounds exports return NaN when no track is loaded. The flat
     * loader checks every float for finiteness even when BOUNDS is clear, so
     * an absent/not-ready scene writes finite zeros instead of NaN. */
    const bounds = (name) => ground.trackReady ? this._f32Export(name) : 0;
    scene("BOUNDS_MIN_X", bounds("rekart_phys_track_bounds_min_x"));
    scene("BOUNDS_MIN_Y", bounds("rekart_phys_track_bounds_min_y"));
    scene("BOUNDS_MIN_Z", bounds("rekart_phys_track_bounds_min_z"));
    scene("BOUNDS_MAX_X", bounds("rekart_phys_track_bounds_max_x"));
    scene("BOUNDS_MAX_Y", bounds("rekart_phys_track_bounds_max_y"));
    scene("BOUNDS_MAX_Z", bounds("rekart_phys_track_bounds_max_z"));
    scene("RAIL_MIN_SPEED", rail.active ? rail.minSpeed : 0);
    scene("RAIL_MAX_SPEED", rail.active ? rail.maxSpeed : 0);
    scene("GROUND_COLLISION_SCALE_X", ground.collisionScaleX);
    scene("GROUND_COLLISION_SCALE_Y", ground.collisionScaleY);
    scene("GROUND_WHEEL_OFFSET_SCALE", ground.wheelOffsetScale);
    scene("GROUND_HW_HIT", ground.hwHit);
    scene("GROUND_ITEM_OBSTACLE_COUNT", ground.itemObstacleCount);

    /* Empty extras; load_io parses them too. */
    io[stepExtrasIoIndex("FLAGS")] = 0;
    io[stepExtrasIoIndex("START_LINE_ADVANCE")] = 0;
    io[stepExtrasIoIndex("SURFACE_EVENT_COUNT")] = 0;
    io[stepExtrasIoIndex("RESERVED_EXTRAS")] = 0;

    const status = toU32(this._ex.rekart_phys_step_load_io());
    if (status !== 0) fail("step-load-io", `rekart_phys_step_load_io status ${status}`);
    this._applyBoostFeatures();
    if (toU32(this._ex.rekart_phys_step_scene_active()) !== 1) {
      fail("step-scene", "rekart_phys_step_scene_active() != 1");
    }
    /* The C ground query reads the dynamic obstacle staging buffer only when
     * the scene count is non-zero. Writing it after load_io is safe: the
     * producer reads it at the next substep, not during the loader. */
    if ((sceneFlags & REKART_PHYS_STEP_SCENE_FLAG_GROUND) !== 0 &&
        ground.itemObstacleCount > 0) {
      this._writeGroundObstacles(ground.itemObstacleCount);
    }
    this._railScene = rail.active ? rail : null;
    this._groundScene = { ...ground, flags: sceneFlags };
  }

  _applyBoostFeatures() {
    const ex = this._ex;
    if (!ex || typeof ex.rekart_phys_step_set_boost_features !== "function") {
      return;
    }
    const kart = this._kart;
    const hasTransform = Boolean(kart && kart.useTransformBooster === true);
    const legacyGate = this._transformGateMode === TRANSFORM_GATE_MODES.LEGACY_4STATE;
    const useTransform = hasTransform ? (legacyGate ? 2 : 1) : 0;
    const dualLowSpeedKmh = kart && kart.dualTransLowSpeedKmh !== null
      ? kart.dualTransLowSpeedKmh
      : (kart && kart.dualTransLowSpeed !== null ? kart.dualTransLowSpeed * 3.6 : null);
    const dualEnabled = (
      useTransform === 1 &&
      kart.dualEligible === true &&
      kart.dualMul > 1 &&
      kart.dualTickMin !== null &&
      kart.dualTickMin >= 0 &&
      kart.dualTickMax !== null &&
      kart.dualTickMax > 0 &&
      kart.dualTickMax >= kart.dualTickMin &&
      kart.dualTickMax <= 100 &&
      dualLowSpeedKmh !== null &&
      dualLowSpeedKmh >= 0
    ) ? 1 : 0;
    const autoCharge = legacyGate
      ? 0
      : (kart && kart.isTransformAutoCharge === false ? 0 : 1);
    const status = typeof ex.rekart_phys_step_set_boost_features_ex === "function"
      ? toU32(ex.rekart_phys_step_set_boost_features_ex(
        useTransform,
        dualEnabled,
        dualEnabled ? kart.dualTickMin : 0,
        dualEnabled ? kart.dualTickMax : 0,
        dualEnabled ? dualLowSpeedKmh : 0,
        autoCharge,
        kart ? (kart.dualAuto ? 1 : 0) : 1,
      ))
      : toU32(ex.rekart_phys_step_set_boost_features(
        useTransform,
        dualEnabled,
        dualEnabled ? kart.dualTickMin : 0,
        dualEnabled ? kart.dualTickMax : 0,
        dualEnabled ? (kart.dualTransLowSpeed ?? 0) : 0,
      ));
    if (status !== 0) {
      fail("boost-features", `rekart_phys_step_set_boost_features status ${status}`);
    }
    if (typeof ex.rekart_phys_step_set_drift_boost_time_ms === "function") {
      const driftBoostMs = (kart && kart.driftBoostTickMs !== null && kart.driftBoostTickMs > 0)
        ? Math.trunc(kart.driftBoostTickMs)
        : 500;
      const dStatus = toU32(ex.rekart_phys_step_set_drift_boost_time_ms(driftBoostMs));
      if (dStatus !== 0) {
        fail("boost-features", `rekart_phys_step_set_drift_boost_time_ms status ${dStatus}`);
      }
    }
    if (typeof ex.rekart_phys_step_set_charger_config === "function") {
      const useCount = kart && kart.chargerSystemboosterUseCount > 0
        ? Math.trunc(kart.chargerSystemboosterUseCount)
        : 0;
      const slotEquipped = (kart && kart.chargerEligible === true && useCount > 0) ? 1 : 0;
      const useTimeMs = kart && kart.chargerSystemUseTime > 0 ? kart.chargerSystemUseTime : 0;
      const cStatus = toU32(ex.rekart_phys_step_set_charger_config(
        slotEquipped,
        useCount,
        useTimeMs,
        kart ? kart.driftGaugeFactor : 0,
        kart ? kart.chargeBoostBySpeedAdded : 0,
        this._chargerDurationScale,
      ));
      if (cStatus !== 0) {
        fail("boost-features", `rekart_phys_step_set_charger_config status ${cStatus}`);
      }
    }
    if (typeof ex.rekart_phys_step_set_transform_time_ms === "function") {
      const transformTimeMs = (
        useTransform !== 0 &&
        kart.transformTimeMs !== null &&
        kart.transformTimeMs > 0
      ) ? kart.transformTimeMs : 0;
      const tStatus = toU32(ex.rekart_phys_step_set_transform_time_ms(transformTimeMs));
      if (tStatus !== 0) {
        fail("boost-features", `rekart_phys_step_set_transform_time_ms status ${tStatus}`);
      }
    }
    if (typeof ex.rekart_phys_step_set_untransform_time_ms === "function") {
      const untransformTimeMs = (
        useTransform !== 0 &&
        kart.untransformTimeMs !== null &&
        kart.untransformTimeMs > 0
      ) ? kart.untransformTimeMs : 0;
      const uStatus = toU32(ex.rekart_phys_step_set_untransform_time_ms(untransformTimeMs));
      if (uStatus !== 0) {
        fail("boost-features", `rekart_phys_step_set_untransform_time_ms status ${uStatus}`);
      }
    }
    if (typeof ex.rekart_phys_step_set_exceed_config === "function") {
      const cap = kart && kart.instAccelGaugeLength > 0 ? kart.instAccelGaugeLength : 0;
      const eStatus = toU32(ex.rekart_phys_step_set_exceed_config(
        cap,
        cap > 0 ? kart.instAccelGaugeMinUsable : 0,
        cap > 0 ? kart.instAccelGaugeMinVelBound : 0,
        cap > 0 ? kart.instAccelGaugeMinVelLoss : 0,
        cap > 0 ? kart.chargeInstAccelGaugeByGrip : 0,
        cap > 0 ? kart.chargeInstAccelGaugeByBoost : 0,
        cap > 0 ? kart.chargeInstAccelGaugeByWall : 0,
        cap > 0 ? kart.chargeInstAccelGaugeByWallAdded : 0,
        cap > 0 ? kart.chargeInstAccelGaugeByBoostAdded : 0,
        cap > 0 ? Math.max(0, Math.trunc(kart.instAccelGaugeCooldownTime)) : 0,
      ));
      if (eStatus !== 0) {
        fail("boost-features", `rekart_phys_step_set_exceed_config status ${eStatus}`);
      }
    }
  }

  _readPlayFx() {
    const ex = this._ex;
    if (!ex || typeof ex.rekart_phys_step_play_fx_ptr !== "function" ||
        typeof ex.rekart_phys_step_play_fx_floats !== "function") {
      return null;
    }
    const floats = toU32(ex.rekart_phys_step_play_fx_floats());
    if (floats < 8) return null;
    const pointer = toU32(ex.rekart_phys_step_play_fx_ptr());
    const view = new Float32Array(ex.memory.buffer, pointer, floats);
    let exceed = {
      exceedActive: null,
      exceedGauge: null,
      exceedCap: null,
      exceedMinUsable: null,
      exceedUsable: null,
      exceedCharging: null,
      exceedWallReservoir: null,
      exceedTriggers: null,
    };
    if (typeof ex.rekart_phys_step_exceed_ptr === "function" &&
        typeof ex.rekart_phys_step_exceed_floats === "function") {
      const eFloats = toU32(ex.rekart_phys_step_exceed_floats());
      if (eFloats >= 10) {
        const ePtr = toU32(ex.rekart_phys_step_exceed_ptr());
        const eView = new Float32Array(ex.memory.buffer, ePtr, eFloats);
        exceed = {
          exceedActive: eView[0] !== 0,
          exceedGauge: eView[1],
          exceedCap: eView[2],
          exceedMinUsable: eView[3],
          exceedUsable: eView[4] !== 0,
          exceedCharging: eView[5] !== 0,
          exceedWallReservoir: eView[6],
          exceedTriggers: eView[9],
        };
      }
    }
    const configuredUseCount = this._kart
      ? Math.max(0, Math.trunc(Number(this._kart.chargerSystemboosterUseCount) || 0))
      : 0;
    const configuredUseTimeMs = this._kart
      ? Math.max(0, Number(this._kart.chargerSystemUseTime) || 0)
      : 0;
    let charger = {
      chargerActive: false,
      chargerFc0: 0,
      chargerFc4: 0,
      chargerFbcMs: 0,
      chargerCooldownMs: 0,
      chargerUseCount: configuredUseCount,
      chargerUseTimeMs: configuredUseTimeMs,
      chargerConfiguredUseTimeMs: configuredUseTimeMs,
      chargerRemainingMs: 0,
      stepTimeMs: null,
    };
    if (typeof ex.rekart_phys_step_slot_consume_ptr === "function" &&
        typeof ex.rekart_phys_step_slot_consume_floats === "function") {
      const sFloats = toU32(ex.rekart_phys_step_slot_consume_floats());
      if (sFloats >= 8) {
        const sPtr = toU32(ex.rekart_phys_step_slot_consume_ptr());
        const sView = new Float32Array(ex.memory.buffer, sPtr, sFloats);
        const active = sView[0] !== 0;
        const fbcMs = Number.isFinite(sView[7]) ? sView[7] : 0;
        // REKART_PHYS step_wasm_api.c exports `slot_consume.cooldown_ms` at
        // [8]: the actual granted window `max(1, useTime * fc8)` (so catchup
        // fc8 1.2/1.4/1.8 yields > static chargerSystemUseTime). Keep this as
        // the single source for remaining/useTime window telemetry.
        const cooldownMs = sFloats >= 9 && Number.isFinite(sView[8])
          ? Math.max(0, Math.trunc(sView[8]))
          : 0;
        const stepTimeMs = sFloats >= 13 && Number.isFinite(sView[12]) ? sView[12] : null;
        const configuredFromCore = sFloats >= 11 && Number.isFinite(sView[10]) && sView[10] >= 0
          ? Math.max(0, Number(sView[10]))
          : configuredUseTimeMs;
        const grantedUseTimeMs = cooldownMs > 0 ? cooldownMs : configuredFromCore;
        const remainingMs = active && stepTimeMs !== null && fbcMs > stepTimeMs
          ? Math.max(0, fbcMs - stepTimeMs)
          : 0;
        charger = {
          chargerActive: active,
          chargerFc0: sView[1],
          chargerFc4: sView[2],
          chargerFbcMs: fbcMs,
          chargerCooldownMs: cooldownMs,
          chargerUseCount: configuredUseCount,
          chargerUseTimeMs: grantedUseTimeMs,
          chargerConfiguredUseTimeMs: configuredFromCore,
          chargerRemainingMs: remainingMs,
          stepTimeMs,
        };
      }
    }
    return {
      driftSlip: view[0] !== 0,
      instantBoostActive: view[1] !== 0,
      instantBoostTimer: view[2],
      instantBoostOpportunityTimer: view[3],
      wallImpactSpeed: view[4],
      groundImpactSpeed: view[5],
      transformActive: view[6] !== 0,
      dualBurst: view[7] !== 0,
      wrongWay: floats >= 9 ? (view[8] < 0 ? null : view[8] !== 0) : null,
      motorcycleVisualRoll: floats >= 10 ? view[9] : 0,
      transformState: typeof ex.rekart_phys_step_transform_state === "function"
        ? toU32(ex.rekart_phys_step_transform_state())
        : null,
      squishMode: typeof ex.rekart_phys_step_mode_decoded === "function"
        ? toU32(ex.rekart_phys_step_mode_decoded())
        : null,
      squishTimerMs: typeof ex.rekart_phys_step_squish_timer_ms === "function"
        ? toU32(ex.rekart_phys_step_squish_timer_ms())
        : null,
      pressLock: typeof ex.rekart_phys_step_press_lock === "function"
        ? toU32(ex.rekart_phys_step_press_lock()) !== 0
        : null,
      ...exceed,
      ...charger,
    };
  }

  /**
   * caller dynamic obstacle triangles are optional. The count is in the
   * scene transport; the floats go into the existing staging buffer.
   * A missing export is fail-closed only when the caller actually supplies a
   * triangle list (older cores can still run with count 0).
   */
  _writeGroundObstacles(count) {
    const ex = this._ex;
    for (const name of [
      "rekart_phys_ground_query_obstacle_ptr",
      "rekart_phys_ground_query_obstacle_triangles",
      "rekart_phys_ground_query_obstacle_stride_floats",
    ]) {
      if (typeof ex[name] !== "function") {
        fail(
          "ground-obstacle",
          `rekart_phys.wasm is missing export ${name} (item obstacle count ${count})`,
        );
      }
    }
    const capacity = toU32(ex.rekart_phys_ground_query_obstacle_triangles());
    const stride = toU32(ex.rekart_phys_ground_query_obstacle_stride_floats());
    if (stride !== REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleStrideFloats) {
      fail(
        "ground-obstacle",
        `obstacle stride ${stride}, expected ${REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleStrideFloats}`,
      );
    }
    if (count > capacity) {
      fail("ground-obstacle", `obstacle count ${count} > capacity ${capacity}`);
    }
    const data = this._groundConfig.itemObstacleTriangles;
    if (!(data instanceof Float32Array) || data.length !== count * stride) {
      fail("ground-obstacle", "normalized obstacle triangle transport length mismatch");
    }
    const pointer = toU32(ex.rekart_phys_ground_query_obstacle_ptr());
    if (pointer === 0) {
      fail("ground-obstacle", "obstacle staging pointer is 0");
    }
    new Float32Array(ex.memory.buffer, pointer, count * stride).set(data);
  }

  /**
   * Update per-frame animated dynamic obstacle world triangles (and
   * optional 4-float/tri `[vx, vy, vz, pressFlags]` centroid/press metadata)
   * without reloading the full scene/track.
   */
  setGroundObstacles(trianglesFloat32, count, metaFloat32 = null, velFactorFloat32 = null) {
    if (this._disposed || !this._ex) return { ok: false, reason: "disposed" };
    const ex = this._ex;
    const n = count | 0;
    const stride = REKART_PHYS_BACKEND_GROUND_DEFAULTS.itemObstacleStrideFloats;
    if (typeof ex.rekart_phys_step_set_ground_obstacles !== "function" ||
        typeof ex.rekart_phys_ground_query_obstacle_ptr !== "function" ||
        typeof ex.rekart_phys_ground_query_obstacle_triangles !== "function") {
      return { ok: false, reason: "missing-export" };
    }
    const capacity = toU32(ex.rekart_phys_ground_query_obstacle_triangles());
    if (n < 0 || n > capacity) {
      fail("ground-obstacle", `obstacle count ${n} outside 0..${capacity}`);
    }
    if (n > 0) {
      if (!(trianglesFloat32 instanceof Float32Array) || trianglesFloat32.length < n * stride) {
        fail("ground-obstacle", "dynamic obstacle buffer length mismatch");
      }
      const pointer = toU32(ex.rekart_phys_ground_query_obstacle_ptr());
      if (pointer === 0) fail("ground-obstacle", "obstacle staging pointer is 0");
      const slice = trianglesFloat32.length === n * stride
        ? trianglesFloat32
        : trianglesFloat32.subarray(0, n * stride);
      new Float32Array(ex.memory.buffer, pointer, n * stride).set(slice);
      this._groundConfig.itemObstacleTriangles = slice;
    } else {
      this._groundConfig.itemObstacleTriangles = null;
    }
    this._groundConfig.itemObstacleCount = n;
    const status = toU32(ex.rekart_phys_step_set_ground_obstacles(n));
    if (status !== 0) {
      fail("ground-obstacle", `rekart_phys_step_set_ground_obstacles status ${status}`);
    }
    if (typeof ex.rekart_phys_step_set_ground_obstacle_meta === "function" &&
        typeof ex.rekart_phys_ground_query_obstacle_meta_ptr === "function") {
      if (n > 0 && metaFloat32 instanceof Float32Array && metaFloat32.length >= n * 4) {
        const metaPtr = toU32(ex.rekart_phys_ground_query_obstacle_meta_ptr());
        if (metaPtr === 0) fail("ground-obstacle", "obstacle meta pointer is 0");
        const metaSlice = metaFloat32.length === n * 4
          ? metaFloat32
          : metaFloat32.subarray(0, n * 4);
        new Float32Array(ex.memory.buffer, metaPtr, n * 4).set(metaSlice);
        const metaStatus = toU32(ex.rekart_phys_step_set_ground_obstacle_meta(n));
        if (metaStatus !== 0) {
          fail("ground-obstacle", `rekart_phys_step_set_ground_obstacle_meta status ${metaStatus}`);
        }
      } else {
        toU32(ex.rekart_phys_step_set_ground_obstacle_meta(0));
      }
    }
    if (typeof ex.rekart_phys_step_set_ground_obstacle_vel_factor === "function" &&
        typeof ex.rekart_phys_ground_query_obstacle_vel_factor_ptr === "function") {
      if (n > 0 && velFactorFloat32 instanceof Float32Array && velFactorFloat32.length >= n) {
        const vfPtr = toU32(ex.rekart_phys_ground_query_obstacle_vel_factor_ptr());
        if (vfPtr === 0) fail("ground-obstacle", "obstacle velFactor pointer is 0");
        const vfSlice = velFactorFloat32.length === n
          ? velFactorFloat32
          : velFactorFloat32.subarray(0, n);
        new Float32Array(ex.memory.buffer, vfPtr, n).set(vfSlice);
        const vfStatus = toU32(ex.rekart_phys_step_set_ground_obstacle_vel_factor(n));
        if (vfStatus !== 0) {
          fail("ground-obstacle", `rekart_phys_step_set_ground_obstacle_vel_factor status ${vfStatus}`);
        }
      } else {
        toU32(ex.rekart_phys_step_set_ground_obstacle_vel_factor(0));
      }
    }
    return { ok: true, count: n };
  }

  /**
   * Update per-frame animated `movable: true` track-surface triangles.
   * Overridden static mesh indices are skipped in static ray/OBB queries and
   * replaced by these live animated world triangles with their sidecar metadata.
   */
  setMovableTrackTriangles(trianglesFloat32, velFloat32, meshIndicesUint32, count) {
    if (this._disposed || !this._ex) return { ok: false, reason: "disposed" };
    const ex = this._ex;
    const n = count | 0;
    if (typeof ex.rekart_phys_track_query_set_movable !== "function" ||
        typeof ex.rekart_phys_track_query_movable_ptr !== "function" ||
        typeof ex.rekart_phys_track_query_movable_vel_ptr !== "function" ||
        typeof ex.rekart_phys_track_query_movable_mesh_ptr !== "function" ||
        typeof ex.rekart_phys_track_query_movable_capacity !== "function") {
      return { ok: false, reason: "missing-export" };
    }
    const capacity = toU32(ex.rekart_phys_track_query_movable_capacity());
    if (n < 0 || n > capacity) {
      fail("movable-track", `movable track triangle count ${n} outside 0..${capacity}`);
    }
    if (n > 0) {
      if (!(trianglesFloat32 instanceof Float32Array) || trianglesFloat32.length < n * 9) {
        fail("movable-track", "movable track triangles length mismatch");
      }
      if (!(velFloat32 instanceof Float32Array) || velFloat32.length < n * 3) {
        fail("movable-track", "movable track velocity length mismatch");
      }
      if (!(meshIndicesUint32 instanceof Uint32Array) || meshIndicesUint32.length < n) {
        fail("movable-track", "movable track meshIndices length mismatch");
      }
      const triPtr = toU32(ex.rekart_phys_track_query_movable_ptr());
      const velPtr = toU32(ex.rekart_phys_track_query_movable_vel_ptr());
      const meshPtr = toU32(ex.rekart_phys_track_query_movable_mesh_ptr());
      if (triPtr === 0 || velPtr === 0 || meshPtr === 0) {
        fail("movable-track", "movable track buffer pointer unavailable");
      }
      new Float32Array(ex.memory.buffer, triPtr, n * 9).set(
        trianglesFloat32.length === n * 9 ? trianglesFloat32 : trianglesFloat32.subarray(0, n * 9),
      );
      new Float32Array(ex.memory.buffer, velPtr, n * 3).set(
        velFloat32.length === n * 3 ? velFloat32 : velFloat32.subarray(0, n * 3),
      );
      new Uint32Array(ex.memory.buffer, meshPtr, n).set(
        meshIndicesUint32.length === n ? meshIndicesUint32 : meshIndicesUint32.subarray(0, n),
      );
    }
    const status = toU32(ex.rekart_phys_track_query_set_movable(n));
    if (status !== 0) {
      fail("movable-track", `rekart_phys_track_query_set_movable status ${status}`);
    }
    return { ok: true, count: n };
  }

  /**
   * Update per-frame dynamic obstacle event (`<object type='event'/>`,
   * `<gravity value='...'/>`, `<scale value='...'/>`) world triangles and
   * per-object descriptors `[triStart, triCount, flags, gravity, scale]`.
   */
  setEventObjects(trianglesFloat32, triCount, metaFloat32, objCount, options = {}) {
    if (this._disposed || !this._ex) return { ok: false, reason: "disposed" };
    const ex = this._ex;
    const nTris = triCount | 0;
    const nObjs = objCount | 0;
    const resetState = Boolean(options && options.resetState);
    if (typeof ex.rekart_phys_step_set_event_objects !== "function" ||
        typeof ex.rekart_phys_step_event_triangles_ptr !== "function" ||
        typeof ex.rekart_phys_step_event_triangles_capacity !== "function" ||
        typeof ex.rekart_phys_step_event_objects_ptr !== "function" ||
        typeof ex.rekart_phys_step_event_objects_capacity !== "function") {
      return { ok: false, reason: "missing-export" };
    }
    const triCap = toU32(ex.rekart_phys_step_event_triangles_capacity());
    const objCap = toU32(ex.rekart_phys_step_event_objects_capacity());
    const metaStride = typeof ex.rekart_phys_step_event_objects_stride_floats === "function"
      ? toU32(ex.rekart_phys_step_event_objects_stride_floats())
      : 4;
    if (nTris < 0 || nTris > triCap) {
      fail("event-object", `event triangle count ${nTris} outside 0..${triCap}`);
    }
    if (nObjs < 0 || nObjs > objCap) {
      fail("event-object", `event object count ${nObjs} outside 0..${objCap}`);
    }
    if (nObjs > 0 && nTris > 0) {
      if (!(trianglesFloat32 instanceof Float32Array) || trianglesFloat32.length < nTris * 9) {
        fail("event-object", "event triangle buffer length mismatch");
      }
      if (!(metaFloat32 instanceof Float32Array) || metaFloat32.length < nObjs * metaStride) {
        fail("event-object", "event object meta buffer length mismatch");
      }
      const triPtr = toU32(ex.rekart_phys_step_event_triangles_ptr());
      const objPtr = toU32(ex.rekart_phys_step_event_objects_ptr());
      if (triPtr === 0 || objPtr === 0) {
        fail("event-object", "event staging pointer is 0");
      }
      const triSlice = trianglesFloat32.length === nTris * 9
        ? trianglesFloat32
        : trianglesFloat32.subarray(0, nTris * 9);
      const objSlice = metaFloat32.length === nObjs * metaStride
        ? metaFloat32
        : metaFloat32.subarray(0, nObjs * metaStride);
      new Float32Array(ex.memory.buffer, triPtr, nTris * 9).set(triSlice);
      new Float32Array(ex.memory.buffer, objPtr, nObjs * metaStride).set(objSlice);
    }
    const status = toU32(ex.rekart_phys_step_set_event_objects(
      nObjs > 0 && nTris > 0 ? nObjs : 0,
      nObjs > 0 && nTris > 0 ? nTris : 0,
      resetState ? 1 : 0,
    ));
    if (status !== 0) {
      fail("event-object", `rekart_phys_step_set_event_objects status ${status}`);
    }
    return { ok: true, objects: nObjs, triangles: nTris };
  }

  /**
   * Read-only: current live dynamic kart scale `[sx, sy, sz]`
   * in REKART_PHYS Z-up coordinates (default `[1, 1, 1]`).
   */
  kartScale() {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_kart_scale_ptr !== "function" ||
        typeof this._ex.rekart_phys_step_kart_scale_floats !== "function") {
      return [1, 1, 1];
    }
    const floats = toU32(this._ex.rekart_phys_step_kart_scale_floats());
    if (floats < 3) return [1, 1, 1];
    const ptr = toU32(this._ex.rekart_phys_step_kart_scale_ptr());
    if (ptr === 0) return [1, 1, 1];
    const view = new Float32Array(this._ex.memory.buffer, ptr, floats);
    return [view[0], view[1], view[2]];
  }

  /**
   * Read-only diagnostic: current air gravity divisor (default 1.0).
   */
  airGravityDivisor() {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_air_gravity_divisor !== "function") {
      return 1.0;
    }
    return this._ex.rekart_phys_step_air_gravity_divisor();
  }

  /**
   * Read-only diagnostic: number of dynamic obstacle event triggers since reset.
   */
  eventTriggerCount() {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_event_trigger_count !== "function") {
      return 0;
    }
    return toU32(this._ex.rekart_phys_step_event_trigger_count());
  }

  /**
   * Consume the REKART_PHYS dynamic obstacle `press` reset flag.
   */
  consumePressReset() {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_consume_press_reset !== "function") {
      return false;
    }
    return toU32(this._ex.rekart_phys_step_consume_press_reset()) !== 0;
  }

  /**
   * Consume the REKART_PHYS reset / retire grounded
   * reset-surface latch owned by `step.c`.
   */
  consumeResetSurface() {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_consume_reset_surface !== "function") {
      return false;
    }
    return toU32(this._ex.rekart_phys_step_consume_reset_surface()) !== 0;
  }

  /**
   * Lock or unlock step-level motion and track collision during the 1 s
   * respawn hold while keeping course timing alive.
   */
  setResetLock(enabled) {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_set_reset_lock !== "function") {
      return false;
    }
    return toU32(this._ex.rekart_phys_step_set_reset_lock(enabled ? 1 : 0)) !== 0;
  }

  resetLock() {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_reset_lock !== "function") {
      return false;
    }
    return toU32(this._ex.rekart_phys_step_reset_lock()) !== 0;
  }

  /**
   * Course reset entry gauge settlement:
   * - `manualReset === true`: clears wall-gauge arm/rate/pending without
   *   settling drift pending.
   * - `manualReset === false`: settles open drift session into committed gauge,
   *   clears wall_arm_ms, stamps wall_last_ms = time_ms, and arms full wall
   *   payout (1.01f) when committed != cap.
   */
  settleResetGauge(manualReset = false) {
    if (this._disposed || !this._ex ||
        typeof this._ex.rekart_phys_step_settle_reset_gauge !== "function") {
      return false;
    }
    return toU32(this._ex.rekart_phys_step_settle_reset_gauge(manualReset ? 1 : 0)) === 0;
  }

  /* ------------------------------- query ------------------------------- */

  _writeQuery() {
    const ex = this._ex;
    const pointer = toU32(ex.rekart_phys_step_query_ptr());
    const words = toU32(ex.rekart_phys_step_query_words());
    if (words !== REKART_PHYS_STEP_QUERY_WORDS) {
      fail("query-words", `query words ${words}`);
    }
    const currentGeneration = toU32(ex.rekart_phys_track_scene_generation());
    if (currentGeneration !== this._sceneGeneration) {
      fail(
        "query-scene-stale",
        `scene generation ${currentGeneration} != ${this._sceneGeneration}`,
      );
    }
    const u32View = new Uint32Array(ex.memory.buffer, pointer, words);
    const f32View = new Float32Array(ex.memory.buffer, pointer, words);
    u32View.fill(0);
    f32View.fill(0);
    u32View[stepQueryIoIndex("QUERY_MAGIC")] = REKART_PHYS_STEP_QUERY_MAGIC;
    u32View[stepQueryIoIndex("QUERY_FLAGS")] =
      REKART_PHYS_STEP_QUERY_FLAG_ENABLED | REKART_PHYS_STEP_QUERY_FLAG_SOURCE_TRACK;
    u32View[stepQueryIoIndex("QUERY_SCENE_GENERATION")] = this._sceneGeneration;
    u32View[stepQueryIoIndex("QUERY_RESERVED0")] = 0;
    f32View[stepQueryIoIndex("QUERY_COLLISION_SCALE_X")] =
      this._queryContext.collisionScaleX;
    f32View[stepQueryIoIndex("QUERY_COLLISION_SCALE_Y")] =
      this._queryContext.collisionScaleY;
    f32View[stepQueryIoIndex("QUERY_RAY_SCALE_0")] = this._queryContext.f218;
    f32View[stepQueryIoIndex("QUERY_RAY_SCALE_1")] = this._queryContext.f21C;
    f32View[stepQueryIoIndex("QUERY_RAY_SCALE_2")] = this._queryContext.f220;
    const status = toU32(ex.rekart_phys_step_load_query());
    if (status !== 0) fail("query-load", `rekart_phys_step_load_query status ${status}`);
    if (toU32(ex.rekart_phys_step_query_active()) !== 1) {
      fail("query-inactive", "rekart_phys_step_query_active() != 1");
    }
    this._queryWrittenGen = this._sceneGeneration;
  }

  /* ----------------------- fast headless stepping ---------------------- */

  _invalidateFastCache() {
    this._stepFrameMaterialized = true;
    this._hasLiveRkstFrame = false;
    this._fastCallerActive = false;
    this._queryWrittenGen = -1;
    this._cachedMemBuf = null;
    this._cachedF32 = null;
    this._cachedU32 = null;
    this._fastPtrs = null;
  }

  _refreshTrackFastMeta() {
    const ex = this._ex;
    if (!ex) {
      this._trackMirrorCached = false;
      this._railGraphAvailCached = false;
      this._railGraphCountCached = 0;
      return;
    }
    this._trackMirrorCached =
      typeof ex.rekart_phys_track_transform_mirror === "function" &&
      toU32(ex.rekart_phys_track_transform_mirror()) === 1;
    const graphAvail =
      typeof ex.rekart_phys_rail_graph_available === "function" &&
      toU32(ex.rekart_phys_rail_graph_available()) === 1;
    this._railGraphAvailCached = graphAvail;
    this._railGraphCountCached =
      graphAvail && typeof ex.rekart_phys_rail_element_count === "function"
        ? toU32(ex.rekart_phys_rail_element_count())
        : 0;
  }

  _ensureFastViews() {
    const ex = this._ex;
    if (!this._fastPtrs) {
      const hasPlayFx =
        typeof ex.rekart_phys_step_play_fx_ptr === "function" &&
        typeof ex.rekart_phys_step_play_fx_floats === "function" &&
        toU32(ex.rekart_phys_step_play_fx_floats()) >= 8;
      const hasExceed =
        typeof ex.rekart_phys_step_exceed_ptr === "function" &&
        typeof ex.rekart_phys_step_exceed_floats === "function" &&
        toU32(ex.rekart_phys_step_exceed_floats()) >= 10;
      const hasSlotConsume =
        typeof ex.rekart_phys_step_slot_consume_ptr === "function" &&
        typeof ex.rekart_phys_step_slot_consume_floats === "function" &&
        toU32(ex.rekart_phys_step_slot_consume_floats()) >= 8;
      const slotConsumeFloats = hasSlotConsume
        ? toU32(ex.rekart_phys_step_slot_consume_floats())
        : 0;
      this._fastPtrs = {
        scenePtr: toU32(ex.rekart_phys_step_scene_ptr()),
        inputPtr: toU32(ex.rekart_phys_input_active_frame_ptr()),
        statePtr: toU32(ex.rekart_phys_step_state_ptr()),
        configPtr: toU32(ex.rekart_phys_step_config_ptr()),
        configWord: toU32(ex.rekart_phys_step_config_ptr()) >>> 2,
        queryPtr: toU32(ex.rekart_phys_step_query_ptr()),
        snapPtr: toU32(ex.rekart_phys_step_snapshot_ptr()),
        wirePtr: toU32(ex.rekart_phys_step_wire_ptr()),
        wireWord: toU32(ex.rekart_phys_step_wire_ptr()) >>> 2,
        wireBytes: toU32(ex.rekart_phys_step_wire_bytes()),
        hasPlayFx,
        hasExceed,
        hasSlotConsume,
        slotConsumeFloats,
        hasSteerKeys: typeof ex.rekart_phys_step_set_steer_keys === "function",
        hasActionEvents:
          typeof ex.rekart_phys_step_begin_action_events === "function" &&
          typeof ex.rekart_phys_step_clear_action_events === "function" &&
          typeof ex.rekart_phys_step_push_action_event === "function",
        hasExceedInput: typeof ex.rekart_phys_step_set_exceed_input === "function",
        hasGaugeItems: typeof ex.rekart_phys_step_gauge_items === "function",
        hasTransformState: typeof ex.rekart_phys_step_transform_state === "function",
        hasRailCurElem: typeof ex.rekart_phys_rail_current_element === "function",
        hasRailElemArc:
          typeof ex.rekart_phys_rail_element_path_length === "function" &&
          typeof ex.rekart_phys_rail_element_project_arc === "function",
      };
    }
    if (this._cachedMemBuf !== ex.memory.buffer) {
      const buf = ex.memory.buffer;
      this._cachedMemBuf = buf;
      this._cachedF32 = new Float32Array(buf);
      this._cachedU32 = new Uint32Array(buf);
    }
  }

  _ensurePublishedFrame() {
    if (!this._stepFrameMaterialized && this._hasLiveRkstFrame && !this._disposed && this._ex) {
      this._stepFrameMaterialized = true;
      this._publishStepFrame();
    }
  }

  isTrackMirrored() {
    return this._trackMirrorCached;
  }

  /**
   * Continuous normalized per-lap progress [0, 1] from the active official
   * rail graph: `(elementId + clamp(projectArc / elementLength, 0, 1)) / count`.
   * Single truth shared by `stepFast()`, `arena-engine-adapter.js`, and
   * `race-replay-schema.js:resolveBackendLapProgress()`.
   */
  computeRailLapProgress(position = null, finished = false, elementId = null) {
    if (this._disposed || !this._ex) return undefined;
    if (!this._railGraphAvailCached || !(this._railGraphCountCached > 0)) return undefined;
    const ex = this._ex;
    let elemId = elementId;
    if (!Number.isInteger(elemId) || elemId < 0) {
      if (typeof ex.rekart_phys_rail_current_element !== "function") return undefined;
      const cur = ex.rekart_phys_rail_current_element() >>> 0;
      if (cur === 0xFFFFFFFF) return undefined;
      elemId = cur;
    }
    if (elemId < 0 || elemId >= this._railGraphCountCached) return undefined;
    if (finished) return 1.0;
    let elemFrac = 0;
    if (
      Array.isArray(position) && position.length >= 3 &&
      typeof ex.rekart_phys_rail_element_path_length === "function" &&
      typeof ex.rekart_phys_rail_element_project_arc === "function"
    ) {
      const px = Number(position[0]);
      const py = Number(position[1]);
      const pz = Number(position[2]);
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        const elemLen = ex.rekart_phys_rail_element_path_length(elemId);
        if (Number.isFinite(elemLen) && elemLen > 1e-6) {
          const elemArc = ex.rekart_phys_rail_element_project_arc(elemId, px, py, pz);
          if (Number.isFinite(elemArc)) {
            elemFrac = Math.max(0, Math.min(1, elemArc / elemLen));
          }
        }
      }
    }
    return Math.max(0, Math.min(0.9999, (elemId + elemFrac) / this._railGraphCountCached));
  }

  canStepFast() {
    return (
      !this._disposed &&
      this._ex !== null &&
      this._health.ok &&
      this._fail === null &&
      this._hasLiveRkstFrame
    );
  }

  /**
   * Zero-allocation headless physics step reading/writing the versioned RKST v3
   * wire and typed config struct directly in WASM linear memory. Preserves exact
   * 0-ULP parity with `step()` and lazily materializes full legacy/RKST objects
   * if any caller later invokes `snapshot()`, `lastStep()`, `aiTelemetry()`,
   * `health()`, `respawn()`, or `diagnostics()`.
   */
  stepFast(wholeMs, input, { extras = null } = {}) {
    if (this._disposed) throw new PhysicsBackendError("disposed", "backend disposed");
    const ex = this._ex;
    if (!ex) throw new PhysicsBackendError("not-initialized", "backend has no wasm instance");
    if (!this._health.ok) {
      throw new PhysicsBackendError(
        "backend-unhealthy",
        `rekart_phys backend is not healthy: ${this._health.fallbackReason || "unknown"}`,
      );
    }
    if (!Number.isInteger(wholeMs) || wholeMs < 0 || wholeMs > 500) {
      throw new PhysicsBackendError(
        "dt-invalid",
        "step(wholeMs): integer 0..500 required (already accumulated whole)",
      );
    }
    if (wholeMs === 0) return null;
    if (!this._hasLiveRkstFrame || this._fail !== null) {
      throw new PhysicsBackendError("fast-step-unavailable", "stepFast requires a live RKST frame without fault injection");
    }

    try {
      this._input = input;
      this._ensureFastViews();
      const ptrs = this._fastPtrs;
      let f32 = this._cachedF32;
      let u32 = this._cachedU32;
      const cfgW = ptrs.configWord;
      const wireW = ptrs.wireWord;

      if (u32[cfgW] !== CONFIG_MAGIC) {
        fail("config-magic", "rekart_phys_step_config magic is not RKCF");
      }

      /* 1. Commit input using precomputed numeric field IDs (zero string lookup). */
      const begin = ex.rekart_phys_input_begin_frame(wholeMs, input.finished ? 1 : 0) >>> 0;
      if (begin !== 0) fail("input-begin", `rekart_phys_input_begin_frame status ${begin}`);
      if ((ex.rekart_phys_input_set_flag(FAST_INPUT_THROTTLE, input.throttle ? 1 : 0) >>> 0) !== 0) {
        fail("input-set", "rekart_phys_input_set_flag THROTTLE failed");
      }
      if ((ex.rekart_phys_input_set_flag(FAST_INPUT_REVERSE, input.reverse ? 1 : 0) >>> 0) !== 0) {
        fail("input-set", "rekart_phys_input_set_flag REVERSE failed");
      }
      if ((ex.rekart_phys_input_set_flag(FAST_INPUT_DRIFT, input.drift ? 1 : 0) >>> 0) !== 0) {
        fail("input-set", "rekart_phys_input_set_flag DRIFT failed");
      }
      if (input.boost !== null && input.boost !== undefined) {
        if ((ex.rekart_phys_input_set_flag(FAST_INPUT_BOOST, input.boost ? 1 : 0) >>> 0) !== 0) {
          fail("input-set", "rekart_phys_input_set_flag BOOST failed");
        }
      }
      if ((ex.rekart_phys_input_set_number(FAST_INPUT_STEER, input.steer) >>> 0) !== 0) {
        fail("input-set", "rekart_phys_input_set_number STEER failed");
      }
      if (ptrs.hasSteerKeys) {
        if (input.leftDown !== null && input.leftDown !== undefined ||
            input.rightDown !== null && input.rightDown !== undefined) {
          ex.rekart_phys_step_set_steer_keys(1, input.leftDown ? 1 : 0, input.rightDown ? 1 : 0);
        } else {
          ex.rekart_phys_step_set_steer_keys(0, 0, 0);
        }
      }
      if (ptrs.hasExceedInput) {
        ex.rekart_phys_step_set_exceed_input(input.exceed ? 1 : 0);
      }
      if (input.actionEvents !== undefined && input.actionEvents !== null) {
        const normalizedEvents = this._normalizeActionEvents(input.actionEvents);
        this._stageActionEvents(ex, normalizedEvents);
      } else if (ptrs.hasActionEvents) {
        ex.rekart_phys_step_clear_action_events();
      }
      const commit = ex.rekart_phys_input_commit_frame() >>> 0;
      if (commit !== 0) fail("input-commit", `rekart_phys_input_commit_frame status ${commit}`);

      /* 2. Sync live caller config directly from previous RKST v3 wire (0-ULP match to legacySnapshotToCallerData). */
      const prx = f32[wireW + RKST_L_RIGHT.payloadWordOffset];
      const pry = f32[wireW + RKST_L_RIGHT.payloadWordOffset + 1];
      const prz = f32[wireW + RKST_L_RIGHT.payloadWordOffset + 2];
      const pux = f32[wireW + RKST_L_UP.payloadWordOffset];
      const puy = f32[wireW + RKST_L_UP.payloadWordOffset + 1];
      const puz = f32[wireW + RKST_L_UP.payloadWordOffset + 2];
      const pfx = f32[wireW + RKST_L_FORWARD.payloadWordOffset];
      const pfy = f32[wireW + RKST_L_FORWARD.payloadWordOffset + 1];
      const pfz = f32[wireW + RKST_L_FORWARD.payloadWordOffset + 2];
      const pvx = f32[wireW + RKST_L_VELOCITY.payloadWordOffset];
      const pvy = f32[wireW + RKST_L_VELOCITY.payloadWordOffset + 1];
      const pvz = f32[wireW + RKST_L_VELOCITY.payloadWordOffset + 2];
      const pGrounded = f32[wireW + RKST_L_GROUNDED.payloadWordOffset] !== 0 ? 1 : 0;

      const len2 = Math.fround(
        Math.fround(Math.fround(pvx * pvx) + Math.fround(pvy * pvy)) +
        Math.fround(pvz * pvz),
      );
      const speedKmhPrev = Math.fround(Math.fround(Math.sqrt(len2)) * FAST_F32_3P6);

      f32[cfgW + CFG_W_SPEED_KMH] = speedKmhPrev;
      f32[cfgW + CFG_W_DRIVE_X] = pry * puz - prz * puy;
      f32[cfgW + CFG_W_DRIVE_Y] = prz * pux - prx * puz;
      f32[cfgW + CFG_W_DRIVE_Z] = prx * puy - pry * pux;
      f32[cfgW + CFG_W_CONTACT_X] = pux;
      f32[cfgW + CFG_W_CONTACT_Y] = puy;
      f32[cfgW + CFG_W_CONTACT_Z] = puz;
      f32[cfgW + CFG_W_B2W_00] = prx;
      f32[cfgW + CFG_W_B2W_00 + 1] = -pfx;
      f32[cfgW + CFG_W_B2W_00 + 2] = pux;
      f32[cfgW + CFG_W_B2W_00 + 3] = pry;
      f32[cfgW + CFG_W_B2W_00 + 4] = -pfy;
      f32[cfgW + CFG_W_B2W_00 + 5] = puy;
      f32[cfgW + CFG_W_B2W_00 + 6] = prz;
      f32[cfgW + CFG_W_B2W_00 + 7] = -pfz;
      f32[cfgW + CFG_W_B2W_00 + 8] = puz;
      u32[cfgW + CFG_W_GROUNDED] = pGrounded;

      if (!this._fastCallerActive) {
        this._fastCallerActive = true;
        for (let i = 0; i < REKART_PHYS_BACKEND_LIVE_CALLER_FIELDS.length; i++) {
          this._present.add(REKART_PHYS_BACKEND_LIVE_CALLER_FIELDS[i]);
        }
        this._present.add("GROUNDED");
      }

      /* 3. Optional extras & query generation guard. */
      const extrasPointer = extras !== null ? this._writeExtrasObject(extras) : 0;
      const currentGen = ex.rekart_phys_track_scene_generation() >>> 0;
      if (currentGen !== this._sceneGeneration) {
        fail("query-scene-stale", `scene generation ${currentGen} != ${this._sceneGeneration}`);
      }
      if (this._queryWrittenGen !== this._sceneGeneration) {
        this._writeQuery();
      }

      /* 4. Step WASM physics + encode versioned RKST v3 wire in WASM linear memory. */
      const status = ex.rekart_phys_step_frame_query(
        ptrs.scenePtr,
        ptrs.inputPtr,
        wholeMs,
        ptrs.statePtr,
        ptrs.configPtr,
        ptrs.queryPtr,
        extrasPointer,
        ptrs.snapPtr,
      ) >>> 0;
      this._health.lastStepStatus = status;
      if (status !== 0) {
        throw new PhysicsBackendError(
          `step-status-${status}`,
          `rekart_phys_step_frame_query status ${status}`,
        );
      }
      const encode = ex.rekart_phys_step_encode(
        ptrs.snapPtr,
        ptrs.wirePtr,
        ptrs.wireBytes,
      ) >>> 0;
      this._health.lastEncodeStatus = encode;
      if (encode !== 0) {
        throw new PhysicsBackendError(
          `encode-status-${encode}`,
          `rekart_phys_step_encode status ${encode}`,
        );
      }

      if (this._cachedMemBuf !== ex.memory.buffer) {
        this._ensureFastViews();
        f32 = this._cachedF32;
        u32 = this._cachedU32;
      }

      /* 5. Validate RKST v3 wire header (4 integer checks) and extract fields directly. */
      if (u32[wireW] !== REKART_PHYS_STEP_SNAPSHOT_MAGIC_U32 ||
          (u32[wireW + 1] >>> 16) !== REKART_PHYS_STEP_SNAPSHOT_VERSION ||
          u32[wireW + 2] !== REKART_PHYS_STEP_SNAPSHOT_V3_FIELD_COUNT ||
          u32[wireW + 3] !== REKART_PHYS_STEP_SNAPSHOT_V3_COMPONENT_COUNT) {
        const hdrInfo =
          `magic=0x${(u32[wireW] >>> 0).toString(16)} ` +
          `abi=${u32[wireW + 1] & 0xffff} ver=${u32[wireW + 1] >>> 16} ` +
          `fields=${u32[wireW + 2] >>> 0} comps=${u32[wireW + 3] >>> 0}`;
        throw new PhysicsBackendError(
          "decode",
          `RKST v3 wire header mismatch in stepFast (${hdrInfo})`,
        );
      }

      this._stepFrameMaterialized = false;
      this._hasLiveRkstFrame = true;
      this._health.query.enabled = true;
      this._health.query.reason = "stepped";

      const pRaceTime = (u32[wireW + RKST_L_COURSE_RACE_TIME_MS.presenceHeaderWord] & RKST_L_COURSE_RACE_TIME_MS.presenceMask) !== 0;
      const timeMs = pRaceTime
        ? f32[wireW + RKST_L_COURSE_RACE_TIME_MS.payloadWordOffset]
        : f32[wireW + RKST_L_TIME_MS.payloadWordOffset];

      const posBase = wireW + RKST_L_POSITION.payloadWordOffset;
      const oriBase = wireW + RKST_L_ORIENTATION.payloadWordOffset;
      const velBase = wireW + RKST_L_VELOCITY.payloadWordOffset;
      const angBase = wireW + RKST_L_ANGULAR_VELOCITY.payloadWordOffset;
      const fwdBase = wireW + RKST_L_FORWARD.payloadWordOffset;
      const rgtBase = wireW + RKST_L_RIGHT.payloadWordOffset;
      const upBase = wireW + RKST_L_UP.payloadWordOffset;

      const vx = f32[velBase], vy = f32[velBase + 1], vz = f32[velBase + 2];
      const fx = f32[fwdBase], fy = f32[fwdBase + 1], fz = f32[fwdBase + 2];
      const rx = f32[rgtBase], ry = f32[rgtBase + 1], rz = f32[rgtBase + 2];
      const ux = f32[upBase], uy = f32[upBase + 1], uz = f32[upBase + 2];
      const speedMps = f32[wireW + RKST_L_SPEED.payloadWordOffset];

      const pGaugeComm = (u32[wireW + RKST_L_GAUGE_COMMITTED.presenceHeaderWord] & RKST_L_GAUGE_COMMITTED.presenceMask) !== 0;
      const pGaugePend = (u32[wireW + RKST_L_GAUGE_PENDING.presenceHeaderWord] & RKST_L_GAUGE_PENDING.presenceMask) !== 0;
      const driftGaugeCommitted = pGaugeComm ? (f32[wireW + RKST_L_GAUGE_COMMITTED.payloadWordOffset] || 0) : 0;
      const driftGaugePending = pGaugePend ? (f32[wireW + RKST_L_GAUGE_PENDING.payloadWordOffset] || 0) : 0;
      let driftGauge = 0;
      if (pGaugeComm && pGaugePend) {
        const cap = this._kart ? this._kart.driftMaxGauge : 3710;
        const sum = driftGaugeCommitted + driftGaugePending;
        driftGauge = sum < cap ? sum : cap;
      }

      const nitroSlots = ptrs.hasGaugeItems ? (ex.rekart_phys_step_gauge_items() >>> 0) : 0;

      const pActState = (u32[wireW + RKST_L_BOOST_ACTION_STATE.presenceHeaderWord] & RKST_L_BOOST_ACTION_STATE.presenceMask) !== 0;
      const actionState = pActState ? (f32[wireW + RKST_L_BOOST_ACTION_STATE.payloadWordOffset] >>> 0) : 0;
      const pBoostActive = (u32[wireW + RKST_L_BOOST_ACTIVE.presenceHeaderWord] & RKST_L_BOOST_ACTIVE.presenceMask) !== 0;
      const boostActive = pBoostActive && f32[wireW + RKST_L_BOOST_ACTIVE.payloadWordOffset] !== 0;
      const pBoostRem = (u32[wireW + RKST_L_BOOST_REMAINING_MS.presenceHeaderWord] & RKST_L_BOOST_REMAINING_MS.presenceMask) !== 0;
      const boostRemainingMs = pBoostRem ? f32[wireW + RKST_L_BOOST_REMAINING_MS.payloadWordOffset] : 0;
      const transformState = ptrs.hasTransformState ? (ex.rekart_phys_step_transform_state() >>> 0) : 0;

      const pfxW = ptrs.hasPlayFx ? ((ex.rekart_phys_step_play_fx_ptr() >>> 0) >>> 2) : -1;
      let drifting = false;
      let miniBoostWindowS = 0;
      let miniBoostActiveS = 0;
      let dualBoostActive = false;
      let transformActive = false;
      if (pfxW > 0) {
        drifting = f32[pfxW] !== 0;
        miniBoostActiveS = f32[pfxW + 2] || 0;
        miniBoostWindowS = f32[pfxW + 3] || 0;
        transformActive = f32[pfxW + 6] !== 0;
        dualBoostActive = f32[pfxW + 7] !== 0;
      } else {
        if ((u32[wireW + RKST_L_DRIFT_STATE.presenceHeaderWord] & RKST_L_DRIFT_STATE.presenceMask) !== 0) {
          const ds = f32[wireW + RKST_L_DRIFT_STATE.payloadWordOffset];
          drifting = ds === 2 || ds === 3;
        }
        if ((u32[wireW + RKST_L_BOOST_TRANSFORM_ACTIVE.presenceHeaderWord] & RKST_L_BOOST_TRANSFORM_ACTIVE.presenceMask) !== 0) {
          transformActive =
            f32[wireW + RKST_L_BOOST_TRANSFORM_ACTIVE.payloadWordOffset] !== 0 &&
            actionState >= 1 &&
            actionState <= 11 &&
            actionState !== 2;
        }
      }

      const pWallCnt = (u32[wireW + RKST_L_WALL_CONTACTS.presenceHeaderWord] & RKST_L_WALL_CONTACTS.presenceMask) !== 0;
      const wallContactCount = pWallCnt ? f32[wireW + RKST_L_WALL_CONTACTS.payloadWordOffset] : 0;
      const pWallEvt = (u32[wireW + RKST_L_WALL_EVENT_FIRED.presenceHeaderWord] & RKST_L_WALL_EVENT_FIRED.presenceMask) !== 0;
      const wallContact = (pWallEvt && f32[wireW + RKST_L_WALL_EVENT_FIRED.payloadWordOffset] !== 0) || wallContactCount > 0;

      const pSurfCode = (u32[wireW + RKST_L_SURFACE_LAST_CODE.presenceHeaderWord] & RKST_L_SURFACE_LAST_CODE.presenceMask) !== 0;
      const groundSurfaceCode = pSurfCode ? f32[wireW + RKST_L_SURFACE_LAST_CODE.payloadWordOffset] : 0;
      const pSurfKind = (u32[wireW + RKST_L_SURFACE_LAST_KIND.presenceHeaderWord] & RKST_L_SURFACE_LAST_KIND.presenceMask) !== 0;
      const groundEventKind = pSurfKind ? f32[wireW + RKST_L_SURFACE_LAST_KIND.payloadWordOffset] : 0;
      const pSteer = (u32[wireW + RKST_L_STEER_ANGLE_RAD.presenceHeaderWord] & RKST_L_STEER_ANGLE_RAD.presenceMask) !== 0;
      const steerAngleRad = pSteer ? f32[wireW + RKST_L_STEER_ANGLE_RAD.payloadWordOffset] : 0;

      let exceedActive = false;
      let exceedGauge = 0;
      let exceedUsable = false;
      const exW = ptrs.hasExceed ? ((ex.rekart_phys_step_exceed_ptr() >>> 0) >>> 2) : -1;
      if (exW > 0) {
        exceedActive = f32[exW] !== 0;
        const eg = f32[exW + 1];
        exceedGauge = Number.isFinite(eg) ? eg : 0;
        exceedUsable = f32[exW + 4] !== 0;
      }

      let chargerActive = false;
      let chargerRemainingMs = 0;
      let chargerCount = 0;
      const scW = ptrs.hasSlotConsume ? ((ex.rekart_phys_step_slot_consume_ptr() >>> 0) >>> 2) : -1;
      if (scW > 0) {
        chargerActive = f32[scW] !== 0;
        const fc4 = f32[scW + 2];
        chargerCount = Number.isFinite(fc4) && fc4 > 0 ? Math.trunc(fc4) : 0;
        const fbcMs = Number.isFinite(f32[scW + 7]) ? f32[scW + 7] : 0;
        const stepTimeMs = ptrs.slotConsumeFloats >= 13 && Number.isFinite(f32[scW + 12]) ? f32[scW + 12] : null;
        if (chargerActive && stepTimeMs !== null && fbcMs > stepTimeMs) {
          chargerRemainingMs = Math.max(0, fbcMs - stepTimeMs);
        }
      }

      const pLap = (u32[wireW + RKST_L_COURSE_LAP.presenceHeaderWord] & RKST_L_COURSE_LAP.presenceMask) !== 0;
      const lap = pLap ? f32[wireW + RKST_L_COURSE_LAP.payloadWordOffset] : 0;
      const pFin = (u32[wireW + RKST_L_COURSE_FINISHED.presenceHeaderWord] & RKST_L_COURSE_FINISHED.presenceMask) !== 0;
      const finished = pFin && f32[wireW + RKST_L_COURSE_FINISHED.payloadWordOffset] !== 0;
      const pRel = (u32[wireW + RKST_L_COURSE_RELEASED.presenceHeaderWord] & RKST_L_COURSE_RELEASED.presenceMask) !== 0;
      const released = pRel && f32[wireW + RKST_L_COURSE_RELEASED.payloadWordOffset] !== 0;

      let courseElementId = -1;
      if (ptrs.hasRailCurElem) {
        const cur = ex.rekart_phys_rail_current_element() >>> 0;
        if (cur !== 0xFFFFFFFF) courseElementId = cur;
      }

      let lapProgress = 0;
      if (this._railGraphAvailCached && this._railGraphCountCached > 0 && courseElementId >= 0) {
        if (finished) {
          lapProgress = 1.0;
        } else {
          let elemFrac = 0;
          if (ptrs.hasRailElemArc && courseElementId < this._railGraphCountCached) {
            const elemLen = ex.rekart_phys_rail_element_path_length(courseElementId);
            if (Number.isFinite(elemLen) && elemLen > 1e-6) {
              const elemArc = ex.rekart_phys_rail_element_project_arc(
                courseElementId,
                f32[posBase] || 0,
                f32[posBase + 1] || 0,
                f32[posBase + 2] || 0,
              );
              if (Number.isFinite(elemArc)) {
                elemFrac = Math.max(0, Math.min(1, elemArc / elemLen));
              }
            }
          }
          lapProgress = Math.max(
            0,
            Math.min(0.9999, (courseElementId + elemFrac) / this._railGraphCountCached),
          );
        }
      } else if ((u32[wireW + RKST_L_COURSE_ADVANCE.presenceHeaderWord] & RKST_L_COURSE_ADVANCE.presenceMask) !== 0) {
        lapProgress = f32[wireW + RKST_L_COURSE_ADVANCE.payloadWordOffset];
      }

      return {
        stepDtMs: wholeMs,
        timeMs: timeMs || 0,
        position: [f32[posBase] || 0, f32[posBase + 1] || 0, f32[posBase + 2] || 0],
        orientation: [f32[oriBase] || 0, f32[oriBase + 1] || 0, f32[oriBase + 2] || 0, f32[oriBase + 3] || 0],
        velocity: [vx || 0, vy || 0, vz || 0],
        angularVelocity: [f32[angBase] || 0, f32[angBase + 1] || 0, f32[angBase + 2] || 0],
        forward: [fx || 0, fy || 0, fz || 0],
        right: [rx || 0, ry || 0, rz || 0],
        up: [ux || 0, uy || 0, uz || 0],
        forwardSpeed: (vx * fx + vy * fy + vz * fz) || 0,
        lateralSpeed: (vx * rx + vy * ry + vz * rz) || 0,
        speedKmh: (speedMps * 3.6) || 0,
        grounded: f32[wireW + RKST_L_GROUNDED.payloadWordOffset] !== 0,
        drifting,
        driftSlipActive: drifting,
        driftGauge: driftGauge || 0,
        driftGaugeCommitted: driftGaugeCommitted || 0,
        driftGaugePending: driftGaugePending || 0,
        nitroSlots,
        actionState,
        boostActive,
        boostRemainingMs: boostRemainingMs || 0,
        transformActive,
        transformState,
        miniBoostReady: miniBoostWindowS > 0,
        miniBoostWindowMs: miniBoostWindowS > 0 ? miniBoostWindowS * 1000 : 0,
        miniBoostActiveMs: miniBoostActiveS > 0 ? miniBoostActiveS * 1000 : 0,
        dualBoostActive,
        wallContact,
        wallContactCount: wallContactCount || 0,
        groundSurfaceCode: groundSurfaceCode || 0,
        groundEventKind: groundEventKind || 0,
        courseElementId,
        steerAngleRad: steerAngleRad || 0,
        exceedGauge: exceedGauge || 0,
        exceedActive,
        exceedUsable,
        chargerActive,
        chargerRemainingMs: chargerRemainingMs || 0,
        chargerCount,
        lap: lap || 0,
        lapProgress: lapProgress || 0,
        finished,
        released,
      };
    } catch (error) {
      const wrapped = error instanceof PhysicsBackendError
        ? error
        : new PhysicsBackendError("step-failed", String(error && error.message || error));
      this._markFailure(wrapped);
      throw wrapped;
    }
  }

  /* ------------------------------ input -------------------------------- */

  _normalizeInput(input) {
    if (!isPlainObject(input)) fail("input-invalid", "setInput: plain object required");
    for (const key of ["throttle", "reverse", "drift"]) {
      if (typeof input[key] !== "boolean") {
        fail("input-invalid", `setInput.${key}: boolean required`);
      }
    }
    if (!isFiniteNumber(input.steer) || input.steer < -1 || input.steer > 1) {
      fail("input-invalid", "setInput.steer: finite number in [-1,1] required");
    }
    if (typeof input.finished !== "boolean") {
      fail("input-invalid", "setInput.finished: boolean required");
    }
    for (const key of ["boost", "exceed", "respawn", "heldInputFlag", "leftDown", "rightDown"]) {
      if (input[key] !== undefined && typeof input[key] !== "boolean") {
        fail("input-invalid", `setInput.${key}: boolean required when present`);
      }
    }
    if (input.source !== undefined && typeof input.source !== "string") {
      fail("input-invalid", "setInput.source: string required when present");
    }
    const actionEvents = input.actionEvents === undefined
      ? null
      : this._normalizeActionEvents(input.actionEvents);
    return {
      throttle: input.throttle,
      reverse: input.reverse,
      steer: input.steer,
      drift: input.drift,
      leftDown: input.leftDown === undefined ? null : input.leftDown,
      rightDown: input.rightDown === undefined ? null : input.rightDown,
      /* boost is the Ctrl/touch nitro input mirror. The step consumes
       * its rising edge through the action-5 grant gates; respawn/heldInputFlag
       * remain provider/diagnostic fields. */
      boost: input.boost === undefined ? null : input.boost,
      exceed: !!input.exceed,
      respawn: input.respawn === undefined ? null : input.respawn,
      heldInputFlag: input.heldInputFlag === undefined ? null : input.heldInputFlag,
      finished: input.finished,
      source: input.source === undefined ? null : input.source,
      actionEvents,
    };
  }

  _normalizeActionEvents(events) {
    if (!Array.isArray(events)) {
      fail("input-invalid", "setInput.actionEvents: array required when present");
    }
    if (events.length > ACTION_EVENT_QUEUE_CAP) {
      fail(
        "action-events-overflow",
        `setInput.actionEvents: length ${events.length} exceeds cap ${ACTION_EVENT_QUEUE_CAP}`,
      );
    }
    const out = new Array(events.length);
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (!isPlainObject(ev)) {
        fail("input-invalid", `setInput.actionEvents[${i}]: plain object required`);
      }
      if (!Number.isInteger(ev.action) || !VALID_ACTION_EVENT_IDS.has(ev.action)) {
        fail("input-invalid", `setInput.actionEvents[${i}].action: valid action id required`);
      }
      if (typeof ev.down !== "boolean") {
        fail("input-invalid", `setInput.actionEvents[${i}].down: boolean required`);
      }
      let hasTimeMs = false;
      let timeMs = 0;
      if (ev.timeMs !== undefined && ev.timeMs !== null) {
        if (!Number.isInteger(ev.timeMs) || ev.timeMs < 0 || ev.timeMs > 0xFFFFFFFF) {
          fail("input-invalid", `setInput.actionEvents[${i}].timeMs: non-negative u32 required`);
        }
        hasTimeMs = true;
        timeMs = ev.timeMs;
      }
      out[i] = { action: ev.action, down: ev.down, hasTimeMs, timeMs };
    }
    return out;
  }

  _stageActionEvents(ex, actionEvents) {
    const supported =
      typeof ex.rekart_phys_step_begin_action_events === "function" &&
      typeof ex.rekart_phys_step_clear_action_events === "function" &&
      typeof ex.rekart_phys_step_push_action_event === "function";
    if (!supported) {
      if (actionEvents !== null) {
        fail("action-events-unsupported", "wasm build does not export action event queue");
      }
      return;
    }
    if (actionEvents === null) {
      ex.rekart_phys_step_clear_action_events();
      return;
    }
    const beginSt = toU32(ex.rekart_phys_step_begin_action_events());
    if (beginSt !== 0) {
      fail("action-events-begin", `rekart_phys_step_begin_action_events status ${beginSt}`);
    }
    for (let i = 0; i < actionEvents.length; i += 1) {
      const ev = actionEvents[i];
      const pushSt = toU32(
        ex.rekart_phys_step_push_action_event(
          ev.action,
          ev.down ? 1 : 0,
          ev.hasTimeMs ? 1 : 0,
          ev.timeMs,
        ),
      );
      if (pushSt !== 0) {
        fail("action-events-push", `rekart_phys_step_push_action_event[${i}] status ${pushSt}`);
      }
    }
  }

  setInput(input) {
    this._input = this._normalizeInput(input);
  }

  _commitInput(wholeMs) {
    const ex = this._ex;
    const input = this._input;
    if (!input) fail("input-missing", "step() requires setInput() first");
    const begin = toU32(ex.rekart_phys_input_begin_frame(wholeMs, input.finished ? 1 : 0));
    if (begin !== 0) fail("input-begin", `rekart_phys_input_begin_frame status ${begin}`);
    const setFlag = (name, value) => {
      const status = toU32(ex.rekart_phys_input_set_flag(inputFieldId(name), value ? 1 : 0));
      if (status !== 0) fail("input-set", `rekart_phys_input_set_flag ${name} status ${status}`);
    };
    setFlag("REKART_PHYS_INPUT_PRESENT_THROTTLE", input.throttle);
    setFlag("REKART_PHYS_INPUT_PRESENT_REVERSE", input.reverse);
    setFlag("REKART_PHYS_INPUT_PRESENT_DRIFT", input.drift);
    /* the app supplies Ctrl/touch nitro as `boost`; stage its presence
     * so the C step can consume the rising edge. Null stays absent. */
    if (input.boost !== null) {
      setFlag("REKART_PHYS_INPUT_PRESENT_BOOST", input.boost);
    }
    const steerStatus = toU32(
      ex.rekart_phys_input_set_number(inputFieldId("REKART_PHYS_INPUT_PRESENT_STEER"), input.steer),
    );
    if (steerStatus !== 0) {
      fail("input-set", `rekart_phys_input_set_number STEER status ${steerStatus}`);
    }
    if (typeof ex.rekart_phys_step_set_steer_keys === "function") {
      if (input.leftDown !== null || input.rightDown !== null) {
        ex.rekart_phys_step_set_steer_keys(1, input.leftDown ? 1 : 0, input.rightDown ? 1 : 0);
      } else {
        ex.rekart_phys_step_set_steer_keys(0, 0, 0);
      }
    }
    if (typeof ex.rekart_phys_step_set_exceed_input === "function") {
      ex.rekart_phys_step_set_exceed_input(input.exceed ? 1 : 0);
    }
    this._stageActionEvents(ex, input.actionEvents);
    const commit = toU32(ex.rekart_phys_input_commit_frame());
    if (commit !== 0) fail("input-commit", `rekart_phys_input_commit_frame status ${commit}`);
  }

  /* --------------------------- caller data ----------------------------- */

  _configView() {
    const pointer = toU32(this._ex.rekart_phys_step_config_ptr());
    const view = new DataView(this._ex.memory.buffer, pointer, CONFIG_STRUCT_WORDS * 4);
    if (view.getUint32(0, true) !== CONFIG_MAGIC) {
      fail("config-magic", "rekart_phys_step_config magic is not RKCF");
    }
    return view;
  }

  _applyCallerData(data, label) {
    const normalized = data instanceof Map ? data : flattenCallerData(data, label);
    if (normalized.size === 0) return 0;
    const view = this._configView();
    for (const [key, value] of normalized) {
      const entry = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX[key];
      if (!entry) fail("caller-field-unknown", `unknown caller field ${key}`);
      if (entry.kind === "packed") {
        view.setUint32(entry.word * 4, value & 0xf, true);
        view.setUint32((entry.word + 1) * 4, (value >> 4) & 0xf, true);
      } else if (entry.kind === "u32") {
        view.setUint32(entry.word * 4, value, true);
      } else if (value === null) {
        view.setFloat32(entry.word * 4, NaN, true);
      } else {
        view.setFloat32(entry.word * 4, value, true);
      }
      this._present.add(key);
      if (key === "GAUGE_PRESERVE_FRACTION") this._gaugeFromCaller = true;
    }
    this._refreshConfigHealth();
    return normalized.size;
  }

  /**
   * product-gate probe. Invoke the configured caller provider once with
   * the reset-frame context (wholeMs 0, no input, no previous snapshot) and
   * apply its data to the typed config, without committing input or stepping.
   * The product gate uses the resulting `callerDataComplete` to decide whether
   * the dev backend can start. This does not change init's zero-behaviour
   * contract (`init` still never calls the provider); it is an explicit
   * one-shot probe after `init`/`reset`. Failure is returned, never thrown: a
   * provider that cannot produce the reset-frame data leaves the health
   * incomplete and the app falls back to legacy. Validation happens before
   * any typed-config write, so a rejected result never half-applies.
   */
  primeCallerData() {
    if (this._disposed) {
      return { ok: false, fields: 0, reason: "disposed" };
    }
    if (!this._ex) {
      return { ok: false, fields: 0, reason: "not-initialized" };
    }
    if (!this._provider || !this._provider.fn) {
      return { ok: false, fields: 0, reason: "no-provider" };
    }
    try {
      /* Presence is recomputed from the base/static caller set before the
       * probe, exactly like a step frame; a stale provider presence from a
       * previous frame cannot leak into the reset-frame evaluation. */
      this._resetFramePresent();
      const data = this._invokeCallerProvider(0, null);
      const fields = this._applyCallerData(data, "callerDataProvider");
      return { ok: true, fields, reason: null };
    } catch (error) {
      return {
        ok: false,
        fields: 0,
        reason: error && (error.code || error.message) || "caller-data",
      };
    }
  }

  /**
   * Invoke the configured provider. `inputOverride` is omitted for the
   * per-frame step (uses `this._input`) and explicitly `null` for the
   * reset-frame probe, so the probe never carries the previous frame's input.
   */
  _invokeCallerProvider(wholeMs, inputOverride) {
    if (!this._provider || !this._provider.fn) return null;
    if (this._fail === "caller") {
      fail("injected-caller", "physicsFail=caller");
    }
    const frame = Object.freeze({
      wholeMs,
      input: inputOverride === undefined ? this._input : inputOverride,
      previousSnapshot: this._lastLegacy,
    });
    let result;
    try {
      result = this._provider.fn(frame);
    } catch (error) {
      throw new PhysicsBackendError(
        "caller-data",
        `callerDataProvider threw: ${error && error.message || error}`,
      );
    }
    if (!isPlainObject(result) || result.ok !== true || !isPlainObject(result.data)) {
      const reason = isPlainObject(result) && typeof result.reason === "string"
        ? result.reason : "invalid-provider-result";
      throw new PhysicsBackendError("caller-data", `callerDataProvider failed: ${reason}`);
    }
    return result.data;
  }

  /* ------------------------------ extras ------------------------------- */

  _applyExtras(wholeMs) {
    if (!this._extrasProvider) return 0;
    let result;
    try {
      result = this._extrasProvider({
        wholeMs,
        input: this._input,
        previousSnapshot: this._lastLegacy,
      });
    } catch (error) {
      throw new PhysicsBackendError(
        "extras",
        `extrasProvider threw: ${error && error.message || error}`,
      );
    }
    if (!isPlainObject(result) || result.ok !== true) {
      const reason = isPlainObject(result) && typeof result.reason === "string"
        ? result.reason : "invalid-provider-result";
      throw new PhysicsBackendError("extras", `extrasProvider failed: ${reason}`);
    }
    if (result.extras === null || result.extras === undefined) return 0;
    return this._writeExtrasObject(result.extras);
  }

  _writeExtrasObject(extras) {
    if (!isPlainObject(extras)) fail("extras", "extras must be null or an object");
    const flags = extras.flags === undefined ? 0 : extras.flags;
    if (!Number.isInteger(flags) || flags < 0 || flags > 3) {
      fail("extras", "extras.flags must be 0..3");
    }
    const crossing = extras.startLineAdvance === undefined ? 0 : extras.startLineAdvance;
    if (!Number.isInteger(crossing) || crossing < -1 || crossing > 1) {
      fail("extras", "extras.startLineAdvance must be -1/0/+1");
    }
    const events = extras.surfaceEvents === undefined ? [] : extras.surfaceEvents;
    if (!Array.isArray(events) || events.length > REKART_PHYS_STEP_SURFACE_EVENT_LIMIT) {
      fail("extras", `extras.surfaceEvents must be an array of <= ${REKART_PHYS_STEP_SURFACE_EVENT_LIMIT}`);
    }
    if ((flags & REKART_PHYS_STEP_EXTRAS_FLAG_SURFACE) === 0 && events.length !== 0) {
      fail("extras", "surfaceEvents present without the SURFACE flag");
    }
    if ((flags & REKART_PHYS_STEP_EXTRAS_FLAG_CROSSING) === 0 && crossing !== 0) {
      fail("extras", "startLineAdvance present without the CROSSING flag");
    }
    const ex = this._ex;
    const io = new Float32Array(
      ex.memory.buffer,
      toU32(ex.rekart_phys_step_io_ptr()),
      REKART_PHYS_STEP_IO_FLOATS,
    );
    io[stepExtrasIoIndex("FLAGS")] = flags;
    io[stepExtrasIoIndex("START_LINE_ADVANCE")] = crossing;
    io[stepExtrasIoIndex("SURFACE_EVENT_COUNT")] = events.length;
    io[stepExtrasIoIndex("RESERVED_EXTRAS")] = 0;
    for (let index = 0; index < REKART_PHYS_STEP_SURFACE_EVENT_LIMIT; index++) {
      const event = index < events.length ? events[index] : null;
      if (event === null) {
        for (const name of [
          "SURFACE_CODE", "MESH_INDEX", "NORMAL_X", "NORMAL_Y", "NORMAL_Z",
          "KIND", "VALUE_0", "VALUE_1", "VALUE_2", "VALUE_3",
        ]) {
          io[stepSurfaceRequestIoIndex(index, name)] = 0;
        }
        continue;
      }
      if (!isPlainObject(event)) fail("extras", `surfaceEvents[${index}] must be an object`);
      const surfaceCode = event.surfaceCode;
      const kind = event.kind;
      if (!Number.isInteger(surfaceCode) || surfaceCode < 0 || surfaceCode > 7) {
        fail("extras", `surfaceEvents[${index}].surfaceCode must be 0..7`);
      }
      if (!Number.isInteger(kind) || kind < 0 || kind > 7) {
        fail("extras", `surfaceEvents[${index}].kind must be 0..7`);
      }
      const meshIndex = event.meshIndex === undefined || event.meshIndex === null
        ? -1 : event.meshIndex;
      if (!Number.isInteger(meshIndex) ||
          meshIndex < -1 || meshIndex > REKART_PHYS_U32_WIRE_MAX) {
        fail("extras", `surfaceEvents[${index}].meshIndex must be null or 0..0xFFFFFF`);
      }
      const normal = normalizeVec(event.normal, 3, `surfaceEvents[${index}].normal`, "extras");
      const values = normalizeVec(event.v, 4, `surfaceEvents[${index}].v`, "extras");
      io[stepSurfaceRequestIoIndex(index, "SURFACE_CODE")] = surfaceCode;
      io[stepSurfaceRequestIoIndex(index, "MESH_INDEX")] = meshIndex;
      io[stepSurfaceRequestIoIndex(index, "NORMAL_X")] = normal[0];
      io[stepSurfaceRequestIoIndex(index, "NORMAL_Y")] = normal[1];
      io[stepSurfaceRequestIoIndex(index, "NORMAL_Z")] = normal[2];
      io[stepSurfaceRequestIoIndex(index, "KIND")] = kind;
      for (let valueIndex = 0; valueIndex < 4; valueIndex++) {
        io[stepSurfaceRequestIoIndex(index, `VALUE_${valueIndex}`)] =
          values[valueIndex];
      }
    }
    const status = toU32(ex.rekart_phys_step_load_extras());
    if (status !== 0) fail("extras-load", `rekart_phys_step_load_extras status ${status}`);
    return toU32(ex.rekart_phys_step_extras_ptr());
  }

  /* ------------------------------- step -------------------------------- */

  step(wholeMs) {
    if (this._disposed) throw new PhysicsBackendError("disposed", "backend disposed");
    if (!this._ex) throw new PhysicsBackendError("not-initialized", "backend has no wasm instance");
    if (!this._health.ok) {
      throw new PhysicsBackendError(
        "backend-unhealthy",
        `rekart_phys backend is not healthy: ${this._health.fallbackReason || "unknown"}`,
      );
    }
    if (!Number.isInteger(wholeMs) || wholeMs < 0 || wholeMs > 500) {
      throw new PhysicsBackendError(
        "dt-invalid",
        "step(wholeMs): integer 0..500 required (already accumulated whole)",
      );
    }
    if (wholeMs === 0) return; /* no tick, no input commit, no provider */
    const started = nowMs();
    try {
      this._ensurePublishedFrame();
      if (this._fail === "step") {
        throw new PhysicsBackendError("injected-step", "physicsFail=step");
      }
      this._commitInput(wholeMs);
      this._resetFramePresent();
      const data = this._invokeCallerProvider(wholeMs);
      if (data !== null) this._applyCallerData(data, "callerDataProvider");
      const extrasPointer = this._applyExtras(wholeMs);
      this._writeQuery();
      const ex = this._ex;
      const status = toU32(ex.rekart_phys_step_frame_query(
        toU32(ex.rekart_phys_step_scene_ptr()),
        toU32(ex.rekart_phys_input_active_frame_ptr()),
        wholeMs,
        toU32(ex.rekart_phys_step_state_ptr()),
        toU32(ex.rekart_phys_step_config_ptr()),
        toU32(ex.rekart_phys_step_query_ptr()),
        extrasPointer,
        toU32(ex.rekart_phys_step_snapshot_ptr()),
      ));
      this._health.lastStepStatus = status;
      if (status !== 0) {
        throw new PhysicsBackendError(
          `step-status-${status}`,
          `rekart_phys_step_frame_query status ${status}`,
        );
      }
      this._publishStepFrame();
      this._health.query.enabled = true;
      this._health.query.reason = "stepped";
    } catch (error) {
      const wrapped = error instanceof PhysicsBackendError
        ? error
        : new PhysicsBackendError("step-failed", String(error && error.message || error));
      this._markFailure(wrapped);
      throw wrapped;
    } finally {
      this._health.timing.lastStepMs = nowMs() - started;
    }
  }

  /* Encode the current C snapshot, decode the RKST wire and publish the
   * mapped legacy/physics views. Shared by the per-frame step and the X-030
   * dt=0 reset-release frame so both publish identically. */
  _publishStepFrame() {
    const ex = this._ex;
    if (!ex) fail("not-initialized", "backend has no wasm instance");
    const encode = this._fail === "encode"
      ? 1 : toU32(ex.rekart_phys_step_encode(
        toU32(ex.rekart_phys_step_snapshot_ptr()),
        toU32(ex.rekart_phys_step_wire_ptr()),
        toU32(ex.rekart_phys_step_wire_bytes()),
      ));
    this._health.lastEncodeStatus = encode;
    if (encode !== 0) {
      throw new PhysicsBackendError(
        `encode-status-${encode}`,
        `rekart_phys_step_encode status ${encode}`,
      );
    }
    const wire = this._readWire();
    let stepSnapshot;
    try {
      stepSnapshot = decodeStepSnapshot(wire);
    } catch (error) {
      throw new PhysicsBackendError(
        "decode",
        `RKST decode failed: ${error && error.message || error}`,
      );
    }
    if (this._fail === "bridge") {
      throw new PhysicsBackendError("injected-bridge", "physicsFail=bridge");
    }
    const mapped = mapRekartPhysStepSnapshot(stepSnapshot, {
      gaugeCap: this._kart.driftMaxGauge,
      trackLoaded: this._track !== null,
      respawnCount: this._ctx.respawnCount || 0,
      previousLegacy: this._lastLegacy,
      coreFx: this._readPlayFx(),
      query: {
        collisionScaleX: this._queryContext.collisionScaleX,
        collisionScaleY: this._queryContext.collisionScaleY,
        f220: this._queryContext.f220,
      },
    });
    this._lastStep = stepSnapshot;
    mapped.legacy.kartScale = this.kartScale();
    const trackMirror = typeof ex.rekart_phys_track_transform_mirror === "function"
      ? toU32(ex.rekart_phys_track_transform_mirror()) === 1
      : false;
    mapped.legacy.coordinateFrame = trackMirror
      ? COORDINATE_FRAME_WEB_MIRRORED
      : COORDINATE_FRAME_NATIVE;
    this._lastLegacy = mapped.legacy;
    this._lastV1 = mapped.v1;
    this._lastPhysicsDev = mapped.physicsDev;
    this._lastWire = wire;
    this._stepFrameMaterialized = true;
    this._hasLiveRkstFrame = true;
  }

  _markFailure(error) {
    this._health.ok = false;
    this._health.fallbackReason = error.code;
    const message = `${error.code}: ${error.message}`;
    if (!this._health.errors.includes(message)) this._health.errors.push(message);
  }

  _disposePartial() {
    try {
      if (this._ex) this._courseRecordBridgeCleanup("disposePartial");
    } catch {
      /* init failure cleanup must never throw */
    }
    try {
      if (this._ex && this._track) {
        toU32(this._ex.rekart_phys_rail_reset());
        this._ex.rekart_phys_track_unload();
      }
    } catch {
      /* init failure cleanup must never throw */
    }
    this._track = null;
    this._ex = null;
    this._groundScene = null;
    this._railScene = null;
    this._autoRailRegistration = null;
    this._railRegistrationSource = null;
    this._invalidateFastCache();
    this._health.track.loaded = false;
    this._health.query.enabled = false;
  }

  snapshot() {
    if (this._disposed) return null;
    this._ensurePublishedFrame();
    return this._lastLegacy;
  }

  /**
   * controlled checkpoint restore. `pose` must carry the live
   * position/orientation and the caller-owned right/up/forward axes (the
   * product snapshot supplies them). The live RKST gauge/time/drift values
   * and the core course timer/lap are preserved; velocity/angular are zeroed
   * (the legacy respawn semantic) and drift ends at state 1. This never
   * switches the backend: a validation failure returns `ok:false` and leaves
   * the state untouched, so the app can restart on rekart_phys instead of falling
   * back to legacy. X-119-D3-I: respawn is a checkpoint restore, not a race
   * restart: it preserves the course-record slots/bridge binding (no clear/
   * unbind/reset); only reset()/loadTrack()/dispose() clear the record.
   */
  respawn(pose) {
    if (this._disposed) return { ok: false, status: "disposed" };
    if (!this._ex) return { ok: false, status: "not-initialized" };
    if (!this._startPose) return { ok: false, status: "no-start-pose" };
    this._ensurePublishedFrame();
    const live = this._lastStep;
    if (!isPlainObject(live) || !isPlainObject(live.frame)) {
      return {
        ok: false,
        status: "no-state",
        reason: "no decoded RKST frame to preserve",
      };
    }
    let normalized;
    try {
      normalized = normalizeRespawnPose(pose);
    } catch (error) {
      return {
        ok: false,
        status: "pose-invalid",
        reason: error && (error.code || error.message) || String(error),
      };
    }
    const frameMs = live.frame.timeMs;
    if (!Number.isInteger(frameMs) || frameMs < 0 ||
        frameMs > REKART_PHYS_U32_WIRE_MAX) {
      return {
        ok: false,
        status: "no-time",
        reason: `frame.timeMs ${String(frameMs)} is not a u32 wire value`,
      };
    }
    let stateOverride;
    try {
      stateOverride = respawnStateFromLive(normalized, live, frameMs);
    } catch (error) {
      return {
        ok: false,
        status: "state-invalid",
        reason: error && (error.code || error.message) || String(error),
      };
    }
    try {
      this._writeStepIo(stateOverride);
      /* Mid-race checkpoint respawn mirrors native SetPose (which does not
       * re-run the wheel subobject 0.5f rest-length ctor); zero A54/A64 to
       * match rekart_phys_step_warp_pose_core(..., zero_vel != 0). */
      if (typeof this._ex.rekart_phys_step_seed_suspension === "function") {
        const seedRc = toU32(
          this._ex.rekart_phys_step_seed_suspension(0, 0, 0, 0, 0, 0, 0, 0),
        );
        if (seedRc !== 0) {
          fail(
            "step-seed-suspension",
            `rekart_phys_step_seed_suspension status ${seedRc}`,
          );
        }
      }
    } catch (error) {
      /* A loader/trap failure is a genuine runtime problem: the app may
       * restart rekart_phys or, if the reset also fails, fall back legacy. Do not
       * mark the backend unhealthy here; validation failures above do not
       * mutate state. */
      return {
        ok: false,
        status: "load-io",
        reason: error && (error.code || error.message) || String(error),
      };
    }
    this._lastLegacy = respawnLegacyView(this._lastLegacy, normalized);
    /* The decoded pre-respawn frame is no longer the current RKST view; the
     * next step rebuilds it. Clearing it keeps diagnostics/previousRailGate
     * fail-closed instead of reporting the falling frame for one tick. */
    this._lastStep = null;
    this._lastV1 = null;
    this._lastPhysicsDev = null;
    this._hasLiveRkstFrame = false;
    this._stepFrameMaterialized = true;
    return {
      ok: true,
      status: "applied",
      mode: "checkpoint",
      timeMs: frameMs,
    };
  }

  /* ------------------------- gauge item seam --------------------------- */

  /**
   * read-only product seam for the frame-level gauge-item
   * extras. The five exports are optional; a core without all of them still
   * initializes and this returns `ok:false` with null fields (callers keep
   * their legacy fallback). No memory, pointer or `_ex` handle is exposed.
   */
  gaugeItem() {
    const ex = !this._disposed && this._ex ? this._ex : null;
    if (!ex || !REKART_PHYS_GAUGE_ITEM_READ_EXPORTS.every(
      (name) => typeof ex[name] === "function",
    )) {
      return {
        ok: false,
        items: null,
        grants: null,
        drops: null,
        uses: null,
        lastStatus: null,
      };
    }
    return {
      ok: true,
      items: toU32(ex.rekart_phys_step_gauge_items()),
      grants: toU32(ex.rekart_phys_step_gauge_item_grants()),
      drops: toU32(ex.rekart_phys_step_gauge_item_drops()),
      uses: toU32(ex.rekart_phys_step_gauge_item_uses()),
      lastStatus: toU32(ex.rekart_phys_step_nitro_last_status()),
    };
  }

  /**
   * The single controlled write of the seam: one frame-level grant/spend (the
   * proven stage spend mirror). `spent` is 0/1; an insufficient gauge spends
   * nothing. A missing export or a disposed backend returns the same
   * fail-closed object, so the product needs no `_ex` fallback. A live wasm
   * trap is not swallowed: the product step's existing rekart_phys try/catch owns
   * the fallback decision.
   */
  grantGaugeItem() {
    const ex = !this._disposed && this._ex ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_grant_gauge_item !== "function") {
      return { ok: false, reason: "gauge-item-export-missing", spent: 0 };
    }
    return { ok: true, spent: toU32(ex.rekart_phys_step_grant_gauge_item()) };
  }

  actionQueueStats() {
    const ex = !this._disposed && this._ex ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_action_event_count !== "function") {
      return { ok: false, count: 0, overflowCount: 0, dispatchedCount: 0 };
    }
    return {
      ok: true,
      count: toU32(ex.rekart_phys_step_action_event_count()),
      overflowCount: typeof ex.rekart_phys_step_action_event_overflow_count === "function"
        ? toU32(ex.rekart_phys_step_action_event_overflow_count())
        : 0,
      dispatchedCount: typeof ex.rekart_phys_step_action_event_dispatched_count === "function"
        ? toU32(ex.rekart_phys_step_action_event_dispatched_count())
        : 0,
    };
  }

  /**
   * caller-owned inventory capacity (valid 1..255). Invalid input
   * fails closed before any core write; `capacity` is always the current core
   * readback (null when the optional readback export is absent), so a caller
   * can observe both a successful write and an unchanged value after a
   * rejected one. Product calls this once after init/reset, never per frame.
   */
  setItemInventoryMax(max) {
    if (typeof max !== "number" || !Number.isInteger(max) ||
        max < 1 || max > REKART_PHYS_STEP_ITEM_INVENTORY_LIMIT) {
      return {
        ok: false,
        applied: false,
        capacity: this._itemInventoryMax(),
        reason: "item-inventory-max-invalid",
      };
    }
    const ex = !this._disposed && this._ex ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_set_item_inventory_max !== "function") {
      return {
        ok: false,
        applied: false,
        capacity: this._itemInventoryMax(),
        reason: "item-inventory-max-export-missing",
      };
    }
    const status = toU32(ex.rekart_phys_step_set_item_inventory_max(max));
    return {
      ok: status === 0,
      applied: status === 0,
      capacity: this._itemInventoryMax(),
      reason: status === 0 ? null : "item-inventory-max-rejected",
    };
  }

  _itemInventoryMax() {
    const ex = !this._disposed && this._ex ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_item_inventory_max !== "function") {
      return null;
    }
    return toU32(ex.rekart_phys_step_item_inventory_max());
  }

  /* Write the track-class rail-attach distance. Guarded so an
   * older pinned core without the export keeps its 4.0f default. */
  _applyDriftAttachDistance(trackId) {
    const ex = this._ex;
    if (!ex || typeof ex.rekart_phys_step_set_drift_attach_distance !== "function") {
      return;
    }
    toU32(ex.rekart_phys_step_set_drift_attach_distance(
      isFairyTrackId(trackId) ? 10.0 : 4.0,
    ));
  }

  _driftAttachDistance() {
    const ex = !this._disposed && this._ex ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_drift_attach_distance !== "function") {
      return null;
    }
    return Number(ex.rekart_phys_step_drift_attach_distance());
  }

  /**
   * Direct read of the C rail graph's current element ID without rebuilding the
   * full `diagnostics` object. Returns null when unavailable or invalid.
   */
  currentCourseElement() {
    if (this._disposed || !this._ex) return null;
    const ex = this._ex;
    if (typeof ex.rekart_phys_rail_graph_available !== "function" ||
        typeof ex.rekart_phys_rail_current_element !== "function") {
      return null;
    }
    if (toU32(ex.rekart_phys_rail_graph_available()) !== 1) return null;
    const current = toU32(ex.rekart_phys_rail_current_element());
    return current === 0xFFFFFFFF ? null : current;
  }

  /**
   * Exact REKART_PHYS pose warp for `warpnext`: writes
   * position + orientation/basis in-place and optionally zeroes velocity when
   * `zeroVel === true` (deferred 3000 ms path), while preserving velocity/boost/
   * drift/gauge on `inType === "fairy"` immediate warps (`zeroVel === false`).
   * X-119-D3-I: warpPose does not clear/rebind the course-record slots or
   * bridge (native record current stays whatever the C bridge owned).
   */
  warpPose(pose, { zeroVel = false } = {}) {
    if (this._disposed) return { ok: false, status: "disposed" };
    const ex = this._ex;
    if (!ex) return { ok: false, status: "not-initialized" };
    if (typeof ex.rekart_phys_step_warp_pose !== "function") {
      return { ok: false, status: "missing-export" };
    }
    let normalized;
    try {
      normalized = normalizeRespawnPose(pose);
    } catch (error) {
      return {
        ok: false,
        status: "pose-invalid",
        reason: error && (error.code || error.message) || String(error),
      };
    }
    const p = normalized.position;
    const q = normalized.orientation;
    const r = normalized.right;
    const u = normalized.up;
    const f = normalized.forward;
    const status = toU32(ex.rekart_phys_step_warp_pose(
      p[0], p[1], p[2],
      q[0], q[1], q[2], q[3],
      r[0], r[1], r[2],
      u[0], u[1], u[2],
      f[0], f[1], f[2],
      zeroVel ? 1 : 0,
    ));
    if (status !== 0) {
      return { ok: false, status: "core-rejected", code: status };
    }
    this._publishStepFrame();
    return {
      ok: true,
      status: "applied",
      mode: "warpnext",
      zeroVel: Boolean(zeroVel),
    };
  }

  /**
   * The pinned C build has no `rekart_phys_step_set_pose` export. A raw pose write
   * would bypass the live state/axes contract, so it stays unsupported; the
   * product fall respawn uses the controlled `respawn` path above.
   */
  setPose(pose) {
    void pose;
    return {
      ok: false,
      status: "unsupported",
      reason: "pinned rekart_phys core has no rekart_phys_step_set_pose export",
    };
  }

  /**
   * Stage 5A: inject accumulated per-frame kart-kart collision linear/angular
   * velocity impulse directly into the active C core step state.
   */
  applyKartImpulse(dv, dw) {
    if (this._disposed || !this._ex) return { ok: false, status: "unavailable" };
    const ex = this._ex;
    if (typeof ex.rekart_phys_step_apply_kart_impulse !== "function") {
      return { ok: false, status: "missing-export" };
    }
    if (!Array.isArray(dv) || dv.length < 3 || !dv.slice(0, 3).every(isFiniteNumber) ||
        !Array.isArray(dw) || dw.length < 3 || !dw.slice(0, 3).every(isFiniteNumber)) {
      return { ok: false, status: "invalid-argument" };
    }
    const status = toU32(ex.rekart_phys_step_apply_kart_impulse(
      dv[0], dv[1], dv[2], dw[0], dw[1], dw[2],
    ));
    if (status === 0 && (this._lastStep || this._hasLiveRkstFrame)) {
      this._publishStepFrame();
    }
    return { ok: status === 0, status };
  }

  /**
   * Read the active C core step pre-collision speed in km/h
   * (`rekart_phys_step_speed_kmh`, preserved across post-step kart-kart
   * collision impulses for slipstream 100.0 km/h gating).
   */
  speedKmh() {
    if (this._disposed || !this._ex) return null;
    const fn = this._ex.rekart_phys_step_speed_kmh;
    if (typeof fn !== "function") return null;
    const val = Number(fn());
    return Number.isFinite(val) ? val : null;
  }

  /**
   * X-119-A2 narrow AI-kart knockback position seam (native knockback offset
   * result added to the AI kart position).  Adds `(dx, dy, dz)` directly to the
   * C step position and republishes the RKST frame so `snapshot()/lastStep()`
   * observe the new position.  Unlike `warpPose`/`applyKartImpulse`, this
   * does not touch velocity/angular_velocity/orientation/orientation axes/
   * rail/drift/off-track/contact state.  Disposed, uninitialized, missing
   * export, non-finite arguments and C-rejected (non-finite result/overflow)
   * calls fail closed without publishing; the C state is all-or-nothing.
   * `vs_ai` wires this through `stepAiKnockForRacer` (X-119-A3).
   */
  addPositionDelta(dx, dy, dz) {
    if (this._disposed) return { ok: false, status: "disposed" };
    const ex = this._ex;
    if (!ex) return { ok: false, status: "not-initialized" };
    if (typeof ex.rekart_phys_step_add_position_delta !== "function") {
      return { ok: false, status: "missing-export" };
    }
    if (!isFiniteNumber(dx) || !isFiniteNumber(dy) || !isFiniteNumber(dz)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(ex.rekart_phys_step_add_position_delta(dx, dy, dz));
    if (code !== 0) {
      return { ok: false, status: "core-rejected", code };
    }
    this._publishStepFrame();
    return { ok: true, status: "applied" };
  }

  /* ------------------------ course record (X-119-D3b) ------------------ */

  _courseRecordMutation(name) {
    if (this._disposed) return { error: { ok: false, status: "disposed" } };
    const ex = this._ex;
    if (!ex) return { error: { ok: false, status: "not-initialized" } };
    if (typeof ex[name] !== "function") {
      return { error: { ok: false, status: "missing-export" } };
    }
    return { ex };
  }

  _courseRecordUnavailable() {
    return {
      valid: 0,
      currentElementIndex: 0xFFFFFFFF,
      sectionId: 0xFFFFFFFF,
      progress: NaN,
      offset: NaN,
      totalArc: NaN,
      counter: 0,
      lap: 0,
      lapStartMs: 0,
      bestLapMs: 0,
      lapComplete: 0,
      contactLatch: 0,
      finishEventTriggered: 0,
      wrongWayActiveMs: 0,
      wrongWayFirstMs: 0,
      wrongWaySnapshotMs: 0,
      wrongWayPrevEndMs: 0,
    };
  }

  /** Pure native local record reset; validation/state failures do not throw. */
  courseRecordReset(slot, elementIndex, sectionId, x, y, z) {
    const lookup = this._courseRecordMutation(
      "rekart_phys_course_record_reset");
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot) || !isCourseRecordU32(elementIndex) ||
        !isCourseRecordU32(sectionId) || !isFiniteNumber(x) ||
        !isFiniteNumber(y) || !isFiniteNumber(z)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex.rekart_phys_course_record_reset(
      slot, elementIndex, sectionId, x, y, z));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /** One main-path record step; failure leaves slot state unchanged. */
  courseRecordStep(slot, elementIndex, sectionId, x, y, z,
    counterDelta, distDelta, contactDelta, nowMs, laps) {
    const lookup = this._courseRecordMutation(
      "rekart_phys_course_record_step");
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot) || !isCourseRecordU32(elementIndex) ||
        !isCourseRecordU32(sectionId) || !isFiniteNumber(x) ||
        !isFiniteNumber(y) || !isFiniteNumber(z) ||
        !isCourseRecordI32(counterDelta) || !isFiniteNumber(distDelta) ||
        !isCourseRecordU32(contactDelta) || !isCourseRecordI32(nowMs) ||
        !isCourseRecordI32(laps)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex.rekart_phys_course_record_step(
      slot, elementIndex, sectionId, x, y, z,
      counterDelta, distDelta, contactDelta, nowMs, laps));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /**
   * G2 peer slot init (native fresh record + one peer-packet receive):
   * `(slot, pass, sectionId, segProgress, totalArc)`.
   */
  courseRecordResetPeer(slot, pass, sectionId, segProgress, totalArc) {
    const lookup = this._courseRecordMutation(
      "rekart_phys_course_record_reset_peer");
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot) || !isCourseRecordI32(pass) ||
        !isCourseRecordU32(sectionId) || !isFiniteNumber(segProgress) ||
        !isFiniteNumber(totalArc)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex.rekart_phys_course_record_reset_peer(
      slot, pass, sectionId, segProgress, totalArc));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /**
   * G2 peer packet receive: overwrite pass/section/segProgress/
   * totalArc and `lap = max(lap, pass)` on a valid peer slot.
   */
  courseRecordApplyPeer(slot, pass, sectionId, segProgress, totalArc) {
    const lookup = this._courseRecordMutation(
      "rekart_phys_course_record_apply_peer");
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot) || !isCourseRecordI32(pass) ||
        !isCourseRecordU32(sectionId) || !isFiniteNumber(segProgress) ||
        !isFiniteNumber(totalArc)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex.rekart_phys_course_record_apply_peer(
      slot, pass, sectionId, segProgress, totalArc));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /**
   * B1 wrong-way tail state-machine step.
   * `rawWrongWay` accepts a boolean (true -> 1, false -> 0) or a u32
   * integer (any nonzero value is treated as raw flag true by C); `slot`
   * and `nowMs` must be u32. Disposed/not-initialized/missing-export,
   * invalid arguments and C-rejected (bad/uninitialized slot) fail closed.
   */
  courseRecordWrongWayStep(slot, nowMs, rawWrongWay) {
    const lookup = this._courseRecordMutation(
      "rekart_phys_course_record_wrong_way_step");
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot) || !isCourseRecordU32(nowMs)) {
      return { ok: false, status: "invalid-argument" };
    }
    let raw;
    if (typeof rawWrongWay === "boolean") {
      raw = rawWrongWay ? 1 : 0;
    } else if (isCourseRecordU32(rawWrongWay)) {
      raw = rawWrongWay;
    } else {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex.rekart_phys_course_record_wrong_way_step(
      slot, nowMs, raw));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /**
   * X-119-D3 lifecycle clear: zero one record slot and mark it invalid.
   * Disposed/not-initialized/missing-export/invalid-slot fail closed.
   */
  courseRecordClear(slot) {
    const lookup = this._courseRecordMutation(
      "rekart_phys_course_record_clear");
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex.rekart_phys_course_record_clear(slot));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /** X-119-D3 lifecycle clear: zero all 8 record slots (void C export). */
  courseRecordClearAll() {
    const lookup = this._courseRecordMutation(
      "rekart_phys_course_record_clear_all");
    if (lookup.error) return lookup.error;
    lookup.ex.rekart_phys_course_record_clear_all();
    return { ok: true, status: "ok", code: 0 };
  }

  /*
   * ------------------- X-119-D3-I course-record bridge -------------------
   * Thin wrappers over the C WASM transport bridge
   * (`rekart_phys_step_course_record_bind/unbind/reset/last_status/bound_slot`).
   * The bridge owns only transport scalars; record state stays in the 8 C
   * slots.  Wrappers fail closed on disposed/not-initialized/missing-export/
   * invalid u32 slot without throwing; C statuses are forwarded as
   * `core-rejected` with the numeric `code`.  The C bridge itself re-checks
   * graph official + runtime ready + course.configured + valid finish and is
   * all-or-nothing; the product reset path below never uses a JS fallback.
   */

  /** Bind one record slot to the auto-stepping C bridge (no slot mutation). */
  courseRecordBind(slot) {
    const lookup = this._courseRecordMutation(COURSE_RECORD_BRIDGE_EXPORTS.bind);
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex[COURSE_RECORD_BRIDGE_EXPORTS.bind](slot));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /** Unbind the bridge (idempotent; record slots are untouched). */
  courseRecordUnbind() {
    const lookup = this._courseRecordMutation(COURSE_RECORD_BRIDGE_EXPORTS.unbind);
    if (lookup.error) return lookup.error;
    const code = toU32(lookup.ex[COURSE_RECORD_BRIDGE_EXPORTS.unbind]());
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /**
   * Reset the bound slot's course record at the current C step position and
   * sidecar finish element (requires bind first; C returns INVALID_STATE for
   * unbound/mismatched slot or unready graph/course).
   */
  courseRecordBridgeReset(slot) {
    const lookup = this._courseRecordMutation(COURSE_RECORD_BRIDGE_EXPORTS.reset);
    if (lookup.error) return lookup.error;
    if (!isCourseRecordU32(slot)) {
      return { ok: false, status: "invalid-argument" };
    }
    const code = toU32(lookup.ex[COURSE_RECORD_BRIDGE_EXPORTS.reset](slot));
    if (code !== 0) return { ok: false, status: "core-rejected", code };
    return { ok: true, status: "ok", code: 0 };
  }

  /** Snapshot of the last reset/load/dispose lifecycle attempt (plain data). */
  _courseRecordBridgeLifecycleView() {
    if (!this._courseRecordBridgeLifecycle) return null;
    try {
      return JSON.parse(JSON.stringify(this._courseRecordBridgeLifecycle));
    } catch {
      return null;
    }
  }

  /**
   * Read-only bridge diagnostic.  `ok` means the C status exports were read
   * successfully (not that a slot is bound); `status` is `bound` only when a
   * valid slot is bound with lastStatus 0 and runtimeReady 1.  Missing
   * bridge/runtime exports (older core), disposed/not-initialized and trapped
   * reads return the fail-closed sentinel:
   *   { ok:false, boundSlot:0xFFFFFFFF, lastStatus:0xFFFFFFFF, runtimeReady:0 }
   * `lifecycle` carries the last reset/loadTrack/dispose bridge attempt
   * (including fail-closed reasons such as unsupported-graph/runtime-not-ready/
   * invalid-record-slot/core-rejected).  Never throws.
   */
  courseRecordBridgeStatus() {
    const lifecycle = this._courseRecordBridgeLifecycleView();
    const sentinel = (status, missingExports = []) => ({
      ok: false,
      status,
      bound: false,
      boundSlot: COURSE_RECORD_NO_SLOT,
      lastStatus: COURSE_RECORD_BRIDGE_STATUS_SENTINEL,
      runtimeReady: 0,
      runtimeStartElementId: COURSE_RECORD_NO_SLOT,
      runtimeFinishElementId: COURSE_RECORD_NO_SLOT,
      graphState: 0,
      graphAvailable: 0,
      missingExports,
      lifecycle,
    });
    if (this._disposed) return sentinel("disposed");
    const ex = this._ex;
    if (!ex) return sentinel("not-initialized");
    const missing = COURSE_RECORD_BRIDGE_STATUS_EXPORTS.filter(
      (name) => typeof ex[name] !== "function",
    );
    if (missing.length > 0) return sentinel("missing-export", missing);
    let boundSlot;
    let lastStatus;
    let runtimeReady;
    try {
      boundSlot = toU32(ex[COURSE_RECORD_BRIDGE_EXPORTS.boundSlot]());
      lastStatus = toU32(ex[COURSE_RECORD_BRIDGE_EXPORTS.lastStatus]());
      runtimeReady = toU32(ex.rekart_phys_rail_runtime_record_ready());
    } catch {
      return sentinel("core-error");
    }
    let graphState = 0;
    let graphAvailable = 0;
    let runtimeStartElementId = COURSE_RECORD_NO_SLOT;
    let runtimeFinishElementId = COURSE_RECORD_NO_SLOT;
    try {
      if (typeof ex.rekart_phys_rail_graph_state === "function") {
        graphState = toU32(ex.rekart_phys_rail_graph_state());
      }
      if (typeof ex.rekart_phys_rail_graph_available === "function") {
        graphAvailable = toU32(ex.rekart_phys_rail_graph_available());
      }
      if (typeof ex.rekart_phys_rail_runtime_start_element_id === "function") {
        runtimeStartElementId = toU32(ex.rekart_phys_rail_runtime_start_element_id());
      }
      if (typeof ex.rekart_phys_rail_runtime_finish_element_id === "function") {
        runtimeFinishElementId = toU32(ex.rekart_phys_rail_runtime_finish_element_id());
      }
    } catch {
      /* optional diagnostic reads stay sentinel */
    }
    const bound = boundSlot < COURSE_RECORD_SLOT_COUNT;
    let status;
    if (!bound) status = boundSlot === COURSE_RECORD_NO_SLOT ? "unbound" : "bound-error";
    else if (lastStatus === 0 && runtimeReady === 1) status = "bound";
    else status = "bound-error";
    return {
      ok: true,
      status,
      bound,
      boundSlot,
      lastStatus,
      runtimeReady,
      runtimeStartElementId,
      runtimeFinishElementId,
      graphState,
      graphAvailable,
      missingExports: [],
      lifecycle,
    };
  }

  /**
   * Lifecycle cleanup: zero all record slots and unbind the bridge.
   * Optional exports and C traps fail closed into the returned lifecycle
   * diagnostic without throwing, so reset/loadTrack/dispose success paths are
   * never broken by an older core or a missing export.
   */
  _courseRecordBridgeCleanup(operation, cause = null) {
    const ex = this._ex;
    const result = {
      operation,
      ok: true,
      status: "ok",
      reason: null,
      cause,
      clearAll: null,
      unbind: null,
      missingExports: [],
    };
    const fail = (status, reason) => {
      result.ok = false;
      if (result.status === "ok") result.status = status;
      if (result.reason === null) result.reason = reason;
    };
    if (!ex) {
      result.ok = false;
      result.status = this._disposed ? "disposed" : "not-initialized";
      result.reason = result.status;
      this._courseRecordBridgeLifecycle = result;
      return result;
    }
    if (typeof ex.rekart_phys_course_record_clear_all === "function") {
      try {
        ex.rekart_phys_course_record_clear_all();
        result.clearAll = { ok: true, status: "ok", code: 0 };
      } catch {
        result.clearAll = { ok: false, status: "core-error" };
        fail("core-error", "rekart_phys_course_record_clear_all trapped");
      }
    } else {
      result.clearAll = { ok: false, status: "missing-export" };
      result.missingExports.push("rekart_phys_course_record_clear_all");
      fail("missing-export", "missing export rekart_phys_course_record_clear_all");
    }
    if (typeof ex[COURSE_RECORD_BRIDGE_EXPORTS.unbind] === "function") {
      try {
        const code = toU32(ex[COURSE_RECORD_BRIDGE_EXPORTS.unbind]());
        if (code === 0) {
          result.unbind = { ok: true, status: "ok", code: 0 };
        } else {
          result.unbind = { ok: false, status: "core-rejected", code };
          result.code = code;
          fail("core-rejected", `course-record bridge unbind status ${code}`);
        }
      } catch {
        result.unbind = { ok: false, status: "core-error" };
        fail("core-error", "course-record bridge unbind trapped");
      }
    } else {
      result.unbind = { ok: false, status: "missing-export" };
      result.missingExports.push(COURSE_RECORD_BRIDGE_EXPORTS.unbind);
      fail("missing-export", `missing export ${COURSE_RECORD_BRIDGE_EXPORTS.unbind}`);
    }
    this._courseRecordBridgeLifecycle = result;
    return result;
  }

  _courseRecordBridgeReadLiveStatus(target, ex) {
    if (!ex) return target;
    try {
      if (typeof ex[COURSE_RECORD_BRIDGE_EXPORTS.boundSlot] === "function") {
        target.boundSlot = toU32(ex[COURSE_RECORD_BRIDGE_EXPORTS.boundSlot]());
      }
      if (typeof ex[COURSE_RECORD_BRIDGE_EXPORTS.lastStatus] === "function") {
        target.lastStatus = toU32(ex[COURSE_RECORD_BRIDGE_EXPORTS.lastStatus]());
      }
    } catch {
      /* diagnostic only; leave the sentinel */
    }
    return target;
  }

  /**
   * Post-load/reset bind decision for the product reset path (X-119-D3-I).
   * Runs after load_io + course config/arm (g_step_state.position is the
   * start pose and course.configured is set; C course_config_apply sets
   * configured=1 on status OK and reset throws otherwise) and before the
   * zero-dt / standing-GO frames.  Binds + resets the record slot only when
   * cleanup succeeded, graph state is OFFICIAL, rail runtime table is ready,
   * and both bridge exports exist.  Never throws and never falls back to JS;
   * every skip/failure is recorded in _courseRecordBridgeLifecycle and
   * exposed via courseRecordBridgeStatus()/diagnostics().  If bind succeeds
   * but bridge reset fails, unbinds again so no invalid slot stays bound.
   */
  _courseRecordBridgeAfterReset(recordSlot, cleanup) {
    const ex = this._ex;
    const lifecycle = {
      operation: "reset",
      ok: false,
      status: "not-initialized",
      reason: null,
      recordSlot: Number.isInteger(recordSlot) ? recordSlot : null,
      code: null,
      graphState: null,
      graphAvailable: null,
      runtimeReady: null,
      boundSlot: COURSE_RECORD_NO_SLOT,
      lastStatus: COURSE_RECORD_BRIDGE_STATUS_SENTINEL,
      cleanup: cleanup ? {
        ok: cleanup.ok,
        status: cleanup.status,
        reason: cleanup.reason,
        clearAll: cleanup.clearAll,
        unbind: cleanup.unbind,
        missingExports: cleanup.missingExports.slice(),
      } : null,
    };
    const finish = () => {
      this._courseRecordBridgeLifecycle = lifecycle;
      return lifecycle;
    };
    if (!ex) {
      lifecycle.status = this._disposed ? "disposed" : "not-initialized";
      lifecycle.reason = lifecycle.status;
      return finish();
    }
    /* recordSlot defaults to 0 in reset(); anything else must be 0..7.
     * Invalid slots fail closed: slots were cleared/unbound above, no bind. */
    if (!isCourseRecordSlot(recordSlot)) {
      lifecycle.status = "invalid-record-slot";
      lifecycle.reason = "reset options.recordSlot must be an integer 0..7";
      return finish();
    }
    if (cleanup && cleanup.ok !== true) {
      lifecycle.status = cleanup.status;
      lifecycle.code = cleanup.code !== undefined ? cleanup.code : null;
      lifecycle.reason = cleanup.reason || "course-record cleanup failed";
      if (Array.isArray(cleanup.missingExports) && cleanup.missingExports.length > 0) {
        lifecycle.missingExports = cleanup.missingExports.slice();
      }
      return finish();
    }
    const missing = [];
    let graphState = null;
    let graphAvailable = 0;
    let runtimeReady = 0;
    try {
      if (typeof ex.rekart_phys_rail_graph_state !== "function") {
        missing.push("rekart_phys_rail_graph_state");
      } else {
        graphState = toU32(ex.rekart_phys_rail_graph_state());
      }
      if (typeof ex.rekart_phys_rail_graph_available === "function") {
        graphAvailable = toU32(ex.rekart_phys_rail_graph_available());
      }
      if (typeof ex.rekart_phys_rail_runtime_record_ready !== "function") {
        missing.push("rekart_phys_rail_runtime_record_ready");
      } else {
        runtimeReady = toU32(ex.rekart_phys_rail_runtime_record_ready());
      }
    } catch {
      lifecycle.status = "core-error";
      lifecycle.reason = "course-record readiness probe trapped";
      return finish();
    }
    lifecycle.graphState = graphState;
    lifecycle.graphAvailable = graphAvailable;
    lifecycle.runtimeReady = runtimeReady;
    if (missing.length > 0) {
      lifecycle.status = "missing-export";
      lifecycle.reason = `missing export ${missing.join(", ")}`;
      lifecycle.missingExports = missing;
      return finish();
    }
    if (graphState !== RAIL_GRAPH_STATE_OFFICIAL) {
      lifecycle.status = "unsupported-graph";
      lifecycle.reason = `rail graph state ${graphState} is not official`;
      return finish();
    }
    if (runtimeReady !== 1) {
      lifecycle.status = "runtime-not-ready";
      lifecycle.reason = "rail runtime record table is not ready";
      return finish();
    }
    for (const name of COURSE_RECORD_BRIDGE_STATUS_REQUIRED_EXPORTS) {
      if (typeof ex[name] !== "function") missing.push(name);
    }
    if (missing.length > 0) {
      lifecycle.status = "missing-export";
      lifecycle.reason = `missing export ${missing.join(", ")}`;
      lifecycle.missingExports = missing;
      return finish();
    }
    const bindResult = this.courseRecordBind(recordSlot);
    if (!bindResult.ok) {
      lifecycle.status = bindResult.status === "core-rejected"
        ? "core-rejected" : bindResult.status;
      lifecycle.code = bindResult.code !== undefined ? bindResult.code : null;
      lifecycle.lastStatus = lifecycle.code;
      lifecycle.reason = bindResult.status === "core-rejected"
        ? `course-record bridge bind rejected with status ${bindResult.code}`
        : `course-record bridge bind ${bindResult.status}`;
      this._courseRecordBridgeReadLiveStatus(lifecycle, ex);
      return finish();
    }
    lifecycle.boundSlot = recordSlot;
    const resetResult = this.courseRecordBridgeReset(recordSlot);
    if (!resetResult.ok) {
      lifecycle.status = resetResult.status === "core-rejected"
        ? "core-rejected" : resetResult.status;
      lifecycle.code = resetResult.code !== undefined ? resetResult.code : null;
      lifecycle.lastStatus = lifecycle.code;
      lifecycle.reason = resetResult.status === "core-rejected"
        ? `course-record bridge reset rejected with status ${resetResult.code}`
        : `course-record bridge reset ${resetResult.status}`;
      this._courseRecordBridgeReadLiveStatus(lifecycle, ex);
      /* bind succeeded but reset failed: record slot stays clear/invalid
       * (all-or-nothing).  Unbind so no bound slot remains; the lifecycle
       * keeps the failure code. */
      try {
        if (typeof ex[COURSE_RECORD_BRIDGE_EXPORTS.unbind] === "function") {
          const unbindCode = toU32(ex[COURSE_RECORD_BRIDGE_EXPORTS.unbind]());
          lifecycle.unbindAfterFailure = unbindCode === 0
            ? { ok: true, status: "ok", code: 0 }
            : { ok: false, status: "core-rejected", code: unbindCode };
        }
      } catch {
        lifecycle.unbindAfterFailure = { ok: false, status: "core-error" };
      }
      lifecycle.boundSlot = COURSE_RECORD_NO_SLOT;
      return finish();
    }
    lifecycle.ok = true;
    lifecycle.status = "ok";
    lifecycle.code = 0;
    lifecycle.reason = null;
    this._courseRecordBridgeReadLiveStatus(lifecycle, ex);
    return finish();
  }

  /** Read one record slot; unavailable/invalid slot returns the C sentinel shape. */
  courseRecord(slot) {
    if (this._disposed || !this._ex) return this._courseRecordUnavailable();
    const ex = this._ex;
    for (const name of COURSE_RECORD_QUERY_EXPORTS) {
      if (typeof ex[name] !== "function") return this._courseRecordUnavailable();
    }
    if (!isCourseRecordU32(slot)) return this._courseRecordUnavailable();
    return {
      valid: toU32(ex.rekart_phys_course_record_slot_valid(slot)),
      currentElementIndex: toU32(
        ex.rekart_phys_course_record_current_element_index(slot)),
      sectionId: toU32(ex.rekart_phys_course_record_section_id(slot)),
      progress: Number(ex.rekart_phys_course_record_progress(slot)),
      offset: Number(ex.rekart_phys_course_record_offset(slot)),
      totalArc: Number(ex.rekart_phys_course_record_total_arc(slot)),
      counter: Number(ex.rekart_phys_course_record_counter(slot)) | 0,
      lap: Number(ex.rekart_phys_course_record_lap(slot)) | 0,
      lapStartMs: Number(ex.rekart_phys_course_record_lap_start_ms(slot)) | 0,
      bestLapMs: Number(ex.rekart_phys_course_record_best_lap_ms(slot)) | 0,
      lapComplete: toU32(ex.rekart_phys_course_record_lap_complete(slot)),
      contactLatch: toU32(
        ex.rekart_phys_course_record_contact_latch(slot)),
      finishEventTriggered: toU32(
        ex.rekart_phys_course_record_finish_event_triggered(slot)),
      wrongWayActiveMs: toU32(
        ex.rekart_phys_course_record_wrong_way_active_ms(slot)),
      wrongWayFirstMs: toU32(
        ex.rekart_phys_course_record_wrong_way_first_ms(slot)),
      wrongWaySnapshotMs: toU32(
        ex.rekart_phys_course_record_wrong_way_snapshot_ms(slot)),
      wrongWayPrevEndMs: toU32(
        ex.rekart_phys_course_record_wrong_way_prev_end_ms(slot)),
    };
  }

  /**
   * Stage 5A: return frozen WASM exports for the pure REKART_PHYS multiplayer helpers
   * or null.
   */
  mpExports() {
    if (this._disposed || !this._ex) return null;
    const ex = this._ex;
    const required = [
      "rekart_phys_mp_scratch_ptr",
      "rekart_phys_mp_scratch_capacity",
      "rekart_phys_mp_obb_intersect_scratch",
      "rekart_phys_mp_kart_collide_scratch",
      "rekart_phys_mp_draft_reset",
      "rekart_phys_mp_draft_step_scratch",
      "rekart_phys_mp_start_grid_lateral",
      "rekart_phys_mp_rank_sort_scratch",
      "rekart_phys_drag_scale_from_delta",
      "rekart_phys_steer_exponent_scale_from_delta",
    ];
    for (const name of required) {
      if (typeof ex[name] !== "function") return null;
    }
    const memory = ex.memory;
    const scratchPtr = toU32(ex.rekart_phys_mp_scratch_ptr());
    const scratchCapacity = toU32(ex.rekart_phys_mp_scratch_capacity());
    const isValidKnockSlot = (slot) =>
      Number.isInteger(slot) && slot >= 0 && slot < MP_AI_KNOCK_MAX_SLOTS;
    const readKnockScratch = () => {
      if (!memory || !memory.buffer ||
          scratchCapacity < MP_AI_KNOCK_SCRATCH_MIN_WORDS) {
        return null;
      }
      if (scratchPtr + scratchCapacity * 4 > memory.buffer.byteLength) {
        return null;
      }
      return {
        f32: new Float32Array(memory.buffer, scratchPtr, scratchCapacity),
        u32: new Uint32Array(memory.buffer, scratchPtr, scratchCapacity),
        i32: new Int32Array(memory.buffer, scratchPtr, scratchCapacity),
      };
    };
    const knockResetOrClear = (exportName) => {
      if (typeof ex[exportName] !== "function") return null;
      const fn = ex[exportName];
      return (slot) => {
        if (!isValidKnockSlot(slot)) {
          return { ok: false, rc: 0, status: "invalid-argument" };
        }
        const rc = toU32(fn(slot >>> 0));
        return rc === 1
          ? { ok: true, rc, status: "ok" }
          : { ok: false, rc, status: "invalid-slot" };
      };
    };
    const aiKnockApply = typeof ex.rekart_phys_mp_ai_knock_apply === "function"
      ? (slot, dx, dy, dz, speed, ownerSlot) => {
        if (!isValidKnockSlot(slot) ||
            !isFiniteNumber(dx) || !isFiniteNumber(dy) || !isFiniteNumber(dz) ||
            !isFiniteNumber(speed) ||
            !Number.isInteger(ownerSlot) ||
            ownerSlot < -2147483648 || ownerSlot > 2147483647) {
          return {
            rc: MP_AI_KNOCK_APPLY_INVALID_ARGUMENT,
            status: "invalid-argument",
          };
        }
        const rc = toU32(ex.rekart_phys_mp_ai_knock_apply(
          slot >>> 0, dx, dy, dz, speed, ownerSlot | 0,
        ));
        const status = rc === MP_AI_KNOCK_APPLY_APPLIED
          ? "applied"
          : (rc === MP_AI_KNOCK_APPLY_OWNER_SKIPPED
            ? "skipped"
            : (rc === MP_AI_KNOCK_APPLY_INVALID_ARGUMENT
              ? "invalid-argument"
              : "rejected"));
        return { rc, status };
      }
      : null;
    const aiKnockStep = typeof ex.rekart_phys_mp_ai_knock_step === "function"
      ? (slot, nowMs, vx, vy, vz, fx, fy, fz, dtSec, scale) => {
        const fail = (status) => ({
          rc: MP_AI_KNOCK_STEP_INVALID_ARGUMENT,
          dx: 0,
          dy: 0,
          dz: 0,
          status,
        });
        if (!isValidKnockSlot(slot) ||
            !Number.isInteger(nowMs) || nowMs < 0 || nowMs > 0xFFFFFFFF ||
            !isFiniteNumber(vx) || !isFiniteNumber(vy) || !isFiniteNumber(vz) ||
            !isFiniteNumber(fx) || !isFiniteNumber(fy) || !isFiniteNumber(fz) ||
            !isFiniteNumber(dtSec) || !isFiniteNumber(scale)) {
          return fail("invalid-argument");
        }
        const views = readKnockScratch();
        if (!views) return fail("scratch-unavailable");
        const rc = toU32(ex.rekart_phys_mp_ai_knock_step(
          slot >>> 0,
          nowMs >>> 0,
          vx, vy, vz,
          fx, fy, fz,
          dtSec,
          scale,
        ));
        if (rc === MP_AI_KNOCK_STEP_INVALID_ARGUMENT) {
          return fail("invalid-argument");
        }
        return {
          rc,
          dx: views.f32[MP_AI_KNOCK_OUT_BASE + 0],
          dy: views.f32[MP_AI_KNOCK_OUT_BASE + 1],
          dz: views.f32[MP_AI_KNOCK_OUT_BASE + 2],
          status: rc === MP_AI_KNOCK_STEP_APPLIED
            ? "applied"
            : (rc === MP_AI_KNOCK_STEP_NO_DISPLACEMENT
              ? "no-displacement"
              : "rejected"),
        };
      }
      : null;
    const aiKnockQuery = typeof ex.rekart_phys_mp_ai_knock_query === "function"
      ? (slot) => {
        const fail = (status, rc = 0) => ({
          ok: false,
          rc,
          active: 0,
          timerMs: 0,
          dir: [0, 0, 0],
          speed: 0,
          ownerSlot: 0,
          status,
        });
        if (!isValidKnockSlot(slot)) return fail("invalid-argument");
        const views = readKnockScratch();
        if (!views) return fail("scratch-unavailable");
        const rc = toU32(ex.rekart_phys_mp_ai_knock_query(slot >>> 0));
        if (rc !== 1) return fail("invalid-slot", rc);
        const base = MP_AI_KNOCK_STATE_OUT_BASE;
        return {
          ok: true,
          rc,
          active: views.u32[base + 0] >>> 0,
          timerMs: views.u32[base + 1] >>> 0,
          dir: [
            views.f32[base + 2],
            views.f32[base + 3],
            views.f32[base + 4],
          ],
          speed: views.f32[base + 5],
          ownerSlot: views.i32[base + 6] | 0,
          status: "ok",
        };
      }
      : null;
    const aiKnockReset = knockResetOrClear("rekart_phys_mp_ai_knock_reset");
    const aiKnockClear = knockResetOrClear("rekart_phys_mp_ai_knock_clear");
    return Object.freeze({
      memory,
      scratchPtr,
      scratchCapacity,
      obbIntersect: ex.rekart_phys_mp_obb_intersect_scratch,
      kartCollide: ex.rekart_phys_mp_kart_collide_scratch,
      draftReset: ex.rekart_phys_mp_draft_reset,
      draftStep: ex.rekart_phys_mp_draft_step_scratch,
      draftStepEx: typeof ex.rekart_phys_mp_draft_step_ex_scratch === "function"
        ? ex.rekart_phys_mp_draft_step_ex_scratch : null,
      startGridLateral: ex.rekart_phys_mp_start_grid_lateral,
      rankSort: ex.rekart_phys_mp_rank_sort_scratch,
      dragScaleFromDelta: ex.rekart_phys_drag_scale_from_delta,
      steerScaleFromDelta: ex.rekart_phys_steer_exponent_scale_from_delta,
      chargerDurationScaleFromDelta: typeof ex.rekart_phys_charger_duration_scale_from_delta === "function"
        ? ex.rekart_phys_charger_duration_scale_from_delta : null,
      catchupEval: typeof ex.rekart_phys_mp_catchup_eval_scratch === "function"
        ? ex.rekart_phys_mp_catchup_eval_scratch : null,
      netPredictSlot: typeof ex.rekart_phys_mp_net_predict_slot_scratch === "function"
        ? ex.rekart_phys_mp_net_predict_slot_scratch : null,
      /* X-119-A2/A3 optional AiKart knockback transport (null when the pinned
       * WASM predates the exports; callers fail closed without throwing). */
      aiKnockReset,
      aiKnockClear,
      aiKnockApply,
      aiKnockStep,
      aiKnockQuery,
      speedModesScratchPtr: typeof ex.rekart_phys_speed_modes_scratch_ptr === "function"
        ? toU32(ex.rekart_phys_speed_modes_scratch_ptr()) : 0,
      wrongWayReset: typeof ex.rekart_phys_wrong_way_reset_wasm === "function"
        ? ex.rekart_phys_wrong_way_reset_wasm : null,
      wrongWayStep: typeof ex.rekart_phys_wrong_way_step_scratch === "function"
        ? ex.rekart_phys_wrong_way_step_scratch : null,
      stageResetFlagsForMode: typeof ex.rekart_phys_stage_reset_flags_for_mode === "function"
        ? ex.rekart_phys_stage_reset_flags_for_mode : null,
      stageImmediateResetCheck: typeof ex.rekart_phys_stage_immediate_reset_check_scratch === "function"
        ? ex.rekart_phys_stage_immediate_reset_check_scratch : null,
      teamSpeedFireSlot0Ex: typeof ex.rekart_phys_team_speed_fire_slot0_ex_scratch === "function"
        ? ex.rekart_phys_team_speed_fire_slot0_ex_scratch : null,
      courseInStartWindow: typeof ex.rekart_phys_course_in_start_window === "function"
        ? ex.rekart_phys_course_in_start_window : null,
    });
  }

  /**
   * Stage 5A: read-only kart physics dimensions & collision/draft specs
   * derived from initialization context (no fallback defaults outside REKART_PHYS).
   */
  kartPhysicsMeta() {
    const kart = (this._ctx && this._ctx.kart) || {};
    const core = kart.core || {};
    const runtime = kart.runtime || {};
    const geom = kart.geometry || {};
    const mass = isFiniteNumber(core.mass) && core.mass > 0 ? core.mass : 100.0;
    /* Half-width capped at 0.98 m as single source of truth; half-height = 0.7 * f220 (default 0.7 m, f220 = 1.0). */
    const rawHalfWidth = isFiniteNumber(geom.halfWidth) && geom.halfWidth > 0 ? geom.halfWidth : 0.754264;
    const halfWidth = Math.min(0.98, rawHalfWidth);
    const halfLength = isFiniteNumber(geom.halfLength) && geom.halfLength > 0 ? geom.halfLength : 1.095991;
    const queryF220 =
      this._ctx && this._ctx.query && isFiniteNumber(this._ctx.query.f220) && this._ctx.query.f220 > 0
        ? this._ctx.query.f220
        : 1.0;
    const halfHeight = isFiniteNumber(geom.halfHeight) && geom.halfHeight > 0
      ? geom.halfHeight
      : 0.7 * queryF220;
    const antiCollideBalance = isFiniteNumber(runtime.antiCollideBalance) && runtime.antiCollideBalance > 0
      ? runtime.antiCollideBalance : 1.0;
    const chargeAntiCollideBalance = isFiniteNumber(runtime.chargeAntiCollideBalance) && runtime.chargeAntiCollideBalance > 0
      ? runtime.chargeAntiCollideBalance : 1.0;
    /* Confirmed defaults: draftTick=0 (disabled),
     * draftMulAccelFactor=1.0f (race mechanics §1.1). */
    const draftTickMs = isFiniteNumber(runtime.draftTick) ? Math.trunc(runtime.draftTick) : 0;
    const draftMul = isFiniteNumber(runtime.draftMul) && runtime.draftMul > 0 ? runtime.draftMul : 1.0;
    return Object.freeze({
      mass,
      invMass: 1.0 / mass,
      halfWidth,
      halfLength,
      halfHeight,
      halfExtents: Object.freeze([halfWidth, halfLength, halfHeight]),
      antiCollideBalance,
      chargeAntiCollideBalance,
      draftTickMs,
      draftMul,
    });
  }

  /**
   * Live XUN (engineGrade == 9) ChargerSystem active flag.
   */
  chargerActive() {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_slot_consume_ptr !== "function" ||
        typeof ex.rekart_phys_step_slot_consume_floats !== "function") {
      return false;
    }
    const floats = toU32(ex.rekart_phys_step_slot_consume_floats());
    if (floats < 1) return false;
    const ptr = toU32(ex.rekart_phys_step_slot_consume_ptr());
    const view = new Float32Array(ex.memory.buffer, ptr, floats);
    return view[0] !== 0;
  }

  /**
   * Official ChargerSystem state at the last published step: active flag,
   * charge count, active-window expiry timestamp, core clock (`stepTimeMs`) and
   * configured use count/time. One read-only source for replay hydration and
   * telemetry consumers (H1: no second washer of the same state).
   */
  chargerTelemetry() {
    const fx = !this._disposed && this._ex ? this._readPlayFx() : null;
    if (!fx) {
      const useCount = this._kart ? (Number(this._kart.chargerSystemboosterUseCount) || 0) : 0;
      const useTimeMs = this._kart ? (Number(this._kart.chargerSystemUseTime) || 0) : 0;
      return {
        chargerActive: false,
        chargerFc4: 0,
        chargerFbcMs: 0,
        chargerCooldownMs: 0,
        chargerRemainingMs: 0,
        stepTimeMs: null,
        chargerUseCount: Math.max(0, Math.trunc(useCount)),
        chargerUseTimeMs: Math.max(0, useTimeMs),
        chargerConfiguredUseTimeMs: Math.max(0, useTimeMs),
      };
    }
    const num = (value, fallback = 0) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    };
    return {
      chargerActive: Boolean(fx.chargerActive),
      chargerFc4: num(fx.chargerFc4),
      chargerFbcMs: num(fx.chargerFbcMs),
      chargerCooldownMs: num(fx.chargerCooldownMs),
      chargerRemainingMs: num(fx.chargerRemainingMs),
      stepTimeMs: fx.stepTimeMs !== null && fx.stepTimeMs !== undefined && Number.isFinite(Number(fx.stepTimeMs))
        ? Number(fx.stepTimeMs)
        : null,
      chargerUseCount: Math.max(0, Math.trunc(num(fx.chargerUseCount))),
      chargerUseTimeMs: Math.max(0, num(fx.chargerUseTimeMs)),
      chargerConfiguredUseTimeMs: Math.max(0, num(fx.chargerConfiguredUseTimeMs ?? fx.chargerUseTimeMs)),
    };
  }

  /**
   * Deterministic transform gating mode ("default" | "legacy_4state").
   */
  transformGateMode() {
    return this._transformGateMode;
  }

  setTransformGateMode(mode) {
    const next = normalizeTransformGateMode(mode, { strict: true });
    this._transformGateMode = next;
    if (!this._disposed && this._ex && this._kart) {
      this._applyBoostFeatures();
    }
    return this._transformGateMode;
  }

  /**
   * Update ChargerSystem catchup duration scale.
   */
  setChargerDurationScale(durationScale) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_set_charger_duration_scale !== "function") {
      return false;
    }
    if (!isFiniteNumber(durationScale) || durationScale <= 0) return false;
    const ok = toU32(ex.rekart_phys_step_set_charger_duration_scale(durationScale)) === 0;
    if (ok) this._chargerDurationScale = durationScale;
    return ok;
  }

  /**
   * Read live C-side catchup scales (`g_step_config.drag_scale`,
   * `g_step_config.steer_exponent_scale`, and charger duration scale).
   */
  catchupScales() {
    const ex = !this._disposed ? this._ex : null;
    if (!ex) return null;
    let dragScale = 1.0;
    let steerExponentScale = 1.0;
    try {
      const view = this._configView();
      const dragEntry = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.DRAG_SCALE;
      const steerEntry = REKART_PHYS_STEP_CONFIG_STRUCT_INDEX.STEER_EXPONENT_SCALE;
      if (dragEntry) dragScale = view.getFloat32(dragEntry.word * 4, true);
      if (steerEntry) steerExponentScale = view.getFloat32(steerEntry.word * 4, true);
    } catch {
      return null;
    }
    const rawScale = typeof ex.rekart_phys_step_slot_consume_charger === "function"
      ? Number(ex.rekart_phys_step_slot_consume_charger())
      : this._chargerDurationScale;
    const chargerDurationScale = isFiniteNumber(rawScale) && rawScale > 0
      ? rawScale
      : this._chargerDurationScale;
    return { dragScale, steerExponentScale, chargerDurationScale };
  }

  /**
   * Single-truth REKART_PHYS catchup update
   * (`rekart_phys_step_apply_catchup_delta`). Atomically updates `drag_scale`,
   * `steer_exponent_scale`, and charger duration scale inside C core.
   *
   * Accepts either:
   *   - `applyCatchupDelta(delta, [options])` (behind-leader meters shorthand)
   *   - `applyCatchupDelta(leaderProgress, localProgress, [isLeaderOrOptions], [variant])`
   *
   * `options` / `isLeaderOrOptions` must supply an explicit white-box
   * `stageClass` or `variant` (0|1).  There is NO default variant: missing,
   * unknown, no-writer, conflicting, or invalid input returns false without
   * calling C or mutating catchup scales (fail-closed; callers use
   * `setCatchupScales(1,1)` + `setChargerDurationScale(1)` for identity).
   */
  applyCatchupDelta(leaderOrDelta, localProgress = undefined, isLeaderOrOptions = undefined, variant = undefined) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_apply_catchup_delta !== "function") {
      return false;
    }
    let leader;
    let local;
    let isLeader;
    let resolvedVariant;

    if (localProgress === undefined || (typeof localProgress === "object" && localProgress !== null)) {
      if (!isFiniteNumber(leaderOrDelta)) return false;
      const opts = (typeof localProgress === "object" && localProgress !== null) ? localProgress : {};
      const delta = Number(leaderOrDelta);
      leader = delta > 0 ? delta : 0.0;
      local = 0.0;
      isLeader = opts.isLeader !== undefined ? Boolean(opts.isLeader) : delta <= 0;
      resolvedVariant = resolveExplicitCatchupVariant(opts);
    } else {
      if (!isFiniteNumber(leaderOrDelta) || !isFiniteNumber(localProgress)) return false;
      leader = Number(leaderOrDelta);
      local = Number(localProgress);
      if (typeof isLeaderOrOptions === "object" && isLeaderOrOptions !== null) {
        isLeader = isLeaderOrOptions.isLeader !== undefined
          ? Boolean(isLeaderOrOptions.isLeader)
          : leader <= local;
        const opts = variant !== undefined
          ? { ...isLeaderOrOptions, variant }
          : isLeaderOrOptions;
        resolvedVariant = resolveExplicitCatchupVariant(opts);
      } else {
        isLeader = isLeaderOrOptions !== undefined ? Boolean(isLeaderOrOptions) : leader <= local;
        if (!Number.isInteger(variant) || (variant !== 0 && variant !== 1)) {
          return false;
        }
        resolvedVariant = variant;
      }
    }

    if (resolvedVariant === null || resolvedVariant === undefined) {
      return false;
    }
    const ok = toU32(ex.rekart_phys_step_apply_catchup_delta(
      leader,
      local,
      isLeader ? 1 : 0,
      resolvedVariant >>> 0,
    )) === 0;
    if (ok && typeof ex.rekart_phys_step_slot_consume_charger === "function") {
      const liveFc8 = Number(ex.rekart_phys_step_slot_consume_charger());
      if (isFiniteNumber(liveFc8) && liveFc8 > 0) {
        this._chargerDurationScale = liveFc8;
      }
    }
    return ok;
  }

  /**
   * Low-level raw setter for C catchup scales (`rekart_phys_step_set_catchup_scales`,
   * `drag_scale` & `steer_exponent_scale`) for tests/overrides.
   */
  setCatchupScales(dragScale, steerExponentScale) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_set_catchup_scales !== "function") {
      return false;
    }
    if (!isFiniteNumber(dragScale) || dragScale <= 0 ||
        !isFiniteNumber(steerExponentScale) || steerExponentScale <= 0) {
      return false;
    }
    return toU32(ex.rekart_phys_step_set_catchup_scales(
      Number(dragScale),
      Number(steerExponentScale),
    )) === 0;
  }

  /**
   * Toggle REKART_PHYS Infinite Booster speed submode
   * (`rekart_phys_step_set_infinite_booster`). Neutral (`false`) by default.
   */
  setInfiniteBooster(enabled) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_set_infinite_booster !== "function") {
      return false;
    }
    return toU32(ex.rekart_phys_step_set_infinite_booster(enabled ? 1 : 0)) === 0;
  }

  /**
   * Toggle REKART_PHYS Grip Mode (`rekart_phys_step_set_grip_mode`).
   * Suppresses drift entry; neutral (`false`) by default.
   */
  setGripMode(enabled) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_set_grip_mode !== "function") {
      return false;
    }
    return toU32(ex.rekart_phys_step_set_grip_mode(enabled ? 1 : 0)) === 0;
  }

  /**
   * Read & clear REKART_PHYS last drift commit
   * (`rekart_phys_step_consume_last_drift_commit`) for Team Speed FIFO feeding.
   */
  consumeLastDriftCommit() {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_consume_last_drift_commit !== "function") {
      return 0;
    }
    const value = Number(ex.rekart_phys_step_consume_last_drift_commit());
    return isFiniteNumber(value) ? value : 0;
  }

  /**
   * Reset 10-step raceover countdown + 3000 ms coast.
   */
  raceoverReset() {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_course_raceover_reset_wasm !== "function") {
      return false;
    }
    ex.rekart_phys_course_raceover_reset_wasm();
    return true;
  }

  /**
   * Arm the legacy single-deadline C raceover state (`raceEndMs` feeds both
   * countdown deadline and type-4 end).  Kept for backward compatibility;
   * explicit type-3/type-4 race-control events use `raceoverType3` /
   * `raceoverType4` below.
   *
   * `raceEndMs` and `countdownMs` are both required and explicit:
   *   - `raceEndMs` is the local monotonic timestamp (same clock domain as every
   *     later `raceoverStep(nowMs, ...)` call);
   *   - `countdownMs` is the explicit countdown duration.  Never defaulted:
   *     missing/non-finite/non-positive/invalid inputs fail closed (return
   *     false without touching the core, so C's internal fallback constant is
   *     unreachable from this wrapper).
   */
  raceoverArm(raceEndMs, countdownMs) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_course_raceover_arm_wasm !== "function") {
      return false;
    }
    if (typeof raceEndMs !== "number" || !Number.isFinite(raceEndMs) ||
        raceEndMs < 0 || typeof countdownMs !== "number" ||
        !Number.isFinite(countdownMs) || countdownMs <= 0) {
      return false;
    }
    const end = Math.floor(raceEndMs);
    const dur = Math.floor(countdownMs);
    if (end < 0 || end > 0xFFFFFFFF || dur < 1 || dur > 0xFFFFFFFF) {
      return false;
    }
    return toU32(ex.rekart_phys_course_raceover_arm_wasm(end, dur)) === 0;
  }

  /**
   * X-119-D3-IIc explicit type-3 race-control event (first-finish stage deadline field first-finish
   * countdown deadline, type-3 countdown callback -> countdown initializer).  Arms/resets the C countdown
   * only; it never locks controls or starts the type-4 coast.  Both parameters
   * are required and validated; invalid input returns false without touching
   * the core (fail-closed; C's countdown=0 fallback is unreachable here).
   */
  raceoverType3(countdownDeadlineMs, countdownMs) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_course_raceover_type3_wasm !== "function") {
      return false;
    }
    if (typeof countdownDeadlineMs !== "number" || !Number.isFinite(countdownDeadlineMs) ||
        countdownDeadlineMs < 0 || typeof countdownMs !== "number" ||
        !Number.isFinite(countdownMs) || countdownMs <= 0) {
      return false;
    }
    const deadline = Math.floor(countdownDeadlineMs);
    const dur = Math.floor(countdownMs);
    if (deadline < 0 || deadline > 0xFFFFFFFF || dur < 1 || dur > 0xFFFFFFFF) {
      return false;
    }
    return toU32(ex.rekart_phys_course_raceover_type3_wasm(deadline, dur)) === 0;
  }

  /**
   * X-119-D3-IIc explicit type-4 race-control event (race-end stage field race-end
   * timestamp, type-4 end callback + state-3 update boundary state-3 update).  Updates the C end time
   * independently of the type-3 countdown; the following `raceoverStep`
   * enforces lock/control lock, 3000 ms coast and `stageEnded`.
   */
  raceoverType4(raceEndMs) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_course_raceover_type4_wasm !== "function") {
      return false;
    }
    if (typeof raceEndMs !== "number" || !Number.isFinite(raceEndMs) || raceEndMs < 0) {
      return false;
    }
    const end = Math.floor(raceEndMs);
    if (end < 0 || end > 0xFFFFFFFF) return false;
    return toU32(ex.rekart_phys_course_raceover_type4_wasm(end)) === 0;
  }

  /**
   * Step the C raceover countdown + coast with an explicit local timestamp.
   * Invalid/non-finite/negative `nowMs` fails closed (returns null, no core
   * call); the timestamp must share the `raceoverArm` local monotonic domain.
   */
  raceoverStep(nowMs, localFinished = false) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex ||
        typeof ex.rekart_phys_course_raceover_step_scratch !== "function" ||
        typeof ex.rekart_phys_course_timer_output_ptr !== "function") {
      return null;
    }
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
      return null;
    }
    const now = Math.floor(nowMs);
    if (now < 0 || now > 0xFFFFFFFF) return null;
    ex.rekart_phys_course_raceover_step_scratch(now, localFinished ? 1 : 0);
    const outPtr = toU32(ex.rekart_phys_course_timer_output_ptr());
    const out = new Uint32Array(ex.memory.buffer, outPtr, 8);
    return {
      armed: out[0] !== 0,
      step: out[1] >>> 0,
      tickFired: out[2] !== 0,
      remainingSteps: out[3] >>> 0,
      retireTriggered: out[4] !== 0,
      coastingActive: out[5] !== 0,
      controlsLocked: out[6] !== 0,
      stageEnded: out[7] !== 0,
    };
  }

  /**
   * Consume one-shot off-track/off-rail reset latch.
   */
  consumeOffTrackLatch610() {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_consume_off_track_latch !== "function") {
      return false;
    }
    return toU32(ex.rekart_phys_step_consume_off_track_latch()) !== 0;
  }

  /**
   * Enable/disable core auto-reset substep timers.
   */
  setAutoResetEnabled(enabled) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_set_auto_reset_enabled !== "function") {
      return false;
    }
    return toU32(ex.rekart_phys_step_set_auto_reset_enabled(enabled ? 1 : 0)) === 0;
  }

  /**
   * Reset step-owned wrong-way tracker and auto-reset timers.
   */
  resetWrongWay() {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_wrong_way_reset !== "function") {
      return false;
    }
    ex.rekart_phys_step_wrong_way_reset();
    return true;
  }

  /**
   * Poll stage auto-reset tick (immediate or >2000 ms stuck).
   */
  pollAutoReset(nowMs, accelHeld, brakeHeld, driveEnabled = true, airOrDisabled = false, stunA = 0, stunB = 0) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_step_auto_reset_stage_tick !== "function") {
      return false;
    }
    return toU32(ex.rekart_phys_step_auto_reset_stage_tick(
      Math.max(0, Math.floor(Number(nowMs) || 0)) >>> 0,
      accelHeld ? 1 : 0,
      brakeHeld ? 1 : 0,
      driveEnabled ? 1 : 0,
      airOrDisabled ? 1 : 0,
      stunA ? 1 : 0,
      stunB ? 1 : 0,
    )) !== 0;
  }

  /**
   * Read-only multiplayer kart state fields (`surfaceMode`, `driftOrientation`, `force`, `torque`)
   * for outgoing multiplayer state packets.
   *
   * X-119 N1: `driftOrientation` comes from the step's exact relative-drift
   * quaternion export (`rekart_phys_step_net_drift_orientation_*`, native
   * transform over state.right/up/forward and rail_rel_c1c), never
   * from the pose orientation.  Missing export/buffer, length < 4 or a
   * non-finite value fails closed to null; the session omits the wire field
   * when `(surfaceMode & 7) == 0`, matching the native encoder/decoder.
   * `surfaceMode` stays the raw step drift state; the session owns the low-3-bit
   * wire condition.
   */
  netStateFields() {
    const ex = !this._disposed ? this._ex : null;
    this._ensurePublishedFrame();
    const step = this._lastStep;
    const surfaceMode = step && step.drift && Number.isInteger(step.drift.state)
      ? step.drift.state
      : 0;
    let force = [0, 0, 0];
    let torque = [0, 0, 0];
    if (ex && typeof ex.rekart_phys_step_dynamics_diag_ptr === "function" &&
        typeof ex.rekart_phys_step_dynamics_diag_floats === "function") {
      const n = toU32(ex.rekart_phys_step_dynamics_diag_floats());
      if (n >= 6) {
        const ptr = toU32(ex.rekart_phys_step_dynamics_diag_ptr());
        const view = new Float32Array(ex.memory.buffer, ptr, n);
        force = [view[0], view[1], view[2]];
        torque = [view[3], view[4], view[5]];
      }
    }
    let driftOrientation = null;
    if (ex &&
        typeof ex.rekart_phys_step_net_drift_orientation_ptr === "function" &&
        typeof ex.rekart_phys_step_net_drift_orientation_floats === "function") {
      const n = toU32(ex.rekart_phys_step_net_drift_orientation_floats());
      if (n >= 4) {
        const ptr = toU32(ex.rekart_phys_step_net_drift_orientation_ptr());
        if (ptr !== 0) {
          const view = new Float32Array(ex.memory.buffer, ptr, n);
          const q = [view[0], view[1], view[2], view[3]];
          if (q.every((value) => Number.isFinite(value))) {
            driftOrientation = q;
          }
        }
      }
    }
    return {
      surfaceMode,
      driftOrientation,
      force,
      torque,
    };
  }

  /**
   * Read-only REKART_PHYS telemetry fields consumed by in-browser RL policy observation builders.
   */
  aiTelemetry() {
    if (this._disposed || !this._ex) return null;
    this._ensurePublishedFrame();
    const step = this._lastStep;
    const fx = this._readPlayFx();
    const item = this.gaugeItem();
    const d = (step && step.drift) || {};
    const g = (step && step.gauge) || {};
    const b = (step && step.boost) || {};
    const c = (step && step.collision) || {};
    const k = (step && step.kart) || {};
    const s = (step && step.surface) || {};
    const leg = this._lastLegacy || {};
    return {
      driftSlip: fx ? Boolean(fx.driftSlip) : Boolean(leg.driftSlip),
      driftTrigger: d.triggerActive === true,
      driftTriggerTimerS: Number(d.triggerTimerS) || 0,
      driftPostDriftS: Number(d.postDriftS) || 0,
      driftCooldownS: Number(d.cooldownS) || 0,
      driftState: Number(d.state) || 0,
      driftInputActive: d.inputActive === true,
      driftEntryWasForward: d.entryWasForward === true,
      driftAirMark: d.airMark === true,
      gaugeCommitted: Number(g.committed) || 0,
      gaugePending: Number(g.pending) || 0,
      gaugeSession: Number(g.session) || 0,
      gaugeCap: this._kart ? Number(this._kart.driftMaxGauge) || 3710 : 3710,
      nitroItems: item && item.ok ? (Number(item.items) || 0) : 0,
      boostActive: b.active === true || leg.boostActive === true,
      boostRemainingMs: Number(b.actionRemainingMs) || 0,
      actionState: Number(b.actionState) || 0,
      transformActive: b.transformActive === true,
      instantBoostActiveS: fx ? (Number(fx.instantBoostTimer) || 0) : 0,
      instantBoostOpportunityS: fx ? (Number(fx.instantBoostOpportunityTimer) || 0) : 0,
      dualActive: fx ? Boolean(fx.dualBurst) : false,
      exceedUsable: fx ? Boolean(fx.exceedUsable) : false,
      exceedGauge: fx && Number.isFinite(Number(fx.exceedGauge)) ? Number(fx.exceedGauge) : 0,
      exceedCap: fx && Number.isFinite(Number(fx.exceedCap))
        ? Number(fx.exceedCap)
        : (this._kart ? Number(this._kart.instAccelGaugeLength) || 0 : 0),
      exceedActive: fx ? Boolean(fx.exceedActive) : false,
      chargerActive: fx ? Boolean(fx.chargerActive) : false,
      chargerFc4: fx && Number.isFinite(Number(fx.chargerFc4)) ? Number(fx.chargerFc4) : 0,
      chargerFbcMs: fx && Number.isFinite(Number(fx.chargerFbcMs)) ? Number(fx.chargerFbcMs) : 0,
      chargerCooldownMs: fx && Number.isFinite(Number(fx.chargerCooldownMs)) ? Number(fx.chargerCooldownMs) : 0,
      chargerRemainingMs: fx && Number.isFinite(Number(fx.chargerRemainingMs)) ? Number(fx.chargerRemainingMs) : 0,
      stepTimeMs: fx && fx.stepTimeMs !== null && fx.stepTimeMs !== undefined && Number.isFinite(Number(fx.stepTimeMs))
        ? Number(fx.stepTimeMs)
        : null,
      chargerUseCount: fx && Number.isFinite(Number(fx.chargerUseCount))
        ? Number(fx.chargerUseCount)
        : (this._kart ? (Number(this._kart.chargerSystemboosterUseCount) || 0) : 0),
      chargerUseTimeMs: fx && Number.isFinite(Number(fx.chargerUseTimeMs))
        ? Number(fx.chargerUseTimeMs)
        : (this._kart ? (Number(this._kart.chargerSystemUseTime) || 0) : 0),
      chargerConfiguredUseTimeMs: fx && Number.isFinite(Number(fx.chargerConfiguredUseTimeMs))
        ? Number(fx.chargerConfiguredUseTimeMs)
        : (this._kart ? (Number(this._kart.chargerSystemUseTime) || 0) : 0),
      wallEventFired: c.wallEventFired === true,
      wallContacts: Number(k.wallContacts) || 0,
      surfaceApplied: Number(s.applied) || 0,
      surfaceLastKind: Number(s.lastKind) || 0,
      surfaceDfApplied: Number(s.dfApplied) || 0,
      surfaceLastDragScale: Number(s.lastDragScale) || 0,
      surfaceLastCode: Number(s.lastCode) || 0,
      steerAngleRad: Number.isFinite(k.steerAngleRad) ? k.steerAngleRad : 0,
      railCurrentElement: (typeof this._ex.rekart_phys_rail_current_element === "function")
        ? (() => {
          const cur = toU32(this._ex.rekart_phys_rail_current_element());
          return cur === 0xFFFFFFFF ? -1 : cur;
        })()
        : -1,
    };
  }

  /**
   * Read-only track raycast query via `rekart_phys_track_query_ray` using WASM query scratch.
   * Does not mutate step state.
   */
  queryTrackRay(origin, direction, maxDistance, flags = 0) {
    const ex = !this._disposed ? this._ex : null;
    if (!ex || typeof ex.rekart_phys_track_query_ready !== "function" ||
        toU32(ex.rekart_phys_track_query_ready()) !== 1 ||
        typeof ex.rekart_phys_track_query_ray !== "function" ||
        typeof ex.rekart_phys_track_query_scratch_ptr !== "function" ||
        typeof ex.rekart_phys_track_query_scratch_capacity !== "function") {
      return { hit: false };
    }
    const capacity = toU32(ex.rekart_phys_track_query_scratch_capacity());
    const ptr = toU32(ex.rekart_phys_track_query_scratch_ptr());
    if (!ptr || capacity < 19 || !Array.isArray(origin) || !Array.isArray(direction) ||
        !(maxDistance > 0)) {
      return { hit: false };
    }
    const scratch = new Float32Array(ex.memory.buffer, ptr, 19);
    scratch[0] = origin[0]; scratch[1] = origin[1]; scratch[2] = origin[2];
    scratch[3] = direction[0]; scratch[4] = direction[1]; scratch[5] = direction[2];
    for (let i = 6; i < 19; i += 1) scratch[i] = 0;
    const status = toU32(ex.rekart_phys_track_query_ray(ptr, ptr + 12, maxDistance, flags >>> 0, ptr + 24));
    if (status !== 1) return { hit: false };
    const view = new Float32Array(ex.memory.buffer, ptr, 19);
    const u32 = new Uint32Array(ex.memory.buffer, ptr, 19);
    return {
      hit: true,
      normal: [view[6], view[7], view[8]],
      point: [view[9], view[10], view[11]],
      distance: view[12],
      meshIndex: u32[13],
      triangleIndex: u32[14],
    };
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    try {
      /* X-119-D3-I: clear all record slots + unbind the C bridge before the
       * instance is dropped (optional exports fail closed, never throw). */
      if (this._ex) this._courseRecordBridgeCleanup("dispose");
    } catch {
      /* disposal must never throw */
    }
    try {
      if (this._ex && this._track) {
        toU32(this._ex.rekart_phys_rail_reset());
        this._ex.rekart_phys_track_unload();
      }
    } catch {
      /* disposal must never throw */
    }
    this._track = null;
    this._ex = null;
    this._groundScene = null;
    this._railScene = null;
    this._autoRailRegistration = null;
    this._railRegistrationSource = null;
    this._groundConfig = null;
    this._wasmBytes = null;
    this._input = null;
    this._lastStep = null;
    this._lastLegacy = null;
    this._lastV1 = null;
    this._lastPhysicsDev = null;
    this._lastWire = null;
    this._invalidateFastCache();
    this._health.ok = false;
    this._health.fallbackReason = "disposed";
    this._health.track.loaded = false;
    this._health.query.enabled = false;
    this._health.query.reason = "disposed";
  }

  health() {
    /* Recompute the conditional required/partial metadata against the current
     * scene readiness. A track unloaded after reset must report the ground
     * fields as caller-required again, not the init-time core-owned set. The
     * rail registration state is read from the existing probe, never cached
     * from loadTrack: a dev registration (auto/explicit) can appear/change
     * after load. */
    this._refreshConfigHealth();
    const health = cloneHealth(this._health);
    health.ground = this._groundHealth();
    health.rail = this._railHealth();
    /* Always follow the live probe, including after dispose or a failed
     * loadTrack: the stored load-time value must not outlive the registration
     * state. A disposed backend has no `_ex`, so this resolves to "none". */
    if (health.track) {
      health.track.railRegistration =
        this._railRegistrationSnapshot().state;
    }
    return health;
  }

  lastStep() {
    this._ensurePublishedFrame();
    return this._lastStep;
  }

  diagnostics() {
    this._ensurePublishedFrame();
    const health = this.health();
    return {
      id: "rekart_phys",
      health,
      step: this._lastStep,
      v1: this._lastV1,
      physicsDev: this._lastPhysicsDev,
      ground: health.ground,
      rail: health.rail,
      wireBytes: this._lastWire ? this._lastWire.length : null,
      trackId: this._track ? this._track.id : null,
      transformGateMode: this._transformGateMode,
      driftAttachDistance: this._driftAttachDistance(),
      /* X-119-D3-I bridge/lifecycle diagnostic (fail-closed sentinel when the
       * optional C bridge exports are absent). */
      courseRecord: this.courseRecordBridgeStatus(),
    };
  }
}

/**
 * Adapter from an already-produced legacy ABI 6 (or the RKST-derived legacy
 * view) snapshot to caller data. The shadow-only `callerDataProvider:
 * "shadow-legacy"` selector uses it, and the product caller provider
 * reuses the same mapping for the live axes/body/speed/grounded fields, so
 * there is one legacy-snapshot -> caller-data formula. It is a diagnostic
 * input, never a physics producer. A non-plain snapshot or a missing/non-finite
 * speed returns `{ok:false, reason}`; malformed right/up/forward arrays throw
 * the shared `normalizeVec` error. Success returns the data object (the shadow
 * selector wraps it, and the product provider spreads it and adds the
 * product-only fields).
 */
/**
 * REKART_PHYS exact float32 speed (km/h):
 * `f32(sqrtf(f32(f32(vx*vx) + f32(vy*vy)) + f32(vz*vz)) * 3.6f)`.
 */
function rekartPhysSpeedKmhFromVelocity(velocity) {
  const vx = Math.fround(velocity[0]);
  const vy = Math.fround(velocity[1]);
  const vz = Math.fround(velocity[2]);
  const len2 = Math.fround(
    Math.fround(Math.fround(vx * vx) + Math.fround(vy * vy)) +
    Math.fround(vz * vz),
  );
  const len = Math.fround(Math.sqrt(len2));
  return Math.fround(len * Math.fround(3.6));
}

export function legacySnapshotToCallerData(snapshot) {
  if (!isPlainObject(snapshot)) {
    return { ok: false, reason: "legacy-snapshot-invalid" };
  }
  const right = normalizeVec(snapshot.right, 3, "legacy.right");
  const up = normalizeVec(snapshot.up, 3, "legacy.up");
  const forward = normalizeVec(snapshot.forward, 3, "legacy.forward");
  const speed = isFiniteNumber(snapshot.speed) ? snapshot.speed : null;
  if (speed === null) return { ok: false, reason: "legacy-speed-missing" };
  const hasVelocity =
    Array.isArray(snapshot.velocity) &&
    snapshot.velocity.length === 3 &&
    isFiniteNumber(snapshot.velocity[0]) &&
    isFiniteNumber(snapshot.velocity[1]) &&
    isFiniteNumber(snapshot.velocity[2]);
  const speedKmh = hasVelocity
    ? rekartPhysSpeedKmhFromVelocity(snapshot.velocity)
    : speed * 3.6;
  const driveAxis = crossAxes(right, up);
  return {
    SPEED_KMH: speedKmh,
    DRIVE_AXIS_X: driveAxis[0],
    DRIVE_AXIS_Y: driveAxis[1],
    DRIVE_AXIS_Z: driveAxis[2],
    CONTACT_AXIS_X: up[0],
    CONTACT_AXIS_Y: up[1],
    CONTACT_AXIS_Z: up[2],
    BODY_TO_WORLD_00: right[0],
    BODY_TO_WORLD_01: -forward[0],
    BODY_TO_WORLD_02: up[0],
    BODY_TO_WORLD_10: right[1],
    BODY_TO_WORLD_11: -forward[1],
    BODY_TO_WORLD_12: up[1],
    BODY_TO_WORLD_20: right[2],
    BODY_TO_WORLD_21: -forward[2],
    BODY_TO_WORLD_22: up[2],
    GROUNDED: snapshot.grounded === true ? 1 : 0,
  };
}

/** Async factory: construct + init; caller handles fallback on rejection. */
export async function createRekartPhysBackend(ctx) {
  const backend = new rekart_physBackend(ctx);
  await backend.init();
  return backend;
}

