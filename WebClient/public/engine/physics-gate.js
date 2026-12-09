/*
 * REKART_PHYS modern core -- the product physics gate and the pure helpers shared
 * by the per-engine backends.
 *
 * Product gate: `resolvePhysicsGate(search)` is a pure URL parser.  There is
 * no DOM, persistent client storage or build-time switch.  The product
 * default is `rekart_phys`; explicit `physics=legacy` is the rollback path; an
 * invalid value resolves to the default mode with reason `invalid-value`
 * (never a silent legacy switch); replay obeys normal gate resolution
 * and never enables the shadow; `physicsShadow=1` is only meaningful with
 * explicit `physics=rekart_phys`.  A non-rekart_phys gate never loads `rekart_phys.wasm`.
 *
 * The shared helpers exported here are backend-private: the
 * `physics-backend.js` barrel deliberately does not re-export them.
 */

/* ------------------------------- gate ----------------------------------- */

export const DEFAULT_PHYSICS_MODE = "rekart_phys";
export const PHYSICS_MODES = Object.freeze(["rekart_phys"]);
export const PHYSICS_FAIL_VALUES = Object.freeze([
  "wasm404", "wasmabi", "status", "step", "encode", "bridge", "track", "caller",
]);

function asParams(search) {
  if (search instanceof URLSearchParams) return search;
  if (typeof search === "string") return new URLSearchParams(search);
  return new URLSearchParams();
}

/**
 * The single product-gate resolver.  Pure: it reads only the supplied search
 * string.  Default is rekart_phys; an invalid value resolves to the default mode
 * with reason `invalid-value`; `?replay=` obeys the same resolution and only
 * suppresses the shadow; `physicsShadow=1` is only meaningful for explicit
 * `physics=rekart_phys`.  `railProxy=1` is the explicit manual fallback to the old
 * v2 nearest/stay proxy; the product default loads the official v8 gate graph
 * and never uses the proxy.  A graph-invalid v8 record loads no graph/state 0.
 */
export function resolvePhysicsGate(search = "") {
  const params = asParams(search);
  const requested = params.get("physics");
  const replayActive = params.has("replay");
  let mode = DEFAULT_PHYSICS_MODE;
  let shadow = false;
  let source = "default";
  // Derive the default reason from the single mode constant so a
  // rollback cannot leave a stale "default-rekart_phys" reason behind.
  let reason = `default-${DEFAULT_PHYSICS_MODE}`;
  let fail = null;
  let railProxy = false;

  if (requested === null) {
    mode = DEFAULT_PHYSICS_MODE;
    reason = `default-${mode}`;
  } else if (requested === "rekart_phys") {
    mode = "rekart_phys";
    source = "url";
    reason = "url-rekart_phys";
    railProxy = params.get("railProxy") === "1";
    const candidate = params.get("physicsFail");
    if (candidate !== null && PHYSICS_FAIL_VALUES.includes(candidate)) {
      fail = candidate;
    }
  } else {
    // An invalid value never selects a different core silently: it
    // resolves to the product default mode and reports the URL as the source.
    mode = DEFAULT_PHYSICS_MODE;
    source = "url";
    reason = "invalid-value";
  }

  /* Replay is a direct-race entrance, not a physics selection: it
   * obeys the normal gate and never runs the dev shadow. */
  if (replayActive) {
    shadow = false;
  }

  return Object.freeze({ mode, shadow, railProxy, requested, source, reason, fail });
}

/** Boot rule: only a rekart_phys gate may request/instantiate the new core. */
export function physicsGateRequestsRekartPhys(gate) {
  return Boolean(gate) && gate.mode === "rekart_phys";
}

/* ---------------------------- shared helpers ----------------------------- */

export class PhysicsBackendError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "PhysicsBackendError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

export function toU32(value) {
  return value >>> 0;
}

export function nowMs() {
  const perf = globalThis.performance;
  return perf && typeof perf.now === "function" ? perf.now() : Date.now();
}

export function cloneHealth(health) {
  return JSON.parse(JSON.stringify(health));
}

export function asBytes(value, label) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof DataView) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new PhysicsBackendError("bytes-invalid", `${label}: expected Uint8Array/ArrayBuffer/DataView`);
}

export function fail(code, message) {
  throw new PhysicsBackendError(code, message);
}

